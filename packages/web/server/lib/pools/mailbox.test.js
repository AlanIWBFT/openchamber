import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createOpenChamberControlService } from '../openchamber-control/service.js';
import { createDispatchOutboxStore } from '../node-self/outbox.js';
import { createPoolServer } from './server.js';
import { createPoolStore } from './store.js';
import { claim, create } from './queue.js';
import { createPoolMailbox, receivePoolKnowledge } from './mailbox.js';
import { machineAgentRequestSchema } from '../workflows/machine-agents.js';
import { attachMachineAgentPort } from '../nodes/workflow-agents.js';

it('routes a worker control call to its hub and refuses the same worker after its claim ends', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pool-mail-'));
  const machine = path.join(dir, 'machine');
  const settings = async () => ({ agentControlToolEnabled: true });
  const workflows = { shutdown() {} };
  const hub = createPoolServer(dir, {}, workflows, null, settings, () => {});
  const client = () => ({ session: { get: async ({ sessionID }) => ({ id: sessionID, metadata: { openchamber: link } }) } });
  const worker = createPoolServer(machine, {}, workflows, client, settings, () => {});
  const control = createOpenChamberControlService({ poolRuntime: worker });
  const store = createPoolStore(dir);
  const node = { id: 'aaaabbbbcccc', agents: true };
  const session = 'ses_worker';
  const pool = create('owner', dir, { goal: 'Find an answer', approvedModels: ['provider/approved'], tasks: [
    { key: 'audit', brief: 'Read evidence' },
    { key: 'label', brief: 'Use a pill', dependsOn: ['audit'] },
    { key: 'checks', brief: 'Check PIN removal' },
  ] });
  const evidence = Array.from({ length: 18 }, (_, index) => `${index} ${'x'.repeat(7200)}`);
  Object.assign(pool.tasks[2], { state: 'done', summary: 'PIN removed', evidence });
  const task = claim(pool, new Map());
  task.attempt.sessionId = session;
  task.attempt.admitted = true;
  task.attempt.placed = { nodeId: node.id, name: 'machine', directory: `/nodes/${node.id}/repo` };
  store.transaction(save => save(pool));
  const route = { hub: 'hub', directory: '/repo', runId: pool.poolId, agentKey: task.key, requestId: task.attempt.fence };
  const link = { kind: 'workflow-agent', parentKind: 'run', parentID: pool.poolId, poolId: pool.poolId, poolFence: route.requestId,
    remoteOwner: { sessionId: pool.poolId, hub: route.hub } };
  const receive = receivePoolKnowledge(hub.receive, hub, () => ({
    async call(_nodeId, request) {
      worker.mailbox.answer('other hub', { ...request.input, page: null });
      worker.mailbox.answer(route.hub, machineAgentRequestSchema.parse(request).input);
    },
  }), async () => true);
  const outbox = createDispatchOutboxStore({
    dataDir: machine,
    onWrite: async () => {
      for (const entry of await outbox.list(route.hub)) {
        await receive(entry, node);
        await outbox.ack(route.hub, [entry.id]);
      }
    },
  });
  let unbind = worker.mailbox.bind(session, route, () => outbox);
  const file = path.join(os.tmpdir(), `oc-squad-${createHash('sha256').update(route.requestId).digest('hex').slice(0, 32)}-test.txt`);
  attachMachineAgentPort({
    drain() {},
    async call(_nodeId, request) {
      if (request.action === 'workflow-agent.usage') return { gone: false, read: null };
      if (request.action === 'workflow-agent.attach') return { armed: true };
      throw new Error(`Unexpected machine action: ${request.action}`);
    },
  });
  const call = (action, squad = {}, contextPoolFence = route.requestId, contextCallId = crypto.randomUUID()) => control.execute(action, { squad }, '/repo', {
    controlToolAuthorized: true, contextMessageId: 'msg_test', contextCallId, contextSessionId: session, contextPoolFence,
  });
  const publish = () => call('squad.knowledge', { knowledge: ['observed'] });
  try {
    await expect(call('squad.status', {}, 'stale')).rejects.toThrow(/current claim/);
    link.remoteOwner.hub = 'other';
    await expect(call('squad.status')).rejects.toThrow(/current claim/);
    link.remoteOwner.hub = route.hub;
    await expect(call('squad.configure', { limit: 5 })).rejects.toThrow();
    const result = await call('squad.result');
    expect(result.tasks[0]).toMatchObject({ key: task.key, brief: task.brief });
    expect(result.tasks[2].evidence).toEqual(evidence);
    expect((await call('squad.status')).tasks[2]).not.toHaveProperty('evidence');
    expect((await call('squad.result', { key: 'checks' })).tasks[0].evidence).toEqual(evidence);
    const first = await call('squad.result', { limit: 2 });
    expect(first).toMatchObject({ keys: ['audit', 'label', 'checks'], hasMore: true, after: 2 });
    expect((await call('squad.result', { after: first.after })).tasks[0].evidence).toEqual(evidence);
    await expect(call('squad.messages')).resolves.toMatchObject({ messages: [] });
    const message = { to: { group: 'related' }, text: 'Replace PIN with a pill' };
    const send = (key, body = message) => call('squad.message', body, route.requestId, key);
    await expect(send('one')).resolves.toMatchObject({ recipients: ['label'], id: 1 });
    await expect(send('one')).resolves.toMatchObject({ id: 1 });
    await expect(send('one', { ...message, text: 'Different' })).rejects.toThrow(/different squad message/);
    await expect(send('two')).resolves.toMatchObject({ id: 2 });
    expect((await call('squad.messages')).messages[0].text).toBe('Replace PIN with a pill');
    const report = { squadId: pool.poolId, poolFence: route.requestId, poolReportId: 'call-1',
      squad: { state: 'progress', summary: 'Read the evidence', evidence: ['Passed'] } };
    for (let i = 0; i < 2; i++) await expect(worker.executeAction('report.send', report, session)).resolves.toEqual({ accepted: true });
    expect(store.get(pool.poolId).tasks[0].attempt.updates).toMatchObject([{ evidence: ['Passed'] }]);
    expect((await publish()).facts[0]).toMatchObject({ text: 'observed', source: task.key, sessionId: session });
    expect(store.latest(pool.poolId).newest).toBe(1);
    const final = { ...report, poolReportId: 'call-2', squad: { state: 'done', summary: 'Read the evidence',
      artifacts: [{ kind: 'test', label: 'Test', name: 'test.txt' }] } };
    await expect(worker.executeAction('report.send', final, session)).rejects.toThrow(/Missing squad artifacts/);
    await fs.writeFile(file, 'Passed', { flag: 'wx' });
    const bad = { ...final, squad: { ...final.squad, tasks: [{ key: 'test', brief: 'Test', resources: ['wrong'] }] } };
    await expect(worker.executeAction('report.send', bad, session)).rejects.toThrow(/wrong.*none/);
    expect(await fs.readFile(file, 'utf8')).toBe('Passed');
    await expect(worker.executeAction('report.send', final, session)).resolves.toEqual({ accepted: true });
    await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
    unbind();
    unbind = worker.mailbox.bind(session, route, () => outbox);
    await expect(worker.executeAction('report.send', final, session)).resolves.toEqual({ accepted: true });
    await fs.writeFile(file, 'Replacement');
    await expect(worker.executeAction('report.send', final, session)).resolves.toEqual({ accepted: true });
    expect(await fs.readFile(file, 'utf8')).toBe('Replacement');
    expect(store.get(pool.poolId).tasks[0].attempt.report.artifacts).toMatchObject([{ label: 'Test', size: 6 }]);
    task.attempt.delivered = { turn: `${session}:`, outcome: { state: 'completed', text: '', errorMessage: '' } };
    store.transaction(save => save(pool));
    await expect(publish()).rejects.toThrow(/current squad answer/);
    unbind();
    await expect(publish()).rejects.toThrow(/current claim/);
  } finally {
    unbind();
    hub.shutdown();
    attachMachineAgentPort(null);
    worker.shutdown();
    store.close();
    await fs.rm(file, { force: true });
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it('keeps a report until hub acknowledgement and withholds staged evidence when file sharing is revoked', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'squad-outbox-'));
  const outbox = createDispatchOutboxStore({ dataDir: dir });
  const mailbox = createPoolMailbox(async () => {}, async () => true);
  const unbind = mailbox.bind('worker', { hub: 'hub', runId: 'pool_1', agentKey: 'test', requestId: 'fence', directory: '/repo' }, () => outbox);
  const send = () => mailbox.exchange('worker', 'pool_1', { summary: 'Done', state: 'done',
    artifacts: [{ kind: 'test', text: 'test transcript', label: 'Test' }] }, 'report.send', 'fence', 'call-1');
  try {
    const request = send();
    const [entry] = await outbox.list('hub');
    expect(entry.metadata.outcome).toMatchObject({ reportId: 'call-1', captured: [Buffer.from('test transcript').toString('base64')] });
    vi.stubEnv('OPENCHAMBER_ENTERPRISE_MODE', '1');
    await expect(send()).rejects.toThrow(/administrator/);
    expect(JSON.stringify(await outbox.page('hub', null))).not.toContain('test transcript');
    expect((await outbox.page('hub', null)).entries[0].metadata.outcome.captured).toBeUndefined();
    vi.unstubAllEnvs();
    unbind();
    await expect(request).rejects.toThrow(/current squad answer/);
    expect((await outbox.page('hub', null)).entries).toHaveLength(1);
    await outbox.ack('hub', [entry.id]);
    expect(await fs.readFile(path.join(dir, 'dispatch-outbox.json'), 'utf8')).not.toContain(entry.metadata.outcome.captured[0]);
    await expect(outbox.write({ ...entry, id: 'msg_aaaaaaaa', text: 'x'.repeat(8 * 1024 * 1024) })).rejects.toThrow(/too large/);
  } finally {
    vi.unstubAllEnvs();
    unbind();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it('reconciles a transient 409 and rejects a persistent 409 on remote mailbox worker notices', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const calls = [];
  let persistent = false;
  const mailbox = createPoolMailbox(async (_session, message) => {
    calls.push(message.id);
    if (persistent || calls.length === 1) throw Object.assign(new Error('conflict'), { status: 409 });
  }, async () => true);
  const route = { hub: 'hub', runId: 'pool_1', agentKey: 'ui', requestId: 'fence', directory: '/repo' };
  const unbind = mailbox.bind('ses_worker', route, () => null);
  const notice = { runId: 'pool_1', agentKey: 'ui', sessionId: 'ses_worker', fence: 'fence', directory: '/repo', id: 'msg_000000000001notice01', kind: 'message', text: 'Hello' };
  try {
    await mailbox.notice('hub', notice);
    expect(calls).toEqual(['msg_000000000001notice01', 'msg_000000000001notice01']);

    persistent = true;
    await expect(mailbox.notice('hub', { ...notice, id: 'msg_000000000002notice02' })).rejects.toMatchObject({ status: 409 });
    expect(calls.slice(2)).toEqual(['msg_000000000002notice02', 'msg_000000000002notice02']);
    expect(warn).toHaveBeenCalled();
  } finally {
    warn.mockRestore();
    unbind();
  }
});
