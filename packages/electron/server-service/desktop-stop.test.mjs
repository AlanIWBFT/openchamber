import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createServiceConnection } from './client.mjs';
import { startControlServer } from './control-server.mjs';
import { launchKeyFor } from './launch.mjs';
import '../../web/scripts/register-server-sources.mjs';

const sourceExports = registerHooks({
  resolve: (specifier, context, next) => next(specifier, { ...context, conditions: [...context.conditions, 'openchamber-source'] }),
});
const { createDesktopServerService } = await import('./desktop.mjs');
sourceExports.deregister();

const log = { info() {}, warn() {} };
const tempProfile = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-stop-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const serviceProcess = (t) => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore' });
  t.after(() => child.kill());
  return child;
};

test('quit during reconnect stops the authenticated service without waiting for its HTTP port', { timeout: 8000 }, async (t) => {
  const userDataDir = tempProfile(t);
  const child = serviceProcess(t);
  const launch = { userDataDir, buildId: 'test', settingsPath: path.join(userDataDir, 'settings.json'), serverConfig: {} };
  const service = createDesktopServerService({
    app: { on() {} }, BrowserWindow: { getAllWindows: () => [] }, webRequest: { onBeforeRequest() {} },
    launch, clientToken: 'test', getRuntimeConfig: () => ({}), log,
  });
  const info = { protocol: 1, appVersion: 'test', buildId: launch.buildId, launchKey: launchKeyFor(launch.settingsPath, {}),
    generation: '1', pid: child.pid, startedAt: 1, state: 'ready', port: 1, error: null };
  const reattached = Promise.withResolvers();
  let requestedDeadline;
  const serve = (onMainAttached) => startControlServer({
    userDataDir, getInfo: () => info, onMainAttached, log,
    handlers: {
      trustClientToken: () => true, setHostState: () => true, takeSessionsNotifiedWithoutMain: () => [],
      getOpenCodeProcessInfo: () => null, shutdown: ({ deadline }) => { requestedDeadline = deadline; child.kill(); return true; },
    },
  });
  const first = await serve();
  try {
    await service.start();
  } finally {
    await first.close();
  }
  Object.assign(info, { state: 'starting', generation: '2', port: null });
  const replacement = await serve(reattached.resolve);
  try {
    await reattached.promise;
    const deadline = Date.now() + 1500;
    const exit = once(child, 'exit');
    await service.handle.stop({ deadline });
    assert.equal(requestedDeadline, deadline);
    assert.ok(Date.now() < deadline);
    await exit;
  } finally {
    await replacement.close();
  }
});

test('quit bounds an unauthenticated child start and never spawns another service', async (t) => {
  const userDataDir = tempProfile(t);
  const spawned = Promise.withResolvers();
  let launches = 0;
  const connection = createServiceConnection({
    userDataDir, buildId: 'test', launchKey: 'test', handlers: {}, log,
    spawnService() {
      launches += 1;
      const child = serviceProcess(t);
      spawned.resolve(child);
      return child;
    },
  });
  const start = assert.rejects(connection.connectOrStart({ startTimeoutMs: 3000 }), /quitting/);
  const child = await spawned.promise;
  const exit = once(child, 'exit');
  const deadline = Date.now() + 250;
  await assert.rejects(connection.stop({ deadline }), /did not answer before shutdown/);
  assert.ok(Date.now() < deadline + 1000);
  await Promise.all([start, exit]);
  assert.equal(launches, 1);
});
