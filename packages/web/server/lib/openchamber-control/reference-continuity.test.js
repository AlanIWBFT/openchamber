import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { createAgentToolRuntime } from '../agent-tool/runtime.js';
import { createBoards } from '../boards/runtime.js';
import { createDispatchResultsRuntime } from '../dispatch-results/runtime.js';
import { createOpenChamberSessionService } from '../openchamber-sessions/routes.js';
import { openOrchestrator } from '../orchestrator/database.js';
import { createSessionIndex } from '../session-index/index.js';
import { createSessionLeadServer } from '../session-lead/server.js';
import { createWatchServer } from '../watch/server.js';
import { OpenChamberControlError } from './error.js';
import { createOpenChamberControlService } from './service.js';

const suiteDir = vi.hoisted(() => {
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
function openCode(directory = suiteDir) {
  const sessions = new Map();
  const history = new Map();
  const prompts = [];
  const calls = { sessions: 0, agents: 0, updates: 0 };
  const agent = { id: 'build', mode: 'primary', permissions: [] };
  function create(input) {
    const row = { id: id('ses'), agent: agent.id, permissions: [], time: { created: Date.now(), updated: Date.now() }, ...input };
    sessions.set(row.id, row);
    history.set(row.id, []);
    return structuredClone(row);
  }
  create({ title: 'Lead', location: { directory }, metadata: { openchamber: { lead: { at: Date.now() } } } });
  const update = async ({ sessionID, ...patch }) => {
    calls.updates++;
    return structuredClone(Object.assign(sessions.get(sessionID), patch));
  };
  const client = {
    agent: {
      get: async () => {
        calls.agents++;
        return { data: agent };
      },
      list: async () => ({ data: [agent] }),
    },
    model: { list: async () => ({ data: [{ providerID: 'test', id: 'model', variants: [] }] }) },
    config: { get: async () => [] },
    plugin: { list: async () => ({ data: [{ state: { status: 'active' } }] }) },
    session: {
      create: async input => create(input),
      get: async ({ sessionID }) => {
        calls.sessions++;
        return structuredClone(sessions.get(sessionID));
      },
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
    const idle = id('msg');
    history.get(session(title).id).unshift(
      { id: idle, type: 'idle', outcome: 'succeeded', time: { created } },
      { id: id('msg'), type: 'assistant', content: [{ type: 'text', text: 'Finished' }], time: { created, completed: created } },
    );
    return idle;
  }
  return { dataDir: directory, client, fetchImpl, session, complete, prompts, calls };
}

async function phase(backend, scenario) {
  const { client, fetchImpl, dataDir } = backend;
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
  const as = (title, trace) => async (action, input = {}, { ok = true } = {}) => {
    const payload = JSON.stringify(input);
    expect(payload).not.toMatch(/"(?:id|sessionIds?|assignmentIds?|reportIds?|directionId|requestId|boardId|memberId|messageId|callId)"\s*:/i);
    expect(payload).not.toMatch(/(?:ses_|msg_|call_|board_)|[a-f0-9]{8}-[a-f0-9]{4}-/i);
    const start = { ...backend.calls };
    const result = await runtime.execute({
      tool: action === 'report.send' ? 'openchamber_report' : 'openchamber', input: { action, ...input },
      contextDirectory: dataDir, sessionID: backend.session(title).id, messageID: id('msg'), callID: id('call'),
    });
    expect(result, `${title}: ${action} ${JSON.stringify(result.error)}`).toMatchObject({ ok, action });
    if (!ok) {
      expect(result.data).toBeUndefined();
      return result.error;
    }
    const { sessions, agents, updates } = backend.calls;
    trace?.push({ action, chars: JSON.stringify(result).length, sessions: sessions - start.sessions, agents: agents - start.agents, updates: updates - start.updates });
    if (action === 'session.create') expect(await index.rebuild()).toBe(true);
    return structuredClone(result.data);
  };
  try {
    await dispatchResults.load();
    await scenario(as, async titles => {
      expect(dispatchResults.pending()).toHaveLength(titles.length);
      const idle = titles.map(backend.complete);
      await vi.advanceTimersByTimeAsync(20);
      await vi.waitFor(() => {
        const cursors = dispatchResults.pending().map(row => row.afterIdleId);
        expect(cursors).toHaveLength(idle.length);
        expect(cursors).toEqual(expect.arrayContaining(idle));
      });
      await dispatchResults.flush();
      await watchRuntime.reconcile();
    }, lead.actions);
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

async function assignRounds(as, finishReports, verifyDispatch) {
  const lead = as('Lead');
  const member = as('Layout');
  await lead('lead.brief', { brief: 'Verify both layouts.' });
  const { directions } = await lead('lead.digest', { tracks: [
    { create: true, title: 'Desktop', line: 'Check grid' },
    { create: true, title: 'Mobile', line: 'Check header', goal: 'Fit narrow screens' },
  ] });
  const desktop = short(titled(directions, 'Desktop').ref);
  const mobile = short(titled(directions, 'Mobile').ref);
  const created = await lead('session.create', { ownWork: true, title: 'Layout', prompt: 'Check grid', direction: desktop });
  const finish = async summary => {
    await vi.advanceTimersByTimeAsync(10);
    expect(await member('report.send', { state: 'done', summary })).toMatchObject({ accepted: true, state: 'done' });
    await finishReports(['Layout']);
  };
  await finish('Grid fits');
  await lead('board.post', { title: 'Grid', body: 'Desktop verified' });
  const send = prompt => lead('session.send', { to: short(created.ref), prompt, direction: mobile, returnResult: true });
  const first = await send('Check header');
  const root = await lead('board.post', { title: 'Header', body: 'Which label wraps?' });
  await member('board.reply', { replyTo: short(root.postId), body: 'Account settings wraps' });
  await finish('Header wraps');
  const next = await send('Check shorter label');
  for (const [sent, direction] of [[created, desktop], [first, mobile], [next, mobile]]) {
    expect(sent).toMatchObject({ promptDispatched: true, assignmentId: expect.any(String), resultDelivery: { status: 'pending' } });
    verifyDispatch?.(sent, directions.find(row => row.ref === direction));
  }
  expect(next.assignmentId).not.toBe(first.assignmentId);
}

async function rounds(verifyDispatch) {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: 1_800_000_000_000 });
  vi.stubGlobal('fetch', async url => { throw new Error(`Unexpected network request: ${url}`); });
  const backend = openCode(await fs.mkdtemp(path.join(suiteDir, 'rounds-')));
  await phase(backend, (as, finish) => assignRounds(as, finish, verifyDispatch));
  return backend;
}

const updateLayouts = (desktop, mobile) => ({ tracks: [
  { ref: short(desktop.ref), close: true }, { ref: short(mobile.ref), line: 'Retest shorter label' },
] });

async function measure(annotate, traces) {
  for (const [task, calls] of Object.entries(traces)) {
    const total = key => calls.reduce((n, call) => n + call[key], 0);
    const sizes = calls.map(call => `${call.action}=${call.chars}`).join(', ');
    await annotate(`${task}: actions=${calls.length}, JSON characters=${total('chars')}. ${sizes}. SDK session.get=${total('sessions')}, agent.get=${total('agents')}, updates=${total('updates')}`);
  }
}

it('separates earlier reports from a new assignment to the same member and recovers the exact reply after restart', async ({ annotate }) => {
  const backend = await rounds();
  const direction = [];
  const reply = [];
  const progress = [];
  await phase(backend, async as => {
    const lead = as('Lead', direction);
    const before = await lead('lead.digest');
    const mobile = titled(before.digest.tracks, 'Mobile');
    const desktop = titled(before.digest.tracks, 'Desktop');
    expect(mobile).toMatchObject({ line: 'Check header', goal: 'Fit narrow screens' });
    const [latest, earlier] = await receipts(lead, 'session.send', 2);
    expect(latest.assignmentId).not.toBe(earlier.assignmentId);
    expect(before.assignments.filter(row => row.direction === mobile.ref)).toHaveLength(2);
    for (const sent of [latest, earlier]) {
      expect(sent).toMatchObject({ sessionId: earlier.sessionId, promptDispatched: true, resultDelivery: { status: 'pending' } });
      expect(before.assignments).toContainEqual(expect.objectContaining({
        sessionId: sent.sessionId, assignmentId: sent.assignmentId, direction: mobile.ref, directionId: mobile.id,
      }));
    }
    const reports = before.reports.filter(row => row.direction === mobile.ref);
    expect(reports).toMatchObject([{ assignmentId: earlier.assignmentId, sessionId: earlier.sessionId }]);
    const { events } = await lead('watch.read', { direction: short(mobile.ref), compact: true });
    expect(events).toMatchObject([{
      id: reports[0].reportId, sessionId: earlier.sessionId, title: 'Layout', state: 'done', text: expect.stringContaining('Header wraps'),
    }]);

    const member = as('Layout', reply);
    const { operations } = await member('operation.list', { filterAction: 'board.reply' });
    expect(operations).toMatchObject([{ action: 'board.reply', state: 'completed' }]);
    const operation = short(operations[0].operation);
    const { receipt } = await member('operation.read', { operation });
    expect(new Set([operation, receipt.threadId, receipt.postId]).size).toBe(3);
    const { posts } = await member('board.read', { postId: short(receipt.postId) });
    expect(posts).toMatchObject([{
      postId: receipt.postId, replyTo: receipt.threadId, author: receipt.memberId, sessionId: earlier.sessionId, body: 'Account settings wraps',
    }]);

    const edit = as('Lead', progress);
    const saved = await edit('lead.digest', updateLayouts(desktop, mobile));
    expect(saved).toMatchObject({ saved: true, directions: [{ ref: mobile.ref }] });
    const after = await edit('lead.digest');
    expect(after.digest.tracks).toEqual([{ ...mobile, line: 'Retest shorter label' }]);
    expect(after.assignments).toEqual(before.assignments);
    expect(after.reports).toEqual(before.reports);
    // Independent history checks are outside the recovery and write measurements.
    expect(await as('Lead')('operation.read', { operation })).toMatchObject({ action: 'session.create' });
    expect(await as('Layout')('lead.digest', {}, { ok: false })).toMatchObject({ kind: 'usage' });
    expect((await as('Lead')('watch.read', { direction: desktop.ref })).events).toMatchObject([
      { sessionId: earlier.sessionId, text: expect.stringContaining('Grid fits') },
    ]);
    expect((await as('Layout')('board.search')).posts).toHaveLength(3);
  });
  expect(backend.prompts).toEqual(['Check grid', 'Check header', 'Check shorter label'].map(text => ({ title: 'Layout', text, from: 'Lead' })));
  await measure(annotate, { direction, reply, progress });
});

async function readWithoutCommit(directory, read) {
  // This connection sees commits from every service, including new references and Watch deliveries.
  const db = openOrchestrator(directory);
  try {
    const version = () => db.get('PRAGMA data_version').data_version;
    const start = version();
    expect(start).toEqual(expect.any(Number));
    const result = await read();
    expect(version()).toBe(start);
    return result;
  } finally {
    db.close();
  }
}

it('recovers both rounds and the original reply in two calls each and confirms both progress edits in one write', async ({ annotate }) => {
  const backend = await rounds((sent, track) => {
    expect(sent).toMatchObject({
      direction: track.ref, resultDelivery: { registered: true },
      atDispatch: { prompt: 'dispatched', registration: 'registered', direction: 'linked', directionId: track.id },
    });
  });
  const direction = [];
  const reply = [];
  const progress = [];
  await phase(backend, async as => {
    const lead = as('Lead', direction);
    const member = as('Layout', reply);
    const before = await lead('lead.digest');
    const mobile = titled(before.digest.tracks, 'Mobile');
    const desktop = titled(before.digest.tracks, 'Desktop');
    const { operations } = await member('operation.list', { filterAction: 'board.reply' });
    expect(operations).toMatchObject([{ action: 'board.reply', state: 'completed' }]);
    const fromOperation = short(operations[0].operation);

    const { page, post } = await readWithoutCommit(backend.dataDir, async () => ({
      page: await lead('lead.digest', { direction: short(mobile.ref) }),
      post: await member('board.read', { fromOperation }),
    }));
    expect(page).toMatchObject({
      direction: { id: mobile.id, ref: mobile.ref, title: 'Mobile', line: 'Check header', goal: 'Fit narrow screens', state: 'active' },
      members: [{ sessionId: expect.any(String), machineId: null, title: 'Layout', ref: expect.any(Number) }],
      hasMore: false,
    });
    expect(page.citations).toBeUndefined();
    const [{ sessionId }] = page.members;
    const assignments = before.assignments.filter(row => row.direction === mobile.ref);
    expect(assignments).toHaveLength(2);
    expect(page.assignments).toHaveLength(2);
    for (const [index, row] of page.assignments.entries()) {
      const { assignmentId } = assignments[index];
      expect(row).toMatchObject({
        assignmentId, sessionId, link: 'direction',
        dispatch: { operation: expect.any(Number), action: 'session.send', state: 'completed' },
      });
      expect(row.machineId).toBeUndefined();
      expect(row.dispatch.receipt).toEqual({ atDispatch: { prompt: 'dispatched', registration: 'registered', direction: 'linked' } });
    }
    const [latest, earlier] = page.assignments;
    expect(latest.dispatch.operation).not.toBe(earlier.dispatch.operation);
    expect(latest.reportStatus).toBe('missing');
    expect(latest.reports).toBeUndefined();
    expect(earlier.reports).toMatchObject([{ reportId: expect.any(String), state: 'done', summary: expect.stringContaining('Header wraps') }]);
    expect(post.posts).toMatchObject([{ sessionId, body: 'Account settings wraps' }]);
    const [answer] = post.posts;
    expect(answer.replyTo).toBe(short(answer.threadId));
    expect(new Set([fromOperation, answer.threadId, answer.postId]).size).toBe(3);

    const saved = await as('Lead', progress)('lead.digest', updateLayouts(desktop, mobile));
    expect(saved.applied.tracks).toHaveLength(2);
    expect(titled(saved.applied.tracks, 'Desktop')).toMatchObject({ ref: desktop.ref, state: 'closed', change: 'closed', line: 'Check grid' });
    expect(titled(saved.applied.tracks, 'Mobile')).toMatchObject({ ref: mobile.ref, state: 'active', change: 'updated', line: 'Retest shorter label', goal: mobile.goal });
    expect([direction.length, reply.length, progress.length]).toEqual([2, 2, 1]);
    expect([...direction, ...reply, ...progress].map(call => call.updates)).toEqual([0, 0, 0, 0, 1]);

    // Audit the receipts and persisted evidence independently of the five measured calls.
    const audit = as('Lead');
    for (const { assignmentId, dispatch } of page.assignments) {
      const original = await audit('operation.read', { operation: short(dispatch.operation) });
      expect(original).toMatchObject(dispatch);
      expect(original.receipt).toMatchObject({
        assignmentId, sessionId, direction: mobile.ref, promptDispatched: true, resultDelivery: { status: 'pending', registered: true },
        atDispatch: { directionId: mobile.id },
      });
    }
    expect((await audit('watch.read', { direction: mobile.ref })).events).toMatchObject([
      { id: earlier.reports[0].reportId, sessionId, text: expect.stringContaining('Header wraps') },
    ]);
    const closed = await audit('lead.digest', { direction: desktop.ref });
    expect(closed).toMatchObject({
      direction: { state: 'closed' }, assignments: [{
        sessionId, reports: [{ summary: expect.stringContaining('Grid fits') }],
        dispatch: { action: 'session.create', receipt: { atDispatch: { direction: 'linked' } } },
      }],
    });
    const [initial] = closed.assignments;
    expect(await audit('operation.read', { operation: short(initial.dispatch.operation) })).toMatchObject({
      receipt: { assignmentId: initial.assignmentId, sessionId, ref: page.members[0].ref, direction: desktop.ref, atDispatch: { directionId: desktop.id } },
    });
    const after = await audit('lead.digest');
    expect(after.digest.tracks).toEqual([{ ...mobile, line: 'Retest shorter label' }]);
    expect(after.assignments).toEqual(before.assignments);
    expect(after.reports).toEqual(before.reports);
    const peer = as('Layout');
    expect(await peer('operation.read', { operation: fromOperation })).toMatchObject({ receipt: { postId: answer.postId, memberId: answer.author, threadId: answer.threadId } });
    expect(await peer('board.read', { postId: short(answer.postId) })).toEqual(post);
    expect(await audit('board.read', { fromOperation }, { ok: false })).toMatchObject({ code: 'operation_unavailable' });
    expect(await peer('board.read', { fromOperation: short(latest.dispatch.operation) }, { ok: false })).toMatchObject({ code: 'operation_unavailable' });
    expect(await peer('lead.digest', { direction: mobile.ref }, { ok: false })).toMatchObject({ kind: 'usage' });
    expect((await peer('board.search')).posts).toHaveLength(3);

    backend.session('Layout').permissions = [{ action: 'openchamber', resource: '*', effect: 'deny' }];
    expect(await peer('board.read', { fromOperation }, { ok: false })).toMatchObject({ code: 'operation_unavailable' });
    const restricted = await audit('lead.digest', { direction: mobile.ref });
    expect(restricted.members).toEqual([]);
    expect(restricted.assignments).toEqual([{ dispatch: { unavailable: 'denied' } }, { dispatch: { unavailable: 'denied' } }]);
  });
  expect(backend.prompts).toEqual(['Check grid', 'Check header', 'Check shorter label'].map(text => ({ title: 'Layout', text, from: 'Lead' })));
  await measure(annotate, { direction, reply, progress });
});

it('distinguishes a historical assignment without an operation from managed receipts for the same member', async () => {
  const backend = await rounds();
  await phase(backend, async (as, _finish, actions) => {
    // Earlier Lead journals could record an assignment without a managed operation.
    const { sessionId, digest, assignments } = await as('Lead')('lead.digest');
    const sent = Math.min(...assignments.map(row => row.sent)) - 1;
    actions.assign(sessionId, 'legacy', backend.session('Layout').id, titled(digest.tracks, 'Mobile').id, sent);
  });
  await phase(backend, async as => {
    const lead = as('Lead');
    const { digest } = await lead('lead.digest');
    const direction = short(titled(digest.tracks, 'Mobile').ref);
    const page = await readWithoutCommit(backend.dataDir, () => lead('lead.digest', { direction }));
    const legacy = page.assignments.filter(row => row.assignmentId === 'legacy');
    expect(legacy).toMatchObject([{ reportStatus: 'missing' }]);
    expect(legacy[0].reports).toBeUndefined();
    expect(legacy[0].dispatch).toEqual({ unavailable: 'missing' });
    expect(page.assignments.filter(row => row.assignmentId !== 'legacy')).toMatchObject([
      { dispatch: { action: 'session.send' }, reportStatus: 'missing' },
      { dispatch: { action: 'session.send' }, reports: [{ state: 'done' }] },
    ]);
  });
});
