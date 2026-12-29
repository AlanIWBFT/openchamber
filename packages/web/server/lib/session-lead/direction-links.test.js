import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { measureAssignment } from '../dispatch-results/assignment.js';
import { createDispatchResultsRuntime } from '../dispatch-results/runtime.js';
import { withAssignment } from '../openchamber-control/assignment.js';
import { createResultReturns } from '../openchamber-control/result-returns.js';
import { createSessionReport } from '../openchamber-control/session-report.js';
import { mergeMetadataPatch } from '../openchamber-sessions/session-metadata-store.js';
import { createWatchRuntime } from '../watch/runtime.js';
import { createSessionLeadServer } from './server.js';

const owner = 'ses_owner';
const other = 'ses_other';
const child = 'ses_child';
const open = { create: true, title: 'Layout', goal: 'Fit phones', line: 'In progress' };
const card = {
  create: true, title: 'Layout', about: 'The mobile layout of the dashboard for narrow screens.', question: 'Which layout?',
  options: [{ label: 'List', effect: 'Rows', recommended: true }, 'Grid'],
};
const metadata = new Map();
let server;
let dataDir;
let indexed;
const start = () => {
  const rows = [...metadata.keys()].map(id => ({ id, parentID: null, leadDirectory: dataDir }));
  rows.push({ id: child, parentID: owner, title: 'Reviewer', tokens: 9999, cost: 12, cacheReadTokens: 100 });
  return createSessionLeadServer({
    dataDir, createError: (message, status) => Object.assign(new Error(message), { status }),
    listPools: () => [], readWatch: () => [], isQuiet: () => false, readOverviewLocale: async () => 'en',
    entries: () => rows, complete: () => indexed, indexed: id => indexed && rows.find(row => row.id === id),
    resolveSessionDirectory: async () => dataDir, readSessionMetadata: async id => metadata.get(id),
    updateMetadata: async (id, decide) => {
      const current = metadata.get(id);
      const patch = decide(current);
      await Promise.resolve();
      if (patch) metadata.set(id, mergeMetadataPatch(current, patch));
      return { changed: Boolean(patch) };
    },
  });
};
const restart = () => {
  server.stop();
  server = start();
};
const call = (action, input = {}, caller = owner) => server.actions.execute(action, input, caller);
const digest = (input, caller) => call('lead.digest', input, caller);
const brief = (input) => call('lead.brief', input);
const track = (input) => digest({ tracks: [input] });
const detail = async directionId => (await call('lead.overview', { sessionId: owner, directionId }, null)).direction;
const send = (direction, assignmentId, action = 'session.send', run = async () => ({ assignmentId, sessionId: child, directory: dataDir })) =>
  withAssignment(action, { direction, prompt: 'Check layout', ownWork: action !== 'session.send', returnResult: true },
    { contextSessionId: owner }, server.actions, Date.now, run);
const report = (id, prompt, amount = 2, machine, sessionID = child) => {
  const assignment = prompt && measureAssignment([
    { id: 'end', type: 'idle', time: { created: 30 } },
    { id: 'turn', type: 'assistant', time: { created: 20 }, cost: 0.25, tokens: { input: amount, output: 1, reasoning: 0, cache: { read: 4, write: 1 } } },
    { id: prompt, type: 'user', time: { created: 10 } },
  ]);
  server.recordReport(owner, id, { text: id, metadata: { sessionID, state: 'completed', status: 'done', assignment, origin: machine && { id: machine, name: machine } } }, true);
};

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'lead-directions-'));
  for (const id of [owner, other]) metadata.set(id, { openchamber: { lead: { at: 1 } } });
  indexed = true;
  server = start();
  await brief({ brief: 'Keep the desktop layout' });
});
afterEach(async () => {
  server.stop();
  metadata.clear();
  await rm(dataDir, { recursive: true, force: true });
});

