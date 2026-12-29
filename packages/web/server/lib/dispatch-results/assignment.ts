import { z } from 'zod';
import type { DispatchEntry } from './entries.js';
import { outcomeBody } from './result-text.js';
import type { FollowedTurn } from './turns.js';

const amount = z.number().finite().nonnegative();
export const idleRecordSchema = z.object({
  id: z.string().min(1),
  type: z.literal('idle'),
  outcome: z.enum(['succeeded', 'failed', 'interrupted']),
  error: z.object({ type: z.string() }).optional().catch(undefined),
  time: z.object({ created: amount }),
});
export const assignmentSchema = z.object({
  id: z.string().min(1), started: amount, ended: amount,
  tokens: amount.optional(), cacheReadTokens: amount.optional(), cost: amount.optional(),
});
const record = z.object({
  id: z.string(), type: z.string(), time: z.object({ created: amount }),
  tokens: z.object({ input: amount, output: amount, reasoning: amount, cache: z.object({ read: amount, write: amount }) }).nullish(),
  cost: amount.nullish(),
});

const position = record.pick({ type: true, id: true }).extend({ metadata: z.unknown().optional() });
const author = z.object({ openchamber: z.object({ promptedBy: z.object({ sessionID: z.string() }) }) });

export function assignmentReader(records: unknown[], complete: boolean) {
  const measured = new Map<string, ReturnType<typeof measureAssignment>>();
  const measure = (idle: string) => {
    if (!measured.has(idle)) measured.set(idle, measureAssignment(records, idle));
    return measured.get(idle);
  };
  const index = () => {
    const positions = new Map<string, number>();
    const idles = new Set<string>();
    const prompts = new Map<string, { id: string; sender: string | undefined }>();
    let idle: string | undefined;
    let oldestPrompt: string | undefined;
    for (const [i, raw] of records.entries()) {
      const row = position.safeParse(raw).data;
      if (!row) return;
      if (row.type === 'idle') {
        if (!idleRecordSchema.safeParse(raw).success) return;
        idle = row.id;
        idles.add(idle);
      }
      positions.set(row.id, i);
      if (idle && row.type === 'user') {
        oldestPrompt = idle;
        prompts.set(idle, { id: row.id, sender: author.safeParse(row.metadata).data?.openchamber.promptedBy.sessionID });
      }
    }
    return { positions, prompts, idles, oldestPrompt };
  };
  let history: ReturnType<typeof index>;
  const nextDispatch = (entry: DispatchEntry, turns: FollowedTurn[]) => {
    const saved = Boolean(entry.held || entry.passed?.length);
    if (!turns.length || (turns.length === 1 && !saved)) return;
    history ??= index();
    if (!history) return;
    const { idles, prompts } = history;
    const requests = new Set(entry.asked?.map(({ id }) => id));
    let prior = entry.held?.assignment?.id;
    for (const [i, turn] of turns.entries()) {
      const prompt = prompts.get(turn.idleId);
      if (!prompt) continue;
      const { id, sender } = prompt;
      const previous = turns[i - 1]?.idleId ?? entry.afterIdleId;
      if ((i > 0 || saved) && previous && idles.has(previous) && id !== prior && (requests.has(id) || sender === entry.parentSessionId)
        && measure(turn.idleId)?.id === id) {
        return { index: i, previous, continuation: !prior && !entry.held, firstPrompt: complete && history.oldestPrompt === turn.idleId };
      }
      prior = id;
    }
  };
  const previousAssignment = (entry: DispatchEntry, earlier: FollowedTurn[], target: string, bodyAt: (idle: string) => string | undefined) => {
    const saved = entry.held?.assignment;
    const value = measure(target) ?? (!earlier.length ? saved : undefined);
    if (!value || (saved && saved.id !== value.id)) return;
    const start = history?.positions.get(value.id);
    const covers = (idle: string) => start !== undefined && (history?.positions.get(idle) ?? Infinity) < start;
    if (earlier[0] && !covers(earlier[0].idleId)) return;
    const verifies = (body: string, idle?: string | null) => idle && covers(idle) && bodyAt(idle) === body;
    if (entry.held && !saved && (entry.held.bodies.length !== 1 || !verifies(entry.held.bodies[0] ?? '', entry.afterIdleId))) return;
    if (entry.passed?.length) {
      const ids = entry.quiet?.slice(-entry.passed.length);
      if (!ids || !entry.passed.every((body, i) => verifies(body, ids[i]))) return;
    }
    return value;
  };
  return { nextDispatch, previousAssignment, measure };
}

export function holdAnswers(entry: DispatchEntry, turns: FollowedTurn[], assignments: ReturnType<typeof assignmentReader>, cursor: string, now: number) {
  const held = entry.held ?? { since: now, bodies: [] };
  const measurement = assignments.measure(cursor);
  if (measurement) held.assignment = measurement;
  else delete held.assignment;
  held.bodies.push(...turns.map(turn => outcomeBody(turn.outcome, entry.sessionId)));
  entry.held = held;
  entry.afterIdleId = cursor;
  delete entry.watching;
  return held;
}

export function measureAssignment(records: unknown[], target?: string | null) {
  const turns = [];
  let ended: number | undefined;
  let started: number | undefined;
  let id: string | undefined;
  for (const raw of records) {
    const row = record.safeParse(raw).data;
    if (!row) return;
    if (ended === undefined) {
      if (row.type === 'idle' && (!target || row.id === target)) ended = row.time.created;
      continue;
    }
    if (row.type === 'idle' && id) break;
    if (row.type === 'user') {
      if (id) return;
      id = row.id;
      started = row.time.created;
    }
    if (row.type === 'assistant') {
      if (id) return;
      turns.push(row);
    }
  }
  if (!id || started === undefined || ended === undefined || started > ended) return;
  const tokens = turns.flatMap((step) => step.tokens ?? []);
  const costs = turns.flatMap((step) => step.cost ?? []);
  const result: z.infer<typeof assignmentSchema> = { id, started, ended };
  if (tokens.length && tokens.length === turns.length) {
    result.tokens = tokens.reduce((n, t) => n + t.input + t.output + t.reasoning + t.cache.read + t.cache.write, 0);
    result.cacheReadTokens = tokens.reduce((n, t) => n + t.cache.read, 0);
  }
  if (costs.length && costs.length === turns.length) result.cost = costs.reduce((n, value) => n + value, 0);
  return result;
}
