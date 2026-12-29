import { z } from 'zod';
import { parseNodeKey } from '../nodes/paths.js';
import type { createLeadActions } from '../session-lead/actions.js';
import { asNonEmptyString, isBoolean, isRecord, isString } from '../shared/guards.js';
import type { ControlInput } from './contracts.js';
import { OpenChamberControlError } from './error.js';
import type { DispatchFacts } from './operation-history.js';
import type { ControlOptions } from './service.js';

export type AssignmentActions = ReturnType<typeof createLeadActions> & { eligible: (id: string) => boolean };
const receipt = z.object({ assignmentId: z.string(), sessionId: z.string(), directory: z.string() });

function dispatchFacts<T>(input: ControlInput, result: T, direction: string | null): DispatchFacts | undefined {
  if (!isRecord(result) || !isBoolean(result.promptDispatched)) return;
  const sent = result.promptDispatched;
  const delivery = result.resultDelivery;
  const remote = isString(result.directory) && parseNodeKey(result.directory);
  const requested = input.returnResult === true || (input.ownWork === true && input.returnResult === undefined && input.wait !== true && asNonEmptyString(input.prompt));
  let registration: DispatchFacts['registration'] = 'unknown';
  if (isRecord(delivery)) {
    if (sent && delivery.status === 'pending' && (delivery.registered === true || remote)) registration = 'registered';
    if (delivery.status === 'not-scheduled') {
      if (!sent) registration = 'not-scheduled';
      else if (!remote) registration = 'failed';
    }
  } else if (!requested && delivery === undefined) registration = 'not-requested';
  return {
    prompt: sent ? 'dispatched' : result.promptError ? 'unknown' : 'not-dispatched',
    registration,
    direction: direction ? 'unknown' : 'not-requested',
    ...(direction && { directionId: direction }),
  };
}

export async function withAssignment<T>(action: string, input: ControlInput, options: ControlOptions,
  lead: AssignmentActions | null, now: () => number, run: () => Promise<T>) {
  if (options.hubCaller || !['session.create', 'session.send', 'session.fork'].includes(action)) return run();
  const owner = asNonEmptyString(options.contextSessionId);
  let direction: string | null = null;
  if (input.directionId !== undefined || input.direction !== undefined) {
    const ref = z.int().positive().safeParse(input.direction).data;
    if (input.direction !== undefined && (input.directionId !== undefined || !ref)) {
      throw new OpenChamberControlError('Use a positive direction number or a directionId, never both', 400);
    }
    const target = ref ?? asNonEmptyString(input.directionId);
    const prompt = asNonEmptyString(input.prompt);
    if (!owner || !target || !lead || !prompt || prompt.startsWith('/') || input.wait === true
      || (action === 'session.create' ? input.ownWork !== true || input.returnResult === false : input.returnResult !== true)) {
      throw new OpenChamberControlError('direction or directionId needs a plain lead prompt (no /command) with ownWork on create or returnResult on send or fork', 400);
    }
    let mark: number | undefined;
    direction = await lead.checkDirection(owner, target, at => { mark = at; });
    if (options.controlToolAuthorized && !Number.isFinite(mark)) throw new OpenChamberControlError('Could not verify the Lead direction before dispatch.', 409);
    if (mark !== undefined) options.onDispatchReceipt?.(undefined, 'direction-checked', mark);
  }
  const sent = now();
  const result = await run();
  const facts = options.controlToolAuthorized ? dispatchFacts(input, result, direction) : undefined;
  const answer = facts && isRecord(result) ? {
    ...result, atDispatch: facts,
    ...(facts.registration === 'registered' && isRecord(result.resultDelivery) && { resultDelivery: { ...result.resultDelivery, registered: true } }),
  } : result;
  options.onDispatchReceipt?.(answer);
  if (owner && lead && (direction || lead.eligible(owner))) {
    const landed = receipt.safeParse(result).data;
    if (landed) {
      const node = parseNodeKey(landed.directory);
      try {
        lead.assign(owner, landed.assignmentId, node ? `${node.nodeId}:${landed.sessionId}` : landed.sessionId, direction, sent);
      } catch (error) {
        if (facts && direction) facts.direction = 'failed';
        options.onDispatchReceipt?.(answer, 'index-failed');
        throw error;
      }
      if (facts && direction) {
        facts.direction = 'linked';
        if (input.direction !== undefined) return { ...answer, direction: input.direction };
      }
    }
  }
  return answer;
}
