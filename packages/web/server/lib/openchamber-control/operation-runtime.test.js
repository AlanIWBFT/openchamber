import crypto from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createAgentToolRuntime } from '../agent-tool/runtime.js';
import { grantChild } from '../boards/membership.js';
import { createBoards } from '../boards/runtime.js';
import * as git from '../git/index.js';
import { createMachineWork } from '../nodes/machine-work.js';
import { createOpenChamberSessionService } from '../openchamber-sessions/routes.js';
import { openOrchestrator } from '../orchestrator/database.js';
import { createRoutingRuntime } from '../routing/runtime.js';
import { createControlEntry, prepareSend } from './control-entry.js';
import { OpenChamberControlError } from './error.js';
import { openLocalRefs } from './local-refs.js';
import { createOperations } from './operation-runtime.js';
import { createOpenChamberControlService } from './service.js';
import { createSessionRefs } from './session-refs.js';

const record = (id, parentID) => ({
  id, time: {}, title: id, location: { directory: '/repo' }, agent: 'build',
  metadata: parentID ? { openchamber: { kind: 'operator-child', parentID } } : {},
});
const caller = (contextCallId, contextSessionId = 'owner', contextMessageId = 'msg_1') => ({
  contextSessionId, contextMessageId, contextCallId, boardToolAuthorized: true, controlToolAuthorized: true,
});
const send = { sessionId: 'child', prompt: 'sensitive prompt' };
const landed = { sessionId: 'child', directory: '/repo', promptDispatched: true, assignmentId: 'msg_queued' };
const plain = { ...landed, atDispatch: { prompt: 'dispatched', registration: 'not-requested', direction: 'not-requested' } };
const post = { title: 'sensitive title', body: 'sensitive body' };
const denial = [{ action: 'openchamber', resource: '*', effect: 'deny' }];
const forbidden = { statusCode: 403 };
const uncertain = { code: 'operation_unknown', statusCode: 409 };
const conflict = { code: 'operation_conflict', statusCode: 409 };
let dataDir, db, boards, refs, sessions, deps, entry, records, client, here, leadActions, enabled;
const connect = () => {
  db = openOrchestrator(dataDir);
  refs = openLocalRefs(dataDir);
  const readSettingsFromDiskMigrated = async () => ({ agentControlToolEnabled: enabled });
  const isHiddenSession = (_, item) => !!item?.metadata?.hidden;
  const getClient = async () => client;
  boards = createBoards({
    dataDir, client: () => client, local: () => true, hidden: isHiddenSession,
    runForSession: (_, task) => task(), readSettingsFromDiskMigrated,
  });
  sessions = createSessionRefs({ localRefs: refs, boards, getClient, isHiddenSession });
  deps = { dataDir, getClient, boards, sessions, isHiddenSession, leadActions, readSettingsFromDiskMigrated, now: Date.now };
  entry = createControlEntry(deps);
};
const disconnect = () => {
  entry.close();
  boards.close();
  refs.close();
  db.close();
};
const restart = () => {
  disconnect();
  connect();
};
const call = (action, input, opts, handle = here) => entry.execute(action, input, undefined, opts, handle);
const read = (operation, raw = false, session = 'owner') => call('operation.read', { operation, raw }, { ...caller('read', session), boardToolAuthorized: false });
const list = (input = {}, session) => call('operation.list', input, caller('find', session));
const rows = () => db.all('SELECT * FROM control_operations');
function machineRoute(holder, control, start) {
  const router = createMachineWork({
    host: { isBlocked: () => false },
    delegation: { resolveNodeForAgents: async id => ({ id }), control, start },
    delegations: { nodeOf: () => null, find: () => null, findClosed: () => null },
    holderOf: holder, isHubSession: async () => true,
  });
  return { route: (action, input, contextDirectory, options, local) =>
    router.route(action, input, { contextDirectory, contextSessionId: options.contextSessionId }, local) };
}
const createBoard = async () => {
  const { boardId } = await call('board.create', { title: 'Plan' }, caller('board'));
  await call('board.grant', { boardId, sessionId: 'child' }, caller('grant'));
  return boardId;
};
beforeEach(() => {
  enabled = true;
  dataDir = mkdtempSync(join(tmpdir(), 'oc-operation-'));
  records = new Map([record('owner'), record('child', 'owner'), record('sibling', 'owner'), record('other')].map(item => [item.id, item]));
  client = {
    agent: { get: vi.fn(async () => ({ data: { permissions: [] } })) },
    session: {
      get: async ({ sessionID }) => records.get(sessionID), list: async () => ({ data: [...records.values()] }),
      message: { get: vi.fn() },
    },
  };
  leadActions = { eligible: () => false, assign: vi.fn() };
  here = vi.fn(async () => ({ ...landed }));
  connect();
});
afterEach(() => {
  disconnect();
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});

it('distinguishes nested board writes by ID and keeps explicit keys and exact receipts across restart', async () => {
  const boardId = await createBoard();
  const first = caller('a', 'child');
  const [one, same, two] = await Promise.all([
    call('board.post', post, first),
    call('board.post', { body: post.body, title: post.title }, { ...first }),
    call('board.post', post, caller('b', 'child')),
  ]);
  expect(one).toEqual(same);
  expect(one.postId).not.toBe(two.postId);
  const reply = { boardId, board: { replyTo: one.postId, body: post.body, requestId: 'sensitive-explicit' } };
  const answer = await call('board.reply', reply, caller('c', 'child'));
  restart();
  expect(await call('board.post', post, first)).toEqual(one);
  expect(await call('board.reply', reply, caller('c', 'child'))).toEqual(answer);
  expect(await call('board.reply', reply, caller('d', 'child'))).toEqual(answer);
  expect(await call('board.post', post, caller('a', 'child', 'msg_2'))).toMatchObject({ postId: 4 });
  await expect(call('board.post', { ...post, body: 'changed' }, first)).rejects.toMatchObject(conflict);
  await expect(call('board.post', { ...post, boardId: 'another' }, first)).rejects.toMatchObject(conflict);
  await expect(call('board.reply', reply, first)).rejects.toMatchObject(conflict);
  expect(db.all('SELECT postId FROM board_posts')).toHaveLength(4);
  expect(JSON.stringify(rows())).not.toContain('sensitive');
  expect(here).not.toHaveBeenCalled();
});

it('recovers a committed post after loss of the operation acknowledgement; never publishes an unconfirmed post', async () => {
  await createBoard();
  const ops = createOperations({ ...deps, resolveTarget: sessions.resolveTarget });
  const options = caller('write', 'child');
  try {
    await expect(ops.run('board.post', post, options, async () => {
      await boards.prepare('board.post', post, options);
      throw new Error('lost connection');
    })).rejects.toMatchObject(uncertain);
    await expect(ops.run('board.post', post, caller('interrupted', 'child'), async () => {
      throw new Error('before commit');
    })).rejects.toMatchObject(uncertain);
  } finally {
    ops.close();
  }
  restart();
  expect((await list({ state: 'unknown' }, 'child')).operations).toHaveLength(2);
  const recovered = await read(1, false, 'child');
  expect(recovered).toMatchObject({ state: 'completed', receipt: { postId: 1, threadId: 1 } });
  expect(await call('board.post', post, options)).toEqual(recovered.receipt);
  await expect(call('board.post', post, caller('interrupted', 'child'))).rejects.toMatchObject(uncertain);
  expect(db.all('SELECT postId FROM board_posts')).toHaveLength(1);
});

it('rechecks the original author and sender membership, including revoke then regrant', async () => {
  const boardId = await createBoard();
  const author = caller('post', 'child');
  const receipt = await call('board.post', post, author);
  const input = { to: { authorOf: receipt.postId }, boardId, prompt: send.prompt };
  const opts = caller('send');
  await call('session.send', input, opts);
  expect(here.mock.calls[0][1]).toEqual({ ...send, directory: '/repo' });
  restart();
  expect(await call('session.send', input, opts)).toEqual(plain);
  expect((await read(1)).receipt.assignmentId).toBe(landed.assignmentId);
  await call('board.revoke', { boardId, sessionId: 'child' }, caller('revoke'));
  await expect(read(1, true, 'child')).rejects.toMatchObject(forbidden);
  await call('board.grant', { boardId, sessionId: 'child' }, caller('again'));
  expect(boards.sessionBinding('child').memberId).not.toBe(receipt.memberId);
  await expect(call('board.post', post, author)).rejects.toMatchObject(forbidden);
  await expect(call('session.send', input, opts)).rejects.toMatchObject(forbidden);
  await expect(read(1, true)).rejects.toMatchObject(forbidden);
  expect(client.session.message.get).not.toHaveBeenCalled();
  expect(here).toHaveBeenCalledTimes(1);
});