it('patches legacy IDs and numbered tracks against the latest state, and refuses implicit creation or reopening', async () => {
  const original = { id: 'api', title: '', line: 'Old', goal: 'Compatibility', sessionId: child, results: ['Smoke passed'] };
  metadata.get(owner).openchamber.lead.digest = { tracks: [original], updatedAt: 3 };
  const { ref } = (await digest()).digest.tracks[0];
  expect(ref).toBeGreaterThan(0);
  await Promise.all([track({ ref, line: 'New' }), track({ id: 'api', goal: 'Stability' }), track(open)]);
  const read = await digest();
  expect(read.digest.tracks).toHaveLength(2);
  expect(read.digest.tracks[0]).toEqual({ ...original, ref, line: 'New', goal: 'Stability' });
  const second = read.digest.tracks[1];
  expect(second.ref).not.toBe(ref);
  for (const update of [
    { id: 'aip', title: 'Oops', line: 'Oops' }, { ...open, id: 'api' }, { ref, id: 'api', line: 'Wrong' },
    { ref: 999, line: 'Lost' }, { ref: String(ref), line: 'Wrong' }, { ref, lien: 'typo' }, { ref, close: true, reopen: true },
  ]) await expect(digest({ tracks: [update], news: ['Not saved'] })).rejects.toThrow();
  expect(await digest()).toEqual(read);
  await track({ ref, close: true, line: 'Complete' });
  restart();
  expect((await digest()).digest.tracks).toEqual([second]);
  await expect(track({ ref, line: 'Back' })).rejects.toThrow('reopen');
  const run = vi.fn();
  await expect(send(ref, 'p', 'session.create', run)).rejects.toThrow();
  expect(run).not.toHaveBeenCalled();
  await expect(server.actions.checkDirection(other, second.ref)).rejects.toThrow();
  await track({ ref, reopen: true });
  expect((await digest()).digest.tracks.at(-1)).toMatchObject({ ...original, ref, line: 'Complete', goal: 'Stability' });
});

it('maintains separate brief sections and rejects a misspelled or duplicate key atomically', async () => {
  const { directions: [a, b] } = await digest({ tracks: [open, { ...open, id: 'docs' }] });
  await brief({ strands: [{ direction: a.ref, text: 'A' }, { direction: b.ref, text: 'B' }, { create: true, id: 'notes', text: 'Keep' }] });
  await Promise.all([brief({ direction: a.ref, text: 'Review' }), brief({ direction: b.ref, text: 'Publish examples' })]);
  restart();
  const saved = await brief();
  expect(saved.brief.trim()).toBe('Keep the desktop layout');
  expect(saved.strands).toEqual([{ id: a.id, direction: a.ref, text: 'Review' }, { id: b.id, direction: b.ref, text: 'Publish examples' }, { id: 'notes', text: 'Keep' }]);
  for (const strand of [{ id: 'note', text: 'Typo' }, { direction: 999, text: 'Bad' }, { id: 'docs', create: true, text: 'Again' }, { id: a.id, text: 'Duplicate' }]) {
    await expect(brief({ brief: 'Wrong', strands: [{ direction: a.ref, text: 'Wrong' }, strand] })).rejects.toThrow();
  }
  expect(await brief()).toEqual(saved);
  await brief({ direction: b.ref, close: true });
  expect((await brief()).strands).toEqual([saved.strands[0], saved.strands[2]]);
});

it('normalizes one recommendation, preserves omitted fields and refuses contradictory labels', async () => {
  const { directions: [a] } = await track(open);
  const { questions: [id] } = await digest({ questions: [{ ...card, direction: a.ref }] });
  const question = async () => (await digest()).digest.questions[0];
  expect(await question()).toMatchObject({ id, directionId: a.id, recommended: 'List', options: [{ label: 'List', effect: 'Rows' }, { label: 'Grid' }] });
  await digest({ questions: [{ id, recommended: 'Grid' }] });
  const saved = await question();
  expect(saved).toMatchObject({ about: card.about, recommended: 'Grid', directionId: a.id });
  for (const patch of [
    { ...card, create: false, id: 'typo' }, { ...card, id }, { id, options: card.options, recommended: 'Grid' },
    { id, options: [{ label: 'List', recommended: true }, { label: 'Grid', recommended: true }] },
    { id, options: [{ label: 'List', recommended: true }, 'Grid', 'List'] },
    { id, options: [{ label: 'List', recommended: false }, 'Grid'], recommended: 'List' },
  ]) await expect(digest({ questions: [patch] })).rejects.toThrow();
  expect(await question()).toEqual(saved);
  await digest({ questions: [{ id, options: card.options, recommended: 'List' }] });
  expect((await question()).recommended).toBe('List');
});

