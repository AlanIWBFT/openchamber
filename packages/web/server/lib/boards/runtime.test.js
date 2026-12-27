import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createOpenChamberControlService } from '../openchamber-control/service.js';
import { createSessionMetadataStore } from '../openchamber-sessions/session-metadata-store.js';
import { openOrchestrator } from '../orchestrator/database.js';
import { create, claim, mutate } from '../pools/queue.js';
import { createPoolStore } from '../pools/store.js';
import { resumeWorker } from '../pools/workers.js';
import { createLeadHandover } from '../session-lead/handover.js';
import { createBoards } from './runtime.js';

const owner = 'ses_owner';
const child = (parentID = owner) => ({ metadata: { openchamber: { kind: 'operator-child', parentID } } });
let dir, records, enabled, local, deps, boards, run, boardId, read, prompt;
const close = [];
function connect() {
  const runtime = createBoards(deps);
  close.push(runtime.close);
  const service = createOpenChamberControlService({ boards: runtime, machineWork: { route: () => { throw new Error('Unexpected routing'); } } });
  const call = (session, action, board, id = boardId, options = {}) => service.execute('board.' + action,
    { board, ...(!['create', 'list'].includes(action) && { boardId: id }) }, undefined,
    { contextSessionId: session, boardToolAuthorized: true, ...options });
  return { runtime, call };
}
const grant = (sessionId, id) => run(owner, 'grant', { sessionId }, id);
const topic = (requestId, extra) => ({ channel: 'general', title: 'Timer', body: 'Run 14', requestId, ...extra });
const reply = (replyTo, requestId, extra) => ({ replyTo, body: 'Correction', requestId, ...extra });
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'oc-boards-'));
  enabled = local = true;
  records = new Map(['one', 'two', 'three', 'late'].map(name => [name, child()]));
  prompt = vi.fn(() => { throw new Error('Unexpected session wake'); });
  read = vi.fn(async ({ sessionID }) => ({ id: sessionID, location: { directory: '/repo' }, time: {}, agent: 'build', ...records.get(sessionID) }));
  deps = {
    dataDir: dir, local: () => local, hidden: (_, record) => Boolean(record.metadata?.hidden), runForSession: (_, work) => work(),
    client: () => ({
      session: { get: read, prompt, synthetic: prompt },
      agent: { get: async ({ agentID }) => ({ data: { permissions: agentID === 'off' ? [{ action: 'openchamber', resource: '*', effect: 'deny' }] : [] } }) },
    }),
    readSettingsFromDiskMigrated: async () => ({ agentControlToolEnabled: enabled }),
  };
  ({ runtime: boards, call: run } = connect());
  ({ boardId } = await run(owner, 'create', { title: 'Timer work' }));
});
afterEach(() => {
  for (const release of close.splice(0)) release();
  rmSync(dir, { recursive: true, force: true });
  expect(prompt).not.toHaveBeenCalled();
});

it('discovers an old discussion by activity, pages source evidence, and links replies, quotes and corrections', async () => {
  const { memberId: author } = await grant('one');
  await grant('two');
  await run(owner, 'channel', { channel: 'clock', description: 'Clock sources' });
  expect((await run('two', 'channels')).channels[0]).toMatchObject({ channel: 'clock', description: 'Clock sources' });
  const body = '😀'.repeat(4095) + '计时器 after resume';
  await run('one', 'post', topic('long', { channel: 'clock', body }));
  await run('one', 'post', topic('short'));
  await run('two', 'reply', reply(1, 'correct', { quote: 2, corrects: 1 }));
  await grant('late');
  expect((await run('late', 'inbox')).notices).toEqual([]);
  const hint = await boards.context('late', 'build');
  expect(hint.boards[0].topics.map(t => t.threadId)).toEqual([1, 2]);
  expect(JSON.stringify(hint)).not.toContain('Correction');
  const first = await run('late', 'topics', { limit: 1 });
  expect(first.posts[0]).toMatchObject({ postId: 3, threadId: 1, starter: author, preview: 'Correction' });
  await run('one', 'reply', reply(2, 'bump'));
  expect((await run('late', 'topics', { snapshot: first.snapshot, before: first.before })).posts.map(row => row.postId)).toEqual([2]);
  expect((await run('late', 'topics', { author, channel: 'clock', query: 'resume' })).posts).toHaveLength(1);
  const search = await run('late', 'search', { query: 'correction', limit: 1 });
  expect(search.posts[0].postId).toBe(4);
  expect((await run('late', 'search', { query: 'correction', before: search.before })).posts[0].postId).toBe(3);
  const page = await run('late', 'read', { threadId: 1, limit: 1 });
  expect(page.posts[0].nextOffset).toBe(1200);
  expect((await run('late', 'read', { threadId: 1, after: page.after })).posts[0]).toMatchObject({ replyTo: 1, quote: 2, corrects: 1 });
  const part = (await run('late', 'read', { postId: 1 })).posts[0];
  const tail = (await run('late', 'read', { postId: 1, offset: part.nextOffset })).posts[0];
  expect(part.body + tail.body).toBe(body);
  expect(tail.nextOffset).toBeUndefined();
  expect((await run('one', 'inbox')).notices.map(n => n.postId)).toEqual([3]);
  await expect(run('late', 'reply', reply(999, 'missing'))).rejects.toMatchObject({ statusCode: 400 });
  await expect(run('one', 'post', topic('too-long', { body: 'a'.repeat(32769) }))).rejects.toMatchObject({ statusCode: 400 });
  await expect(run('one', 'search', { limit: 500 })).rejects.toMatchObject({ statusCode: 400 });
});