it('restricts raw board history to matching identifiers and drops a result revoked during the message read', async () => {
  const boardId = await createBoard();
  const request = { boardId, board: { ...post, channel: 'general', requestId: 'sensitive-key' } };
  const result = await call('board.post', request, caller('raw-board', 'child'));
  const state = {
    status: 'completed', input: { action: 'board.post', parameters: request },
    content: [{ type: 'text', text: JSON.stringify({ ok: true, action: 'board.post', data: result }) }],
  };
  const message = { id: 'msg_1', type: 'assistant', content: [{ type: 'tool', name: 'openchamber', id: 'raw-board', state }] };
  client.session.message.get.mockResolvedValue(message);
  const detail = await read(1, true, 'child');
  expect(detail.original).toEqual({ source: 'direct', redacted: true, request: { action: 'board.post', boardId, channel: 'general' }, receipt: result });
  expect(JSON.stringify(detail)).not.toContain('sensitive');
  client.session.message.get.mockImplementationOnce(async () => {
    await call('board.revoke', { sessionId: 'child', boardId }, caller('revoke'));
    return message;
  });
  await expect(read(1, true, 'child')).rejects.toMatchObject(forbidden);
});

it('keeps implicit author selection ambiguous after a second board appears', async () => {
  const boardId = await createBoard();
  const { postId } = await call('board.post', post, caller('post', 'child'));
  const input = { to: { authorOf: postId }, prompt: send.prompt };
  await call('session.send', input, caller('implicit'));
  await call('session.send', { ...input, boardId }, caller('explicit'));
  await call('board.create', { title: 'Second' }, caller('other-board'));
  restart();
  await expect(read(1)).rejects.toMatchObject(forbidden);
  await expect(call('session.send', input, caller('implicit'))).rejects.toMatchObject(forbidden);
  expect((await read(2)).receipt.sessionId).toBe('child');
  expect(await call('session.send', { ...input, boardId }, caller('explicit'))).toEqual(plain);
  expect(here).toHaveBeenCalledTimes(2);
});

it.each(['after restart', 'before the receipt'])('pins first automatic Lead enrollment and refuses a replacement %s', async when => {
  records.get('owner').metadata = { openchamber: { lead: { at: 3 } } };
  const opts = caller('lead');
  expect(boards.sessionBinding('child')).toBeNull();
  const replaceMember = member => {
    db.run('UPDATE board_members SET active=0 WHERE id=?', [member.memberId]);
    grantChild(db, member.boardId, 'child');
  };
  here.mockImplementation(async (_, input, directory, options) => {
    const admission = await prepareSend(boards, input, options)(true);
    const grant = await admission.grantBoard(input.sessionId);
    grant.check();
    if (when === 'before the receipt') replaceMember(boards.sessionBinding('child'));
    return landed;
  });
  await call('session.send', send, opts);
  const member = boards.sessionBinding('child');
  expect(member).toMatchObject({ owner: 'owner', mark: 3 });
  restart();
  if (when === 'after restart') {
    expect(await call('session.send', send, opts)).toEqual(plain);
    expect((await read(1)).receipt).toMatchObject({ assignmentId: landed.assignmentId });
    expect(await entry.assignmentReceipts(caller('digest'), 3, [assignment()])).toMatchObject([{ operation: 1 }]);
    records.get('owner').metadata.openchamber.lead.at = 4;
    await expect(read(1)).rejects.toMatchObject(forbidden);
    expect(await entry.assignmentReceipts(caller('digest'), 4, [assignment()])).toEqual([{ unavailable: 'denied' }]);
    records.get('owner').metadata.openchamber.lead.at = 3;
    replaceMember(member);
  }
  expect(await entry.assignmentReceipts(caller('digest'), 3, [assignment()])).toEqual([{ unavailable: 'denied' }]);
  await expect(call('session.send', send, opts)).rejects.toMatchObject(forbidden);
  await expect(read(1)).rejects.toMatchObject(forbidden);
  expect(here).toHaveBeenCalledTimes(1);
});

it('rechecks an exact peer after restart, including a later title collision or reassignment', async () => {
  const opts = caller('peer', 'sibling');
  records.get('child').title = 'sensitive peer title';
  const peer = { to: { peer: records.get('child').title }, prompt: send.prompt };
  await call('session.send', peer, opts);
  restart();
  expect(await call('session.send', peer, opts)).toEqual(plain);
  expect((await read(1, false, 'sibling')).receipt.sessionId).toBe('child');
  expect(JSON.stringify(rows())).not.toContain('sensitive');
  records.set('another', { ...record('another', 'owner'), title: peer.to.peer });
  await expect(call('session.send', peer, opts)).rejects.toMatchObject(forbidden);
  records.get('child').title = 'changed';
  await expect(read(1, true, 'sibling')).rejects.toMatchObject(forbidden);
  expect(here).toHaveBeenCalledTimes(1);
});

it('resolves a session number again and refuses the former number when its membership changes', async () => {
  const opts = caller('by-number');
  const { ref } = await sessions.withRef('session.create', { ownWork: true }, opts, landed);
  const input = { to: ref, prompt: send.prompt };
  expect(ref).toBeGreaterThan(0);
  await call('session.send', input, opts);
  restart();
  expect(await call('session.send', input, opts)).toEqual(plain);
  await createBoard();
  await expect(call('session.send', input, opts)).rejects.toMatchObject(forbidden);
  await expect(read(1)).rejects.toMatchObject(forbidden);
  expect(here).toHaveBeenCalledTimes(1);
});

it('preserves the dispatch when the Lead index fails and distinguishes that failure from an interrupted callback', async () => {
  leadActions.eligible = () => true;
  leadActions.assign.mockImplementation(() => { throw new OpenChamberControlError('sensitive error', 409); });
  const opts = caller('index');
  await expect(call('session.send', send, opts)).rejects.toMatchObject(uncertain);
  await expect(call('session.send', send, caller('interrupt'), async (_, input, dir, options) => {
    options.onDispatchReceipt(landed);
    throw new Error('interrupted');
  })).rejects.toMatchObject(uncertain);
  restart();
  await expect(call('session.send', send, opts)).rejects.toMatchObject(uncertain);
  expect(await read(1)).toMatchObject({
    state: 'unknown', assignmentIndex: 'failed', receipt: { sessionId: 'child', assignmentId: 'msg_queued' }, verify: expect.stringContaining('Do not resend'),
  });
  expect(await read(2)).toMatchObject({ state: 'unknown', assignmentIndex: 'unconfirmed' });
  expect(JSON.stringify(rows())).not.toContain('sensitive');
  expect(here).toHaveBeenCalledTimes(1);
  expect(leadActions.assign).toHaveBeenCalledTimes(1);
});

it.each(['session.create', 'session.fork', 'session.send'])('serializes retries for %s and permits a new explicit call', async action => {
  const input = action === 'session.send' ? send : { prompt: send.prompt, ownWork: true };
  const opts = caller('one');
  const [a, b] = await Promise.all([call(action, input, opts), call(action, input, { ...opts })]);
  const expected = action === 'session.send' ? plain : { ...landed, atDispatch: { ...plain.atDispatch, registration: 'unknown' } };
  expect(a).toEqual(expected);
  expect(b).toEqual(expected);
  restart();
  await expect(call(action, { ...input, prompt: 'different' }, opts)).rejects.toMatchObject(conflict);
  await expect(call(action, input, { ...opts, contextPoolFence: 'other' })).rejects.toMatchObject(conflict);
  expect(await call(action, input, opts)).toEqual(expected);
  expect(here).toHaveBeenCalledTimes(1);
  await call(action, input, caller('two'));
  expect(here).toHaveBeenCalledTimes(2);
  records.get('child').metadata = {};
  await expect(call(action, input, opts)).rejects.toMatchObject(forbidden);
  await expect(read(1)).rejects.toMatchObject(forbidden);
});

it('keeps an in-flight claim exclusive across connections and a lost send unknown after restart', async () => {
  const other = createControlEntry(deps);
  const start = Promise.withResolvers();
  const release = Promise.withResolvers();
  const opts = caller('in-flight');
  here.mockImplementationOnce(async () => {
    start.resolve();
    await release.promise;
    throw new Error('sensitive network error');
  });
  const active = call('session.send', send, opts);
  await start.promise;
  try {
    await expect(other.execute('session.send', send, undefined, { ...opts }, here)).rejects.toMatchObject(uncertain);
  } finally {
    release.resolve();
    other.close();
    await expect(active).rejects.toMatchObject(uncertain);
  }
  restart();
  await expect(call('session.send', send, opts)).rejects.toMatchObject(uncertain);
  expect(await read(1)).toMatchObject({ sessionId: 'child', state: 'unknown', verify: expect.stringContaining('session.messages') });
  expect(here).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(rows())).not.toContain('sensitive');
});

