import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createRuntime, loadTools, prepareManagedEnv } from '../agent-tool/runtime.test-support.js';
import { operationRequestId } from '../openchamber-control/operation-identity.js';
import { createOpenChamberControlService } from '../openchamber-control/service.js';
import { openOrchestrator } from '../orchestrator/database.js';
import { syncSquadBoard } from './membership.js';
import { createBoards } from './runtime.js';

const owner = 'ses_owner';
const child = 'ses_child';
const topic = { title: 'Clock', body: 'Original evidence' };
const record = (id, link) => ({ id, agent: 'build', location: { directory: '/repo' }, time: {}, metadata: { openchamber: link } });
const identity = () => ({ contextSessionId: owner, contextMessageId: 'msg_read', contextCallId: randomUUID(), boardToolAuthorized: true, controlToolAuthorized: true });
let state, records, boards, control, db, tool, hooks, restart, boardId, runtime, session;

// Exercise the generated plugin and authenticated callback without opening a listener.
function transport() {
  const routes = new Map();
  runtime.registerRoutes({ post: (path, _parser, handle) => routes.set(path, handle) }, { json: () => {} });
  vi.stubGlobal('fetch', async (url, init) => {
    const request = Object.assign(new EventEmitter(), { socket: { remoteAddress: '127.0.0.1' }, headers: init.headers, body: JSON.parse(init.body) });
    const response = Object.assign(new EventEmitter(), {
      status(code) { this.statusCode = code; return this; },
      json(value) { return Response.json(value, { status: this.statusCode ?? 200 }); },
    });
    return routes.get(new URL(url).pathname)(request, response);
  });
}

async function invoke(input, extra = {}) {
  const result = await tool.execute(input, { id: randomUUID(), messageID: 'msg_execute', sessionID: owner, progress: async () => {}, ...extra });
  return JSON.parse(result.content);
}
const call = (action, parameters, sessionID = owner) => invoke({ action, parameters }, { sessionID });
const read = (fromOperation, extra = {}, sessionID) => call('board.read', { fromOperation, ...extra }, sessionID);
async function ok(action, parameters, sessionID) {
  const result = await call(action, parameters, sessionID);
  expect(result, `${action}: ${result.error?.message ?? ''}`).toMatchObject({ ok: true });
  return result.data;
}
function disconnect() {
  control?.close();
  boards?.close();
  db?.close();
}

beforeEach(async () => {
  state = { enabled: true, local: true, trusted: true };
  records = new Map([[owner, record(owner)], [child, record(child, { kind: 'operator-child', parentID: owner })]]);
  session = { get: vi.fn(async ({ sessionID }) => records.get(sessionID)), message: { get: vi.fn() } };
  const client = () => ({ session, agent: { get: async () => ({ data: { permissions: [] } }) } });
  const hidden = (_, info) => Boolean(info?.hidden);
  const readSettingsFromDiskMigrated = async () => ({ agentControlToolEnabled: state.enabled });
  const fixture = await createRuntime({
    operationRecovery: true, executeAction: (...args) => control.execute(...args),
    boards: { context: (...args) => boards.context(...args) },
  });
  const { dataDir } = fixture;
  restart = () => {
    disconnect();
    db = openOrchestrator(dataDir);
    boards = createBoards({ dataDir, client, hidden, local: () => state.local, readSettingsFromDiskMigrated, runForSession: (_, work) => work() });
    control = createOpenChamberControlService({
      dataDir, boards, readSettingsFromDiskMigrated, isHiddenSession: hidden, isOpenCodeDirectoryTrusted: async () => state.trusted,
      buildOpenCodeUrl: () => 'http://localhost', getOpenCodeAuthHeaders: () => ({}), createClient: client,
      poolRuntime: { readCaller: async id => records.get(id) },
    });
  };
  restart();
  runtime = fixture.runtime;
  const env = await prepareManagedEnv(runtime, { includeControl: true });
  vi.stubEnv('OPENCHAMBER_AGENT_TOOL_URL', env.OPENCHAMBER_AGENT_TOOL_URL);
  vi.stubEnv('OPENCHAMBER_AGENT_TOOL_TOKEN', env.OPENCHAMBER_AGENT_TOOL_TOKEN);
  hooks = {};
  ({ openchamber: tool } = await loadTools(dataDir, 'from-operation', hooks, [], [], { session }));
  transport();
  ({ boardId } = await ok('board.create', { title: 'Original' }));
});

afterEach(() => {
  disconnect();
  db = undefined;
  boards = undefined;
  control = undefined;
  vi.unstubAllGlobals();
});

