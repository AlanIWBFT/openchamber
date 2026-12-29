import crypto from 'node:crypto';
import { JsonSchema, Schema, SchemaRepresentation } from 'effect';
import { afterEach, expect, it, vi } from 'vitest';
import { createBoards } from '../boards/runtime.js';
import { OpenChamberControlError } from '../openchamber-control/error.js';
import { OPENCHAMBER_AGENT_TOOL_ACTIONS } from '../openchamber-control/actions.js';
import { createOpenChamberControlService } from '../openchamber-control/service.js';
import { ACTION_PARAMETER_NAMES } from './action-parameters.js';
import { createDynamicAgentToolPluginFragment } from './external-plugin-fragment.js';
import { createRuntime, prepareManagedEnv, loadTools } from './runtime.test-support.js';

afterEach(() => vi.unstubAllGlobals());

const context = (extra = {}) => ({
  sessionID: 'ses_owner', messageID: 'msg_one', id: crypto.randomUUID(), progress: async () => {}, ...extra,
});
const client = () => ({
  session: { get: async ({ sessionID }) => ({ id: sessionID, location: { directory: '/repo' }, agent: 'build', time: {}, permissions: [] }) },
  agent: { get: async () => ({ data: { permissions: [] } }) },
});
const dependencies = { buildOpenCodeUrl: () => 'http://localhost', getOpenCodeAuthHeaders: () => ({}), createClient: client, readSettingsFromDiskMigrated: async () => ({}) };

// Use the same JSON Schema conversion as OpenCode's tool/runtime.ts before invoking the adapter.
function decoder(input) {
  const draft = JsonSchema.fromSchemaDraft2020_12(input);
  return Schema.decodeUnknownSync(Schema.make(SchemaRepresentation.fromJsonSchemaDocument(draft).ast));
}

async function plugin(overrides = {}, ctx = {}, hooks = {}) {
  const { runtime, dataDir } = await createRuntime(overrides);
  const env = await prepareManagedEnv(runtime, { includeControl: true });
  vi.stubEnv('OPENCHAMBER_AGENT_TOOL_URL', env.OPENCHAMBER_AGENT_TOOL_URL);
  vi.stubEnv('OPENCHAMBER_AGENT_TOOL_TOKEN', env.OPENCHAMBER_AGENT_TOOL_TOKEN);
  const { openchamber } = await loadTools(dataDir, 'references', hooks, [], [], ctx);
  const callback = async (_url, init) => Response.json(await runtime.execute(JSON.parse(init.body)));
  vi.stubGlobal('fetch', callback);
  const call = async (action, parameters, extra) => JSON.parse((await openchamber.execute({ action, parameters }, context(extra))).content);
  return { openchamber, call, callback, runtime };
}

it('exposes every control field and accepts the examples through the generated tool and callback', async () => {
  const service = createOpenChamberControlService(dependencies);
  const executeAction = vi.fn((action, ...args) => action === 'help' ? service.execute(action, ...args) : {});
  const { openchamber, call } = await plugin({ executeAction });
  const { action, parameters } = openchamber.input.properties;
  const decode = decoder(openchamber.input);
  expect(action.description).toContain('help');
  expect(action.description.length).toBeLessThan(400);
  expect(parameters.properties.to.type).toEqual(['integer', 'object']);
  for (const topic of OPENCHAMBER_AGENT_TOOL_ACTIONS) {
    expect(action.enum).toContain(topic);
    const help = await call('help', { topic }, { codemode: true });
    expect(help, topic).toMatchObject({ ok: true, data: { action: topic, fields: ACTION_PARAMETER_NAMES.get(topic) } });
    for (const field of help.data.fields) expect(parameters.properties, `${topic}.${field}`).toHaveProperty(field);
    const example = decode(help.data.example);
    expect(example).toEqual(help.data.example);
    expect(await call(example.action, example.parameters), topic).toMatchObject({ ok: true, action: topic });
  }
  for (const [action, parameters] of [
    ['session.send', { to: { peer: 'Tests' }, prompt: 'Go' }],
    ['session.send', { to: { authorOf: 3 }, prompt: 'Go' }],
    ['lead.decisions', { direction: 1, supersedes: 2 }],
    ['lead.digest', { tracks: [{ ref: 1, reopen: true }], questions: [{ create: true, direction: 1, options: [{ label: 'Yes', recommended: true }] }] }],
    ['board.inbox', { ack: 2 }], ['board.topics', { author: 1, before: 3 }], ['watch.read', { member: 2 }], ['watch.read', { direction: 1 }],
  ]) expect(decode({ action, parameters })).toEqual({ action, parameters });
  expect(await call('help', { topic: 'secret.run' })).toMatchObject({ ok: false });
  expect(await call('help', { topic: 'session.send' }, { id: undefined })).toMatchObject({ ok: false });
  service.close();
});

