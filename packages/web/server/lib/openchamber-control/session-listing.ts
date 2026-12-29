import { asNonEmptyString } from '../shared/guards.js';
import { OpenChamberControlError } from './error.js';
import { isLead, isListedAsChild, listedSession } from './listed-session.js';
import { childOwnerOf, sessionParentId } from '../session-lineage.js';
import { reportForSessionList, sessionReportMetadataSchema } from '../dispatch-results/report.js';
import { createSessionReport } from './session-report.js';
import { createSessionRefs } from './session-refs.js';
import type { Boards } from '../boards/runtime.js';
import type { LocalRefs } from './local-refs.js';
import type { SessionListInput } from '@opencode/client';
import type { ControlClient } from './opencode-client.js';
import type { ControlInput, ControlOptions, PublicSessionStatus } from './contracts.js';
import type { ListedSession, ListedSessionRecord } from './listed-session.js';
import type { SessionReportDependencies } from './session-report.js';
import type { WatchedItem } from '../dispatch-results/bound-wait.js';
import type { createWorkMembership } from '../session-work/membership.js';
import type { createOpenChamberSessionService } from '../openchamber-sessions/routes.js';

type Mutable<Value> = { -readonly [Key in keyof Value]: Value[Key] };
type Statuses = Awaited<ReturnType<ControlClient['session']['active']>>;

export const positiveInteger = <Fallback extends number | null>(value: ControlInput['limit'], fallback: Fallback, field: string) => {
  if (value === undefined || value === null) return fallback;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) {
    throw new OpenChamberControlError(`${field} must be a positive integer`, 400);
  }
  return number;
};

interface SessionListingDependencies {
  localRefs?: LocalRefs;
  boards?: Boards;
  assertSingleScope: (input: ControlInput) => void;
  resolveReadDirectory: (input: ControlInput, contextDirectory: ControlInput['directory']) => Promise<string | null | undefined>;
  readSessionWorkSettings: () => Promise<{ enabled: boolean; pinnedInWork: boolean; doneHint: boolean }>;
  getClient: (directory?: string | null) => Promise<ControlClient>;
  activeSessions: (client: ControlClient) => Promise<Statuses>;
  asPublicStatus: (statuses: Statuses, sessionID: string | undefined) => Promise<PublicSessionStatus>;
  isHiddenSession: (id: string | null, record?: ListedSessionRecord) => boolean;
  workMembership: ReturnType<typeof createWorkMembership>;
  assertSessionExists: (client: ControlClient, sessionID: string) => Promise<ListedSessionRecord>;
  sessionService: Pick<ReturnType<typeof createOpenChamberSessionService>, 'archive'>;
  updateSessionMetadata: SessionReportDependencies['updateSessionMetadata'];
  boundWaits: { readWork: NonNullable<SessionReportDependencies['readWork']>; boundWait: (sessionId: string) => WatchedItem[] | null } | null;
}

