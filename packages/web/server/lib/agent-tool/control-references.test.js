import crypto from 'node:crypto';
import { JsonSchema, Schema, SchemaRepresentation } from 'effect';
import { afterEach, expect, it, vi } from 'vitest';
import { createBoards } from '../boards/runtime.js';
import { createMachineWork } from '../nodes/machine-work.js';
import { OpenChamberControlError, isExplicitControlError } from '../openchamber-control/error.js';
import { OPENCHAMBER_AGENT_TOOL_ACTIONS } from '../openchamber-control/actions.js';
import { createOpenChamberControlService } from '../openchamber-control/service.js';
import { createOpenChamberSessionService } from '../openchamber-sessions/routes.js';
import { mergeMetadataPatch } from '../openchamber-sessions/session-metadata-store.js';
import { create, claim } from '../pools/queue.js';
import { createPoolStore } from '../pools/store.js';
import { createLeadActions } from '../session-lead/actions.js';
import { createSessionLeadServer } from '../session-lead/server.js';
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

async function dynamicControl(ctx, hooks, connection) {
  const { helpers, transformBody, hooksSetup } = createDynamicAgentToolPluginFragment();
  const source = `${helpers}
    const enabled = {control:true}
    export async function register(ctx, tools, resolveConnection) { ${hooksSetup}\n${transformBody} }
  `;
  const mod = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  const registered = {};
  const hook = async (name, handler) => {
    const previous = hooks[name];
    hooks[name] = previous ? async draft => { await previous(draft); await handler(draft); } : handler;
  };
  await mod.register({ tool: {}, ...ctx, session: { ...ctx.session, hook } }, { list: () => [], add: tool => { registered[tool.name] = tool; }, namespace() {}, remove() {} }, connection);
  return registered.openchamber;
}

async function plugin(overrides = {}, ctx = {}, hooks = {}, mode = 'managed') {
  const { runtime, dataDir } = await createRuntime(overrides);
  const env = await prepareManagedEnv(runtime, { includeControl: true });
  vi.stubEnv('OPENCHAMBER_AGENT_TOOL_URL', env.OPENCHAMBER_AGENT_TOOL_URL);
  vi.stubEnv('OPENCHAMBER_AGENT_TOOL_TOKEN', env.OPENCHAMBER_AGENT_TOOL_TOKEN);
  let connection = { url: 'http://localhost/callback', token: 'test', tools: { control: true } };
  const openchamber = mode === 'dynamic' ? await dynamicControl(ctx, hooks, () => connection) : (await loadTools(dataDir, 'references', hooks, [], [], ctx)).openchamber;
  const disconnect = () => {
    if (mode === 'dynamic') connection = null;
    else vi.stubEnv('OPENCHAMBER_AGENT_TOOL_TOKEN', '');
  };
  const callback = async (_url, init) => Response.json(await runtime.execute(JSON.parse(init.body)));
  vi.stubGlobal('fetch', callback);
  const call = async (action, parameters, extra) => JSON.parse((await openchamber.execute({ action, parameters }, context(extra))).content);
  return { openchamber, call, callback, runtime, disconnect };
}

it.each(['managed', 'dynamic'])('reports a lost %s connection before POST without claiming a Lead refusal', async mode => {
  const { call, disconnect } = await plugin({}, {}, {}, mode);
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  disconnect();
  for (const action of ['lead.brief', 'brief', 'lead.digest', 'digest']) {
    const request = action.endsWith('brief') ? { brief: 'Private' } : { news: ['Private'] };
    const script = await call(action, request, { codemode: true }).catch(error => error);
    expect(script).toMatchObject({ refusedInScript: true, message: expect.stringContaining('connection is unavailable') });
    expect(script.message).not.toMatch(/refused|Private/);
    expect(await call(action, request)).toMatchObject({ ok: false, error: { kind: 'runtime', message: expect.stringContaining('connection is unavailable') } });
  }
  expect(fetch).not.toHaveBeenCalled();
});

