import crypto from 'node:crypto';
import fs, { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import express from 'express';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createAgentToolRuntime } from '../agent-tool/runtime.js';
import { translateWireEvent } from '../event-stream/translate-v2.js';
import { createOpenChamberControlService } from '../openchamber-control/service.js';
import { createOpenCodeSessionMetadata } from '../openchamber-sessions/session-metadata-store.js';
import { createSessionRuntime } from '../opencode/session-runtime.js';
import { claim, create } from '../pools/queue.js';
import { poolStatus } from '../pools/status.js';
import { createSessionLeadServer } from './server.js';

const owner = 'ses_owner';
const MINUTE = 60_000;
const NOW = 100 * MINUTE;
let dataDir;
let server;
let sessions;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'lead-team-'));
});
afterEach(async () => {
  server?.stop();
  sessions.dispose();
  server = undefined;
  vi.unstubAllGlobals();
  vi.useRealTimers();
  await rm(dataDir, { recursive: true, force: true });
});

const child = (id, extra = {}) => ({ id, parentID: owner, kind: 'operator-child', title: id, leadDirectory: null, created: 1, idle: 0, tokens: 10, cost: 1, ...extra });
const start = async ({ rows = [], waits = [], pools = [], delegations = [], ready = true, connect = true, lead = {}, readSessionMetadata } = {}) => {
  const state = { ready };
  const all = [{ id: owner, parentID: null, kind: null, title: 'Lead', leadDirectory: dataDir, tokens: 1000, cost: 50, ...lead }, ...rows];
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: {} })));
  sessions = createSessionRuntime({ writeSseEvent() {}, getNotificationClients: () => [] });
  server = createSessionLeadServer({
    dataDir, createError: (message, status) => Object.assign(new Error(message), { status }),
    listPools: () => [], readWatch: () => [], isQuiet: () => false,
    entries: () => all, complete: () => state.ready, ready: async () => state.ready, indexed: (id) => all.find((row) => row.id === id) ?? null,
    resolveSessionDirectory: async () => dataDir,
    readSessionMetadata: readSessionMetadata ?? (async (id) => (id === owner ? { openchamber: { lead: { at: 1 } } } : {})),
    buildOpenCodeUrl: (route) => `http://localhost${route}`, getOpenCodeAuthHeaders: () => ({}),
    listLeads: async () => [{ id: owner, directory: dataDir }], pendingRequests: () => ({}),
    readInstanceSettings: async () => ({ leadsAutoCompact: false }),
    readWaits: async () => waits, readPoolStatus: () => pools, localContext: sessions.localContext,
  });
  server.observeDelegations(() => delegations, async () => {});
  const read = () => server.actions.execute('lead.team', {}, owner);
  if (connect) {
    server.onStreamStatus({ type: 'connect' });
    await vi.waitFor(async () => expect((await read()).complete).toBe(state.ready));
    // Waiting moves the faked clock.
    vi.setSystemTime(NOW);
  }
  return { read, state, member: async (id, machine = null) => (await read()).members.find((row) => row.sessionId === id && row.machine === machine) };
};
const status = (sessionID, type) => ({ type: 'session.status', properties: { sessionID, status: { type } } });
const busy = (id) => server.processPayload(status(id, 'busy'), dataDir);
const wireStatus = (type, data = {}, remote = false) => {
  for (const event of translateWireEvent({ type, created: Date.now(), data: { sessionID: 'ses_a', ...data } })) {
    if (remote) server.observeRemote(event, node.id, owner);
    else server.processPayload(event, dataDir);
  }
};
const report = (sessionID, state, { text = 'Result', origin, wait, assignment, id = `${sessionID}-${state}-${Date.now()}` } = {}) => server.recordReport(owner, id, {
  text: `<openchamber-session sessionID="${sessionID}">\nStatus: ${state}\n${text}\n</openchamber-session>`,
  metadata: { source: 'openchamber-session', sessionID, state: 'completed', status: state, origin, wait, assignment },
});
const waitingEntry = (sessionId, ageMinutes, extra = {}) => ({
  id: `dispatch-${sessionId}`, parentSessionId: owner, sessionId, dispatchedAt: 1, follow: true,
  waiting: { since: NOW - ageMinutes * MINUTE, at: NOW, minutes: 60, first: 20, reports: 3, waitingFor: 'the build', summary: 'Building', checkIns: 0, ...extra },
});
const node = { id: 'node1', name: 'Linux' };
const delegation = (sessionId, extra = {}) => ({ sessionId, nodeId: node.id, parentSessionId: owner, recipient: { kind: 'session', sessionId: owner }, createdAt: new Date(1).toISOString(), closedAt: null, title: 'Remote work', ...extra });

