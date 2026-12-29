import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { childBinding, grantChild, invalidateOwnership, openBoard } from '../boards/membership.js';
import { measureAssignment } from '../dispatch-results/assignment.js';
import { createDispatchResultsRuntime } from '../dispatch-results/runtime.js';
import { withAssignment } from '../openchamber-control/assignment.js';
import { createResultReturns } from '../openchamber-control/result-returns.js';
import { createSessionReport } from '../openchamber-control/session-report.js';
import { createSessionRefs } from '../openchamber-control/session-refs.js';
import { mergeMetadataPatch } from '../openchamber-sessions/session-metadata-store.js';
import { createWatchRuntime } from '../watch/runtime.js';
import { openOrchestrator } from '../orchestrator/database.js';
import { createSessionLeadServer } from './server.js';
import { directionHistory } from './direction-links.js';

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
const access = () => ({
  options: { contextSessionId: owner, controlToolAuthorized: true, contextMessageId: 'step', contextCallId: 'call' },
  memberRefs: vi.fn(async () => new Map([[child, { ref: 7, title: 'Reviewer' }]])),
  assignmentReceipts: vi.fn(async (_options, _mark, keys) => keys.map(() => ({ unavailable: 'missing' }))),
});
const inspect = (input, reads = access()) => server.actions.execute('lead.digest', input, owner, 'step', undefined, reads);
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
  expect((await inspect({ direction: ref })).direction).toMatchObject({ legacy: true, results: ['Smoke passed'] });
});

