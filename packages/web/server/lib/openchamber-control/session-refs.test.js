import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createBoards } from '../boards/runtime.js';
import { grantChild, openBoard } from '../boards/membership.js';
import { openOrchestrator } from '../orchestrator/database.js';
import { createOpenChamberSessionService } from '../openchamber-sessions/routes.js';
import { createRoutingRuntime } from '../routing/runtime.js';
import { createRoutingStore, resolveEffectiveConfig } from '../routing/store.js';
import { createSessionGoal } from '../session-goal/create.js';
import { readObjective, writeObjective } from '../session-goal/objectives.js';
import { openLocalRefs } from './local-refs.js';
import { createSessionListing } from './session-listing.js';
import { ownedSessionId } from './session-refs.js';

const owner = 'owner';
const options = (contextSessionId = owner) => ({
  contextSessionId, contextCallId: 'tool-1', contextMessageId: 'msg_1', controlToolAuthorized: true,
});
const record = (id, parentID, title = id) => ({
  id, title, time: {}, location: { directory: '/repo' }, agent: 'build', model: { providerID: 'example', id: 'model' },
  metadata: parentID ? { openchamber: { kind: 'operator-child', parentID } } : {},
});
let directory, refs, db, boards, records, client, listing, sessions, sync, local, ready, generate, route;
const list = (input, caller) => listing.execute('session.list', input, '/repo', options(caller)).then(result => result.sessions);
const resolve = (to, caller, action = 'session.send', extra = {}) => listing.resolveTarget(action, { to, ...extra }, options(caller));
const hidden = (id, session) => !!session?.metadata?.hidden;
const connect = () => {
  refs = openLocalRefs(directory);
  db = openOrchestrator(directory);
  const common = {
    dataDir: directory, buildOpenCodeUrl: () => 'http://opencode.test/', getOpenCodeAuthHeaders: () => ({}),
    readSettingsFromDiskMigrated: async () => ({ agentControlToolEnabled: true }), sanitizeProjects: () => [],
  };
  sessions = createOpenChamberSessionService({
    ...common, createOpenCodeClient: () => client, validateDirectoryPath: async path => ({ ok: true, directory: path }),
    sessionKnowledgeRuntime: { sync }, waitForOpenCodeReady: ready,
    resolveWorktreeTopLevel: async () => null, resolveAutoSelection: route,
    createSessionGoal: input => createSessionGoal({ ...input, generate }),
  });
  boards = createBoards({
    ...common, hidden, client: () => client, local: () => local, runForSession: sessions.sessionMetadataStore.runForSession,
  });
  listing = createSessionListing({
    boards, localRefs: refs, getClient: async () => client, sessionService: sessions, isHiddenSession: hidden,
    assertSingleScope() {}, readSessionWorkSettings: async () => ({ enabled: false }), activeSessions: async () => ({}),
    asPublicStatus: async () => ({ type: 'idle' }), assertSessionExists: (_, sessionID) => client.session.get({ sessionID }),
  });
};
const close = () => {
  refs.close();
  boards.close();
  db.close();
};
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'session-refs-'));
  vi.stubEnv('OPENCHAMBER_DATA_DIR', directory);
  records = new Map([record(owner), record('me', owner), record('one', owner, 'Index'), record('two', owner, 'Index tests')].map(item => [item.id, item]));
  sync = vi.fn();
  local = true;
  ready = vi.fn();
  generate = vi.fn(async () => ({ text: 'New goal' }));
  route = vi.fn(async () => ({ model: { providerID: 'example', id: 'routed' }, agent: 'build' }));
  client = {
    session: {
      get: vi.fn(async ({ sessionID }) => records.get(sessionID)),
      list: vi.fn(async () => ({ data: [...records.values()] })),
      switchAgent: vi.fn(), switchModel: vi.fn(), prompt: vi.fn(async () => ({ id: 'msg_queued' })), command: vi.fn(),
      update: vi.fn(async ({ sessionID, metadata }) => { if (metadata) records.get(sessionID).metadata = metadata; }),
      synthetic: vi.fn(), create: vi.fn(async () => ({ id: 'created' })),
      inbox: { list: async () => [] },
    },
    message: { list: async () => ({ data: [] }) },
    agent: { get: vi.fn(async () => ({ data: { permissions: [] } })), list: async () => ({ data: [{ id: 'build', mode: 'primary', permissions: [] }] }) },
    model: { list: async () => ({ data: [] }) }, config: { get: async () => [] }, plugin: { list: async () => ({ data: [{}] }) },
  };
  connect();
});
afterEach(() => {
  close();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

const sendByRef = async (caller, to, payload) => {
  const selected = await resolve(to, caller, 'session.send', payload);
  return sessions.send(selected.input.sessionId, { directory: '/repo', ...payload }, caller, async () => ({ recheckSessionTarget: selected.recheck }));
};

it.each(['takeover', 'revoke', 'regrant', 'new goal', 'after admission', 'queued revoke', 'no receipt', 'admitted', 'peer admitted', 'command'])(
  'protects the previous goal while preparing and admitting a local send by reference: %s', async change => {
    const id = 'worker';
    const old = { id: 'old', objectiveFile: true, status: 'paused' };
    const target = record(id, owner, 'Worker');
    target.metadata.openchamber.goal = old;
    records.set(id, target);
    await writeObjective(id, 'Previous objective');
    openBoard(db, 'board', owner, 'Tests');
    grantChild(db, 'board', 'me');
    grantChild(db, 'board', id);
    const caller = ['takeover', 'new goal', 'admitted', 'command'].includes(change) ? owner : 'me';
    const ref = (await list({ mine: caller === owner, peers: caller !== owner, query: 'Worker' }, caller))[0].ref;
    const revoke = () => db.run("UPDATE board_members SET active=0 WHERE session='worker'");
    const started = Promise.withResolvers();
    const finish = Promise.withResolvers();
    generate.mockImplementationOnce(() => { started.resolve(); return finish.promise; });
    const prompt = (change === 'command' ? '/test ' : '') + 'x'.repeat(5010);
    const pending = sendByRef(caller, ref, { goal: true, goalTokenBudget: 12345, prompt });
    await started.promise;
    if (change === 'takeover') await sessions.sessionMetadataStore.setSessionMetadata(id, { openchamber: { parentID: null, kind: null } });
    if (change === 'revoke' || change === 'regrant') revoke();
    if (change === 'regrant') grantChild(db, 'board', id);
    if (change === 'new goal') await sessions.sessionMetadataStore.setSessionMetadata(id, { openchamber: { goal: { id: 'replacement' } } });
    if (change === 'no receipt') client.session.prompt.mockResolvedValueOnce({});
    if (change === 'after admission') client.session.prompt.mockImplementationOnce(async () => {
      revoke();
      return { id: 'accepted' };
    });
    if (change === 'queued revoke') client.session.prompt.mockImplementationOnce(async () => {
      client.session.get.mockImplementation(async ({ sessionID }, options) => {
        // The metadata store reads the current record inside its write queue, after the live target check.
        if (sessionID === id && options && 'signal' in options) revoke();
        return records.get(sessionID);
      });
      return { id: 'accepted' };
    });
    finish.resolve({ text: 'New goal' });
    if (['takeover', 'revoke', 'regrant'].includes(change)) {
      await expect(pending).rejects.toMatchObject({ statusCode: 403 });
      expect(client.session.prompt).not.toHaveBeenCalled();
      expect(client.session.switchModel).not.toHaveBeenCalled();
      expect(client.session.switchAgent).not.toHaveBeenCalled();
    } else {
      const result = await pending;
      expect(result.promptDispatched).toBe(change !== 'no receipt');
      if (['admitted', 'peer admitted', 'command'].includes(change)) {
        expect(result).toMatchObject({ goalEnabled: true, goalTokenBudget: 12345, dispatchedAsCommand: change === 'command' });
        expect(target.metadata.openchamber.goal).toMatchObject({ objectiveFile: false, objective: 'New goal', status: 'active' });
        expect(await readObjective(id)).toBe('Previous objective');
        return;
      }
      expect(result.goalEnabled).toBeUndefined();
      expect(result.promptError).toBeTruthy();
      if (change === 'after admission' || change === 'queued revoke') expect(result.assignmentId).toBe('accepted');
    }
    expect(await readObjective(id)).toBe('Previous objective');
    expect(target.metadata.openchamber.goal).toEqual(change === 'new goal' ? { ...old, id: 'replacement' } : old);
    expect(client.session.synthetic).not.toHaveBeenCalled();
  },
);

it('checks the actual Auto agent before changing either the model or the agent', async () => {
  route.mockResolvedValueOnce({ agent: 'private', model: { providerID: 'example', id: 'routed' } });
  client.agent.get.mockImplementation(async ({ agentID }) => ({ data: { permissions: agentID === 'private' ? [{ action: 'openchamber', resource: '*', effect: 'deny' }] : [] } }));
  const send = () => sendByRef('me', { peer: 'Index' }, { prompt: 'Run', model: 'openchamber/auto', agent: 'build' });
  await expect(send()).rejects.toMatchObject({ statusCode: 403 });
  expect(route).toHaveBeenCalledOnce();
  expect(client.session.switchModel).not.toHaveBeenCalled();
  expect(client.session.switchAgent).not.toHaveBeenCalled();
  expect(client.session.prompt).not.toHaveBeenCalled();
  await expect(send()).resolves.toMatchObject({ promptDispatched: true, agent: 'build' });
});

it('checks the category agent before Auto records its selection, and accepts the same route after permission is granted', async () => {
  const config = resolveEffectiveConfig(null);
  config.enabled = true;
  config.fallback = { model: { providerID: 'example', modelID: 'fallback' } };
  config.categories = config.categories.map(item => item.id === 'hard' ? { ...item, agent: 'private', model: { providerID: 'example', modelID: 'routed' } } : item);
  const broadcast = vi.fn();
  const routing = createRoutingRuntime({
    dataDir: directory, broadcastGlobalUiEvent: broadcast,
    store: { ...createRoutingStore({ dataDir: directory }), readConfig: async () => config, readToken: async () => 'test' },
    readProviderKeys: async () => ({}), enterpriseMode: () => false, readPinnedEndpoint: () => null,
    readSessionAgent: async () => 'build', readSessionHistory: async () => ({ history: [], lastAnswer: null }), listCatalogModels: async () => [],
    jev: { ask: async () => ({ answers: { category: { choice: 'hard', confidence: 0.97 } }, ms: 1 }) },
  });
  route.mockImplementation(routing.resolveAutoSelection);
  const send = () => sendByRef('me', { peer: 'Index' }, { prompt: 'Run', model: 'openchamber/auto', agent: 'build' });
  client.agent.get.mockImplementation(async ({ agentID }) => ({ data: { permissions: agentID === 'private' ? [{ action: 'openchamber', resource: '*', effect: 'deny' }] : [] } }));
  await expect(send()).rejects.toMatchObject({ statusCode: 403 });
  expect(broadcast).not.toHaveBeenCalled();
  expect(client.session.switchModel).not.toHaveBeenCalled();
  expect(client.session.switchAgent).not.toHaveBeenCalled();
  client.agent.get.mockResolvedValue({ data: { permissions: [] } });
  await expect(send()).resolves.toMatchObject({ promptDispatched: true, agent: 'private', model: { modelID: 'routed' } });
  expect(client.session.prompt).toHaveBeenCalledOnce();
});

it('does not turn a failed permission read into a unique title or reveal the other peer', async () => {
  records.get('two').title = 'Index';
  records.get('two').agent = 'sensitive-agent';
  client.agent.get.mockImplementation(async ({ agentID }) => {
    if (agentID === 'sensitive-agent') throw Object.assign(new Error('private path /restricted'), { statusCode: 503 });
    return { data: { permissions: [] } };
  });
  const send = () => sendByRef('me', { peer: 'Index' }, { prompt: 'Run' });
  await expect(send()).rejects.toMatchObject({ statusCode: 503, message: expect.not.stringMatching(/restricted|sensitive-agent|Index|two/) });
  expect(client.session.prompt).not.toHaveBeenCalled();
  const visible = await list({ peers: true }, 'me');
  expect(visible.map(item => item.id)).toEqual(['one']);
  await expect(resolve({ peer: 'Ind' }, 'me')).rejects.toMatchObject({ candidates: [{ title: 'Index', ref: visible[0].ref }] });
  client.agent.get.mockImplementation(async ({ agentID }) => {
    if (agentID === 'sensitive-agent') throw Object.assign(new Error('Forbidden'), { status: 403 });
    return { data: { permissions: [] } };
  });
  await expect(send()).resolves.toMatchObject({ sessionId: 'one', promptDispatched: true });
  client.agent.get.mockResolvedValue({ data: { permissions: [] } });
  await expect(send()).rejects.toMatchObject({ statusCode: 409, candidates: expect.any(Array) });
  records.get('two').permissions = [{ action: 'openchamber', resource: '*', effect: 'deny' }];
  await expect(send()).resolves.toMatchObject({ sessionId: 'one', promptDispatched: true });
});

it('distinguishes a failed live session lookup from explicit refusal when two titles match', async () => {
  records.get('two').title = 'Index';
  let status = 503;
  client.session.get.mockImplementation(async ({ sessionID }) => {
    if (sessionID === 'two') throw Object.assign(new Error('private error'), { status });
    return records.get(sessionID);
  });
  const send = () => sendByRef('me', { peer: 'Index' }, { prompt: 'Run' });
  await expect(send()).rejects.toMatchObject({ statusCode: 503, message: expect.not.stringContaining('private') });
  expect(client.session.prompt).not.toHaveBeenCalled();
  status = 403;
  await expect(send()).resolves.toMatchObject({ sessionId: 'one', promptDispatched: true });
});

it('reports the created session when Auto fails after allocation and preserves existing failure receipts', async () => {
  const payload = { directory: '/repo', model: 'openchamber/auto', agent: 'build', prompt: 'Run' };
  const message = 'Auto routing is selected but no fallback model is configured';
  route.mockRejectedValue(Object.assign(new Error(message), { status: 400 }));
  await expect(sessions.create(payload)).rejects.toMatchObject({
    message, statusCode: 400, partial: true, partialAction: 'session-created', sessionId: 'created', directory: '/repo',
  });
  await expect(sessions.create(payload, { beforePrompt: async () => {} })).resolves.toMatchObject({
    sessionId: 'created', promptDispatched: false, promptError: message,
  });
  const failure = Object.assign(new Error('slot failed'), { statusCode: 409, partial: true, sessionId: 'other', directory: '/wrong' });
  await expect(sessions.create(payload, { bindLocalSlot: () => { throw failure; } }))
    .rejects.toMatchObject({ message: 'slot failed', statusCode: 409, partial: true, partialAction: 'session-created', sessionId: 'created', directory: '/repo' });
  client.session.create.mockRejectedValueOnce(new Error('create failed'));
  await expect(sessions.create(payload)).rejects.not.toHaveProperty('partial');
  expect(client.session.prompt).not.toHaveBeenCalled();
});

it('keeps local create and supervised fork numbers across filtering, rename, order changes and restart', async () => {
  const receipt = { sessionId: 'one', promptDispatched: true, directory: '/repo' };
  const created = await listing.withRef('session.create', { ownWork: true }, options(), receipt);
  expect(created.ref).toBe(1);
  expect(await listing.withRef('session.fork', { ownWork: true }, options(), receipt)).toEqual(created);
  for (const input of [{}, { ownWork: true, independentReview: true }]) expect(await listing.withRef('session.create', input, options(), receipt)).toEqual(receipt);
  const all = await list({ mine: true });
  expect(all.find(item => item.id === 'one').ref).toBe(created.ref);
  close();
  connect();
  records = new Map([...records].reverse());
  records.get('one').title = 'Renamed';
  expect(await list({ mine: true, query: 'Renamed', limit: 1 })).toMatchObject([{ id: 'one', ref: created.ref }]);
  for (const action of ['session.send', 'session.status', 'session.messages', 'session.archive', 'session.interrupt']) {
    expect((await resolve(created.ref, owner, action)).input).toEqual({ sessionId: 'one' });
  }
  expect(ownedSessionId(refs, owner, created.ref)).toBe('one');
  expect(ownedSessionId(refs, 'me', created.ref)).toBeNull();
  await expect(resolve(created.ref, 'me')).rejects.toMatchObject({ statusCode: 403 });
  const peer = (await list({ peers: true }, 'me')).find(item => item.id === 'one');
  expect(ownedSessionId(refs, 'me', peer.ref)).toBeNull();
  await expect(resolve(peer.ref, 'me', 'session.archive')).rejects.toMatchObject({ statusCode: 403 });
  records.get('one').metadata = {};
  await expect(resolve(created.ref)).rejects.toMatchObject({ statusCode: 403 });
  records.set('next', record('next', owner, 'Renamed'));
  expect((await list({ mine: true, query: 'Renamed' }))[0].ref).toBeGreaterThan(created.ref);
});

it('requires an exact unique peer across pages and only suggests reachable peers', async () => {
  const first = records.get('one');
  expect((await resolve({ peer: 'Index' }, 'me')).input).toEqual({ sessionId: 'one' });
  await expect(resolve({ peer: 'tests' }, 'me')).rejects.toMatchObject({
    statusCode: 409, candidates: [{ title: 'Index tests', ref: expect.any(Number) }],
  });
  const copy = record('copy', owner, 'Index');
  records.set(copy.id, copy);
  client.session.list.mockImplementation(async ({ cursor }) => cursor ? { data: [copy] } : {
    data: [first, first, record('other', 'stranger', 'Index'), { ...record('auto', owner, 'Index'), parentID: owner }], cursor: { next: 'next' },
  });
  await expect(resolve({ peer: 'Index' }, 'me')).rejects.toMatchObject({
    statusCode: 409, candidates: [{ title: 'Index', ref: expect.any(Number) }, { title: 'Index', ref: expect.any(Number) }],
  });
  client.session.list.mockResolvedValue({ data: [first], cursor: { next: 'loop' } });
  await expect(resolve({ peer: 'Index' }, 'me')).rejects.toMatchObject({ statusCode: 403 });
  expect(client.session.prompt).not.toHaveBeenCalled();
});

it('preserves exact ids and rejects mixed, malformed, unauthenticated and remote selectors', async () => {
  const id = { sessionId: 'plain' };
  expect(await listing.resolveTarget('session.send', id, {})).toEqual({ input: id });
  for (const to of [null, true, 0, 1.1, '1', {}, { peer: ' ' }, { peer: 'Index', authorOf: 3 }, { authorOf: 0 }, { peer: 'Index', extra: true }]) {
    await expect(resolve(to)).rejects.toMatchObject({ statusCode: 400 });
  }
  for (const extra of [id, { target: { kind: 'auto' } }, { target: { kind: 'node', node: 'work' } }, { boardId: 'other' }]) {
    await expect(resolve(1, owner, 'session.send', extra)).rejects.toMatchObject({ statusCode: 400 });
  }
  for (const context of [{ controlToolAuthorized: false }, { hubCaller: {} }, { contextPoolFence: 'old' }, { startedByExtension: 'tool' }]) {
    await expect(listing.resolveTarget('session.send', { to: 1 }, { ...options(), ...context })).rejects.toMatchObject({ statusCode: 403 });
  }
  expect(client.session.get).not.toHaveBeenCalled();
});

it('refuses stale contacts as callers and recipients, including hidden sessions and copied owner links', async () => {
  const ref = (await list({ peers: true, query: 'tests' }, 'me'))[0].ref;
  const original = records.get('two');
  const selected = await resolve(ref, 'me');
  for (const patch of [
    { time: { archived: 1 } }, { parentID: 'native' }, { agent: 'openchamber-private-review' },
    { location: { directory: '/nodes/aaaaaaaaaaaa/projects' } }, { location: { directory: '/spaces/one' } },
    { permissions: [{ action: 'openchamber', resource: '*', effect: 'deny' }] }, { metadata: { ...original.metadata, hidden: true } },
    ...[{ movedTo: 'other' }, { forkPending: true }, { poolId: 'pool' }, { kind: 'workflow-agent' }, { parentID: 'changed' },
      { remoteOwner: { hub: 'other', hubLabel: 'Elsewhere', sessionId: 'remote' } }].map(link => ({ metadata: { openchamber: { ...original.metadata.openchamber, ...link } } })),
  ]) {
    records.set('two', { ...original, ...patch });
    await expect(selected.recheck()).rejects.toMatchObject({ statusCode: 403 });
    expect(await list({ peers: true, query: 'tests', all: true }, 'me')).toEqual([]);
    await expect(resolve({ peer: 'tests' }, 'me')).rejects.toMatchObject({ candidates: [] });
  }
  records.set('two', original);
  records.get('me').parentID = 'native';
  await expect(resolve(ref, 'me')).rejects.toMatchObject({ statusCode: 403 });
});

it('keeps reviewer, old Lead marks and revoked memberships out of peer lookup and never reuses a regranted number', async () => {
  openBoard(db, 'a', owner, 'A');
  openBoard(db, 'b', owner, 'B');
  grantChild(db, 'a', 'me');
  grantChild(db, 'a', 'one');
  grantChild(db, 'b', 'two');
  records.set('blind', record('blind', owner, 'Index'));
  db.run("INSERT INTO board_reviewers VALUES('blind')");
  await expect(list({ peers: true }, 'blind')).rejects.toMatchObject({ statusCode: 403 });
  const rows = await list({ peers: true }, 'me');
  expect(rows.map(item => item.id)).toEqual(['one']);
  const previous = await resolve(rows[0].ref, 'me');
  db.run("UPDATE board_members SET active=0 WHERE session='one'");
  expect(await list({ peers: true }, 'me')).toEqual([]);
  grantChild(db, 'a', 'one');
  await expect(previous.recheck()).rejects.toMatchObject({ statusCode: 403 });
  await expect(resolve(rows[0].ref, 'me')).rejects.toMatchObject({ statusCode: 403 });
  const next = (await list({ peers: true }, 'me'))[0].ref;
  expect(next).toBeGreaterThan(rows[0].ref);
  db.run("UPDATE board_members SET active=0 WHERE session='me'");
  grantChild(db, 'a', 'me');
  await expect(resolve(next, 'me')).rejects.toMatchObject({ statusCode: 403 });
  db.run("INSERT INTO board_groups(id,owner,mark,request,title,board) VALUES('epoch','owner',3,'','A','a')");
  records.get(owner).metadata = { openchamber: { lead: { at: 4 } } };
  await expect(resolve({ peer: 'Index' }, 'me')).rejects.toMatchObject({ statusCode: 403 });
  expect((await list({ mine: true })).find(row => row.id === 'one')).not.toHaveProperty('ref');
});

it('preserves the original ID for first enrollment of an older Lead child and pins later sends to its current membership', async () => {
  records.get(owner).metadata = { openchamber: { lead: { at: 4 } } };
  const row = () => list({ mine: true, query: 'tests' }).then(rows => rows[0]);
  expect(await row()).not.toHaveProperty('ref');
  const input = { sessionId: 'two', prompt: 'First assignment' };
  const context = { ...options(), boardToolAuthorized: true };
  const dispatch = async owned => boards.dispatch('session.send', input, context, owned);
  await sessions.send(input.sessionId, input, owner, dispatch);
  const ref = (await row()).ref;
  expect(ref).toBeGreaterThan(0);
  const selected = await resolve(ref);
  await sessions.send('two', { prompt: 'Next assignment' }, owner, async owned => ({
    ...await dispatch(owned), recheckSessionTarget: selected.recheck,
  }));
  expect(client.session.prompt).toHaveBeenCalledTimes(2);
  records.get(owner).metadata.openchamber.lead.at = 5;
  await expect(resolve(ref)).rejects.toMatchObject({ statusCode: 403 });
});

it('checks agent permissions before suggesting peers and again on use, including an explicit agent change', async () => {
  const ref = (await list({ peers: true, query: 'tests' }, 'me'))[0].ref;
  const selected = await resolve(ref, 'me');
  const deny = { action: 'openchamber', resource: '*', effect: 'deny' };
  client.agent.get.mockImplementation(async ({ agentID }) => ({ data: { permissions: agentID === 'private' ? [deny] : [] } }));
  await expect(resolve(ref, 'me', 'session.send', { agent: 'private' })).rejects.toMatchObject({ statusCode: 403 });
  records.get('two').agent = 'private';
  expect(await list({ peers: true, query: 'tests' }, 'me')).toEqual([]);
  await expect(resolve({ peer: 'tests' }, 'me')).rejects.toMatchObject({ candidates: [] });
  await expect(selected.recheck()).rejects.toMatchObject({ statusCode: 403 });
  records.get('two').agent = 'build';
  records.get('me').agent = 'private';
  await expect(resolve(ref, 'me')).rejects.toMatchObject({ statusCode: 403 });
  records.get('me').agent = 'build';
  local = false;
  await expect(selected.recheck()).rejects.toMatchObject({ statusCode: 403 });
  await expect(list({ peers: true }, 'me')).rejects.toMatchObject({ statusCode: 403 });
});

it('refuses directory output after revocation during pagination and checks archive ownership again inside the queue', async () => {
  openBoard(db, 'a', owner, 'A');
  grantChild(db, 'a', 'me');
  grantChild(db, 'a', 'one');
  client.session.list.mockImplementationOnce(async () => ({ data: [records.get('one')], cursor: { next: 'more' } }))
    .mockImplementationOnce(async () => {
      db.run("UPDATE board_members SET active=0 WHERE session='me'");
      return { data: [] };
    });
  await expect(list({ peers: true }, 'me')).rejects.toMatchObject({ statusCode: 403 });
  const ref = (await list({ mine: true, query: 'tests' }))[0].ref;
  const selected = await resolve(ref, owner, 'session.archive');
  ready.mockImplementationOnce(async () => { records.get('two').metadata = {}; });
  await expect(listing.execute('session.archive', selected.input, '/repo', { ...options(), recheckSessionTarget: selected.recheck }))
    .rejects.toMatchObject({ statusCode: 403 });
  expect(client.session.update).not.toHaveBeenCalled();
});

it('uses the original post author with a live board, and refuses a replacement even in the same session', async () => {
  openBoard(db, 'a', owner, 'A');
  grantChild(db, 'a', 'me');
  const original = grantChild(db, 'a', 'one');
  db.run(`INSERT INTO board_posts(board,postId,threadId,channel,title,author,createdAt,body,requestId,mentions)
    VALUES('a',3,3,'general','Topic',?,1,'Text','request','[]')`, [original.memberId]);
  const target = await resolve({ authorOf: 3 }, 'me');
  expect(target.input).toEqual({ sessionId: 'one' });
  expect(target.author).toEqual({ boardId: 'a', memberId: original.memberId });
  const implicit = await resolve({ authorOf: 3 }, owner);
  openBoard(db, 'b', owner, 'B');
  await expect(implicit.recheck()).rejects.toMatchObject({ code: 'ambiguous_target' });
  const explicit = await resolve({ authorOf: 3 }, owner, 'session.send', { boardId: 'a' });
  expect(explicit.input).toEqual({ sessionId: 'one' });
  await explicit.recheck();
  await expect(resolve({ authorOf: 3 }, 'me', 'session.send', { boardId: 'b' })).rejects.toMatchObject({ statusCode: 403 });
  db.run("UPDATE board_members SET active=0 WHERE session='one'");
  grantChild(db, 'a', 'one');
  await expect(target.recheck()).rejects.toMatchObject({ statusCode: 403 });
  await expect(resolve({ authorOf: 3 }, 'me')).rejects.toMatchObject({ statusCode: 403 });
});

it('omits formerly visible peer titles from a stale search page and refuses the old number after the board closes', async () => {
  openBoard(db, 'a', owner, 'A');
  grantChild(db, 'a', 'me');
  grantChild(db, 'a', 'one');
  const ref = (await list({ peers: true }, 'me'))[0].ref;
  const stale = records.get('one');
  client.session.list.mockResolvedValue({ data: [stale] });
  records.set('one', record('one', 'stranger', 'Index'));
  await expect(resolve({ peer: 'Ind' }, 'me')).rejects.toMatchObject({ candidates: [] });
  records.set('one', stale);
  db.run("UPDATE boards SET closed=1 WHERE id='a'");
  await expect(resolve(ref, 'me')).rejects.toMatchObject({ statusCode: 403 });
});

it('checks the same target before selection and again after instruction sync, before the SDK accepts a prompt or command', async () => {
  const sent = async (target, prompt) => sessions.send(target.input.sessionId, { prompt, directory: '/repo' }, 'me',
    async () => ({ recheckSessionTarget: target.recheck }));
  const target = await resolve({ peer: 'Index' }, 'me');
  await expect(sent(target, 'Hello')).resolves.toMatchObject({ sessionId: 'one', promptDispatched: true });
  expect(client.session.prompt).toHaveBeenCalledOnce();
  records.get('one').title = 'Changed';
  await expect(sent(target, 'Retry')).rejects.toMatchObject({ statusCode: 403 });
  expect(client.session.switchModel).toHaveBeenCalledOnce();
  for (const prompt of ['Again', '/review']) {
    records.get('one').title = 'Index';
    sync.mockImplementationOnce(async () => { records.get('one').title = 'Reassigned'; });
    await expect(sent(target, prompt)).rejects.toMatchObject({ statusCode: 403 });
  }
  expect(client.session.prompt).toHaveBeenCalledOnce();
  expect(client.session.command).not.toHaveBeenCalled();
});
