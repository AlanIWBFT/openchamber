import assert from 'node:assert/strict';
import test from 'node:test';

import { createQuitRequest, createQuitRisk } from './quit-risk.mjs';

const riskWith = async (status) => {
  const risk = createQuitRisk({ getServerHandle: () => ({ getQuitRiskStatus: async () => status }), getServerUrl: () => '' });
  await risk.refresh();
  return risk;
};

test('the quit warning says the server stops and names the work that stops with it', async () => {
  const risk = await riskWith({ scheduledTasks: { enabledScheduledTasksCount: 2, runningScheduledTasksCount: 1 }, tunnel: { active: true } });
  assert.equal(risk.requiresConfirmation(), true);
  assert.equal(risk.message(), 'Quitting stops the OpenChamber server, so an active tunnel, 1 running scheduled task, 2 enabled scheduled tasks will stop until you open OpenChamber again.');
  assert.doesNotMatch(risk.message(), /sidecar/i);
});

test('nothing to lose asks nothing', async () => {
  const risk = await riskWith({ scheduledTasks: {}, tunnel: { active: false } });
  assert.equal(risk.requiresConfirmation(), false);
  assert.doesNotMatch(risk.message(), /sidecar/i);
});

test('a repeated quit while checking active sessions prompts once and a cancellation permits another attempt', async () => {
  const status = Promise.withResolvers();
  const state = {};
  const quitRisk = createQuitRisk({ getServerHandle: () => ({ getQuitRiskStatus: () => status.promise }), getServerUrl: () => '' });
  let requests = 0;
  let quits = 0;
  const requestQuit = createQuitRequest({
    state, quitRisk, keepsServerAfterQuit: () => false,
    BrowserWindow: { getAllWindows: () => [] },
    dialog: { showMessageBox: async ({ detail }) => {
      assert.match(detail, /2 working sessions/);
      return { response: ++requests === 1 ? 1 : 0 };
    } },
    performConfirmedQuit: () => { quits++; },
    log: console,
  });
  const first = requestQuit({ stopServer: true });
  await requestQuit();
  status.resolve({ scheduledTasks: {}, sessionActivity: { runningSessionsCount: 2 } });
  await first;
  assert.equal(requests, 1);
  assert.equal(quits, 0);
  assert.equal(state.stopServerOnQuit, undefined);
  await requestQuit();
  assert.equal(requests, 2);
  assert.equal(quits, 1);
});
