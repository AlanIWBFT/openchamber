import fs, { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mergeMetadataPatch } from '../openchamber-sessions/session-metadata-store.js';
import { createSessionKnowledgeRuntime, KNOWLEDGE_ENTRY_KEYS } from '../session-knowledge/runtime.js';
import { createManagedSessionKnowledgeRuntime } from '../session-knowledge/managed-runtime.js';
import { readBriefDocument, renderBrief, withoutBindings } from './brief-document.js';
import { createLeadBriefStore } from './brief-store.js';
import { leadBriefEntry } from './guidance.js';
import { createLeadJournal } from './journal.js';
import { createSessionLeadServer } from './server.js';

const owner = 'ses_lead';
const key = KNOWLEDGE_ENTRY_KEYS.leadBrief;
const mark = 1_700_000_000_000;
const createError = (message, status) => Object.assign(new Error(message), { status });
const root = '# Goal\nKeep offline mode. User approved model A only. No uploads.';
const text = i => `History ${i}: ${'验收记录。'.repeat(96)}`;
const held = new Map();
const put = vi.fn(async (_id, _dir, name, value) => held.set(name, value));
const access = {
  options: { contextSessionId: owner, contextMessageId: 'msg_lead', contextCallId: 'call_direction', controlToolAuthorized: true },
  memberRefs: async () => new Map(), assignmentReceipts: async () => [],
};
let dataDir, metadata, server, knowledge, briefs, journal, handler, rules, readLeadBrief;
const resolveSessionDirectory = vi.fn(async () => dataDir);
const readSessionMetadata = vi.fn(async () => metadata);
const readAgentRules = vi.fn(async () => {
  if (rules instanceof Error) throw rules;
  return rules;
});
const start = () => {
  server = createSessionLeadServer({
    dataDir, createError, readSessionMetadata, readOverviewLocale: async () => 'en',
    entries: () => [], complete: () => true, indexed: () => undefined, listPools: () => [], readWatch: () => [],
    resolveSessionDirectory,
    updateMetadata: async (_id, decide) => {
      const patch = decide(metadata);
      if (patch) metadata = mergeMetadataPatch(metadata, patch);
      return { changed: Boolean(patch) };
    },
    syncBriefEntry: (...args) => knowledge.syncLeadBrief(...args),
  });
  server.registerRoutes({ post: (url, _json, callback) => {
    if (url.endsWith('/lead-compaction')) handler = callback;
  } }, { json: () => null }, () => true);
  readLeadBrief = vi.fn(server.readBriefForEntry);
  knowledge = createSessionKnowledgeRuntime({
    readSessionMetadata, readLeadBrief, isSessionLinkingAvailable: () => true,
    resolveProjectId: async () => null, readAgentRules,
    instructionEntries: {
      list: async () => Array.from(held, ([key, value]) => ({ key, value })), put,
      remove: async (_id, _dir, name) => held.delete(name),
    },
  });
};
const sync = () => knowledge.sync(owner, dataDir);
const compact = () => handler({ body: { sessionID: owner } }, { json: body => body });
const call = (action, input = {}) => server.actions.execute(action, input, owner, undefined, undefined, access);
const brief = input => call('lead.brief', input);
const digest = input => call('lead.digest', input);
const writes = () => put.mock.calls.filter(call => call[2] === key).length;
const open = async count => {
  const tracks = Array.from({ length: count }, (_, i) => ({ create: true, id: `dir-${i}`, title: `Check ${i}`, line: 'Testing' }));
  const { directions } = await digest({ tracks });
  await brief({ strands: directions.map(({ ref }, i) => ({ direction: ref, text: text(i) })) });
  return directions.map(({ ref }) => ref);
};
const close = refs => digest({ tracks: refs.map(ref => ({ ref, close: true })) });

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'lead-brief-'));
  metadata = { openchamber: { lead: { at: mark } } };
  rules = [];
  held.clear();
  put.mockClear();
  readSessionMetadata.mockReset();
  resolveSessionDirectory.mockReset();
  briefs = createLeadBriefStore({ dataDir });
  journal = createLeadJournal(dataDir, createError);
  start();
});
afterEach(() => {
  journal.close();
  server.stop();
});

