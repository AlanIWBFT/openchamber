import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { createAgentToolRuntime } from '../agent-tool/runtime.js';
import { createBoards } from '../boards/runtime.js';
import { createDispatchResultsRuntime } from '../dispatch-results/runtime.js';
import { createOpenChamberSessionService } from '../openchamber-sessions/routes.js';
import { createSessionIndex } from '../session-index/index.js';
import { createSessionLeadServer } from '../session-lead/server.js';
import { createWatchServer } from '../watch/server.js';
import { OpenChamberControlError } from './error.js';
import { createOpenChamberControlService } from './service.js';

const dataDir = vi.hoisted(() => {
  const dir = process.env.OPENCHAMBER_DATA_DIR;
  if (!dir) throw new Error('Run with the web test directory fixture');
  vi.stubEnv('OPENCODE_CONFIG_DIR', dir);
  return dir;
});
afterAll(() => vi.unstubAllEnvs());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function titled(rows, title) {
  const matches = rows.filter(row => row.title === title);
  expect(matches, title).toHaveLength(1);
  return matches[0];
}

function short(value) {
  expect(Number.isSafeInteger(value) && value > 0, `Expected a short reference, got ${value}`).toBe(true);
  return value;
}

const id = prefix => `${prefix}_${crypto.randomUUID().replaceAll('-', '')}`;

// Only OpenCode's authoritative sessions and message history survive outside OpenChamber.
function openCode() {
  const sessions = new Map();
  const history = new Map();
  const prompts = [];
  const agent = { id: 'build', mode: 'primary', permissions: [] };
  function create(input) {
    const row = { id: id('ses'), agent: agent.id, permissions: [], time: { created: Date.now(), updated: Date.now() }, ...input };
    sessions.set(row.id, row);
    history.set(row.id, []);
    return structuredClone(row);
  }
  create({ title: 'Lead', location: { directory: dataDir }, metadata: { openchamber: { lead: { at: Date.now() } } } });
  const update = async ({ sessionID, ...patch }) => structuredClone(Object.assign(sessions.get(sessionID), patch));
  const client = {
    agent: { get: async () => ({ data: agent }), list: async () => ({ data: [agent] }) },
    model: { list: async () => ({ data: [{ providerID: 'test', id: 'model', variants: [] }] }) },
    config: { get: async () => [] },
    plugin: { list: async () => ({ data: [{ state: { status: 'active' } }] }) },
    session: {
      create: async input => create(input),
      get: async ({ sessionID }) => structuredClone(sessions.get(sessionID)),
      list: async () => ({ data: structuredClone([...sessions.values()]), next: null }),
      active: async () => ({}),
      update, switchAgent: update, switchModel: update,
      synthetic: async () => ({ id: id('msg') }),
      inbox: { list: async () => [] },
      prompt: async ({ sessionID, text, metadata }) => {
        const row = { id: id('msg'), type: 'user', text, metadata, time: { created: Date.now() } };
        history.get(sessionID).unshift(row);
        prompts.push({ title: sessions.get(sessionID).title, text, from: metadata.openchamber.promptedBy.title });
        return row;
      },
    },
    message: {
      list: async ({ sessionID, type }) => ({ data: history.get(sessionID).filter(row => !type || row.type === type), cursor: { next: null } }),
    },
  };
  const fetchImpl = async (url, init) => {
    const { pathname } = new URL(url);
    if (pathname === '/api/session/active') return Response.json({ data: {} });
    if (pathname === '/api/experimental/job') return Response.json({ data: [] });
    const [, , , sessionID, resource] = pathname.split('/');
    if (resource === 'message') return Response.json(await client.message.list({ sessionID }));
    if (resource === 'inbox') return Response.json({ data: [] });
    if (resource === 'synthetic') return Response.json({ data: { payload: JSON.parse(init.body) } });
    if (!resource && sessions.has(sessionID)) return Response.json({ data: sessions.get(sessionID) });
    throw new Error(`Unexpected OpenCode request: ${url}`);
  };
  const session = title => titled([...sessions.values()], title);
  function complete(title) {
    const created = Date.now();
    history.get(session(title).id).unshift(
      { id: id('msg'), type: 'idle', outcome: 'succeeded', time: { created } },
      { id: id('msg'), type: 'assistant', content: [{ type: 'text', text: 'Finished' }], time: { created, completed: created } },
    );
  }
  return { client, fetchImpl, session, complete, prompts };
}

