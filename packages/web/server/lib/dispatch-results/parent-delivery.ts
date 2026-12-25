import { z } from 'zod';
import { controlErrorFields } from '../openchamber-control/error.js';
import { formatSyntheticConflictWarning, isSyntheticConflictError, sendSyntheticWithConflictRecovery } from '../opencode/synthetic-conflict.js';
import type { WatchReports } from '../watch/contracts.js';
import { createMessageId, dispatchResultBody, forDelivery, type DispatchResultMessage } from './message.js';
import { writeToOutbox, type DispatchOutbox } from './remote-owner.js';
import type { DispatchEntry } from './runtime.js';

export const admittedResultSchema = z.object({ payload: z.object({ text: z.string(), metadata: z.object({
  state: z.string(), sessionID: z.string(), assignment: z.object({ id: z.string() }).optional(),
}) }) });

interface ParentDeliveryOptions {
  watchReports?: WatchReports | undefined;
  outbox: () => DispatchOutbox | null;
  now: () => number;
  isSessionArchived: (sessionId: string) => boolean | Promise<boolean>;
  isCurrent: (entry: DispatchEntry) => boolean;
  persist: (ids: string[]) => Promise<void>;
  postToParent: (sessionId: string, message: DispatchResultMessage & { id: string; delivery: 'steer'; resume: boolean }) => Promise<z.infer<typeof admittedResultSchema> | null>;
}

export const createParentDelivery = ({ watchReports, outbox, now, isSessionArchived, isCurrent, persist, postToParent }: ParentDeliveryOptions) => {
  const refusedBySession = new Map<string, Set<string>>();

  const deliver = async (entry: DispatchEntry, message: DispatchResultMessage, group: DispatchEntry[] = [entry]): Promise<'delivered' | 'parent-gone' | 'aborted' | 'other-turn'> => {
    if (entry.chosenByAuto) message = { ...message, metadata: { ...message.metadata, chosenByAuto: true } };
    if (entry.remoteOwner) return writeToOutbox(outbox(), entry, message, now()).then(() => 'delivered' as const);
    const { messageId } = entry;
    if (!messageId) throw new Error(`Missing message ID for dispatch result of ${entry.sessionId}`);
    if (entry.verifyDelivery) {
      const prior = watchReports?.previous(entry.parentSessionId, entry.reportId ?? messageId);
      if (prior && (prior.sessionId !== entry.sessionId || prior.state !== message.metadata.state || prior.text !== dispatchResultBody(message.text))) return 'other-turn';
    }
    if (await watchReports?.accept(entry.parentSessionId, entry.reportId ?? messageId, message, !entry.silent)) return 'delivered';
    const archived = await Promise.resolve(isSessionArchived(entry.parentSessionId)).catch(() => false);
    const resume = archived !== true && !entry.silent;
    const groupCurrent = () => group.every(isCurrent);
    try {
      let accepted: z.infer<typeof admittedResultSchema> | null = null;
      const outcome = await sendSyntheticWithConflictRecovery(messageId, {
        now,
        isCurrent: groupCurrent,
        send: async (id) => { accepted = await postToParent(entry.parentSessionId, { id, ...forDelivery(message), delivery: 'steer', resume }); },
        rotateId: entry.reportId ? undefined : async (conflictingId) => {
          if (!groupCurrent() || entry.messageId !== conflictingId) return null;
          const next = createMessageId(now());
          for (const item of group) Object.assign(item, { messageId: next, reportId: conflictingId });
          try {
            await persist(group.map((item) => item.id));
          } catch (error) {
            for (const item of group) {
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

  return {
    deliver,
    isRefused: (entry: DispatchEntry) => refusedBySession.get(entry.sessionId)?.has(entry.id) === true,
    hasRefused: (sessionId: string) => refusedBySession.has(sessionId),
    forgetRefused: (sessionId: string) => refusedBySession.delete(sessionId),
  };
};