it('keeps the initial brief and later edits stable until compaction, and forgets it after a non-Lead compaction', async () => {
  await sync();
  await brief({ brief: root });
  await sync();
  expect(held.get(key)).toBe(leadBriefEntry(null));
  await compact();
  expect(held.get(key)).toBe(leadBriefEntry(root));
  await brief({ brief: '# Goal, edited' });
  await sync();
  expect(held.get(key)).toBe(leadBriefEntry(root));
  await compact();
  expect(held.get(key)).toBe(leadBriefEntry('# Goal, edited'));
  expect(writes()).toBe(3);
  metadata = {};
  await sync();
  await compact();
  expect(held.has(key)).toBe(false);
  expect(await briefs.readDelivered(owner)).toBeNull();
  metadata = { openchamber: { lead: { at: mark + 1 } } };
  await sync();
  expect(held.get(key)).toBe(leadBriefEntry('# Goal, edited'));
});

it('delivers shorter entries, recovers each full closed section and restores a reopened section after restart', async () => {
  await brief({ brief: root });
  const refs = await open(12);
  await close(refs.slice(0, 10));
  await brief({ strands: [{ create: true, id: 'notes', text: 'This stays.' }] });
  const stored = await briefs.read(owner);
  const full = leadBriefEntry(withoutBindings(stored));
  await sync();
  const delivered = held.get(key);
  expect(delivered).toContain(root);
  expect(delivered).toContain('This stays.');
  expect(delivered).toContain(text(10));
  expect(delivered).toContain(text(11));
  expect(delivered).toContain(`lead.digest({direction:${refs[0]}})`);
  expect(delivered).not.toContain('bindings');
  expect(full.length - delivered.length).toBeGreaterThan(4_500);
  expect(stored.length - withoutBindings(stored).length).toBe(573);
  for (const [i, direction] of refs.slice(0, 10).entries()) {
    expect(delivered).not.toContain(text(i));
    expect((await digest({ direction })).brief).toEqual({ status: 'bound', id: `dir-${i}`, text: text(i) });
  }
  expect((await brief()).strands[0]).toEqual({ id: 'dir-0', direction: refs[0], text: text(0) });
  const display = await server.actions.execute('lead.readBrief', { sessionId: owner }, null);
  expect(display.brief).toContain(text(0));
  expect(display.brief).not.toContain('<!--');
  expect(await briefs.read(owner)).toBe(stored);
  server.stop();
  start();
  await sync();
  await compact();
  expect(held.get(key)).toBe(delivered);
  expect(writes()).toBe(1);
  const snapshot = await briefs.readDelivered(owner);
  expect(snapshot.length).toBeLessThan(delivered.length);
  await brief({ direction: refs[0], text: `${text(0)} Edited` });
  await sync();
  expect(await briefs.readDelivered(owner)).toBe(snapshot);
  expect(writes()).toBe(1);
  const reopened = await digest({ tracks: [{ ref: refs[0], reopen: true }] });
  expect(reopened.applied.tracks[0].read.parameters.direction).toBe(refs[0]);
  await sync();
  expect(held.get(key)).toContain(`${text(0)} Edited`);
  expect(held.get(key)).not.toContain(text(1));
  expect(writes()).toBe(2);
});

it('keeps independent names, open questions, pending answers and current decisions; an id edit removes its binding', async () => {
  await brief({ brief: root, strands: [{ create: true, id: 'legacy', text: 'Unbound text' }] });
  const refs = await open(6);
  const question = { create: true, title: 'Choose', about: 'The desktop application needs a release policy before it can ship.', question: 'Release?', options: ['Yes', 'No'] };
  await digest({ tracks: [{ id: 'legacy', create: true, title: 'Legacy', line: 'Waiting' }],
    questions: [{ ...question, id: 'open', direction: refs[0] }, { ...question, id: 'pending', direction: refs[1] }] });
  const card = metadata.openchamber.lead.digest.questions[1];
  await server.actions.execute('lead.answer', { sessionId: owner, messageId: 'msg_pending', reply: {
    answers: [{ id: card.id, at: card.at, question: card.title, answer: 'Yes' }], suggestions: [],
  } }, null);
  await digest({ questions: [{ id: card.id, close: true }] });
  const choice = await call('lead.decisions', { direction: refs[2], topic: 'Release', decision: 'User confirmation required', reason: 'Policy' });
  await brief({ strands: [{ id: 'dir-3', text: text(3) }] });
  await close(refs);
  await digest({ tracks: [{ id: 'legacy', close: true }] });
  await sync();
  for (const i of [0, 1, 2, 3]) expect(held.get(key)).toContain(text(i));
  expect(held.get(key)).toContain('Unbound text');
  expect(held.get(key)).toContain(choice.decision);
  expect(held.get(key)).not.toContain(text(4));
  await call('lead.decisions', { direction: refs[4], topic: 'Scope', decision: 'Desktop only', reason: 'User scope' });
  await sync();
  expect(held.get(key)).toContain(text(4));
  expect(held.get(key)).toContain('Desktop only');
});

