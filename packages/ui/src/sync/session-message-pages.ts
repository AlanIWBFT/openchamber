import type { Message, Part } from "@/lib/opencode/model"
import type { MessagePage, PendingInboxMessage } from "@/lib/opencode/client"
import { olderMessagesCursor } from "@/lib/opencode/messageCursor"
import { isVSCodeRuntime } from "@/lib/desktop"
import { isMobileSurfaceRuntime } from "@/lib/runtimeSurface"
import type { DirectoryStore } from "./child-store"
import { retry } from "./retry"
import { isUndelivered, retireDeliveredShadows, isPendingInboxMessage, withoutEchoedOptimisticRecords, withoutHistoryOutsideWindow, withoutUndeliveredOutsidePage } from "./optimistic"
import { extendWindow, hasUserMessage, INITIAL_USER_TURNS, MAX_MESSAGE_PAGE_SIZE, isUserMessage, type FetchedPage } from "./session-cold-window"
import { materializeFetchedSessionPage } from "./materialization"
import { startSessionLoadPerformanceEvent } from "./session-load-performance"
import type { SessionMessageTarget, LoaderEntry, DirectoryStoreSetter } from "./session-message-loader"

export type LoadPerformanceDetails = {
  retryCount: number
  recordCount: number
}

export type SessionMessagePageSource = {
  getSessionMessages(
    id: string,
    options?: { limit?: number; cursor?: string; order?: "asc" | "desc"; partShells?: boolean },
    directory?: string | null,
  ): Promise<MessagePage>
  getSessionInbox?(id: string, directory?: string | null): Promise<readonly PendingInboxMessage[]>
}

export const filterIdentifiedParts = (parts: Part[]): Part[] => parts
  .filter((part) => Boolean(part?.id))

const INITIAL_WINDOW_MAX_RECORDS = 300
const HISTORY_MESSAGE_PAGE_SIZE = 100
const HISTORY_TURN_ALIGNMENT_EXTRA_PAGES = 2

const CONSTRAINED_INITIAL_WINDOW_MAX_RECORDS = 200

export const isConstrainedRuntime = () => isVSCodeRuntime() || isMobileSurfaceRuntime()

const getInitialWindowMaxRecords = () => isConstrainedRuntime()
  ? CONSTRAINED_INITIAL_WINDOW_MAX_RECORDS
  : INITIAL_WINDOW_MAX_RECORDS

const findHistoryTrimIndex = (messages: Message[]): number => {
  const maxRecords = getInitialWindowMaxRecords()
  let prompts = 0
  let cut = -1
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (!isUserMessage(messages[index]) || isPendingInboxMessage(messages[index])) continue
    prompts += 1
    if (prompts >= INITIAL_USER_TURNS || messages.length - index >= maxRecords) {
      cut = index
      break
    }
  }
  while (cut > 0 && messages[cut - 1].role === "synthetic" && !isPendingInboxMessage(messages[cut - 1])) cut -= 1
  return cut > 0 ? cut : -1
}

export class SessionMessagePageReader {
  constructor(private readonly source: () => SessionMessagePageSource) {}

  async fetchOlder(target: SessionMessageTarget, cursor: string, mode: "interactive" | "complete", isCurrent: () => boolean, performance: LoadPerformanceDetails) {
    let page = await this.fetchPage(target, HISTORY_MESSAGE_PAGE_SIZE, cursor, "older", performance)
    if (!isCurrent()) return null
    const visited = new Set([cursor])
    for (let extra = 0; mode === "interactive"; extra += 1) {
      if (page.complete || !page.session[0] || isUserMessage(page.session[0])) break
      if (extra >= HISTORY_TURN_ALIGNMENT_EXTRA_PAGES && hasUserMessage(page.session)) break
      if (!page.cursor || visited.has(page.cursor)) throw new Error("Session history pagination made no progress")
      visited.add(page.cursor)
      const older = await this.fetchPage(target, HISTORY_MESSAGE_PAGE_SIZE, page.cursor, "older", performance)
      if (!isCurrent()) return null
      if (older.session.length === 0 && !older.complete) throw new Error("Session history pagination made no progress")
      page = {
        session: [...older.session, ...page.session],
        partsByMessageID: new Map([...page.partsByMessageID, ...older.partsByMessageID]),
        cursor: older.cursor,
        complete: older.complete,
      }
    }
    return page
  }

  async fetchComplete(target: SessionMessageTarget, isCurrent: () => boolean, performance: LoadPerformanceDetails) {
    let page = await this.fetchPage(target, HISTORY_MESSAGE_PAGE_SIZE, undefined, "refresh", performance)
    if (!isCurrent()) return null
    const visited = new Set<string>()
    while (!page.complete) {
      if (!page.cursor || visited.has(page.cursor)) throw new Error("Session history pagination made no progress")
      visited.add(page.cursor)
      const older = await this.fetchPage(target, HISTORY_MESSAGE_PAGE_SIZE, page.cursor, "refresh", performance)
      if (!isCurrent()) return null
      if (older.session.length === 0 && !older.complete) throw new Error("Session history pagination made no progress")
      page = {
        session: [...older.session, ...page.session],
        partsByMessageID: new Map([...older.partsByMessageID, ...page.partsByMessageID]),
        cursor: older.cursor,
        complete: older.complete,
      }
    }
    return page
  }