it.each(['managed', 'dynamic'])('separates input refusals, partial writes and lost replies in the %s control tool', async mode => {
  const executeAction = vi.fn(async () => {
    throw new OpenChamberControlError('Check operation.read with operation 4.', 409, {
      code: 'operation_unknown', partial: true, partialAction: 'session-created', sessionId: 'ses_child', directory: '/repo',
    });
  });
  const { call, openchamber, callback } = await plugin({ executeAction, operationRecovery: true }, {}, {}, mode);
  const fetch = vi.fn(callback);
  vi.stubGlobal('fetch', fetch);
  const body = 'Private details should never appear';
  const duplicate = await openchamber.execute({ action: 'reply', body, parameters: { body, replyTo: 1 } }, context());
  expect(JSON.parse(duplicate.content).error.message).toMatch(/body only once.*posted no reply/);
  await expect(call('digest', 'bad input', { codemode: true })).rejects.toThrow(/parameters must be an object.*Nothing was saved/);
  expect(fetch).not.toHaveBeenCalled();
  for (const parameters of [{ threadId: 1, body }, { board: { threadId: 1, body } }, { postId: 3, body }]) {
    const result = await call('board.reply', parameters);
    expect(result.error.message).toMatch(/threadId.*replyTo.*body.*posted no reply/);
    expect(JSON.stringify(result)).not.toContain(body);
  }
  for (const parameters of [{ body }, { replyTo: 1 }, { replyTo: 0, body }]) {
    expect((await call('board.reply', parameters)).error.message).toMatch(/replyTo.*body.*posted no reply/);
  }
  expect((await call('session.send', { prompt: body, wait: true })).error.message).toContain('This attempt sent no prompt');
  expect((await call('session.create', { prompt: body, goal: 1 })).error.message).toMatch(/goal must be a boolean.*created no session/);
  expect((await call('operation.read', { operationId: 1 })).error.message).toContain('operation, raw');
  expect(executeAction).not.toHaveBeenCalled();
  const partial = await call('session.create', { prompt: body });
  expect(partial).toMatchObject({ ok: false, error: { kind: 'runtime', code: 'operation_unknown', message: 'Check operation.read with operation 4.' },
    data: { partial: true, partialAction: 'session-created', sessionId: 'ses_child', directory: '/repo' } });
  executeAction.mockRejectedValueOnce(new Error(body));
  const fault = await call('lead.digest', { news: [body] });
  expect(fault.error).toMatchObject({ kind: 'runtime', message: expect.stringContaining('Read lead.digest') });
  expect(JSON.stringify(fault)).not.toContain(body);
  fetch.mockReset().mockRejectedValue(new Error(body));
  const lost = await call('session.send', { sessionId: 'ses_child', prompt: body });
  expect(fetch).toHaveBeenCalledTimes(mode === 'managed' ? 2 : 1);
  expect(lost.error.message).toMatch(/unknown.*operation\.list.*operation\.read/);
  expect(JSON.stringify(lost)).not.toContain(body);
  await expect(call('brief', { brief: body }, { codemode: true })).rejects.toThrow(/Read lead\.brief with \{\}/);
  fetch.mockResolvedValueOnce(new Response(body, { status: 401 }));
  expect((await call('board.reply', { replyTo: 1, body })).error).toMatchObject({ status: 401, message: expect.stringContaining('operation.read') });
});

function localMachine() {
  const router = createMachineWork({ holderOf: async () => null, delegations: { nodeOf: () => null } });
  const route = vi.fn((action, input, directory, options, here) => router.route(action, input, { contextSessionId: options.contextSessionId, contextDirectory: directory }, here));
  return { route };
}

function localSend(dataDir, prompt) {
  const sdk = client();
  Object.assign(sdk.session, {
    get: async ({ sessionID }) => ({ ...await client().session.get({ sessionID }), metadata: {}, model: { providerID: 'test', id: 'model' } }),
    inbox: { list: async () => [] }, active: async () => ({}), switchModel: vi.fn(), switchAgent: vi.fn(), prompt,
  });
  sdk.message = { list: async () => ({ data: [] }) };
  return {
    ...dependencies, dataDir, createClient: () => sdk, createOpenCodeClient: () => sdk, machineWork: localMachine(),
    validateDirectoryPath: async directory => ({ ok: true, directory }), sanitizeProjects: () => [], resolveWorktreeTopLevel: async () => null,
  };
}