export const createSessionListing = (dependencies: SessionListingDependencies) => {
  const refs = createSessionRefs(dependencies);
  const {
    assertSingleScope,
    resolveReadDirectory,
    readSessionWorkSettings,
    getClient,
    activeSessions,
    asPublicStatus,
    isHiddenSession,
    workMembership,
    assertSessionExists,
    sessionService,
    updateSessionMetadata,
    boundWaits,
  } = dependencies;
  const FILTERED_PAGE_SIZE = 200;
  const { report } = createSessionReport({
    updateSessionMetadata,
    readSession: async (sessionID) => assertSessionExists(await getClient(), sessionID),
    readWork: boundWaits?.readWork,
    readLastIdleId: async (sessionID) => {
      const page = await (await getClient()).message.list({ sessionID, type: 'idle', limit: 1, order: 'desc' });
      return (Array.isArray(page?.data) ? page.data : []).find((record) => record?.type === 'idle')?.id ?? null;
    },
  });

  const listSessions = async (input: ControlInput, contextDirectory: ControlInput['directory'], options: ControlOptions) => {
    assertSingleScope(input);
    const inWork = input.inWork === true;
    const busy = input.busy === true;
    const peers = input.peers === true;
    const mine = input.mine === true;
    const leads = input.leads === true;
    const caller = asNonEmptyString(options.contextSessionId);
    if (mine && peers) throw new OpenChamberControlError('Use mine or peers, not both', 400);
    if (mine && !caller) throw new OpenChamberControlError('mine lists the sessions the calling session created, so it needs a calling session', 400);
    if (peers && !caller) throw new OpenChamberControlError('peers lists the other sessions of the agent that runs the calling session, so it needs a calling session', 400);
    const view = mine || peers ? await refs.directoryView(options, peers) : null;
    const owner = view?.owner ?? (peers && caller ? sessionParentId(await assertSessionExists(await getClient(), caller)) : caller);
    if (peers && !owner) throw new OpenChamberControlError('peers needs a session another agent on this machine runs; this one has no such owner', 400);
    const terms = (asNonEmptyString(input.query) ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    const scoped = Boolean(asNonEmptyString(input.projectId) || asNonEmptyString(input.directory));
    const owned = mine || peers;
    const filtered = inWork || busy || leads || owned;
    const everywhere = filtered && !scoped;
    const directory = everywhere ? null : await resolveReadDirectory(input, contextDirectory);
    const limit = positiveInteger(input.limit, filtered ? null : 10, 'limit');
    const { enabled: workEnabled, pinnedInWork, doneHint } = await readSessionWorkSettings();
    if (inWork && !workEnabled) throw new OpenChamberControlError('In work is turned off in Settings', 409);

    const client = await getClient(directory ?? '');
    const wantStatus = busy || owned || input.withStatus === true;
    const statuses = wantStatus ? await activeSessions(client).catch(() => null) : null;
    if (busy && !statuses) throw new OpenChamberControlError('Could not read which sessions are running', 503);
    const runningCount = busy ? Object.keys(statuses ?? {}).length : 0;

    const collected: ListedSession[] = [];
    const contacts = new Map<ListedSession, { record: ListedSessionRecord; key: string }>();
    const full = () => limit !== null && collected.length >= limit;
    const seenCursors = new Set();
    const seenSessionIds = new Set();
    let runningSeen = 0;
    let cursor;
    while (!(busy && runningSeen >= runningCount)) {
      const listInput: Mutable<SessionListInput> = {};
      if (directory) listInput.directory = directory;
      if (input.children !== true) listInput.parentID = null;
      if (filtered || terms.length > 0) listInput.limit = FILTERED_PAGE_SIZE;
      if (cursor) listInput.cursor = cursor;
      const response = await client.session.list(listInput);
      const page = Array.isArray(response?.data) ? response.data : [];
      for (const record of page) {
        const id = asNonEmptyString(record?.id);
        if (isHiddenSession(id, record)) continue;
        if (owned) {
          const relation = childOwnerOf(record);
          if (record.parentID || relation?.kind !== 'local' || relation.sessionId !== owner || id === caller) continue;
        }
        if (!owned && input.children !== true && isListedAsChild(record)) continue;
        if (id) {
          if (seenSessionIds.has(id)) continue;
          seenSessionIds.add(id);
        }
        const running = Boolean(id && statuses?.[id]);
        if (running) runningSeen += 1;
        if (input.all !== true && record?.time?.archived) continue;
        if (busy && !running) continue;
        if (leads && !isLead(record)) continue;
        if (terms.length > 0) {
          const title = (asNonEmptyString(record?.title) ?? '').toLowerCase();
          if (!terms.every((term) => title.includes(term))) continue;
        }
        const session = listedSession(record, workEnabled ? { membership: workMembership, pinnedInWork, doneHint } : null);
        if (inWork && !session.inWork) continue;
        const candidate = view && refs.contact(view, record);
        const contact = view && candidate && await refs.allowed(record, view.agents) ? candidate : null;
        if (view && peers && !contact) continue;
        const childReport = mine ? sessionReportMetadataSchema.safeParse(record.metadata).data ?? null : null;
        if (childReport) session.report = reportForSessionList(childReport, id ? boundWaits?.boundWait(id) ?? null : null);
        if (contact) contacts.set(session, { record, key: contact.key });
        collected.push(session);
        if (full()) break;
      }
      if (full()) break;
      const next = asNonEmptyString(response?.cursor?.next);
      if (!next || page.length === 0 || seenCursors.has(next)) break;
      seenCursors.add(next);
      cursor = next;
    }

    const status = wantStatus ? await Promise.all(collected.map(session => statuses ? asPublicStatus(statuses, session.id) : { type: 'unknown' })) : null;
    const current = view && await refs.refresh(view);
    const sessions = collected.flatMap((session, index) => {
      const entry = contacts.get(session);
      const target = current && entry && refs.contact(current, entry.record);
      const ref = current && target && target.key === entry?.key ? refs.issue(current, target) : null;
      if (current && peers && !ref) return [];
      return [{ ...session, ...(ref && { ref }), ...(status && { status: status[index] }) }];
    });
    return { sessions, limit, directory, archived: input.all === true ? 'included' : 'excluded' };
  };

  const archiveOwnSession = async (input: ControlInput, options: ControlOptions) => {
    const owner = asNonEmptyString(options.contextSessionId);
    if (!owner) throw new OpenChamberControlError('session.archive needs a calling session', 400);
    const sessionID = asNonEmptyString(input.sessionId);
    if (!sessionID) throw new OpenChamberControlError('sessionId is required', 400);
    const session = await assertSessionExists(await getClient(), sessionID);
    const relation = childOwnerOf(session);
    if (session.parentID || relation?.kind !== 'local' || relation.sessionId !== owner) {
      throw new OpenChamberControlError(`${sessionID} is not a session you created with ownWork; only those can be archived here`, 403);
    }
    const { failedIds } = await sessionService.archive({ ids: [sessionID] }, ...(options.recheckSessionTarget ? [options.recheckSessionTarget] : []));
    if (failedIds.length > 0) throw new OpenChamberControlError(`Could not archive ${sessionID}`, 502);
    return { sessionId: sessionID, archived: true };
  };

  const execute = (action: string, input: ControlInput, contextDirectory: ControlInput['directory'], options: ControlOptions = {}) => {
    if (action === 'session.list') return listSessions(input, contextDirectory, options);
    if (action === 'session.archive') return archiveOwnSession(input, options);
    return report(input, asNonEmptyString(options.contextSessionId));
  };

  return { execute, resolveTarget: refs.resolveTarget, withRef: refs.withRef, memberRefs: refs.memberRefs };
};
