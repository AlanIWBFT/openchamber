import fs from 'fs';
import path from 'path';
import { OpenCode } from '@opencode/client';
import { reportContext } from './context.js';
import { z } from 'zod';
import { unwrapOpenCodeResponse } from '../opencode/response-envelope.js';
import { createHubSubscription } from '../event-stream/hub-subscription.js';
import { createSessionActivityProbe } from '../opencode/session-activity.js';
import { createDispatchResultStore } from './store.js';
import { createTeamStanding, type LeadReportSources } from './team-standing.js';
import { combinedOutcome, NOTHING_LEFT_NOTICE, NEXT_TURN_NOTICE, stillRunningNotice, WAIT_LIMIT_MS } from './result-text.js';
import { createOwnWork, type OwnWorkSources } from './own-work.js';
import { createBoundWaitReads } from './bound-wait-reads.js';
import { archivedEventSchema, deletedEventSchema, dispatchEventSchema, statusEventSchema } from './events.js';
import { sessionReportMetadataSchema, type SessionReport } from './report.js';
import { assignmentReader, holdAnswers, idleRecordSchema, measureAssignment } from './assignment.js';
import { mergeAsked, owesAnswerNow, type SentPrompt } from './asked.js';
import { requestedTurn, latestIdleId, realIdleId, turnsAfter, withOlderRecords, type FollowedTurn } from './turns.js';
import { followerOrder, messagePageSchema, prepareResults, readDispatchRecords, recordIdSchema, requestMessage, type ReadyResult } from './requests.js';
import { createTickTimers } from './tick-timers.js';
import { advanceFollower, afterIdleSchema, createDispatchEntries, deferContinuation, restoreEntries, sessionIdSchema, storedFileSchema, timeSchema, type DispatchEntry } from './entries.js';
import { admittedResultSchema, annotateFollower, createParentDelivery, includeContext } from './parent-delivery.js';
import { createStatusDelivery, openTurnDeadline } from './status-delivery.js';
import { buildDispatchResultMessage, createMessageId } from './message.js';
import { createTakeoverReporter, ownerKeyOf, ownerKeyOfSession, remoteEntryOwnerSchema, takeoverMessage, type DispatchOutbox, type RemoteEntryOwner } from './remote-owner.js';

export { buildDispatchResultMessage, createMessageId, escapeAttribute, type DispatchOutcome, type DispatchResultMessage } from './message.js';
import { BUSY_PARENT_RECHECK_MS, createBusyParentGate } from './busy-parent.js';

const FILE_NAME = 'dispatch-results.json';
const FILE_VERSION = 1;
const MAX_ENTRIES = 200;
const QUIET_MS = 500;
const SETTLE_RECHECK_MS = 2_000;
const SETTLE_RECHECKS = 3;
const RETRY_BASE_DELAY_MS = 2_000;
const RETRY_MAX_DELAY_MS = 60_000;
const FETCH_TIMEOUT_MS = 15_000;
const MESSAGE_PAGE_LIMIT = 50;
const MAX_FOLLOWED_DELIVERIES = 5;

const inboxIdsSchema = z.array(recordIdSchema);
const sessionRecordSchema = z.object({
  location: z.object({ directory: z.string().min(1) }).optional().catch(undefined),
  title: z.string().optional(),
  time: z.object({ archived: z.number().nullish() }).optional(),
  metadata: z.unknown().optional(),
  permissions: z.array(z.json()).optional(),
});
export type DispatchPermissionRule = NonNullable<z.output<typeof sessionRecordSchema>['permissions']>[number];

const errorCodeSchema = z.object({ code: z.string() });

export type { DispatchEntry } from './entries.js';

export interface DispatchRegistration {
  parentSessionId: string;
  sessionId: string;
  dispatchedAt: number;
  afterIdleId?: string | null;
  inheritedThrough?: string;
  remoteOwner?: RemoteEntryOwner;
  requiresOwner?: true;
  follow?: boolean;
  chosenByAuto?: true;
  prompt?: SentPrompt;
}

export type ParentMessage = Pick<DispatchRegistration, 'parentSessionId' | 'sessionId' | 'dispatchedAt' | 'remoteOwner'> & { prompt: SentPrompt };

export interface DispatchResultsOptions extends LeadReportSources {
  globalEventHub: {
    subscribeEvent: (listener: (event: DispatchEventSource) => void) => () => void;
    subscribeStatus: (listener: (status: { type: string }) => void) => () => void;
    isConnected?: () => boolean;
  };
  buildOpenCodeUrl: (fetchPath: string, query: string) => string | URL;
  getOpenCodeAuthHeaders: () => Record<string, string>;
  dataDir: string;
  isSessionArchived?: (sessionId: string) => boolean | Promise<boolean>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  quietMs?: number;
  retryDelayMs?: (failures: number) => number;
  settleRecheckMs?: number;
  waitCheckMs?: number;
  waitGraceMs?: number;
  ownWorkSources?: () => OwnWorkSources;
  outbox?: () => DispatchOutbox | null;
  machineLabel?: () => string;
}