it('keeps partial forks and missing prompt acknowledgements discoverable without claiming success', async () => {
  const fork = { prompt: send.prompt, ownWork: true };
  const partial = { partial: true, partialAction: 'fork-created', sessionId: 'child', directory: '/repo' };
  here.mockRejectedValueOnce(new OpenChamberControlError('sensitive fork error', 409, partial))
    .mockResolvedValueOnce({ sessionId: 'child', directory: '/repo', promptDispatched: false, promptError: 'sensitive prompt error' });
  await expect(call('session.fork', fork, caller('fork'))).rejects.toMatchObject({ ...partial, ...uncertain });
  await expect(call('session.send', send, caller('no-id'))).rejects.toMatchObject(uncertain);
  restart();
  expect(await read(1)).toMatchObject({ state: 'unknown', sessionId: 'child' });
  expect(await read(2)).toMatchObject({ state: 'unknown', receipt: { promptDispatched: false, atDispatch: { prompt: 'unknown' } }, verify: expect.stringContaining('Prompt execution is unconfirmed') });
  await expect(call('session.fork', fork, caller('fork'))).rejects.toMatchObject(uncertain);
  await expect(call('session.send', send, caller('no-id'))).rejects.toMatchObject(uncertain);
  expect(here).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(rows())).not.toContain('sensitive');
});

function openControl(overrides = {}) {
  const config = {
    dataDir, boards, createClient: () => client, createOpenCodeClient: () => client,
    buildOpenCodeUrl: route => `http://opencode.test${route}`, getOpenCodeAuthHeaders: () => ({}),
    readSettingsFromDiskMigrated: async () => ({ projects: [], defaultAgent: 'build' }),
    sanitizeProjects: projects => projects, validateDirectoryPath: async directory => ({ ok: directory === dataDir, directory }),
    resolveWorktreeTopLevel: async () => null, getWorktreeBootstrapStatus: async () => ({ status: 'ready' }),
    waitForActiveWorktreeBootstrap: async () => {}, machineWork: machineRoute(() => null),
    ...overrides,
  };
  const routing = createRoutingRuntime({ ...config, readProviderKeys: async () => ({}), readPinnedEndpoint: () => null, enterpriseMode: () => false });
  const sessionService = createOpenChamberSessionService({ ...config, resolveAutoSelection: routing.resolveAutoSelection });
  client.agent.list = async () => ({ data: [{ id: 'build', mode: 'primary', permissions: [] }] });
  client.model = { list: async () => ({ data: [] }) };
  client.config = { get: async () => [] };
  client.plugin = { list: async () => ({ data: [{ state: { status: 'active' } }] }) };
  client.session.active = async () => ({});
  client.session.inbox = { list: async () => [] };
  client.session.switchAgent = vi.fn();
  client.session.switchModel = vi.fn();
  client.session.prompt = vi.fn(async () => ({ id: 'msg_queued' }));
  client.session.update = vi.fn(async ({ sessionID, metadata }) => { if (metadata) records.get(sessionID).metadata = metadata; });
  client.message = { list: async () => ({ data: [] }) };
  return createOpenChamberControlService({ ...config, sessionService });
}

function readyTarget(id = 'child', directory = dataDir) {
  return Object.assign(records.get(id), { location: { directory }, model: { providerID: 'test', id: 'model' } });
}

const assignment = (assignmentId = landed.assignmentId, sessionId = 'child') => ({ assignmentId, sessionId, machineId: null });
const directed = { ...send, returnResult: true, direction: 1 };
function asLead() {
  records.get('owner').metadata = { openchamber: { lead: { at: 3 } } };
  leadActions.checkDirection = vi.fn(async (owner, ref, onMark) => {
    expect(owner).toBe('owner');
    expect(ref).toBe(1);
    onMark(3);
    return 'ui';
  });
}

it('lets a former board child read its own Lead generation without reviving old grants or fallback history', async () => {
  const boardId = await createBoard();
  const old = caller('prior', 'child');
  await call('board.post', post, old);
  const prior = records.get('child').metadata;
  const current = { openchamber: { lead: { at: 7 } } };
  records.get('child').metadata = current;
  boards.changed('child', prior, current);
  expect(boards.sessionBinding('child')).toBe('retired');
  records.set('worker', record('worker', 'child'));
  leadActions.checkDirection = vi.fn(async (owner, ref, checked) => {
    expect(owner).toBe('child');
    checked(7);
    return 'ui';
  });
  const opts = caller('new', 'child');
  const input = { ...directed, sessionId: 'worker' };
  const submit = vi.fn(async (_, next, directory, options) => {
    const grant = await (await prepareSend(boards, next, options)(true)).grantBoard(next.sessionId);
    grant.check();
    return { ...landed, sessionId: 'worker' };
  });
  const query = (keys, mark = 7) => entry.assignmentReceipts(caller('digest', 'child'), mark, keys);
  expect(await query([])).toEqual([]);
  await call('session.send', input, opts, submit);
  restart();
  const keys = [assignment(landed.assignmentId, 'worker'), assignment('legacy', 'worker')];
  expect(await query(keys)).toMatchObject([{ operation: 2, state: 'completed' }, { unavailable: 'denied' }]);
  expect((await read(2, false, 'child')).receipt.sessionId).toBe('worker');
  await expect(read(1, false, 'child')).rejects.toMatchObject(forbidden);
  await expect(call('board.post', { ...post, boardId }, caller('old-board', 'child'))).rejects.toMatchObject(forbidden);
  for (const extra of [{ kind: 'operator-child', parentID: 'owner' }, { kind: 'workflow-agent' }, { poolId: 'pool' }, { parentID: 'owner' }]) {
    records.get('child').metadata = { openchamber: { ...current.openchamber, ...extra } };
    await expect(query([])).rejects.toMatchObject(forbidden);
  }
  records.get('child').metadata = current;
  records.get('child').parentID = 'owner';
  await expect(query([])).rejects.toMatchObject(forbidden);
  delete records.get('child').parentID;
  current.openchamber.lead.at = 8;
  await expect(query([])).rejects.toMatchObject(forbidden);
  expect(await query(keys, 8)).toEqual([{ unavailable: 'denied' }, { unavailable: 'denied' }]);
  await expect(call('session.send', input, opts, submit)).rejects.toMatchObject(forbidden);
  expect(submit).toHaveBeenCalledTimes(1);
});

const reviewInput = { ownWork: true, direction: 1, independentReview: true, prompt: 'Check', model: 'test/model' };
async function independentReview() {
  asLead();
  const opts = caller('independent');
  const control = openControl({ leadActions, dispatchResults: { register: vi.fn(async () => {}) } });
  client.session.synthetic = vi.fn(async () => {});
  client.model.list = async () => ({ data: [{ providerID: 'test', id: 'model', modelID: 'model', variants: [] }] });
  client.session.create = vi.fn(async params => {
    const created = { ...record('reviewer', 'owner'), ...params, location: { directory: dataDir }, model: { providerID: 'test', id: 'model' } };
    records.set(created.id, created);
    return created;
  });
  try {
    const result = await control.execute('session.create', reviewInput, dataDir, opts);
    expect(result).toMatchObject({ sessionId: 'reviewer', direction: 1, assignmentId: landed.assignmentId });
    expect(result).not.toHaveProperty('ref');
  } finally {
    control.close();
  }
  restart();
  return opts;
}

it('returns a pinned independent review only to its current Lead, with no contact, board or directory', async () => {
  const opts = await independentReview();
  const query = (mark = 3) => entry.assignmentReceipts(caller('digest'), mark, [assignment(landed.assignmentId, 'reviewer')]);
  const restricted = [{ unavailable: 'denied' }];
  expect(boards.isIndependentReviewer('reviewer')).toBe(true);
  expect(boards.sessionBinding('reviewer')).toBe('retired');
  const before = rows();
  const [item] = await query();
  expect(item).toEqual({ operation: 1, state: 'completed', action: 'session.create', receipt: (await read(1)).receipt });
  expect(item.receipt).not.toHaveProperty('directory');
  expect(item.receipt).not.toHaveProperty('ref');
  expect(await sessions.memberRefs(opts, 3, ['reviewer'], 3)).toEqual(new Map());
  expect(db.all('SELECT * FROM board_children')).toEqual([]);
  expect(db.all('SELECT * FROM board_members')).toEqual([]);
  expect(rows()).toEqual(before);
  const reviewer = records.get('reviewer');
  for (const change of [{ permissions: denial }, { metadata: {} }, { metadata: record('reviewer', 'other').metadata }, { time: { archived: 1 } }]) {
    records.set('reviewer', { ...reviewer, ...change });
    expect(await query()).toEqual(restricted);
  }
  records.set('reviewer', reviewer);
  records.get('owner').metadata.openchamber.lead.at = 4;
  expect(await query(4)).toEqual(restricted);
  records.get('owner').metadata.openchamber.lead.at = 3;
  db.run("INSERT INTO board_post_ranges(session,board) VALUES('reviewer','former-attempt')");
  expect(await query()).toEqual(restricted);
  db.run("DELETE FROM board_post_ranges WHERE session='reviewer'");
  db.run("INSERT INTO board_children VALUES('reviewer','old-board')");
  expect(boards.isIndependentReviewer('reviewer')).toBe(false);
  expect(await query()).toEqual(restricted);
  db.run("DELETE FROM board_reviewers WHERE session='reviewer'");
  expect(boards.sessionBinding('reviewer')).toBe('retired');
  expect(await query()).toEqual(restricted);
});

