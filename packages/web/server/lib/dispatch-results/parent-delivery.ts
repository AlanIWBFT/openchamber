import { z } from 'zod';
import { controlErrorFields } from '../openchamber-control/error.js';
import { formatSyntheticConflictWarning, isSyntheticConflictError, sendSyntheticWithConflictRecovery } from '../opencode/synthetic-conflict.js';
import type { WatchReports } from '../watch/contracts.js';
import { createMessageId, dispatchResultBody, forDelivery, type DispatchResultMessage } from './message.js';
import { writeToOutbox, type DispatchOutbox } from './remote-owner.js';
import type { DispatchEntry, WatchedSession } from './runtime.js';

export function includeContext(message: DispatchResultMessage, context: string) {
  if (message.metadata.summaryChars) message.metadata.summaryChars += context.length + 1;
  message.text = message.text.replace(/^(<openchamber-session [^\n]*>\n(?:Status: [^\n]+\n)?)/u, `$1${context}\n`);
}

export async function annotateFollower(entry: DispatchEntry, watched: Extract<WatchedSession, { kind: 'ended' }>, separated: boolean) {
  if (!entry.outgoing || !entry.targetIdleId) return;
  if (!separated) {
    const assignment = watched.assignments.measure(entry.targetIdleId) ?? (entry.targetIdleId === entry.afterIdleId ? entry.held?.assignment : undefined);
    if (assignment) entry.outgoing.metadata.assignment = assignment;
  }
  const context = await watched.context(entry.targetIdleId).catch(() => undefined);
  if (context) includeContext(entry.outgoing, context);
}

export const admittedResultSchema = z.object({ payload: z.object({ text: z.string(), metadata: z.object({
  state: z.string(), sessionID: z.string(), assignment: z.object({ id: z.string() }).optional(),
}) }) });

interface ParentDeliveryOptions {
  watchReports?: WatchReports | undefined;
  outbox: () => DispatchOutbox | null;
  now: () => number;
  isSessionArchived: (sessionId: string) => boolean | Promise<boolean>;
  isCurrent: (entry: DispatchEntry) => boolean;
  retire: (entry: DispatchEntry, parentGone?: boolean) => void;
  persist: (ids: string[]) => Promise<void>;
  postToParent: (sessionId: string, message: DispatchResultMessage & { id: string; delivery: 'steer'; resume: boolean }) => Promise<z.infer<typeof admittedResultSchema> | null>;
}

export const createParentDelivery = ({ watchReports, outbox, now, isSessionArchived, isCurrent, retire, persist, postToParent }: ParentDeliveryOptions) => {
  const refusedBySession = new Map<string, Set<string>>();

  const deliver = async (
    entry: DispatchEntry, message: DispatchResultMessage, group: DispatchEntry[] = [entry], deferred?: NonNullable<DispatchEntry['deferred']>[number],
  ): Promise<'delivered' | 'parent-gone' | 'aborted' | 'other-turn'> => {
    if (entry.chosenByAuto) message = { ...message, metadata: { ...message.metadata, chosenByAuto: true } };
    if (entry.remoteOwner) return writeToOutbox(outbox(), entry, message, now()).then(() => 'delivered' as const);
    const { messageId, reportId } = deferred ?? entry;
    const silent = Boolean(deferred || entry.silent);
    const recipients = deferred ? [deferred] : group;
    if (!messageId) throw new Error(`Missing message ID for dispatch result of ${entry.sessionId}`);
    if (entry.verifyDelivery) {
      const prior = watchReports?.previous(entry.parentSessionId, entry.reportId ?? messageId);
      if (prior && (prior.sessionId !== entry.sessionId || prior.state !== message.metadata.state || prior.text !== dispatchResultBody(message.text))) return 'other-turn';
    }
    if (await watchReports?.accept(entry.parentSessionId, reportId ?? messageId, message, !silent)) return 'delivered';
    const archived = await Promise.resolve(isSessionArchived(entry.parentSessionId)).catch(() => false);
    const resume = archived !== true && !silent;
    const groupCurrent = () => group.every(isCurrent);
    try {
      let accepted: z.infer<typeof admittedResultSchema> | null = null;
      const outcome = await sendSyntheticWithConflictRecovery(messageId, {
        now,
        isCurrent: groupCurrent,
        send: async (id) => { accepted = await postToParent(entry.parentSessionId, { id, ...forDelivery(message), delivery: 'steer', resume }); },
        rotateId: reportId ? undefined : async (conflictingId) => {
          if (!groupCurrent() || (deferred ?? entry).messageId !== conflictingId) return null;
          const next = createMessageId(now());
          for (const item of recipients) Object.assign(item, { messageId: next, reportId: conflictingId });
          try {
            await persist(group.map((item) => item.id));
          } catch (error) {
            for (const item of recipients) {
              if (item.messageId !== next) continue;
              item.messageId = conflictingId;
              delete item.reportId;
            }
            throw error;
          }
          return next;
        },
        onConflict: (event) => console.warn(formatSyntheticConflictWarning('dispatch-results', { sessionID: entry.parentSessionId, entityId: entry.sessionId }, event)),
      });
      if (outcome === 'aborted') return 'aborted';
      if (entry.verifyDelivery) {
        const { payload } = admittedResultSchema.parse(accepted);
        if (payload.metadata.sessionID !== entry.sessionId || payload.metadata.state !== message.metadata.state ||
          (payload.metadata.assignment && payload.metadata.assignment.id !== message.metadata.assignment?.id) ||
          dispatchResultBody(payload.text) !== dispatchResultBody(message.text)) return 'other-turn';
      }
      return 'delivered';
    } catch (error) {
      if (isSyntheticConflictError(error)) {
        refusedBySession.set(entry.sessionId, new Set([...refusedBySession.get(entry.sessionId) ?? [], ...group.map((item) => item.id)]));
        return 'aborted';
      }
      if (controlErrorFields(error)?.status !== 404) throw error;
      console.log(`[dispatch-results] dropping the result of ${entry.sessionId}: session ${entry.parentSessionId} no longer exists`);
      return 'parent-gone';
    }
  };

  const sendDeferred = async (entry: DispatchEntry) => {
    const note = entry.deferred?.[0];
    if (!note) return;
    const result = await deliver(entry, note.outgoing, [entry], note);
    if (result === 'aborted' || !isCurrent(entry)) return;
    if (result === 'parent-gone') retire(entry, true);
    else {
      entry.deferred?.shift();
      if (!entry.deferred?.length) {
        delete entry.deferred;
        if (entry.deliveryOnly) retire(entry);
      }
    }
    await persist([entry.id]);
  };

  return {
    deliver,
    sendDeferred,
    isRefused: (entry: DispatchEntry) => refusedBySession.get(entry.sessionId)?.has(entry.id) === true,
    hasRefused: (sessionId: string) => refusedBySession.has(sessionId),
    forgetRefused: (sessionId: string) => refusedBySession.delete(sessionId),
  };
};
