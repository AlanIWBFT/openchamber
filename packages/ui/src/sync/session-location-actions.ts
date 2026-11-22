import { noteSessionMoveEvent, requestSessionMove } from "./session-move-confirmation"
import type { Session } from "@/lib/opencode/model"
import { dropSessionCaches } from "./session-cache"
import { useSessionUIStore } from "./session-ui-store"
import type { ChildStoreManager } from "./child-store"
import { opencodeClient } from "@/lib/opencode/client"
import { mergeSessionDirectoryMetadata, useGlobalSessionsStore } from "@/stores/useGlobalSessionsStore"
import { findWorktreeHoldingDirectory } from "@/lib/worktrees/worktreePaths"
import { createMessageQueueTarget, useMessageQueueStore } from "@/stores/messageQueueStore"
import { followSessionTabMove } from "@/lib/sessionTabs"
import { useSessionFoldersStore } from "@/stores/useSessionFoldersStore"
import { registerSessionDirectory } from "./sync-refs"
import { getImperativeSessionMessageLoader } from "./session-message-loader"
import type { DirectoryStoreApi } from './session-actions'

export let _childStores: ChildStoreManager | null = null

export let _getDirectory: () => string = () => ""

export let _enqueueSessionMaterialization: ((directory: string, sessionID: string, messageID: string) => void) | null = null

export function sessionsMutationPatch(
  state: ReturnType<DirectoryStoreApi["getState"]>,
  sessionIds: Iterable<string>,
  deleted: boolean,
) {
  const revision = (state.sessionRevision ?? 0) + 1
  const sessionEventRevision = { ...(state.sessionEventRevision ?? {}) }
  const sessionDeletedRevision = { ...(state.sessionDeletedRevision ?? {}) }
  for (const sessionId of sessionIds) {
    if (deleted) {
      sessionDeletedRevision[sessionId] = revision
      delete sessionEventRevision[sessionId]
    } else {
      sessionEventRevision[sessionId] = revision
      delete sessionDeletedRevision[sessionId]
    }
  }
  return {
    sessionListSource: "live" as const,
    sessionRevision: revision,
    sessionEventRevision,
    sessionDeletedRevision,
  }
}

export function sessionMutationPatch(
  state: ReturnType<DirectoryStoreApi["getState"]>,
  sessionId: string,
  deleted: boolean,
) {
  return sessionsMutationPatch(state, [sessionId], deleted)
}

export function invalidateSessionLoads(sessionId: string, directories: Iterable<string | null | undefined>): void {
  const loader = getImperativeSessionMessageLoader()
  if (!loader) return
  for (const directory of new Set(directories)) {
    if (directory) loader.invalidateSession({ directory, sessionID: sessionId })
  }
}

export function setActionRefs(
  childStores: ChildStoreManager,
  getDirectory: () => string,
  enqueueSessionMaterialization?: (directory: string, sessionID: string, messageID: string) => void,
) {
  _childStores = childStores
  _getDirectory = getDirectory
  _enqueueSessionMaterialization = enqueueSessionMaterialization ?? null
}

function moveRecordEntries<T>(
  source: Record<string, T>,
  destination: Record<string, T>,
  keys: Iterable<string>,
): { source: Record<string, T>; destination: Record<string, T> } {
  let nextSource = source
  let nextDestination = destination

  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(source, key)) continue
    if (nextSource === source) nextSource = { ...source }
    if (nextDestination === destination) nextDestination = { ...destination }
    nextDestination[key] = source[key]
    delete nextSource[key]
  }

  return { source: nextSource, destination: nextDestination }
}

function reconcileSessionMove(
  session: Session,
  sourceDirectory: string,
  destinationDirectory: string,
): Session {
  const stores = _childStores
  const sourceStore = stores?.getChild(sourceDirectory)
  const destinationStore = stores?.ensureChild(destinationDirectory, { bootstrap: false })
  const sourceState = sourceStore?.getState()
  const destinationState = destinationStore?.getState()
  const liveSession = sourceState?.session.find((candidate) => candidate.id === session.id)
  const adoptedSession = liveSession
    ? undefined
    : destinationState?.session.find((candidate) => candidate.id === session.id)
  const movedSession: Session = {
    ...(adoptedSession ?? mergeSessionDirectoryMetadata(session, liveSession)),
    directory: destinationDirectory,
  }

  if (!destinationStore || !destinationState || sourceStore === destinationStore) {
    return movedSession
  }

  const destinationSessionIndex = destinationState.session.findIndex((candidate) => candidate.id === session.id)
  const destinationSessions = [...destinationState.session]
  if (destinationSessionIndex === -1) destinationSessions.push(movedSession)
  else destinationSessions[destinationSessionIndex] = movedSession

  if (!sourceStore || !sourceState) {
    destinationStore.setState({
      session: destinationSessions,
      sessionTotal: destinationSessionIndex === -1
        ? destinationState.sessionTotal + 1
        : destinationState.sessionTotal,
    })
    return movedSession
  }

  const sourceContainsSession = sourceState.session.some((candidate) => candidate.id === session.id)
  const status = moveRecordEntries(sourceState.session_status, destinationState.session_status, [session.id])
  const permissions = moveRecordEntries(sourceState.permission, destinationState.permission, [session.id])
  const forms = moveRecordEntries(sourceState.form, destinationState.form, [session.id])
  const messages = moveRecordEntries(sourceState.message, destinationState.message, [session.id])
  const messageIds = sourceState.message[session.id]?.map((message) => message.id) ?? []
  const parts = moveRecordEntries(sourceState.part, destinationState.part, messageIds)

  sourceStore.setState({
    session: sourceState.session.filter((candidate) => candidate.id !== session.id),
    sessionTotal: sourceContainsSession ? Math.max(0, sourceState.sessionTotal - 1) : sourceState.sessionTotal,
    session_status: status.source,
    permission: permissions.source,
    form: forms.source,
    message: messages.source,
    part: parts.source,
    ...sessionMutationPatch(sourceState, session.id, true),
  })
  destinationStore.setState({
    session: destinationSessions,
    sessionTotal: destinationSessionIndex === -1
      ? destinationState.sessionTotal + 1
      : destinationState.sessionTotal,
    session_status: status.destination,
    permission: permissions.destination,
    form: forms.destination,
    message: messages.destination,
    part: parts.destination,
    ...sessionMutationPatch(destinationState, session.id, false),
  })

  return movedSession
}