it('persists idempotency and exact batches across two writers, an unobserved response, browsing and restart', async () => {
  const { memberId } = await grant('two');
  await grant('one');
  const other = connect();
  await run('two', 'subscribe', { channel: 'general' });
  const post = topic('same', { mentions: [memberId, memberId] });
  const copies = await Promise.all([run('one', 'post', post), other.call('one', 'post', post)]);
  expect(copies).toEqual([{ postId: 1, threadId: 1 }, { postId: 1, threadId: 1 }]);
  await expect(run('one', 'post', { ...post, body: 'different' })).rejects.toMatchObject({ statusCode: 409 });
  await run('one', 'reply', reply(1, 'no-channel'));
  const batch = await run('two', 'inbox');
  expect(batch.notices).toHaveLength(1);
  expect(batch.notices[0]).toMatchObject({ postId: 1, mention: 1 });
  await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? run : other.call)('one', 'post', topic('next-' + i))));
  await run('two', 'topics');
  await run('two', 'read', { threadId: 1 });
  expect((await boards.context('two', 'build')).boards[0].pending).toHaveLength(3);
  boards.close();
  other.runtime.close();
  ({ call: run, runtime: boards } = connect());
  expect(await run('two', 'inbox')).toEqual(batch);
  expect(await run('one', 'post', post)).toEqual(copies[0]);
  const next = await run('two', 'inbox', { ack: batch.batchId });
  expect(next.notices.map(n => n.postId)).toEqual([3, 4, 5, 6, 7, 8, 9, 10]);
  expect(await run('two', 'inbox', { ack: batch.batchId })).toEqual(next);
  const last = await run('two', 'inbox', { ack: next.batchId });
  expect(last.notices.map(n => n.postId)).toEqual([11, 12]);
  expect((await run('two', 'inbox', { ack: last.batchId })).notices).toHaveLength(0);
});

it('keeps the whole batch and unbatched notices after unfollow, honors later mentions and never backfills', async () => {
  const { memberId } = await grant('two');
  await grant('one');
  await run('one', 'post', topic('root'));
  await run('two', 'subscribe', { threadId: 1 });
  await run('one', 'reply', reply(1, 'mention', { mentions: [memberId] }));
  await run('one', 'reply', reply(1, 'follow'));
  const first = await run('two', 'inbox');
  expect(first.notices).toHaveLength(2);
  await run('one', 'reply', reply(1, 'unbatched'));
  await run('two', 'unsubscribe', { threadId: 1 });
  await run('two', 'reply', reply(1, 'self'));
  await run('one', 'reply', reply(5, 'quiet'));
  await run('one', 'reply', reply(1, 'explicit', { mentions: [memberId] }));
  await run('two', 'subscribe', { threadId: 1 });
  expect(await run('two', 'inbox')).toEqual(first);
  await run('one', 'reply', reply(1, 'new'));
  expect((await run('two', 'inbox', { ack: first.batchId })).notices.map(n => n.postId)).toEqual([4, 7, 8]);
  await expect(run(owner, 'subscribe', { channel: 'general', sessionId: 'two' })).rejects.toMatchObject({ statusCode: 400 });
});

