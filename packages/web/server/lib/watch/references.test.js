import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { callContext } from '../agent-tool/call-context.js';
import { createRuntime as createAgentTool } from '../agent-tool/runtime.test-support.js';
import { createBoards } from '../boards/runtime.js';
import { buildDispatchResultMessage } from '../dispatch-results/message.js';
import { OpenChamberControlError } from '../openchamber-control/error.js';
import { localRefs } from '../openchamber-control/local-refs.js';
import { createOpenChamberControlService } from '../openchamber-control/service.js';
import { createSessionRefs } from '../openchamber-control/session-refs.js';
import { directionLinks } from '../session-lead/direction-links.js';
import { createLeadJournal } from '../session-lead/journal.js';
import { createLeadOverview } from '../session-lead/overview.js';
import { createWatchServer } from './server.js';

const owner = 'ses_lead';
const other = 'ses_other';
const child = 'ses_child';
const assistant = { id: 'msg_calling', type: 'assistant', time: { created: 10 } };
const idle = { type: 'idle' };
const authorized = callContext('watch.read', { tool: 'openchamber', messageID: assistant.id, callID: 'call' }, owner, {});
const error = (message, status) => new OpenChamberControlError(message, status);
const list = vi.fn();
const recordReport = vi.fn();
let dataDir;
let runtime;
let sent;
let journal;
let directions;

function start() {
  journal = createLeadJournal(dataDir, error);
  directions = directionLinks(journal, error);
  runtime = createWatchServer({
    dataDir, archiveState: async () => 'active', readSettings: async () => ({}), broadcast() {},
    lead: { known: () => false, check: async (id) => id === owner }, recordReport,
    directionReports: async (id, ref) => directions.reports(id, { id: directions.resolve(id, ref) }),
    client: () => ({ message: { list }, session: { synthetic: async (batch) => sent.push({ ...batch, type: 'synthetic' }) } }),
  });
}

async function drain() {
  await runtime.reconcile();
  await runtime.reconcile();
}
async function stop() {
  await drain();
  runtime.stop();
  journal.close();
}
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'watch-refs-'));
  sent = [];
  list.mockReset();
  recordReport.mockReset();
  start();
});
afterEach(async () => {
  await stop();
  await rm(dataDir, { recursive: true, force: true });
});

const execute = (action, input = {}, id = owner) => runtime.execute(id, action, { action, ...input });
const read = (input = {}, options = authorized) => runtime.execute(owner, 'watch.read', { action: 'watch.read', ...input }, options);
const accept = (id, origin, prompt) => {
  const report = buildDispatchResultMessage({ sessionId: child, title: 'Task', status: 'done', outcome: { state: 'completed', text: 'Result\n\nEvidence', errorMessage: '' } });
  report.metadata.summaryChars = 6;
  if (origin) report.metadata.origin = origin;
  if (prompt) report.metadata.assignment = { id: prompt };
  return runtime.reports.accept(owner, id, report, true);
};
async function batch(watchId, count = 1) {
  await execute('watch.start', { watchId, minutes: 5 });
  for (let i = 0; i < count; i++) await accept(`${watchId}-${i}`);
  await execute('watch.stop', { watchId });
  await drain();
  return sent.at(-1);
}

it('requires one selector, rejects replaced numbers and stops only the caller’s subscriptions', async () => {
  expect(await execute('watch.list')).toEqual({ subscriptions: [] });
  await expect(execute('watch.stop')).rejects.toMatchObject({ statusCode: 400, candidates: [] });
  const original = await execute('watch.start', { watchId: 'a', minutes: 5 });
  await execute('watch.start', { watchId: 'a', minutes: 5 }, other);
  const b = await execute('watch.start', { watchId: 'b', mode: 'immediate' });
  const a = await execute('watch.start', { watchId: 'a', minutes: 5 });
  expect(a.ref).not.toBe(original.ref);
  await stop();
  start();
  await expect(execute('watch.stop')).rejects.toMatchObject({ statusCode: 400, candidates: [
    { watchId: 'a', ref: a.ref, mode: 'batch' }, { watchId: 'b', ref: b.ref, mode: 'immediate' },
  ] });
  for (const input of [{ all: false }, { all: 'true' }, { watchId: ' ' }, { ref: 0 }, { ref: '1' }, { ref: a.ref, watchId: 'a' },
    { all: true, watchId: ' ' }, { all: true, ref: b.ref }, { all: true, waitId: 'b' }, { all: true, sessionId: other }]) {
    await expect(execute('watch.stop', input)).rejects.toMatchObject({ statusCode: 400 });
  }
  await expect(execute('watch.stop', { ref: original.ref })).rejects.toMatchObject({ statusCode: 404 });
  await expect(execute('watch.stop', { ref: b.ref }, other)).rejects.toMatchObject({ statusCode: 404 });
  expect((await execute('watch.list')).subscriptions.map((s) => s.ref)).toEqual([a.ref, b.ref]);
  expect(await execute('watch.stop', { ref: b.ref })).toEqual({ stopped: ['b'] });
  await execute('watch.start', { watchId: 'c', minutes: 5 });
  expect(await execute('watch.stop', { all: true })).toEqual({ stopped: ['c', 'a'] });
  expect(await execute('watch.stop', { watchId: 'a' }, other)).toEqual({ stopped: ['a'] });
});