it('preserves the old text limits and legacy snapshots, and skips projections that cost more', async () => {
  await brief({ brief: root });
  const [direction] = await open(1);
  await brief({ direction, text: 'Ok' });
  await close([direction]);
  await briefs.writeDelivered(owner, '# Old snapshot');
  await sync();
  expect(held.get(key)).toBe(leadBriefEntry('# Old snapshot'));
  await compact();
  expect(held.get(key)).toContain('### dir-0\n\nOk');
  await briefs.writeDelivered(owner, '<!-- lead entry v1:broken -->\nStale body');
  await sync();
  expect(held.get(key)).toContain('### dir-0\n\nOk');
  expect(held.get(key)).not.toContain('Stale body');
  await brief({ direction, text: 'x'.repeat(600) });
  const { length } = await brief();
  const result = await brief({ brief: root + 'x'.repeat(12_000 - length) });
  expect(result.length).toBe(12_000);
  expect((await briefs.read(owner)).length).toBeGreaterThan(12_000);
  await expect(brief({ direction, text: 'x'.repeat(601) })).rejects.toThrow('600');
  await expect(brief({ edits: [{ find: '# Goal', replace: '# Goals' }] })).rejects.toThrow('12001');
});

it('keeps unmarked and manually changed text, ambiguous annotations, duplicate sections and missing refs', async () => {
  await brief({ brief: root });
  const refs = await open(1);
  await close(refs);
  const stored = await briefs.read(owner);
  const annotation = stored.split('\n').find(line => line.startsWith('<!-- lead bindings'));
  expect(readBriefDocument(stored, 'ses_other').strands[0].binding).toBeUndefined();
  for (const file of [
    renderBrief(readBriefDocument(stored)),
    stored.replace(text(0), `Hand edit\n${text(0)}`),
    stored.replace(annotation, `${annotation}\n${annotation}`),
    stored.replace(annotation, '<!-- lead bindings v1:invalid -->'),
    stored.replace(annotation, '').replace('## Strands', `## Strands\n${annotation}`),
    `${stored}\n### dir-0\n\nDuplicate`,
    `${stored}\n### My note\n\nKeep this too`,
    `### dir-0\n\n${text(0)}`,
  ]) {
    await briefs.write(owner, file);
    await compact();
    expect(held.get(key)).toBe(leadBriefEntry(withoutBindings(file)));
    expect(held.get(key)).not.toContain('<!-- lead bindings');
    expect(held.get(key)).toContain(text(0));
  }
  await briefs.write(owner, stored);
  journal.database().run("DELETE FROM local_refs WHERE caller=? AND kind='direction'", [owner]);
  await compact();
  expect(held.get(key)).toContain(text(0));
  expect(journal.database().all("SELECT ref FROM local_refs WHERE caller=? AND kind='direction'", [owner])).toEqual([]);
});

it('preserves comment-like prose when editing other sections and hides invalid id input', async () => {
  const prose = 'Example\n<!-- lead bindings v1:literal -->\nKeep this.';
  await brief({ brief: root, strands: [{ create: true, id: 'notes', text: prose }] });
  await close(await open(1));
  await brief({ edits: [{ find: 'Goal', replace: 'Goals' }] });
  expect((await brief()).strands[0].text).toBe(prose);
  await sync();
  expect(held.get(key)).toContain(prose);
  await expect(brief({ strands: [{ create: true, id: 'BAD USER INPUT', text: 'Test' }] })).rejects.not.toThrow('BAD USER INPUT');
});

it('restores the full snapshot when a previously closed direction or its digest becomes unverifiable', async () => {
  await brief({ brief: root });
  await close(await open(1));
  await sync();
  expect(held.get(key)).not.toContain(text(0));
  const digest = metadata.openchamber.lead.digest;
  metadata.openchamber.lead.digest = { ...digest, questions: [{ directionId: 'dir-0' }] };
  await sync();
  expect(held.get(key)).toContain(text(0));
  metadata.openchamber.lead.digest = digest;
  await compact();
  expect(held.get(key)).not.toContain(text(0));
  journal.database().run("UPDATE lead_directions SET body='{}' WHERE owner=?", [owner]);
  await sync();
  expect(held.get(key)).toContain(text(0));
});

