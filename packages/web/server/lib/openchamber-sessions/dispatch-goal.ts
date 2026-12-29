import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { ownerKeyOfSession } from '../dispatch-results/remote-owner.js';
import { isRecord } from '../shared/guards.js';
import { createSessionGoal, type CreateSessionGoalInput } from '../session-goal/create.js';
import { childOwnerOf } from '../session-lineage.js';
import type { BoardDispatch, DispatchGrant } from './create-session.js';
import { withSessionLocation } from './session-location-gate.js';
import type { MetadataDecider, SessionMetadata } from './session-metadata-store.js';
import type { SessionPayload } from './routes.js';

export type GoalInput = { ok: true; enabled: boolean; tokenBudget: number | null; configured?: true } | { ok: false; error: string };
const budget = z.int().min(1_000).max(100_000_000);

export const resolveGoalInput = (payload: SessionPayload, prompt: string | null): GoalInput => {
  const enabled = payload?.goal === true;
  if (payload?.goalTokenBudget !== undefined && !enabled) {
    return { ok: false, error: 'goalTokenBudget requires goal' };
  }
  if (enabled && !prompt) {
    return { ok: false, error: 'prompt is required when goal is enabled' };
  }
  if (payload?.goalTokenBudget === undefined) return { ok: true, enabled, tokenBudget: null };
  const tokenBudget = budget.safeParse(payload.goalTokenBudget);
  if (!tokenBudget.success) {
    return { ok: false, error: 'goalTokenBudget must be an integer from 1000 to 100000000' };
  }
  return { ok: true, enabled, tokenBudget: tokenBudget.data };
};

const goalOf = (metadata: SessionMetadata | undefined) => isRecord(metadata?.openchamber) ? metadata.openchamber.goal : undefined;

export async function stageDispatchGoal(
  grant: DispatchGrant | void,
  input: CreateSessionGoalInput,
  create: typeof createSessionGoal,
  read: () => Promise<SessionMetadata | undefined>,
  update: (decide: MetadataDecider) => Promise<{ changed: boolean }>,
  recheck?: BoardDispatch['recheckSessionTarget'],
) {
  const check = () => {
    grant?.check();
    recheck?.membership?.check();
  };
  const previous = await read();
  const expectedOwner = grant || recheck?.membership;
  const previousOwner = ownerKeyOfSession({ metadata: previous });
  const previousGoal = goalOf(previous);
  check();
  const goal = await create({ ...input, stageUntilQueued: true });
  const activate = async () => {
    await recheck?.();
    const result = await update(current => {
      check();
      if (expectedOwner) {
        const owner = childOwnerOf({ metadata: current });
        if (owner?.kind !== 'local' || owner.sessionId !== expectedOwner.owner) return null;
      } else if (ownerKeyOfSession({ metadata: current }) !== previousOwner) return null;
      if (!isDeepStrictEqual(goalOf(current), previousGoal)) return null;
      return { openchamber: { goal } };
    });
    return result.changed;
  };
  return async () => {
    try {
      return await (recheck ? withSessionLocation(input.sessionID, activate) : activate());
    } catch {
      return false;
    }
  };
}