it('binds the current assistant to one persisted synthetic input across compaction and restart, even with newer batches', async () => {
  await batch('first');
  const active = await batch('active', 11);
  await batch('newer');
  await stop();
  start();
  const batchId = active.id;
  list.mockImplementation(async ({ cursor }) => cursor
    ? { data: [active, idle, sent[0]] }
    : { data: [assistant, { type: 'compaction' }, { type: 'assistant' }], cursor: { next: 'older' } });
  const first = await read();
  expect(first).toMatchObject({ batchId, hasMore: true });
  expect(first.events.map((event) => event.id)).toEqual(Array.from({ length: 10 }, (_, i) => `active-${i}`));
  expect(list.mock.calls.map(([query]) => query)).toEqual([{ sessionID: owner, limit: 32, order: 'desc' }, { sessionID: owner, limit: 32, cursor: 'older' }]);
  expect(await read({ cursor: first.cursor, batchId, compact: true })).toMatchObject({ events: [{ id: 'active-10', text: 'Result' }], hasMore: false });
  expect((await read({ limit: 1 })).events[0].id).toBe('first-0');
  expect((await read({ reportId: 'newer-0' })).events[0].text).toBe('Result\n\nEvidence');
  expect(list).toHaveBeenCalledTimes(2);
});

it('retains chronological history for ambiguous, incomplete, untrusted and foreign notifications', async () => {
  const old = await batch('old');
  const recent = await batch('recent');
  const expected = runtime.read(owner, {});
  for (const options of [{}, { ...authorized, contextSessionId: other }, { ...authorized, startedByExtension: 'guest' },
    { ...authorized, hubCaller: {} }, { ...authorized, contextPoolFence: 'worker' }, { ...authorized, controlToolAuthorized: false }]) expect(await read({}, options)).toEqual(expected);
  expect(list).not.toHaveBeenCalled();
  for (const data of [
    [assistant, recent, old, idle], [assistant, recent, { type: 'user' }, idle], [assistant, idle, recent], [assistant, recent],
    [assistant, { ...recent, id: 'different' }, idle], [assistant, { ...recent, metadata: { ...recent.metadata, watchId: 'old' } }, idle],
    [assistant, { ...recent, id: 'foreign', metadata: { ...recent.metadata, batchId: 'foreign' } }, idle],
    [assistant, { type: 'synthetic', text: recent.text }], [recent, assistant, old, idle],
    [{ ...assistant, id: 'other' }, recent, idle], [{ ...assistant, time: { completed: 12 } }, recent, idle],
  ]) {
    list.mockResolvedValueOnce({ data });
    expect(await read()).toEqual(expected);
  }
  list.mockRejectedValueOnce(new Error('offline'));
  expect(await read()).toEqual(expected);
  list.mockResolvedValueOnce({ data: [assistant, recent], cursor: { next: 'loop' } }).mockResolvedValueOnce({ data: [{ type: 'skill' }], cursor: { next: 'loop' } });
  expect(await read()).toEqual(expected);
});

it('keeps concurrent calls bound to their own assistant step when a later batch arrives mid-read', async () => {
  const first = await batch('first');
  const held = Promise.withResolvers();
  list.mockReturnValueOnce(held.promise);
  const pending = read();
  const second = await batch('second');
  const next = { ...assistant, id: 'msg_next' };
  list.mockResolvedValueOnce({ data: [next, second, idle, assistant, first] });
  expect(await read({}, { ...authorized, contextMessageId: next.id })).toMatchObject({ batchId: second.id, events: [{ id: 'second-0' }] });
  held.resolve({ data: [assistant, first, idle] });
  expect(await pending).toMatchObject({ batchId: first.id, events: [{ id: 'first-0' }] });
});