it('resolves the original decision sequence only for a current lead choice by the same owner', async () => {
  const { directions: [a] } = await track(open);
  const fields = { topic: 'Layout', decision: 'List', reason: 'Fits' };
  const first = await call('lead.decisions', { ...fields, direction: a.ref });
  expect(first.directionId).toBe(a.id);
  expect(first.sequence).toBeGreaterThan(0);
  const next = { ...fields, decision: 'Grid', supersedes: first.sequence };
  await expect(call('lead.decisions', next, other)).rejects.toMatchObject({ status: 409 });
  const updated = await call('lead.decisions', next);
  expect(updated.supersedes).toBe(first.id);
  restart();
  await expect(call('lead.decisions', next)).rejects.toMatchObject({ status: 409 });
  expect((await call('lead.decisions', { ...fields, supersedes: updated.id })).supersedes).toBe(updated.id);
  await digest({ questions: [card] });
  const { id, at, title } = (await digest()).digest.questions[0];
  const answer = { sessionId: owner, messageId: 'reply' };
  await call('lead.answer', { ...answer, reply: { answers: [{ id, at, question: title, answer: 'Grid' }], suggestions: [] } }, null);
  await call('lead.answer', { ...answer, confirm: true }, null);
  const user = (await call('lead.decisions')).decisions[0];
  expect(user.authority).toBe('user');
  await expect(call('lead.decisions', { ...fields, supersedes: user.sequence })).rejects.toMatchObject({ status: 403 });
});

it('recovers exact prompt evidence and usage after early or late reports without leaking another turn, session or machine', async () => {
  const { directions: [a, b] } = await digest({ tracks: [open, { ...open, id: 'docs' }] });
  indexed = false;
  report('early', 'a');
  indexed = true;
  await send(a.ref, 'a', 'session.create');
  await send(b.ref, 'b');
  report('other-machine', 'a', 50, 'remote');
  report('other-session', 'a', 60, undefined, 'other');
  report('ambiguous');
  report('second', 'b', 5);
  report('late', 'a', 3);
  server.actions.assign(owner, 'a', child, a.id, 99);
  expect(() => server.actions.assign(owner, 'a', child, b.id, 99)).toThrow();
  const verify = async () => {
    expect(await server.actions.directionReports(owner, a.ref)).toEqual(['late', 'early']);
    expect(await server.actions.directionReports(owner, b.id)).toEqual(['second']);
    expect(await detail(a.id)).toMatchObject({ sessions: [{ sessionId: child }], evidence: [{ id: 'late' }, { id: 'early' }], stats: { tokens: 9, cost: 0.25 } });
    expect(await detail(b.id)).toMatchObject({ sessions: [{ sessionId: child }], evidence: [{ id: 'second' }], stats: { tokens: 11, cost: 0.25 } });
    const read = await digest();
    expect(read.assignments).toContainEqual(expect.objectContaining({ assignmentId: 'a', sessionId: child, direction: a.ref, directionId: a.id }));
    expect(read.reports[0]).toMatchObject({ reportId: 'late', assignmentId: 'a', direction: a.ref });
  };
  await verify();
  await track({ ref: a.ref, close: true });
  restart();
  await verify();
  await expect(server.actions.directionReports(other, a.id)).rejects.toThrow();
});