it.each(['takeover', 'archive', 'read', 'replay'])('withholds a reviewer receipt on a late change during the last Lead check: %s', async change => {
  const opts = await independentReview();
  await call('session.send', directed, caller('other-send'), async () => ({ ...landed, assignmentId: 'other-job' }));
  const settings = vi.fn(deps.readSettingsFromDiskMigrated);
  const ops = createOperations({ ...deps, resolveTarget: sessions.resolveTarget, readSettingsFromDiskMigrated: settings });
  try {
    const reviewer = records.get('reviewer');
    settings.mockImplementationOnce(deps.readSettingsFromDiskMigrated).mockImplementationOnce(async () => {
      if (change !== 'archive') {
        records.set('reviewer', { ...reviewer, metadata: {} });
        boards.changed('reviewer', reviewer.metadata, {});
      } else {
        records.set('reviewer', { ...reviewer, time: { archived: 1 } });
        boards.retire('reviewer');
      }
      return deps.readSettingsFromDiskMigrated();
    });
    if (change === 'read') {
      await expect(ops.run('operation.read', { operation: 1 }, caller('read'), here)).rejects.toMatchObject(forbidden);
    } else if (change === 'replay') {
      await expect(ops.run('session.create', reviewInput, opts, here)).rejects.toMatchObject(forbidden);
      expect(here).not.toHaveBeenCalled();
    } else {
      const page = await ops.assignmentReceipts(caller('digest'), 3, [assignment(landed.assignmentId, 'reviewer'), assignment('other-job')]);
      expect(page[0]).toEqual({ unavailable: 'denied' });
      expect(page[1]).toMatchObject({ operation: 2, receipt: { assignmentId: 'other-job' } });
    }
    expect(boards.isIndependentReviewer('reviewer')).toBe(true);
    expect(boards.sessionBinding('reviewer')).toBe('retired');
  } finally {
    ops.close();
  }
});

it.each([false, true])('distinguishes a lost prompt acknowledgement from an explicit refusal on 400 (explicit: %s)', async explicit => {
  const control = openControl();
  readyTarget();
  const opts = caller('prompt-400');
  const cause = explicit ? new OpenChamberControlError('Explicit refusal', 400) : Object.assign(new Error('sensitive unconfirmed outcome'), { statusCode: 400 });
  client.session.prompt.mockRejectedValueOnce(cause);
  try {
    await expect(control.execute('session.send', send, dataDir, opts)).rejects.toMatchObject(explicit
      ? { statusCode: 400, message: 'Explicit refusal' }
      : { ...uncertain, message: expect.not.stringContaining('sensitive') });
  } finally {
    control.close();
  }
  restart();
  const state = { status: 'error', input: { action: 'session.send', parameters: send }, error: 'sensitive unconfirmed outcome' };
  client.session.message.get.mockResolvedValue({ id: 'msg_1', type: 'assistant', content: [{ type: 'tool', name: 'openchamber', id: 'prompt-400', state }] });
  const detail = await read(1, true);
  expect(detail.original).toMatchObject({ source: 'direct', redacted: true, receiptUnavailable: true });
  expect(detail.state).toBe(explicit ? 'failed' : 'unknown');
  if (!explicit) expect(detail.verify).toContain('session.messages');
  expect(JSON.stringify([rows(), detail])).not.toContain('sensitive');
  await expect(call('session.send', send, opts)).rejects.toMatchObject(explicit ? { code: 'operation_failed' } : uncertain);
  expect(client.session.prompt).toHaveBeenCalledTimes(1);
  expect(here).not.toHaveBeenCalled();
});

it.each(['session.fork', 'session.send'])('persists the original Lead mark before an unconfirmed %s and checks it on read and replay', async action => {
  asLead();
  const fork = action === 'session.fork';
  const input = { ...directed, sessionId: 'other' };
  const opts = caller('interrupted');
  const target = fork ? 'branch' : 'other';
  const partial = { partial: true, partialAction: 'fork-created', sessionId: target, directory: dataDir };
  const control = openControl({ leadActions, dispatchResults: { register: vi.fn() } });
  readyTarget('other');
  let saved;
  client.session.fork = vi.fn(async () => {
    saved = JSON.parse(rows()[0].binding);
    records.set('branch', record('branch'));
    return readyTarget('branch');
  });
  client.session.prompt.mockImplementation(async () => {
    saved ??= JSON.parse(rows()[0].binding);
    throw new Error('sensitive');
  });
  try {
    await expect(control.execute(action, input, dataDir, opts)).rejects.toMatchObject(fork ? { ...uncertain, ...partial } : uncertain);
  } finally {
    control.close();
  }
  expect(client.session.prompt).toHaveBeenCalledTimes(1);
  expect(saved.leadMark).toBe(3);
  restart();
  expect(await read(1)).toMatchObject({ state: 'unknown', sessionId: target });
  await expect(call(action, input, opts)).rejects.toMatchObject(fork ? { ...uncertain, ...partial } : uncertain);
  const before = rows();
  for (const metadata of [{}, { openchamber: { lead: { at: 8 } } }]) {
    records.get('owner').metadata = metadata;
    await expect(read(1, true)).rejects.toMatchObject(forbidden);
    await expect(call(action, input, opts)).rejects.toMatchObject(forbidden);
  }
  expect(rows()).toEqual(before);
  expect(client.session.message.get).not.toHaveBeenCalled();
  expect(here).not.toHaveBeenCalled();
});

it('never enters dispatch without a verified and saved Lead mark', async () => {
  asLead();
  leadActions.checkDirection.mockResolvedValueOnce('ui');
  await expect(call('session.send', directed, caller('no-mark'))).rejects.toMatchObject({ statusCode: 409 });
  db.exec(`CREATE TRIGGER refuse_mark BEFORE UPDATE ON control_operations WHEN json_extract(NEW.binding,'$.leadMark') IS NOT NULL
    BEGIN SELECT RAISE(ABORT,'checkpoint unavailable'); END;`);
  await expect(call('session.send', directed, caller('no-save'))).rejects.toMatchObject(uncertain);
  expect(here).not.toHaveBeenCalled();
  expect(leadActions.assign).not.toHaveBeenCalled();
});

it('withholds the original partial fork response when the Lead changes before the error arrives', async () => {
  asLead();
  const partial = { partial: true, partialAction: 'fork-created', sessionId: 'other', directory: '/repo' };
  await expect(call('session.fork', { ...directed, sessionId: 'other' }, caller('changed'), async () => {
    records.get('owner').metadata.openchamber.lead.at = 4;
    throw new OpenChamberControlError('lost prompt', 500, partial);
  })).rejects.toMatchObject(forbidden);
  expect(JSON.parse(rows()[0].binding)).toMatchObject({ leadMark: 3, partialAction: 'fork-created' });
  await expect(read(1)).rejects.toMatchObject(forbidden);
});

it.each(['registered', 'registration threw', 'index threw'])('keeps dispatch, registration and direction separate after restart: %s', async outcome => {
  asLead();
  const register = vi.fn(async () => {
    if (outcome === 'registration threw') throw new Error('sensitive registration error');
  });
  const control = openControl({ leadActions, dispatchResults: { register } });
  readyTarget();
  const failed = outcome === 'registration threw';
  const indexFailed = outcome === 'index threw';
  if (indexFailed) leadActions.assign.mockImplementation(() => { throw new Error('sensitive index error'); });
  const facts = { prompt: 'dispatched', registration: failed ? 'failed' : 'registered', direction: indexFailed ? 'failed' : 'linked', directionId: 'ui' };
  const opts = caller('managed');
  try {
    const result = control.execute('session.send', directed, dataDir, opts);
    if (indexFailed) await expect(result).rejects.toMatchObject(uncertain);
    else {
      const answer = await result;
      expect(answer).toMatchObject({ atDispatch: facts, direction: 1, promptDispatched: true });
      if (failed) expect(answer.resultDelivery).toEqual({ status: 'not-scheduled', reason: expect.stringContaining('Do not resend') });
      else expect(answer.resultDelivery).toMatchObject({ status: 'pending', registered: true });
    }
  } finally {
    control.close();
  }
  restart();
  const history = await read(1);
  expect(history).toMatchObject({ state: indexFailed ? 'unknown' : 'completed', receipt: { atDispatch: facts, promptDispatched: true } });
  expect(history.receipt.direction).toBe(indexFailed ? undefined : 1);
  expect(history.receipt.resultDelivery).toEqual(failed ? { status: 'not-scheduled' } : { status: 'pending', registered: true });
  expect(await entry.assignmentReceipts(caller('digest'), 3, [assignment()])).toEqual([
    { operation: 1, action: 'session.send', state: history.state, receipt: history.receipt },
  ]);
  const replay = call('session.send', directed, opts);
  if (indexFailed) await expect(replay).rejects.toMatchObject(uncertain);
  else expect(await replay).toMatchObject({ atDispatch: facts, resultDelivery: { note: expect.stringContaining('Current delivery is unverified') } });
  expect(JSON.stringify([history, rows()])).not.toContain('sensitive');
  expect(here).not.toHaveBeenCalled();
  expect(client.session.prompt).toHaveBeenCalledTimes(1);
  expect(register).toHaveBeenCalledTimes(1);
  expect(leadActions.assign).toHaveBeenCalledTimes(1);
});

