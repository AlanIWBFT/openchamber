import { z } from 'zod';
import { assignmentSchema } from './assignment.js';
import { DISPATCH_RESULT_SOURCE } from './message.js';
import { remoteEntryOwnerSchema } from './remote-owner.js';
import { REPORT_STATES, waitNoteSchema } from './report.js';
import { statusEntryFields } from './status-delivery.js';

export const sessionIdSchema = z.string().regex(/^[A-Za-z0-9_-]{4,128}$/);
const messageIdSchema = z.string().regex(/^msg_[A-Za-z0-9]{8,64}$/);
export const timeSchema = z.number().finite().nonnegative();

export const afterIdleSchema = z.string().min(1).nullable();

const outgoing = z.object({
  text: z.string(),
  description: z.string(),
  metadata: z.object({
    source: z.literal(DISPATCH_RESULT_SOURCE), sessionID: z.string(), assignment: assignmentSchema.optional(), state: z.enum(['completed', 'error', 'cancelled']),
    status: z.enum(REPORT_STATES).optional(), title: z.string().optional(), wakesLead: z.literal(true).optional(), wait: waitNoteSchema.optional(), summaryChars: z.number().int().positive().optional(),
  }),
});

const entrySchema = z.object({
  id: z.string().min(1),
  parentSessionId: sessionIdSchema,
  sessionId: sessionIdSchema,
  dispatchedAt: timeSchema,
  afterIdleId: afterIdleSchema.optional(),
  requestId: z.string().min(1).optional(),
  verifyDelivery: z.literal(true).optional(),
  inheritedThrough: z.string().min(1).optional(),
  messageId: messageIdSchema.optional(),
  reportId: messageIdSchema.optional(),
  requiresOwner: z.literal(true).optional(),
  follow: z.literal(true).optional(),
  followFrom: afterIdleSchema.optional(),
  awaitingTurn: z.literal(true).optional(),
  targetIdleId: z.string().min(1).optional(),
  held: z.object({ since: timeSchema, bodies: z.array(z.string()).min(1), asked: z.literal(true).optional(), assignment: assignmentSchema.optional() }).optional(),
  watching: z.literal(true).optional(),
  remoteOwner: remoteEntryOwnerSchema.optional(),
  closing: z.literal(true).optional(),
  lastMessage: z.literal(true).optional(),
  chosenByAuto: z.literal(true).optional(),
  outgoing: outgoing.optional(),
  deliveryOnly: z.literal(true).optional(),
  deferred: z.array(z.object({ messageId: messageIdSchema, reportId: messageIdSchema.optional(), outgoing })).optional(),
  ...statusEntryFields,
});

export const storedFileSchema = z.object({ entries: z.array(z.unknown()) });

export type DispatchEntry = z.infer<typeof entrySchema>;

export function createDispatchEntries() {
  const entries = new Map<string, DispatchEntry>();
  const allFor = (sessionId: string) => Array.from(entries.values()).filter(entry => entry.sessionId === sessionId);
  const pendingFor = (sessionId: string) => allFor(sessionId).filter(entry => !entry.deliveryOnly);
  const retire = (entry: DispatchEntry, parentGone = false) => {
    const { id, sessionId, parentSessionId, dispatchedAt, chosenByAuto, deferred } = entry;
    if (entries.get(id) !== entry) return;
    if (parentGone || !deferred?.length) entries.delete(id);
    else entries.set(id, { id, sessionId, parentSessionId, dispatchedAt, ...(chosenByAuto && { chosenByAuto }), deliveryOnly: true, deferred });
  };
  return { entries, allFor, pendingFor, retire };
}

export function advanceFollower(entry: DispatchEntry, cursor: string) {
  entry.afterIdleId = cursor;
  delete entry.messageId;
  delete entry.reportId;
  delete entry.targetIdleId;
  delete entry.held;
  delete entry.outgoing;
  delete entry.silent;
}

export function deferContinuation(entry: DispatchEntry) {
  const { messageId, reportId, outgoing, targetIdleId } = entry;
  if (!messageId || !outgoing || !targetIdleId || !entry.silent) throw new Error('Missing quiet continuation');
  (entry.deferred ??= []).push({ messageId, ...(reportId && { reportId }), outgoing });
  advanceFollower(entry, targetIdleId);
}

export function restoreEntries(stored: z.infer<typeof storedFileSchema>) {
  const saved = stored.entries.map((entry) => entrySchema.safeParse(entry).data).filter((entry) => entry !== undefined);
  for (const entry of saved) {
    if (entry.follow || entry.requiresOwner || entry.requestId || entry.promptedAt !== undefined || !entry.asked?.[0]?.id) continue;
    entry.requestId = entry.asked[0].id;
    if (entry.messageId) entry.verifyDelivery = true;
  }
  return saved;
}