it('keeps an authenticated write unique across a lost response and restart, and scopes history to its caller', async () => {
  const { dataDir } = await createRuntime();
  const open = () => {
    const boards = createBoards({ dataDir, client, hidden: () => false, local: () => true, runForSession: (_, work) => work(), readSettingsFromDiskMigrated: dependencies.readSettingsFromDiskMigrated });
    const service = createOpenChamberControlService({ ...dependencies, dataDir, boards });
    return { execute: service.execute, close() { service.close(); boards.close(); } };
  };
  let server = open();
  try {
    const { call, callback, openchamber } = await plugin({ operationRecovery: true, executeAction: (...args) => server.execute(...args) });
    expect(await call('board.create', { title: 'Tests' })).toMatchObject({ ok: true });
    const fetch = vi.fn(callback).mockImplementationOnce(async (...args) => {
      expect(await (await callback(...args)).json()).toMatchObject({ ok: true });
      server.close();
      server = open();
      vi.stubEnv('OPENCHAMBER_AGENT_TOOL_TOKEN', 'rotated');
      throw new TypeError('Connection lost');
    });
    vi.stubGlobal('fetch', fetch);
    const input = { action: 'board.post', parameters: { title: 'Update', body: 'A private detail' } };
    const result = await openchamber.execute(input, context({ id: 'call_1', codemode: true }));
    expect(JSON.parse(result.content)).toMatchObject({ ok: true, data: { postId: 1 } });
    expect(result.metadata.openchamber).toMatchObject({ callID: 'call_1', ok: true });
    expect(JSON.stringify(result.metadata)).not.toContain(input.parameters.body);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1][1].body).toEqual(fetch.mock.calls[0][1].body);
    expect(fetch.mock.calls[1][1].headers.authorization).toBe('Bearer rotated');
    expect(await call(input.action, { ...input.parameters, body: 'Changed' }, { id: 'call_1' })).toMatchObject({ ok: false });
    expect(await call(input.action, input.parameters, { id: 'call_2' })).toMatchObject({ ok: true, data: { postId: 2 } });
    const list = await call('operation.list', { filterAction: 'board.post', state: 'completed' });
    expect(list).toMatchObject({ ok: true, data: { operations: [{ operation: 2 }, { operation: 1 }] } });
    expect(JSON.stringify(list)).not.toContain(input.parameters.body);
    expect(await call('operation.read', { operation: 1 })).toMatchObject({ ok: true, data: { receipt: { postId: 1 } } });
    expect(await call('operation.read', { operation: 1 }, { sessionID: 'ses_other' })).toMatchObject({ ok: false });
    expect(await call('board.post', { board: input.parameters, body: 'Changed' })).toMatchObject({ ok: false, error: { kind: 'usage' } });
    expect((await call('board.topics')).data.posts).toHaveLength(2);
  } finally {
    server.close();
  }
});