async function phase(backend, scenario) {
  const { client, fetchImpl } = backend;
  const deps = {
    dataDir, createClient: () => client, createOpenCodeClient: () => client,
    buildOpenCodeUrl: route => `http://opencode.test${route}`, getOpenCodeAuthHeaders: () => ({}),
    readSettingsFromDiskMigrated: async () => ({ projects: [], defaultModel: 'test/model', defaultAgent: 'build', agentControlToolEnabled: true }),
    sanitizeProjects: projects => projects, validateDirectoryPath: async directory => ({ ok: directory === dataDir, directory }),
    resolveWorktreeTopLevel: async () => null, getWorktreeBootstrapStatus: async () => ({ status: 'ready' }),
    waitForActiveWorktreeBootstrap: async () => {},
  };
  const sessionService = createOpenChamberSessionService(deps);
  const { sessionMetadataStore: metadata, sessionArchive, archiveStore } = sessionService;
  const index = createSessionIndex({
    listPage: () => client.session.list(), getSession: sessionID => client.session.get({ sessionID }), readArchiveOverlay: archiveStore.getAll,
  });
  expect(await index.rebuild()).toBe(true);
  const boards = createBoards({ ...deps, client: () => client, local: () => true, hidden: () => false, runForSession: metadata.runForSession });
  const lead = createSessionLeadServer({
    ...deps, createError: (message, status) => new OpenChamberControlError(message, status),
    listPools: () => [], readWatch: (owner, after) => watchRuntime.readQuota(owner, after), isQuiet: () => false, readOverviewLocale: async () => 'en',
    entries: index.tree, complete: () => index.state() === 'ready', indexed: index.get, ready: index.whenReady,
    resolveSessionDirectory: sessionID => control.resolveSessionDirectory(sessionID),
    readSessionMetadata: metadata.get, updateMetadata: (sessionID, decide, directory) => metadata.updateSessionMetadata(sessionID, decide, { directory }),
  });
  const watchRuntime = createWatchServer({
    ...deps, client: () => client, readSettings: deps.readSettingsFromDiskMigrated, broadcast: () => {},
    archiveState: sessionArchive.archiveState, recordReport: lead.recordReport, directionReports: lead.actions.directionReports,
    lead: { known: lead.actions.eligible, check: lead.isLead }, readTeam: owner => dispatchResults.readTeam(owner),
  });
  const dispatchResults = createDispatchResultsRuntime({
    ...deps, globalEventHub: {}, watchReports: watchRuntime.reports, isSessionArchived: sessionArchive.isArchived, fetchImpl, quietMs: 20,
  });
  const control = createOpenChamberControlService({
    ...deps, sessionService, boards, leadActions: lead.actions, dispatchResults, watchRuntime, updateSessionMetadata: metadata.updateSessionMetadata,
  });
  const runtime = createAgentToolRuntime({ crypto, fsPromises: fs, path, instanceDir: dataDir, executeAction: control.execute });

  // Only the execution context can supply opaque identity, even on the first turn.
  const as = title => async (action, input = {}) => {
    const payload = JSON.stringify(input);
    expect(payload).not.toMatch(/"(?:id|sessionIds?|assignmentIds?|reportIds?|directionId|requestId|boardId|memberId|messageId|callId)"\s*:/i);
    expect(payload).not.toMatch(/(?:ses_|msg_|call_|board_)|[a-f0-9]{8}-[a-f0-9]{4}-/i);
    const result = await runtime.execute({
      tool: action === 'report.send' ? 'openchamber_report' : 'openchamber', input: { action, ...input },
      contextDirectory: dataDir, sessionID: backend.session(title).id, messageID: id('msg'), callID: id('call'),
    });
    expect(result, `${title}: ${action} ${JSON.stringify(result.error)}`).toMatchObject({ ok: true, action });
    if (action === 'session.create') expect(await index.rebuild()).toBe(true);
    return structuredClone(result.data);
  };
  try {
    await dispatchResults.load();
    await scenario(as, async titles => {
      expect(dispatchResults.pending()).toHaveLength(2);
      titles.forEach(backend.complete);
      await vi.advanceTimersByTimeAsync(20);
      await vi.waitFor(() => {
        expect(dispatchResults.pending().map(row => row.afterIdleId)).toEqual([expect.any(String), expect.any(String)]);
      });
      await dispatchResults.flush();
      await watchRuntime.reconcile();
    });
  } finally {
    dispatchResults.stop();
    await dispatchResults.flush();
    watchRuntime.stop();
    lead.stop();
    control.close();
    boards.close();
    index.markStale();
  }
}

async function dispatch(as, finishReports) {
  const lead = as('Lead');
  await lead('lead.brief', { brief: 'Check the dashboard layout on both screen sizes.' });
  const { directions } = await lead('lead.digest', { tracks: [
    { create: true, title: 'Desktop', line: 'Check columns' },
    { create: true, title: 'Mobile', goal: 'Fit small screens', line: 'Check wrapping', results: ['Baseline captured'] },
  ] });
  // Reverse the order so a member number cannot stand in for its direction.
  for (const title of ['Mobile', 'Desktop']) {
    const direction = short(titled(directions, title).ref);
    expect(await lead('session.create', { ownWork: true, title: `${title} author`, prompt: `Check ${title}`, direction })).toMatchObject({
      ref: expect.any(Number), promptDispatched: true, assignmentId: expect.any(String), resultDelivery: { status: 'pending' },
    });
  }
  expect(await lead('session.create', { ownWork: true, title: 'Reader', prompt: 'Compare layouts', returnResult: false })).toMatchObject({
    promptDispatched: true, ref: expect.any(Number),
  });
  const desktop = as('Desktop author');
  await desktop('board.post', { title: 'Desktop grid', body: 'Two columns' });
  const post = await as('Mobile author')('board.post', { title: 'Mobile grid', body: 'Single column' });
  await desktop('board.reply', { replyTo: short(post.postId), body: 'Does the header wrap?' });
  await vi.advanceTimersByTimeAsync(10);
  for (const title of ['Desktop', 'Mobile']) {
    expect(await as(`${title} author`)('report.send', { state: 'done', summary: `${title} layout verified` })).toMatchObject({
      accepted: true, state: 'done',
    });
  }
  await finishReports(['Desktop author', 'Mobile author']);
}