export async function moveSessionToDirectory(
  session: Session,
  sourceDirectory: string,
  destinationDirectory: string,
  isCurrent?: () => boolean,
): Promise<string> {
  const confirmed = await requestSessionMove(session.id, () => opencodeClient.moveSession(session.id, destinationDirectory))

  if ((isCurrent && !isCurrent()) || confirmed) return confirmed ?? destinationDirectory

  return relocateSession(session, sourceDirectory, destinationDirectory).directory
}

export function adoptSessionMove(sessionId: string, sourceDirectory: string, destinationDirectory: string): void {
  const session = _childStores?.getChild(sourceDirectory)?.getState().session.find((candidate) => candidate.id === sessionId)
    ?? _childStores?.getChild(destinationDirectory)?.getState().session.find((candidate) => candidate.id === sessionId)
    ?? useGlobalSessionsStore.getState().entityById.get(sessionId)
  noteSessionMoveEvent(sessionId, destinationDirectory)
  if (!session) {
    const sourceStore = _childStores?.getChild(sourceDirectory)
    _childStores?.ensureChild(destinationDirectory, { bootstrap: false })
    invalidateSessionLoads(sessionId, [sourceDirectory, destinationDirectory])
    if (sourceStore) {
      sourceStore.setState(sessionMutationPatch(sourceStore.getState(), sessionId, true))
    }
    dropSessionLiveStateOutside(sessionId, destinationDirectory)
    registerSessionDirectory(sessionId, destinationDirectory)
    useSessionUIStore.getState().setSessionDirectory(sessionId, destinationDirectory)
    return
  }
  relocateSession(session, sourceDirectory, destinationDirectory)
}

function withNewRequests<T extends { id: string }>(current: T[], incoming: T[] | undefined) {
  const added = incoming?.filter((request) => !current.some((existing) => existing.id === request.id)) ?? []
  return added.length > 0 ? [...current, ...added] : current
}

function dropSessionLiveStateOutside(sessionId: string, ownerDirectory: string): void {
  const stores = _childStores
  const owner = stores?.getChild(ownerDirectory)
  if (!stores || !owner) return
  let permissions = owner.getState().permission[sessionId] ?? []
  let forms = owner.getState().form[sessionId] ?? []
  for (const store of stores.children.values()) {
    if (store === owner) continue
    const state = store.getState()
    const holdsSession = [state.message, state.session_status, state.permission, state.form]
      .some((record) => Object.prototype.hasOwnProperty.call(record, sessionId))
      || Object.values(state.part).some((parts) => parts?.some((part) => part.sessionID === sessionId))
    if (!holdsSession) continue
    permissions = withNewRequests(permissions, state.permission[sessionId])
    forms = withNewRequests(forms, state.form[sessionId])
    const draft = {
      message: { ...state.message },
      part: { ...state.part },
      session_status: { ...state.session_status },
      permission: { ...state.permission },
      form: { ...state.form },
    }
    dropSessionCaches(draft, [sessionId])
    store.setState(draft)
  }
  const ownerState = owner.getState()
  if (permissions.length > 0 && permissions !== ownerState.permission[sessionId]) {
    owner.setState({ permission: { ...ownerState.permission, [sessionId]: permissions } })
  }
  if (forms.length > 0 && forms !== ownerState.form[sessionId]) {
    owner.setState({ form: { ...ownerState.form, [sessionId]: forms } })
  }
}

function relocateSession(session: Session, sourceDirectory: string, destinationDirectory: string): Session {
  invalidateSessionLoads(session.id, [sourceDirectory, destinationDirectory])
  const moved = reconcileSessionMove(session, sourceDirectory, destinationDirectory)
  dropSessionLiveStateOutside(session.id, destinationDirectory)
  registerSessionDirectory(session.id, destinationDirectory)
  const ui = useSessionUIStore.getState()
  ui.setSessionDirectory(session.id, destinationDirectory)
  const destinationWorktree = findWorktreeHoldingDirectory(
    [...ui.availableWorktreesByProject.values()].flat(),
    destinationDirectory,
  )
  ui.setWorktreeMetadata(session.id, destinationWorktree ?? null, destinationDirectory)
  useSessionFoldersStore.getState().followSessionMove(session.id, destinationDirectory, destinationWorktree?.path ?? null)
  useGlobalSessionsStore.getState().upsertSession(moved)
  const queueTarget = createMessageQueueTarget(session.id, destinationDirectory)
  if (queueTarget) useMessageQueueStore.getState().followSessionMove(queueTarget)
  followSessionTabMove(session.id, destinationDirectory)
  return moved
}