it('compares the original dispatch facts exactly, including a legacy pending receipt without registration evidence', async () => {
  asLead();
  here.mockResolvedValue({ ...landed, resultDelivery: { status: 'pending', registered: true, note: 'sensitive text' } });
  const answer = await call('session.send', directed, caller('original'));
  const state = { status: 'completed', input: { action: 'session.send', parameters: directed } };
  const original = async data => {
    state.content = [{ type: 'text', text: JSON.stringify({ ok: true, action: 'session.send', data }) }];
    client.session.message.get.mockResolvedValue({ id: 'msg_1', type: 'assistant', content: [{ type: 'tool', name: 'openchamber', id: 'original', state }] });
    return (await read(1, true)).original;
  };
  expect((await original(answer)).receipt).toEqual((await read(1)).receipt);
  for (const changed of [{ direction: 2 }, { atDispatch: { ...answer.atDispatch, registration: 'failed' } }, { resultDelivery: { status: 'pending' } }]) {
    expect((await original({ ...answer, ...changed })).receiptUnavailable).toBe(true);
  }
  const legacy = { sessionId: 'child', promptDispatched: true, assignmentId: landed.assignmentId, resultDelivery: { status: 'pending' } };
  db.run("UPDATE control_operations SET receipt=?, binding=json_remove(binding,'$.leadMark')", [JSON.stringify(legacy)]);
  const before = rows();
  expect((await original(legacy)).receipt).toEqual(legacy);
  expect((await original(answer)).receiptUnavailable).toBe(true);
  expect((await read(1)).receipt).toEqual(legacy);
  expect(await entry.assignmentReceipts(caller('digest'), 3, [assignment()])).toEqual([{ unavailable: 'denied' }]);
  expect(rows()).toEqual(before);
});

it('checks only page targets and rejects ambiguous IDs, stale bindings, peer selectors and remote namesakes independently', async () => {
  asLead();
  const keys = ['a', 'b', 'peer', 'duplicate', 'duplicate', 'broken'].map(id => assignment(id));
  for (const [index, key] of keys.entries()) {
    here.mockResolvedValueOnce({ ...landed, assignmentId: key.assignmentId });
    await call('session.send', directed, caller(`send${index}`));
  }
  db.run("UPDATE control_operations SET binding=json_set(binding,'$.peer','unverified') WHERE number=3");
  db.run("UPDATE control_operations SET binding='{' WHERE number=6");
  const before = rows();
  client.session.list = vi.fn(client.session.list);
  client.session.get = vi.fn(client.session.get);
  const query = items => entry.assignmentReceipts(caller('digest'), 3, items);
  const restricted = { unavailable: 'denied' };
  expect(await query([keys[1], keys[0], keys[2], keys[3], keys[5], assignment('missing'), { ...keys[0], machineId: 'node' }, assignment('a', 'other')])).toMatchObject([
    { operation: 2, receipt: { assignmentId: 'b' } }, { operation: 1, receipt: { assignmentId: 'a' } }, restricted, { unavailable: 'ambiguous' },
    { unavailable: 'unknown' }, { unavailable: 'missing' }, restricted, restricted,
  ]);
  expect(client.session.get.mock.calls.filter(([arg]) => arg.sessionID === 'child').length).toBeLessThanOrEqual(2);
  expect(client.session.list).not.toHaveBeenCalled();
  expect(client.session.message.get).not.toHaveBeenCalled();
  const target = records.get('child');
  for (const change of [{ permissions: denial }, { location: { directory: '/moved' } }, { metadata: { hidden: true } }, { metadata: {} }, { time: { archived: 1 } }]) {
    records.set('child', { ...target, ...change });
    expect(await query([keys[0]])).toEqual([restricted]);
  }
  records.set('child', target);
  records.get('owner').metadata.openchamber.lead.at = 4;
  expect(await entry.assignmentReceipts(caller('digest'), 4, [keys[0]])).toEqual([restricted]);
  await expect(query([])).rejects.toMatchObject(forbidden);
  expect(rows()).toEqual(before);
});

it('authenticates even an empty page and refuses the whole page on caller revocation during a target check', async () => {
  asLead();
  await call('session.send', directed, caller('sent'));
  const opts = caller('digest');
  for (const extra of [{ controlToolAuthorized: false }, { contextMessageId: '' }, { contextCallId: '' }, { contextPoolFence: 'worker' }, { hubCaller: {} }]) {
    await expect(entry.assignmentReceipts({ ...opts, ...extra }, 3, [])).rejects.toMatchObject(forbidden);
  }
  const get = client.session.get;
  client.session.get = input => {
    if (input.sessionID === 'child') records.get('owner').permissions = denial;
    return get(input);
  };
  await expect(entry.assignmentReceipts(opts, 3, [assignment()])).rejects.toMatchObject(forbidden);
  await expect(entry.assignmentReceipts(opts, 3, [])).rejects.toMatchObject(forbidden);
});

it('rechecks a referenced target once per selector and rejects replacement during the final caller check', async () => {
  asLead();
  const opts = caller('digest');
  const grant = await (await prepareSend(boards, send, opts)(true)).grantBoard('child');
  grant.check();
  const member = boards.sessionBinding('child');
  const { ref } = await sessions.withRef('session.create', { ownWork: true }, opts, landed);
  const keys = [assignment('first'), assignment('next')];
  for (const key of keys) {
    here.mockResolvedValueOnce({ ...landed, assignmentId: key.assignmentId });
    await call('session.send', { to: ref, prompt: send.prompt, returnResult: true, direction: 1 }, caller(key.assignmentId));
  }
  const resolveTarget = vi.fn(sessions.resolveTarget);
  const settings = vi.fn(deps.readSettingsFromDiskMigrated);
  const ops = createOperations({ ...deps, resolveTarget, readSettingsFromDiskMigrated: settings });
  try {
    expect(await ops.assignmentReceipts(opts, 3, keys)).toMatchObject([{ operation: 1 }, { operation: 2 }]);
    expect(resolveTarget).toHaveBeenCalledTimes(1);
    settings.mockImplementationOnce(deps.readSettingsFromDiskMigrated).mockImplementationOnce(async () => {
      db.run('UPDATE board_members SET active=0 WHERE id=?', [member.memberId]);
      grantChild(db, member.boardId, 'child');
      return deps.readSettingsFromDiskMigrated();
    });
    expect(await ops.assignmentReceipts(opts, 3, keys)).toEqual([{ unavailable: 'denied' }, { unavailable: 'denied' }]);
    expect(boards.sessionBinding('child').memberId).not.toBe(member.memberId);
  } finally {
    ops.close();
  }
});

it('keeps a silent create, an unconfirmed return and a dispatch without an assignment distinct', async () => {
  asLead();
  const silent = { sessionId: 'child', directory: '/repo', promptDispatched: false };
  here.mockResolvedValueOnce(silent)
    .mockResolvedValueOnce({ ...silent, promptError: 'sensitive error', resultDelivery: { status: 'not-scheduled' } })
    .mockResolvedValueOnce({ ...silent, promptDispatched: true, resultDelivery: { status: 'pending', registered: true } });
  expect((await call('session.create', { ownWork: true }, caller('silent'))).atDispatch).toEqual({
    prompt: 'not-dispatched', registration: 'not-requested', direction: 'not-requested',
  });
  await expect(call('session.send', directed, caller('uncertain'))).rejects.toMatchObject(uncertain);
  expect((await read(2)).receipt.atDispatch).toEqual({ prompt: 'unknown', registration: 'not-scheduled', direction: 'unknown', directionId: 'ui' });
  const fork = await call('session.fork', { ownWork: true, prompt: send.prompt, direction: 1 }, caller('fork'));
  expect(fork.atDispatch).toEqual({ prompt: 'dispatched', registration: 'registered', direction: 'unknown', directionId: 'ui' });
  expect(fork).not.toHaveProperty('direction');
  expect(leadActions.assign).not.toHaveBeenCalled();
  records.get('owner').metadata.openchamber.lead.at = 4;
  await expect(read(3)).rejects.toMatchObject(forbidden);
});

