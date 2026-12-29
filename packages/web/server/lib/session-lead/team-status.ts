import { describeItem } from '../dispatch-results/bound-wait.js';
import type { DispatchEntry } from '../dispatch-results/runtime.js';
import { currentWait, firstEstimate, isOverEstimate } from '../dispatch-results/status-delivery.js';
import type { poolStatus } from '../pools/status.js';
import type { createSessionRuntime } from '../opencode/session-runtime.js';
import { isString } from '../shared/guards.js';
import type { createDirections } from './directions.js';
import type { LeadJournal } from './journal.js';
import type { LeadDigest } from './metadata.js';
import { evidenceSchema } from './overview.js';
import type { createRoster } from './roster.js';
import type { createLeadTeam } from './team.js';

const TEXT_SHOWN = 240;
const WAITING_TASKS_SHOWN = 20;
const RESOURCES_SHOWN = 6;
const MINUTE_MS = 60_000;

type PoolStatus = ReturnType<typeof poolStatus>;
type Waiting = NonNullable<DispatchEntry['waiting']>;
type Usage = { tokens?: number | undefined; cost?: number | undefined };
type MemberState = 'blocked' | 'working' | 'waiting' | 'done' | 'failed' | 'needs-decision' | 'unknown' | 'idle';
interface Placement { state: MemberState; stateSince: number | null }

export interface TeamStatusSources {
  localContext: ReturnType<typeof createSessionRuntime>['localContext'];
  readWaits: () => Promise<readonly DispatchEntry[]>;
  readPoolStatus: (owner: string) => readonly PoolStatus[];
}
interface Options extends TeamStatusSources {
  journal: LeadJournal;
  directions: Pick<ReturnType<typeof createDirections>, 'inventory' | 'loadRemote' | 'read'>;
  roster: Pick<ReturnType<typeof createRoster>, 'live' | 'known' | 'hasSnapshot'>;
  steps: ReadonlyMap<string, number>;
  team: Pick<ReturnType<typeof createLeadTeam>, 'isHeld' | 'retryOf'>;
  complete: () => boolean;
  clock: (owner: string) => { activeMs: number };
}

const REPORTED = new Map<string, MemberState>([
  ['done', 'done'], ['failed', 'failed'], ['error', 'failed'], ['needs-decision', 'needs-decision'],
]);

const shorten = (value: string) => {
  const line = value.replace(/\s+/g, ' ').trim();
  return line.length > TEXT_SHOWN ? `${line.slice(0, TEXT_SHOWN - 1)}…` : line;
};
const sum = (entries: readonly Usage[], field: keyof Usage) => {
  const known = entries.flatMap((entry) => entry[field] ?? []);
  return entries.length && !known.length ? null : known.reduce((total, value) => total + value, 0);
};

const standing = ({ waiting, held, watching }: DispatchEntry) => Boolean(held || watching
  || (waiting && !waiting.escalated && (!waiting.on || waiting.on.some((item) => !item.ended))));

const waitOf = (wait: Pick<Waiting, 'since' | 'minutes' | 'first' | 'reports' | 'waitingFor' | 'on'>, now: number) => ({
  for: shorten(wait.waitingFor), since: wait.since, ageMinutes: Math.max(0, Math.floor((now - wait.since) / MINUTE_MS)),
  firstEstimate: firstEstimate(wait), estimate: wait.minutes, reports: wait.reports ?? 1,
  running: (wait.on ?? []).filter((item) => !item.ended).map(describeItem),
});
const waitWithoutEstimate = (since: number | null, now: number) => ({
  for: null, since, ageMinutes: since === null ? null : Math.max(0, Math.floor((now - since) / MINUTE_MS)),
  firstEstimate: null, estimate: null, reports: null, running: [],
});

