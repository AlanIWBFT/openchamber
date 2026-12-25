import { z } from 'zod';
import { measureAssignment } from './assignment.js';
import { buildDispatchResultMessage, createMessageId, type DispatchOutcome } from './message.js';
import { ownerKeyOf } from './remote-owner.js';
import { DELETED_OUTCOME, joinBodies, outcomeBody } from './result-text.js';
import type { DispatchEntry, WatchedSession } from './runtime.js';
import { readDispatchOutcome, requestedTurn } from './turns.js';

export const recordIdSchema = z.object({ id: z.string().min(1) });
const recordPositionSchema = recordIdSchema.extend({ type: z.string().optional() });
export const messagePageSchema = z.object({ data: z.array(z.unknown()), cursor: z.object({ next: z.string().nullish() }).optional() });
type MessagePage = z.infer<typeof messagePageSchema>;

export const followerOrder = (left: DispatchEntry, right: DispatchEntry) =>
  Number(Boolean(right.follow)) - Number(Boolean(left.follow)) ||
  Number(Boolean(right.messageId)) - Number(Boolean(left.messageId)) ||
  left.dispatchedAt - right.dispatchedAt;

export const readDispatchRecords = async (page: MessagePage, follower: DispatchEntry | undefined, boundaries: Set<string | null>, readPage: (cursor: string) => Promise<MessagePage | null>) => {
  const inherited = follower?.inheritedThrough;
  if (follower?.afterIdleId !== undefined || inherited) boundaries.add(follower?.afterIdleId ?? null);
  if (!boundaries.size) return page.data;
  const records: unknown[] = [];
  const seen = new Set<string>();
  let insideTurn = false;
  for (;;) {
    for (const record of page.data) {
      const row = recordPositionSchema.safeParse(record).data;
      if (!row) return null;
      if (row.id === inherited) return records;
      records.push(record);
      if (boundaries.delete(row.id) || insideTurn) insideTurn = row.type !== 'idle';
    }
    const next = page.cursor?.next;
    if ((!boundaries.size && !insideTurn) || !next) return records;
    if (seen.has(next)) return null;
    seen.add(next);
    const older = await readPage(next);
    if (!older) return null;
    page = older;
  }
};

type FinishedSession = Exclude<WatchedSession, { kind: 'running' }>;

export interface ReadyResult {
  entry: DispatchEntry;
  outcome: DispatchOutcome;
  idleId: string | null;
}

const splitLegacyIds = (ready: ReadyResult[], records: unknown[]) => {
  const shared = new Map<string, string | null>();
  const ids = records.map((record) => recordIdSchema.safeParse(record).data?.id);
  for (const { entry, idleId } of ready) {
    if (!entry.messageId) continue;
    const previous = shared.get(entry.messageId);
    if (!previous || (idleId && ids.indexOf(idleId) < ids.indexOf(previous))) shared.set(entry.messageId, idleId);
  }
  for (const { entry, idleId } of ready) {
    if (entry.verifyDelivery && entry.messageId && shared.get(entry.messageId) !== idleId) {
      delete entry.messageId;
      delete entry.verifyDelivery;
      delete entry.reportId;
    }
  }
};

export const prepareResults = (pending: DispatchEntry[], watched: FinishedSession, now: () => number) => {
  const ready: ReadyResult[] = [];
  let waiting = false;
  for (const entry of pending) {
    if (watched.kind === 'ended' && entry.follow) continue;
    if (watched.kind === 'ended' && entry.requestId) {
      const turn = requestedTurn(watched.records, entry.requestId);
      if (turn === 'missing' && watched.outOfInbox.has(entry.requestId)) ready.push({ entry, idleId: null, outcome: DELETED_OUTCOME });
      else if (turn && turn !== 'missing') ready.push({ entry, ...turn });
      else waiting = true;
      continue;
    }
    const outcome = watched.kind === 'deleted'
      ? DELETED_OUTCOME
      : readDispatchOutcome(watched.records, entry.dispatchedAt, entry.afterIdleId);
    if (outcome) ready.push({ entry, outcome, idleId: watched.kind === 'ended' ? watched.newestIdleId : null });
    else waiting = true;
  }

  if (watched.kind === 'ended' && ready.some(({ entry }) => entry.verifyDelivery)) splitLegacyIds(ready, watched.records);
  const unsent = ready.filter(({ entry }) => !entry.messageId || (entry.remoteOwner && !entry.closing));
  const minted = new Map<string, string>();
  for (const { entry, idleId } of unsent) {
    const key = JSON.stringify([ownerKeyOf(entry), idleId ?? entry.requestId]);
    let messageId = minted.get(key);
    if (messageId === undefined) {
      messageId = createMessageId(now());
      minted.set(key, messageId);
    }
    entry.messageId ??= messageId;
    if (entry.remoteOwner) entry.closing = true;
  }
  return { ready, waiting, changed: unsent.map(({ entry }) => entry.id) };
};

export const requestMessage = (sessionId: string, watched: FinishedSession, group: [ReadyResult, ...ReadyResult[]]) => {
  const { entry, outcome, idleId } = group.find((item) => item.outcome.text) ?? group[0];
  const held = group.flatMap((item) => item.entry.held?.bodies ?? []);
  const message = buildDispatchResultMessage({
    sessionId,
    title: watched.kind === 'ended' ? watched.title : '',
    outcome,
    body: held.length > 0 ? joinBodies([...held, outcomeBody(outcome, sessionId)], sessionId) : outcomeBody(outcome, sessionId),
  });
  if (watched.kind === 'ended' && idleId) message.metadata.assignment = measureAssignment(watched.records, idleId);
  return { entry, outcome, message, idleId };
};
