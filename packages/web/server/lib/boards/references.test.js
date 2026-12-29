import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createOpenChamberControlService } from '../openchamber-control/service.js';
import { openOrchestrator } from '../orchestrator/database.js';
import { createBoards } from './runtime.js';

const owner = 'ses_owner';
const one = 'ses_one';
const two = 'ses_two';
const topic = { title: 'Clock', body: 'Local time' };
const managed = (contextSessionId = owner, contextCallId = randomUUID()) => ({
  contextSessionId, contextCallId, contextMessageId: 'msg_execute', controlToolAuthorized: true, boardToolAuthorized: true,
});
let dir, db, runtime, records, get, enabled, boardId;
const runtimes = [];
function connect() {
  const boards = createBoards({
    dataDir: dir, local: () => true, hidden: (_, record) => Boolean(record.hidden),
    runForSession: (_, run) => run(),
    readSettingsFromDiskMigrated: async () => ({ agentControlToolEnabled: enabled }),
    client: () => ({ session: { get }, agent: { get: async () => ({ data: { permissions: [] } }) } }),
  });
  runtimes.push(boards);
  return boards;
}
const call = async (action, input = {}, options = managed(), boards = runtime) => (await boards.prepare(`board.${action}`, input, options)).result;
const grant = (sessionId, id = boardId) => call('grant', { sessionId, boardId: id });
const revoke = (sessionId, id = boardId) => call('revoke', { sessionId, boardId: id });
const child = parentID => ({ metadata: { openchamber: { kind: 'operator-child', parentID } } });

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'oc-board-refs-'));
  enabled = true;
  records = new Map([[one, child(owner)], [two, child(owner)]]);
  get = vi.fn(async ({ sessionID: id }) => ({ id, location: { directory: '/repo' }, time: {}, agent: 'build', ...records.get(id) }));
  db = openOrchestrator(dir);
  runtime = connect();
  ({ boardId } = await call('create', { title: 'Work' }));
});
afterEach(() => {
  for (const boards of runtimes.splice(0)) boards.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

it('keeps one managed post per nested call across writers, restart, lost responses and an explicit retry', async () => {
  const first = managed();
  const other = connect();
  const [result, copy] = await Promise.all([call('post', topic, first), call('post', topic, first, other)]);
  expect(copy).toEqual(result);
  expect(result).toMatchObject({ boardId, postId: 1, threadId: 1, memberId: expect.any(String) });
  expect(await call('post', topic)).toMatchObject({ postId: 2 });
  expect(await call('post', topic, { ...first, contextMessageId: 'msg_other' })).toMatchObject({ postId: 3 });
  expect(await call('reply', { replyTo: 1, body: 'Yes' })).toMatchObject({ postId: 4, threadId: 1 });
  other.close();
  runtime.close();
  runtime = connect();
  expect(await runtime.lookupPostReceipt(first)).toEqual(result);
  expect(await call('post', topic, first)).toEqual(result);
  await expect(call('post', { ...topic, body: 'Changed' }, first)).rejects.toMatchObject({ statusCode: 409 });
  const legacy = { boardId, board: { ...topic, requestId: 'retry', channel: 'general' } };
  const explicit = await call('post', legacy, { boardToolAuthorized: true, contextSessionId: owner });
  expect(explicit).toEqual({ boardId, postId: 5, threadId: 5 });
  const again = managed();
  expect(await call('post', { ...topic, requestId: 'retry' }, again)).toMatchObject(explicit);
  expect(await runtime.lookupPostReceipt(again)).toMatchObject(explicit);
  await expect(call('post', { ...topic, requestId: 'retry', title: 'Other' })).rejects.toMatchObject({ statusCode: 409 });
  const posts = (await call('search')).posts;
  expect(posts).toHaveLength(5);
  expect(posts.every(post => post.channel === 'general')).toBe(true);
});

it('refuses missing trusted identity, conflicting forms, invalid selectors and inferred writes on ambiguous boards', async () => {
  for (const extra of [{ contextMessageId: '' }, { contextCallId: '' }, { controlToolAuthorized: false }, { startedByExtension: 'ext' }, { hubCaller: {} }]) {
    await expect(call('post', topic, { ...managed(), ...extra })).rejects.toThrow();
  }
  await expect(call('post', { ...topic, board: { title: 'Wrong' } })).rejects.toMatchObject({ statusCode: 400 });
  await expect(call('post', { ...topic, boardId: '' })).rejects.toMatchObject({ statusCode: 400 });
  await expect(call('reply', { replyTo: 1, board: { replyTo: 2, body: 'x' } })).rejects.toMatchObject({ statusCode: 400 });
  await expect(call('close', {}, { boardToolAuthorized: true, contextSessionId: owner })).rejects.toThrow(/boardId/);
  await grant(one);
  const participant = (await call('members')).members.find(row => row.sessionId === one);
  const another = await call('create', { title: 'Second' });
  await expect(call('post', { ...topic, ...another, mentions: [participant.member] })).rejects.toMatchObject({ statusCode: 400 });
  await expect(call('post', { ...topic, ...another, mentions: [participant.memberId] })).rejects.toMatchObject({ statusCode: 403 });
  for (const [action, fields] of [['post', topic], ['grant', { sessionId: two }], ['revoke', { sessionId: one }], ['close'], ['topics'], ['inbox']]) {
    await expect(call(action, fields)).rejects.toMatchObject({ code: 'ambiguous_target' });
  }
  expect(await call('post', topic, managed(one))).toMatchObject({ boardId });
  expect(await call('topics', { boardId: another.boardId })).toMatchObject({ posts: [] });
  await expect(runtime.resolvePostAuthor(managed(), 1)).rejects.toThrow(/boardId/);
  expect(await runtime.resolvePostAuthor(managed(), 1, boardId)).toMatchObject({ sessionId: one });
});

it('pins a call to its member even if a notice fails, a grant is replaced or only a different board survives', async () => {
  const first = managed(one);
  await grant(one);
  await call('subscribe', { channel: 'general' });
  db.exec("CREATE TRIGGER fail BEFORE INSERT ON board_pending BEGIN SELECT RAISE(ABORT,'no space'); END");
  await expect(call('post', topic, first)).rejects.toThrow(/no space/);
  expect(await runtime.lookupPostReceipt(first)).toBeUndefined();
  expect((await call('topics')).posts).toEqual([]);
  expect(db.all('SELECT DISTINCT newest FROM board_post_ranges')).toEqual([{ newest: 0 }]);
  db.exec('DROP TRIGGER fail');
  await revoke(one);
  await grant(one);
  await expect(call('post', topic, first)).rejects.toMatchObject({ statusCode: 403 });
  const original = managed();
  await call('post', topic, original);
  await call('close');
  await call('create', { title: 'Replacement' });
  await expect(call('post', topic, original)).rejects.toMatchObject({ statusCode: 403 });
  await expect(runtime.lookupPostReceipt(original)).rejects.toMatchObject({ statusCode: 403 });
  expect((await call('topics')).posts).toEqual([]);
});

it('does not replay a grant or revoke against a later membership or close a replacement board', async () => {
  const add = managed();
  const remove = managed();
  const close = managed();
  await call('grant', { sessionId: one }, add);
  await call('revoke', { sessionId: one }, remove);
  await expect(call('grant', { sessionId: one }, add)).rejects.toMatchObject({ statusCode: 409 });
  expect(runtime.sessionBinding(one)).toBe('retired');
  const replacement = await grant(one);
  await expect(call('revoke', { sessionId: one }, remove)).rejects.toMatchObject({ statusCode: 409 });
  expect(runtime.sessionBinding(one)).toEqual({ owner, boardId, memberId: replacement.memberId });
  await call('close', {}, close);
  await call('create', { title: 'Other' });
  await expect(call('close', {}, close)).rejects.toMatchObject({ statusCode: 409 });
  expect((await call('list')).boards).toHaveLength(1);
});

const collision = { code: 'ambiguous_target', statusCode: 400 };

it('keeps old post numbers out of a replacement board and its author dispatch after restart', async () => {
  await grant(one);
  await call('post', topic, managed(one));
  const send = vi.fn(async sessionId => ({ sessionId, directory: '/repo', promptDispatched: true }));
  const open = () => createOpenChamberControlService({
    boards: runtime, dataDir: dir, readSettingsFromDiskMigrated: async () => ({ agentControlToolEnabled: true }),
    buildOpenCodeUrl: () => 'http://opencode.test/', getOpenCodeAuthHeaders: () => ({}),
    createClient: () => ({ session: { get, active: async () => ({}) }, agent: { get: async () => ({ data: { permissions: [] } }) } }),
    sessionService: { send },
  });
  let service = open();
  const dispatch = (extra = {}, options = managed()) => service.execute('session.send',
    { to: { authorOf: 1 }, prompt: 'Check the evidence', returnResult: false, ...extra }, '/repo', options);
  const first = managed();
  try {
    expect(await dispatch({}, first)).toMatchObject({ sessionId: one });
    await call('close');
    const replacement = await call('create', { title: 'Other' });
    await grant(two, replacement.boardId);
    await call('post', topic, managed(two));
    service.close();
    runtime.close();
    runtime = connect();
    service = open();
    await expect(dispatch({}, first)).rejects.toMatchObject({ statusCode: 403 });
    await expect(dispatch({ boardId })).rejects.toMatchObject({ statusCode: 403 });
    await expect(dispatch()).rejects.toMatchObject(collision);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await dispatch(replacement)).toMatchObject({ sessionId: two });
    const later = await call('post', topic, managed(two));
    expect(await dispatch({ to: { authorOf: later.postId } })).toMatchObject({ sessionId: two });
    const conflicting = [
      ['read', { postId: 1 }], ['read', { threadId: 1 }], ['subscribe', { threadId: 1 }], ['unsubscribe', { threadId: 1 }],
      ['reply', { replyTo: 1, body: 'Old' }], ['post', { ...topic, quote: 1 }], ['post', { ...topic, corrects: 1 }],
      ['reply', { replyTo: 2, quote: 1, body: 'Old' }], ['reply', { replyTo: 2, corrects: 1, body: 'Old' }],
    ];
    const state = () => ['board_calls', 'board_posts', 'board_subscriptions', 'board_pending', 'board_topics', 'boards']
      .map(table => db.all(`SELECT * FROM ${table} ORDER BY rowid`));
    const before = state();
    for (const [action, fields] of conflicting) {
      for (const input of [fields, { board: fields }]) await expect(call(action, input)).rejects.toMatchObject(collision);
    }
    await expect(call('reply', { replyTo: 2, board: { quote: 1, body: 'Mixed' } })).rejects.toMatchObject(collision);
    expect(state()).toEqual(before);
    expect(await call('read', { postId: 1, ...replacement })).toMatchObject({ posts: [{ sessionId: two }] });
    expect(await call('reply', { ...replacement, board: { replyTo: 1, body: 'New' } })).toMatchObject({ ...replacement, threadId: 1 });
    expect(await call('subscribe', { threadId: 2 })).toEqual({ threadId: 2, enabled: true });
    expect(await call('post', { ...topic, corrects: 2 })).toMatchObject(replacement);
    expect(await call('post', topic)).toMatchObject(replacement);
    expect(await call('read', { postId: 1 }, managed(two))).toMatchObject({ posts: [{ sessionId: two }] });
  } finally { service.close(); }
});

it.each(['revoke', 'handover'])('freezes a former child’s range at %s through subsequent posts, closure and deletion', async reason => {
  await call('post', topic);
  await grant(one);
  if (reason === 'revoke') await revoke(one);
  else runtime.changed(one, child(owner).metadata, {});
  records.set(one, {});
  await call('create', { title: 'My board' }, managed(one));
  await call('post', topic, managed(one));
  await call('post', topic, managed(one));
  const check = async () => {
    await expect(call('read', { postId: 1 }, managed(one))).rejects.toMatchObject(collision);
    expect(await call('read', { postId: 2 }, managed(one))).toMatchObject({ posts: [{ sessionId: one }] });
  };
  await check();
  await call('post', topic);
  await check();
  await call('close');
  runtime.retire(owner, true);
  runtime.close();
  runtime = connect();
  await check();
});

it('includes intervening history on regrant without treating that same board as a conflict', async () => {
  await grant(one);
  await call('post', topic);
  await revoke(one);
  await call('post', topic);
  await grant(one);
  expect(await call('read', { postId: 2 }, managed(one))).toMatchObject({ posts: [{ sessionId: owner }] });
  runtime.retire(owner, true);
  records.set(one, {});
  await call('create', { title: 'New' }, managed(one));
  await call('post', topic, managed(one));
  await call('post', topic, managed(one));
  await expect(call('reply', { replyTo: 2, body: 'Old' }, managed(one))).rejects.toMatchObject(collision);
});

it('recovers bounded v11 ranges and treats missing retirement cutoffs as unknown', async () => {
  const orphan = 'ses_orphan';
  const closed = 'ses_closed';
  await call('post', topic);
  await grant(one);
  await grant(two);
  await revoke(one);
  await call('create', { title: 'Old' }, managed(closed));
  await call('post', topic, managed(closed));
  await call('close', {}, managed(closed));
  runtime.close();
  db.run('INSERT INTO board_children VALUES(?,?)', [orphan, 'removed']);
  db.exec(`DROP INDEX lead_assignment_direction; DROP INDEX lead_fact_assignment;
    DROP TRIGGER board_range_grant; DROP TRIGGER board_range_post; DROP TABLE board_post_ranges;
    DROP TABLE local_refs; DROP TABLE board_calls; DROP TABLE control_operations; PRAGMA user_version=11;
    CREATE TABLE control_operations(unsupported TEXT)`);
  expect(() => openOrchestrator(dir)).toThrow(/control_operations/);
  expect(db.get('PRAGMA user_version').user_version).toBe(11);
  expect(db.all("SELECT name FROM sqlite_master WHERE name IN ('board_post_ranges','board_range_grant','board_range_post')")).toEqual([]);
  db.exec('DROP TABLE control_operations');
  db.close();
  db = openOrchestrator(dir);
  expect(db.get('PRAGMA user_version').user_version).toBe(12);
  runtime = connect();
  await call('close');
  for (const session of [owner, two, closed, one, orphan]) {
    records.set(session, {});
    const act = (action, fields) => call(action, fields, managed(session));
    const replacement = await act('create', { title: 'Current' });
    await act('post', topic);
    await act('post', topic);
    await expect(act('read', { postId: 1 })).rejects.toMatchObject(collision);
    expect(await act('read', { ...replacement, postId: 1 })).toMatchObject({ posts: [{ sessionId: session }] });
    const second = act('read', { postId: 2 });
    if (session === one || session === orphan) await expect(second).rejects.toMatchObject(collision);
    else expect(await second).toMatchObject({ posts: [{ sessionId: session }] });
  }
});

it('rechecks historical collisions when another writer opens and closes a board during authorization', async () => {
  await grant(one);
  await call('post', topic, managed(one));
  const contact = await runtime.resolvePostAuthor(managed(), 1);
  const other = connect();
  const entered = Promise.withResolvers();
  const wait = Promise.withResolvers();
  const target = await get({ sessionID: one });
  const caller = await get({ sessionID: owner });
  get.mockResolvedValueOnce(caller).mockImplementationOnce(async () => {
    entered.resolve();
    await wait.promise;
    return target;
  });
  const pending = call('reply', { replyTo: 1, body: 'Pending', mentions: [contact.memberId] });
  await entered.promise;
  const temporary = await call('create', { title: 'Temporary' }, managed(), other);
  await call('post', { ...temporary, ...topic }, managed(), other);
  await call('close', temporary, managed(), other);
  wait.resolve();
  await expect(pending).rejects.toMatchObject(collision);
  await expect(contact.recheck()).rejects.toMatchObject(collision);
  expect((await call('search')).posts).toHaveLength(1);
  expect((await call('inbox', {}, managed(one))).notices).toEqual([]);
});

it('rechecks selection and target membership while an authorization is in flight', async () => {
  await grant(one);
  const delayed = async () => {
    const wait = Promise.withResolvers();
    const record = await get({ sessionID: owner });
    get.mockImplementationOnce(async () => { await wait.promise; return record; });
    return wait;
  };
  const first = await delayed();
  const pending = call('revoke', { sessionId: one });
  await revoke(one);
  const replacement = await grant(one);
  first.resolve();
  await expect(pending).rejects.toMatchObject({ statusCode: 403 });
  expect(runtime.sessionBinding(one)).toMatchObject(replacement);
  const second = await delayed();
  const close = call('close');
  await call('create', { title: 'Concurrent' });
  second.resolve();
  await expect(close).rejects.toMatchObject({ code: 'ambiguous_target' });
  expect((await call('list')).boards).toHaveLength(2);
});

it('keeps member numbers stable and refuses stale mentions, changed authors and unauthorized recovery', async () => {
  const original = await grant(one);
  const member = async id => (await call('members')).members.find(row => row.sessionId === id).member;
  const ref = await member(one);
  await grant(two);
  runtime.close();
  runtime = connect();
  expect(await member(one)).toBe(ref);
  const sender = managed(one);
  const post = await call('post', topic, sender);
  const author = await runtime.resolvePostAuthor(managed(two), 1);
  expect(author).toMatchObject({ sessionId: one, boardId, memberId: original.memberId });
  expect((await call('topics', { author: ref })).posts).toHaveLength(1);
  await call('post', { ...topic, mentions: [ref, original.memberId] });
  expect((await call('inbox', {}, managed(one))).notices).toHaveLength(1);
  await expect(runtime.checkPostReceipt(managed(two), boardId, 1, post.memberId)).rejects.toMatchObject({ statusCode: 403 });
  enabled = false;
  await expect(author.recheck()).rejects.toMatchObject({ statusCode: 403 });
  enabled = true;
  records.set(one, { ...child(owner), hidden: true });
  await expect(author.recheck()).rejects.toMatchObject({ statusCode: 403 });
  records.set(one, child(owner));
  await revoke(one);
  await grant(one);
  expect(await member(one)).not.toBe(ref);
  for (const check of [author.recheck, () => runtime.resolvePostAuthor(managed(two), 1), () => runtime.lookupPostReceipt(sender),
    () => call('post', { ...topic, mentions: [ref] })]) await expect(check()).rejects.toMatchObject({ statusCode: 403 });
  expect((await call('inbox', {}, managed(one))).notices).toEqual([]);
});

it('adopts a legacy batch without advancing it and never consumes newer notices with old numbers', async () => {
  const { memberId } = await grant(one);
  const read = ack => call('inbox', ack === undefined ? {} : { ack }, managed(one));
  await call('subscribe', { channel: 'general' }, managed(one));
  await call('post', topic);
  const old = randomUUID();
  db.run('UPDATE board_pending SET batch=? WHERE member=?', [old, memberId]);
  await call('post', topic);
  const first = await read();
  expect(first).toMatchObject({ batch: 1, batchId: old, notices: [{ postId: 1 }] });
  runtime.close();
  runtime = connect();
  expect(await read()).toEqual(first);
  const second = await read(old);
  expect(second).toMatchObject({ batch: 2, notices: [{ postId: 2 }] });
  expect(await read(first.batch)).toEqual(second);
  await call('post', topic);
  const third = await read(second.batch);
  expect(third).toMatchObject({ batch: 3, notices: [{ postId: 3 }] });
  expect(await read(second.batch)).toEqual(third);
  await revoke(one);
  const replacement = await grant(one);
  await call('post', { ...topic, mentions: [replacement.memberId] });
  const fresh = await read();
  expect(fresh.batch).toBeGreaterThan(third.batch);
  await expect(read(third.batch)).rejects.toMatchObject({ statusCode: 400 });
  expect(await read(third.batchId)).toEqual(fresh);
  expect(await read(fresh.batch)).toEqual({ batch: null, batchId: null, notices: [] });
});