  async extendWindow(
    target: SessionMessageTarget,
    firstPage: FetchedPage,
    goal: { isSatisfied: (window: FetchedPage) => boolean; targetTurns: number },
    isCurrent: () => boolean,
    performance?: LoadPerformanceDetails,
  ): Promise<FetchedPage | null> {
    return extendWindow(firstPage, goal, getInitialWindowMaxRecords(), (limit, cursor) => this.fetchPage(target, limit, cursor, "initial-page", performance), isCurrent)
  }

  async fetchPage(
    target: SessionMessageTarget,
    requestedLimit: number,
    cursor?: string,
    caller: "initial-page" | "older" | "refresh" = "initial-page",
    performance?: LoadPerformanceDetails,
  ): Promise<FetchedPage> {
    const limit = Math.min(Math.max(1, requestedLimit), MAX_MESSAGE_PAGE_SIZE)
    const finishPagePerformance = startSessionLoadPerformanceEvent({
      operation: "session-messages.page",
      caller,
      requestLimit: limit,
      cursorPresent: cursor !== undefined,
    })
    let attempts = 0
    let recordCount = 0
    try {
      const page = await retry(async () => {
        attempts += 1
        return this.source().getSessionMessages(target.sessionID, { limit, cursor, partShells: true }, target.directory)
      })
      const records = page.items.filter((record) => Boolean(record?.info?.id))
      recordCount = records.length
      if (performance) performance.recordCount += recordCount
      const session = records.map((record) => record.info).reverse()
      const partsByMessageID = new Map<string, Part[]>()
      for (const record of records) {
        partsByMessageID.set(record.info.id, filterIdentifiedParts(record.parts ?? []))
      }
      const nextCursor = page.cursor?.next
      finishPagePerformance("complete", { retryCount: Math.max(0, attempts - 1), recordCount })
      return { session, partsByMessageID, cursor: nextCursor, complete: !nextCursor }
    } catch (error) {
      finishPagePerformance("error", { retryCount: Math.max(0, attempts - 1), recordCount })
      throw error
    } finally {
      if (performance) performance.retryCount += Math.max(0, attempts - 1)
    }
  }
}

export function commitPage(
  target: SessionMessageTarget,
  entry: LoaderEntry,
  store: { getState: () => DirectoryStore; setState: DirectoryStoreSetter },
  page: FetchedPage,
  mode: "merge" | "prepend" | "replace" | "initial",
  isCurrent: () => boolean,
  heldBeforeRead: ReadonlyMap<string, number> = new Map(),
  settled: readonly string[] = [],
): { messages: Message[] } | null {
  if (!isCurrent()) return null
  const current = store.getState()
  const echoed = withoutEchoedOptimisticRecords(current, target.sessionID, page, entry.optimistic)
  const waiting = withoutUndeliveredOutsidePage(echoed, target.sessionID, page, settled)
  const state = mode === "replace"
    ? withoutHistoryOutsideWindow(waiting, target.sessionID, page, entry.optimistic, heldBeforeRead)
    : waiting
  const materialized = materializeFetchedSessionPage(state, target.sessionID, page, entry.optimistic, mode)
  if (!isCurrent()) return null
  const messagesChanged = materialized.message !== current.message
  const partsChanged = materialized.part !== current.part
  if (messagesChanged || partsChanged) {
    store.setState({
      ...(messagesChanged ? { message: materialized.message } : {}),
      ...(partsChanged ? { part: materialized.part } : {}),
    })
  }
  return { messages: materialized.messages }
}

export function trimSessionWindow(current: DirectoryStore, sessionID: string, messages: Message[], optimistic: LoaderEntry['optimistic']) {
  const cut = findHistoryTrimIndex(messages)
  if (cut < 0 || isUndelivered(messages[cut], optimistic)) return null
  const undelivered = messages.slice(0, cut).filter((message) => isUndelivered(message, optimistic))
  if (undelivered.length === cut) return null
  retireDeliveredShadows(messages, optimistic)
  const kept = [...undelivered, ...messages.slice(cut)]
  const keptIDs = new Set(undelivered.map((message) => message.id))
  const part = { ...current.part }
  for (let index = 0; index < cut; index += 1) if (!keptIDs.has(messages[index].id)) delete part[messages[index].id]
  return { state: { message: { ...current.message, [sessionID]: kept }, part }, kept: kept.length, cursor: olderMessagesCursor(messages[cut].id) }
}
