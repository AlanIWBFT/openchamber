import { z } from 'zod';
import { isBoolean, isRecord, isString } from '../shared/object-guards.js';
import { resolveAgentToolAction } from './actions.js';
import type { ControlClient } from './opencode-client.js';
import type { Operation } from './operation-store.js';
import { readToolEnvelope } from './tool-envelope.js';

const id = z.string().min(1).max(256);
const number = z.int().positive();
export const postReceipt = z.object({ boardId: id, memberId: id, postId: number, threadId: number });
const dispatchFacts = z.object({
  prompt: z.enum(['dispatched', 'not-dispatched', 'unknown']),
  registration: z.enum(['registered', 'not-scheduled', 'failed', 'not-requested', 'unknown']),
  direction: z.enum(['linked', 'failed', 'not-requested', 'unknown']),
  directionId: id.optional(),
});
export type DispatchFacts = z.infer<typeof dispatchFacts>;
export const dispatchReceipt = z.object({
  sessionId: id,
  ref: number.optional(),
  assignmentId: id.optional(),
  action: z.enum(['send', 'fork']).optional(),
  promptDispatched: z.boolean(),
  dispatchedAsCommand: z.boolean().optional(),
  resultDelivery: z.object({ status: z.enum(['pending', 'not-scheduled']), registered: z.literal(true).optional() }).optional(),
  atDispatch: dispatchFacts.optional(),
  direction: number.optional(),
  goalEnabled: z.boolean().optional(),
  lead: z.boolean().optional(),
});

type Receipt = z.infer<typeof dispatchReceipt> | z.infer<typeof postReceipt>;
type Call = { input: unknown; content?: string | undefined; source: 'direct' | 'execute' };
export interface RequestFields {
  action: string;
  boardId?: string;
  replyTo?: number;
  quote?: number;
  corrects?: number;
  channel?: 'general';
  ownWork?: boolean;
  returnResult?: boolean;
  goal?: boolean;
  lead?: boolean;
  independentReview?: boolean;
  sessionId?: string;
  to?: number | { authorOf: number };
  direction?: number;
  directionId?: string;
}

function safeInput({ input }: Call, action: string, receipt?: Receipt) {
  if (!isRecord(input) || !isString(input.action) || resolveAgentToolAction(input.action, 'openchamber').action !== action) return;
  const args = isRecord(input.parameters) ? { ...input, ...input.parameters } : input;
  const fields: RequestFields = { action: input.action.trim() };
  if (action.startsWith('board.')) {
    if (!receipt || !('postId' in receipt)) return;
    if (args.boardId === receipt.boardId) fields.boardId = args.boardId;
    const board = isRecord(args.board) ? args.board : args;
    for (const key of ['replyTo', 'quote', 'corrects'] as const) {
      const value = number.safeParse(board[key]).data;
      if (value) fields[key] = value;
    }
    if (board.channel === 'general') fields.channel = 'general';
  } else {
    for (const key of ['ownWork', 'returnResult', 'goal', 'lead', 'independentReview'] as const) {
      if (isBoolean(args[key])) fields[key] = args[key];
    }
    if (receipt && 'sessionId' in receipt) {
      if (args.sessionId === receipt.sessionId) fields.sessionId = args.sessionId;
      const to = z.union([number, z.strictObject({ authorOf: number })]).safeParse(args.to).data;
      if (to) fields.to = to;
      const direction = number.safeParse(args.direction).data;
      if (direction) fields.direction = direction;
      if (receipt.atDispatch?.directionId && args.directionId === receipt.atDispatch.directionId) fields.directionId = args.directionId;
    }
  }
  return fields;
}

function originalReceipt(call: Call, action: string, expected?: Receipt) {
  if (!call.content || !expected) return;
  const envelope = readToolEnvelope(call.content);
  if (!envelope?.ok || envelope.action !== action) return;
  const receipt = ('postId' in expected ? postReceipt : dispatchReceipt).safeParse(envelope.data).data;
  if (receipt && JSON.stringify(receipt) === JSON.stringify(expected)) return receipt;
}

export async function originalFields(client: ControlClient, operation: Operation, receipt?: Receipt) {
  const { caller: sessionID, message: messageID, call, action } = operation;
  const record = await client.session.message.get({ sessionID, messageID }).catch(() => null);
  if (!record || record.id !== messageID || record.type !== 'assistant') return { unavailable: 'message' };
  const matches: Call[] = [];
  for (const part of record.content) {
    if (part.type !== 'tool' || (part.state.status !== 'completed' && part.state.status !== 'error')) continue;
    if (part.name === 'openchamber' && part.id === call) {
      const content = part.state.content?.[0];
      matches.push({ source: 'direct', input: part.state.input, content: content?.type === 'text' ? content.text : undefined });
    }
    if (part.name !== 'execute') continue;
    const rows = part.state.metadata?.toolCalls;
    if (!Array.isArray(rows)) continue;
    for (const item of rows) {
      if (!isRecord(item) || item.tool !== 'openchamber' || !isRecord(item.metadata)) continue;
      const meta = item.metadata.openchamber;
      if (isRecord(meta) && meta.callID === call) matches.push({ source: 'execute', input: item.input });
    }
  }
  const match = matches[0];
  if (matches.length !== 1 || !match) return { unavailable: matches.length ? 'ambiguous-call' : 'missing-or-truncated-call' };
  const request = safeInput(match, action, receipt);
  if (!request) return { unavailable: 'input' };
  const original = originalReceipt(match, action, receipt);
  return {
    source: match.source, request, redacted: true,
    ...(original ? { receipt: original } : { receiptUnavailable: true }),
  };
}
