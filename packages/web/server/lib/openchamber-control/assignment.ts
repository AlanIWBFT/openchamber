import { z } from 'zod';
import { parseNodeKey } from '../nodes/paths.js';
import type { createLeadActions } from '../session-lead/actions.js';
import { asNonEmptyString } from '../shared/guards.js';
import type { ControlInput } from './contracts.js';
import { OpenChamberControlError } from './error.js';
import type { ControlOptions } from './service.js';

export type AssignmentActions = ReturnType<typeof createLeadActions> & { eligible: (id: string) => boolean };
const receipt = z.object({ assignmentId: z.string(), sessionId: z.string(), directory: z.string() });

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
    direction = await lead.checkDirection(owner, target);
  }
  const sent = now();
  const result = await run();
  options.onDispatchReceipt?.(result);
  if (owner && lead && (direction || lead.eligible(owner))) {
    const landed = receipt.safeParse(result).data;
    if (landed) {
      const node = parseNodeKey(landed.directory);
      try {
        lead.assign(owner, landed.assignmentId, node ? `${node.nodeId}:${landed.sessionId}` : landed.sessionId, direction, sent);
      } catch (error) {
        options.onDispatchReceipt?.(result, 'index-failed');
        throw error;
      }
    }
  }
  return result;
}
