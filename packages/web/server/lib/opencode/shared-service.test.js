import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  attachSharedService,
  connectSharedOpenCodeService,
  createSharedOpenCodeServiceConnector,
  isSharedOpenCodeServiceEnabled,
  parseSharedServiceEndpoint,
  UnsupportedSharedServiceError,
} from './shared-service.js';

describe('shared-service', () => {
  let registrationFile;
  beforeEach(async () => {
    registrationFile = path.join(await mkdtemp(path.join(os.tmpdir(), 'oc-shared-service-')), 'service.json');
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ distribution: 'openchamber', version: '2.3.2', pid: 123 })));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('leaves an unresponsive live registration alone', async () => {
    await writeFile(registrationFile, JSON.stringify({ pid: process.pid }));
    const startService = vi.fn();
    await expect(connectSharedOpenCodeService({ registrationFile, discoverService: async () => undefined, startService })).rejects.toThrow('not responding');
    expect(startService).not.toHaveBeenCalled();
  });

  it('uses the saved fork CLI on cold start and needs no local CLI to reconnect', async () => {
    let running = false;
    const applyBinarySettings = vi.fn(async () => '/outside-path/opencode');
    const resolveBinary = vi.fn(() => null);
    const startService = vi.fn(async () => { running = true; });
    const connector = createSharedOpenCodeServiceConnector({
      readSettings: async () => ({ useGlobalOpenCodeService: true }), applyBinarySettings, resolveBinary,
      buildEnv: () => ({ PATH: '' }), setAuthPassword: vi.fn(), registrationFile, startService,
      discoverService: async () => running ? { url: 'http://localhost:4312' } : undefined, readCliVersion: async () => '2.3.2',
    });
    await connector.connect();
    expect(startService.mock.calls[0][0].command.slice(-3)).toEqual(['/outside-path/opencode', 'serve', '--service']);
    await connector.connect();
    expect(applyBinarySettings).toHaveBeenCalledTimes(1);
    expect(resolveBinary).not.toHaveBeenCalled();
  });

  it('does not replace a live registration acquired during CLI verification', async () => {
    const startService = vi.fn();
    await expect(connectSharedOpenCodeService({
      registrationFile, startService, enterpriseMode: false,
      resolveBinary: () => '/opencode', discoverService: async () => undefined,
      readCliVersion: async () => {
        await writeFile(registrationFile, JSON.stringify({ pid: process.pid }));
        return '2.5.1';
      },
    })).rejects.toThrow('not responding');
    expect(startService).not.toHaveBeenCalled();
  });

  it('cannot start a detached daemon when shutdown began during fork CLI verification', async () => {
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    let stopping = false;
    const startService = vi.fn(async () => {});
    const discoverService = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValue({ url: 'http://localhost:4312' });
    const connector = createSharedOpenCodeServiceConnector({
      readSettings: async () => ({}), applyBinarySettings: async () => '/outside-path/opencode', resolveBinary: () => '/outside-path/opencode',
      buildEnv: () => ({}), setAuthPassword: vi.fn(), discoverService, registrationFile, startService,
      readCliVersion: () => { entered.resolve(); return release.promise; },
    });
    const connecting = attachSharedService(connector, { assertNotShuttingDown: () => { if (stopping) throw new Error('shutdown'); } });
    await entered.promise;
    stopping = true;
    release.resolve('2.3.2');
    await expect(connecting).rejects.toThrow('shutdown');
    expect(startService).not.toHaveBeenCalled();
  });

  it('rejects a healthy upstream service without probing or starting a CLI', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ version: '2.3.2', pid: 123 })));
    const readCliVersion = vi.fn(), startService = vi.fn();
    await expect(connectSharedOpenCodeService({ registrationFile, readCliVersion, startService, discoverService: async () => ({ url: 'http://localhost:4096' }) })).rejects.toBeInstanceOf(UnsupportedSharedServiceError);
    expect(readCliVersion).not.toHaveBeenCalled();
    expect(startService).not.toHaveBeenCalled();
  });
  it.each([() => new Response(null, { status: 401 }), () => Response.json({ version: 'incomplete' }), () => new Response('invalid')])('does not classify a failed identity probe as a foreign service', async (respond) => {
    vi.stubGlobal('fetch', vi.fn(async () => respond()));
    const startService = vi.fn();
    const result = connectSharedOpenCodeService({ registrationFile, startService, discoverService: async () => ({ url: 'http://localhost:4096' }) });
    await expect(result).rejects.toThrow();
    await expect(result).rejects.not.toBeInstanceOf(UnsupportedSharedServiceError);
    expect(startService).not.toHaveBeenCalled();
  });
  it('parses endpoint origin, port, and exact basic password including spaces', () => {
    expect(parseSharedServiceEndpoint({
      url: 'http://127.0.0.1:49374',
      auth: { type: 'basic', username: 'opencode', password: ' secret-pass ' },
    })).toEqual({
      origin: 'http://127.0.0.1:49374',
      port: 49374,
      password: ' secret-pass ',
    });
  });

  it('reuses a discovered shared service without spawning opencode even in enterprise mode', async () => {
    const discoverService = vi.fn(async () => ({
      url: 'http://127.0.0.1:49374',
      auth: { type: 'basic', username: 'opencode', password: 'discovered-password' },
    }));
    const startService = vi.fn();

    const result = await connectSharedOpenCodeService({
      enterpriseMode: true,
      discoverService,
      registrationFile, startService,
    });

    expect(result).toEqual({
      origin: 'http://127.0.0.1:49374',
      port: 49374,
      password: 'discovered-password',
    });
    expect(startService).not.toHaveBeenCalled();
  });

  it('refuses to launch a user-configured shared service in enterprise mode when none is running', async () => {
    const startService = vi.fn();
    await expect(connectSharedOpenCodeService({
      resolveBinary: () => '/usr/local/bin/opencode',
      enterpriseMode: true,
      discoverService: async () => undefined,
      registrationFile, startService,
    })).rejects.toThrow(/Enterprise mode does not start/);
    expect(startService).not.toHaveBeenCalled();
  });

  it('unsets protected env vars via /usr/bin/env -u on POSIX when starting opencode serve --service', async () => {
    const discoverService = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValue({
      url: 'http://127.0.0.1:49375',
      auth: { type: 'basic', username: 'opencode', password: 'started-password' },
    });
    const startService = vi.fn(async () => {});

    const result = await connectSharedOpenCodeService({
      resolveBinary: () => '/usr/local/bin/opencode',
      platform: 'darwin',
      enterpriseMode: false,
      buildEnv: () => ({
        PATH: '/usr/local/bin',
        OPENCODE_PASSWORD: 'leak',
        OPENCODE_SERVER_PASSWORD: 'leak',
        OPENCODE_CONFIG: '/tmp/managed.json',
        OPENCHAMBER_AGENT_TOOL_URL: 'http://127.0.0.1:1/tool',
        OPENCHAMBER_PLUGIN_KEY_FILE: '/tmp/key',
        OPENCHAMBER_PLUGIN_SECRETS_DIR: '/tmp/vault',
      }),
      discoverService,
      registrationFile, startService,
      readCliVersion: async () => '2.3.2',
    });

    expect(result).toEqual({
      origin: 'http://127.0.0.1:49375',
      port: 49375,
      password: 'started-password',
    });
    expect(startService).toHaveBeenCalledWith({
      command: [
        '/usr/bin/env',
        '-u', 'OPENCODE_PASSWORD',
        '-u', 'OPENCODE_SERVER_PASSWORD',
        '-u', 'OPENCODE_CONFIG',
        '-u', 'OPENCODE_CONFIG_CONTENT',
        '-u', 'OPENCHAMBER_AGENT_TOOL_URL',
        '-u', 'OPENCHAMBER_AGENT_TOOL_TOKEN',
        '-u', 'OPENCHAMBER_PLUGIN_KEY_FILE',
        '-u', 'OPENCHAMBER_PLUGIN_SECRETS_DIR',
        '/usr/local/bin/opencode',
        'serve',
        '--service',
      ],
      env: { PATH: '/usr/local/bin' },
    });
  });

  it('refuses to spawn serve --service using a bundled .mjs server launcher when no CLI is on PATH', async () => {
    await expect(connectSharedOpenCodeService({
      resolveBinary: () => '/Applications/OpenChamber.app/Contents/Resources/opencode-server/server.mjs',
      buildEnv: () => ({ PATH: '' }),
      enterpriseMode: false,
      discoverService: async () => undefined,
      registrationFile, startService: vi.fn(),
    })).rejects.toThrow(/No running shared OpenCode service was found/);
  });

  it('keeps the existing managed process running if connecting to the shared service fails', async () => {
    const close = vi.fn(async () => {});
    const connector = createSharedOpenCodeServiceConnector({
      readSettings: () => ({ useGlobalOpenCodeService: true }),
      resolveBinary: () => null, applyBinarySettings: async () => null,
      buildEnv: () => ({ PATH: '' }),
      setAuthPassword: vi.fn(() => null),
      discoverService: async () => undefined,
      registrationFile, startService: vi.fn(),
    });
    const state = {
      openCodeBaseUrl: null,
      openCodePort: 4096,
      isOpenCodeReady: true,
      isExternalOpenCode: false,
      lastOpenCodeError: null,
      openCodeNotReadySince: 0,
      openCodeProcess: { close },
      expressApp: {},
    };

    await expect(attachSharedService(connector, {
      assertNotShuttingDown: vi.fn(),
      state,
      setOpenCodePort: vi.fn(),
      recordDiagnostic: vi.fn(),
      syncToHmrState: vi.fn(),
      waitForPortRelease: vi.fn(async () => true),
      setupProxy: vi.fn(),
      onUpstreamChanged: vi.fn(),
    }, { stopManaged: true })).rejects.toThrow();

    expect(close).not.toHaveBeenCalled();
    expect(state.isOpenCodeReady).toBe(true);
    expect(state.isExternalOpenCode).toBe(false);
    expect(state.openCodeProcess).not.toBeNull();
  });

  it('keeps the managed credentials until the previous process stops', async () => {
    const close = vi.fn().mockRejectedValueOnce(new Error('managed stop incomplete')).mockResolvedValue(false);
    const setOpenCodePort = vi.fn();
    const setAuthPassword = vi.fn(() => 'pw');
    const waitForPortRelease = vi.fn(async () => true);
    const setupProxy = vi.fn();
    const onOpenCodeRestarted = vi.fn();
    const syncToHmrState = vi.fn();
    const recordDiagnostic = vi.fn();

    const connector = createSharedOpenCodeServiceConnector({
      readSettings: () => ({ useGlobalOpenCodeService: true }),
      resolveBinary: () => '/usr/local/bin/opencode', applyBinarySettings: async () => null,
      buildEnv: () => ({}),
      setAuthPassword,
      readCliVersion: async () => { throw new Error('not installed'); },
      discoverService: async () => ({
        url: 'http://127.0.0.1:49374',
        auth: { type: 'basic', username: 'opencode', password: 'pw' },
      }),
    });

    expect(isSharedOpenCodeServiceEnabled({ useGlobalOpenCodeService: true })).toBe(true);
    expect(await connector.isEnabled()).toBe(true);

    const state = {
      openCodeBaseUrl: null,
      openCodePort: 4096,
      isOpenCodeReady: false,
      isExternalOpenCode: false,
      lastOpenCodeError: 'old',
      openCodeNotReadySince: 123,
      openCodeProcess: { close },
      expressApp: {},
    };

    const target = {
      assertNotShuttingDown: vi.fn(),
      state,
      setOpenCodePort,
      recordDiagnostic,
      syncToHmrState,
      waitForPortRelease,
      setupProxy,
      onUpstreamChanged: onOpenCodeRestarted,
    };
    await expect(attachSharedService(connector, target, { stopManaged: true })).rejects.toThrow('managed stop incomplete');
    expect(setAuthPassword).not.toHaveBeenCalled();
    expect(state.openCodeProcess).toEqual({ close });
    expect(state.openCodePort).toBe(4096);

    await attachSharedService(connector, target, { stopManaged: true });
    expect(close).toHaveBeenCalledTimes(2);
    expect(setAuthPassword).toHaveBeenCalledWith('pw', 'shared-service');
    expect(setOpenCodePort).toHaveBeenCalledWith(49374);
    expect(state.openCodeBaseUrl).toBe('http://127.0.0.1:49374');
    expect(state.isExternalOpenCode).toBe(true);
    expect(state.isOpenCodeReady).toBe(true);
    expect(state.openCodeProcess).toBeNull();
    expect(setupProxy).toHaveBeenCalledTimes(1);
    expect(onOpenCodeRestarted).toHaveBeenCalledTimes(1);
  });
});
