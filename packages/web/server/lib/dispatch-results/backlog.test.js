import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createWatchRuntime } from '../watch/runtime.js';
import { createDispatchResultsRuntime } from './runtime.js';

const owner = 'ses_parent';
const child = 'ses_child';
const idle = (created, outcome = 'succeeded') => ({ type: 'idle', id: `idle${created}`, time: { created }, outcome });

// OpenCode keeps running while the follower is offline. Its only remaining report is from turn two.
const backlog = async ({ answers, busy = true, lead = false, loseAck = false, refuse = false }) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dispatch-backlog-'));
  const metadata = { openchamber: { kind: 'operator-child', parentID: owner,
    report: { state: 'waiting', summary: 'Building', waitingFor: 'make', minutes: 5, at: 22, afterIdleId: 'idle13' } } };
  const records = [{ ...idle(13, 'failed'), error: { type: 'output-limit', message: 'private' } }, idle(23)];
  const answer = (index) => {
    const at = 30 + 10 * index;
    const prompt = { id: `prompt${index}` };
    records.push({ type: 'user', ...prompt, time: { created: at } },
      { type: 'assistant', id: `assistant${index}`, time: { created: at + 1 }, content: [{ type: 'text', text: `Answer ${index}` }] }, idle(at + 3));
    return prompt;
  };
  const asked = Array.from({ length: answers }, (_, index) => answer(index));
  const entry = { id: 'follow', parentSessionId: owner, sessionId: child, follow: true, statusNote: true, dispatchedAt: 10, afterIdleId: null, asked };
  await fs.writeFile(path.join(dataDir, 'dispatch-results.json'), JSON.stringify({ version: 1, entries: [entry] }));
  const state = { busy, loseAck, posts: [], admitted: [], deliveredAtRead: [] };
  const parent = () => state.admitted.filter(note => note.recipient === owner);
  const fetchImpl = async (url, init) => {
    const { pathname } = new URL(url);
    const json = data => Response.json({ data });
    if (pathname === '/api/session/active') return json(state.busy ? { [owner]: { type: 'running' } } : {});
    if (pathname === '/api/experimental/job') return json([]);
    if (pathname === `/api/session/${owner}`) return json({ id: owner });
    if (pathname === `/api/session/${child}`) return json({ id: child, metadata });
    if (pathname === `/api/session/${child}/message`) {
      state.deliveredAtRead.push(parent().length);
      return Response.json({ data: [...records].reverse(), cursor: {} });
    }
    if (pathname.endsWith('/synthetic')) {
      const note = { recipient: pathname.split('/')[3], ...JSON.parse(init.body) };
      state.posts.push(note);
      const prior = state.admitted.find(item => item.id === note.id);
      if (prior) return prior.recipient === note.recipient ? json({ id: prior.id, type: 'synthetic', payload: prior }) : new Response(null, { status: 409 });
      if (refuse && note.metadata.status === 'waiting') {
        refuse = false;
        return new Response(null, { status: 503 });
      }
      state.admitted.push(note);
      if (state.loseAck && note.metadata.status === 'waiting') {
        state.loseAck = false;
        throw new Error('lost acknowledgement');
      }
      return json({ id: note.id, type: 'synthetic', payload: note });
    }
    throw new Error(pathname);
  };
  const watch = lead && createWatchRuntime({ dataDir, lead: { known: id => id === owner, check: async id => id === owner },
    send: async () => { throw new Error('unexpected batch'); }, archiveState: async () => 'active', recordReport: () => {} });
  let runtime;
  const stop = async () => { runtime.stop(); await runtime.flush(); };
  const start = () => {
    runtime = createDispatchResultsRuntime({
      dataDir, fetchImpl, watchReports: watch?.reports, buildOpenCodeUrl: route => `http://opencode.test${route}`, getOpenCodeAuthHeaders: () => ({}),
      globalEventHub: { subscribeEvent: () => () => {}, subscribeStatus: () => () => {} },
      now: () => 1_000, quietMs: 0, retryDelayMs: () => 60_000, waitCheckMs: 10, waitGraceMs: 0,
    });
    runtime.start();
  };
  start();
  onTestFinished(async () => {
    await stop();
    if (watch) watch.stop();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  const restart = async () => { await stop(); start(); };
  const ask = () => runtime.noteParentMessage({ parentSessionId: owner, sessionId: child, dispatchedAt: 30, prompt: answer(0) });
  const checked = () => vi.waitFor(() => expect(state.admitted.at(-1)).toMatchObject({ recipient: child, metadata: { reason: 'nothing-runs' } }));
  return { state, parent, watch, restart, ask, checked, pending: () => runtime.pending()[0] };
};

it.each([3, 4])('yields after five deliveries and resumes supervision with %i parent replies', async answers => {
  const { state, parent, watch, checked } = await backlog({ answers, lead: true });
  await vi.waitFor(() => expect(parent()).toHaveLength(answers + 1));
  await checked();
  // Four direct messages plus one silent Watch event before the follower yields.
  expect(state.deliveredAtRead.slice(0, 2)).toEqual([0, 4]);
  expect(parent().slice(1).map(note => note.metadata.assignment.id)).toEqual(Array.from({ length: answers }, (_, i) => `prompt${i}`));
  expect(watch.read(owner, {}).events.map(event => event.state)).toEqual(['error', ...Array(answers + 1).fill('waiting')]);
});

it.each(['in the snapshot', 'after restart'])("delivers the wait with the busy parent's answer %s and replays only that delivery", async when => {
  const { state, parent, pending, restart, ask, checked } = await backlog({ answers: when === 'after restart' ? 0 : 1, loseAck: true });
  let waitingId;
  if (when === 'after restart') {
    await vi.waitFor(() => expect(pending()?.silent).toBe(true));
    waitingId = pending().messageId;
    expect(parent()).toHaveLength(1);
    await restart();
    await ask();
  }
  await vi.waitFor(() => expect(parent()).toHaveLength(2));
  const [failure, reply] = parent();
  if (waitingId) expect(reply.id).toBe(waitingId);
  expect(failure.text).toContain('Output token limit reached.');
  expect(reply).toMatchObject({ resume: true, metadata: { status: 'waiting', wait: { waitingFor: 'make' }, wakesLead: true, assignment: { id: 'prompt0' } } });
  expect(reply.text).toContain('Status: waiting\nBuilding');
  expect(reply.text).toContain('Answer 0');
  await restart();
  await checked();
  expect(state.posts.filter(note => note.recipient === owner)).toEqual([failure, reply, reply]);
  expect(parent()).toHaveLength(2);
});

it('retries a refused combined answer unchanged before delivering the next answer', async () => {
  const { state, parent, restart, checked } = await backlog({ answers: 2, refuse: true });
  await vi.waitFor(() => expect(state.posts).toHaveLength(2));
  expect(parent()).toHaveLength(1);
  await restart();
  await checked();
  expect(state.posts[2]).toEqual(state.posts[1]);
  expect(parent().slice(1).map(note => note.metadata.assignment.id)).toEqual(['prompt0', 'prompt1']);
  expect(parent()[1].text).not.toContain('Answer 1');
});

it('keeps a silent POST with an unknown acknowledgement ahead of a later answer', async () => {
  const { state, parent, restart, ask, checked } = await backlog({ answers: 0, busy: false, loseAck: true });
  await vi.waitFor(() => expect(parent()).toHaveLength(2));
  const silent = parent()[1];
  expect(silent.resume).toBe(false);
  state.busy = true;
  await restart();
  await ask();
  await vi.waitFor(() => expect(state.deliveredAtRead.length).toBeGreaterThan(2));
  expect(state.posts).toHaveLength(2);
  state.busy = false;
  await checked();
  expect(state.posts[2]).toMatchObject({ id: silent.id, text: silent.text, resume: false });
  expect(parent()[2].text).toContain('Answer 0');
});