it.each([true, false])('preserves the remote scheduling signal (%s) without opening a local namesake', async scheduled => {
  const remote = vi.fn(async () => ({ ...landed, remoteResultScheduled: scheduled }));
  const machineWork = machineRoute(() => 'abcdef123456', remote);
  entry.close();
  entry = createControlEntry({ ...deps, machineWork });
  client.session.get = vi.fn(client.session.get);
  const result = await call('session.send', send, caller('remote'));
  expect(result.resultDelivery.status).toBe(scheduled ? 'pending' : 'not-scheduled');
  expect(result.resultDelivery.registered).toBe(scheduled ? true : undefined);
  expect(result.atDispatch).toEqual({ prompt: 'dispatched', registration: scheduled ? 'registered' : 'unknown', direction: 'not-requested' });
  await expect(read(1)).rejects.toMatchObject(forbidden);
  expect(client.session.get).not.toHaveBeenCalledWith({ sessionID: 'child' });
  expect(remote).toHaveBeenCalledTimes(1);
});

function worktreeControl(overrides = {}) {
  const worktree = join(dataDir, 'checkout');
  const other = join(dataDir, 'unrelated');
  const root = vi.spyOn(git, 'resolvePrimaryWorktreeRoot').mockResolvedValue({ root: dataDir });
  const sent = vi.fn(async () => ({ id: 'msg_queued' }));
  const control = openControl({
    readSettingsFromDiskMigrated: async () => ({ projects: [{ id: 'project', path: dataDir }, { id: 'other', path: other }] }),
    validateDirectoryPath: async directory => ({ ok: true, directory }),
    resolveWorktreeTopLevel: async () => ({ root: worktree, prefix: '' }),
    createOpenCodeClient: ({ directory }) => ({ ...client, session: { ...client.session, prompt: input => sent(directory, input.sessionID) } }),
    ...overrides,
  });
  return { worktree, other, root, sent, control, target: readyTarget('child', worktree) };
}

it.each(['projectId', 'directory'])('dispatches once in the session worktree when %s names its project and recovers there', async field => {
  const { worktree, other, root, sent, control, target } = worktreeControl();
  const input = { ...send, [field]: field === 'directory' ? dataDir : 'project' };
  const opts = caller('worktree');
  try {
    const result = await control.execute('session.send', input, dataDir, opts);
    expect(result).toMatchObject({ ...landed, directory: worktree });
    expect(sent.mock.calls).toEqual([[worktree, 'child']]);
    const wrong = { ...send, [field]: field === 'directory' ? other : 'other' };
    await expect(control.execute('session.send', wrong, dataDir, caller('wrong'))).rejects.toMatchObject({ statusCode: 400 });
  } finally {
    root.mockRestore();
    control.close();
  }
  restart();
  expect(await read(1)).toMatchObject({ state: 'completed', receipt: { assignmentId: 'msg_queued' } });
  expect(await call('session.send', input, opts)).toMatchObject({ ...landed, directory: worktree });
  target.location.directory = dataDir;
  await expect(read(1)).rejects.toMatchObject(forbidden);
  await expect(call('session.send', input, opts)).rejects.toMatchObject(forbidden);
  expect(sent).toHaveBeenCalledTimes(1);
  expect(here).not.toHaveBeenCalled();
});

it.each(['catalog', 'draft', 'instructions', 'command'])('stops a managed ID send when the worktree changes during %s', async phase => {
  const before = phase === 'catalog' || phase === 'draft';
  const move = () => { records.get('child').location.directory = dataDir; };
  const { control, sent, root, target } = worktreeControl({
    sessionKnowledgeRuntime: { sync: async () => { if (!before) move(); } },
    createSessionGoal: async () => { if (phase === 'draft') move(); return { id: 'draft' }; },
  });
  client.agent.list = async () => {
    if (phase === 'catalog') move();
    return { data: [{ id: 'checkout-only', mode: 'primary', permissions: [] }] };
  };
  client.session.command = vi.fn();
  client.session.synthetic = vi.fn();
  const input = { ...send, projectId: 'project', agent: 'checkout-only', goal: phase === 'draft' || phase === 'instructions', ...(phase === 'command' && { prompt: '/review' }) };
  const attempt = () => control.execute('session.send', input, dataDir, caller('move'));
  try {
    await expect(attempt()).rejects.toMatchObject(before ? { statusCode: 409 } : uncertain);
    expect(target.location.directory).toBe(dataDir);
    await expect(attempt()).rejects.toMatchObject(before ? { code: 'operation_failed' } : uncertain);
    await expect(read(1)).rejects.toMatchObject(forbidden);
    expect(client.session.switchModel).toHaveBeenCalledTimes(before ? 0 : 1);
    expect(client.session.switchAgent).toHaveBeenCalledTimes(before ? 0 : 1);
    expect(client.session.update).not.toHaveBeenCalled();
    expect(client.session.command).not.toHaveBeenCalled();
    expect(sent).not.toHaveBeenCalled();
    expect(client.session.synthetic).not.toHaveBeenCalled();
  } finally {
    root.mockRestore();
    control.close();
  }
});

it.each(['accepted', 'edited', 'moved', 'pending', 'owned', 'takeover', 'adopted', 'origin', 'hub', 'label', 'after prompt'])('guards ID goal ownership across admission: %s', async phase => {
  vi.stubEnv('OPENCHAMBER_DATA_DIR', dataDir);
  const control = openControl();
  const target = readyTarget(['accepted', 'edited', 'moved', 'pending', 'adopted'].includes(phase) ? 'other' : 'child');
  const remote = (hub, hubLabel = 'Desk') => ({ kind: 'operator-child', remoteOwner: { sessionId: 'owner', hub, hubLabel } });
  const previous = { id: 'previous' };
  const assign = fields => { target.metadata = { openchamber: { ...fields, goal: previous } }; };
  assign(['hub', 'label'].includes(phase) ? remote('a') : target.metadata.openchamber);
  vi.spyOn(client.agent, 'list').mockImplementationOnce(async () => {
    if (phase === 'takeover') assign({});
    if (phase === 'adopted') assign(record('other', 'owner').metadata.openchamber);
    if (phase === 'origin' || phase === 'hub') assign(remote('b'));
    return { data: [{ id: 'build', mode: 'primary', permissions: [] }] };
  });
  client.session.inbox.list = async () => phase === 'pending' ? [{ type: 'move' }] : [];
  client.session.synthetic = vi.fn();
  client.session.prompt = vi.fn(async () => {
    expect(target.metadata.openchamber.goal.id).toBe('previous');
    if (phase === 'edited') target.metadata = { openchamber: { goal: { id: 'edited' } } };
    if (phase === 'moved') target.location.directory = '/moved';
    if (phase === 'after prompt') assign({});
    if (phase === 'label') assign(remote('a', 'Renamed'));
    return { id: 'msg_queued' };
  });
  const input = { ...send, sessionId: target.id, agent: 'build', goal: true };
  const accepted = ['accepted', 'owned', 'label'].includes(phase);
  const attempt = () => control.execute('session.send', input, dataDir, caller('goal'));
  try {
    if (['pending', 'takeover', 'adopted', 'origin', 'hub'].includes(phase)) {
      await expect(attempt()).rejects.toMatchObject({ statusCode: 409 });
      await expect(attempt()).rejects.toMatchObject({ code: 'operation_failed' });
      expect(client.session.switchModel).not.toHaveBeenCalled();
      expect(client.session.switchAgent).not.toHaveBeenCalled();
      expect(client.session.prompt).not.toHaveBeenCalled();
      expect(target.metadata.openchamber.goal).toEqual(previous);
    } else {
      const result = await attempt();
      expect(result).toMatchObject({ promptDispatched: true, assignmentId: 'msg_queued' });
      if (accepted) {
        expect(result.goalEnabled).toBe(true);
        expect(target.metadata.openchamber.goal).toMatchObject({ objectiveFile: false, objective: send.prompt });
      } else {
        expect(result.goalEnabled).toBeUndefined();
        expect(result.promptError).toContain('Goal activation could not be confirmed');
      }
    }
    expect(client.session.update).toHaveBeenCalledTimes(accepted ? 1 : 0);
    expect(client.session.synthetic).toHaveBeenCalledTimes(accepted ? 1 : 0);
  } finally {
    control.close();
  }
});