it('keeps the HTTP status, message and goal details when a send wraps a prompt failure', async () => {
  const { dataDir } = await createRuntime();
  const prompt = vi.fn().mockRejectedValueOnce(Object.assign(new Error('Internal'), { statusCode: 400 }))
    .mockRejectedValueOnce(new OpenChamberControlError('Not allowed', 403))
    .mockRejectedValueOnce(Object.assign(new Error('SDK status only'), { status: 400 }));
  const createSessionGoal = vi.fn();
  const service = createOpenChamberSessionService({ ...localSend(dataDir, prompt), createSessionGoal });
  const send = goal => service.send('ses_target', { directory: '/repo', prompt: 'Review', goal }).catch(error => error);
  const partial = await send(true);
  expect(createSessionGoal).toHaveBeenCalledOnce();
  expect(partial).toMatchObject({ message: 'Internal', statusCode: 400, partial: true, partialAction: 'goal-configured', sessionId: 'ses_target', directory: '/repo' });
  expect(isExplicitControlError(partial)).toBe(false);
  const refusal = await send(false);
  expect(refusal).toMatchObject({ message: 'Not allowed', statusCode: 403 });
  expect(isExplicitControlError(refusal)).toBe(true);
  expect(refusal).not.toHaveProperty('partial');
  expect(await send(false)).toMatchObject({ message: 'SDK status only', statusCode: 500 });
});

it.each(['managed', 'dynamic'])('keeps a %s send unknown when prompt throws an internal error carrying statusCode 400', async mode => {
  const { dataDir } = await createRuntime();
  const prompt = vi.fn(async () => { throw Object.assign(new Error('PRIVATE_SENTINEL'), { statusCode: 400 }); });
  const config = localSend(dataDir, prompt);
  const sessionService = createOpenChamberSessionService(config);
  const service = createOpenChamberControlService({ ...config, sessionService });
  try {
    const { call } = await plugin({ executeAction: service.execute, operationRecovery: true }, {}, {}, mode);
    const send = () => call('session.send', { sessionId: 'ses_target', prompt: 'Review' }, { id: 'call_send', codemode: true });
    const result = await send();
    expect(prompt).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ ok: false, error: { kind: 'runtime', code: 'operation_unknown', message: expect.stringContaining('operation.read') } });
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE_SENTINEL|refused|sent no prompt/);
    expect(await call('operation.read', { operation: 1 })).toMatchObject({ ok: true, data: { state: 'unknown', sessionId: 'ses_target' } });
    expect(await send()).toEqual(result);
    expect(prompt).toHaveBeenCalledOnce();
  } finally {
    service.close();
  }
});

it.each(['managed', 'dynamic'])('retains the missing model refusal through the %s machine route', async mode => {
  const create = vi.fn();
  const sessionService = createOpenChamberSessionService({
    ...dependencies, archiveStore: {}, sessionMetadataStore: {}, sanitizeProjects: () => [],
    validateDirectoryPath: async directory => ({ ok: true, directory }), resolveWorktreeTopLevel: async () => null,
    getWorktreeBootstrapStatus: async () => ({ status: 'ready', phase: 'setup-ready' }),
    createOpenCodeClient: () => ({
      session: { create }, plugin: { list: async () => ({ data: [{ state: { status: 'active' } }] }) },
      agent: { list: async () => ({ data: [{ id: 'build', mode: 'primary' }] }) },
      config: { get: async () => [] }, model: { list: async () => ({ data: [] }) },
    }),
  });
  const machineWork = localMachine();
  const service = createOpenChamberControlService({ ...dependencies, machineWork, sessionService });
  try {
    const { call } = await plugin({ executeAction: service.execute }, {}, {}, mode);
    const result = await call('session.create', { directory: '/repo', prompt: 'Review' });
    const message = 'No model is configured or available for the requested directory';
    await expect(machineWork.route.mock.results[0].value).rejects.toMatchObject({ statusCode: 400, message });
    expect(result).toMatchObject({ ok: false, error: { kind: 'usage', message } });
    expect(create).not.toHaveBeenCalled();
  } finally {
    service.close();
  }
});