export type WatchedSession =
  | { kind: 'running'; title: string; ownerId: string | null; archived: boolean; active: ReadonlySet<string>; report: SessionReport | null }
  | { kind: 'deleted' }
  | { kind: 'ended'; title: string; records: unknown[]; ownerId: string | null; archived: boolean; active: ReadonlySet<string>; report: SessionReport | null; newestIdleId: string | null;
    assignments: ReturnType<typeof assignmentReader>; context: (idleId: string) => Promise<string | undefined>; outOfInbox: Set<string> };

interface DispatchEventSource {
  translated?: () => unknown[];
}

const hasMessage = (value: unknown): value is { message: unknown } =>
  value !== null && (typeof value === 'object' || typeof value === 'function') && 'message' in value;

const hasStatus = (value: unknown): value is { status: unknown } =>
  value !== null && (typeof value === 'object' || typeof value === 'function') && 'status' in value;

const parsedData = <Data>(parsed: z.ZodSafeParseResult<Data>) => parsed.success ? parsed.data : null;

const isDispatchEvent = (value: unknown): value is z.infer<typeof dispatchEventSchema> =>
  dispatchEventSchema.safeParse(value).success;

const retryDelay = (failures: number) => Math.min(RETRY_BASE_DELAY_MS * 2 ** Math.max(failures - 1, 0), RETRY_MAX_DELAY_MS);

const httpError = (message: string, status: number) => Object.assign(new Error(message), { status });

