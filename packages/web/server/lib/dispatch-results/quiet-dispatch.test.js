import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { buildDispatchResultMessage, createDispatchResultsRuntime } from './runtime.js';

const owner = 'ses_parent';
const child = 'ses_child';
const pair = { parentSessionId: owner, sessionId: child, requiresOwner: true };
const wait = { state: 'waiting', summary: 'Checking', waitingFor: 'work', minutes: 10 };
const row = (type, id, created, data) => ({ type, id, time: { created }, ...data });
const reply = (text, at) => row('assistant', `reply${at}`, at, { content: [{ type: 'text', text }] });
const idle = at => row('idle', `idle${at}`, at, { outcome: 'succeeded' });

const scenario = async ({ long, passed }) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'quiet-dispatch-'));
  const records = [row('user', 'original', 10)];
  if (long) for (let n = 11; n < 70; n++) records.push(reply('Step', n));
  records.push(reply('Started', 70), idle(71));
  const placement = { kind: 'operator-child', parentID: owner, report: { ...wait, at: 70, afterIdleId: '' } };
  const session = { id: child, metadata: { openchamber: placement }, permissions: [{ action: 'openchamber_report', effect: 'allow' }] };
  const active = {};
  const reads = vi.fn();
  let savedSplit;
  let deleted = false;
  let parentGone = false;
  const posts = [];
  const accepted = new Map();
  let busy = false;
  let loseAck = false;
  const fetchImpl = async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    const json = data => Response.json({ data });
    if (pathname === '/api/session/active') return json(busy ? { ...active, [owner]: { type: 'running' } } : active);
    if (pathname === '/api/experimental/job') return json([{ id: 'job_build', kind: 'job', sessionID: child, status: 'running', time: { started: 10 } }]);
    if (pathname.startsWith(`/api/session/${child}`)) {
      reads();
      if (deleted) return new Response(null, { status: 404 });
    }
    if (pathname === `/api/session/${child}`) return json(session);
    if (pathname === `/api/session/${child}/message`) {
      const offset = Number(searchParams.get('cursor') ?? 0);
      const data = [...records].reverse().slice(offset, offset + Number(searchParams.get('limit')));
      return Response.json({ data, cursor: { next: data.length ? String(offset + data.length) : null } });
    }
    if (pathname === `/api/session/${owner}/synthetic`) {
      const note = JSON.parse(init.body);
      posts.push(note);
      if (parentGone) return new Response(null, { status: 404 });
      if (!accepted.has(note.id)) accepted.set(note.id, note);
      if (loseAck) {
        loseAck = false;
        throw new Error('Lost acknowledgement');
      }
      return json({ id: note.id, type: 'synthetic', payload: accepted.get(note.id) });
    }
    throw new Error(`Unexpected request ${pathname}`);
  };
  const tick = async (registration, lose = false, afterDelivery) => {
    let connected = false;
    loseAck = lose;
    const finished = vi.fn(() => []);
    const runtime = createDispatchResultsRuntime({
      dataDir, fetchImpl, buildOpenCodeUrl: route => `http://opencode.test${route}`, getOpenCodeAuthHeaders: () => ({}),
      globalEventHub: { subscribeEvent: () => () => {}, subscribeStatus: () => () => {}, isConnected: () => connected },
      watchReports: { matches: () => false, accept: async () => false, pendingChildren: id => id === owner ? finished() : [] },
      now: () => 100, quietMs: 0, retryDelayMs: () => 60_000, waitCheckMs: afterDelivery ? 20 : 60_000,
    });
    try {
      await runtime.load();
      if (registration) await runtime.register({ ...pair, ...registration });
      if (!runtime.pending().length) return;
      connected = true;
      runtime.start();
      await vi.waitFor(() => expect(finished).toHaveBeenCalled());
      if (afterDelivery) {
        afterDelivery();
        busy = false;
        await vi.waitFor(() => {
          expect(accepted.size).toBe(3);
          expect(runtime.pending()[0].deferred).toBeUndefined();
        });
      }
      return runtime.pending()[0];
    } finally {
      runtime.stop();
      await runtime.flush();
    }
  };
  expect((await tick({ dispatchedAt: 1, afterIdleId: null })).afterIdleId).toBe('idle71');
  expect(posts).toMatchObject([{ resume: false, metadata: { assignment: { id: 'original' }, status: 'waiting' } }]);
  records.push(row('synthetic', 'wake', 72), reply('Prior work', 73), idle(74));
  if (passed) expect((await tick()).passed).toEqual(['Prior work']);
  const second = { dispatchedAt: 75, afterIdleId: 'idle74', prompt: { id: 'second' } };
  const ask = async (report, running = false, lose = false, afterDelivery) => {
    busy = running;
    records.push(row('user', 'second', 76));
    if (session.time?.archived) {
      active[child] = { type: 'running' };
      const entry = await tick(second);
      expect(posts).toHaveLength(1);
      delete active[child];
      if (savedSplit) {
        const outgoing = buildDispatchResultMessage({ sessionId: child, title: '', status: 'waiting', outcome: { state: 'completed' }, body: 'Prior work' });
        outgoing.metadata.wait = posts[0].metadata.wait;
        const saved = { ...entry, asked: [{ id: 'second', turn: 'idle78' }], claimed: ['second'], silent: true, messageId: savedSplit, outgoing, targetIdleId: 'idle74' };
        delete saved.quiet;
        await writeFile(path.join(dataDir, 'dispatch-results.json'), JSON.stringify({ version: 1, entries: [saved] }));
      }
    }
    records.push(reply('New answer', 77), idle(78));
    if (report) placement.report = { ...report, at: 77, afterIdleId: 'idle74' };
    return tick(session.time?.archived ? undefined : second, lose, afterDelivery);
  };
  const finish = () => {
    records.push(row('synthetic', 'again', 80), reply('Later answer', 81), idle(82));
    placement.report = { state: 'done', summary: 'Finished', at: 81, afterIdleId: 'idle78' };
    return tick();
  };
  const stopFollowing = reason => {
    if (reason === 'deleted') deleted = true;
    else {
      delete session.metadata;
      records.push(row('user', 'private', 80), reply('Private answer', 81), idle(82));
    }
  };
  return {
    posts, reads, notes: () => [...accepted.values()].slice(1), ask, finish, tick, stopFollowing,
    archive: id => { session.time = { archived: 76 }; savedSplit = id; }, idleParent: () => { busy = false; }, deleteParent: () => { parentGone = true; },
  };
};