it('uses only the calling session through managed dispatch and refuses worker and hub control', async () => {
  const control = createOpenChamberControlService({
    dataDir, watchRuntime: runtime, sessionService: {},
    poolRuntime: { readCaller: async (id) => ({ id, metadata: id === other ? { openchamber: { kind: 'workflow-agent', poolId: 'pool' } } : {} }) },
  });
  try {
    const { runtime: tool } = await createAgentTool({ executeAction: control.execute });
    const call = (action, input = {}, sessionID = owner) => tool.execute({
      tool: 'openchamber', sessionID, messageID: assistant.id, callID: 'call', input: { action, ...input },
    });
    await batch('old');
    const active = await batch('current');
    list.mockResolvedValueOnce({ data: [assistant, active], cursor: { next: 'end' } }).mockResolvedValueOnce({ data: [], cursor: {} });
    expect(await call('watch.read')).toMatchObject({ ok: true, data: { batchId: active.id, events: [{ id: 'current-0' }] } });
    const { ref } = await execute('watch.start', { watchId: 'live', minutes: 5 });
    expect(await call('watch.stop')).toMatchObject({ ok: false, error: { kind: 'usage', candidates: [{ watchId: 'live', ref }] } });
    for (const input of [{ all: 'true' }, { all: true, waitId: '' }, { all: true, sessionId: other }]) {
      expect(await call('watch.stop', input)).toMatchObject({ ok: false, error: { kind: 'usage' } });
    }
    for (const action of ['watch.read', 'watch.stop', 'wait.stop']) {
      await expect(control.execute(action, {}, undefined, { contextSessionId: other })).rejects.toMatchObject({ statusCode: 403 });
    }
    await expect(control.execute('watch.stop', { all: true }, undefined, { ...authorized, hubCaller: { hub: 'remote' } })).rejects.toMatchObject({ statusCode: 400 });
    expect(await call('watch.stop', { ref })).toMatchObject({ ok: true, data: { stopped: ['live'] } });
  } finally {
    control.close();
  }
});

it('intersects historical owner, prompt, machine and member selectors before paging, including a cold lead', async () => {
  const db = journal.database();
  const boards = createBoards({ dataDir, local: () => true });
  const refs = createSessionRefs({
    localRefs: localRefs(db), boards, isHiddenSession: () => false,
    getClient: async () => ({
      agent: { list: async () => ({ data: [{ permissions: [] }] }) },
      session: { get: async ({ sessionID }) => ({
        id: sessionID, directory: dataDir, metadata: sessionID === owner ? {} : { openchamber: { kind: 'operator-child', parentID: owner } },
      }) },
    }),
  });
  const { ref: member } = await refs.withRef('session.create', { ownWork: true }, authorized, { sessionId: child }).finally(() => boards.close());
  expect(member).toBeGreaterThan(0);
  const direction = directions.issue(owner, 'track');
  const empty = directions.issue(owner, 'empty');
  db.run('INSERT INTO lead_assignments(owner,id,member,direction,sent) VALUES(?,?,?,?,?)', [owner, 'prompt', child, 'track', 1]);
  const overview = createLeadOverview({ journal });
  recordReport.mockImplementation((id, key, message, confirmed) => { if (confirmed) overview.recordReport(id, key, message); });
  await accept('before', undefined, 'earlier');
  await accept('local', undefined, 'prompt');
  await accept('remote', { kind: 'node', id: 'remote', name: 'Remote' }, 'prompt');
  await accept('last', undefined, 'prompt');
  await accept('legacy', { name: 'Old machine' });
  overview.stop();
  expect(recordReport).toHaveBeenCalledWith(owner, 'before', expect.anything(), true);
  await stop();
  start();
  expect((await read({ member })).events.map((e) => e.id)).toEqual(['before', 'local', 'last']);
  expect((await read({ direction })).events.map((e) => e.id)).toEqual(['local', 'last']);
  const first = await read({ member, direction, compact: true, limit: 1 });
  expect(first).toMatchObject({ events: [{ id: 'local', text: 'Result' }], hasMore: true });
  expect(await read({ direction, member, cursor: first.cursor })).toMatchObject({ events: [{ id: 'last', text: 'Result\n\nEvidence' }], hasMore: false });
  expect((await read({ direction: empty })).events).toEqual([]);
  expect((await read({ direction, reportId: 'before' })).events).toEqual([]);
  await expect(execute('watch.read', { member }, other)).rejects.toMatchObject({ statusCode: 404 });
  await expect(execute('watch.read', { direction }, other)).rejects.toMatchObject({ statusCode: 409 });
  for (const input of [{ member: 0 }, { direction: '2' }, { member: ' ' }, { sessionId: other }]) await expect(read(input)).rejects.toMatchObject({ statusCode: 400 });
});