it('leaves the last instruction in place on a failed refresh and retries on ordinary sync', async () => {
  await brief({ brief: root });
  await sync();
  await brief({ brief: 'New goal' });
  put.mockRejectedValueOnce(new Error('Test write failure'));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect(await compact()).toEqual({ summary: null });
    expect(warn).toHaveBeenCalledWith('[session-lead] brief entry refresh failed:', 'Test write failure');
  } finally {
    warn.mockRestore();
  }
  expect(held.get(key)).toBe(leadBriefEntry(root));
  await sync();
  expect(held.get(key)).toBe(leadBriefEntry('New goal'));
});

it.each([
  ['denied', null, [{ action: 'openchamber', resource: '*', effect: 'deny' }]],
  ['unreadable', 'Previous goal', new Error('Rules unavailable')],
])('rebuilds on the next authorized sync after compaction with %s control access, including after restart', async (_, initial, blocked) => {
  if (initial) await brief({ brief: initial });
  await sync();
  expect(held.get(key)).toBe(leadBriefEntry(initial));
  await brief({ brief: root });
  rules = blocked;
  await sync();
  expect(await compact()).toEqual({ summary: null });
  expect(held.get(key)).toBe(initial ? leadBriefEntry(initial) : undefined);
  expect(await briefs.readDelivered(owner)).toBeNull();
  expect(await briefs.read(owner)).toBe(`${root}\n`);
  expect(writes()).toBe(1);
  server.stop();
  start();
  await sync();
  expect(readLeadBrief).not.toHaveBeenCalled();
  expect(writes()).toBe(1);
  rules = [];
  if (blocked instanceof Error) {
    readLeadBrief.mockRejectedValueOnce(new Error('Brief unavailable'));
    await sync();
    expect(await briefs.readDelivered(owner)).toBeNull();
    expect(writes()).toBe(1);
  }
  await sync();
  expect(held.get(key)).toBe(leadBriefEntry(root));
  await brief({ brief: 'Ordinary edit' });
  await sync();
  expect(held.get(key)).toBe(leadBriefEntry(root));
  expect(writes()).toBe(2);
});

it('queues the next sync behind denied compaction and retries a failed delivery without another compaction', async () => {
  await sync();
  await brief({ brief: root });
  const entered = Promise.withResolvers();
  const blocked = Promise.withResolvers();
  readAgentRules.mockImplementationOnce(() => {
    entered.resolve();
    return blocked.promise;
  });
  const compacting = compact();
  await entered.promise;
  put.mockRejectedValueOnce(new Error('Failed delivery'));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const sending = sync();
    blocked.resolve([{ action: 'openchamber', resource: '*', effect: 'deny' }]);
    expect(await compacting).toEqual({ summary: null });
    expect(await sending).toBe(false);
    expect(warn).toHaveBeenCalledWith('[session-knowledge] entry write failed:', 'Failed delivery');
  } finally {
    warn.mockRestore();
  }
  expect(held.get(key)).toBe(leadBriefEntry(null));
  await sync();
  expect(held.get(key)).toBe(leadBriefEntry(root));
  expect(writes()).toBe(3);
});

it('does not restore a denied brief during compaction, or reuse a projected snapshot under a new Lead mark', async () => {
  await brief({ brief: root });
  await close(await open(1));
  await sync();
  expect(held.get(key)).not.toContain(text(0));
  rules = [{ action: 'openchamber', resource: '*', effect: 'deny' }];
  await sync();
  await compact();
  expect(held.has(key)).toBe(false);
  rules = [];
  await sync();
  expect(held.get(key)).not.toContain(text(0));
  const lead = metadata.openchamber.lead;
  for (const link of [{ kind: 'operator-child', parentID: 'ses_parent' }, { kind: 'workflow-agent', poolId: 'sq_work' }]) {
    metadata = { openchamber: { lead, ...link } };
    await sync();
    await compact();
    expect(held.has(key)).toBe(false);
  }
  metadata = {};
  await sync();
  metadata = { openchamber: { lead: { at: mark + 1 } } };
  await sync();
  expect(held.get(key)).toContain(text(0));
});