it.each(['managed', 'dynamic'])('distinguishes Lead refusals from failures after a write through the %s machine route', async mode => {
  const machineWork = localMachine();
  let metadata = { openchamber: { lead: { at: 1 } } };
  let brief = 'Release plans';
  const fail = () => { throw new Error('PRIVATE_SENTINEL'); };
  const stagePublication = vi.fn(fail);
  const save = vi.fn();
  const leadActions = createLeadActions({
    getSession: async id => ({ id, metadata }),
    updateMetadata: async (_, decide) => {
      metadata = mergeMetadataPatch(metadata, decide(metadata));
      return { changed: true };
    },
    createError: (message, status) => new OpenChamberControlError(message, status),
    briefs: { read: async () => brief, write: async (_, text) => { brief = text; } },
    changedBrief: () => { throw Object.assign(new Error('PRIVATE_SENTINEL'), { statusCode: 400 }); },
    journal: { stagePublication }, directions: { validate: vi.fn(), save },
  });
  const service = createOpenChamberControlService({ ...dependencies, machineWork, leadActions });
  try {
    const { call } = await plugin({ executeAction: service.execute }, {}, {}, mode);
    const question = title => ({ questions: [{ create: true, title, about: 'The desktop application needs a release policy before it can ship.',
      question: `Release ${title}?`, options: [{ label: 'Yes', recommended: true }, { label: 'No' }] }] });
    const result = await call('lead.digest', question('Desktop'));
    expect(stagePublication).toHaveBeenCalledOnce();
    expect(metadata.openchamber.lead.digest.questions[0].title).toBe('Desktop');
    expect(result).toMatchObject({ ok: false, error: { kind: 'runtime', message: expect.stringContaining('Read lead.digest with {}') } });
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE_SENTINEL|refused|Nothing was saved/);
    for (const [action, parameters] of [['digest', question('Mobile')], ['brief', { brief: 'Release tomorrow' }]]) {
      const error = await call(action, parameters, { codemode: true }).catch(error => error);
      expect(error).toMatchObject({ refusedInScript: true, message: expect.stringContaining(`Read lead.${action} with {}`) });
      expect(error.message).not.toMatch(/PRIVATE_SENTINEL|refused|Nothing was saved/);
    }
    expect(stagePublication).toHaveBeenCalledTimes(2);
    expect(brief.trim()).toBe('Release tomorrow');
    save.mockImplementationOnce(fail);
    const known = await call('lead.digest', { news: ['Ready'] });
    expect(known.error).toMatchObject({ kind: 'runtime', message: expect.stringMatching(/digest was saved.*direction history.*lead\.digest/) });
    save.mockImplementationOnce(fail);
    const script = await call('lead.digest', { news: ['Shipped'] }, { codemode: true }).catch(error => error);
    expect(script).toMatchObject({ refusedInScript: true, message: expect.stringContaining(known.error.message) });
    expect(script.message).not.toMatch(/PRIVATE_SENTINEL|refused|Nothing was saved/);
    await expect(call('lead.brief', { text: 'Invalid' }, { codemode: true })).rejects.toThrow(/was refused: .*Nothing was saved/);
    expect(machineWork.route).toHaveBeenCalledTimes(6);
  } finally {
    service.close();
  }
});