const lead = 'ses_lead';
function handover(synthetic = async () => ({})) {
  records.set(lead, { metadata: { openchamber: { lead: { at: 1 } } } });
  const update = async ({ sessionID, ...patch }) => records.set(sessionID, { ...records.get(sessionID), ...patch });
  const store = createSessionMetadataStore({
    dataDir: dir,
    openCode: {
      read: async id => records.get(id)?.metadata ?? {},
      write: (sessionID, metadata) => update({ sessionID, metadata }),
    },
    onMetadataWritten: boards.changed,
  });
  deps.runForSession = store.runForSession;
  const runtime = createLeadHandover({
    resolveSessionDirectory: async () => '/repo', readSessionMetadata: store.get,
    updateMetadata: (id, decide, directory) => store.updateSessionMetadata(id, decide, { directory }),
    openCode: () => ({ session: { get: read, update, synthetic }, message: { list: async () => ({ data: [] }) } }),
    isBusy: async () => false, registerResult: async () => ({ id: 'dispatch' }), createError: message => new Error(message),
  });
  return {
    adopt: () => runtime.handOver(owner, lead),
    release: () => store.setSessionMetadata(owner, { openchamber: { kind: null, parentID: null } }),
  };
}

it('preserves owner and child subscriptions and batches when the Lead wake fails and handover rolls back', async () => {
  await grant('one');
  for (const id of [owner, 'one']) await run(id, 'subscribe', { channel: 'general' });
  await run('one', 'post', topic('first'));
  await run(owner, 'post', topic('second'));
  const before = await run(owner, 'list');
  const mine = await run(owner, 'inbox');
  const theirs = await run('one', 'inbox');
  const { adopt } = handover(async () => { throw new Error('Wake failed'); });
  await expect(adopt()).rejects.toThrow('Wake failed');
  expect(await run(owner, 'list')).toEqual(before);
  expect(await run(owner, 'inbox')).toEqual(mine);
  expect(await run('one', 'inbox')).toEqual(theirs);
  await run('one', 'post', topic('third'));
  await run(owner, 'post', topic('fourth'));
  expect((await run(owner, 'inbox', { ack: mine.batchId })).notices.map(n => n.postId)).toEqual([3]);
  expect((await run('one', 'inbox', { ack: theirs.batchId })).notices.map(n => n.postId)).toEqual([4]);
});

it('withholds a pending directory if the owner became a child during the permission check', async () => {
  const { adopt } = handover();
  await grant('one');
  await run('one', 'post', topic('private'));
  const wait = Promise.withResolvers();
  const original = await read({ sessionID: owner });
  read.mockImplementationOnce(async () => { await wait.promise; return original; });
  const pending = boards.context(owner, 'build');
  await adopt();
  wait.resolve();
  await expect(pending).rejects.toMatchObject({ statusCode: 403 });
});

it('pages only boards of the active identity across Lead handover, takeover and a second handover', async () => {
  const { adopt, release } = handover();
  await grant('one');
  await run(owner, 'subscribe', { channel: 'general' });
  await run('one', 'post', topic('private'));
  const batch = await run(owner, 'inbox');
  const ids = [boardId];
  for (let i = 0; i < 21; i++) ids.push((await run(owner, 'create', { title: `Private ${i}` })).boardId);
  const { boardId: shared } = await run(lead, 'create', { title: 'Shared' });
  await adopt();
  await expect(run(owner, 'inbox')).rejects.toMatchObject({ statusCode: 403 });
  await expect(run('one', 'topics')).rejects.toMatchObject({ statusCode: 403 });
  await expect(run(lead, 'topics')).rejects.toMatchObject({ statusCode: 403 });
  const join = () => run(lead, 'grant', { sessionId: owner }, shared);
  const { memberId } = await join();
  await run(owner, 'subscribe', { channel: 'general' }, shared);
  await run(lead, 'post', topic('shared'), shared);
  expect(await run(owner, 'list')).toEqual({ boards: [{ boardId: shared, memberId, title: 'Shared', newest: 1, owner: false }] });
  expect(await run(owner, 'list', { after: shared })).toEqual({ boards: [] });
  expect(await boards.context(owner, 'build')).toMatchObject({ more: false, boards: [{ boardId: shared, pending: [{ postId: 1 }] }] });
  await release();
  const first = await run(owner, 'list');
  expect(first.boards).toHaveLength(20);
  const last = await run(owner, 'list', { after: first.after });
  expect(last.after).toBeUndefined();
  expect([...first.boards, ...last.boards].map(b => b.boardId)).toEqual(ids.sort());
  expect(await run(owner, 'inbox')).toEqual(batch);
  expect((await run('one', 'topics')).posts).toHaveLength(1);
  await expect(run(owner, 'inbox', {}, shared)).rejects.toMatchObject({ statusCode: 403 });
  await adopt();
  expect(await run(owner, 'list')).toEqual({ boards: [] });
  expect(await boards.context(owner, 'build')).toBeUndefined();
  expect((await join()).memberId).not.toBe(memberId);
  expect((await run(owner, 'inbox', {}, shared)).notices).toEqual([]);
  expect((await run(owner, 'channels', {}, shared)).channels[0].following).toBe(0);
});