it('does not use the default location to authorize compaction when directory resolution fails', async () => {
  await sync();
  await brief({ brief: root });
  const openCodeSessionClient = vi.fn(directory => ({
    session: { get: async () => ({ id: owner, location: { directory: dataDir }, agent: 'build' }) },
    plugin: { list: async () => ({ data: [{ id: 'openchamber' }] }) },
    agent: { get: async () => ({ data: { permissions: directory === dataDir ? [{ action: 'openchamber', resource: '*', effect: 'deny' }] : [] } }) },
    experimental: { session: { instructions: { entry: {
      list: async () => [], put: async ({ key, value }) => put(owner, directory, key, value),
    } } } },
  }));
  knowledge = createManagedSessionKnowledgeRuntime({
    isManagedOpenCode: () => true, readSettings: async () => ({}), readSessionMetadata, readLeadBrief, openCodeSessionClient,
  });
  resolveSessionDirectory.mockClear().mockResolvedValueOnce(null);
  expect(await compact()).toEqual({ summary: null });
  expect(resolveSessionDirectory).toHaveBeenCalledTimes(2);
  expect(writes()).toBe(1);
  expect(openCodeSessionClient).not.toHaveBeenCalled();
  expect(await briefs.readDelivered(owner)).toBeNull();
  await compact();
  expect(openCodeSessionClient).toHaveBeenCalledWith(dataDir);
  expect(writes()).toBe(1);
});

it.each(['metadata', 'busy file', 'initial read', 'final read'])('expires the snapshot across restart despite a temporary %s failure during compaction', async failure => {
  if (failure === 'busy file') await brief({ brief: 'Previous goal' });
  await sync();
  await brief({ brief: root });
  if (failure !== 'final read') rules = [{ action: 'openchamber', resource: '*', effect: 'deny' }];
  await sync();
  const rm = vi.spyOn(fs, 'rm');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    readSessionMetadata.mockClear();
    if (failure === 'initial read') readSessionMetadata.mockRejectedValueOnce(new Error('Metadata unavailable'));
    else if (failure === 'busy file') rm.mockRejectedValueOnce(Object.assign(new Error('Snapshot busy'), { code: 'EBUSY' }));
    else readSessionMetadata.mockResolvedValueOnce(metadata).mockRejectedValueOnce(new Error('Metadata unavailable'));
    expect(await compact()).toEqual({ summary: null });
    expect(readSessionMetadata).toHaveBeenCalledTimes(failure === 'final read' ? 2 : 1);
    expect(readSessionMetadata).toHaveBeenCalledWith(owner, { directory: dataDir });
    expect(writes()).toBe(1);
    expect(await briefs.readDelivered(owner)).toBeNull();
  } finally {
    readSessionMetadata.mockReset();
    rm.mockRestore();
    warn.mockRestore();
  }
  server.stop();
  start();
  rules = [];
  await sync();
  expect(held.get(key)).toBe(leadBriefEntry(root));
  expect(await briefs.read(owner)).toBe(`${root}\n`);
});

it('does not restore a stale snapshot after a failed compaction read and restart', async () => {
  await sync();
  await brief({ brief: root });
  const readFile = fs.readFile;
  const read = vi.spyOn(fs, 'readFile').mockImplementation(async (file, options) => {
    if (file === briefs.pathOf(owner)) throw Object.assign(new Error('Brief busy'), { code: 'EBUSY' });
    return readFile(file, options);
  });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect(await compact()).toEqual({ summary: null });
    expect(warn).toHaveBeenCalledWith('[session-lead] brief entry refresh failed:', 'Brief busy');
    expect(writes()).toBe(1);
  } finally {
    read.mockRestore();
    warn.mockRestore();
  }
  server.stop();
  start();
  await sync();
  expect(held.get(key)).toBe(leadBriefEntry(root));
});

it('ignores a snapshot that remained locked through the retry until a refresh succeeds', async () => {
  await sync();
  await brief({ brief: root });
  rules = null;
  const busy = Object.assign(new Error('Still locked'), { code: 'EBUSY' });
  const rm = vi.spyOn(fs, 'rm').mockRejectedValueOnce(busy).mockRejectedValueOnce(busy);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect(await compact()).toEqual({ summary: null });
    expect(warn).toHaveBeenCalledWith('[session-lead] brief entry refresh failed:', 'Still locked');
    expect(await briefs.readDelivered(owner)).toContain('lead entry');
  } finally {
    rm.mockRestore();
    warn.mockRestore();
  }
  rules = [];
  await sync();
  expect(held.get(key)).toBe(leadBriefEntry(root));
  await brief({ brief: 'Ordinary edit' });
  await sync();
  expect(writes()).toBe(2);
});