it.each(['managed', 'dynamic'])('follows %s help from a Lead update to a dispatch and its direction history', async mode => {
  const { dataDir } = await createRuntime();
  const owner = 'ses_owner';
  let metadata = { openchamber: { lead: { at: 1 } } };
  const child = 'ses_child';
  const rows = [{ id: owner, parentID: null, leadDirectory: dataDir }, { id: child, parentID: owner, title: 'Tests' }];
  const readSessionMetadata = async id => id === owner ? metadata : { openchamber: { kind: 'operator-child', parentID: owner } };
  const lead = createSessionLeadServer({
    dataDir, createError: (message, status) => new OpenChamberControlError(message, status),
    entries: () => rows, complete: () => true, indexed: id => rows.find(row => row.id === id),
    listPools: () => [], readWatch: () => [], isQuiet: () => false, readOverviewLocale: async () => 'en',
    resolveSessionDirectory: async () => dataDir, readSessionMetadata,
    updateMetadata: async (_id, decide) => {
      const patch = decide(metadata);
      if (patch) metadata = mergeMetadataPatch(metadata, patch);
      return { changed: Boolean(patch) };
    },
  });
  const createClient = () => ({ ...client(), session: {
    active: async () => ({}),
    get: async ({ sessionID }) => ({ ...await client().session.get({ sessionID }), title: 'Tests', metadata: await readSessionMetadata(sessionID) }),
  } });
  const boards = createBoards({ dataDir, client: createClient, hidden: () => false, local: () => true, runForSession: (_, work) => work(),
    readSettingsFromDiskMigrated: dependencies.readSettingsFromDiskMigrated });
  const createSession = vi.fn(async (_payload, options) => {
    await options.grantBoard(child);
    return { sessionId: child, directory: '/repo', promptDispatched: true, assignmentId: 'msg_job' };
  });
  const send = vi.fn(async (sessionId, _payload, _owner, prepare) => {
    await (await prepare(true)).recheckSessionTarget();
    return { action: 'send', sessionId, directory: '/repo', promptDispatched: true, assignmentId: 'msg_followup' };
  });
  const register = vi.fn(async () => {});
  const service = createOpenChamberControlService({ ...dependencies, createClient, boards, dataDir, leadActions: lead.actions,
    sessionService: { create: createSession, send }, dispatchResults: { register } });
  try {
    const { call, openchamber } = await plugin({ executeAction: service.execute }, {}, {}, mode);
    const decode = decoder(openchamber.input);
    const help = async topic => {
      const result = await call('help', { topic });
      expect(result.data.combinations.length).toBeGreaterThan(0);
      return decode(result.data.example).parameters;
    };
    for (const topic of ['session.create', 'session.send', 'session.fork']) {
      const forms = (await call('help', { topic })).data.combinations.join(' ');
      for (const field of ['ownWork', 'atDispatch', 'operation.read']) expect(forms).toContain(field);
    }
    const brief = await help('lead.brief');
    const refused = await call('lead.brief', { text: 'Secret goal' });
    expect(refused.error.message).toMatch(/direction.*Nothing was saved/);
    expect(JSON.stringify(refused)).not.toContain('Secret goal');
    expect((await call('lead.brief', {})).data.empty).toBe(true);
    expect(await call('lead.brief', brief)).toMatchObject({ ok: true, data: { saved: true } });
    const track = await help('lead.digest');
    const created = await call('lead.digest', { ...track, direction: null, cursor: '', limit: false });
    expect(created).toMatchObject({ ok: true, data: { saved: true, applied: { tracks: [{ change: 'created', line: track.tracks[0].line }] } } });
    const direction = created.data.directions[0].ref;
    const strand = { direction, text: 'Check the tests.' };
    expect(await call('lead.brief', strand)).toMatchObject({ ok: true, data: { applied: { strands: [strand] } } });
    const job = { ...await help('session.create'), direction };
    expect(await call('session.create', { ...job, directionId: 'track' })).toMatchObject({ ok: false });
    expect(createSession).not.toHaveBeenCalled();
    const dispatch = await call('session.create', job);
    const atDispatch = { prompt: 'dispatched', registration: 'registered', direction: 'linked' };
    expect(dispatch).toMatchObject({ ok: true, data: { sessionId: child, ref: expect.any(Number), atDispatch, resultDelivery: { registered: true } } });
    const { operation } = (await call('operation.list', { state: 'completed' })).data.operations[0];
    expect(await call('operation.read', { operation })).toMatchObject({ ok: true, data: { receipt: { atDispatch } } });
    const follow = { ...await help('session.send'), to: dispatch.data.ref, returnResult: true, direction };
    expect(await call('session.send', { ...follow, sessionId: child })).toMatchObject({ ok: false });
    expect(send).not.toHaveBeenCalled();
    expect(await call('session.send', follow)).toMatchObject({ ok: true, data: { sessionId: child, atDispatch } });
    const query = decode({ action: 'lead.digest', parameters: { direction, limit: 1 } });
    expect(query.parameters).toEqual({ direction, limit: 1 });
    const detail = await call(query.action, query.parameters);
    expect(detail).toMatchObject({ ok: true, data: {
      direction: { ref: direction, line: track.tracks[0].line }, members: [{ sessionId: child, ref: dispatch.data.ref }],
      assignments: [{ assignmentId: 'msg_followup', dispatch: { action: 'session.send', receipt: { atDispatch } } }],
      hasMore: true, cursor: expect.any(String),
    } });
    const earlier = decode({ action: query.action, parameters: { ...query.parameters, cursor: detail.data.cursor } });
    expect(await call(earlier.action, earlier.parameters)).toMatchObject({ ok: true, data: {
      assignments: [{ assignmentId: 'msg_job', dispatch: { operation, receipt: { atDispatch } } }],
    } });
    for (const invalid of [{ direction }, { cursor: detail.data.cursor }, { direction: null, limit: 0 }]) {
      await expect(call('digest', { ...invalid, news: ['Do not append'] }, { codemode: true })).rejects.toThrow(/direction.*Nothing was saved/);
    }
    const ordinary = await call('lead.digest', {});
    expect(ordinary).toMatchObject({ ok: true, data: { digest: { tracks: [{ ref: direction }] } } });
    expect(JSON.stringify(ordinary.data)).not.toContain('Do not append');
    for (const fillers of [{ cursor: '' }, { direction: null, cursor: false, limit: [] }, { direction: {}, cursor: '', limit: null }]) {
      expect(await call('lead.digest', fillers)).toEqual(ordinary);
    }
    expect(await call('lead.digest', { direction, cursor: '' })).toMatchObject({ ok: false, error: { kind: 'usage' } });

    expect(createSession).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(register).toHaveBeenCalledTimes(2);
  } finally {
    service.close();
    boards.close();
    lead.stop();
  }
});