it('keeps a verified strand number on metadata-only and closed legacy tracks without upgrading their mark', async () => {
  const lead = metadata.get(owner).openchamber.lead;
  lead.digest = { tracks: [{ id: 'api', title: 'API', line: 'Pending' }], updatedAt: 3 };
  const { ref } = (await digest()).digest.tracks[0];
  const strand = { direction: ref, id: 'api', text: 'Keep legacy context. '.repeat(16).trim() };
  const verify = async () => {
    expect((await brief()).strands).toEqual([strand]);
    expect(await inspect({ direction: ref })).toMatchObject({ direction: { legacy: true }, brief: { status: 'bound', text: strand.text } });
  };
  const db = openOrchestrator(dataDir);
  try {
    expect((await brief({ direction: ref, text: strand.text })).applied.strands).toEqual([strand]);
    await verify();
    expect(db.all('SELECT * FROM lead_directions WHERE owner=?', [owner])).toEqual([]);
    await track({ ref, close: true });
    restart();
    await verify();
    const current = metadata.get(owner).openchamber.lead;
    expect(await server.readBriefForEntry(owner, current)).toContain(strand.text);
    expect(JSON.parse(db.get('SELECT body FROM lead_directions WHERE owner=?', [owner]).body)).not.toHaveProperty('mark');
    current.at++;
    expect((await brief()).strands[0]).not.toHaveProperty('direction');
    expect((await inspect({ direction: ref })).brief.status).toBe('unavailable');
  } finally { db.close(); }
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

it('returns just the committed progress changes and leaves the full brief and digest readable', async () => {
  const { directions: [a, b] } = await digest({ tracks: [open, { ...open, id: 'docs' }, { ...open, id: 'other' }] });
  const saved = await brief({ strands: [{ direction: a.ref, text: '  Check fit  ' }, { direction: b.ref, text: 'Publish' }] });
  expect(saved.applied.strands).toEqual([{ id: a.id, direction: a.ref, text: 'Check fit' }, { id: b.id, direction: b.ref, text: 'Publish' }]);
  expect(JSON.stringify(saved)).not.toContain('Keep the desktop layout');
  const changed = await digest({ tracks: [{ ref: b.ref, close: true, line: 'Published', results: ['Ready', 'Ready'] }, { ref: a.ref, line: '  -  Test   phones ' }] });
  expect(changed.applied.tracks).toMatchObject([
    { id: b.id, ref: b.ref, state: 'closed', change: 'closed', line: 'Published', goal: 'Fit phones', results: ['Ready'], closedAt: expect.any(Number) },
    { id: a.id, ref: a.ref, state: 'active', change: 'updated', line: 'Test phones' },
  ]);
  expect(changed.tracks).toEqual([a.id, 'other']);
  restart();
  expect(await inspect({ direction: b.ref })).toMatchObject({ direction: { state: 'closed' }, brief: { status: 'bound', text: 'Publish' } });
  const reopened = await track({ ref: b.ref, reopen: true, results: ['Ready', 'Checked'] });
  expect(reopened.applied.tracks).toMatchObject([{ change: 'reopened', line: 'Published', results: ['Checked'], resultCount: 2, read: { parameters: { direction: b.ref } } }]);
  const first = await inspect({ direction: b.ref, limit: 1 });
  expect(first.direction.results).toEqual(['Ready']);
  expect((await inspect({ direction: b.ref, cursor: first.cursor })).direction.results).toEqual(['Checked']);
  expect((await brief({ direction: b.ref, close: true })).applied.strands).toEqual([{ id: b.id, direction: b.ref, closed: true }]);
  expect((await inspect({ direction: b.ref })).brief.status).toBe('absent');
  expect((await inspect({ direction: a.ref })).brief.status).toBe('bound');
  await brief({ strands: [{ id: a.id, text: 'Written by ID' }] });
  expect((await inspect({ direction: a.ref })).brief).toMatchObject({ status: 'unverified', text: 'Written by ID' });
  expect((await brief()).strands).toEqual([{ id: a.id, text: 'Written by ID' }]);
});

it('distinguishes a missing file, read failure and duplicate sections without changing the brief or issuing refs', async () => {
  const { directions: [{ ref, id }] } = await track(open);
  const { file } = await brief({ direction: ref, text: 'Keep' });
  const db = openOrchestrator(dataDir);
  try {
    db.run('UPDATE local_refs SET ref=88 WHERE caller=? AND kind=? AND id=?', [owner, 'direction', id]);
    expect((await brief()).strands).toEqual([{ id, text: 'Keep' }]);
    expect((await inspect({ direction: 88 })).brief).toEqual({ status: 'unavailable' });
    expect(db.all("SELECT ref FROM local_refs WHERE caller=? AND kind='direction'", [owner])).toEqual([{ ref: 88 }]);
  } finally { db.close(); }
  await writeFile(file, `Keep\n\n<!-- lead strands: set and closed with lead.brief strands -->\n\n## Strands\n\n### ${id}\n\nA\n\n### ${id}\n\nB`);
  expect((await inspect({ direction: 88 })).brief).toEqual({ status: 'ambiguous', count: 2 });
  await rename(file, `${file}.original`);
  expect((await inspect({ direction: 88 })).brief).toEqual({ status: 'no-brief' });
  await mkdir(file);
  expect((await inspect({ direction: 88 })).brief).toEqual({ status: 'unavailable' });
});

it('validates a direction read separately from every write and checks the live caller mark', async () => {
  const { directions: [{ ref }] } = await track(open);
  const before = structuredClone(metadata.get(owner));
  const ordinary = await digest();
  for (const fields of [{ cursor: '' }, { direction: null, cursor: '', limit: false }, { direction: [], limit: {} }]) {
    expect(await digest(fields)).toEqual(ordinary);
  }
  for (const fields of [{ direction: '1' }, { direction: 0 }, { limit: 1 }, { cursor: '0' }, { direction: ref, cursor: 'invalid' },
    { direction: ref, cursor: '' }, { cursor: '0', tracks: [] }, { direction: false, limit: -1, news: ['Bad'] },
    { direction: ref, limit: 0 }, { direction: ref, limit: 21 }, { direction: ref, tracks: [] }, { direction: ref, news: ['Do not save'] },
    { direction: ref, questions: [] }, { direction: ref, suggestions: [] }, { direction: ref, sessionId: other }]) await expect(inspect(fields)).rejects.toThrow();
  expect(metadata.get(owner)).toEqual(before);
  await expect(digest({ direction: ref })).rejects.toMatchObject({ status: 403 });
  for (const options of [{ contextCallId: '' }, { controlToolAuthorized: false }, { contextSessionId: other }, { contextPoolFence: {} }, { hubCaller: true }]) {
    const denied = access();
    Object.assign(denied.options, options);
    await expect(inspect({ direction: ref }, denied)).rejects.toSatisfy(error => (error.statusCode ?? error.status) === 403);
    expect(denied.assignmentReceipts).not.toHaveBeenCalled();
  }
  expect(await digest({ direction: null, cursor: '', limit: null, news: ['Still supported'] })).toMatchObject({ saved: true });
  const secret = 'do not return private material';
  for (const data of [{ [secret]: 1 }, { tracks: [{ id: secret, line: 'X' }] }, { news: [secret.repeat(20)] }]) {
    await expect(digest(data)).rejects.not.toThrow(secret);
  }
  const reads = access();
  reads.assignmentReceipts.mockRejectedValue(new Error('Current access denied'));
  await expect(inspect({ direction: ref }, reads)).rejects.toThrow('Current access denied');
  expect(reads.assignmentReceipts).toHaveBeenCalledWith(reads.options, 1, []);
  metadata.get(owner).openchamber.lead.at = 2;
  await expect(server.actions.checkDirection(owner, ref)).rejects.toMatchObject({ status: 409 });
  await expect(digest({ questions: [{ ...card, direction: ref }] })).rejects.toMatchObject({ status: 409 });
  metadata.set(owner, { openchamber: { lead: { at: 2 } } });
  restart();
  await expect(inspect({ direction: ref })).rejects.toMatchObject({ status: 409 });
  await expect(track({ ref, reopen: true })).rejects.toMatchObject({ status: 409 });
  await expect(brief({ direction: ref, text: 'From another mark' })).rejects.toMatchObject({ status: 409 });
  metadata.set(owner, {});
  await expect(inspect({ direction: ref })).rejects.toMatchObject({ status: 409 });
});

it('keeps an explicit assignment and citation from reviving restricted work after a Lead is re-marked', async () => {
  const { directions: [a] } = await track(open);
  server.actions.assign(owner, 'old-work', child, a.id, 100);
  report('prior-report', 'old-work');
  metadata.set(owner, { openchamber: { lead: { at: 2 } } });
  restart();
  const { directions: [b] } = await track({ ...open, assignmentIds: ['old-work'], reportIds: ['prior-report'] });
  const page = await inspect({ direction: b.ref });
  expect(page).toMatchObject({ members: [], assignments: [{ dispatch: { unavailable: 'denied' } }], citations: [{ unavailable: 'denied' }] });
  expect(JSON.stringify(page)).not.toMatch(/old-work|prior-report|Reviewer|ses_child/);
});

it('distinguishes metadata already committed from validation refusal when journaling fails', async () => {
  const { directions: [a] } = await track(open);
  const db = openOrchestrator(dataDir);
  try {
    db.exec("CREATE TRIGGER reject_history BEFORE UPDATE ON lead_directions BEGIN SELECT RAISE(ABORT,'journal unavailable'); END");
    await expect(track({ ref: a.ref, line: 'Already stored' })).rejects.toThrow('digest was saved');
    expect((await digest()).digest.tracks[0].line).toBe('Already stored');
  } finally { db.close(); }
});

it('reports an unconfirmed close after a journal failure and resumes from the last saved progress', async () => {
  const { directions: [a], applied } = await track({ ...open, results: ['Verified'] });
  const db = openOrchestrator(dataDir);
  try {
    db.exec(`CREATE TRIGGER reject_close BEFORE UPDATE ON lead_directions WHEN json_extract(new.body,'$.closedAt') IS NOT NULL
      BEGIN SELECT RAISE(ABORT,'journal unavailable'); END`);
    await expect(track({ ref: a.ref, close: true, line: 'Not journaled', results: ['Lost'] })).rejects.toThrow('digest was saved');
    restart();
    expect((await digest()).digest.tracks).toEqual([]);
    const page = await inspect({ direction: a.ref });
    expect(page.direction).toMatchObject({ state: 'unconfirmed', line: open.line, closedAt: null, updatedAt: applied.tracks[0].updatedAt, results: ['Verified'] });
    await expect(server.actions.checkDirection(owner, a.ref)).rejects.toThrow();
    const resumed = await track({ ref: a.ref, reopen: true, line: 'Recheck' });
    expect(resumed.applied.tracks[0]).toMatchObject({ change: 'reopened', state: 'active', line: 'Recheck' });
    restart();
    expect((await inspect({ direction: a.ref })).direction).toMatchObject({ state: 'active', line: 'Recheck', results: ['Verified'] });
  } finally { db.close(); }
});

it('lets a former child read only its own current Lead directions without reopening contact access', async () => {
  const db = openOrchestrator(dataDir);
  const reads = access();
  try {
    openBoard(db, 'previous', other, 'Old board');
    grantChild(db, 'previous', owner);
    const localRefs = { lookup: vi.fn(), issue: vi.fn() };
    const get = vi.fn(async ({ sessionID }) => ({ id: sessionID, location: { directory: dataDir }, metadata: metadata.get(sessionID) }));
    const refs = createSessionRefs({
      boards: { local: () => true, sessionBinding: id => childBinding(db, id) }, localRefs, isHiddenSession: () => false,
      getClient: async () => ({ session: { get }, agent: { list: async () => ({ data: [{ permissions: [] }] }) } }),
    });
    reads.memberRefs = refs.memberRefs;
    const { directions: [a] } = await track(open);
    const read = () => inspect({ direction: a.ref }, reads);
    await expect(read()).rejects.toMatchObject({ statusCode: 403 });
    invalidateOwnership(db, owner, other);
    expect(childBinding(db, owner)).toBe('retired');
    expect(await read()).toMatchObject({ members: [], assignments: [] });
    expect(reads.assignmentReceipts).toHaveBeenCalledWith(reads.options, 1, []);
    await expect(refs.directoryView(reads.options, false)).rejects.toMatchObject({ statusCode: 403 });
    await expect(refs.memberRefs(reads.options, 1, [child], undefined)).rejects.toMatchObject({ statusCode: 403 });
    await expect(refs.memberRefs(reads.options, 1, [child], 2)).rejects.toMatchObject({ statusCode: 403 });
    expect(localRefs.lookup).not.toHaveBeenCalled();
    expect(localRefs.issue).not.toHaveBeenCalled();
    const meta = metadata.get(owner).openchamber;
    for (const extra of [{ parentID: other }, { kind: 'operator-child' }, { kind: 'workflow-agent' }, { poolId: 'old' }, { remoteOwner: {} }]) {
      metadata.set(owner, { openchamber: { ...meta, ...extra } });
      await expect(read()).rejects.toMatchObject({ statusCode: 403 });
    }
  } finally { db.close(); }
});

it('shows an authorized independent review receipt without a contact or a directory', async () => {
  const db = openOrchestrator(dataDir);
  const reads = access();
  try {
    const { directions: [a] } = await track(open);
    db.run('INSERT INTO board_reviewers VALUES(?)', [child]);
    server.actions.assign(owner, 'review', child, a.id, 1);
    const localRefs = { issue: vi.fn(), lookup: vi.fn(() => 99) };
    const get = async ({ sessionID }) => ({ id: sessionID, title: 'Private title', location: { directory: dataDir },
      metadata: sessionID === owner ? metadata.get(owner) : { openchamber: { kind: 'operator-child', parentID: owner } } });
    const refs = createSessionRefs({
      boards: { local: () => true, sessionBinding: id => childBinding(db, id) }, localRefs, isHiddenSession: () => false,
      getClient: async () => ({ session: { get }, agent: { list: async () => ({ data: [{ permissions: [] }] }) } }),
    });
    reads.memberRefs = refs.memberRefs;
    reads.assignmentReceipts.mockResolvedValue([{ operation: 4, action: 'session.create', state: 'completed', receipt: {
      sessionId: child, assignmentId: 'review', promptDispatched: true, atDispatch: { prompt: 'dispatched', registration: 'registered', direction: 'linked' },
    } }]);
    const page = await inspect({ direction: a.ref }, reads);
    expect(page.assignments[0]).toMatchObject({ assignmentId: 'review', dispatch: { operation: 4, action: 'session.create' } });
    expect(page.members).toEqual([{ sessionId: child, machineId: null, ref: null }]);
    expect(JSON.stringify(page)).not.toMatch(/directory|Private title/);
    expect(localRefs.lookup).not.toHaveBeenCalled();
    expect(localRefs.issue).not.toHaveBeenCalled();
  } finally { db.close(); }
});

it('projects dispatch facts once and keeps legacy, partial, unknown and cross-direction evidence separate', async () => {
  const { directions: [a, b] } = await digest({ tracks: [open, { ...open, id: 'docs' }] });
  server.actions.assign(owner, 'legacy', child, a.id, 1);
  server.actions.assign(owner, 'elsewhere', child, b.id, 2);
  server.actions.assign(owner, 'current', child, a.id, 3);
  const linked = await track({ ref: a.ref, assignmentIds: ['elsewhere', 'legacy', 'legacy'] });
  expect(linked.applied.tracks[0].assignmentIds).toEqual(['elsewhere', 'legacy']);
  expect((await track({ ref: a.ref, assignmentIds: ['legacy'] })).applied.tracks[0]).not.toHaveProperty('assignmentIds');
  const reads = access();
  const facts = { prompt: 'dispatched', registration: 'failed', direction: 'linked' };
  reads.assignmentReceipts.mockImplementation(async (_options, _mark, keys) => keys.map(({ assignmentId }, i) => ({
    operation: i + 1, action: 'session.send', state: i === 2 ? 'unknown' : 'completed',
    receipt: { sessionId: child, assignmentId, promptDispatched: true, ref: 7,
      ...(i === 2 ? { resultDelivery: { status: 'pending' } } : { direction: i ? b.ref : a.ref, atDispatch: { ...facts, directionId: i ? b.id : a.id } }) },
  })));
  const { assignments } = await inspect({ direction: a.ref }, reads);
  expect(assignments).toHaveLength(3);
  expect(assignments[0].dispatch).toEqual({ operation: 1, action: 'session.send', state: 'completed', receipt: { atDispatch: facts } });
  expect(assignments[1]).toMatchObject({ link: 'explicit', dispatch: { receipt: { atDispatch: { ...facts, directionId: b.id }, direction: b.ref } } });
  expect(assignments[2].dispatch).toMatchObject({ operation: 3, state: 'unknown', receipt: { legacy: true, promptDispatched: true, resultDelivery: { status: 'pending' } } });
  expect(assignments[2].dispatch.receipt).not.toHaveProperty('atDispatch');
});

it('looks up one existing member number per distinct current contact and rejects losing the Lead mark', async () => {
  const reads = access();
  let target = { memberId: 'm', owner, mark: 1 };
  const record = { id: child, location: { directory: dataDir }, metadata: { openchamber: { kind: 'operator-child', parentID: owner } } };
  const get = vi.fn(async ({ sessionID }) => sessionID === owner ? { id: owner, location: record.location, metadata: metadata.get(owner) } : record);
  const refs = { lookup: vi.fn(() => null), issue: vi.fn() };
  const { memberRefs } = createSessionRefs({
    boards: { local: () => true, sessionBinding: id => id === owner ? null : target }, localRefs: refs, isHiddenSession: () => false,
    getClient: async () => ({ session: { get }, agent: { list: async () => ({ data: [{ permissions: [] }] }) } }),
  });
  const contacts = () => memberRefs(reads.options, 1, Array(40).fill(child));
  expect((await contacts()).get(child).ref).toBeNull();
  expect(get).toHaveBeenCalledTimes(3);
  expect(refs.lookup).toHaveBeenCalledOnce();
  target = 'retired';
  expect((await contacts()).size).toBe(0);
  target = { memberId: 'new', owner, mark: 2 };
  expect((await contacts()).size).toBe(0);
  target.mark = 1;
  refs.lookup.mockReturnValue(93);
  expect((await contacts()).get(child).ref).toBe(93);
  expect(refs.issue).not.toHaveBeenCalled();
  metadata.get(owner).openchamber.lead.at++;
  await expect(contacts()).rejects.toMatchObject({ statusCode: 403 });
});

it('keeps legacy links distinct, reads Watch summaries without admitting deliveries and denies restricted citations', async () => {
  const { directions: [{ ref, id }] } = await track(open);
  server.actions.assign(owner, 'old', child, null, 1);
  server.actions.assign(owner, 'hidden', child, id, 2);
  const watch = createWatchRuntime({
    dataDir, archiveState: async () => 'active', readUsage: async () => undefined, send: async () => { throw new Error('Unexpected batch'); },
    lead: { known: () => true, check: async () => true }, recordReport: server.recordReport,
  });
  const db = openOrchestrator(dataDir);
  try {
    for (const key of ['old', 'hidden']) {
      const text = `Summary for ${key}`;
      await watch.reports.accept(owner, `report-${key}`, { text: `${text}\n\n${'Detail'.repeat(500)}`, metadata: {
        sessionID: child, state: 'completed', status: 'done', summaryChars: text.length, assignment: { id: key, started: 1, ended: 2 },
      } }, true);
    }
    report('cited');
    report('wrong-machine', 'old', 5, 'node');
    await track({ ref, assignmentIds: ['old'], reportIds: ['report-hidden', 'cited'] });
    const reads = access();
    reads.assignmentReceipts.mockImplementation(async (_options, _mark, keys) => keys.map(key =>
      ({ unavailable: key.assignmentId === 'hidden' ? 'denied' : 'missing' })));
    const content = () => ['lead_assignments', 'lead_facts', 'lead_directions', 'watch_subscriptions', 'watch_events', 'watch_deliveries', 'local_refs', 'control_operations']
      .map(table => db.all(`SELECT * FROM ${table}`));
    const before = content();
    const result = await inspect({ direction: ref }, reads);
    expect(content()).toEqual(before);
    expect(reads.assignmentReceipts).toHaveBeenCalledTimes(1);
    expect(reads.assignmentReceipts.mock.calls[0][2]).toHaveLength(2);
    expect(result.assignments).toMatchObject([
      { dispatch: { unavailable: 'denied' } },
      { link: 'explicit', assignmentId: 'old', dispatch: { unavailable: 'missing' }, reports: [{ reportId: 'report-old', state: 'done', source: 'summary', summary: 'Summary for old', truncated: true }] },
    ]);
    expect(result.citations).toMatchObject([{ unavailable: 'denied' }, { reportId: 'cited', unavailable: 'watch' }]);
    expect(JSON.stringify(result)).not.toMatch(/hidden|wrong-machine|Detail/);
    expect(watch.read(owner, { reportId: 'report-old' }).events[0].text).toContain('Detail');
  } finally { db.close(); watch.stop(); }
});

it('pages exact assignments across restarts with equal timestamps, missing reports and a separate direction', async () => {
  const { directions: [a, b] } = await digest({ tracks: [open, { ...open, id: 'other' }] });
  for (let i = 0; i < 43; i++) {
    const key = `p${String(i).padStart(2, '0')}`;
    server.actions.assign(owner, key, child, a.id, 100);
    if (i < 42) report(`r${i}`, key);
  }
  server.actions.assign(owner, 'other', child, b.id, 100);
  for (let i = 0; i < 4; i++) report(`repeat${i}`, 'p41');
  const reads = access();
  const first = await inspect({ direction: a.ref, limit: 20 }, reads);
  const db = openOrchestrator(dataDir);
  try {
    const plans = [];
    const history = directionHistory({ database: () => ({ all: (sql, args) => {
      plans.push(db.all(`EXPLAIN QUERY PLAN ${sql}`, args).map(row => row.detail).join('\n'));
      return db.all(sql, args);
    } }) }, owner, a);
    const page = history.page(21);
    history.reports(page.map(row => row.assignmentId), []);
    expect(plans).toHaveLength(2);
    expect(plans[0]).toContain('lead_assignment_direction');
    expect(plans[1]).toMatch(/lead_fact_assignment .*owner=\? AND <expr>=\?/);
    expect(plans.join('\n')).not.toMatch(/SCAN (?:lead_assignments|lead_facts|a |f )/);
  } finally { db.close(); }
  expect(first.members).toMatchObject([{ sessionId: child, ref: 7 }]);
  expect(first.assignments[0]).toMatchObject({ reportStatus: 'missing', assignmentId: 'p42' });
  expect(first.assignments[1]).toMatchObject({ assignmentId: 'p41', reports: [{ reportId: 'repeat3' }, { reportId: 'repeat2' }], reportsTruncated: true });
  expect(first.assignments).toHaveLength(20);
  expect(first.hasMore).toBe(true);
  restart();
  await expect(inspect({ direction: b.ref, cursor: first.cursor })).rejects.toThrow('cursor');
  const second = await inspect({ direction: a.ref, limit: 20, cursor: first.cursor }, reads);
  const third = await inspect({ direction: a.ref, cursor: second.cursor }, reads);
  expect(second).not.toHaveProperty('brief');
  expect(third).toMatchObject({ hasMore: false, cursor: null });
  const keys = [...first.assignments, ...second.assignments, ...third.assignments].map(item => item.assignmentId);
  expect(new Set(keys).size).toBe(43);
  expect(keys.at(-1)).toBe('p00');
  expect(reads.assignmentReceipts).toHaveBeenCalledTimes(3);
  expect(reads.memberRefs).toHaveBeenCalledTimes(3);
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