it('places every member in one state and counts them', async () => {
  const shell = { kind: 'shell', id: 'sh_1', label: 'bun run build' };
  const { read, member } = await start({
    rows: ['works', 'asks', 'waits', 'stuck', 'gaveup', 'over', 'held', 'done', 'failed', 'decides', 'free'].map((id) => child(id, { model: 'p/m', idle: 5 })),
    waits: [
      waitingEntry('waits', 39, { on: [shell, { ...shell, id: 'sh_0', ended: true }] }),
      waitingEntry('stuck', 5, { blocked: true }),
      waitingEntry('gaveup', 90, { escalated: true }),
      waitingEntry('over', 40),
      { id: 'h', parentSessionId: owner, sessionId: 'held', dispatchedAt: 1, held: { since: NOW - MINUTE, bodies: ['x'] } },
      { ...waitingEntry('free', 90), remoteOwner: { hub: 'other', hubLabel: 'Other' } },
    ],
  });
  for (const [id, state] of [['done', 'done'], ['failed', 'failed'], ['decides', 'needs-decision']]) report(id, state, { text: 'x '.repeat(400) });
  busy('works');
  busy('asks');
  server.waitingPage({ type: 'waiting', sessionId: 'asks', callId: 'page' });

  const { members, totals } = await read();
  expect(Object.fromEntries(members.map(({ sessionId, state }) => [sessionId, state]))).toEqual({
    works: 'working', asks: 'blocked', waits: 'waiting', stuck: 'blocked', gaveup: 'idle', over: 'waiting', held: 'waiting',
    done: 'done', failed: 'failed', decides: 'needs-decision', free: 'idle',
  });
  expect(totals).toMatchObject({ members: 11, working: 1, blocked: 2, waiting: 3, done: 1, failed: 1, needsDecision: 1, idle: 2, unknown: 0, stalled: 2 });
  expect(await member('waits')).toMatchObject({
    model: 'p/m', stateSince: NOW - 39 * MINUTE, stalled: false, idle: false,
    wait: { for: 'the build', ageMinutes: 39, firstEstimate: 20, estimate: 60, reports: 3, running: ['shell sh_1 (bun run build)'] },
  });
  expect((await member('over')).stalled).toBe(true);
  expect(await member('held')).toMatchObject({ stalled: null, wait: { firstEstimate: null, ageMinutes: 1 } });
  expect(await member('free')).toMatchObject({ idle: true, stateSince: 5, wait: undefined });
  expect((await member('done')).lastReport.summary.length).toBeLessThanOrEqual(240);
});

it('shows the wait of a child whose turn is still open by its first estimate and its first report', async () => {
  const entry = waitingEntry('ses_a', 69);
  const { waiting, ...row } = entry;
  const { member } = await start({ rows: [child('ses_a'), child('ses_b')], waits: [
    { ...row, episode: { ...waiting, first: 3, minutes: 12, reports: 2, openTurn: NOW } },
    { ...waitingEntry('ses_b', 69), waiting: undefined, episode: { ...waiting, first: 3 } },
  ] });
  busy('ses_a');
  busy('ses_b');
  expect(await member('ses_a')).toMatchObject({ state: 'working', stalled: true, wait: { for: 'the build', ageMinutes: 69, firstEstimate: 3, estimate: 12, reports: 2 } });
  // A wait set aside for a question is no wait while the child has not said so again.
  expect(await member('ses_b')).toMatchObject({ state: 'working', stalled: false, wait: undefined });
});

it('ignores a late measured report for a superseded prompt on the same member', async () => {
  const { member } = await start({ rows: [child('ses_a')] });
  server.actions.assign(owner, 'old', 'ses_a', 'a', NOW - 10);
  server.actions.assign(owner, 'new', 'ses_a', 'b', NOW - 5);
  report('ses_a', 'done', { assignment: { id: 'old', started: NOW - 10, ended: NOW - 7 } });
  expect(await member('ses_a')).toMatchObject({ state: 'idle', assignmentId: 'new', trackId: 'b', lastReport: null });
  report('ses_a', 'failed', { assignment: { id: 'new', started: NOW - 5, ended: NOW } });
  report('ses_a', 'done', { id: 'retry', assignment: { id: 'old', started: NOW - 10, ended: NOW - 7 } });
  expect(await member('ses_a')).toMatchObject({ state: 'failed', assignmentId: 'new', trackId: 'b', lastReport: { state: 'failed' } });
});

