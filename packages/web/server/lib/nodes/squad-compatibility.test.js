import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createNodeStatusReader, createSquadControlReader } from '../node-self/status.js';
import { registerNodeWorkflowAgents } from '../node-self/workflow-agents.js';
import { createWorkflowAgentRouter, MACHINE_AGENT_PATH, machineAgentRequestSchema } from '../workflows/machine-agents.js';
import { createPoolRuntime } from '../pools/runtime.js';
import { createPoolStore } from '../pools/store.js';
import { claim, create } from '../pools/queue.js';
import { OpenChamberControlError } from '../openchamber-control/error.js';
import { createMachineAgentPort } from './workflow-agents.js';

const old = { id: 'a1b2c3d4e5f6', name: 'Older', agents: true, auto: true };
const current = { ...old, id: 'b1b2c3d4e5f6', name: 'Updated' };
const project = { directory: '/repo', identity: 'project' };
const directory = `/nodes/${current.id}/repo`;
const input = { runId: 'pool_example', requestId: 'request', agentKey: 'audit', directory: '/repo',
  text: 'Inspect', title: 'Inspect', signal: new AbortController().signal, onSession() {},
  readDelivered: () => ({ state: 'completed', text: '', errorMessage: '' }) };

function paired({ downgrade = false, loseResponse = false, askStatus, post } = {}) {
  const sent = [];
  const placed = [];
  const nodes = [old, current, { ...current, id: 'c1b2c3d4e5f6', agents: false }];
  const supported = new Set([current.id]);
  const status = id => ({ slots: { free: id === current.id ? 1 : 5, total: 5 }, capabilities: ['node.hub.v1', 'node.squad.v1', ...(supported.has(id) ? ['node.squad.v2'] : [])] });
  const host = { known: async () => nodes, isBlocked: () => false, liveOf: id => ({
    reach: 'online', route: 'direct', projects: [project], status: status(id), checkedAt: Date.now(),
  }) };
  const port = createMachineAgentPort({
    host, localName: () => 'Local', drain() {},
    autoSources: { local: async () => ({ included: false }), askStatus: askStatus ?? (async id => status(id)) },
    delegation: {
      resolveNodeForAgents: async ref => nodes.find(n => n.id === ref || n.name === ref),
      callerIdentity: async () => project.identity, projectsOf: async () => [project], matchingFolders: folders => folders,
      callJson: async (id, { body }) => {
        sent.push({ id, body });
        if (post) return post(id, body);
        if (loseResponse && sent.length === 1) {
          supported.delete(id);
          throw new Error('Connection lost');
        }
        if (downgrade && body.action !== 'node.squad.v1' && !machineAgentRequestSchema.safeParse(body).success) {
          throw new OpenChamberControlError('Unknown action', 400, { code: 'invalid_request' });
        }
        if (body.action === 'workflow-agent.usage') return { gone: false, read: null };
        return { sessionId: 'ses_worker', afterIdleId: null };
      },
    },
  });
  const router = createWorkflowAgentRouter({ local: {}, machines: () => port, slotRetryMs: 1 });
  const start = (target, extra) => router.start({ ...input, target, onPlaced: p => placed.push(p), ...extra });
  return { router, start, supported, sent, placed, port };
}

it('skips a v1 machine with more slots only for Squad', async () => {
  const { start, sent, placed } = paired();
  await start({ kind: 'auto' }, { readOnly: true });
  expect(placed.map(p => p.nodeId)).toEqual([current.id]);
  expect(sent[0].body).toMatchObject({ action: 'node.squad.v2', input: { action: 'workflow-agent.start', input: { readOnly: true } } });
  await start({ kind: 'auto' }, { runId: 'wf_regular' });
  expect(sent[1]).toMatchObject({ id: old.id, body: { action: 'workflow-agent.start' } });
});

it('refuses an explicit old machine before placement and allows it after an update', async () => {
  const { start, sent, placed, supported } = paired();
  const target = { kind: 'node', node: old.name };
  await expect(start(target)).rejects.toThrow(/Update OpenChamber on Older/);
  expect(placed).toEqual([]);
  expect(sent).toEqual([]);
  supported.add(old.id);
  await start(target);
  expect(sent.map(call => call.id)).toEqual([old.id]);
});

