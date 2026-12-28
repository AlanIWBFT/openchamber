import express from 'express';
import request from 'supertest';
import { expect, onTestFinished, test, vi } from 'vitest';
import { opencodeClient } from '@/lib/opencode/client';
import { getRuntimeApiBaseUrl, getRuntimeKey, switchRuntimeEndpoint } from '@/lib/runtime-switch';
import { takeOverSession } from '@/sync/session-take-over';
import { createExtensionWaitsRuntime } from '../extension-waits/runtime.js';
import { createSessionReport } from '../openchamber-control/session-report.js';
import { OPERATOR_CHILD_RULES } from '../openchamber-sessions/create-session.js';
import { createOpenChamberSessionService, registerOpenChamberSessionRoutes } from '../openchamber-sessions/routes.js';
import { createSessionMetadataStore } from '../openchamber-sessions/session-metadata-store.js';
import { createManagedSessionKnowledgeRuntime } from './managed-runtime.js';
import { createSessionKnowledgeRuntime, KNOWLEDGE_ENTRY_KEYS as keys } from './runtime.js';

const id = 'ses_timer';
const directory = '/repo';
const host = { dataDir: process.env.OPENCHAMBER_DATA_DIR, buildOpenCodeUrl: path => `http://opencode.test${path}`, getOpenCodeAuthHeaders: () => ({}) };

test.each(['local', 'remote'])('a timer resumes a taken-over %s child with user tools before the user sends a message', async (owner) => {
  const original = { apiBaseUrl: getRuntimeApiBaseUrl(), runtimeKey: getRuntimeKey() };
  const link = owner === 'local' ? { parentID: 'ses_parent' } : { remoteOwner: { hub: 'hub', hubLabel: 'Other', sessionId: 'ses_parent' } };
  const session = {
    id, directory, location: { directory }, permissions: OPERATOR_CHILD_RULES,
    metadata: { openchamber: { kind: 'operator-child', ...link } },
  };
  const readSession = async () => ({ ...session });
  const located = Promise.withResolvers();
  const store = createSessionMetadataStore({
    dataDir: host.dataDir, openCode: {
      read: async () => session.metadata,
      write: async (_, metadata) => {
        session.metadata = metadata;
        if (owner === 'remote') switchRuntimeEndpoint({ apiBaseUrl: '', runtimeKey: 'other' });
      },
    },
  });
  const held = new Map([[keys.responseStyle, 'Keep replies short.']]);
  const pendingWrite = Promise.withResolvers();
  let delayChild = false;
  const knowledge = createManagedSessionKnowledgeRuntime({
    readSessionMetadata: store.get, resolveProjectId: async () => null, isManagedOpenCode: () => true,
    readSettings: async () => ({}), isAgentMemoryEnabled: async () => false, isWorkflowToolEnabled: async () => false,
    hasProjectActions: async () => false, hasMachinesForAgents: async () => false,
    listWorktrees: async () => [{ path: '/main' }, { path: directory }],
    readCheckoutBranch: async () => 'agile-chipmunk', readPlaceholderBranch: async (_, branch) => branch,
    openCodeSessionClient: () => ({
      session: { get: readSession }, plugin: { list: async () => ({ data: [{ id: 'openchamber' }] }) },
      agent: { list: async () => ({ data: [{ permissions: [] }] }) },
      experimental: { session: { instructions: { entry: {
        list: async () => Array.from(held, ([key, value]) => ({ key, value })),
        put: async ({ key, value }) => {
          if (delayChild && key === keys.guidance) {
            delayChild = false;
            pendingWrite.resolve();
            await located.promise;
          }
          held.set(key, value);
        },
        remove: async ({ key }) => held.delete(key),
      } } } },
    }),
  });
  expect(await knowledge.sync(id, directory)).toBe(true);
  expect(held.get(keys.guidance)).toContain('openchamber_report');
  expect(held.has(keys.render)).toBe(false);
  expect(held.get(keys.checkout)).not.toContain('work.name');
  const app = express();
  registerOpenChamberSessionRoutes(app, {
    ...host, sessionMetadataStore: store, persistSessionMetadata: store.setSessionMetadata, sessionKnowledgeRuntime: knowledge,
    createOpenCodeClient: () => ({ session: { get: async () => {
      located.resolve();
      return readSession();
    } } }),
  });
  let now = 1_000_000;
  const wake = Promise.withResolvers();
  const waits = createExtensionWaitsRuntime({
    ...host, listGuests: async () => [], now: () => now, quietMs: 0,
    fetchImpl: async (url, init) => {
      const { pathname } = new URL(url);
      if (pathname === '/api/info') return Response.json({ version: '2.4.1' });
      if (pathname === '/api/session/active') return Response.json({ data: {} });
      if (pathname === '/api/session') return Response.json({ data: [], cursor: {} });
      if (pathname === '/api/experimental/automation') return Response.json({ data: [] });
      if (pathname === `/api/session/${id}/synthetic`) {
        const body = JSON.parse(init.body);
        wake.resolve({ body, entries: new Map(held) });
        return Response.json({ data: { id: body.id } });
      }
      return Response.json({}, { status: 404 });
    },
  });
  onTestFinished(async () => {
    if (getRuntimeKey() !== original.runtimeKey) switchRuntimeEndpoint(original);
    opencodeClient.reconnectToRuntimeBaseUrl();
    vi.unstubAllGlobals();
    waits.stop();
    await waits.flush();
  });
  waits.start({ subscribeEvent: () => () => {}, subscribeStatus: () => () => {} });
  await waits.startWait({ sessionID: id, directory, source: 'timer', args: { minutes: 1 } });
  const requests = [];
  vi.stubGlobal('fetch', async (input, init) => {
    const req = new Request(input, init);
    const path = new URL(req.url).pathname;
    if (path === `/api/session/${id}`) {
      if (req.method === 'GET') return Response.json({ data: session });
      session.permissions = (await req.json()).permissions;
      return new Response(null, { status: 204 });
    }
    if (!path.startsWith('/api/openchamber/sessions/')) return Response.json({}, { status: 404 });
    requests.push(path);
    const result = await request(app).post(path).send(await req.json());
    return Response.json(result.body, { status: result.status });
  });
  switchRuntimeEndpoint({ apiBaseUrl: 'https://ui.test', runtimeKey: 'original' });
  opencodeClient.reconnectToRuntimeBaseUrl();
  let previous;
  if (owner === 'remote') {
    held.delete(keys.guidance);
    delayChild = true;
    previous = knowledge.sync(id, directory);
    await pendingWrite.promise;
  }
  const result = await takeOverSession(id, directory);
  if (previous) {
    expect(result).toBeNull();
    expect(await previous).toBe(true);
  } else expect(result.id).toBe(id);
  expect(requests).toEqual([`/api/openchamber/sessions/${id}/metadata`]);
  expect(session.permissions).toEqual([]);
  expect(session.metadata.openchamber.kind).toBeUndefined();
  const { report } = createSessionReport({ readSession, updateSessionMetadata: store.updateSessionMetadata });
  await expect(report({ state: 'done', summary: 'Finished' }, id)).rejects.toMatchObject({ statusCode: 403 });
  now += 60_000;
  await waits.runChecks();
  const { body, entries } = await wake.promise;
  expect(body).toMatchObject({ delivery: 'steer', resume: true });
  expect(entries.get(keys.guidance)).not.toContain('openchamber_report');
  expect(entries.has(keys.render)).toBe(true);
  expect(entries.has(keys.secrets)).toBe(true);
  expect(entries.has(keys.naming)).toBe(true);
  expect(entries.get(keys.checkout)).toContain('work.name');
  expect(entries.get(keys.responseStyle)).toBe('Keep replies short.');
});

