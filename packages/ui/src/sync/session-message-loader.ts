import type { Message, Part } from "@/lib/opencode/model"
import { readSettledIDs, seedPendingInbox } from "./settled-inbox"
import { findCompletedReplyIds } from "@/lib/messages/latestReply"
import type { ChildStoreManager, DirectoryStore } from "./child-store"
import {
  dropShadowsOutsidePage,
  inboxCandidateIDs,
  isUndelivered,
  retireDeliveredShadows,
  type OptimisticItem,
} from "./optimistic"
import { hasSessionMessageRequirement, type SessionMessageRequirement } from "./session-message-requirement"
import { findMessageIndex, insertMessageInEventOrder } from "./message-ordering"
import { getSessionMaterializationStatus } from "./materialization"
import {
  clearDirectorySessionPrefetch,
  clearRuntimeSessionPrefetch,
  clearSessionPrefetch,
  getSessionPrefetch,
  setSessionPrefetch,
} from "./session-prefetch-cache"
import { normalizePath } from "@/lib/pathNormalization"
import { startSessionLoadPerformanceEvent } from "./session-load-performance"
import { dropSessionCaches } from "./session-cache"
import { SessionCacheRetention } from "./session-cache-retention"
import { SESSION_CACHE_LIMIT } from "./types"
import { fitPageToCachedWindow } from "./transcript-cache"
import { hasInitialTurns, hasUserMessage, INITIAL_USER_TURNS, MAX_MESSAGE_PAGE_SIZE, trimToColdWindow, type FetchedPage } from "./session-cold-window"

import { isConstrainedRuntime, trimSessionWindow, filterIdentifiedParts, SessionMessagePageReader, commitPage, type SessionMessagePageSource, type LoadPerformanceDetails } from "./session-message-pages"
export type { SessionMessagePageSource } from "./session-message-pages"

const INITIAL_MESSAGE_PAGE_SIZE = 100
const CONSTRAINED_INITIAL_MESSAGE_PAGE_SIZE = 50
const CONSTRAINED_SESSION_CACHE_LIMIT = 6
const STALE_HISTORY_TAIL_LIMIT = 30
export type SessionMessageTarget = {
  directory: string
  sessionID: string
}

export type SessionMessageLoadKind = "initial" | "older" | "refresh" | "prefetch"
export type SessionMessageLoadStatus = "idle" | "loading" | "ready" | "error"

export type SessionMessageLoadState = {
  status: SessionMessageLoadStatus
  loadingKind: SessionMessageLoadKind | null
  error: Error | null
  resolved: boolean
  limit: number
  cursor: string | undefined
  complete: boolean
  generation: number
  updatedAt: number | undefined
  olderCompletedReplyIds: ReadonlySet<string>
}

const entryCoversHistory = (entry: LoaderEntry): boolean => entry.snapshot.resolved && !entry.evicted

export type LoaderEntry = {
  target: SessionMessageTarget
  snapshot: SessionMessageLoadState
  listeners: Set<() => void>
  inflight: Promise<void> | null
  inflightCursor: string | undefined
  lifecycleGeneration: number
  queuedRefresh: Promise<void> | null
  queuedRefreshLimit: number
  optimistic: Map<string, OptimisticItem>
  evicted: boolean
  verifiedEpoch: number
  gapAnchorID: string | null
  inboxSeeded: boolean
}

type LoadContext = {
  entry: LoaderEntry
  entryKey: string
  store: {
    getState: () => DirectoryStore
    setState: DirectoryStoreSetter
  }
  lifecycleGeneration: number
}

type LoaderConfiguration = {
  sdk: SessionMessagePageSource
  runtimeKey: string
}

type OpenCodeStartupSignal = {
  isStarting(): boolean
  waitForConnection(): Promise<void>
}

const NO_OPENCODE_STARTUP: OpenCodeStartupSignal = {
  isStarting: () => false,
  waitForConnection: () => Promise.resolve(),
}

export const getInitialPageSize = () => isConstrainedRuntime()
  ? CONSTRAINED_INITIAL_MESSAGE_PAGE_SIZE
  : INITIAL_MESSAGE_PAGE_SIZE

const toLoadError = (error: unknown): Error =>
  error instanceof Error ? error : new Error("Session messages could not be loaded")

const createDefaultState = (generation = 0): SessionMessageLoadState => ({
  status: "idle",
  loadingKind: null,
  error: null,
  resolved: false,
  limit: getInitialPageSize(),
  cursor: undefined,
  complete: false,
  generation,
  updatedAt: undefined,
  olderCompletedReplyIds: new Set(),
})

export const EMPTY_SESSION_MESSAGE_LOAD_STATE = createDefaultState()

export class SessionMessageLoader {
  private readonly pages = new SessionMessagePageReader(() => this.sdk)
  private sdk: SessionMessagePageSource
  private runtimeKey: string
  private sdkEpoch = 0
  private historyEpoch = 0
  private disposed = false
  private readonly entries = new Map<string, LoaderEntry>()
  private retention: SessionCacheRetention | null = null
  private releaseDerivedCache: (target: SessionMessageTarget) => void = () => undefined
  private readonly historyReaders = new Map<string, number>()
  private readonly renderedSessions = new Map<string, number>()
  private readonly historyBrowsers = new Map<string, number>()