it('checks the call and original member again after the operation lookup', async () => {
  await ok('board.grant', { sessionId: child });
  const options = { ...identity(), contextSessionId: child };
  const { result: receipt } = await boards.prepare('board.post', topic, options);
  const operation = { action: 'board.post', call: operationRequestId(options), receipt };
  const check = lookup => boards.prepare('board.read', { fromOperation: 1 }, { ...identity(), contextSessionId: child }, lookup);
  const verified = async () => operation;
  expect((await check(verified)).result).toEqual(await ok('board.read', { postId: 1 }, child));
  for (const patch of [{ action: 'board.reply' }, { call: 'other' }, { receipt: { ...receipt, threadId: 2 } }]) {
    await expect(check(async () => ({ ...operation, ...patch }))).rejects.toMatchObject({ statusCode: 403 });
  }
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  session.get.mockImplementationOnce(async ({ sessionID }) => {
    started.resolve();
    await resume.promise;
    return records.get(sessionID);
  });
  const pending = check(verified);
  await started.promise;
  await ok('board.revoke', { sessionId: child });
  await ok('board.grant', { sessionId: child });
  resume.resolve();
  await expect(pending).rejects.toMatchObject({ statusCode: 403 });
  await expect(check(verified)).rejects.toMatchObject({ statusCode: 403 });
});

it('reads the original post and exact reply across restart, board collisions and Unicode pages without changing notices or history', async () => {
  expect(tool.input.properties.parameters.properties.fromOperation).toMatchObject({ type: 'integer', minimum: 1 });
  await ok('board.grant', { sessionId: child });
  await ok('board.post', topic);
  const body = '🌙'.repeat(4096) + 'second page';
  const reply = { replyTo: 1, quote: 1, mentions: [(await ok('board.list', {}, child)).boards[0].memberId], body, requestId: 'reply' };
  await ok('board.reply', reply);
  await ok('board.reply', { board: reply });
  await ok('board.reply', { replyTo: 1, body: 'New evidence' }, child);
  const other = await ok('board.create', { title: 'Other' });
  await ok('board.post', { ...topic, ...other, body: 'Other evidence' });
  restart();
  const { operations } = await ok('operation.list', { state: 'completed' });
  const [otherPost, retry, answer, root] = operations.map(row => row.operation);
  const snapshot = () => ['control_operations', 'boards', 'board_calls', 'board_posts', 'board_pending', 'board_subscriptions'].map(table => db.all(`SELECT * FROM ${table}`));
  const before = snapshot();
  expect(await ok('board.read', { fromOperation: root })).toEqual(await ok('board.read', { boardId, postId: 1 }));
  expect((await ok('board.read', { fromOperation: otherPost })).posts[0].body).toBe('Other evidence');
  const first = await ok('board.read', { boardId, postId: 2 });
  expect(first.posts[0]).toMatchObject({ postId: 2, threadId: 1, replyTo: 1, quote: 1, nextOffset: 4096, mentions: reply.mentions });
  expect((await invoke({ action: 'board.read', fromOperation: answer }, { codemode: true })).data).toEqual(first);
  expect(await ok('board.read', { board: { fromOperation: retry } })).toEqual(first);
  expect((await read(answer, { board: { fromOperation: answer, offset: 0 } })).data).toEqual(first);
  const next = await ok('board.read', { board: { fromOperation: answer }, offset: first.posts[0].nextOffset });
  expect(next).toEqual(await ok('board.read', { boardId, postId: 2, offset: 4096 }));
  expect(first.posts[0].body + next.posts[0].body).toBe(body);
  expect(snapshot()).toEqual(before);
  expect(session.message.get).not.toHaveBeenCalled();
  expect((await ok('board.read', { boardId, threadId: 1, limit: 1 })).after).toBe(1);
  await ok('board.close', { boardId });
  expect((await read(root)).ok).toBe(false);
  expect((await read(otherPost)).data.posts[0].body).toBe('Other evidence');
  expect(await call('board.read', { postId: 1 })).toMatchObject({ ok: false, error: { code: 'ambiguous_target' } });
});

it('requires the original live membership and current permissions even if a regrant can still read the post by number', async () => {
  await ok('board.grant', { sessionId: child });
  await ok('board.post', topic, child);
  expect((await read(1)).ok).toBe(false);
  await ok('board.reply', { replyTo: 1, body: 'Other caller' });
  expect((await ok('board.read', { fromOperation: 1 })).posts[0].body).toBe('Other caller');
  const mine = () => read(1, {}, child);
  expect((await ok('board.read', { fromOperation: 1 }, child)).posts[0].body).toBe(topic.body);
  for (const key of ['local', 'trusted', 'enabled']) {
    state[key] = false;
    expect((await mine()).ok, key).toBe(false);
    state[key] = true;
  }
  for (const id of [child, owner]) {
    const original = records.get(id);
    for (const patch of [{ hidden: true }, { parentID: 'native' }, { time: { archived: 1 } }, { permissions: [{ action: 'openchamber', resource: '*', effect: 'deny' }] }]) {
      records.set(id, { ...original, ...patch });
      expect((await mine()).ok).toBe(false);
    }
    records.set(id, original);
  }
  await ok('board.revoke', { sessionId: child });
  expect((await mine()).ok).toBe(false);
  await ok('board.grant', { sessionId: child });
  expect((await ok('board.read', { postId: 1 }, child)).posts[0].body).toBe(topic.body);
  expect((await mine()).ok).toBe(false);
});