export function createDispatchResultsRuntime({
  watchReports,
  readRemoteTeam = async () => [],
  globalEventHub,
  buildOpenCodeUrl,
  getOpenCodeAuthHeaders,
  dataDir,
  isSessionArchived = async () => false,
  fetchImpl = fetch,
  now = Date.now,
  quietMs = QUIET_MS,
  retryDelayMs = retryDelay,
  settleRecheckMs = SETTLE_RECHECK_MS,
  waitCheckMs = 60_000,
  waitGraceMs = 30_000,
  ownWorkSources,
  outbox = () => null,
  machineLabel = () => 'its machine',
}: DispatchResultsOptions) {
  const filePath = path.join(dataDir, FILE_NAME);

  const { entries, allFor, pendingFor, retire } = createDispatchEntries();
  let stopped = false;
  const hub = createHubSubscription();
  const isOpenCodeConnected = () => globalEventHub.isConnected?.() ?? true;

  const timers = createTickTimers({ quietMs, canRun: (sessionId) => !stopped && allFor(sessionId).length > 0 && isOpenCodeConnected(), run: (sessionId) => tick(sessionId) });
  const { arm } = timers;
  const failures = new Map<string, number>();
  const settleChecks = new Map<string, number>();
  const ticking = new Set<string>();

  const readFile = async () => {
    let raw;
    try {
      raw = await fs.promises.readFile(filePath, 'utf8');
    } catch (error) {
      if (parsedData(errorCodeSchema.safeParse(error))?.code === 'ENOENT') return [];
      throw error;
    }
    let stored: z.infer<typeof storedFileSchema> | null = null;
    let reason: unknown;
    try {
      stored = parsedData(storedFileSchema.safeParse(JSON.parse(raw)));
    } catch (error) {
      reason = (hasMessage(error) ? error.message : undefined) ?? String(error);
    }
    if (!stored) {
      const backup = `${filePath}.corrupt-${now()}`;
      await fs.promises.rename(filePath, backup).catch(() => undefined);
      console.warn(`[dispatch-results] file was unreadable and moved to ${backup}: ${reason === undefined ? 'not a dispatch results file' : reason}`);
      return [];
    }
    return restoreEntries(stored);
  };

  const activityProbe = createSessionActivityProbe({ buildOpenCodeUrl, getOpenCodeAuthHeaders, timeoutMs: FETCH_TIMEOUT_MS, fetchImpl, signal: undefined });
  const busyHere = (sessionId: string) => timers.has(sessionId) || ticking.has(sessionId);
  const { load, register: saveRegistration, noteSent, persist, flush } = createDispatchResultStore({ filePath, entries, readFile, version: FILE_VERSION, maxEntries: MAX_ENTRIES, readRunning: activityProbe.fetchActiveSessionStatuses, busyHere });

  const openCodeRequest = async <Schema extends z.ZodType>(fetchPath: string, schema: Schema, { method = 'GET', body, query }: {
    method?: string;
    body?: object;
    query?: Record<string, string>;
  } = {}) => {
    const base = buildOpenCodeUrl(fetchPath, '');
    const search = new URLSearchParams(query || {}).toString();
    const headers = { Accept: 'application/json', ...getOpenCodeAuthHeaders() };
    const init: RequestInit = { method, headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) };
    if (body) {
      Object.assign(headers, { 'Content-Type': 'application/json' });
      init.body = JSON.stringify(body);
    }
    const response = await fetchImpl(search ? `${base}?${search}` : base, init);
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw httpError(`OpenCode ${method} ${fetchPath} failed with ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`, response.status);
    }
    return parsedData(schema.safeParse(unwrapOpenCodeResponse(await response.json().catch(() => null))));
  };

  const readRecord = (sessionId: string) => openCodeRequest(`/api/session/${encodeURIComponent(sessionId)}`, sessionRecordSchema);

  const readWatchedSession = async (sessionId: string): Promise<WatchedSession | null> => {
    const statuses = await activityProbe.fetchActiveSessionStatuses();
    if (!statuses) return null;
    const readPage = (cursor?: string) => {
      const limit = String(MESSAGE_PAGE_LIMIT);
      return openCodeRequest(`/api/session/${encodeURIComponent(sessionId)}/message`, messagePageSchema, { query: cursor ? { limit, cursor } : { limit, order: 'desc' } });
    };
    try {
      const active = new Set(Object.keys(statuses));
      if (statuses[sessionId]) {
        const session = await readRecord(sessionId);
        return session ? { kind: 'running', title: session.title?.trim() ?? '', ownerId: ownerKeyOfSession({ metadata: session.metadata }), archived: Boolean(session.time?.archived), active, report: sessionReportMetadataSchema.safeParse(session.metadata).data ?? null } : null;
      }
      const requests = pendingFor(sessionId).filter((entry) => entry.requestId);
      const outOfInbox = new Set<string>();
      const boundaries = new Set<string | null>();
      if (requests.length) {
        const inbox = await openCodeRequest(`/api/session/${encodeURIComponent(sessionId)}/inbox`, inboxIdsSchema);
        if (!inbox) return null;
        const queued = new Set(inbox.map(({ id }) => id));
        for (const { requestId, afterIdleId } of requests) {
          if (!requestId || queued.has(requestId)) continue;
          outOfInbox.add(requestId);
          boundaries.add(afterIdleId === undefined ? requestId : afterIdleId);
        }
      }
      let page = await readPage();
      const session = page && await readRecord(sessionId);
      if (!page || !session) return null;
      const report = sessionReportMetadataSchema.safeParse(session.metadata).data ?? null;
      const reportAfterIdleId = report?.afterIdleId;
      if (reportAfterIdleId && !page.data.some((record) => parsedData(recordIdSchema.safeParse(record))?.id === reportAfterIdleId)) {
        page = await readPage();
      }
      if (!page) return null;
      const ownerId = ownerKeyOfSession({ metadata: session.metadata });
      const follower = pendingFor(sessionId).sort(followerOrder).find((entry) => !entry.requestId && ownerKeyOf(entry) === ownerId);
      const records = !boundaries.size && follower?.afterIdleId === undefined && !follower?.inheritedThrough
        ? await withOlderRecords(page, MESSAGE_PAGE_LIMIT, pendingFor(sessionId).map((entry) => entry.afterIdleId), readPage)
        : await readDispatchRecords(page, follower, boundaries, readPage);
      if (!records) return null;
      const newestIdle = records.map((record) => parsedData(idleRecordSchema.safeParse(record))?.id).find(Boolean);
      const inheritedIdle = follower?.inheritedThrough ? follower.afterIdleId : null;
      const newestIdleId = newestIdle ? realIdleId(records, newestIdle) : inheritedIdle ?? null;
      const directory = session.location?.directory;
      const readings = new Map<string, Promise<string | undefined>>();
      const context = async (idleId: string) => {
        const previous = readings.get(idleId);
        if (previous) return previous;
        const client = directory ? OpenCode.make({ baseUrl: new URL(buildOpenCodeUrl('/api/info', '')).origin,
          headers: { ...getOpenCodeAuthHeaders(), 'x-opencode-directory': encodeURIComponent(directory) }, fetch: fetchImpl }) : undefined;
        const reading = reportContext(client, sessionId, records, latestIdleId(records, idleId), MESSAGE_PAGE_LIMIT);
        readings.set(idleId, reading);
        return reading;
      };
      const assignments = assignmentReader(records, !page.cursor?.next || page.data.length < MESSAGE_PAGE_LIMIT);
      return { kind: 'ended', title: session.title?.trim() ?? '', records, ownerId, archived: Boolean(session.time?.archived), active, report, newestIdleId, context, outOfInbox, assignments };
    } catch (error) {
      if (hasStatus(error) && error.status === 404) return { kind: 'deleted' };
      return null;
    }
  };

  const isCurrent = (entry: DispatchEntry) => !stopped && entries.get(entry.id) === entry;
  const { deliver, sendDeferred, isRefused, hasRefused, forgetRefused } = createParentDelivery({
    watchReports, outbox, now, isSessionArchived, isCurrent, retire, persist,
    postToParent: (sessionId, body) => openCodeRequest(`/api/session/${encodeURIComponent(sessionId)}/synthetic`, admittedResultSchema, { method: 'POST', body }),
  });
  const sendable = (sessionId: string) => pendingFor(sessionId).filter((entry) => !isRefused(entry));

  const nothingRunsSince = new Map<string, number>();
  const ownWork = createOwnWork({
    jobs: activityProbe,
    sources: ownWorkSources,
    dispatched: (sessionId, active) => [...new Set(Array.from(entries.values())
      .filter((entry) => !entry.deliveryOnly && !entry.remoteOwner && entry.parentSessionId === sessionId && (!entry.follow || active.has(entry.sessionId) || entry.held || entry.watching || entry.waiting))
      .map((entry) => entry.sessionId).concat(watchReports?.pendingChildren(sessionId) ?? []))],
    readShell: (shellId, directory) => readShell(shellId, directory),
  });

  const { readShell, readWork, boundWait } = createBoundWaitReads({
    fetchImpl, buildOpenCodeUrl, getOpenCodeAuthHeaders, timeoutMs: FETCH_TIMEOUT_MS, activityProbe,
    readOwnWork: (sessionId, active) => ownWork.read(sessionId, active), entries: () => entries.values(),
  });

  const holdOrNotice = async (entry: DispatchEntry, hasNewTurn: boolean, active: ReadonlySet<string>): Promise<{ hold: number } | { notice: string; watch?: true; blocked?: true }> => {
    const work = await ownWork.read(entry.sessionId, active);
    const onlyWatching = !hasNewTurn && !entry.held;
    if (onlyWatching && (work === null || work.running.length > 0)) {
      nothingRunsSince.delete(entry.id);
      return { hold: waitCheckMs };
    }
    if (work?.waitsOnAnswer && !onlyWatching) return { notice: '', blocked: true };
    if (work === null) return { notice: '' };
    if (work.running.length === 0) {
      if (hasNewTurn) return { notice: '' };
      const since = nothingRunsSince.get(entry.id) ?? now();
      nothingRunsSince.set(entry.id, since);
      const left = since + waitGraceMs - now();
      return left > 0 ? { hold: left } : { notice: NOTHING_LEFT_NOTICE };
    }
    nothingRunsSince.delete(entry.id);
    const left = (entry.held?.since ?? now()) + WAIT_LIMIT_MS - now();
    if (left > 0) return { hold: Math.min(left, waitCheckMs) };
    return { notice: stillRunningNotice(work.running), watch: true };
  };

  const mint = (entry: DispatchEntry, title: string, turns: FollowedTurn[], { notice, watch, blocked }: { notice: string; watch?: true; blocked?: boolean }) => {
    const target = turns.at(-1)?.idleId ?? entry.afterIdleId;
    entry.messageId = createMessageId(now());
    if (target) entry.targetIdleId = target;
    delete entry.watching;
    if (watch) entry.watching = true;
    entry.outgoing = buildDispatchResultMessage({ sessionId: entry.sessionId, title, ...combinedOutcome(turns, entry, notice), wakesLead: notice || blocked || owesAnswerNow(entry, turns) ? true : undefined });
    if (!turns.length && entry.held?.assignment) entry.outgoing.metadata.assignment = entry.held.assignment;
  };

  const readInbox = (sessionId: string) => openCodeRequest(`/api/session/${encodeURIComponent(sessionId)}/inbox`, z.array(z.unknown())).catch(() => null);

  const recordsQuietly = (entry: DispatchEntry) => Boolean(entry.remoteOwner || watchReports?.matches(entry.parentSessionId, entry.sessionId));
  const statusDelivery = createStatusDelivery({
    now, waitCheckMs, waitGraceMs, settleRecheckMs, nothingRunsSince, persist, createMessageId, readShell, readInbox,
    isCurrent, recordsQuietly,
    readOwnWork: (sessionId, active) => ownWork.read(sessionId, active),
    buildMessage: buildDispatchResultMessage,
    postToChild: async (sessionId, body) => { await openCodeRequest(`/api/session/${encodeURIComponent(sessionId)}/synthetic`, z.unknown(), { method: 'POST', body }); },
    readChild: async (sessionId) => {
      const session = await readRecord(sessionId);
      return session && { ownerId: ownerKeyOfSession(session), permissions: session.permissions ?? [] };
    },
    writePermissions: async (sessionId, permissions) => {
      await openCodeRequest(`/api/session/${encodeURIComponent(sessionId)}`, z.unknown(), { method: 'PATCH', body: { permissions } });
    },
  });

  const upgrading = new Set<string>();
  const upgradeChild = async (entry: DispatchEntry) => {
    if (upgrading.has(entry.id)) return;
    upgrading.add(entry.id);
    await statusDelivery.upgradeChild(entry).catch((cause: unknown) => {
      console.warn(`[dispatch-results] could not give ${entry.sessionId} the report tool; next start retries:`, (hasMessage(cause) ? cause.message : undefined) ?? cause);
    }).finally(() => upgrading.delete(entry.id));
  };
  const upgradeChildren = () => {
    for (const entry of entries.values()) if (entry.follow) void upgradeChild(entry);
  };

  const nextRetryDelay = (sessionId: string) => {
    const count = (failures.get(sessionId) ?? 0) + 1;
    failures.set(sessionId, count);
    return retryDelayMs(count);
  };
  const retryLater = (sessionId: string) => arm(sessionId, nextRetryDelay(sessionId));

  const scheduleNext = (sessionId: string, holdMs: number | undefined) => {
    if (hasRefused(sessionId)) {
      const delay = Math.min(nextRetryDelay(sessionId), holdMs ?? Infinity);
      if (!timers.hasEvent(sessionId)) arm(sessionId, delay);
      return;
    }
    failures.delete(sessionId);
    if (holdMs !== undefined) timers.poll(sessionId, holdMs);
  };

  const reconcileFollowers = (sessionId: string, watched: Exclude<WatchedSession, { kind: 'deleted' }>) => {
    const changed = new Set<string>();
    let follower: DispatchEntry | undefined;
    const ordered = pendingFor(sessionId).sort(followerOrder);
    for (const entry of ordered) {
      if (entry.requestId) continue;
      const owned = watched.ownerId === ownerKeyOf(entry);
      if (!owned) {
        if (isRefused(entry) || (!entry.follow && !entry.requiresOwner && !entry.inheritedThrough)) continue;
        retire(entry);
        changed.add(entry.id);
        console.log(`[dispatch-results] ${sessionId} no longer reports to ${entry.parentSessionId}`);
        continue;
      }
      if (entry.lastMessage) continue;
      if (follower) {
        if (entry.asked) changed.add(follower.id);
        mergeAsked(follower, entry.asked);
        retire(entry);
        changed.add(entry.id);
        continue;
      }
      if (!entry.follow) {
        if (watched.archived) continue;
        if (entry.afterIdleId !== undefined) entry.followFrom = entry.afterIdleId;
        delete entry.requiresOwner;
        entry.follow = true;
        changed.add(entry.id);
      }
      follower = entry;
    }
    if (watched.kind === 'ended' && follower) {
      let covered: Set<string> | undefined;
      for (const entry of ordered) {
        if (!entry.requestId || entry.messageId || ownerKeyOf(entry) !== watched.ownerId) continue;
        const turn = requestedTurn(watched.records, entry.requestId);
        if (!turn || turn === 'missing') continue;
        const start = follower.followFrom === undefined ? follower : { afterIdleId: follower.followFrom, dispatchedAt: follower.dispatchedAt };
        covered ??= new Set(turnsAfter(watched.records, start).map(({ idleId }) => idleId));
        if (!covered.has(turn.idleId)) continue;
        mergeAsked(follower, entry.asked);
        entries.delete(entry.id);
        changed.add(entry.id);
        changed.add(follower.id);
      }
    }
    return [...changed];
  };

  const holdQuiet = createBusyParentGate(activityProbe, recordsQuietly);
  const flushDeferred = async (entry: DispatchEntry) => {
    if (!await holdQuiet(entry)) await sendDeferred(entry);
    if (isCurrent(entry) && entry.deferred?.length && !timers.hasEvent(entry.sessionId)) arm(entry.sessionId, Math.min(waitCheckMs, BUSY_PARENT_RECHECK_MS));
  };
  const sendFollowed = async (entry: DispatchEntry, title: string, records: unknown[], report: SessionReport | null = null): Promise<'sent' | 'aborted' | { hold: number; newTurn: false }> => {
    if (entry.silent && await holdQuiet(entry)) {
      if (!await statusDelivery.joinWaitingAnswer(entry, title, records, report)) return { hold: Math.min(waitCheckMs, BUSY_PARENT_RECHECK_MS), newTurn: false };
    }
    const message = entry.outgoing
      ?? buildDispatchResultMessage({ sessionId: entry.sessionId, title, ...combinedOutcome(turnsAfter(records, entry, entry.targetIdleId), entry, '') });
    if (!entry.outgoing && entry.targetIdleId) message.metadata.assignment = measureAssignment(records, entry.targetIdleId);
    if (entry.closing || entry.unsent) {
      delete entry.unsent;
      await persist([entry.id]);
    }
    const result = await deliver(entry, message);
    if (result === 'aborted') return 'aborted' as const;
    nothingRunsSince.delete(entry.id);
    if (entry.interim && result !== 'parent-gone') {
      delete entry.interim;
      delete entry.messageId;
      delete entry.reportId;
      delete entry.outgoing;
      await persist([entry.id]);
      console.log(`[dispatch-results] told ${entry.parentSessionId} that the wait of ${entry.sessionId} is far past its estimate`);
      return 'sent' as const;
    }
    const cursor = entry.targetIdleId ?? turnsAfter(records, entry).at(-1)?.idleId;
    if (entry.closing || entry.lastMessage || result === 'parent-gone' || !cursor) {
      retire(entry, result === 'parent-gone');
    } else {
      advanceFollower(entry, cursor);
      delete entry.awaitingTurn;
    }
    await persist([entry.id]);
    console.log(`[dispatch-results] delivered the ${message.metadata.state} result of ${entry.sessionId} to ${entry.parentSessionId}`);
    return 'sent' as const;
  };

  const deliverFollowedTurns = async (entry: DispatchEntry, watched: Extract<WatchedSession, { kind: 'ended' }>): Promise<'sent' | 'nothing' | 'aborted' | { hold: number; newTurn: boolean }> => {
    const saved = Boolean(entry.messageId);
    let separated = false;
    if (!saved) {
      const turns = turnsAfter(watched.records, entry);
      const target = turns.at(-1);
      const byStatus = watched.archived ? await statusDelivery.mintArchived(entry, watched, turns) : await statusDelivery.decide(entry, watched, turns);
      if (byStatus === 'nothing-owed') {
        retire(entry);
        nothingRunsSince.delete(entry.id);
        await persist([entry.id]);
        return 'nothing';
      }
      if (byStatus !== 'legacy' && byStatus !== 'minted' && byStatus !== 'separated') return byStatus;
      if (byStatus === 'legacy') {
        if (!target && !entry.held && !entry.watching) return 'nothing';
        const verdict = !(target && owesAnswerNow(entry, turns)) && turns.every(({ outcome }) => outcome.state === 'completed')
          ? await holdOrNotice(entry, target !== undefined, watched.active)
          : { notice: '' };
        if ('hold' in verdict) {
          if (target) {
            holdAnswers(entry, turns, watched.assignments, target.idleId, now());
            await persist([entry.id]);
          }
          return { ...verdict, newTurn: target !== undefined };
        }
        mint(entry, watched.title, turns, verdict);
      }
      separated = byStatus === 'separated';
      await annotateFollower(entry, watched, separated);
    } else if (watched.archived && entry.silent && entry.outgoing && entry.targetIdleId && !entry.unsent && !entry.quiet?.includes(entry.targetIdleId)) {
      separated = watched.assignments.nextDispatch(entry, turnsAfter(watched.records, entry))?.previous === entry.targetIdleId;
    }
    if (separated && entry.silent && !recordsQuietly(entry)) {
      deferContinuation(entry);
      await persist([entry.id]);
      await flushDeferred(entry);
      return 'sent';
    }
    if (!saved) await persist([entry.id]);
    return sendFollowed(entry, watched.title, watched.records, watched.report);
  };

  const releaseWhileRunning = async (entry: DispatchEntry, { title, active }: Extract<WatchedSession, { kind: 'running' }>) => {
    if (!entry.held) return undefined;
    if (!entry.messageId) {
      const left = entry.held.since + WAIT_LIMIT_MS - now();
      const asks = (await ownWork.read(entry.sessionId, active))?.waitsOnAnswer === true;
      if (left > 0 && !asks) return Math.min(left, waitCheckMs);
      mint(entry, title, [], { notice: left > 0 ? '' : NEXT_TURN_NOTICE, blocked: asks });
      await persist([entry.id]);
    }
    if (entry.outgoing) {
      const outcome = await sendFollowed(entry, title, []);
      if (outcome !== 'sent' && outcome !== 'aborted') return Math.min(waitCheckMs, BUSY_PARENT_RECHECK_MS);
    }
    return undefined;
  };

  const releaseBeforeDropping = async (sessionId: string, { ownerId, title }: Extract<WatchedSession, { kind: 'running' | 'ended' }>) => {
    for (const entry of sendable(sessionId)) {
      const takenOver = Boolean(entry.remoteOwner && entry.follow);
      if ((!entry.held && !takenOver) || ownerKeyOf(entry) === ownerId) continue;
      if (!entry.messageId && takenOver) {
        entry.closing = true;
        entry.messageId = createMessageId(now());
        entry.outgoing = takeoverMessage(entry, title, machineLabel());
      } else if (!entry.messageId) {
        mint(entry, title, [], { notice: '' });
        await persist([entry.id]);
      }
      if (entry.outgoing) await sendFollowed(entry, title, []);
    }
  };

  const { readTeam, flushWhenNobodyWorks } = createTeamStanding({
    watchReports, readRemoteTeam, entries, load, readInbox,
    readRunning: activityProbe.fetchActiveSessionStatuses,
    isUnsettled: (sessionId) => ticking.has(sessionId) || timers.hasEvent(sessionId),
    isStopped: () => stopped,
  });

  async function tick(sessionId: string): Promise<void> {
    if (stopped || !isOpenCodeConnected() || allFor(sessionId).length === 0) return;
    if (ticking.has(sessionId)) return arm(sessionId);
    ticking.add(sessionId);
    const parents = new Set(allFor(sessionId).filter((entry) => !entry.remoteOwner).map((entry) => entry.parentSessionId));
    try {
      for (const entry of allFor(sessionId)) {
        if (entry.deferred?.length) await flushDeferred(entry);
        if (!isCurrent(entry) || !entry.outgoing) continue;
        const outcome = await sendFollowed(entry, '', []);
        if (outcome === 'aborted' && stopped) return;
        if (outcome !== 'sent' && outcome !== 'aborted') arm(sessionId, Math.min(waitCheckMs, BUSY_PARENT_RECHECK_MS));
      }
      if (!pendingFor(sessionId).length) return;
      const watched = await readWatchedSession(sessionId);
      if (watched === null) return retryLater(sessionId);
      if (watched.kind !== 'deleted') await releaseBeforeDropping(sessionId, watched);
      if (watched.kind !== 'deleted') {
        const following = new Set(pendingFor(sessionId).filter((entry) => entry.follow).map((entry) => entry.id));
        await persist(reconcileFollowers(sessionId, watched));
        for (const entry of pendingFor(sessionId)) if (entry.follow && !following.has(entry.id)) void upgradeChild(entry);
      }
      if (watched.kind === 'ended' && !watched.archived) for (const entry of sendable(sessionId)) await statusDelivery.sendSavedCheckIn(entry, watched);
      let holdMs: number | undefined;
      if (watched.kind === 'running') {
        if (watched.archived) for (const entry of pendingFor(sessionId)) nothingRunsSince.delete(entry.id);
        for (const entry of watched.archived ? [] : sendable(sessionId)) {
          const held = await releaseWhileRunning(entry, watched);
          const wait = entry.follow && isCurrent(entry) ? await statusDelivery.watchOpenTurn(entry, watched, () => sendFollowed(entry, watched.title, [])) : undefined;
          for (const left of [held, wait]) if (left !== undefined) holdMs = Math.min(holdMs ?? left, left);
        }
        scheduleNext(sessionId, holdMs);
        return;
      }

      let waiting = false;
      let resume = false;
      if (watched.kind === 'ended') {
        for (const entry of sendable(sessionId).filter((candidate) => candidate.follow)) {
          let deliveries = 0;
          while (deliveries < MAX_FOLLOWED_DELIVERIES && isCurrent(entry)) {
            const result = await deliverFollowedTurns(entry, watched);
            if (result === 'sent') {
              deliveries += 1;
              continue;
            }
            if (result === 'aborted') {
              if (stopped) return;
              break;
            }
            if (result === 'nothing') waiting ||= deliveries === 0;
            else {
              holdMs = Math.min(holdMs ?? result.hold, result.hold);
              waiting ||= !result.newTurn && deliveries === 0;
            }
            break;
          }
          if (deliveries === MAX_FOLLOWED_DELIVERIES && isCurrent(entry) && (entry.waiting || entry.afterIdleId !== watched.newestIdleId)) resume = true;
        }
      }

      const { ready, changed, waiting: waitingForReply } = prepareResults(sendable(sessionId), watched, now);
      waiting ||= waitingForReply;
      if (changed.length) await persist(changed);

      const deliveries = new Map<string | undefined, [ReadyResult, ...ReadyResult[]]>();
      for (const item of ready) deliveries.set(item.entry.messageId, [...(deliveries.get(item.entry.messageId) ?? []), item]);
      for (const group of deliveries.values()) {
        const { entry, outcome, message, idleId } = requestMessage(sessionId, watched, group);
        if (watched.kind === 'ended' && idleId && !entry.verifyDelivery) {
          const context = await watched.context(idleId).catch(() => undefined);
          if (context) includeContext(message, context);
        }
        const recipients = group.map((item) => item.entry);
        let result = await deliver(entry, message, recipients);
        if (result === 'other-turn') {
          const messageId = createMessageId(now());
          for (const item of group) {
            item.entry.messageId = messageId;
            delete item.entry.verifyDelivery;
            delete item.entry.reportId;
          }
          await persist(group.map(({ entry }) => entry.id));
          result = await deliver(entry, message, recipients);
        }
        if (result === 'aborted') {
          if (stopped) return;
          continue;
        }
        for (const item of group) retire(item.entry, result === 'parent-gone');
        await persist(group.map(({ entry }) => entry.id));
        console.log(`[dispatch-results] delivered the ${outcome.state} result of ${sessionId} to ${entry.parentSessionId}`);
      }
      if (resume) return arm(sessionId, 0);
      scheduleNext(sessionId, holdMs);
      if (!waiting) {
        settleChecks.delete(sessionId);
        return;
      }
      const spent = settleChecks.get(sessionId) ?? 0;
      if (spent < SETTLE_RECHECKS) {
        settleChecks.set(sessionId, spent + 1);
        arm(sessionId, Math.min(settleRecheckMs, holdMs ?? settleRecheckMs));
      }
    } catch (error) {
      console.warn(`[dispatch-results] delivering the result of ${sessionId} failed:`, (hasMessage(error) ? error.message : undefined) ?? error);
      retryLater(sessionId);
    } finally {
      forgetRefused(sessionId);
      ticking.delete(sessionId);
      for (const parent of parents) void flushWhenNobodyWorks(parent);
    }
  }

  const reconcileAll = ({ resetRetries = false } = {}) => {
    if (stopped || !isOpenCodeConnected()) return;
    statusDelivery.forgetShellChecks();
    upgradeChildren();
    for (const sessionId of new Set(Array.from(entries.values(), (entry) => entry.sessionId))) {
      const hadFailure = resetRetries && failures.delete(sessionId);
      if (hadFailure || !timers.has(sessionId)) arm(sessionId);
    }
  };

  const register = async ({ parentSessionId, sessionId, dispatchedAt, afterIdleId, inheritedThrough, remoteOwner, requiresOwner, follow, chosenByAuto, prompt }: DispatchRegistration) => {
    const parent = parsedData(sessionIdSchema.safeParse(parentSessionId));
    const watched = parsedData(sessionIdSchema.safeParse(sessionId));
    if (!parent || !watched) throw new TypeError('parentSessionId and sessionId must be session ids');
    if (parent === watched) throw new TypeError('a session cannot return its result to itself');
    const at = parsedData(timeSchema.safeParse(dispatchedAt));
    if (at === null) throw new TypeError('dispatchedAt must be a timestamp');
    await load();
    const entry: DispatchEntry = { id: `dispatch-${now()}-${Math.random().toString(36).slice(2, 9)}`, parentSessionId: parent, sessionId: watched, dispatchedAt: at, awaitingTurn: true };
    if (remoteOwner) entry.remoteOwner = remoteEntryOwnerSchema.parse(remoteOwner);
    if (follow) entry.follow = true;
    else if (requiresOwner) entry.requiresOwner = true;
    if (chosenByAuto) entry.chosenByAuto = true;
    if (prompt) entry.asked = [prompt];
    if (prompt?.id && !follow && !requiresOwner) entry.requestId = prompt.id;
    const baseline = afterIdleSchema.safeParse(afterIdleId);
    if (afterIdleId !== undefined && baseline.success) entry.afterIdleId = baseline.data;
    if (inheritedThrough) entry.inheritedThrough = inheritedThrough;
    const registration = await saveRegistration(entry);
    arm(watched);
    return registration;
  };

  const noteParentMessage = async ({ parentSessionId, sessionId, dispatchedAt, remoteOwner, prompt }: ParentMessage) => {
    await load();
    if (await noteSent({ parentSessionId, sessionId, dispatchedAt, remoteOwner, asked: [prompt] })) arm(sessionId);
  };

  const processPayload = (payload: z.infer<typeof dispatchEventSchema>) => {
    if (stopped) return;

    if (payload.type === 'session.inbox.cancelled') {
      const { sessionID, inboxID } = payload.properties;
      if (pendingFor(sessionID).some((entry) => entry.requestId === inboxID)) arm(sessionID);
      return;
    }

    if (payload.type === 'session.metadata.updated') {
      const { sessionID, metadata } = payload.properties;
      const owner = ownerKeyOfSession({ metadata });
      const reportedAt = sessionReportMetadataSchema.safeParse(metadata).data?.at ?? 0;
      if (pendingFor(sessionID).some((entry) => (entry.remoteOwner && entry.follow && ownerKeyOf(entry) !== owner)
        || reportedAt > Math.max(entry.reportAt ?? 0, entry.episode?.openTurn ?? 0, entry.dispatchedAt))) arm(sessionID);
      return;
    }

    const deleted = parsedData(deletedEventSchema.safeParse(payload));
    if (deleted) {
      const deletedSessionId = deleted.properties.sessionID;
      const changed: string[] = [];
      for (const entry of entries.values()) {
        if (entry.parentSessionId === deletedSessionId && !entry.remoteOwner) {
          entries.delete(entry.id);
          changed.push(entry.id);
        }
      }
      persist(changed).catch(() => undefined);
      arm(deletedSessionId);
      return;
    }

    const archived = parsedData(archivedEventSchema.safeParse(payload));
    if (archived) {
      arm(archived.properties.sessionID);
      return;
    }

    const status = parsedData(statusEventSchema.safeParse(payload));
    if (!status) return;
    const sessionId = status.properties.sessionID;
    if (pendingFor(sessionId).length === 0) return;
    if (status.properties.status.type === 'idle') {
      settleChecks.delete(sessionId);
      arm(sessionId);
    } else {
      const pending = allFor(sessionId);
      for (const entry of pending) nothingRunsSince.delete(entry.id);
      if (pending.some((entry) => entry.follow || entry.deliveryOnly) && timers.hasEvent(sessionId)) return;
      timers.clear(sessionId);
      const deadlines = pending.flatMap((entry) => [...(entry.held ? [entry.held.since + WAIT_LIMIT_MS] : []), ...openTurnDeadline(entry)]);
      if (deadlines.length > 0) timers.poll(sessionId, Math.min(waitCheckMs, ...deadlines.map((at) => at - now())));
    }
  };

  const start = () => {
    const unsubscribe = hub.attach(globalEventHub, {
      onPayload: (payload) => { if (isDispatchEvent(payload)) processPayload(payload); },
      onConnect: () => reconcileAll({ resetRetries: true }),
    });
    void load()
      .then(() => {
        if (entries.size > 0) console.log(`[dispatch-results] restored ${entries.size} pending result(s)`);
        reconcileAll();
      })
      .catch((cause: unknown) => {
        console.warn('[dispatch-results] failed to load pending results:', (hasMessage(cause) ? cause.message : undefined) ?? cause);
      });
    return unsubscribe;
  };

  const unregister = async (id: string) => {
    const entry = entries.get(id);
    if (!entry) return;
    entries.delete(id);
    await persist([id]);
    if (allFor(entry.sessionId).length === 0) timers.clear(entry.sessionId);
    if (!entry.remoteOwner) void flushWhenNobodyWorks(entry.parentSessionId);
  };

  const stop = () => {
    stopped = true;
    hub.stop();
    timers.stop();
  };

  return {
    load,
    prepareTakeover: createTakeoverReporter({
      outbox, machineLabel, now,
      hasFollower: async (sessionId, ownerKey) => {
        await load();
        return pendingFor(sessionId).some((entry) => entry.follow && ownerKeyOf(entry) === ownerKey);
      },
    }),
    register,
    noteParentMessage,
    unregister,
    readTeam,
    flushWhenNobodyWorks,
    processPayload,
    start,
    stop,
    readWork,
    boundWait,
    pending: () => Array.from(entries.values()).sort((left, right) => left.dispatchedAt - right.dispatchedAt),
    flush,
  };
}