  constructor(
    private readonly childStores: ChildStoreManager,
    configuration: LoaderConfiguration,
    private readonly openCodeStartup: OpenCodeStartupSignal = NO_OPENCODE_STARTUP,
  ) {
    this.sdk = configuration.sdk
    this.runtimeKey = configuration.runtimeKey
  }

  configure(configuration: LoaderConfiguration): void {
    if (this.sdk === configuration.sdk && this.runtimeKey === configuration.runtimeKey) return
    const runtimeChanged = this.runtimeKey !== configuration.runtimeKey
    const previousRuntimeKey = this.runtimeKey
    this.sdk = configuration.sdk
    this.runtimeKey = configuration.runtimeKey
    this.sdkEpoch += 1
    for (const entry of this.entries.values()) {
      entry.snapshot = {
        ...entry.snapshot,
        status: entry.snapshot.resolved ? "ready" : "idle",
        loadingKind: null,
        error: null,
        generation: entry.snapshot.generation + 1,
      }
      entry.inflight = null
      entry.inflightCursor = undefined
      this.notify(entry)
    }
    if (runtimeChanged) {
      this.entries.clear()
      clearRuntimeSessionPrefetch(previousRuntimeKey)
    }
  }

  // external: https://react.dev/reference/react/StrictMode Effect setup runs again after development cleanup, so the ref-stable loader must accept new work.
  activate(): void {
    this.disposed = false
  }

  startCacheRetention(options: {
    idleTtlMs?: number
    isCurrent: () => boolean
    isViewed: (target: SessionMessageTarget) => boolean
    isActive: (target: SessionMessageTarget) => boolean
    releaseDerivedCache: (target: SessionMessageTarget) => void
  }): () => void {
    this.retention?.dispose()
    this.releaseDerivedCache = options.releaseDerivedCache
    const retention = new SessionCacheRetention(this.childStores, {
      limit: isConstrainedRuntime() ? CONSTRAINED_SESSION_CACHE_LIMIT : SESSION_CACHE_LIMIT,
      idleTtlMs: options.idleTtlMs,
      isCurrent: options.isCurrent,
      isViewed: options.isViewed,
      isProtected: (target) => {
        const key = this.keyFor(target)
        const entry = this.entries.get(key)
        return options.isActive(target) || Boolean(this.historyReaders.get(key))
          || Boolean(this.renderedSessions.get(key))
          || Boolean(entry?.inflight) || Boolean(entry?.optimistic.size)
      },
      evict: (target) => this.evictSessionHistory(target),
    })
    this.retention = retention
    return () => {
      retention.dispose()
      if (this.retention === retention) this.retention = null
    }
  }

  touchSessionCache(target: SessionMessageTarget): void {
    const normalized = this.normalizeTarget(target)
    if (normalized) this.retention?.touch(normalized)
  }

  scheduleCacheRetention(directory: string): void {
    const normalized = normalizePath(directory)
    if (normalized) this.retention?.schedule(normalized)
  }