it('does not call a reused child done until it reports on its newest assignment', async () => {
  const { member } = await start({ rows: [child('ses_a')] });
  server.actions.assign(owner, 'msg_1', 'ses_a', 'track', NOW - 10);
  report('ses_a', 'done');
  expect(await member('ses_a')).toMatchObject({ state: 'done', assignmentId: 'msg_1', trackId: 'track' });
  server.actions.assign(owner, 'msg_2', 'ses_a', null, NOW + 10);
  expect(await member('ses_a')).toMatchObject({ state: 'idle', assignmentId: 'msg_2', trackId: null, lastReport: { state: 'done' } });
  vi.setSystemTime(NOW + 20);
  report('ses_a', 'done');
  expect((await member('ses_a')).state).toBe('done');
});

it('lists direct children only, sums what is below them and counts every session once', async () => {
  const { read, member } = await start({ rows: [
    child('ses_a'), child('ses_sub', { parentID: 'ses_a', kind: null }), child('ses_deep', { parentID: 'ses_sub', kind: null, cost: undefined }),
    child('ses_worker', { kind: 'workflow-agent', poolId: 'pool_1', tokens: 7 }),
    child('ses_old', { archived: 5, tokens: 3 }),
  ] });
  busy('ses_deep');
  const { members, totals } = await read();
  expect(members.map(({ sessionId }) => sessionId)).toEqual(['ses_a']);
  expect(await member('ses_a')).toMatchObject({ state: 'waiting', tokens: 10, subtree: { agents: 2, active: 1, tokens: 20, cost: 1 } });
  expect(totals).toMatchObject({ members: 1, tokens: 40, cost: 4, missingTokens: 0, missingCost: 1, lead: { tokens: 1000, cost: 50 } });
  expect((await read()).resources).toMatchObject({ agents: 5, activeAgents: 1, unknownActive: 0, tokens: 1040, costUsd: 54, missingTokens: 0, missingCost: 1 });
});

it('counts native agents and concurrent activity once, keeping missing usage distinct from recorded zero', async () => {
  const absent = { tokens: undefined, cost: undefined };
  const native = child('ses_native', { kind: null, ...absent });
  const { read } = await start({ lead: absent, rows: [native], delegations: [delegation('ses_native')] });
  expect((await read()).resources).toMatchObject({ agents: 2, unknownActive: 1, tokens: null, costUsd: null, missingTokens: 3, missingCost: 3, zeroCostSessions: 0 });
  busy(owner);
  vi.setSystemTime(NOW + 10);
  busy(native.id);
  server.observeRemote(status(native.id, 'busy'), node.id, owner);
  native.tokens = 0;
  native.cost = 0;
  vi.setSystemTime(NOW + 30);
  const team = await read();
  expect(team.totals.members).toBe(1);
  expect(team.resources).toMatchObject({ agents: 2, activeAgents: 2, unknownActive: 0, activeMs: 30, tokens: 0, costUsd: 0, missingTokens: 2, missingCost: 2, zeroCostSessions: 1 });
  server.onStreamStatus({ type: 'disconnect' });
  vi.setSystemTime(NOW + 100);
  expect((await read()).resources).toMatchObject({ activeAgents: 0, unknownActive: 2, activeMs: 30 });
});