it('shows a returnResult session outside the owned roster without claiming it as a child', async () => {
  const { directions: [a] } = await track(open);
  await withAssignment('session.send', { directionId: a.id, prompt: 'Check', returnResult: true },
    { contextSessionId: owner }, server.actions, Date.now, async () => ({ assignmentId: 'external', sessionId: 'ses_external', directory: dataDir }));
  report('external-report', 'external', 6, undefined, 'ses_external');
  restart();
  expect(await detail(a.id)).toMatchObject({ sessions: [{ sessionId: 'ses_external' }], stats: { tokens: 12 }, evidence: [{ id: 'external-report' }] });
  await expect(track({ ref: a.ref, sessionId: 'ses_external' })).rejects.toMatchObject({ status: 409 });
});

it('keeps exact citations and all historical report IDs queryable without copying dispatches into the digest', async () => {
  server.actions.assign(owner, 'legacy', child, null, 1);
  report('cited');
  report('old', 'legacy');
  const { directions: [a] } = await track({ ...open, id: 'api', assignmentIds: ['legacy'], reportIds: ['cited', 'old'] });
  const stored = structuredClone(metadata.get(owner));
  await Promise.all(Array.from({ length: 205 }, async (_, i) => {
    await send(a.ref, `p-${i}`, 'session.fork');
    report(`result-${i}`, `p-${i}`);
  }));
  expect(metadata.get(owner)).toEqual(stored);
  await track({ ref: a.ref, line: 'Passed' });
  expect((await digest()).digest.tracks[0]).toMatchObject({ assignmentIds: ['legacy'], reportIds: ['cited', 'old'] });
  await track({ id: 'api', close: true });
  restart();
  const recent = await digest();
  expect(recent.assignments).toHaveLength(40);
  expect(recent.reports).toHaveLength(40);
  const ids = await server.actions.directionReports(owner, a.ref);
  expect(ids).toHaveLength(207);
  expect(new Set(ids).size).toBe(207);
  expect(ids).toEqual(expect.arrayContaining(['cited', 'old', 'result-0', 'result-204']));
});

