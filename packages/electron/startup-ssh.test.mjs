import assert from 'node:assert/strict';
import test from 'node:test';
import { runNativeStartup } from './test-support/native-electron.mjs';

import { connectDefaultSshInstanceAtStartup, resolveDefaultSshInstanceId } from './startup-ssh.mjs';

const fakeManager = (connect) => {
  const disconnected = [];
  return {
    disconnected,
    connect,
    disconnect: async (id) => { disconnected.push(id); },
  };
};

test('only an SSH instance id counts as the default SSH instance', () => {
  const instances = [{ id: 'ssh-1' }];
  assert.equal(resolveDefaultSshInstanceId('ssh-1', instances), 'ssh-1');
  assert.equal(resolveDefaultSshInstanceId('local', instances), null);
  assert.equal(resolveDefaultSshInstanceId('', instances), null);
});

test('a ready tunnel resolves ok and keeps the connection', async () => {
  const manager = fakeManager(async () => {});
  assert.deepEqual(await connectDefaultSshInstanceAtStartup({ sshManager: manager, instanceId: 'ssh-1' }), { ok: true });
  assert.deepEqual(manager.disconnected, []);
});

test('a failed connect reports why and tears the attempt down', async () => {
  const manager = fakeManager(async () => { throw new Error('Permission denied'); });
  const result = await connectDefaultSshInstanceAtStartup({ sshManager: manager, instanceId: 'ssh-1' });
  assert.deepEqual(result, { ok: false, reason: 'Permission denied' });
  assert.deepEqual(manager.disconnected, ['ssh-1']);
});

test('a connect that outlasts the bound is stopped', async () => {
  const manager = fakeManager(() => new Promise(() => {}));
  const result = await connectDefaultSshInstanceAtStartup({ sshManager: manager, instanceId: 'ssh-1', timeoutMs: 10 });
  assert.deepEqual(result, { ok: false, reason: 'timeout' });
  assert.deepEqual(manager.disconnected, ['ssh-1']);
});

test('native windows retain the startup target and reuse the local window after switching machines', () => {
  for (const bundled of [false, true]) {
    for (const scenario of ['fallback', 'remote', 'environment', 'relay']) {
      const result = runNativeStartup([
        '--input-type=module',
        '--eval', `await (${runNativeWindowScenario.toString()})(${JSON.stringify({ bundled, scenario, mainUrl: new URL('./main.mjs', import.meta.url).href, edgeUrl: new URL('./test-support/native-electron.mjs', import.meta.url).href })})`,
      ]);
      assert.equal(result.status, 0, `${scenario}, bundled=${bundled}\n${result.error?.message || result.stderr || result.stdout}`);
    }
  }
});