it('reads the latest local step without fetching, and requires a new measurement after compaction or a connection gap', async () => {
  const { read, member } = await start({ rows: [child('ses_a')], delegations: [delegation('ses_a')] });
  const wire = (sessionID, type, tokens, spaceId = null) => {
    for (const event of translateWireEvent({ type, created: 1, data: { sessionID, assistantMessageID: 'msg_step', tokens } })) {
      sessions.processOpenCodeSsePayload(event, { spaceId });
    }
  };
  const tokens = { input: 11, output: 3, reasoning: 4, cache: { read: 20, write: 2 } };
  const sample = { tokens: 40, inputTokens: 33, observedAt: NOW };
  fetch.mockClear();
  expect((await read()).resources).toMatchObject({ leadContext: null, contextWindow: null, leadGoal: null });
  wire(owner, 'session.step.ended', tokens);
  wire('ses_a', 'session.step.ended', tokens);
  vi.setSystemTime(NOW + 100);
  wire('ses_a', 'session.step.ended', { ...tokens, input: 500 }, node.id);
  expect(await member('ses_a')).toMatchObject({ tokens: 10, context: sample });
  expect((await member('ses_a', node.id)).context).toBeNull();
  wire('ses_a', 'session.compaction.ended', undefined, node.id);
  wire('ses_a', 'session.deleted', undefined, node.id);
  expect((await member('ses_a')).context).toEqual(sample);
  expect(sessions.getSessionContextSnapshot()).not.toHaveProperty('ses_a');
  const contextWindow = { autoCompact: true, inputLimit: 100, compactionThreshold: 90, estimatedPromptTokens: 52 };
  const compact = await server.actions.execute('lead.team', { compact: true }, owner, undefined, contextWindow);
  expect(compact.resources).toMatchObject({ leadContext: sample, contextWindow });
  expect((await read()).resources.contextWindow).toBeNull();
  expect(compact.members.map(m => m.machine)).toEqual([node.id]);
  wire('ses_a', 'session.compaction.ended');
  expect((await member('ses_a')).context).toBeNull();
  wire('ses_a', 'session.step.ended', tokens);
  expect((await member('ses_a')).context.observedAt).toBe(NOW + 100);
  wire('ses_a', 'session.step.failed', tokens);
  expect((await member('ses_a')).context).toBeNull();
  wire('ses_a', 'session.step.ended', { input: 200, output: 30 });
  expect((await member('ses_a')).context).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
  server.onStreamStatus({ type: 'disconnect' });
  expect((await read()).resources.leadContext).toBeNull();
  server.onStreamStatus({ type: 'connect' });
  await vi.waitFor(async () => expect((await read()).complete).toBe(true));
  expect((await read()).resources.leadContext).toBeNull();
  wire(owner, 'session.step.ended', tokens);
  expect((await read()).resources.leadContext.tokens).toBe(40);
});

it.each(['connect', 'initial-error'])('drops lead and member measurements across a rebind without disconnect (%s)', async (status) => {
  const { read } = await start({ rows: [child('ses_a')] });
  const step = (sessionID, input) => {
    const tokens = { input, output: 2, reasoning: 0, cache: { read: 0, write: 0 } };
    const [event] = translateWireEvent({ type: 'session.step.ended', created: 1, data: { sessionID, assistantMessageID: 'msg_step', tokens } });
    sessions.processOpenCodeSsePayload(event);
  };
  step(owner, 10);
  step('ses_a', 20);
  const snapshot = sessions.getSessionContextSnapshot();
  expect(await read()).toMatchObject({ resources: { leadContext: { tokens: 12 } }, members: [{ context: { tokens: 22 } }] });
  const empty = { resources: { leadContext: null }, members: [{ context: null }] };
  if (status === 'initial-error') {
    server.pauseForStreamGap();
    expect(await read()).toMatchObject(empty);
    server.onStreamStatus({ type: 'initial-error', buildUrlFailed: true, error: new Error('unavailable') });
    expect(await read()).toMatchObject(empty);
  }
  server.onStreamStatus({ type: 'connect' });
  await vi.waitFor(async () => expect(await read()).toMatchObject({ ...empty, complete: true }));
  expect(sessions.getSessionContextSnapshot()).toEqual(snapshot);
  step('ses_a', 30);
  expect(await read()).toMatchObject({ resources: { leadContext: null }, members: [{ context: { tokens: 32 } }] });
  step(owner, 40);
  expect((await read()).resources.leadContext.tokens).toBe(42);
});