async function receipts(call, filterAction, count) {
  const { operations } = await call('operation.list', { filterAction });
  expect(operations).toHaveLength(count);
  const found = [];
  for (const row of operations) {
    expect(row).toMatchObject({ action: filterAction, state: 'completed' });
    const result = await call('operation.read', { operation: short(row.operation) });
    expect(result).toMatchObject({ operation: row.operation, action: filterAction, state: 'completed' });
    found.push(result.receipt);
  }
  return found;
}

async function recover(as) {
  const reader = as('Reader');
  const { posts: topics } = await reader('board.topics', { query: 'Mobile grid' });
  expect(topics).toHaveLength(1);
  const topic = titled(topics, 'Mobile grid');
  const { posts } = await reader('board.read', { threadId: short(topic.threadId) });
  expect(posts.map(post => post.body)).toEqual(['Single column', 'Does the header wrap?']);
  const [original, reply] = posts;
  expect(topic.postId).toBe(reply.postId);
  expect(reply.sessionId).not.toBe(original.sessionId);
  expect((await reader('board.search')).posts).toHaveLength(3);
  expect(await reader('session.send', { to: { authorOf: short(original.postId) }, prompt: 'Share the mobile screenshot' })).toMatchObject({
    title: 'Mobile author', sessionId: original.sessionId, promptDispatched: true,
  });
  const [posted] = await receipts(as('Mobile author'), 'board.post', 1);
  expect(posted).toMatchObject({ postId: original.postId, threadId: topic.threadId, memberId: original.author });
  const [replied] = await receipts(as('Desktop author'), 'board.reply', 1);
  expect(replied).toMatchObject({ postId: reply.postId, threadId: topic.threadId, memberId: reply.author });

  const lead = as('Lead');
  const { sessions } = await lead('session.list', { mine: true });
  expect(sessions).toHaveLength(3);
  const created = await receipts(lead, 'session.create', 3);
  const before = await lead('lead.digest');
  expect(before.assignments).toHaveLength(2);
  expect(before.reports).toHaveLength(2);
  const mobile = titled(before.digest.tracks, 'Mobile');
  expect(mobile).toMatchObject({ line: 'Check wrapping', goal: 'Fit small screens', results: ['Baseline captured'] });
  await lead('lead.digest', { tracks: [{ ref: short(mobile.ref), line: 'Verified' }] });
  const after = await lead('lead.digest');
  expect(after.digest.tracks).toHaveLength(2);
  expect(titled(after.digest.tracks, 'Mobile')).toEqual({ ...mobile, line: 'Verified' });
  expect(titled(after.digest.tracks, 'Desktop')).toEqual(titled(before.digest.tracks, 'Desktop'));
  expect(after.assignments).toEqual(before.assignments);
  expect(after.reports).toEqual(before.reports);
  const desktop = titled(sessions, 'Desktop author');
  expect(await lead('watch.read', { direction: short(mobile.ref), member: short(desktop.ref) })).toMatchObject({ events: [] });
  for (const track of after.digest.tracks) {
    const author = titled(sessions, `${track.title} author`);
    const receipt = created.find(row => row.ref === short(author.ref));
    expect(receipt).toMatchObject({ sessionId: author.id, promptDispatched: true, assignmentId: expect.any(String) });
    const link = { assignmentId: receipt.assignmentId, sessionId: author.id, directionId: track.id, direction: track.ref };
    expect(after.assignments).toContainEqual(expect.objectContaining(link));
    const report = after.reports.find(row => row.assignmentId === receipt.assignmentId);
    expect(report).toMatchObject({ ...link, reportId: expect.any(String) });
    const { events } = await lead('watch.read', { direction: short(track.ref) });
    expect(events).toMatchObject([{
      id: report.reportId, sessionId: author.id, title: author.title, state: 'done', text: expect.stringContaining(`${track.title} layout verified`),
    }]);
  }
}

it('recovers authors, dispatch receipts and direction evidence after losing all caller references and reopening storage', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.stubGlobal('fetch', async url => { throw new Error(`Unexpected network request: ${url}`); });
  const backend = openCode();
  await phase(backend, dispatch);
  // Neither scenario can see the other's results, including any short numbers.
  await phase(backend, recover);
  expect(backend.prompts).toEqual([
    { title: 'Mobile author', text: 'Check Mobile', from: 'Lead' },
    { title: 'Desktop author', text: 'Check Desktop', from: 'Lead' },
    { title: 'Reader', text: 'Compare layouts', from: 'Lead' },
    { title: 'Mobile author', text: 'Share the mobile screenshot', from: 'Reader' },
  ]);
});
