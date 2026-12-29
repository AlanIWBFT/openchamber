import { z } from 'zod';
import type { ControlInput, ControlOptions } from '../openchamber-control/contracts.js';
import type { AssignmentReceipts } from '../openchamber-control/operation-runtime.js';
import type { createSessionRefs } from '../openchamber-control/session-refs.js';
import { OpenChamberControlError } from '../openchamber-control/error.js';
import { shownId } from '../pools/names.js';
import { reportPreviews } from '../watch/store.js';
import { readBriefDocument, STRAND_MAX_LENGTH } from './brief-document.js';
import type { LeadBriefStore } from './brief-store.js';
import type { LeadJournal } from './journal.js';
import type { Lead } from './metadata.js';
import type { Direction } from './directions.js';
import { directionHistory, memberIdentity } from './direction-links.js';

export interface DirectionReads {
  options: ControlOptions;
  assignmentReceipts: AssignmentReceipts | undefined;
  memberRefs: ReturnType<typeof createSessionRefs>['memberRefs'];
}

const query = z.object({ direction: z.int().positive(), cursor: z.string().min(1).max(1024).optional(), limit: z.int().min(1).max(20).default(8) });
const continuation = z.tuple([z.string(), z.number(), z.number(), z.string(), z.int().nonnegative(), z.int().nonnegative()]);
const invalid = () => new OpenChamberControlError('Use the cursor returned by lead.digest for this direction, or omit it to start again.', 400);

export function directionQuery(input: Pick<ControlInput, 'direction' | 'cursor' | 'limit'>) {
  const parsed = query.safeParse(input);
  if (!parsed.success) throw new OpenChamberControlError('Read with a positive direction number, optional cursor and limit from 1 to 20. Omit fields that update the digest.', 400);
  return parsed.data;
}

function progress(item: Direction, ref: number, open = item.closedAt === null) {
  const { id, title, line, goal, closedAt, updatedAt } = item;
  const confirmed = open === (closedAt === null);
  return { id, ref, title, line, goal, state: !confirmed ? 'unconfirmed' : open ? 'active' : 'closed', closedAt: confirmed ? closedAt : null, updatedAt,
    resultCount: item.results.length, ...(item.mark === undefined && { legacy: true }) };
}

export function appliedProgress(item: Direction, before: Direction | undefined, ref: number) {
  const sessionIds = item.sessionIds.slice(before?.sessionIds.length ?? 0);
  const assignmentIds = item.assignmentIds?.slice(before?.assignmentIds?.length ?? 0);
  const reportIds = item.reportIds?.slice(before?.reportIds?.length ?? 0);
  const squadIds = item.poolIds.slice(before?.poolIds.length ?? 0).map(shownId);
  return { ...progress(item, ref), results: item.results.slice(before?.results.length ?? 0),
    ...(sessionIds.length && { sessionIds }), ...(assignmentIds?.length && { assignmentIds }),
    ...(reportIds?.length && { reportIds }), ...(squadIds.length && { squadIds }) };
}

function dispatchView(dispatch: Awaited<ReturnType<AssignmentReceipts>>[number], id: string, ref: number) {
  if ('unavailable' in dispatch) return dispatch;
  const { operation, action, state, receipt } = dispatch;
  const { atDispatch, direction, promptDispatched, dispatchedAsCommand, resultDelivery } = receipt;
  const different = direction !== undefined && direction !== ref ? { direction } : {};
  if (!atDispatch) return { operation, action, state, receipt: { legacy: true, promptDispatched, dispatchedAsCommand, resultDelivery, ...different } };
  const { directionId, ...facts } = atDispatch;
  return { operation, action, state, receipt: { atDispatch: directionId && directionId !== id ? atDispatch : facts, ...different } };
}

async function readSection(read: LeadBriefStore['read'], owner: string, id: string, mark: number, ref: number) {
  const file = await read(owner).catch(() => undefined);
  if (file === undefined) return { status: 'unavailable' };
  if (file === null) return { status: 'no-brief' };
  const matches = readBriefDocument(file, owner).strands.filter(strand => strand.id === id);
  const [strand] = matches;
  if (!strand) return { status: 'absent' };
  if (matches.length > 1) return { status: 'ambiguous', count: matches.length };
  if (strand.binding && (strand.binding.at !== mark || strand.binding.ref !== ref)) return { status: 'unavailable' };
  return { status: strand.binding ? 'bound' : 'unverified', id, text: strand.text.slice(0, STRAND_MAX_LENGTH), ...(strand.text.length > STRAND_MAX_LENGTH && { truncated: true }) };
}