it('keeps a machine\'s child apart from a local one with the same id, and never calls an unseen one idle', async () => {
  const { read, member } = await start({ rows: [child('ses_a')], delegations: [delegation('ses_a'), delegation('ses_closed', { closedAt: new Date(2).toISOString() })] });
  expect(await member('ses_a')).toMatchObject({ state: 'idle' });
  expect(await member('ses_a', node.id)).toMatchObject({ state: 'unknown', idle: false, title: 'Remote work', model: null, tokens: null });
  expect((await read()).members).toHaveLength(2);

  server.observeRemote(status('ses_a', 'busy'), node.id, owner);
  vi.setSystemTime(NOW + 5);
  server.observeRemote({ type: 'session.updated', properties: { sessionID: 'ses_a', info: {
    cost: 2, tokens: { input: 5, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  } } }, node.id, owner);
  expect(await member('ses_a', node.id)).toMatchObject({ state: 'working', lastProgressAt: NOW + 5, tokens: 5, cost: 2 });
  expect(await member('ses_a')).toMatchObject({ state: 'idle', tokens: 10 });
});

it('keeps retries active by machine without restarting the clock or exposing the provider error', async () => {
  const { read, member } = await start({ rows: [child('ses_a')], delegations: [delegation('ses_a')] });
  wireStatus('session.execution.started');
  vi.setSystemTime(NOW + 10);
  wireStatus('session.retry.scheduled', { attempt: 1, at: NOW + 100 });
  wireStatus('session.retry.scheduled', {}, true);
  expect(await member('ses_a')).toMatchObject({ state: 'working', stateSince: NOW, retry: { attempt: 1, next: NOW + 100 } });
  expect((await member('ses_a', node.id)).retry).toEqual({ attempt: null, next: null });
  vi.setSystemTime(NOW + 200);
  wireStatus('session.retry.scheduled', { attempt: 2, at: NOW + 400, error: { message: 'private' } });
  const compact = await server.actions.execute('lead.team', { compact: true }, owner);
  expect(compact.members).toHaveLength(2);
  expect(compact.resources).toMatchObject({ activeAgents: 2, activeMs: 200 });
  expect(JSON.stringify(compact)).not.toContain('private');
  expect(await member('ses_a')).toMatchObject({ stateSince: NOW, retry: { attempt: 2, next: NOW + 400 } });
  server.waitingPage({ type: 'waiting', sessionId: 'ses_a', callId: 'page' });
  wireStatus('session.retry.scheduled', { attempt: 3, at: NOW + 500 });
  expect(await member('ses_a')).toMatchObject({ state: 'blocked', retry: { attempt: 3 } });
  expect((await read()).resources.activeAgents).toBe(1);
  server.waitingPage({ type: 'settled', sessionId: 'ses_a', callId: 'page' });
  wireStatus('session.step.started', { assistantMessageID: 'msg_retry' });
  expect(await member('ses_a')).toMatchObject({ state: 'working', retry: undefined });
  wireStatus('session.execution.failed', {}, true);
  expect(await member('ses_a', node.id)).toMatchObject({ state: 'idle', retry: undefined });
  wireStatus('session.retry.scheduled', { attempt: -1, at: 10.5 });
  expect((await member('ses_a')).retry).toEqual({ attempt: null, next: null });
  wireStatus('session.execution.succeeded');
  expect((await read()).resources.activeAgents).toBe(0);
  expect((await member('ses_a')).retry).toBeUndefined();
});

it('drops retry details on node loss, disconnect and active rebind, keeping newer stream evidence', async () => {
  const { read, member } = await start({ rows: [child('ses_a')], delegations: [delegation('ses_a')] });
  const retry = { attempt: 2, at: NOW + 500 };
  wireStatus('session.retry.scheduled', retry, true);
  server.dropNode(node.id);
  expect((await member('ses_a', node.id)).state).toBe('unknown');
  expect((await member('ses_a', node.id)).retry).toBeUndefined();
  for (const gap of ['disconnect', 'rebind', 'connect']) {
    wireStatus('session.retry.scheduled', retry);
    expect((await member('ses_a')).retry?.attempt).toBe(2);
    if (gap === 'disconnect') server.onStreamStatus({ type: 'disconnect' });
    if (gap === 'rebind') {
      wireStatus('session.retry.scheduled', retry, true);
      server.pauseForStreamGap();
      expect((await member('ses_a')).state).toBe('unknown');
      expect(await member('ses_a', node.id)).toMatchObject({ state: 'working', retry: { attempt: 2 } });
    }
    if (gap !== 'connect') expect((await member('ses_a')).retry).toBeUndefined();
    fetch.mockImplementation(async () => Response.json({ data: gap === 'rebind' ? { ses_a: {} } : {} }));
    server.onStreamStatus({ type: 'connect' });
    await vi.waitFor(async () => expect((await read()).complete).toBe(true));
    expect(await member('ses_a')).toMatchObject({ state: gap === 'rebind' ? 'working' : 'idle', retry: undefined });
  }
  server.onStreamStatus({ type: 'disconnect' });
  expect((await member('ses_a', node.id)).retry).toBeUndefined();
  fetch.mockImplementation(async () => Response.json({ data: { ses_a: {} } }));
  server.onStreamStatus({ type: 'connect' });
  wireStatus('session.retry.scheduled', retry);
  await vi.waitFor(async () => expect((await read()).complete).toBe(true));
  expect((await member('ses_a')).retry).toEqual({ attempt: 2, next: retry.at });
});

it('reads a remote wait from the report that carries it and leaves the estimate unknown without it', async () => {
  const { member } = await start({ delegations: [delegation('ses_new'), delegation('ses_older')] });
  const wait = { since: NOW - 40 * MINUTE, at: NOW, minutes: 60, first: 20, reports: 2, waitingFor: 'the build' };
  report('ses_new', 'waiting', { origin: node, wait });
  report('ses_older', 'waiting', { origin: node });
  expect(await member('ses_new', 'Linux')).toMatchObject({ state: 'waiting', stalled: true, wait: { for: 'the build', ageMinutes: 40, firstEstimate: 20, reports: 2 } });
  expect(await member('ses_older', 'Linux')).toMatchObject({ state: 'waiting', stateSince: NOW, stalled: null, wait: { firstEstimate: null, since: null } });
  vi.setSystemTime(NOW + 1);
  report('ses_new', 'waiting', { origin: node, wait: { ...wait, escalated: true } });
  expect((await member('ses_new', 'Linux')).state).not.toBe('waiting');
});

it('falls back to the idle time until this server sees a step', async () => {
  const row = child('ses_a', { idle: NOW - MINUTE });
  const { member } = await start({ rows: [row] });
  expect((await member('ses_a')).lastProgressAt).toBe(NOW - MINUTE);
  server.usageChanged(row);
  expect((await member('ses_a')).lastProgressAt).toBe(NOW);
});

it('carries a squad\'s free slots and why its tasks wait without adding its spend', async () => {
  const pool = create(owner, '/project', { goal: 'Ship', approvedModels: ['p/m'], limit: 2, tasks: [
    { key: 'build', brief: 'Build' }, { key: 'check', brief: 'Check', dependsOn: ['build'] },
  ] });
  claim(pool, new Map());
  pool.tasks[0].attempt.sessionId = 'ses_worker';
  const { read } = await start({
    rows: [child('ses_worker', { kind: 'workflow-agent', poolId: pool.poolId, tokens: 7 })],
    pools: [poolStatus(pool, [], () => ({ tokens: 7, cost: 1 }), NOW)],
  });
  const team = await read();
  expect(team.totals).toMatchObject({ members: 0, tokens: 7 });
  expect(team.resources).toMatchObject({ agents: 1, tokens: 1007, costUsd: 51 });
  expect(team.squads).toMatchObject([{ squadId: pool.poolId.replace('pool_', 'squad_'), free: 1, queued: 1, claimable: 0, tokens: 7,
    waiting: [{ key: 'check', reasons: [{ reason: 'dependency', key: 'build', state: 'running' }] }] }]);
});

it('bounds the reserved resources in both team views without counting a squad stall as a member wait', async () => {
  const resources = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
  const pool = create(owner, '/project', { goal: 'Ship', approvedModels: ['p/m'], resources: resources.map(name => ({ name })), tasks: [{ key: 'build', brief: 'Build', resources }] });
  const item = claim(pool, new Map());
  vi.setSystemTime(NOW + 15 * MINUTE);
  item.attempt.stallAt = Date.now();
  const { read } = await start({ pools: [poolStatus(pool, [], () => null, Date.now())] });
  const full = await read();
  expect(full.squads[0].stalls).toEqual([{ key: 'build', stallAt: item.attempt.stallAt, resources: resources.slice(0, 6), resourcesOmitted: 1 }]);
  expect(full.totals.stalled).toBe(0);
  expect((await server.actions.execute('lead.team', { compact: true }, owner)).squads).toEqual(full.squads);
});

it('shows exceptions with whole-team spend and dependency information on a compact read', async () => {
  const pool = create(owner, '/project', { goal: 'Ship', approvedModels: ['p/m'], tasks: [
    { key: 'build', brief: 'Build' }, { key: 'check', brief: 'Check', dependsOn: ['build'] },
  ] });
  const { read } = await start({
    rows: ['building', 'finished', 'stuck', 'decision', 'failed'].map((id) => child(id)),
    waits: [waitingEntry('stuck', 40)], pools: [poolStatus(pool, [], () => null, NOW)],
  });
  busy('building');
  report('finished', 'done');
  report('decision', 'needs-decision');
  report('failed', 'failed');
  const full = await read();
  const compact = await server.actions.execute('lead.team', { compact: true }, owner);
  expect(compact.members.map((row) => row.sessionId).sort()).toEqual(['decision', 'failed', 'stuck']);
  expect(compact).toMatchObject({ membersOmitted: 2, totals: full.totals, resources: full.resources, squads: full.squads, complete: true });
  expect(compact.squads[0].waiting).toContainEqual(expect.objectContaining({ key: 'check' }));
  await expect(server.actions.execute('lead.team', { compact: 'true' }, owner)).rejects.toMatchObject({ status: 400 });
});

it('says its answer is incomplete before the index is ready and refuses a session that is not a lead', async () => {
  const { read } = await start({ rows: [child('ses_a')], ready: false, connect: false });
  expect(await read()).toMatchObject({ complete: false, totals: { unknown: 1, idle: 0 } });
  await expect(server.actions.execute('lead.team', {}, 'ses_a')).rejects.toMatchObject({ status: 409 });
  await expect(server.actions.execute('lead.team', { sessionId: owner }, null)).rejects.toMatchObject({ status: 400 });
});

it('binds full and compact resources to the authenticated plugin call and its single Lead metadata read', async ({ onTestFinished }) => {
  const app = express();
  const listener = await new Promise((resolve) => {
    const http = app.listen(0, '127.0.0.1', () => resolve(http));
  });
  onTestFinished(() => new Promise((resolve) => listener.close(resolve)));
  const port = listener.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const goal = { id: 'private-id', objective: 'private-text', statusReason: 'private-reason', status: 'paused', tokenBudget: 200, tokensUsed: 14, updatedAt: 90 };
  app.get('/api/session/:id', (req, res) => {
    const openchamber = req.params.id === owner ? { lead: { at: 1 }, goal } : { goal: { ...goal, tokensUsed: 99 } };
    res.json({ data: { id: req.params.id, metadata: { openchamber } } });
  });
  const metadata = createOpenCodeSessionMetadata({ buildOpenCodeUrl: () => origin, getOpenCodeAuthHeaders: () => ({}) });
  const localFetch = globalThis.fetch;
  await start({ connect: false, rows: [child('ses_other')], readSessionMetadata: metadata.read });
  const requests = [];
  const bodies = [];
  vi.stubGlobal('fetch', async (url, init) => {
    const target = new URL(url instanceof Request ? url.url : url);
    requests.push(target.pathname);
    if (target.origin !== origin) throw new Error('Unexpected network request');
    if (target.pathname === '/api/openchamber/agent-tool') bodies.push(JSON.parse(init.body));
    return localFetch(url, init);
  });
  const control = createOpenChamberControlService({ leadActions: server.actions });
  const bridge = createAgentToolRuntime({ crypto, path, fsPromises: fs, instanceDir: dataDir, getActivePort: () => port, executeAction: control.execute });
  bridge.registerRoutes(app, express);
  const directory = await bridge.materializePlugin({ includeWeb: false, includeMemory: false });
  const env = bridge.createChildEnv();
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  for (const name of ['NO_PROXY', 'no_proxy']) vi.stubEnv(name, '127.0.0.1');
  onTestFinished(() => vi.unstubAllEnvs());
  const plugin = await import(pathToFileURL(path.join(directory, 'index.js')).href);
  const tools = {};
  const get = vi.fn();
  await plugin.default.setup({
    tool: { transform: (edit) => edit({ add: (tool) => { tools[tool.name] = tool; }, remove() {}, namespace() {} }) },
    session: { hook() {}, get },
  });
  const window = { autoCompact: true, inputLimit: 100_002, compactionThreshold: 75_001, estimatedPromptTokens: 51_000 };
  const call = async (input, context = {}) => {
    const result = await tools.openchamber.execute(input, {
      sessionID: owner, messageID: 'msg_step', id: 'call_1', progress() {}, contextWindow: { ...window, unknown: 'private-extra' }, ...context,
    });
    expect(JSON.stringify(result)).not.toContain('private-');
    expect(JSON.stringify(result.metadata)).not.toContain('contextWindow');
    return JSON.parse(result.content);
  };
  const full = await call({ action: 'lead.team' });
  const compact = await call({ action: 'team', parameters: { compact: true } }, { codemode: true, contextWindow: { autoCompact: false, inputLimit: 42, compactionThreshold: 41 } });
  expect(requests).toEqual(Array(2).fill(['/api/openchamber/agent-tool', `/api/session/${owner}`]).flat());
  expect(get).not.toHaveBeenCalled();
  expect(bodies[0]).toEqual({ input: { action: 'lead.team' }, sessionID: owner, messageID: 'msg_step', callID: 'call_1', tool: 'openchamber', contextWindow: window });
  expect(bodies[1].contextWindow).toEqual({ autoCompact: false, inputLimit: 42 });
  expect(full.data.resources).toMatchObject({ contextWindow: window, leadContext: null, tokens: 1010 });
  expect(full.data.resources.leadGoal).toEqual({ status: 'paused', tokenBudget: 200, tokensUsed: 14, tokensRemaining: 186, updatedAt: 90 });
  expect(compact.data).toMatchObject({ membersOmitted: 0, resources: { contextWindow: bodies[1].contextWindow, leadGoal: full.data.resources.leadGoal } });
  expect((await call({ action: 'lead.team' }, { contextWindow: undefined })).data.resources.contextWindow).toBeNull();
  expect((await call({ action: 'lead.team' }, { contextWindow: { autoCompact: 'false' } })).data.resources.contextWindow).toBeNull();
  expect((await call({ action: 'lead.team' }, { contextWindow: { autoCompact: true } })).data.resources.contextWindow).toEqual({ autoCompact: true });
  expect((await call({ action: 'lead.team' }, { sessionID: 'ses_other' })).error.message).toContain('not a lead');
  for (const input of [{ contextWindow: window }, { parameters: { contextWindow: window } }, { leadGoal: goal }]) {
    expect(await call({ action: 'lead.team', ...input })).toMatchObject({ ok: false, error: { kind: 'usage' } });
  }
  await call({ action: 'lead.brief', typo: true });
  expect(bodies.at(-1)).not.toHaveProperty('contextWindow');
  const post = (token, extra) => fetch(env.OPENCHAMBER_AGENT_TOOL_URL, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ ...bodies[0], ...extra }),
  });
  expect((await post('wrong')).status).toBe(401);
  const token = env.OPENCHAMBER_AGENT_TOOL_TOKEN;
  const filtered = await (await post(token, { contextWindow: { ...window, unknown: 'private-extra', estimatedPromptTokens: -1, inputLimit: 'bad' } })).json();
  expect(filtered.data.resources.contextWindow).toEqual({ autoCompact: true });
  const unbound = await (await post(token, { messageID: null })).json();
  expect(unbound.data.resources.contextWindow).toBeNull();
});