it.each(['receipt', 'sender', 'held', 'failure'])('splits a recovered backlog by %s and replays the original assignment before Watch admission', async (proof) => {
  const { directions: [a, b] } = await digest({ tracks: [open, { ...open, id: 'docs' }] });
  await send(a.ref, 'first', 'session.create');
  await send(b.ref, 'second');
  const entry = { id: 'dispatch', parentSessionId: owner, sessionId: child, follow: true, statusNote: true, dispatchedAt: 1, afterIdleId: null };
  if (proof !== 'sender') entry.asked = [{ id: 'second' }];
  if (proof === 'held') {
    entry.afterIdleId = 'end1';
    entry.reminded = true;
    entry.held = { since: 12, bodies: ['First answer'], assignment: { id: 'first', started: 10, ended: 12, tokens: 14, cost: 11 } };
  }
  await writeFile(path.join(dataDir, 'dispatch-results.json'), JSON.stringify({ version: 1, entries: [entry] }));
  const row = (type, id, created, extra) => ({ id, type, time: { created }, ...extra });
  const prompt = proof === 'sender' ? { metadata: { openchamber: { promptedBy: { sessionID: owner } } } } : {};
  const reply = (id, at, text) => row('assistant', id, at, { content: [{ type: 'text', text }], cost: at,
    tokens: { input: at, output: 1, reasoning: 0, cache: { read: 2, write: 0 } } });
  const records = [
    row('user', 'first', 10), reply('a', 11, 'First answer'), row('idle', 'end1', 12, { outcome: 'succeeded' }),
    row('compaction', 'shrink', 13), row('idle', 'compact', 14, { outcome: 'succeeded' }),
    row('user', 'second', 15, prompt), reply('b', 16, 'Second answer'), row('idle', 'end2', 17, { outcome: proof === 'failure' ? 'failed' : 'succeeded' }),
  ];
  const status = proof === 'failure'
    ? { state: 'waiting', summary: 'Awaiting checks', waitingFor: 'Tests', minutes: 5, at: 11, afterIdleId: '' }
    : { state: 'done', summary: 'Latest', at: 16, afterIdleId: 'compact' };
  const admissions = [];
  const posted = new Set();
  const fetchImpl = async (url, init) => {
    const { pathname } = new URL(url);
    const json = data => Response.json({ data });
    if (pathname === '/api/session/active') return json({ [owner]: { type: 'running' } });
    if (pathname === `/api/session/${child}`) return json({ id: child, metadata: { openchamber: { kind: 'operator-child', parentID: owner, report: status } } });
    if (pathname === `/api/session/${child}/message`) return Response.json({ data: [...records].reverse(), cursor: {} });
    if (pathname === `/api/session/${owner}/synthetic`) {
      const message = JSON.parse(init.body);
      posted.add(message.id);
      if (posted.size === 1 && admissions.length === 2) throw new Error('Acknowledgement lost');
      return json({ id: message.id, type: 'synthetic', payload: message });
    }
    if (pathname === `/api/session/${owner}`) return json({ id: owner });
    throw new Error(`Unexpected request ${pathname}`);
  };
  const run = async () => {
    const watch = createWatchRuntime({ dataDir, lead: { known: id => id === owner, check: async id => id === owner },
      send: async () => { throw new Error('Unexpected batch'); }, archiveState: async () => 'active',
      recordReport: (id, reportId, message, confirmed) => {
        admissions.push([reportId, message.metadata.assignment?.id]);
        if (admissions.length === 1) throw new Error('Interrupted before Watch recorded the first delivery');
        server.recordReport(id, reportId, message, confirmed);
      }, directionReports: server.actions.directionReports });
    await watch.execute(owner, 'watch.start', { mode: 'immediate' });
    const finished = vi.fn();
    const dispatch = createDispatchResultsRuntime({
      dataDir, fetchImpl, buildOpenCodeUrl: route => `http://opencode.test${route}`, getOpenCodeAuthHeaders: () => ({}),
      watchReports: { ...watch.reports, pendingChildren: id => {
        if (id === owner) finished();
        return watch.reports.pendingChildren(id);
      } },
      globalEventHub: { subscribeEvent: () => () => {}, subscribeStatus: () => () => {} }, now: () => 1000, quietMs: 0, retryDelayMs: () => 60_000,
    });
    dispatch.start();
    return { watch, dispatch, stop: async () => {
      try {
        await vi.waitFor(() => expect(finished).toHaveBeenCalled());
      } finally {
        dispatch.stop();
        await dispatch.flush();
        watch.stop();
      }
    } };
  };
  let runtime = await run();
  try {
    await vi.waitFor(() => expect(admissions.length).toBe(1));
    await runtime.stop();
    restart();
    runtime = await run();
    await vi.waitFor(() => expect(posted.size).toBe(1));
    await runtime.stop();
    restart();
    runtime = await run();
    await vi.waitFor(() => expect(runtime.dispatch.pending()[0]?.afterIdleId).toBe('end2'));
    const [first, second] = [...posted];
    expect(posted.size).toBe(2);
    expect(admissions).toEqual([[first, 'first'], [first, 'first'], [first, 'first'], [second, 'second']]);
    for (const [direction, id, included, excluded, tokens] of [[a, first, 'First answer', 'Second answer', 14], [b, second, 'Second answer', 'First answer', 19]]) {
      const { events } = await runtime.watch.execute(owner, 'watch.read', { direction: direction.ref });
      expect(events).toMatchObject([{ id, text: expect.stringContaining(included) }]);
      expect(events[0].text).not.toContain(excluded);
      if (proof === 'failure' && id === second) expect(events[0].state).toBe('error');
      expect(await detail(direction.id)).toMatchObject({ evidence: [{ id }], stats: { tokens } });
    }
  } finally {
    await runtime.stop();
  }
});