it('alerts the owner about a pinned old machine without starting an agent or holding a slot', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'squad-update-'));
  const { port, sent } = paired();
  const notes = [];
  const runtime = createPoolRuntime({ dataDir: dir, local: {}, machines: () => port, enabled: async () => true,
    ownerDirectory: async () => dir, postSynthetic: async (_, note) => { notes.push(note); }, changed() {} });
  try {
    const { squadId } = await runtime.executeAction('squad.create', { squad: {
      goal: 'Check', approvedModels: ['provider/model'], tasks: [{ key: 'inspect', brief: 'Inspect' }],
      roles: [{ name: 'execute', model: 'provider/model', target: { kind: 'node', node: old.name } }],
    } }, 'owner');
    await vi.waitFor(() => expect(notes).toHaveLength(1));
    expect(notes[0].text).toContain('Update OpenChamber on Older');
    expect(await runtime.executeAction('squad.status', { squadId }, 'owner')).toMatchObject({
      running: 0, blocked: 1, tasks: [{ state: 'blocked', question: expect.stringContaining('Update OpenChamber on Older') }],
    });
    expect(sent).toEqual([]);
  } finally {
    runtime.shutdown();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it('checks saved placements and follow-ups again but can attach to a previously admitted turn', async () => {
  const { router, start, sent, supported } = paired();
  await start({ kind: 'auto' });
  supported.clear();
  const prior = { ...input, directory, sessionId: 'ses_worker', afterIdleId: null };
  await expect(router.followUp(prior)).rejects.toThrow(/Update OpenChamber on Updated/);
  await expect(start({ kind: 'auto' }, { placement: { nodeId: current.id, directory, name: current.name } })).rejects.toThrow(/Update OpenChamber on Updated/);
  await expect(start({ kind: 'auto' })).rejects.toThrow(/update OpenChamber/i);
  await router.attach(prior);
  expect(sent.map(call => call.body.action)).toEqual(['node.squad.v2', 'workflow-agent.attach']);
});

it('checks the version again before retrying a lost admission call', async () => {
  const { start, sent } = paired({ loseResponse: true });
  await expect(start({ kind: 'node', node: current.name })).rejects.toThrow(/Update OpenChamber on Updated/);
  expect(sent.map(call => call.body.action)).toEqual(['node.squad.v2']);
});

it('never falls back to v1 or an ordinary request after a downgrade between status and admission', async () => {
  const { router, start, sent } = paired({ downgrade: true });
  await expect(start({ kind: 'auto' })).rejects.toThrow(/Update OpenChamber on Updated/);
  await expect(router.followUp({ ...input, directory, sessionId: 'ses_worker' })).rejects.toThrow(/Update OpenChamber on Updated/);
  expect(sent.map(({ body }) => [body.action, body.input.action])).toEqual([
    ['node.squad.v2', 'workflow-agent.start'],
    ['node.squad.v2', 'workflow-agent.follow-up'],
  ]);
});

function machineStatus(readSquadControl) {
  return createNodeStatusReader({
    readSquadControl, readServerId: async () => 'server', readName: () => 'machine', version: '1', platform: 'linux',
    readSlotSetting: async () => 2, readSessionStates: () => ({}), readModels: async () => [],
  }).read;
}

it.each([false, null])('excludes unavailable Squad machines before placement and explains why, control=%s', async enabled => {
  const read = machineStatus(createSquadControlReader(async () => {
    if (enabled === null) throw new Error('Cannot read settings');
    return { agentControlToolEnabled: enabled };
  }));
  const reason = enabled === false ? /control tool is off/i : /could not verify the control tool/i;
  const { start, placed, sent } = paired({ askStatus: read });
  expect((await read()).capabilities).not.toContain('node.squad.v1');
  expect((await read()).capabilities).not.toContain('node.squad.v2');
  await expect(start({ kind: 'node', node: current.name })).rejects.toThrow(reason);
  await expect(start({ kind: 'auto' })).rejects.toThrow(reason);
  expect(placed).toEqual([]);
  expect(sent).toEqual([]);
  await start({ kind: 'node', node: current.name }, { runId: 'wf_regular' });
  expect(sent[0].body.action).toBe('workflow-agent.start');
});

it.each([false, null, 'offline'])('recovers a lost Auto admission on the original machine without forwarding the prompt, control=%s', async enabled => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'squad-receipt-'));
  let control = true;
  const readSquadControl = createSquadControlReader(async () => control === true ? {} : { agentControlToolEnabled: control });
  const read = machineStatus(readSquadControl);
  const app = express();
  const reserveSlot = vi.fn(async () => ({ bind() {}, release() {} }));
  const sessions = { start: vi.fn(async ({ onSession, admission, onPrompt }) => {
    await onSession('ses_worker');
    await admission.beforePrompt(null);
    await onPrompt(null);
    return new Promise(() => {});
  }) };
  const agents = registerNodeWorkflowAgents(app, { dataDir, sessions, reserveSlot, readSquadControl,
    hubOf: async () => ({ hub: 'hub' }), agentsOff: async () => false });
  let calls = 0;
  const { start, sent, placed } = paired({
    askStatus: async id => {
      if (id === old.id) return { slots: { free: 1 }, capabilities: ['node.squad.v2'] };
      if (control === 'offline') throw new Error('No status response');
      return read();
    },
    post: async (_, body) => {
      const response = await request(app).post(MACHINE_AGENT_PATH).send(body);
      if (response.status !== 200) throw new OpenChamberControlError(response.body.error, response.status, { code: response.body.code });
      if (++calls === 1) {
        control = enabled;
        throw new Error('Lost admission response');
      }
      if (calls === 2) throw new Error('Lost receipt response');
      return response.body;
    },
  });
  try {
    await expect(start({ kind: 'auto' })).resolves.toMatchObject({ sessionId: 'ses_worker' });
    expect(placed.map(p => p.nodeId)).toEqual([current.id]);
    expect(sent.map(s => s.id)).toEqual([current.id, current.id, current.id]);
    for (const { body } of sent.slice(1)) expect(body).toEqual({
      action: 'node.squad.v2', receiptOnly: true,
      input: { requestId: input.requestId, runId: input.runId, agentKey: input.agentKey, directory: input.directory },
    });
    expect(sessions.start).toHaveBeenCalledOnce();
    expect(reserveSlot).toHaveBeenCalledOnce();
  } finally {
    agents.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

it('blocks an uncertain placement when control changes without a receipt, even with another Auto candidate', async () => {
  let calls = 0;
  const read = machineStatus(async () => ++calls === 1);
  const { start, sent, placed, router } = paired({
    askStatus: async id => id === current.id ? read() : { slots: { free: 1 }, capabilities: ['node.squad.v2'] },
    post: async () => { throw new OpenChamberControlError('The control tool is off', 409, { code: 'refused_by_policy' }); },
  });
  await expect(start({ kind: 'auto' })).rejects.toThrow(/control tool is off/);
  await expect(router.followUp({ ...input, directory, sessionId: 'ses_worker' })).rejects.toThrow(/control tool is off/);
  expect(placed.map(p => p.nodeId)).toEqual([current.id]);
  expect(sent.map(({ id, body }) => [id, body.receiptOnly])).toEqual([[current.id, true], [current.id, true]]);
});

it.each([true, false])('restores an admitted turn on an old machine with reportRequired=%s', async required => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'squad-version-'));
  const store = createPoolStore(dir);
  const { port, sent } = paired();
  const runtime = createPoolRuntime({ dataDir: dir, local: {}, machines: () => port, enabled: async () => true,
    ownerDirectory: async () => dir, postSynthetic: async () => {}, changed() {} });
  try {
    const pool = create('owner', dir, { goal: 'Check', approvedModels: ['provider/model'],
      roles: [{ name: 'execute', model: 'provider/model', target: { kind: 'node', node: old.name } }],
      tasks: [{ key: 'inspect', brief: 'Inspect' }] });
    const { attempt } = claim(pool, new Map());
    Object.assign(attempt, { admitted: true, sessionId: 'ses_old', placed: {
      nodeId: old.id, name: old.name, directory: `/nodes/${old.id}/repo`,
    } });
    if (required) attempt.reportRequired = true;
    store.transaction(save => save(pool));
    runtime.wake();
    await vi.waitFor(() => expect(sent.some(s => s.body.action === 'workflow-agent.attach')).toBe(true));
    await runtime.receiveAgentTurn({ runId: pool.poolId, requestId: attempt.fence, agentKey: 'inspect', nodeId: old.id,
      turn: 'ses_old:', outcome: { state: 'completed', text: JSON.stringify({ summary: 'Legacy', evidence: ['log'] }), errorMessage: '', idleId: 'idle1' } });
    await vi.waitFor(() => expect(store.get(pool.poolId).tasks[0].state).toBe(required ? 'blocked' : 'done'));
    const task = store.get(pool.poolId).tasks[0];
    if (required) expect(task.question).toMatch(/without submitting a final report/);
    else expect(task.summary).toBe('Legacy');
    expect(sent.every(s => ['workflow-agent.usage', 'workflow-agent.attach'].includes(s.body.action))).toBe(true);
  } finally {
    runtime.shutdown();
    store.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