async function runNativeWindowScenario({ bundled, scenario, mainUrl, edgeUrl }) {
  const { default: assert } = await import('node:assert/strict');
  const { configureHmrApi, installNativeElectron } = await import(edgeUrl);
  const { writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const dir = process.env.OPENCHAMBER_DATA_DIR;
  const host = { id: 'ssh-1', label: 'SSH', url: 'http://127.0.0.1:43001/', clientToken: 'fixture-ssh', requestHeaders: { 'X-Fixture-Ssh': 'remote' } };
  const settings = { desktopDefaultHostId: scenario === 'environment' ? 'local' : host.id, desktopHosts: [host], desktopSshInstances: scenario === 'fallback' ? [{ id: host.id, sshCommand: 'ssh -F missing-test-config fixture.invalid' }] : [], desktopLocalClientToken: 'fixture-local' };
  if (scenario === 'relay') {
    settings.desktopDefaultHostId = 'local';
    const hostEncPubJwk = { kty: 'EC', crv: 'P-256', x: 'f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU', y: 'x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0' };
    settings.desktopHosts = [{ id: 'home', label: 'Home', url: 'relay://home', relay: { relayUrl: 'wss://relay.example/ws', serverId: 'home', hostEncPubJwk } }];
  }
  process.env.OPENCHAMBER_DATA_DIR = dir;
  process.resourcesPath = dir;
  const api = await configureHmrApi();
  process.env.SHELL = '/bin/false';
  process.env.OPENCHAMBER_SKIP_LOCAL_SERVER = scenario === 'environment' ? '1' : '0';
  process.env.OPENCHAMBER_SERVER_URL = scenario === 'environment' ? 'https://remote.example.test/chamber' : '';
  writeFileSync(`${dir}/settings.json`, JSON.stringify(settings));
  const ready = Promise.withResolvers();
  const startupPage = Promise.withResolvers();
  const fetch = async () => new Response(JSON.stringify({ capabilities: ['api.runtime-url.v1'], openchamberVersion: '2.7.2' }), { headers: { 'content-type': 'application/json' } });
  const { app, windows, handlers, quit } = installNativeElectron({
    directory: dir, fetch, app: { whenReady: () => ready.promise },
    // The HMR splash is a data: page; the first other page is where startup lands.
    onNavigate: (_window, url) => { if (!url.startsWith('data:')) startupPage.resolve(); },
  });
  const runtimeOf = (window) => {
    const args = new Map(window.options.webPreferences.additionalArguments.map((arg) => {
      const separator = arg.indexOf('=');
      return [arg.slice(0, separator), arg.slice(separator + 1)];
    }));
    return {
      apiBaseUrl: args.get('--openchamber-api-base-url'),
      clientToken: args.get('--openchamber-client-token'),
      requestHeaders: JSON.parse(args.get('--openchamber-runtime-headers')),
    };
  };
  const reopen = async () => {
    const count = windows.length;
    for (const w of windows) w.destroyed = true;
    await Promise.all(app.listeners('activate').map((listener) => listener()));
    assert.equal(windows.length, count + 1);
    return windows.at(-1);
  };
  const newWindow = async (window) => {
    const count = windows.length;
    await handlers.get('openchamber:invoke')({ sender: window.webContents }, 'desktop_new_window');
    assert.equal(windows.length, count + 1);
    return windows.at(-1);
  };
  try {
    await import(mainUrl);
    ready.resolve();
    // Activation during startup only shows the splash, so wait for startup's own page
    // and let it settle; the activation below then reopens a window after startup.
    await startupPage.promise;
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(windows[0]?.url);
    process.env.OPENCHAMBER_ELECTRON_USE_BUNDLED_UI = bundled ? '1' : '0';
    const reopened = await reopen();
    // Local HMR uses the same-origin Vite proxy. Bundled pages authenticate directly to the embedded API.
    const localToken = bundled ? runtimeOf(reopened).clientToken : '';
    if (scenario === 'fallback' && bundled) {
      const { isDesktopLocalClientRequest } = await import('@openchamber/web/server/lib/client-auth/desktop-local-token.js');
      assert.ok(isDesktopLocalClientRequest(localToken, { socket: { remoteAddress: '127.0.0.1' } }));
    }
    const expected = scenario === 'fallback' || scenario === 'relay'
      ? { apiBaseUrl: bundled ? api : '', clientToken: localToken, requestHeaders: {} }
      : scenario === 'remote'
        ? { apiBaseUrl: host.url, clientToken: host.clientToken, requestHeaders: host.requestHeaders }
        : { apiBaseUrl: 'https://remote.example.test/chamber', clientToken: '', requestHeaders: {} };
    assert.deepEqual(runtimeOf(reopened), expected);
    if (scenario !== 'environment' || bundled) {
      const webUrl = scenario === 'fallback' || scenario === 'relay' ? 'http://127.0.0.1:5173' : host.url;
      assert.equal(reopened.url, bundled ? 'openchamber-ui://app/index.html' : webUrl);
    }
    if (scenario === 'fallback' || scenario === 'remote') {
      const additional = await newWindow(reopened);
      assert.deepEqual(runtimeOf(additional), expected);
      assert.equal(additional.url, reopened.url);
    }
    if (scenario === 'relay') {
      // Switch the main window to a private relay, then follow two local notifications.
      const invoke = (window, command, args) => handlers.get('openchamber:invoke')({ sender: window.webContents }, command, args);
      await invoke(reopened, 'desktop_set_window_runtime_key', { runtimeKey: 'host:home', privateRelay: true });
      const open = (sessionId) => invoke(reopened, 'desktop_open_host_session', { runtimeKey: 'local', sessionId });
      const count = windows.length;
      await open('ses_first');
      const local = windows.at(-1);
      assert.equal(new URL(local.url).searchParams.get('session'), 'ses_first');
      assert.equal(new URL(local.url).host, new URL(reopened.url).host);
      if (!bundled) assert.deepEqual(runtimeOf(local), expected);
      const prefix = '--openchamber-runtime-key=';
      const runtimeKey = bundled ? local.__ocRuntimeConfig.runtimeKey
        : local.options.webPreferences.additionalArguments.find((arg) => arg.startsWith(prefix)).slice(prefix.length);
      await invoke(local, 'desktop_set_window_runtime_key', { runtimeKey });
      local.webContents.isLoading = () => false;
      const events = [];
      local.webContents.send = (_, payload) => events.push(payload);
      await open('ses_second');
      assert.equal(windows.length, count + 1);
      assert.deepEqual(events, [{ event: 'openchamber:open-session', detail: { sessionId: 'ses_second' } }]);
      await invoke(reopened, 'desktop_new_window_at_url', { url: api });
      const switched = windows.at(-1);
      assert.equal(windows.length, count + 2);
      assert.equal(switched.url, reopened.url);
      if (!bundled) assert.deepEqual(runtimeOf(switched), expected);
    } else if (scenario === 'fallback') {
      // A different default must remain selectable after the failed SSH boot.
      settings.desktopDefaultHostId = 'another-host';
      const otherHost = { id: 'another-host', label: 'Other', url: 'https://other.example.test/', clientToken: 'fixture-other', requestHeaders: { 'X-Fixture-Other': 'other' } };
      const { createDesktopWindows, readDesktopWindowsSync } = await import('@openchamber/web/server/lib/nodes/windows.js');
      await createDesktopWindows({ directory: join(dir, 'nodes') }).writeHosts([...readDesktopWindowsSync(join(dir, 'nodes')).hosts, otherHost]);
      writeFileSync(`${dir}/settings.json`, JSON.stringify(settings));
      const remote = await reopen();
      const remoteRuntime = { apiBaseUrl: otherHost.url, clientToken: otherHost.clientToken, requestHeaders: otherHost.requestHeaders };
      assert.deepEqual(runtimeOf(remote), remoteRuntime);
      assert.equal(remote.url, bundled ? 'openchamber-ui://app/index.html' : otherHost.url);
      const additional = await newWindow(remote);
      assert.deepEqual(runtimeOf(additional), remoteRuntime);
      assert.equal(additional.url, remote.url);
    } else if (scenario === 'environment') {
      settings.desktopDefaultHostId = null;
      writeFileSync(`${dir}/settings.json`, JSON.stringify(settings));
      assert.deepEqual(runtimeOf(await reopen()), expected);
    }
    await quit();
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
  process.exit(0);
}