it.each(['before', 'after'])('classifies a managed peer recheck outage %s selection and never retries', async phase => {
  const control = openControl();
  records.get('sibling').agent = records.get('owner').agent = 'caller';
  const target = readyTarget();
  let offline = false;
  client.message.list = async () => { offline = phase === 'before'; return { data: [] }; };
  client.session.switchAgent.mockImplementation(async () => { offline = phase === 'after'; });
  client.agent.get.mockImplementation(async ({ agentID }) => {
    if (offline && agentID === 'build') {
      offline = false;
      throw new Error('sensitive permissions outage');
    }
    return { data: { permissions: [] } };
  });
  const input = { to: { peer: target.title }, prompt: send.prompt };
  const attempt = () => control.execute('session.send', input, dataDir, caller('peer', 'sibling'));
  try {
    await expect(attempt()).rejects.toMatchObject(phase === 'before'
      ? { statusCode: 503, message: 'Could not verify the local session. Try again when OpenCode is available.' } : uncertain);
  } finally {
    control.close();
  }
  restart();
  expect(await read(1, false, 'sibling')).toMatchObject({ state: phase === 'before' ? 'failed' : 'unknown' });
  await expect(call('session.send', input, caller('peer', 'sibling'))).rejects.toMatchObject(phase === 'before' ? { code: 'operation_failed' } : uncertain);
  expect(here).not.toHaveBeenCalled();
  expect(client.session.switchModel).toHaveBeenCalledTimes(phase === 'before' ? 0 : 1);
  expect(client.session.switchAgent).toHaveBeenCalledTimes(phase === 'before' ? 0 : 1);
  expect(client.session.update).not.toHaveBeenCalled();
  expect(client.session.prompt).not.toHaveBeenCalled();
  expect(JSON.stringify(rows())).not.toContain('sensitive');
});

it('keeps the live session location when directory validation resolves an alias', async () => {
  const alias = join(dataDir, 'alias');
  const control = openControl({ validateDirectoryPath: async () => ({ ok: true, directory: dataDir }) });
  readyTarget('child', alias);
  const input = { ...send, directory: dataDir };
  try {
    expect(await control.execute('session.send', input, dataDir, caller('alias'))).toMatchObject({ ...landed, directory: dataDir });
    expect(await read(1)).toMatchObject({ state: 'completed', receipt: { assignmentId: 'msg_queued' } });
    expect(client.session.prompt).toHaveBeenCalledTimes(1);
  } finally {
    control.close();
  }
});

it('keeps a peer lookup outage distinct from a lost prompt acknowledgement through managed control', async () => {
  const control = openControl();
  const target = readyTarget();
  records.set('second', { ...record('second', 'owner'), title: target.title, agent: 'private' });
  const outage = new OpenChamberControlError('sensitive outage', 503);
  client.agent.get.mockImplementation(async ({ agentID }) => {
    if (agentID === 'private') throw outage;
    return { data: { permissions: [] } };
  });
  client.session.prompt = vi.fn().mockRejectedValue(outage);
  const input = { to: { peer: target.title }, prompt: send.prompt };
  const attempt = id => control.execute('session.send', input, dataDir, caller(id, 'sibling'));
  const runtime = createAgentToolRuntime({ crypto, fsPromises, path, instanceDir: dataDir, executeAction: control.execute });
  try {
    await expect(attempt('lookup')).rejects.toMatchObject({ statusCode: 503, message: expect.not.stringMatching(/sensitive|private|child|second/) });
    const response = await runtime.execute({
      tool: 'openchamber', input: { action: 'session.send', ...input }, contextDirectory: dataDir, sessionID: 'sibling', messageID: 'msg_1', callID: 'tool',
    });
    expect(response).toMatchObject({ ok: false, error: { kind: 'runtime', message: 'Could not verify the local session. Try again when OpenCode is available.' } });
    expect(JSON.stringify(response)).not.toMatch(/sensitive|private|child|second|operation_unknown|candidates/);
    expect(client.session.prompt).not.toHaveBeenCalled();
    records.delete('second');
    await expect(attempt('lookup')).rejects.toMatchObject({ code: 'operation_failed' });
    await expect(attempt('prompt')).rejects.toMatchObject(uncertain);
    await expect(attempt('prompt')).rejects.toMatchObject(uncertain);
    expect(client.session.prompt).toHaveBeenCalledTimes(1);
  } finally {
    control.close();
  }
  restart();
  expect(await read(1, false, 'sibling')).toMatchObject({ state: 'failed' });
  expect(await read(2, false, 'sibling')).toMatchObject({ state: 'failed' });
  expect(await read(3, false, 'sibling')).toMatchObject({ state: 'unknown', sessionId: 'child' });
  target.location.directory = '/moved';
  await expect(read(3, false, 'sibling')).rejects.toMatchObject(forbidden);
  expect(JSON.stringify(rows())).not.toContain('sensitive');
});

it('finds the created session after Auto rejects the initial prompt, without creating it again', async () => {
  const control = openControl();
  client.session.create = vi.fn(async input => {
    const created = { ...record('created'), ...input };
    records.set(created.id, created);
    return created;
  });
  client.session.prompt = vi.fn();
  const input = { model: 'openchamber/auto', prompt: send.prompt };
  const opts = caller('create-auto');
  try {
    const attempt = await control.execute('session.create', input, dataDir, opts).catch(error => error);
    expect(client.session.create).toHaveBeenCalledTimes(1);
    expect(attempt).toMatchObject({
      ...uncertain, partial: true, partialAction: 'session-created', sessionId: 'created', directory: dataDir,
    });
  } finally {
    control.close();
  }
  restart();
  expect(await list({ state: 'failed' })).toEqual({ operations: [] });
  expect(await read(1)).toMatchObject({ state: 'unknown', sessionId: 'created', partialAction: 'session-created' });
  await expect(call('session.create', input, opts)).rejects.toMatchObject({ ...uncertain, partial: true, partialAction: 'session-created', sessionId: 'created', directory: dataDir });
  expect(client.session.create).toHaveBeenCalledTimes(1);
  expect(client.session.prompt).not.toHaveBeenCalled();
  expect(here).not.toHaveBeenCalled();
  expect(JSON.stringify(rows())).not.toContain('sensitive');
  expect(JSON.stringify(rows())).not.toContain(JSON.stringify(dataDir).slice(1, -1));
  records.get('created').metadata.hidden = true;
  await expect(read(1)).rejects.toMatchObject(forbidden);
  await expect(call('session.create', input, opts)).rejects.toMatchObject(forbidden);
});

it('retries a transient local target lookup before sending once and keeps the receipt after restart', async () => {
  const control = openControl();
  readyTarget();
  client.session.get = vi.fn(client.session.get).mockRejectedValueOnce(new Error('sensitive connection failure'));
  const opts = caller('transient');
  try {
    expect(await control.execute('session.send', send, dataDir, opts)).toMatchObject({ ...landed, directory: dataDir });
  } finally {
    control.close();
  }
  restart();
  expect((await read(1)).receipt.assignmentId).toBe(landed.assignmentId);
  expect(await call('session.send', send, opts)).toMatchObject({ ...landed, directory: dataDir });
  expect(here).not.toHaveBeenCalled();
  expect(client.session.prompt).toHaveBeenCalledTimes(1);
  records.get('child').metadata = {};
  await expect(read(1)).rejects.toMatchObject(forbidden);
});

it('does not dispatch an unverifiable local target or retry it after the binding failure', async () => {
  const original = client.session.get;
  client.session.get = async () => { throw new Error('sensitive error'); };
  const opts = caller('unavailable');
  await expect(call('session.send', send, opts)).rejects.toMatchObject({ code: 'operation_target_unavailable', message: expect.not.stringContaining('sensitive') });
  client.session.get = async () => records.get('other');
  await expect(call('session.send', send, caller('wrong'))).rejects.toMatchObject({ code: 'operation_target_unavailable' });
  client.session.get = async () => ({ ...records.get('child'), location: {} });
  await expect(call('session.send', send, caller('missing-directory'))).rejects.toMatchObject({ code: 'operation_target_unavailable' });
  client.session.get = vi.fn(original).mockRejectedValueOnce(new OpenChamberControlError('sensitive denial', 403));
  await expect(call('session.send', send, caller('forbidden'))).rejects.toMatchObject({ code: 'operation_target_unavailable' });
  expect(client.session.get).toHaveBeenCalledTimes(1);
  client.session.get = original;
  restart();
  expect((await list({ state: 'failed' })).operations).toHaveLength(4);
  await expect(call('session.send', send, opts)).rejects.toMatchObject({ code: 'operation_failed' });
  expect(here).not.toHaveBeenCalled();
  expect(await call('session.send', send, caller('fresh'))).toEqual(plain);
  expect(here).toHaveBeenCalledTimes(1);
});