export async function directionDigest(owner: string, lead: Lead, track: Direction, request: z.infer<typeof query>,
  journal: LeadJournal, read: LeadBriefStore['read'], access: DirectionReads) {
  const { options, assignmentReceipts, memberRefs } = access;
  const mark = lead.at;
  if (!assignmentReceipts) throw new OpenChamberControlError('Operation history is unavailable.', 503);
  const { direction: ref, limit, cursor } = request;
  const identity = [owner, mark, ref, track.id];
  let after: number | undefined;
  let offset = 0;
  if (cursor) {
    let position;
    try { position = continuation.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString())); }
    catch { throw invalid(); }
    if (identity.some((value, index) => value !== position[index])) throw invalid();
    after = position[4];
    offset = position[5];
  }
  const history = directionHistory(journal, owner, track);
  const missingAssignments = cursor ? 0 : history.missingLinks();
  const rows = history.page(limit + 1, after);
  if (!rows) throw invalid();
  const selected = rows.slice(0, limit);
  const end = offset + limit;
  const citations = track.reportIds?.slice(offset, end) ?? [];
  const linked = track.sessionIds.slice(offset, end);
  const results = track.results.slice(offset, end);
  const squadIds = track.poolIds.slice(offset, end).map(shownId);
  const facts = history.reports(selected.map(row => row.assignmentId), citations);
  const linkedWork = [...selected, ...facts];
  const previousMarks = history.otherMarks(linkedWork, mark);
  const blocked = new Set(linkedWork.flatMap(row => row.direction && previousMarks.has(row.direction) ? [row.assignmentId] : []));
  const keys = new Map(selected.map(row => [row.assignmentId, { assignmentId: row.assignmentId, ...memberIdentity(row.member) }]));
  for (const { assignmentId, machineId, sessionId } of facts) {
    if (assignmentId && !keys.has(assignmentId)) keys.set(assignmentId, { assignmentId, machineId, sessionId });
  }
  const batch = [...keys.values()];
  const [brief, members] = await Promise.all([
    cursor ? undefined : readSection(read, owner, track.id, mark, ref),
    memberRefs(options, mark, [...linked, ...batch.flatMap(key => key.machineId === null ? [key.sessionId] : [])], track.mark),
  ]);
  const receipts = await assignmentReceipts(options, mark, batch);
  const byId = new Map(batch.map(({ assignmentId }, index) => [assignmentId, blocked.has(assignmentId) ? { unavailable: 'denied' as const } : receipts[index]]));
  const restricted = new Set<string>();
  const verified = new Set<string>();
  const restriction = (assignmentId: string) => {
    const dispatch = byId.get(assignmentId);
    if (!dispatch) throw new OpenChamberControlError('Incomplete dispatch access check.', 503);
    return 'unavailable' in dispatch && dispatch.unavailable !== 'missing' ? dispatch : null;
  };
  for (const key of batch) {
    if (key.machineId !== null) continue;
    const dispatch = byId.get(key.assignmentId);
    if (dispatch && 'operation' in dispatch) verified.add(key.sessionId);
    else if (restriction(key.assignmentId)) restricted.add(key.sessionId);
  }
  for (const id of verified) restricted.delete(id);
  const previews = reportPreviews(journal.database(), owner, facts.flatMap(fact => fact.assignmentId && restriction(fact.assignmentId) ? [] : [fact.reportId]));
  const project = (fact: typeof facts[number]) => {
    const { reportId, state, at, sessionId, machineId } = fact;
    const preview = previews.get(reportId);
    if (!preview || preview.sessionId !== sessionId || preview.machineId !== machineId) return { reportId, state, at, unavailable: 'watch' };
    return { reportId, state, at, summary: preview.summary, source: preview.source, ...(preview.truncated && { truncated: true }) };
  };
  const visible = new Set<string>();
  const assignments = selected.map(({ assignmentId, member, sent, superseded, direction }) => {
    const dispatch = byId.get(assignmentId);
    if (!dispatch) throw new OpenChamberControlError('Incomplete dispatch access check.', 503);
    if (restriction(assignmentId)) return { dispatch };
    const records = facts.filter(item => item.assignmentId === assignmentId);
    visible.add(member);
    const { sessionId, machineId } = memberIdentity(member);
    return { assignmentId, sessionId, ...(machineId && { machineId }), sent, ...(superseded !== null && { superseded }),
      link: direction === track.id ? 'direction' : 'explicit',
      ...(direction && direction !== track.id && ('unavailable' in dispatch || !dispatch.receipt.atDispatch) && { directionId: direction }),
      dispatch: dispatchView(dispatch, track.id, ref),
      ...(records.length ? { reports: records.slice(0, 2).map(project) } : { reportStatus: 'missing' }),
      ...(records.length > 2 && { reportsTruncated: true }) };
  });
  const cited = citations.map(id => {
    const fact = facts.find(value => value.reportId === id);
    if (!fact) return { unavailable: 'missing' };
    const denied = fact.assignmentId && restriction(fact.assignmentId);
    if (denied) return denied;
    return { ...project(fact), sessionId: fact.sessionId, machineId: fact.machineId, assignmentId: fact.assignmentId };
  });
  const navigable = linked.filter(id => members.has(id) && !restricted.has(id));
  for (const id of navigable) visible.add(id);
  const hasMore = rows.length > limit || end < Math.max(track.reportIds?.length ?? 0, track.sessionIds.length, track.results.length, track.poolIds.length);
  const last = rows.length > limit ? selected.at(-1)?.rowid : 0;
  return {
    sessionId: owner, direction: { ...progress(track, ref, lead.digest?.tracks.some(item => item.id === track.id) ?? false),
      results, ...(squadIds.length && { squadIds }) }, ...(brief && { brief }),
    members: [...visible].map(member => {
      const identity = memberIdentity(member);
      const contact = identity.machineId === null && !restricted.has(member) && members.get(identity.sessionId);
      return { ...identity, ...(contact ? { ref: contact.ref, title: contact.title.slice(0, 120) } : { ref: null }) };
    }),
    ...(linked.length !== navigable.length && { linkedUnavailable: linked.length - navigable.length }),
    ...(missingAssignments && { missingAssignments }), assignments, ...(cited.length && { citations: cited }),
    hasMore, cursor: hasMore ? Buffer.from(JSON.stringify([...identity, last, end])).toString('base64url') : null,
    detail: `watch.read({reportId}) or watch.read({direction:${ref}}) with its own cursor; operation.read({operation}); lead.brief().`,
  };
}