it.each([wait, null])('keeps a paged-out assignment separate through a later completion after %j', async report => {
  const run = await scenario({ long: true, passed: true });
  const entry = await run.ask(report);
  expect(entry.waiting).toMatchObject({ since: 70, first: 10 });
  await run.finish();
  const notes = run.notes();
  expect(notes.filter(note => note.metadata.assignment?.id === 'second').map(note => note.text).join('\n')).not.toContain('Prior work');
  expect(notes).toMatchObject([
    { resume: false, text: expect.stringContaining('Prior work') },
    { resume: true, text: expect.stringContaining('New answer'), metadata: { status: 'waiting', wakesLead: true, assignment: { id: 'second' } } },
    { resume: true, text: expect.stringContaining('Later answer'), metadata: { status: 'done', assignment: { id: 'second' } } },
  ]);
  expect(notes[0].metadata.assignment).toBeUndefined();
  expect(entry.passed).toBeUndefined();
});

it('records a prior quiet answer when the parent goes idle without another event or restart', async () => {
  const run = await scenario({ long: true, passed: true });
  const entry = await run.ask(null, true, false, () => {
    expect(run.notes()).toMatchObject([{ resume: true, metadata: { status: 'waiting', assignment: { id: 'second' } } }]);
  });
  expect(entry.waiting).toMatchObject({ since: 70, first: 10 });
  expect(run.notes()[1]).toMatchObject({ resume: false, text: expect.stringContaining('Prior work') });
  expect(run.notes()[1].metadata.assignment).toBeUndefined();
  await run.finish();
  expect(run.posts).toHaveLength(4);
  expect(run.posts.at(-1).text).not.toContain('Prior work');
});