const poolRow = (pool: PoolStatus) => {
  const waiting = pool.tasks.flatMap(({ key, waitingFor }) => (waitingFor?.length ? [{ key, reasons: waitingFor }] : []));
  return {
    squadId: pool.squadId, goal: shorten(pool.goal), state: pool.state, total: pool.total, done: pool.done,
    running: pool.running, blocked: pool.blocked, queued: pool.queued, limit: pool.limit, free: pool.free,
    claimable: pool.claimable, oldestQueuedAt: pool.oldestQueuedAt ?? null,
    tokens: pool.tokens, cost: pool.cost, spendMissing: pool.spendMissing,
    waiting: waiting.slice(0, WAITING_TASKS_SHOWN), waitingOmitted: Math.max(0, waiting.length - WAITING_TASKS_SHOWN),
    stalls: pool.stalls.map(({ key, stallAt, resources }) => ({
      key, stallAt, resources: resources.slice(0, RESOURCES_SHOWN), resourcesOmitted: Math.max(0, resources.length - RESOURCES_SHOWN),
    })),
  };
};

export const createTeamStatus = ({ journal, directions, roster, steps, team, complete, readWaits, readPoolStatus, clock, localContext }: Options) => {
  const latestReports = (owner: string, sessions: string[]) => {
    const rows = journal.database().all(`WITH latest AS (
      SELECT member,id,row_number() OVER(PARTITION BY member ORDER BY sent DESC,rowid DESC) position FROM lead_assignments WHERE owner=?)
      SELECT MAX(sequence),body FROM lead_facts f
      LEFT JOIN latest a ON a.position=1 AND a.member=coalesce(json_extract(body,'$.machineId')||':','')||json_extract(body,'$.sessionId')
      WHERE f.owner=? AND json_extract(body,'$.source')='session' AND json_extract(body,'$.sessionId') IN (SELECT value FROM json_each(?))
        AND (a.id IS NULL OR json_extract(body,'$.assignment.id') IS NULL OR json_extract(body,'$.assignment.id')=a.id)
      GROUP BY json_extract(body,'$.sessionId'),json_extract(body,'$.machineId')`, [owner, owner, JSON.stringify(sessions)]);
    return new Map(rows.map(({ body }) => {
      const report = evidenceSchema.parse(JSON.parse(String(body)));
      return [report.machineId ? `${report.machineId}:${report.sessionId}` : report.sessionId, report];
    }));
  };
  const latestAssignments = (owner: string, members: string[]) => new Map(journal.database()
    .all(`SELECT member,id,direction,sent FROM lead_assignments
      WHERE owner=? AND member IN (SELECT value FROM json_each(?)) ORDER BY sent,rowid`, [owner, JSON.stringify(members)])
    .map(({ member, id, direction, sent }) => [String(member),
      { id: String(id), direction: isString(direction) ? direction : null, sent: Number(sent) }]));

  return async (owner: string, digest?: LeadDigest) => {
    const [dispatched] = await Promise.all([readWaits(), directions.loadRemote()]);
    const now = Date.now();
    const { workers, members: direct, lead, descend } = directions.inventory(owner);
    const live = roster.live(owner);
    const connected = roster.hasSnapshot();
    const reports = latestReports(owner, [...direct.keys()].flatMap((key) => workers.get(key)?.sessionId ?? []));
    const assignments = latestAssignments(owner, [...direct.keys()]);
    const tracks = [...directions.read(owner, digest).values()];
    const waits = new Map(dispatched
      .filter((entry) => !entry.remoteOwner && entry.parentSessionId === owner && (currentWait(entry) || entry.held || entry.watching))
      .map((entry) => [entry.sessionId, entry]));

    const members = [...direct].flatMap(([key, title]) => {
      const worker = workers.get(key);
      if (!worker) return [];
      const report = reports.get(key);
      const assignment = assignments.get(key);
      const current = report && report.at >= (assignment?.sent ?? 0) ? report : undefined;
      const entry = waits.get(key);
      const noted = worker.machine !== null && current?.state === 'waiting' ? current : undefined;
      const measured = (entry && currentWait(entry)) ?? noted?.wait;
      const stands = entry ? standing(entry) : Boolean(noted && !noted.wait?.escalated);
      const below = [...descend([key])].filter((child) => child !== key);
      const branch = below.flatMap((child) => workers.get(child) ?? []);
      const active = below.filter((child) => live.has(child)).length;
      const reported = current && REPORTED.get(current.state);
      const wait = measured ? waitOf(measured, now) : entry || noted ? waitWithoutEstimate(entry?.held?.since ?? null, now) : undefined;

      const placed = (): Placement => {
        if (team.isHeld(key) || entry?.waiting?.blocked) return { state: 'blocked', stateSince: null };
        const since = live.get(key);
        if (since !== undefined) return { state: 'working', stateSince: since };
        if (stands) return { state: 'waiting', stateSince: wait?.since ?? noted?.at ?? null };
        if (reported) return { state: reported, stateSince: current.at };
        if (!roster.known(key)) return { state: 'unknown', stateSince: null };
        const job = live.get(`job:${key}`);
        if (job !== undefined || active) return { state: 'waiting', stateSince: job ?? null };
        return { state: 'idle', stateSince: worker.idle || report?.at || null };
      };
      const { state, stateSince } = placed();
      return [{
        sessionId: worker.sessionId, title: worker.title ?? title, machine: worker.machine, model: worker.model ?? null,
        state, stateSince, retry: team.retryOf(key),
        lastProgressAt: steps.get(key) ?? (Math.max(worker.idle ?? 0, report?.at ?? 0) || null),
        lastReport: report ? { state: report.state, at: report.at, summary: shorten(report.text) } : null,
        wait, idle: state === 'idle', stalled: measured ? isOverEstimate(measured, now) : wait ? null : false,
        assignmentId: assignment?.id ?? null,
        trackId: assignment ? assignment.direction ?? tracks.find(({ assignmentIds }) => assignmentIds?.includes(assignment.id))?.id ?? null : null,
        tokens: worker.tokens ?? null, cost: worker.cost ?? null,
        context: connected && worker.machine === null ? localContext.read(key) : null,
        subtree: { agents: branch.length, active, tokens: sum(branch, 'tokens'), cost: sum(branch, 'cost') },
      }];
    });

    let activeAgents = 0;
    let unknownActive = 0;
    let zeroCostSessions = Number(lead?.cost === 0);
    let tokens = 0;
    let cost = 0;
    let missingTokens = 0;
    let missingCost = 0;
    for (const [key, worker] of workers) {
      if (live.has(key)) activeAgents++;
      else if (!worker.settled && !roster.known(key)) unknownActive++;
      if (worker.tokens === undefined) missingTokens++;
      else tokens += worker.tokens;
      if (worker.cost === undefined) missingCost++;
      else cost += worker.cost;
      if (worker.cost === 0) zeroCostSessions++;
    }
    const tokensKnown = missingTokens < workers.size;
    const costKnown = missingCost < workers.size;
    const count = (state: MemberState) => members.filter((member) => member.state === state).length;
    return {
      at: now, complete: complete() && connected,
      resources: {
        agents: workers.size, activeAgents, unknownActive, activeMs: clock(owner).activeMs,
        tokens: tokensKnown || lead?.tokens !== undefined ? tokens + (lead?.tokens ?? 0) : null,
        costUsd: costKnown || lead?.cost !== undefined ? cost + (lead?.cost ?? 0) : null,
        missingTokens: missingTokens + Number(lead?.tokens === undefined),
        missingCost: missingCost + Number(lead?.cost === undefined), zeroCostSessions,
        leadContext: connected ? localContext.read(owner) : null,
      },
      totals: {
        members: members.length, working: count('working'), waiting: count('waiting'), idle: count('idle'),
        stalled: members.filter(({ stalled }) => stalled).length, needsDecision: count('needs-decision'),
        blocked: count('blocked'), done: count('done'), failed: count('failed'), unknown: count('unknown'),
        tokens: tokensKnown || !workers.size ? tokens : null, cost: costKnown || !workers.size ? cost : null,
        missingTokens, missingCost,
        lead: { tokens: lead?.tokens ?? null, cost: lead?.cost ?? null },
      },
      members, squads: readPoolStatus(owner).map(poolRow),
    };
  };
};
