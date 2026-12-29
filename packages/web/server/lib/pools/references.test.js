import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createOpenChamberControlService } from '../openchamber-control/service.js';
import { openOrchestrator } from '../orchestrator/database.js';
import { shownId } from './names.js';
import { claim, create } from './queue.js';
import { createPoolServer } from './server.js';
import { createPoolStore } from './store.js';

let directory, store, server, control, session;
const owner = 'ses_owner';
const id = 'ses_worker';
const open = () => {
  const client = () => ({ session: { get: async ({ sessionID }) => session ?? { id: sessionID, location: { directory } } } });
  server = createPoolServer(directory, {}, { shutdown() {} }, client, async () => ({}), () => {});
  control = createOpenChamberControlService({ poolRuntime: server });
};
const seed = (title, caller = owner) => {
  const pool = create(caller, directory, { goal: 'Inspect', title, approvedModels: ['fixture/model'],
    tasks: [{ key: 'inspect', brief: 'Inspect' }, { key: 'test', brief: 'Check', dependsOn: ['inspect'] }] });
  pool.state = 'paused';
  store.transaction(save => save(pool));
  return pool;
};
const call = (action, input = {}, context = {}) => control.execute(action, input, directory, {
  contextSessionId: owner, controlToolAuthorized: true, contextMessageId: 'msg_test', contextCallId: crypto.randomUUID(), ...context,
});
beforeEach(() => {
  session = undefined;
  directory = mkdtempSync(join(tmpdir(), 'squad-refs-'));
  store = createPoolStore(directory);
  open();
});
afterEach(() => {
  control.close();
  server.shutdown();
  store.close();
  rmSync(directory, { recursive: true, force: true });
});

it('keeps references through rename, restart and deletion and never chooses among multiple owned squads', async () => {
  const first = seed('Test');
  seed('Test', 'ses_peer');
  const { squadRef } = await call('squad.status');
  expect(squadRef).toBe(1);
  expect(await call('squad.result', { squadName: 'Test' })).toMatchObject({ squadRef, squadId: shownId(first.poolId) });
  seed('Build');
  await expect(call('squad.stop')).rejects.toMatchObject({ code: 'ambiguous_squad' });
  await expect(call('squad.status', { squadRef, squadName: 'Build' })).rejects.toThrow(/Conflicting/);
  await expect(call('squad.configure', { squadName: 'Build', squadId: first.poolId, squad: { title: 'Other' } })).rejects.toThrow(/Conflicting/);
  await expect(call('squad.status', { squadName: 'Tes' })).rejects.toMatchObject({ code: 'unknown_squad' });
  await expect(call('squad.status', { squadRef }, { contextSessionId: 'ses_peer' })).rejects.toThrow(/Unknown squadRef/);
  await expect(call('squad.status', { squadId: first.poolId }, { contextSessionId: 'ses_peer' })).rejects.toMatchObject({ statusCode: 403 });
  for (const context of [{ contextCallId: undefined }, { contextMessageId: '' }, { controlToolAuthorized: false }, { hubCaller: {} }, { startedByExtension: 'tool' }]) {
    await expect(call('squad.status', { squadRef }, context)).rejects.toMatchObject({ statusCode: 403 });
  }
  await call('squad.configure', { squadRef, squad: { title: 'Build' } });
  control.close();
  server.shutdown();
  open();
  const list = await call('squad.list');
  expect(list).toMatchObject([{ squadRef: 2, title: 'Build' }, { squadRef, title: 'Build' }]);
  await expect(call('squad.status', { squadName: 'Build' })).rejects.toMatchObject({ code: 'ambiguous_squad' });
  expect(await call('squad.status', { squadRef })).toMatchObject({ title: 'Build', squadId: shownId(first.poolId) });
  const db = openOrchestrator(directory);
  try {
    db.run('DELETE FROM pools WHERE id=?', [first.poolId]);
  } finally {
    db.close();
  }
  seed('Other');
  await expect(call('squad.stop', { squadRef })).rejects.toMatchObject({ statusCode: 404 });
  expect(await call('squad.list')).toMatchObject([{ squadRef: 3 }, { squadRef: 2 }]);
});

it('checks the plugin identity, session metadata and admission on every worker action', async () => {
  const pool = seed('Team');
  const other = seed('Other');
  pool.state = 'running';
  const task = claim(pool, new Map());
  const attempt = task.attempt;
  Object.assign(attempt, { sessionId: id, admitted: true, reportRequired: true });
  const save = () => store.transaction(commit => commit(pool));
  save();
  const link = { kind: 'workflow-agent', parentID: owner, poolId: pool.poolId, poolFence: attempt.fence };
  const worker = { id, metadata: { openchamber: link } };
  const context = { contextSessionId: id, contextPoolFence: attempt.fence };
  const status = (input = {}, patch = {}) => call('squad.status', input, { ...context, ...patch });
  session = worker;
  expect(await status()).toMatchObject({ squadId: shownId(pool.poolId) });
  expect(await status({ squadId: pool.poolId })).not.toHaveProperty('squadRef');
  await expect(status({ squadId: pool.poolId }, { contextCallId: undefined })).rejects.toMatchObject({ statusCode: 403 });
  await expect(call('help', { topic: 'squad.message' }, context)).resolves.toMatchObject({ action: 'squad.message' });
  await expect(call('help', { topic: 'squad.stop' }, context)).rejects.toMatchObject({ statusCode: 403 });
  for (const target of [{ squadId: other.poolId }, { squadName: 'Team' }, { squadRef: 1 }, { squad: { squadId: other.poolId } }]) {
    await expect(status(target)).rejects.toThrow();
  }
  for (const patch of [{ contextPoolFence: undefined }, { contextPoolFence: 'previous' }, { contextSessionId: owner }, { controlToolAuthorized: false }]) {
    await expect(status({}, patch)).rejects.toMatchObject({ statusCode: 403 });
  }
  for (const patch of [{ metadata: {} }, { parentID: 'ses_other' }, { permissions: [{ action: 'openchamber', resource: '*', effect: 'deny' }] },
    ...[{ poolId: other.poolId }, { parentID: 'ses_peer' }, { poolFence: 'other' }, { remoteOwner: { hub: 'other' } }].map(fields => ({ metadata: { openchamber: { ...link, ...fields } } }))]) {
    session = { ...worker, ...patch };
    await expect(status()).rejects.toMatchObject({ statusCode: 403 });
  }
  session = worker;
  for (const patch of [{ admitted: false }, { resolution: { decision: 'retry', reason: 'Interrupted' } }, { sessionId: 'other' }]) {
    task.attempt = { ...attempt, ...patch };
    save();
    for (const action of ['squad.knowledge', 'squad.status', 'squad.result', 'squad.message', 'squad.messages']) {
      await expect(call(action, {}, context)).rejects.toMatchObject({ statusCode: 403 });
    }
  }
});