it.each(['managed', 'dynamic'])('uses %s help to post a reply and find it by operation', async mode => {
  const { dataDir } = await createRuntime();
  const boards = createBoards({ dataDir, client, hidden: () => false, local: () => true, runForSession: (_, work) => work(),
    readSettingsFromDiskMigrated: dependencies.readSettingsFromDiskMigrated });
  const service = createOpenChamberControlService({ ...dependencies, boards, dataDir });
  try {
    const { call, openchamber } = await plugin({ executeAction: service.execute }, {}, {}, mode);
    const decode = decoder(openchamber.input);
    const help = async topic => decode((await call('help', { topic })).data.example).parameters;
    expect(await call('board.create', { title: 'QA' })).toMatchObject({ ok: true });
    for (let number = 1; number <= 3; number++) await call('board.post', { title: 'QA', body: `Evidence ${number}` });
    const reply = await help('board.reply');
    expect(await call('board.reply', reply)).toMatchObject({ ok: true, data: { postId: 4, threadId: 3 } });
    expect(await call('board.read', await help('board.read'))).toMatchObject({ data: { posts: [{ body: 'Evidence 3' }] } });
    expect(await call('operation.read', await help('operation.read'))).toMatchObject({ data: { receipt: { postId: 1 } } });
    const read = decode({ action: 'board.read', parameters: { fromOperation: 4 } });
    expect(read.parameters).toEqual({ fromOperation: 4 });
    expect(await call(read.action, read.parameters)).toMatchObject({ data: { posts: [{ body: reply.body }] } });
    expect(await call(read.action, { board: read.parameters })).toMatchObject({ data: { posts: [{ body: reply.body }] } });
    expect(await call(read.action, { ...read.parameters, postId: 1 })).toMatchObject({ ok: false });
    expect(await call(read.action, read.parameters, { sessionID: 'ses_other' })).toMatchObject({ ok: false });
  } finally {
    service.close();
    boards.close();
  }
});