  retainSessionHistory(target: SessionMessageTarget, reason: "read" | "rendered" | "browsing" = "read"): () => void {
    const normalized = this.normalizeTarget(target)
    if (!normalized) return () => undefined
    const key = this.keyFor(normalized)
    const holders = reason === "rendered"
      ? this.renderedSessions
      : reason === "browsing" ? this.historyBrowsers : this.historyReaders
    holders.set(key, (holders.get(key) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const remaining = (holders.get(key) ?? 1) - 1
      if (remaining > 0) holders.set(key, remaining)
      else holders.delete(key)
      this.scheduleCacheRetention(normalized.directory)
    }
  }

  trimHistory(target: SessionMessageTarget): boolean {
    const normalized = this.normalizeTarget(target)
    if (!normalized || this.disposed) return false
    const key = this.keyFor(normalized)
    const entry = this.entries.get(key)
    if (!entry || entry.snapshot.status !== "ready" || !entry.snapshot.resolved || entry.inflight || entry.evicted) return false
    if (this.historyReaders.get(key) || this.historyBrowsers.get(key) || entry.verifiedEpoch < this.historyEpoch) return false
    const store = this.childStores.getChild(normalized.directory)
    if (!store) return false
    const current = store.getState()
    const messages = current.message[normalized.sessionID]
    if (!messages) return false
    if (current.session.find((session) => session.id === normalized.sessionID)?.revert) return false
    const trimmed = trimSessionWindow(current, normalized.sessionID, messages, entry.optimistic)
    if (!trimmed) return false
    store.setState(trimmed.state)
    this.patchEntry(entry, { limit: trimmed.kept, cursor: trimmed.cursor, complete: false, updatedAt: Date.now() })
    this.persistCoverage(normalized, entry.snapshot)
    return true
  }

  private evictSessionHistory(target: SessionMessageTarget): void {
    const store = this.childStores.getChild(target.directory)
    if (!store) return
    const current = store.getState()
    const draft = {
      message: { ...current.message }, part: { ...current.part },
      session_status: { ...current.session_status }, permission: { ...current.permission },
      form: { ...current.form },
    }
    this.invalidateSession(target)
    this.getEntry(target).evicted = true
    clearSessionPrefetch(target.directory, [target.sessionID], this.runtimeKey)
    dropSessionCaches(draft, [target.sessionID])
    this.releaseDerivedCache(target)
    store.setState(draft)
  }

  initializeCreatedSession(target: SessionMessageTarget): void {
    const normalized = this.normalizeTarget(target)
    if (!normalized || this.disposed) return
    const store = this.childStores.ensureChild(normalized.directory, { bootstrap: false })
    const current = store.getState()
    const entry = this.getEntry(normalized)
    if (entryCoversHistory(entry)) return
    this.bumpGeneration(entry)
    entry.inflight = null
    entry.verifiedEpoch = this.historyEpoch
    if (current.message[normalized.sessionID] === undefined) {
      store.setState({ message: { ...current.message, [normalized.sessionID]: [] } })
    }
    this.patchEntry(entry, {
      status: "ready",
      loadingKind: null,
      error: null,
      resolved: true,
      cursor: undefined,
      complete: true,
      updatedAt: Date.now(),
    })
    this.persistCoverage(normalized, entry.snapshot)
  }

  ensure(
    target: SessionMessageTarget,
    options?: { force?: boolean; reason?: "navigation" | "reactive" | "prefetch"; opening?: boolean },
  ): Promise<void> {
    const normalized = this.normalizeTarget(target)
    if (!normalized || this.disposed) return Promise.resolve()
    const entry = this.getEntry(normalized)
    const store = this.childStores.ensureChild(normalized.directory, { bootstrap: false })
    const materialization = getSessionMaterializationStatus(store.getState(), normalized.sessionID, {
      historyCovered: entryCoversHistory(entry),
    })
    if (options?.reason !== "prefetch") this.touchSessionCache(normalized)
    if (!options?.force && materialization.renderable) {
      const reconciling = options?.reason !== "prefetch" && !entry.inboxSeeded ? this.reconcilePrefetchedInbox(normalized, entry, store) : undefined
      if (options?.reason !== "prefetch" && this.revalidateIfStale(normalized)) return reconciling ?? Promise.resolve()
      return entry.inflight ?? reconciling ?? Promise.resolve()
    }
    if (entry.inflight) {
      const promoting = options?.reason !== "prefetch" && entry.snapshot.loadingKind === "prefetch"
      if (!promoting) return entry.inflight
      this.patchEntry(entry, { loadingKind: "initial" })
      const generation = entry.snapshot.generation
      const sdkEpoch = this.sdkEpoch
      const inflight = entry.inflight
      return inflight.then(async () => {
        if (this.disposed || this.sdkEpoch !== sdkEpoch || entry.snapshot.generation !== generation) return
        if (this.childStores.getChild(normalized.directory) !== store || entry.inboxSeeded) return
        await this.reconcilePrefetchedInbox(normalized, entry, store)
      })
    }
    if (options?.force) this.bumpGeneration(entry)
    const kind: SessionMessageLoadKind = options?.reason === "prefetch" ? "prefetch" : "initial"
    const startedBeforeOpenCode = this.openCodeStartup.isStarting()
    const opening = kind !== "prefetch" || options?.opening === true
    return this.startLoad(normalized, entry, store, kind, async (isCurrent, performance) => {
      try {
        await this.loadInitial(normalized, entry, store, isCurrent, performance, kind !== "prefetch", opening)
      } catch (error) {
        if (!startedBeforeOpenCode || entry.snapshot.loadingKind === "prefetch" || !isCurrent()) throw error
        await this.openCodeStartup.waitForConnection()
        if (!isCurrent()) return
        await this.loadInitial(normalized, entry, store, isCurrent, performance, kind !== "prefetch", opening)
      }
    })
  }

  markHistoryStale(): void {
    for (const entry of this.entries.values()) {
      if (!entry.snapshot.resolved || entry.verifiedEpoch < this.historyEpoch) continue
      const messages = this.childStores.getChild(entry.target.directory)?.getState().message[entry.target.sessionID] ?? []
      const confirmed = messages.filter((message) => !isUndelivered(message, entry.optimistic))
      entry.gapAnchorID = confirmed.at(-1)?.id ?? null
    }
    this.historyEpoch += 1
  }

  revalidateIfStale(target: SessionMessageTarget): boolean {
    const normalized = this.normalizeTarget(target)
    if (!normalized || this.disposed) return false
    const entry = this.entries.get(this.keyFor(normalized))
    if (!entry?.snapshot.resolved || entry.inflight || entry.verifiedEpoch >= this.historyEpoch) return false
    void this.refreshTail(normalized, STALE_HISTORY_TAIL_LIMIT)
    return true
  }

  prefetch(target: SessionMessageTarget, options?: { opening?: boolean }): Promise<void> {
    const normalized = this.normalizeTarget(target)
    if (!normalized || this.disposed) return Promise.resolve()
    this.childStores.ensureChild(normalized.directory, { bootstrap: false })
    if (this.retention && !this.retention.admitPrefetch(normalized)) return Promise.resolve()
    return this.ensure(normalized, { reason: "prefetch", opening: options?.opening })
  }

  async loadUntil(
    target: SessionMessageTarget,
    requirement: SessionMessageRequirement,
    options?: { signal?: AbortSignal },
  ): Promise<boolean> {
    const release = this.retainSessionHistory(target)
    try {
      return await this.seekRequirement(target, requirement, options?.signal)
    } finally {
      release()
    }
  }

  private async seekRequirement(
    target: SessionMessageTarget,
    requirement: SessionMessageRequirement,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const normalized = this.normalizeTarget(target)
    if (!normalized || this.disposed) return false
    if (signal?.aborted) return false
    const entry = this.getEntry(normalized)
    const store = this.childStores.ensureChild(normalized.directory, { bootstrap: false })
    const context = this.captureLoadContext(normalized, entry, store)
    if (hasSessionMessageRequirement(store.getState().message[normalized.sessionID] ?? [], requirement, entry.snapshot.complete)) return true
    const initial = entry.snapshot
    const needsCoverage = !initial.resolved || (!initial.complete && !initial.cursor)
    let ensureSdkEpoch = this.sdkEpoch
    await this.ensure(normalized, { force: needsCoverage, reason: "navigation" })
    while (
      !signal?.aborted
      && this.isCurrentLoadContext(normalized, context)
      && this.sdkEpoch !== ensureSdkEpoch
      && (!entry.snapshot.resolved || (!entry.snapshot.complete && !entry.snapshot.cursor))
    ) {
      ensureSdkEpoch = this.sdkEpoch
      await this.ensure(normalized, { force: true, reason: "navigation" })
    }

    if (signal?.aborted || !this.isCurrentLoadContext(normalized, context)) return false
    if (hasSessionMessageRequirement(store.getState().message[normalized.sessionID] ?? [], requirement, entry.snapshot.complete)) return true
    const initialResult = this.getSnapshot(normalized)
    let retryFailedCursor = initialResult.status === "error"
      && initialResult.resolved
      && !initialResult.complete
      && Boolean(initialResult.cursor)
    if (initialResult.status === "error" && !retryFailedCursor) {
      throw initialResult.error ?? new Error("Session message loading failed")
    }

    const visitedCursors = new Set<string>()
    while (
      !this.disposed
      && !signal?.aborted
      && this.isCurrentLoadContext(normalized, context)
    ) {
      if (hasSessionMessageRequirement(store.getState().message[normalized.sessionID] ?? [], requirement, entry.snapshot.complete)) return true
      const snapshot = entry.snapshot
      if (snapshot.status === "error") {
        if (!retryFailedCursor || !snapshot.cursor) {
          throw snapshot.error ?? new Error("Session message loading failed")
        }
        retryFailedCursor = false
      }
      if (snapshot.complete || !snapshot.cursor) return false
      if (visitedCursors.has(snapshot.cursor)) return false
      const cursor = snapshot.cursor
      visitedCursors.add(cursor)
      await this.loadOlderAtCursor(normalized, cursor, context)
    }
    return false
  }

  loadOlder(target: SessionMessageTarget): Promise<void> {
    return this.loadOlderPage(target, "interactive")
  }

  private loadOlderPage(target: SessionMessageTarget, mode: "interactive" | "complete"): Promise<void> {
    const normalized = this.normalizeTarget(target)
    if (!normalized || this.disposed) return Promise.resolve()
    const entry = this.getEntry(normalized)
    if (entry.snapshot.complete || !entry.snapshot.cursor) return Promise.resolve()
    const cursor = entry.snapshot.cursor
    const store = this.childStores.ensureChild(normalized.directory, { bootstrap: false })
    return this.loadOlderAtCursor(normalized, cursor, this.captureLoadContext(normalized, entry, store), mode)
  }

  private async loadOlderAtCursor(target: SessionMessageTarget, expectedCursor: string, context: LoadContext, mode: "interactive" | "complete" = "complete"): Promise<void> {
    const entry = context.entry

    while (true) {
      if (!this.isCurrentLoadContext(target, context)) return
      if (entry.snapshot.complete || entry.snapshot.cursor !== expectedCursor) return

      const inflight = entry.inflight
      if (inflight) {
        const inflightSdkEpoch = this.sdkEpoch
        const isSameOlderPage = entry.snapshot.loadingKind === "older"
          && entry.inflightCursor === expectedCursor
        await inflight
        if (!this.isCurrentLoadContext(target, context)) return
        if (isSameOlderPage && this.sdkEpoch === inflightSdkEpoch) return
        continue
      }

      if (!this.isCurrentLoadContext(target, context)) return
      if (entry.snapshot.complete || entry.snapshot.cursor !== expectedCursor) return
      const requestSdkEpoch = this.sdkEpoch
      await this.startLoad(target, entry, context.store, "older", async (isCurrent, performance) => {
        const settled = await readSettledIDs(this.sdk, target, inboxCandidateIDs([], entry.optimistic))
        if (!isCurrent()) return
        const page = await this.pages.fetchOlder(target, expectedCursor, mode, isCurrent, performance)
        if (!page || !isCurrent()) return
        dropShadowsOutsidePage(entry.optimistic, settled, page, context.store.getState().message[target.sessionID])
        const committed = commitPage(target, entry, context.store, page, "prepend", isCurrent)
        if (!committed || !isCurrent()) return
        this.patchEntry(entry, {
          olderCompletedReplyIds: new Set([
            ...entry.snapshot.olderCompletedReplyIds,
            ...findCompletedReplyIds(page.session.map((info) => ({ info, parts: page.partsByMessageID.get(info.id) ?? [] }))),
          ]),
          status: "ready",
          loadingKind: null,
          error: null,
          resolved: true,
          limit: Math.max(entry.snapshot.limit, committed.messages.length),
          cursor: page.cursor,
          complete: page.complete,
          updatedAt: Date.now(),
        })
        this.persistCoverage(target, entry.snapshot)
      }, expectedCursor)
      if (!this.isCurrentLoadContext(target, context)) return
      if (this.sdkEpoch === requestSdkEpoch) return
    }
  }

  async loadComplete(target: SessionMessageTarget): Promise<void> {
    const normalized = this.normalizeTarget(target)
    if (!normalized || this.disposed) throw new Error("Session message loader is unavailable")
    const release = this.retainSessionHistory(normalized)
    try {
      const initial = this.getSnapshot(normalized)
      await this.ensure(normalized, { force: !initial.resolved })

      const visitedCursors = new Set<string>()
      while (true) {
        const snapshot = this.getSnapshot(normalized)
        if (snapshot.status === "error") throw snapshot.error ?? new Error("Session history could not be loaded")
        if (snapshot.complete) return
        if (!snapshot.cursor) throw new Error("Session history coverage is unresolved")
        if (visitedCursors.has(snapshot.cursor)) {
          throw new Error("Session history pagination made no progress")
        }
        visitedCursors.add(snapshot.cursor)

        await this.loadOlderPage(normalized, "complete")
      }
    } finally {
      release()
    }
  }

  refreshTail(target: SessionMessageTarget, limit: number): Promise<void> {
    const normalized = this.normalizeTarget(target)
    if (!normalized || this.disposed) return Promise.resolve()
    const entry = this.getEntry(normalized)
    if (entry.inflight) {
      entry.queuedRefreshLimit = Math.max(entry.queuedRefreshLimit, limit)
      if (entry.queuedRefresh) return entry.queuedRefresh
      const inflight = entry.inflight
      const entryKey = this.keyFor(normalized)
      const generation = entry.snapshot.generation
      const sdkEpoch = this.sdkEpoch
      const clearQueuedRefresh = () => {
        if (entry.queuedRefresh !== queuedRefresh) return
        entry.queuedRefresh = null
        entry.queuedRefreshLimit = 0
      }
      const queuedRefresh = inflight.then(() => {
        if (
          this.disposed
          || this.sdkEpoch !== sdkEpoch
          || entry.snapshot.generation !== generation
          || this.entries.get(entryKey) !== entry
        ) {
          clearQueuedRefresh()
          return
        }
        const refreshLimit = entry.queuedRefreshLimit
        clearQueuedRefresh()
        return this.refreshTail(normalized, refreshLimit)
      })
      entry.queuedRefresh = queuedRefresh
      return queuedRefresh
    }
    const store = this.childStores.ensureChild(normalized.directory, { bootstrap: false })
    this.bumpGeneration(entry)
    return this.startLoad(normalized, entry, store, "refresh", async (isCurrent, performance) => {
      const epoch = this.historyEpoch
      const previousCoverage = entry.snapshot.resolved
        ? { cursor: entry.snapshot.cursor, complete: entry.snapshot.complete }
        : null
      const held = store.getState().message[normalized.sessionID] ?? []
      const heldBeforeRead = new Map(held.map((message) => [message.id, message.time.created] as const))
      const joinIDs = entry.verifiedEpoch < epoch
        ? new Set(entry.gapAnchorID ? [entry.gapAnchorID] : [])
        : new Set(held.filter((message) => !isUndelivered(message, entry.optimistic)).map((message) => message.id))
      retireDeliveredShadows(held, entry.optimistic)
      const settled = await readSettledIDs(this.sdk, normalized, inboxCandidateIDs(held, entry.optimistic))
      let page = await this.pages.fetchPage(normalized, Math.max(1, limit), undefined, "refresh", performance)
      if (!isCurrent()) return
      let replacesCache = false
      if (previousCoverage) {
        const joinsCache = (window: FetchedPage) => window.session.some((message) => joinIDs.has(message.id))
        const window = await this.pages.extendWindow(normalized, page, {
          isSatisfied: (candidate) => joinsCache(candidate) || hasInitialTurns(candidate.session),
          targetTurns: INITIAL_USER_TURNS,
        }, isCurrent, performance)
        if (!window) return
        page = window
        replacesCache = !page.complete && !joinsCache(page)
      }
      dropShadowsOutsidePage(entry.optimistic, settled, page)
      const committed = commitPage(normalized, entry, store, page, replacesCache ? "replace" : "merge", isCurrent, heldBeforeRead, settled)
      if (!committed || !isCurrent()) return
      entry.verifiedEpoch = Math.max(entry.verifiedEpoch, epoch)
      const coverage = replacesCache || page.complete || !previousCoverage ? page : previousCoverage
      this.patchEntry(entry, {
        status: "ready",
        loadingKind: null,
        error: null,
        resolved: true,
        limit: replacesCache ? committed.messages.length : Math.max(entry.snapshot.limit, committed.messages.length),
        cursor: coverage.cursor,
        complete: coverage.complete,
        updatedAt: Date.now(),
      })
      this.persistCoverage(normalized, entry.snapshot)
      await seedPendingInbox(this.sdk, normalized, entry, store, isCurrent)
    })
  }

  refreshComplete(target: SessionMessageTarget): Promise<void> {
    const normalized = this.normalizeTarget(target)
    if (!normalized || this.disposed) return Promise.resolve()
    const entry = this.getEntry(normalized)
    if (entry.inflight) {
      const generation = entry.snapshot.generation
      const sdkEpoch = this.sdkEpoch
      return entry.inflight.then(() => {
        if (this.disposed || this.sdkEpoch !== sdkEpoch || entry.snapshot.generation !== generation
          || this.entries.get(this.keyFor(normalized)) !== entry) return
        return this.refreshComplete(normalized)
      })
    }
    const store = this.childStores.ensureChild(normalized.directory, { bootstrap: false })
    this.bumpGeneration(entry)
    return this.startLoad(normalized, entry, store, "refresh", async (isCurrent, performance) => {
      const held = store.getState().message[normalized.sessionID] ?? []
      const heldBeforeRead = new Map(held.map((message) => [message.id, message.time.created]))
      const page = await this.pages.fetchComplete(normalized, isCurrent, performance)
      if (!page || !isCurrent()) return
      const committed = commitPage(normalized, entry, store, page, "replace", isCurrent, heldBeforeRead)
      if (!committed || !isCurrent()) return
      this.patchEntry(entry, {
        status: "ready",
        loadingKind: null,
        error: null,
        resolved: true,
        limit: committed.messages.length,
        cursor: page.cursor,
        complete: page.complete,
        updatedAt: Date.now(),
      })
      this.persistCoverage(normalized, entry.snapshot)
    })
  }

  getSnapshot(target: SessionMessageTarget): SessionMessageLoadState {
    const normalized = this.normalizeTarget(target)
    return normalized ? this.getEntry(normalized).snapshot : EMPTY_SESSION_MESSAGE_LOAD_STATE
  }

  coversHistory(target: SessionMessageTarget): boolean {
    const normalized = this.normalizeTarget(target)
    const entry = normalized ? this.entries.get(this.keyFor(normalized)) : undefined
    return Boolean(entry && entryCoversHistory(entry))
  }

  subscribe(target: SessionMessageTarget, listener: () => void): () => void {
    const normalized = this.normalizeTarget(target)
    if (!normalized) return () => undefined
    const entry = this.getEntry(normalized)
    entry.listeners.add(listener)
    return () => entry.listeners.delete(listener)
  }

  optimisticAdd(input: SessionMessageTarget & { message: Message; parts: Part[] }): void {
    const target = this.normalizeTarget(input)
    if (!target) return
    const entry = this.getEntry(target)
    entry.optimistic.set(input.message.id, { message: input.message, parts: filterIdentifiedParts(input.parts) })
    const store = this.childStores.ensureChild(target.directory, { bootstrap: false })
    const current = store.getState()
    const messages = current.message[target.sessionID] ? [...current.message[target.sessionID]] : []
    if (findMessageIndex(messages, input.message.id) < 0) {
      insertMessageInEventOrder(messages, input.message)
    }
    store.setState({
      message: { ...current.message, [target.sessionID]: messages },
      part: { ...current.part, [input.message.id]: filterIdentifiedParts(input.parts) },
    })
  }

  optimisticRemove(input: SessionMessageTarget & { messageID: string }): void {
    const target = this.normalizeTarget(input)
    if (!target) return
    const entry = this.getEntry(target)
    entry.optimistic.delete(input.messageID)
    const store = this.childStores.ensureChild(target.directory, { bootstrap: false })
    const current = store.getState()
    const existing = current.message[target.sessionID]
    const messages = existing ? existing.filter((message) => message.id !== input.messageID) : undefined
    const part = { ...current.part }
    delete part[input.messageID]
    store.setState({
      ...(messages ? { message: { ...current.message, [target.sessionID]: messages } } : {}),
      part,
    })
  }

  optimisticAdmit(input: SessionMessageTarget & { messageID: string }): void {
    const target = this.normalizeTarget(input)
    const item = target && this.getEntry(target).optimistic.get(input.messageID)
    if (target && item) this.getEntry(target).optimistic.set(input.messageID, { ...item, admitted: true })
  }

  optimisticConfirm(input: SessionMessageTarget & { messageID: string }): void {
    const target = this.normalizeTarget(input)
    if (!target) return
    this.getEntry(target).optimistic.delete(input.messageID)
  }

  invalidateSession(target: SessionMessageTarget, preservedMessages: readonly Message[] = []): void {
    const normalized = this.normalizeTarget(target)
    if (!normalized) return
    clearSessionPrefetch(normalized.directory, [normalized.sessionID], this.runtimeKey)
    const entry = this.entries.get(this.keyFor(normalized))
    if (!entry) return
    entry.lifecycleGeneration += 1
    this.bumpGeneration(entry)
    entry.inflight = null
    const preservedIDs = new Set(preservedMessages.map((message) => message.id))
    entry.inflightCursor = undefined
    for (const messageID of entry.optimistic.keys()) {
      if (!preservedIDs.has(messageID)) entry.optimistic.delete(messageID)
    }
    const windowSurvives = entry.snapshot.resolved
      && preservedMessages.some((message) => !entry.optimistic.has(message.id))
    entry.snapshot = windowSurvives
      ? { ...entry.snapshot, status: "ready", loadingKind: null, error: null }
      : createDefaultState(entry.snapshot.generation)
    this.notify(entry)
  }

  invalidateDirectory(directory: string): void {
    const normalizedDirectory = normalizePath(directory)
    if (!normalizedDirectory) return
    const prefix = `${this.runtimeKey}\n${normalizedDirectory}\n`
    clearDirectorySessionPrefetch(normalizedDirectory, this.runtimeKey)
    for (const [key, entry] of this.entries) {
      if (!key.startsWith(prefix)) continue
      entry.lifecycleGeneration += 1
      this.bumpGeneration(entry)
      entry.inflight = null
      entry.inflightCursor = undefined
      entry.optimistic.clear()
      this.entries.delete(key)
      this.notify(entry)
    }
  }

  dispose(): void {
    this.disposed = true
    this.retention?.dispose()
    this.retention = null
    this.sdkEpoch += 1
    for (const entry of this.entries.values()) {
      this.bumpGeneration(entry)
      entry.inflight = null
      entry.inflightCursor = undefined
      entry.optimistic.clear()
      this.notify(entry)
    }
    this.entries.clear()
    clearRuntimeSessionPrefetch(this.runtimeKey)
  }

  private normalizeTarget(target: SessionMessageTarget): SessionMessageTarget | null {
    const directory = normalizePath(target.directory)
    if (!directory || !target.sessionID) return null
    return { directory, sessionID: target.sessionID }
  }

  private keyFor(target: SessionMessageTarget): string {
    return `${this.runtimeKey}\n${target.directory}\n${target.sessionID}`
  }

  private captureLoadContext(
    target: SessionMessageTarget,
    entry: LoaderEntry,
    store: LoadContext["store"],
  ): LoadContext {
    return {
      entry,
      entryKey: this.keyFor(target),
      store,
      lifecycleGeneration: entry.lifecycleGeneration,
    }
  }

  private isCurrentLoadContext(target: SessionMessageTarget, context: LoadContext): boolean {
    return !this.disposed
      && context.entry.lifecycleGeneration === context.lifecycleGeneration
      && this.entries.get(context.entryKey) === context.entry
      && this.childStores.getChild(target.directory) === context.store
  }

  private getEntry(target: SessionMessageTarget): LoaderEntry {
    const key = this.keyFor(target)
    const existing = this.entries.get(key)
    if (existing) return existing
    const prefetched = getSessionPrefetch(target.directory, target.sessionID, this.runtimeKey)
    const entry: LoaderEntry = {
      target: { directory: target.directory, sessionID: target.sessionID },
      snapshot: prefetched
        ? {
            ...createDefaultState(),
            status: "ready",
            resolved: true,
            limit: prefetched.limit,
            cursor: prefetched.cursor,
            complete: prefetched.complete,
            updatedAt: prefetched.at,
          }
        : createDefaultState(),
      listeners: new Set(),
      inflight: null,
      inflightCursor: undefined,
      lifecycleGeneration: 0,
      queuedRefresh: null,
      queuedRefreshLimit: 0,
      optimistic: new Map(),
      evicted: false,
      verifiedEpoch: 0,
      gapAnchorID: null,
      inboxSeeded: false,
    }
    this.entries.set(key, entry)
    return entry
  }

  private patchEntry(entry: LoaderEntry, patch: Partial<SessionMessageLoadState>): void {
    entry.snapshot = { ...entry.snapshot, ...patch }
    this.notify(entry)
  }

  private bumpGeneration(entry: LoaderEntry): number {
    const generation = entry.snapshot.generation + 1
    entry.snapshot = { ...entry.snapshot, generation }
    return generation
  }

  private notify(entry: LoaderEntry): void {
    for (const listener of entry.listeners) listener()
  }

  private startLoad(
    target: SessionMessageTarget,
    entry: LoaderEntry,
    store: { getState: () => DirectoryStore; setState: DirectoryStoreSetter },
    kind: SessionMessageLoadKind,
    run: (isCurrent: () => boolean, performance: LoadPerformanceDetails) => Promise<void>,
    requestCursor?: string,
  ): Promise<void> {
    const generation = entry.snapshot.generation
    const sdkEpoch = this.sdkEpoch
    const finishPerformanceEvent = startSessionLoadPerformanceEvent({
      operation: kind === "prefetch" ? "session-prefetch" : `session-messages.${kind}`,
      caller: kind,
    })
    const isCurrent = () => (
      !this.disposed
      && this.sdkEpoch === sdkEpoch
      && entry.snapshot.generation === generation
      && this.childStores.getChild(target.directory) === store
    )
    const performance = { retryCount: 0, recordCount: 0 }
    entry.inflightCursor = requestCursor
    this.patchEntry(entry, { status: "loading", loadingKind: kind, error: null })
    let loadPromise: Promise<void>
    try {
      loadPromise = run(isCurrent, performance)
    } catch (error) {
      loadPromise = Promise.reject(error)
    }
    const promise = loadPromise
      .then(() => finishPerformanceEvent(isCurrent() ? "complete" : "stale", performance))
      .catch((error: unknown) => {
        if (!isCurrent()) {
          finishPerformanceEvent("stale", performance)
          return
        }
        finishPerformanceEvent("error", performance)
        this.patchEntry(entry, {
          status: "error",
          loadingKind: null,
          error: toLoadError(error),
        })
      })
      .finally(() => {
        this.scheduleCacheRetention(target.directory)
        if (entry.inflight === promise) {
          entry.inflight = null
          entry.inflightCursor = undefined
        }
      })
    entry.inflight = promise
    return promise
  }

  private async loadInitial(
    target: SessionMessageTarget,
    entry: LoaderEntry,
    store: { getState: () => DirectoryStore; setState: DirectoryStoreSetter },
    isCurrent: () => boolean,
    performance?: LoadPerformanceDetails,
    foreground = true,
    opening = foreground,
  ): Promise<void> {
    const epoch = this.historyEpoch
    const held = store.getState().message[target.sessionID] ?? []
    const storeMessageCount = held.length
    const coldNavigation = (storeMessageCount === 0 || entry.evicted) && !this.historyReaders.get(this.keyFor(target))
    const wholeWindow = coldNavigation && opening && !isConstrainedRuntime()
    const firstLimit = wholeWindow
      ? Math.max(entry.snapshot.limit, storeMessageCount, MAX_MESSAGE_PAGE_SIZE)
      : Math.max(entry.snapshot.limit, storeMessageCount, getInitialPageSize())
    retireDeliveredShadows(held, entry.optimistic)
    const candidates = foreground ? inboxCandidateIDs(held, entry.optimistic) : []
    const settled = candidates.length > 0 ? await readSettledIDs(this.sdk, target, candidates) : []
    if (candidates.length > 0 && !isCurrent()) return
    const firstPage = await this.pages.fetchPage(target, firstLimit, undefined, "initial-page", performance)
    if (!isCurrent()) return
    const extended = await this.pages.extendWindow(target, firstPage, coldNavigation
      ? { isSatisfied: (window) => hasInitialTurns(window.session), targetTurns: INITIAL_USER_TURNS }
      : { isSatisfied: (window) => hasUserMessage(window.session), targetTurns: 1 }, isCurrent, performance)
    if (!extended) return
    const window = wholeWindow ? trimToColdWindow(extended, getInitialPageSize()) : extended
    const acceptedPage = fitPageToCachedWindow(store.getState(), target.sessionID, window)
    dropShadowsOutsidePage(entry.optimistic, settled, acceptedPage)
    const committed = commitPage(target, entry, store, acceptedPage, "initial", isCurrent, new Map(), settled)
    if (!committed || !isCurrent()) return
    entry.evicted = false
    entry.verifiedEpoch = Math.max(entry.verifiedEpoch, epoch)
    this.patchEntry(entry, {
      status: "ready",
      loadingKind: null,
      error: null,
      resolved: true,
      limit: committed.messages.length,
      cursor: acceptedPage.cursor,
      complete: acceptedPage.complete,
      updatedAt: Date.now(),
    })
    this.persistCoverage(target, entry.snapshot)
    if (foreground) await seedPendingInbox(this.sdk, target, entry, store, isCurrent)
  }

  private async reconcilePrefetchedInbox(
    target: SessionMessageTarget,
    entry: LoaderEntry,
    store: { getState: () => DirectoryStore; setState: DirectoryStoreSetter },
  ): Promise<void> {
    const generation = entry.snapshot.generation
    const sdkEpoch = this.sdkEpoch
    const isCurrent = () => (
      !this.disposed
      && this.sdkEpoch === sdkEpoch
      && entry.snapshot.generation === generation
      && this.childStores.getChild(target.directory) === store
    )
    const candidates = inboxCandidateIDs(store.getState().message[target.sessionID] ?? [], entry.optimistic)
    await seedPendingInbox(this.sdk, target, entry, store, isCurrent, candidates, () => this.refreshTail(target, STALE_HISTORY_TAIL_LIMIT))
  }

  private persistCoverage(target: SessionMessageTarget, state: SessionMessageLoadState): void {
    setSessionPrefetch({
      directory: target.directory,
      sessionID: target.sessionID,
      limit: state.limit,
      cursor: state.cursor,
      complete: state.complete,
      at: state.updatedAt,
      runtimeKey: this.runtimeKey,
    })
  }
}

export type DirectoryStoreSetter = (
  partial: Partial<DirectoryStore> | ((state: DirectoryStore) => Partial<DirectoryStore> | DirectoryStore),
) => void

let imperativeLoader: SessionMessageLoader | null = null

export function setImperativeSessionMessageLoader(loader: SessionMessageLoader | null): void {
  imperativeLoader = loader
}

export function getImperativeSessionMessageLoader(): SessionMessageLoader | null {
  return imperativeLoader
}
