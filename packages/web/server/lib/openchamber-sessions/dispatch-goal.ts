import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { isRecord } from '../shared/guards.js';
import { createSessionGoal, type CreateSessionGoalInput } from '../session-goal/create.js';
import { childOwnerOf } from '../session-lineage.js';
import type { DispatchGrant } from './create-session.js';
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
  grant: DispatchGrant,
  input: CreateSessionGoalInput,
  create: typeof createSessionGoal,
  read: () => Promise<SessionMetadata | undefined>,
  update: (decide: MetadataDecider) => Promise<{ changed: boolean }>,
) {
  const previous = goalOf(await read());
  grant.check();
  const goal = await create({ ...input, stageUntilQueued: true });
  return async () => {
    try {
      const result = await update(current => {
        grant.check();
        const owner = childOwnerOf({ metadata: current });
        if (owner?.kind !== 'local' || owner.sessionId !== grant.owner || !isDeepStrictEqual(goalOf(current), previous)) return null;
        return { openchamber: { goal } };
      });
      return result.changed;
    } catch {
      return false;
    }
  };
}