it.each([
  ['done', false, false], ['needs-decision', true, false], ['failed', true, true],
])('delivers %s while the parent stays busy and retries both messages independently', async (state, passed, long) => {
  const run = await scenario({ long, passed });
  const report = { state, summary: 'Second report', ...(state === 'needs-decision' && { question: 'Retry?' }) };
  await run.ask(report, true, true);
  expect(run.notes()).toMatchObject([{ resume: true, metadata: { status: state, wakesLead: true, assignment: { id: 'second' } } }]);
  const [answer] = run.notes();
  expect(answer.text).toContain('New answer');
  expect(answer.text).not.toContain('Prior work');
  if (report.question) expect(answer.text).toContain(report.question);
  expect((await run.tick()).afterIdleId).toBe('idle78');
  expect(run.posts.slice(1)).toEqual([answer, answer]);
  run.idleParent();
  await run.tick(undefined, true);
  await run.tick();
  await run.tick();
  const [, earlier] = run.notes();
  expect(earlier).toMatchObject({ resume: false, text: expect.stringContaining('Prior work'), metadata: { status: 'waiting' } });
  expect(earlier.metadata.assignment?.id).toBe(long ? undefined : 'original');
  expect(earlier.text).not.toContain('New answer');
  expect(run.posts.slice(1)).toEqual([answer, answer, earlier, earlier]);
});

const replayAfterClosing = async (run, note) => {
  run.reads.mockClear();
  const count = run.posts.length;
  await run.tick();
  expect(run.posts).toHaveLength(count);
  run.idleParent();
  await run.tick(undefined, true);
  expect(await run.tick()).toBeUndefined();
  expect(await run.tick()).toBeUndefined();
  const earlier = run.notes().at(-1);
  expect(earlier).toMatchObject({ id: note.messageId, resume: false, text: note.outgoing.text });
  expect(earlier.text).toContain('Prior work');
  expect(earlier.text).not.toMatch(/Private answer|New answer/);
  expect(run.posts.slice(count)).toEqual([earlier, earlier]);
  expect(run.reads).not.toHaveBeenCalled();
};

it.each(['done', 'needs-decision', 'failed'])('closes an archived %s before the busy parent can receive the earlier note', async state => {
  const run = await scenario({ long: false, passed: state !== 'done' });
  run.archive();
  const entry = await run.ask({ state, summary: 'Second report', ...(state === 'needs-decision' && { question: 'Retry?' }) }, true);
  expect(run.notes()).toMatchObject([{ resume: true, metadata: { status: state, wakesLead: true, assignment: { id: 'second' } } }]);
  const [answer] = run.notes();
  expect(answer.text).toContain('New answer');
  expect(answer.text).toContain('This session was archived and sends nothing more.');
  expect(answer.text).not.toContain('Prior work');
  if (state === 'needs-decision') expect(answer.text).toContain('Retry?');
  await replayAfterClosing(run, entry.deferred[0]);
});

it('recovers a split saved as a silent outgoing message on an archived follower', async () => {
  const run = await scenario({ long: true, passed: false });
  run.archive('msg_savedSplit');
  const pending = await run.ask({ state: 'done', summary: 'Finished' }, true, true);
  expect(run.notes()).toMatchObject([{ resume: true, metadata: { status: 'done', assignment: { id: 'second' } } }]);
  expect(pending.deferred[0].messageId).toBe('msg_savedSplit');
  await run.tick();
  expect(run.posts.slice(1)).toEqual([run.notes()[0], run.notes()[0]]);
  await replayAfterClosing(run, pending.deferred[0]);
});

it.each(['taken over', 'deleted'])('keeps only the earlier delivery when the child is %s', async reason => {
  const run = await scenario({ long: true, passed: true });
  const { deferred: [note] } = await run.ask({ state: 'done', summary: 'Finished' }, true);
  run.stopFollowing(reason);
  const pending = await run.tick(undefined, reason === 'deleted');
  if (reason === 'deleted') {
    expect(run.notes()[1]).toMatchObject({ resume: true, metadata: { state: 'cancelled' } });
    expect(run.notes()[1].text).not.toContain('Prior work');
    await run.tick();
    expect(run.posts.slice(2)).toEqual([run.notes()[1], run.notes()[1]]);
  } else expect(run.notes()).toHaveLength(1);
  expect(pending?.deferred).toEqual([note]);
  expect((await run.tick())?.deferred).toEqual([note]);
  await replayAfterClosing(run, note);
});

it('retires the saved delivery when the parent is gone', async () => {
  const run = await scenario({ long: false, passed: true });
  await run.ask({ state: 'done', summary: 'Finished' }, true);
  run.deleteParent();
  run.idleParent();
  expect(await run.tick()).toBeUndefined();
  expect(await run.tick()).toBeUndefined();
  expect(run.posts).toHaveLength(3);
  expect(run.notes()).toHaveLength(1);
});