it('retries only a managed write with complete identity, at most once, and leaves HTTP refusals alone', async () => {
  const { call, openchamber } = await plugin({ operationRecovery: true });
  const inactive = await plugin();
  const fetch = vi.fn(async () => { throw new TypeError('offline'); });
  vi.stubGlobal('fetch', fetch);
  const input = { action: 'session.send', parameters: { to: 1, prompt: 'Tests' } };
  const result = await openchamber.execute(input, context({ id: 'call_failed' }));
  expect(result.metadata.openchamber).toMatchObject({ callID: 'call_failed', ok: false });
  expect(fetch).toHaveBeenCalledTimes(2);
  await inactive.call(input.action, input.parameters);
  await call(input.action, input.parameters, { messageID: undefined });
  await call('session.list');
  expect(fetch).toHaveBeenCalledTimes(5);
  fetch.mockResolvedValueOnce(new Response('Denied', { status: 403 }));
  await call(input.action, input.parameters);
  expect(fetch).toHaveBeenCalledTimes(6);
});

it('rejects ambiguous inputs and preserves corrective details without letting parameters supply identity', async () => {
  const executeAction = vi.fn(async () => { throw new OpenChamberControlError('Choose', 409, { code: 'ambiguous_target', candidates: [{ ref: 7 }], available: ['tests'] }); });
  const { call, openchamber } = await plugin({ executeAction });
  for (const action of ['wait.stop', 'watch.stop']) expect(await call(action, { all: 'true' })).toMatchObject({ ok: false });
  expect(await call('watch.stop', { waitId: '', all: true })).toMatchObject({ ok: false });
  expect(await call('wait.stop', { watchId: '', all: true })).toMatchObject({ ok: false });
  for (const [action, input] of [
    ['session.send', { sessionID: 'ses_wrong' }], ['session.send', { controlToolAuthorized: true }],
    ['squad.status', { poolId: 'pool_one', squadId: 'squad_two' }], ['lead.digest', { tracks: [{ ref: 2, reopn: true }] }],
    ['lead.digest', { tracks: [{ ref: 2, poolIds: ['pool_one'], squadIds: ['squad_two'] }] }],
  ]) expect(await call(action, input)).toMatchObject({ ok: false });
  const conflict = await openchamber.execute({ action: 'session.send', to: 1, parameters: { to: 2 } }, context());
  expect(JSON.parse(conflict.content)).toMatchObject({ ok: false });
  expect(executeAction).not.toHaveBeenCalled();
  expect(await call('session.send', { to: { peer: 'tests' }, prompt: 'Go' })).toMatchObject({
    error: { code: 'ambiguous_target', candidates: [{ ref: 7 }], available: ['tests'] },
  });
  await call('operation.list', { boardId: '', ownWork: false });
  expect(executeAction.mock.calls.at(-1)[3]).not.toHaveProperty('boardToolAuthorized');
});

it('resolves an open direction once, rejects mismatches before dispatch and reports an indexing failure after the receipt', async () => {
  const result = { sessionId: 'ses_child', directory: '/repo', promptDispatched: true, assignmentId: 'msg_job' };
  const checkDirection = vi.fn(async () => 'track_exact');
  const events = [];
  const assign = vi.fn(() => { events.push('index'); throw new Error('Index failed'); });
  const create = vi.fn(async () => result);
  const service = createOpenChamberControlService({
    ...dependencies, sessionService: { create }, dispatchResults: { register: async () => {} }, leadActions: { checkDirection, assign },
  });
  const options = { contextSessionId: 'ses_owner', onDispatchReceipt: (value, stage) => events.push([value.assignmentId, stage]) };
  const dispatch = input => service.execute('session.create', { ownWork: true, prompt: 'Go', direction: 2, ...input }, '/repo', options);
  for (const input of [{ directionId: 'track_exact' }, { direction: 0 }, { direction: '2' }, { prompt: ' /run' }, { returnResult: false }]) {
    await expect(dispatch(input)).rejects.toMatchObject({ statusCode: 400 });
  }
  expect(create).not.toHaveBeenCalled();
  await expect(dispatch({})).rejects.toThrow('Index failed');
  expect(checkDirection).toHaveBeenCalledExactlyOnceWith('ses_owner', 2);
  expect(assign).toHaveBeenCalledWith('ses_owner', 'msg_job', 'ses_child', 'track_exact', expect.any(Number));
  expect(events).toEqual([['msg_job', undefined], 'index', ['msg_job', 'index-failed']]);
  service.close();
});