it('serializes a delayed non-Lead response before the new mark takes its initial snapshot', async () => {
  await brief({ brief: root });
  metadata = {};
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  readSessionMetadata.mockImplementationOnce(async () => {
    entered.resolve();
    return resume.promise;
  });
  const compacting = compact();
  await entered.promise;
  metadata = { openchamber: { lead: { at: mark + 1 } } };
  readSessionMetadata.mockClear();
  const syncing = sync();
  await new Promise(resolve => setImmediate(resolve));
  const readsWhilePending = readSessionMetadata.mock.calls.length;
  resume.resolve({});
  await Promise.all([compacting, syncing]);
  expect(readsWhilePending).toBe(0);
  await brief({ brief: 'Ordinary edit' });
  await sync();
  expect(held.get(key)).toBe(leadBriefEntry(root));
  expect(writes()).toBe(1);
});

const reappointments = ['', '# Old goal', null].flatMap(legacy => [0, 1, 2, 4].map(failures => [legacy, failures]));
it.each(reappointments)('checks the snapshot after reappointment during compaction: %j, %i busy reads', async (legacy, failures) => {
  const next = { openchamber: { lead: { at: mark + 1 } } };
  await brief({ brief: root });
  if (legacy === null) {
    metadata = next;
    await sync();
    await brief({ brief: 'Ordinary edit' });
    metadata = { openchamber: { lead: { at: mark } } };
  } else {
    await briefs.writeDelivered(owner, legacy);
  }
  const before = await briefs.readDelivered(owner);
  const checking = Promise.withResolvers();
  const resume = Promise.withResolvers();
  readAgentRules.mockImplementationOnce(() => {
    checking.resolve();
    return resume.promise;
  });
  const compacting = compact();
  await checking.promise;
  metadata = {};
  const removed = sync();
  metadata = next;
  const appointed = sync();
  const readFile = fs.readFile;
  let remaining = failures;
  const read = vi.spyOn(fs, 'readFile').mockImplementation(async (file, options) => {
    if (file === path.join(dataDir, 'leads', `${owner}.entry.md`) && remaining > 0) {
      remaining--;
      throw Object.assign(new Error('Snapshot busy'), { code: 'EBUSY' });
    }
    return readFile(file, options);
  });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    resume.resolve([]);
    expect(await compacting).toEqual({ summary: null });
    await Promise.all([removed, appointed]);
    expect(held.get(key)).toBe(leadBriefEntry(root));
    expect(remaining).toBe(0);
    if (failures >= 2) expect(warn).toHaveBeenCalledWith('[session-lead] brief entry refresh failed:', 'Snapshot busy');
    else expect(warn).not.toHaveBeenCalled();
  } finally {
    read.mockRestore();
    warn.mockRestore();
  }
  expect(writes()).toBe(1);
  if (legacy === null) expect(await briefs.readDelivered(owner)).toBe(before);
  await brief({ brief: 'Another edit' });
  await sync();
  expect(writes()).toBe(1);
});

it('serializes compaction with ordinary delivery and checks the current mark before refreshing', async () => {
  await brief({ brief: root });
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  put.mockImplementationOnce(async (_id, _dir, name, value) => {
    started.resolve();
    await resume.promise;
    held.set(name, value);
  });
  const syncing = sync();
  await started.promise;
  await brief({ brief: 'New goal' });
  const refreshing = compact();
  resume.resolve();
  await Promise.all([syncing, refreshing]);
  expect(held.get(key)).toBe(leadBriefEntry('New goal'));
  const refresh = vi.fn();
  readSessionMetadata.mockResolvedValueOnce({ openchamber: { lead: { at: mark + 1 } } });
  expect(await knowledge.syncLeadBrief(owner, resolveSessionDirectory, refresh)).toBe(false);
  expect(refresh).toHaveBeenCalledExactlyOnceWith('expire-legacy');
  rules = null;
  await compact();
  expect(held.get(key)).toBe(leadBriefEntry('New goal'));
});