test.each(['location', 'tool host'])('an unavailable %s leaves the committed takeover in place', async (failure) => {
  let unavailable = true;
  let metadata = { openchamber: { kind: 'operator-child', parentID: 'ses_parent' } };
  const store = createSessionMetadataStore({
    dataDir: host.dataDir, openCode: {
      read: async () => metadata,
      write: async (_, next) => {
        if (unavailable) throw new Error('write failed');
        metadata = next;
      },
    },
  });
  const get = vi.fn(async () => failure === 'location' ? { id } : { id, location: { directory } });
  const write = vi.fn();
  const sessionKnowledgeRuntime = createSessionKnowledgeRuntime({
    resolveProjectId: async () => null, isMemoryToolAvailable: async () => false, readSessionMetadata: store.get,
    isToolHost: async () => null,
    instructionEntries: { list: async () => [], put: write, remove: write },
  });
  const service = createOpenChamberSessionService({
    ...host, sessionMetadataStore: store, sessionKnowledgeRuntime, createOpenCodeClient: () => ({ session: { get } }),
  });
  const takeover = () => service.setMetadata(id, { patch: { openchamber: { parentID: null, kind: null } } });
  await expect(takeover()).rejects.toThrow('write failed');
  unavailable = false;
  await service.setMetadata(id, { patch: { openchamber: { report: null } } });
  expect(get).not.toHaveBeenCalled();
  expect(await takeover()).toEqual({ metadata: { openchamber: {} } });
  expect(metadata.openchamber.kind).toBeUndefined();
  expect(get).toHaveBeenCalledOnce();
  expect(write).not.toHaveBeenCalled();
});