it.each([
  [{ status: 'invalid' }, null],
  [{ tokensUsed: 9 }, { tokenBudget: null, tokensUsed: 9, tokensRemaining: null }],
  [{ tokenBudget: 0, tokensUsed: 9 }, { tokenBudget: null, tokensUsed: 9, tokensRemaining: null }],
  [{ tokenBudget: 100, tokensUsed: 0 }, { tokenBudget: 100, tokensUsed: 0, tokensRemaining: 100 }],
  [{ tokenBudget: 100 }, { tokenBudget: 100, tokensUsed: null, tokensRemaining: null }],
  [{ tokenBudget: 100, tokensUsed: -1 }, { tokenBudget: 100, tokensUsed: null, tokensRemaining: null }],
  [{ tokenBudget: 100, tokensUsed: 105 }, { tokenBudget: 100, tokensUsed: 105, tokensRemaining: 0 }],
])('reports only settled Lead goal counters for %j', async (fields, expected) => {
  const goal = { id: 'g', objectiveFile: true, status: 'active', ...fields };
  const { read } = await start({ connect: false, readSessionMetadata: async () => ({ openchamber: { lead: { at: 1 }, goal } }) });
  expect((await read()).resources.leadGoal).toEqual(expected && { status: 'active', updatedAt: null, ...expected });
});