it.each(['close', 'archive', 'delete'])('does not restore a retired board after takeover: %s', async reason => {
  const { adopt, release } = handover();
  if (reason === 'close') await run(owner, 'close');
  await adopt();
  if (reason !== 'close') boards.retire(owner, reason === 'delete');
  await release();
  expect((await run(owner, 'list')).boards).toEqual([]);
  await expect(run(owner, 'topics')).rejects.toMatchObject({ statusCode: 403 });
});

it('isolates boards, rejects inherited, remote, hidden and transferred identities, and fences pending grants on revocation', async () => {
  const { boardId: other } = await run(owner, 'create', { title: 'Independent' });
  const { memberId } = await grant('one');
  await grant('two', other);
  await run('one', 'post', topic('here', { body: 'Secret' }));
  await run('two', 'post', topic('here', { body: 'Different' }), other);
  expect((await run('two', 'topics', {}, other)).posts[0].preview).toBe('Different');
  expect((await run('two', 'list')).boards.map(b => b.boardId)).toEqual([other]);
  expect(await boards.context('three', 'build')).toBeUndefined();
  await expect(run('two', 'search', { query: 'Secret' })).rejects.toMatchObject({ statusCode: 403 });
  await expect(run('two', 'post', topic('cross', { mentions: [memberId] }), other)).rejects.toMatchObject({ statusCode: 403 });
  await expect(run('one', 'grant', { sessionId: 'three' })).rejects.toMatchObject({ statusCode: 403 });
  await expect(run('one', 'create', { title: 'Side' })).rejects.toMatchObject({ statusCode: 403 });
  for (const record of [{ ...child(), parentID: owner }, child('elsewhere'), { ...child(), time: { archived: 1 } },
    { ...child(), location: { directory: '/spaces/aaaaaaaaaaaa/project' } }, { ...child(), location: { directory: '/nodes/aaaaaaaaaaaa/project' } },
    { agent: 'openchamber-private-review', ...child() },
    { metadata: { ...child().metadata, hidden: true } }, { metadata: { openchamber: { ...child().metadata.openchamber, remoteOwner: {} } } }]) {
    records.set('three', record);
    await expect(grant('three')).rejects.toMatchObject({ statusCode: 403 });
  }
  await run(owner, 'post', topic('pending', { mentions: [memberId] }));
  for (const options of [{ hubCaller: {} }, { startedByExtension: 'ext' }, { boardToolAuthorized: false }]) {
    await expect(run(owner, 'topics', {}, boardId, options)).rejects.toMatchObject({ statusCode: 403 });
  }
  enabled = false;
  await expect(boards.context('one', 'build')).rejects.toMatchObject({ statusCode: 403 });
  enabled = true;
  local = false;
  await expect(run('one', 'inbox')).rejects.toMatchObject({ statusCode: 403 });
  local = true;
  await expect(boards.context('one', 'off')).rejects.toMatchObject({ statusCode: 403 });
  records.set('one', child('third-party'));
  await expect(run('one', 'inbox')).rejects.toMatchObject({ statusCode: 403 });
  boards.changed('one', child().metadata, records.get('one').metadata);
  records.set('one', child());
  expect(await boards.context('one', 'build')).toBeUndefined();
  await expect(grant('one', other)).rejects.toMatchObject({ statusCode: 400 });
  const again = await grant('one');
  expect(again.memberId).not.toBe(memberId);
  expect((await run('one', 'inbox')).notices).toEqual([]);
  await run(owner, 'revoke', { sessionId: 'one' });
  await expect(run('one', 'read', { postId: 1 })).rejects.toMatchObject({ statusCode: 403 });
  await run(owner, 'close', {}, other);
  expect(await boards.context('two', 'build')).toBeUndefined();
  boards.retire(owner, true);
  const db = openOrchestrator(dir);
  close.push(() => db.close());
  for (const table of ['boards', 'board_posts', 'board_pending', 'board_members', 'board_subscriptions']) {
    expect(db.all(`SELECT * FROM ${table}`)).toEqual([]);
  }
});