it('refuses incomplete, failed, unrelated and inconsistent operations without recovering a committed post', async () => {
  await ok('board.post', topic);
  await ok('board.post', { ...topic, body: 'Different' });
  expect((await call('board.reply', { replyTo: 99, body: 'Missing' })).ok).toBe(false);
  const row = () => db.get('SELECT * FROM control_operations WHERE caller=? AND number=1', [owner]);
  const original = row();
  expect((await ok('board.read', { fromOperation: 1 })).posts[0].body).toBe(topic.body);
  for (const update of [
    "state='unknown',receipt=NULL", "state='unknown'", "state='failed'", "action='session.send'", "action='board.reply'",
    "receipt=json_set(receipt,'$.postId',2,'$.threadId',2)", "receipt=json_set(receipt,'$.threadId',2)", "call='unrelated'",
  ]) {
    db.run('UPDATE control_operations SET state=?,receipt=?,action=?,call=? WHERE caller=? AND number=1', [original.state, original.receipt, original.action, original.call, owner]);
    db.run(`UPDATE control_operations SET ${update} WHERE caller=? AND number=1`, [owner]);
    const before = row();
    const result = await read(1);
    expect(result.ok, update).toBe(false);
    expect(JSON.stringify(result)).not.toContain(topic.body);
    expect(row()).toEqual(before);
  }
  expect((await read(3)).ok).toBe(false);
  db.run('DELETE FROM board_posts WHERE board=? AND postId=2', [boardId]);
  expect((await read(2)).ok).toBe(false);
});

it('rejects mixed selectors, invalid numbers, untrusted callers and missing operation access', async () => {
  await ok('board.post', topic);
  const input = { fromOperation: 1 };
  for (const fields of [{ boardId }, { postId: 1 }, { threadId: 1 }, { after: 0 }, { limit: 1 }, { offset: -1 }, { offset: 0.5 }]) {
    expect((await read(1, fields)).ok).toBe(false);
    expect((await read(1, { board: fields })).ok).toBe(false);
    expect((await call('board.read', { board: input, ...fields })).ok).toBe(false);
  }
  for (const number of [0, -1, 0.5, '1', null, true, {}, Number.MAX_SAFE_INTEGER + 1]) expect((await read(number)).ok).toBe(false);
  for (const extra of [{ board: { fromOperation: 2 } }, { operation: 1 }, { sessionId: child }, { contextSessionId: child }, { target: { kind: 'local' } }]) {
    expect((await read(1, extra)).ok).toBe(false);
  }
  const request = { action: 'board.read', parameters: input };
  expect((await invoke({ ...request, fromOperation: 2 })).ok).toBe(false);
  expect((await invoke({ ...request, postId: 1 })).ok).toBe(false);
  expect((await invoke(request, { messageID: undefined })).ok).toBe(false);
  expect((await invoke(request, { id: undefined })).ok).toBe(false);
  await expect(boards.prepare('board.read', input, identity())).rejects.toMatchObject({ statusCode: 503 });
  for (const extra of [{ controlToolAuthorized: false }, { boardToolAuthorized: false }, { startedByExtension: 'test' }, { hubCaller: {} }]) {
    await expect(control.execute('board.read', input, undefined, { ...identity(), ...extra })).rejects.toMatchObject({ statusCode: 403 });
  }
  vi.stubEnv('OPENCHAMBER_AGENT_TOOL_TOKEN', 'invalid');
  expect((await invoke(request)).ok).toBe(false);
});

it('keeps operation lookup out of board reads by a granted Squad worker, including legacy fields', async () => {
  const link = { kind: 'workflow-agent', parentID: owner, poolId: 'pool_demo', poolFence: 'current' };
  records.set(child, record(child, link));
  syncSquadBoard(db, { boardId: 'board_squad', owner, poolId: link.poolId, goal: 'Test', tasks: [
    { key: 'work', state: 'running', attempts: 1, attempt: { sessionId: child, fence: link.poolFence } },
  ] });
  await ok('board.post', topic, child);
  expect((await ok('board.read', { postId: 1 }, child)).posts[0].body).toBe(topic.body);
  expect((await read(1, {}, child)).ok).toBe(false);
  expect((await call('board.read', { board: { fromOperation: 1 } }, child)).ok).toBe(false);
  expect((await call('operation.list', {}, child)).ok).toBe(false);
  for (const poolFence of [undefined, 'stale', link.poolFence]) {
    const result = await runtime.execute({ tool: 'openchamber', sessionID: child, messageID: 'msg_worker', callID: randomUUID(), poolFence,
      input: { action: 'board.read', board: { fromOperation: 1 } } });
    expect(result.ok).toBe(false);
  }
  const draft = { sessionID: child, agent: 'build', tools: { openchamber: tool }, messages: [] };
  await hooks.context(draft);
  expect(draft.tools.openchamber.input.properties.action.enum).toContain('board.read');
  expect(JSON.stringify(draft.tools.openchamber)).not.toContain('fromOperation');
  expect(JSON.stringify(await ok('help', { topic: 'board.read' }, child))).not.toContain('fromOperation');
});