it('does not bind partial error data from the machine router to a local session', async () => {
  const partial = { partial: true, partialAction: 'session-created', sessionId: 'other', directory: '/repo' };
  const machineWork = machineRoute(() => null, undefined, async () => { throw new OpenChamberControlError('remote error', 400, partial); });
  entry.close();
  entry = createControlEntry({ ...deps, machineWork });
  const opts = caller('partial-remote');
  const input = { prompt: send.prompt, target: { kind: 'node', node: 'desk' } };
  await expect(call('session.create', input, opts)).rejects.toMatchObject(uncertain);
  restart();
  const detail = await read(1);
  expect(detail.state).toBe('unknown');
  expect(detail).not.toHaveProperty('sessionId');
  expect(detail).not.toHaveProperty('partialAction');
  await expect(call('session.create', input, opts)).rejects.toMatchObject({ ...uncertain, message: expect.not.stringContaining('was created') });
  expect(here).not.toHaveBeenCalled();
});

it('lets the machine router dispatch a remote ID without consulting a local namesake', async () => {
  const remote = vi.fn(async () => ({ ...landed, sessionId: 'remote' }));
  const machineWork = machineRoute(id => id === 'remote' ? 'abcdef123456' : null, remote);
  entry.close();
  entry = createControlEntry({ ...deps, machineWork });
  client.session.get = vi.fn(client.session.get);
  const input = { ...send, sessionId: 'remote' };
  const opts = caller('on-node');
  expect(await call('session.send', input, opts)).toMatchObject({ sessionId: 'remote', directory: '/nodes/abcdef123456/repo' });
  expect(client.session.get).not.toHaveBeenCalledWith({ sessionID: 'remote' });
  restart();
  await expect(call('session.send', input, opts)).rejects.toMatchObject(forbidden);
  expect(remote).toHaveBeenCalledTimes(1);
  expect(here).not.toHaveBeenCalled();
});

it('keeps an unrecognized dispatch receipt uncertain rather than marking it as a validation failure', async () => {
  here.mockResolvedValue({ accepted: true, token: 'sensitive' });
  const opts = caller('no-receipt');
  await expect(call('session.send', send, opts)).rejects.toMatchObject(uncertain);
  restart();
  await expect(call('session.send', send, opts)).rejects.toMatchObject(uncertain);
  expect(await read(1)).toMatchObject({ state: 'unknown', sessionId: 'child' });
  expect(JSON.stringify(rows())).not.toContain('sensitive');
  expect(here).toHaveBeenCalledTimes(1);
});

it('refuses old receipts when a local caller becomes hidden or its target is remote or untrusted', async () => {
  const remote = { ...landed, directory: '/nodes/abcdef123456/repo' };
  here.mockResolvedValueOnce(remote);
  await call('session.create', { ownWork: true }, caller('remote'));
  await expect(call('session.create', { ownWork: true }, caller('remote'))).rejects.toMatchObject(forbidden);
  await expect(read(1, true)).rejects.toMatchObject(forbidden);
  await call('session.send', send, caller('local'));
  records.get('child').location.directory = '/changed';
  await expect(read(2)).rejects.toMatchObject(forbidden);
  records.get('child').location.directory = '/repo';
  client.agent.get.mockRejectedValueOnce(new Error('sensitive policy lookup error'));
  await expect(read(2)).rejects.toMatchObject({ ...forbidden, message: expect.not.stringContaining('sensitive') });
  records.get('owner').metadata.hidden = true;
  await expect(list()).rejects.toMatchObject(forbidden);
  await expect(call('session.send', send, caller('local'))).rejects.toMatchObject(forbidden);
  expect(here).toHaveBeenCalledTimes(2);
});

it('scopes history, paging, failure filters and failed retries to the authenticated caller and allowed actions', async () => {
  await call('session.send', send, caller('a'));
  await expect(call('session.send', { ...send, direction: -1 }, caller('b'))).rejects.toMatchObject({ statusCode: 400 });
  await expect(call('session.send', { ...send, direction: -1 }, caller('b'))).rejects.toMatchObject({ code: 'operation_failed' });
  await call('session.create', { ownWork: true }, caller('c'));
  expect(await list({ filterAction: 'session.send', state: 'failed' })).toEqual({ operations: [
    { operation: 2, action: 'session.send', state: 'failed', started: expect.any(Number) },
  ] });
  expect((await list({ limit: 1 })).before).toBe(3);
  expect((await list({ before: 3 })).operations.map(item => item.operation)).toEqual([2, 1]);
  expect(await list({}, 'other')).toEqual({ operations: [] });
  await expect(read(1, true, 'other')).rejects.toMatchObject({ statusCode: 404 });
  for (const extra of [{ controlToolAuthorized: false }, { contextMessageId: '' }, { contextCallId: '' }, { hubCaller: {} }, { startedByExtension: 'id' }]) {
    await expect(call('operation.list', {}, { ...caller('x'), ...extra })).rejects.toMatchObject(forbidden);
  }
  for (const input of [{ sessionId: 'other' }, { target: { kind: 'local' } }, { filterAction: 'secret.run' }, { limit: 51 }, { before: '3' }]) {
    await expect(list(input)).rejects.toMatchObject({ statusCode: 400 });
  }
  await expect(call('operation.read', { operation: 1, sessionId: 'owner' }, caller('raw'))).rejects.toMatchObject({ statusCode: 400 });
  await expect(call('operation.replay', { operation: 1 }, caller('run'))).rejects.toMatchObject({ statusCode: 400 });
  expect(here).toHaveBeenCalledTimes(2);
  expect(client.session.message.get).not.toHaveBeenCalled();
});

it('matches a nested call only by its ID and never treats the execute script result as its receipt', async () => {
  const nested = (callID, goal) => ({
    tool: 'openchamber', status: 'completed', input: { action: 'session.send', parameters: { ...send, goal } },
    metadata: { openchamber: { callID, action: 'session.send', ok: true } },
  });
  const toolCalls = [nested('one', true), nested('two', false)];
  const envelope = JSON.stringify({ ok: true, action: 'session.send', data: { ...landed, title: 'sensitive result' } });
  const state = { status: 'completed', content: [{ type: 'text', text: envelope }], metadata: { toolCalls } };
  client.session.message.get.mockResolvedValue({ id: 'msg_1', type: 'assistant', content: [{ type: 'tool', name: 'execute', id: 'outer', state }] });
  await call('session.send', { ...send, goal: true }, caller('one'));
  await call('session.send', { ...send, goal: false }, caller('two'));
  await read(2);
  expect(client.session.message.get).not.toHaveBeenCalled();
  const details = await read(2, true);
  expect(client.session.message.get).toHaveBeenCalledWith({ sessionID: 'owner', messageID: 'msg_1' });
  expect(details.original).toEqual({ source: 'execute', redacted: true, request: { action: 'session.send', goal: false, sessionId: 'child' }, receiptUnavailable: true });
  expect(JSON.stringify(details)).not.toContain('sensitive');
  toolCalls.push(nested('two', true));
  expect((await read(2, true)).original.unavailable).toBe('ambiguous-call');
  toolCalls.splice(1);
  expect((await read(2, true)).original.unavailable).toBe('missing-or-truncated-call');
});

it('checks direct receipts against the durable operation and rechecks permission after reading history', async () => {
  const opts = caller('direct');
  const response = { ...landed, title: 'sensitive title', lastAssistantMessage: { text: 'sensitive reply' } };
  here.mockResolvedValue(response);
  const answer = await call('session.send', send, opts);
  const envelope = { ok: true, action: 'session.send', data: answer };
  const state = { status: 'completed', input: { action: 'session.send', ...send }, content: [{ type: 'text', text: JSON.stringify(envelope) }] };
  const message = { id: 'msg_1', type: 'assistant', content: [{ type: 'tool', name: 'openchamber', id: 'direct', state }] };
  client.session.message.get.mockResolvedValue(message);
  const detail = await read(1, true);
  expect(detail.original.receipt).toEqual(detail.receipt);
  expect(detail.original.source).toBe('direct');
  expect(JSON.stringify([detail, rows(), await call('session.send', send, opts)])).not.toContain('sensitive');
  state.content[0].text = JSON.stringify({ ...envelope, data: { ...landed, assignmentId: 'other' } });
  expect((await read(1, true)).original.receiptUnavailable).toBe(true);
  client.session.message.get.mockRejectedValueOnce(new Error('sensitive error'));
  expect((await read(1, true)).original.unavailable).toBe('message');
  client.session.message.get.mockImplementationOnce(async () => {
    records.get('child').permissions = denial;
    return message;
  });
  await expect(read(1, true)).rejects.toMatchObject(forbidden);
  await expect(call('session.send', send, opts)).rejects.toMatchObject(forbidden);
  client.agent.get.mockResolvedValue({ data: { permissions: denial } });
  await expect(list()).rejects.toMatchObject(forbidden);
  enabled = false;
  await expect(call('session.send', send, caller('new'))).rejects.toMatchObject(forbidden);
  expect(here).toHaveBeenCalledTimes(1);
});