it('rejects in-flight reads and writes after grant replacement and rolls back failed notice writes', async () => {
  const { memberId } = await grant('one');
  const wait = Promise.withResolvers();
  read.mockImplementationOnce(async () => { await wait.promise; return { ...child(), id: 'one', location: { directory: '/repo' }, agent: 'build' }; });
  const pending = boards.context('one', 'build');
  await run(owner, 'revoke', { sessionId: 'one' });
  await grant('one');
  wait.resolve();
  await expect(pending).rejects.toMatchObject({ statusCode: 403 });
  await expect(run(owner, 'post', topic('stale', { mentions: [memberId] }))).rejects.toMatchObject({ statusCode: 403 });
  await run('one', 'subscribe', { channel: 'general' });
  const db = openOrchestrator(dir);
  close.push(() => db.close());
  db.exec("CREATE TRIGGER refuse BEFORE INSERT ON board_pending BEGIN SELECT RAISE(ABORT,'no space'); END");
  await expect(run(owner, 'post', topic('retry'))).rejects.toThrow(/no space/);
  db.exec('DROP TRIGGER refuse');
  expect((await run(owner, 'topics')).posts).toEqual([]);
  expect(await run(owner, 'post', topic('retry'))).toEqual({ postId: 1, threadId: 1 });
  expect((await run('one', 'inbox')).notices).toHaveLength(1);
});

it('enables a board on existing claims before admission and excludes checks, standby, remote and retired attempts', async () => {
  const store = createPoolStore(dir);
  close.push(store.close);
  const pool = create(owner, '/repo', { goal: 'Clock', approvedModels: ['a/b'], tasks: [{ key: 'left', brief: 'Check' }] });
  const task = claim(pool, new Map());
  const link = { kind: 'workflow-agent', parentID: owner, poolId: pool.poolId, poolFence: task.attempt.fence };
  records.set('worker', { metadata: { openchamber: link } });
  task.attempt.sessionId = 'worker';
  const save = () => store.transaction(write => write(pool));
  save();
  expect(await boards.context('worker', 'build')).toBeUndefined();
  mutate(pool, 'squad.configure', { board: true });
  save();
  expect(task.attempt.admitted).toBe(false);
  expect((await boards.context('worker', 'build')).boards[0].boardId).toBe(pool.boardId);
  const call = (action, board) => run('worker', action, board, pool.boardId, { contextPoolFence: link.poolFence });
  expect((await call('list')).boards.map(board => board.boardId)).toEqual([pool.boardId]);
  expect(await call('list', { after: pool.boardId })).toEqual({ boards: [] });
  await call('subscribe', { channel: 'general' });
  await run(owner, 'post', topic('old'), pool.boardId);
  const batch = await call('inbox');
  expect(batch.notices).toHaveLength(1);
  boards.retire('worker');
  save();
  expect(await boards.context('worker', 'build')).toBeUndefined();
  for (const extra of [{ verifies: 'right' }, { legacyVerify: true }, { replyTo: 'prior' }, { placed: { nodeId: 'remote', name: 'remote', directory: '/repo' } }, {}]) {
    const fence = randomUUID();
    Object.assign(task, { verifies: extra.verifies, legacyVerify: extra.legacyVerify, replyTo: extra.replyTo });
    Object.assign(task.attempt, { fence, placed: extra.placed });
    task.attempts++;
    save();
    if (!Object.keys(extra).length) await expect(call('inbox')).rejects.toMatchObject({ statusCode: 403 });
    link.poolFence = fence;
    if (Object.keys(extra).length) expect(await boards.context('worker', 'build')).toBeUndefined();
    else expect((await call('inbox', { ack: batch.batchId })).notices).toEqual([]);
  }
  const profile = task.attempt.profile;
  pool.bindings = [{ name: '@left', model: profile.model, target: profile.target, sessionId: 'worker', idleId: 'idle' }];
  for (const flag of [{ verifies: 'right' }, { legacyVerify: true }]) {
    expect(resumeWorker(pool, { ...task, continueAfterQuestion: true, ...flag }, profile).sessionId).toBeUndefined();
  }
  mutate(pool, 'squad.stop');
  save();
  expect(await boards.context('worker', 'build')).toBeUndefined();
  const db = openOrchestrator(dir);
  close.push(() => db.close());
  db.run('DELETE FROM pools WHERE id=?', [pool.poolId]);
  expect(db.all('SELECT * FROM board_posts WHERE board=?', [pool.boardId])).toEqual([]);
});