it('passes the current worker claim through flat Squad calls and refuses nested conflicts or mismatched selectors', async () => {
  const link = { kind: 'workflow-agent', parentID: 'ses_parent', poolId: 'pool_tests', poolFence: crypto.randomUUID() };
  const session = { id: 'ses_owner', metadata: { openchamber: link } };
  const executeAction = vi.fn(async () => ({ sent: true }));
  const service = createOpenChamberControlService({ ...dependencies, poolRuntime: { readCaller: async () => session, executeAction } });
  const hooks = {};
  const { call, openchamber } = await plugin({ executeAction: service.execute }, { session: { get: async () => session } }, hooks);
  const draft = { sessionID: session.id, tools: { openchamber } };
  await hooks.context(draft);
  const decode = decoder(draft.tools.openchamber.input);
  expect(decode({ action: 'squad.status' })).toEqual({ action: 'squad.status' });
  expect(() => decode({ action: 'session.create' })).toThrow();
  const message = { to: { task: 'check' }, text: 'Please verify.' };
  expect(decode({ action: 'squad.message', parameters: message }).parameters).toEqual(message);
  expect(await call('squad.message', message, { codemode: true })).toMatchObject({ ok: true });
  expect(executeAction).toHaveBeenCalledWith('squad.message', expect.objectContaining({ squad: message, poolFence: link.poolFence }), 'ses_owner');
  for (const extra of [{ squad: { text: 'Changed' } }, { squadName: 'other' }, { squadRef: 1 }, { squad: { squadId: 'other' } }]) {
    expect(await call('squad.message', { ...message, ...extra })).toMatchObject({ ok: false });
  }
  expect(executeAction).toHaveBeenCalledTimes(1);
  service.close();
});

it.each(['managed', 'dynamic'])('expands only reserved shell names for a verified worker in the %s plugin', async mode => {
  const link = { kind: 'workflow-agent', parentID: 'ses_owner', poolId: 'pool_demo', poolFence: crypto.randomUUID() };
  let before;
  const ctx = {
    tool: { hook: async (name, hook) => { if (name === 'execute.before') before = hook; } },
    session: { hook: async () => {}, get: vi.fn(async ({ sessionID }) => ({ id: sessionID, metadata: sessionID === 'ses_worker' ? { openchamber: link } : {} })) },
  };
  if (mode === 'managed') await plugin({}, ctx);
  else {
    const { helpers, hooksSetup } = createDynamicAgentToolPluginFragment();
    const source = `${helpers}\nexport async function setup(ctx) { ${hooksSetup} }`;
    const mod = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
    await mod.setup(ctx);
  }
  const command = "Join-Path $env:TEMP '__OC_SQUAD_ARTIFACT__proof.png'";
  const run = async (tool, sessionID, text = command) => {
    const event = { tool, sessionID, input: { command: text } };
    await before(event);
    return event.input.command;
  };
  expect(await run('shell', 'ses_worker', 'pwd')).toBe('pwd');
  expect(await run('shell', 'ses_worker', 'echo x__OC_SQUAD_ARTIFACT__proof.png')).toBe('echo x__OC_SQUAD_ARTIFACT__proof.png');
  expect(await run('edit', 'ses_worker')).toBe(command);
  expect(ctx.session.get).not.toHaveBeenCalled();
  expect(await run('shell', 'ses_owner')).toBe(command);
  const expanded = await run('shell', 'ses_worker');
  expect(expanded).toMatch(/^Join-Path \$env:TEMP 'oc-squad-[0-9a-f]{32}-proof\.png'$/);
  link.poolFence = crypto.randomUUID();
  expect(await run('shell', 'ses_worker')).not.toEqual(expanded);
  delete link.poolFence;
  await expect(run('shell', 'ses_worker')).rejects.toThrow('claim');
});