it.each(['managed', 'dynamic'])('keeps operation lookup out of %s worker help, tool schema and reads, including legacy board input', async mode => {
  const { dataDir } = await createRuntime();
  const store = createPoolStore(dataDir);
  const pool = create('ses_parent', '/repo', { goal: 'Review', approvedModels: ['a/b'], board: true, tasks: [{ key: 'check', brief: 'Check' }] });
  const { attempt } = claim(pool, new Map());
  attempt.sessionId = 'ses_owner';
  const link = { kind: 'workflow-agent', parentID: 'ses_parent', poolId: pool.poolId, poolFence: attempt.fence };
  const session = { get: async ({ sessionID }) => ({ ...await client().session.get({ sessionID }), ...(sessionID === 'ses_owner' && { metadata: { openchamber: link } }) }) };
  const createClient = () => ({ ...client(), session });
  const boards = createBoards({ dataDir, client: createClient, hidden: () => false, local: () => true, runForSession: (_, work) => work(),
    readSettingsFromDiskMigrated: dependencies.readSettingsFromDiskMigrated });
  const service = createOpenChamberControlService({ ...dependencies, createClient, dataDir, boards, poolRuntime: { readCaller: sessionID => session.get({ sessionID }) } });
  try {
    store.transaction(write => write(pool));
    const hooks = {};
    const get = vi.fn(session.get);
    const { call, openchamber, callback } = await plugin({ executeAction: service.execute, operationRecovery: true }, { session: { get } }, hooks, mode);
    vi.stubGlobal('fetch', async (url, init) => url.endsWith('/board-context') ? Response.json(await boards.context('ses_owner', 'build')) : callback(url, init));
    const draft = { sessionID: 'ses_owner', agent: 'build', tools: { openchamber }, messages: [] };
    await hooks.context(draft);
    expect(draft.tools.openchamber.input.properties.action.enum).toContain('board.read');
    expect(JSON.stringify(draft.tools.openchamber)).not.toContain('fromOperation');
    const help = await call('help', { topic: 'board.read' });
    expect(help).toMatchObject({ ok: true });
    expect(JSON.stringify(help)).not.toContain('fromOperation');
    expect(await call('help', { topic: 'operation.read' })).toMatchObject({ ok: false });
    const fetch = vi.fn(callback);
    vi.stubGlobal('fetch', fetch);
    for (const [action, parameters, kind] of [['board.post', { title: 'QA' }, 'topic'], ['board.reply', { replyTo: 1 }, 'reply']]) {
      get.mockRejectedValueOnce(new Error('PRIVATE_SENTINEL'));
      const failure = await call(action, { ...parameters, body: 'Private evidence' });
      expect(failure).toMatchObject({ ok: false, error: { kind: 'runtime', message: expect.stringContaining(`posted no ${kind}`) } });
      expect(failure.error.message).toMatch(/identity.*Retry/);
      expect(JSON.stringify(failure)).not.toMatch(/operation\.|unknown|PRIVATE_SENTINEL|Private evidence/);
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(await call('board.post', { title: 'QA', body: 'Evidence' })).toMatchObject({ ok: true });
    expect(await call('board.read', { postId: 1 })).toMatchObject({ ok: true });
    for (const parameters of [{ fromOperation: 1 }, { board: { fromOperation: 1 } }]) {
      expect(await call('board.read', parameters)).toMatchObject({ ok: false });
    }
    expect(await call('operation.read', { operation: 1 })).toMatchObject({ ok: false });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Private error')));
    const lost = await call('board.reply', { replyTo: 1, body: 'Follow up' });
    expect(lost.error.message).toContain('board.search');
    expect(lost.error.message).not.toMatch(/Private|operation\.|posted no/);
  } finally {
    service.close();
    boards.close();
    store.close();
  }
});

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
  const checkDirection = vi.fn(async (_owner, _ref, onMark) => { onMark(42); return 'track_exact'; });
  const events = [];
  const assign = vi.fn(() => { events.push('index'); throw new Error('Index failed'); });
  const create = vi.fn(async () => { events.push('create'); return result; });
  const service = createOpenChamberControlService({
    ...dependencies, sessionService: { create }, dispatchResults: { register: async () => {} }, leadActions: { checkDirection, assign },
  });
  const options = { contextSessionId: 'ses_owner', onDispatchReceipt: (value, stage, mark) => events.push([value?.assignmentId, stage, mark]) };
  const dispatch = input => service.execute('session.create', { ownWork: true, prompt: 'Go', direction: 2, ...input }, '/repo', options);
  for (const input of [{ directionId: 'track_exact' }, { direction: 0 }, { direction: '2' }, { prompt: ' /run' }, { returnResult: false }]) {
    await expect(dispatch(input)).rejects.toMatchObject({ statusCode: 400 });
  }
  expect(create).not.toHaveBeenCalled();
  await expect(dispatch({})).rejects.toThrow('Index failed');
  expect(checkDirection).toHaveBeenCalledExactlyOnceWith('ses_owner', 2, expect.any(Function));
  expect(assign).toHaveBeenCalledWith('ses_owner', 'msg_job', 'ses_child', 'track_exact', expect.any(Number));
  expect(events).toEqual([[undefined, 'direction-checked', 42], 'create', ['msg_job', undefined, undefined], 'index', ['msg_job', 'index-failed', undefined]]);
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