it.each(['backlog', 'passed', 'passed-page', 'held', 'held-page', 'failure', 'compact', 'same', 'shared', 'reminder', 'unsigned', 'archived',
  'continued', 'no-report', 'held-no-report', 'held-mismatch', 'replay', 'shared-users', 'passed-continued-page', 'passed-again', 'held-early'])(
  'keeps recovered evidence on its own side of a parent prompt: %s', async (kind) => {
    const { directions: [a, b] } = await digest({ tracks: [open, { ...open, id: 'docs' }] });
    const pathToEntry = path.join(dataDir, 'dispatch-results.json');
    const held = kind.startsWith('held') || kind === 'reminder';
    const continued = kind === 'continued' || kind === 'no-report' || kind === 'passed-continued-page';
    const paged = kind.endsWith('-page');
    const unproved = paged || kind === 'held-mismatch';
    const records = [];
    const admissions = [];
    const posts = [];
    const lost = new Set();
    const childNotes = [];
    let connected = false;
    let recovering = false;
    let placement = { openchamber: { kind: 'operator-child', parentID: owner } };
    const row = (type, id, at, data) => ({ type, id, time: { created: at }, ...data });
    const idle = (id, at, outcome = 'succeeded') => row('idle', id, at, { outcome });
    const reply = (text, at, amount) => row('assistant', text, at, {
      content: [{ type: 'text', text }], cost: amount, tokens: { input: amount, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    });
    const job = { kind: 'job', id: 'job_1', label: 'work' };
    const boundary = () => records.findLast(item => item.type === 'idle')?.id ?? null;
    const say = async (input, at) => createSessionReport({
      readSession: async () => ({ metadata: placement }), readWork: async () => [job], readLastIdleId: async () => boundary(), now: () => at,
      updateSessionMetadata: async (_, update) => {
        placement = mergeMetadataPatch(placement, update(placement));
        return { changed: true };
      },
    }).report(input, child);
    const fetchImpl = async (url, init) => {
      const { pathname, searchParams } = new URL(url);
      const json = data => Response.json({ data });
      if (pathname === '/api/session/active') return json({});
      if (pathname === '/api/experimental/job') return json([{ ...job, sessionID: child, time: { started: 10 }, status: 'running' }]);
      if (pathname === `/api/session/${child}`) return json({
        id: child, metadata: placement, permissions: [{ action: 'openchamber_report', effect: 'allow' }],
        time: recovering && kind === 'archived' ? { archived: 40 } : {},
      });
      if (pathname === `/api/session/${child}/message`) {
        const offset = Number(searchParams.get('cursor') ?? 0);
        const data = [...records].reverse().slice(offset, offset + 50);
        return Response.json({ data, cursor: { next: offset + data.length < records.length ? String(offset + data.length) : null } });
      }
      if (pathname === `/api/session/${child}/inbox`) return json([]);
      if (pathname === `/api/session/${child}/synthetic`) {
        childNotes.push(JSON.parse(init.body));
        return json({});
      }
      if (pathname === `/api/session/${owner}/synthetic`) {
        const message = JSON.parse(init.body);
        posts.push(message);
        if (recovering && !lost.has(message.id)) {
          lost.add(message.id);
          throw new Error('Lost acknowledgement');
        }
        return json({ id: message.id, type: 'synthetic', payload: message });
      }
      throw new Error(`Unexpected request ${pathname}`);
    };
    const run = async (prepare, tick = true) => {
      restart();
      connected = false;
      const watch = createWatchRuntime({
        dataDir, lead: { known: id => id === owner, check: async id => id === owner }, archiveState: async () => 'active',
        send: async () => { throw new Error('Unexpected batch'); }, directionReports: server.actions.directionReports,
        recordReport: (id, reportId, message, confirmed) => {
          admissions.push({ id: reportId, ...structuredClone(message) });
          server.recordReport(id, reportId, message, confirmed);
          if (recovering && kind === 'replay' && !lost.has(reportId)) {
            lost.add(reportId);
            throw new Error('Interrupted after Lead recorded this segment');
          }
        },
      });
      const finished = vi.fn();
      const dispatch = createDispatchResultsRuntime({
        dataDir, fetchImpl, buildOpenCodeUrl: route => `http://opencode.test${route}`, getOpenCodeAuthHeaders: () => ({}),
        globalEventHub: { subscribeEvent: () => () => {}, subscribeStatus: () => () => {}, isConnected: () => connected },
        watchReports: { ...watch.reports, pendingChildren: id => {
          if (id === owner) finished();
          return watch.reports.pendingChildren(id);
        } },
        now: () => 1000, quietMs: 0, retryDelayMs: () => 60_000, settleRecheckMs: 60_000,
      });
      try {
        if (!admissions.length) await watch.execute(owner, 'watch.start', { mode: 'immediate' });
        await dispatch.load();
        if (prepare) await prepare(dispatch);
        if (tick) {
          connected = true;
          dispatch.start();
          await vi.waitFor(() => expect(finished).toHaveBeenCalled());
        }
        const events = async direction => (await watch.execute(owner, 'watch.read', { direction })).events;
        return { entry: structuredClone(dispatch.pending()[0]), first: await events(a.ref), second: await events(b.ref), all: watch.read(owner, {}).events };
      } finally {
        dispatch.stop();
        await dispatch.flush();
        watch.stop();
      }
    };
    const register = (dispatch, dir, id, at, create = false) => {
      const action = create ? 'session.create' : 'session.send';
      const returns = createResultReturns({ dispatchResults: dispatch, readSession: async () => ({ metadata: placement }) });
      const delivery = returns.assertReturnResult(action, { prompt: 'Check', ownWork: create, returnResult: true }, owner);
      return send(dir.ref, id, action, async () => {
        const result = { sessionId: child, directory: dataDir, assignmentId: id, action: create ? 'create' : 'send',
          promptDispatched: true, ownedBySender: !create, baselineIdleRecordId: boundary() };
        expect((await returns.scheduleResultDelivery(result, delivery, at)).status).toBe('pending');
        return result;
      });
    };
    const first = await run(async dispatch => {
      await register(dispatch, a, 'first', 1, true);
      records.push(row('user', 'first', 10), reply('Original', 11, 10));
      if (!held) await say({ state: 'waiting', summary: 'Waiting', waitingFor: 'work', minutes: 5 }, 11);
      records.push(idle('end1', 12));
    });
    expect(first.entry.afterIdleId).toBe('end1');
    if (held) {
      expect(first.entry.held.assignment.id).toBe('first');
      expect(childNotes.map(note => note.metadata.reason)).toEqual(['no-status']);
      if (kind !== 'reminder') {
        delete first.entry.held.assignment;
        if (kind === 'held-mismatch') first.entry.held.bodies = ['Original from an older turn'];
        if (kind === 'held-early') first.entry.checkIn = { messageId: 'msg_savedreminder', reason: 'no-status', text: 'Report' };
        await writeFile(pathToEntry, JSON.stringify({ version: 1, entries: [first.entry] }));
      }
    } else expect(first.entry.waiting.at).toBe(11);
    if (!held && kind !== 'compact') {
      records.push(row('synthetic', 'wake', 20), reply('Background', 21, 7));
      if (kind === 'same') await say({ state: 'done', summary: 'Continued' }, 21);
      if (kind !== 'shared') records.push(idle('resume', 22, kind === 'failure' ? 'failed' : 'succeeded'));
      if (kind.startsWith('passed')) expect((await run()).entry.passed).toEqual(['Background']);
      if (kind === 'passed-again') {
        records.push(row('synthetic', 'wake-again', 23), reply('More work', 24, 4), idle('more', 25));
        expect((await run()).entry.passed).toEqual(['Background', 'More work']);
      }
    }
    if (kind === 'same') {
      await run();
      expect(admissions.map(note => note.metadata.assignment.tokens)).toEqual([10, 17]);
      expect((await detail(a.id)).stats.tokens).toBe(17);
      return;
    }
    if (kind === 'compact' || kind === 'backlog') records.push(row('compaction', 'shrink', 23), idle('compact', 24));
    const queued = await run(dispatch => register(dispatch, b, 'second', 29), false);
    expect(queued.entry.asked).toEqual([{ id: 'second' }]);
    expect(queued.entry.id).toBe(first.entry.id);
    records.push(row('user', 'second', 30, kind === 'unsigned' ? {} : { metadata: { openchamber: { promptedBy: { sessionID: owner } } } }));
    if (kind === 'shared-users') records.push(row('user', 'third', 31));
    if (paged) for (let n = 0; n < 46; n++) records.push(reply(`step${n}`, 31, 0));
    records.push(reply('New answer', 32, 20));
    if (continued && kind !== 'no-report') await say({ state: 'waiting', summary: 'Still waiting', waitingFor: 'work', minutes: 4 }, 32);
    else if (!kind.endsWith('no-report')) await say({ state: 'done', summary: 'New result' }, 32);
    records.push(idle('end2', 33));
    recovering = true;
    let result = await run();
    for (let i = 0; i < 2 && result.entry?.messageId; i++) {
      expect(result.entry.outgoing.text).toBe(admissions.at(-1).text);
      result = await run();
    }
    if (kind === 'archived') expect(result.entry).toBeUndefined();
    else expect(result.entry.afterIdleId).toBe('end2');
    for (const id of lost) {
      const attempts = (kind === 'replay' ? admissions : posts).filter(note => note.id === id);
      expect(attempts).toEqual([attempts[0], attempts[0]]);
    }
    if (kind === 'replay') expect(lost.size).toBe(2);
    if (kind.startsWith('shared')) {
      expect(result.second).toHaveLength(0);
      expect(admissions.at(-1).metadata.assignment).toBeUndefined();
      return;
    }
    const state = continued ? 'waiting' : kind === 'held-no-report' ? 'completed' : 'done';
    expect(result.second).toMatchObject([{ state, text: expect.stringContaining('New answer') }]);
    expect(result.second[0].text).not.toMatch(/Original|Background|session failed/);
    expect((await detail(b.id)).stats.tokens).toBe(20);
    expect(posts.at(-1)).toMatchObject({ resume: true, metadata: { wakesLead: true, assignment: { id: 'second' } } });
    const prior = result.all.filter(event => event.text.includes(held ? 'Original' : 'Background'));
    expect(prior).toHaveLength(kind === 'compact' ? 0 : 1);
    if (prior.length) {
      expect(prior[0].text).not.toContain('New answer');
      expect(result.first.some(event => event.id === prior[0].id)).toBe(!unproved);
      if (kind === 'failure') expect(prior[0].state).toBe('error');
      if (unproved) expect(admissions.find(note => note.id === prior[0].id).metadata.assignment).toBeUndefined();
    }
    if (kind === 'passed-again') {
      expect(prior[0].text).toContain('Background\n\nMore work');
      expect((await detail(a.id)).stats.tokens).toBe(21);
    } else if (!unproved) expect((await detail(a.id)).stats.tokens).toBe(held || kind === 'compact' ? 10 : 17);
    if (!held && kind !== 'failure') expect(new Set(posts.filter(note => note.resume).map(note => note.id)).size).toBe(1);
    if (kind === 'failure' || held) expect(lost.size).toBe(2);
    if (held) expect(childNotes).toHaveLength(1);
    if (continued) {
      expect(result.entry.waiting).toMatchObject({ since: 11, first: 5 });
      expect(result.entry.passed).toBeUndefined();
      recovering = false;
      records.push(row('synthetic', 'more', 40), reply('Later', 41, 3));
      await say({ state: 'done', summary: 'Finished' }, 41);
      records.push(idle('final', 42));
      const completed = await run();
      expect(completed.second).toHaveLength(paged ? 1 : 2);
      expect(completed.all.filter(event => event.text.includes('Later'))).toHaveLength(1);
      if (paged) expect(admissions.at(-1).metadata.assignment).toBeUndefined();
      expect(completed.second.every(event => !event.text.includes('Background'))).toBe(true);
      if (!paged) expect((await detail(b.id)).stats.tokens).toBe(23);
    }
  },
);
