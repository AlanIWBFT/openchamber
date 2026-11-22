import { accessSync, constants as fsConstants } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { z } from 'zod';
import { discover, fallback, headers } from '@opencode/client/service';
import type { Endpoint } from '@opencode/client/service';
import { isEnterpriseMode } from '../enterprise-mode.js';
import { readOpenCodeCliVersion } from './compatibility.js';

export interface SharedOpenCodeServiceEndpoint {
  origin: string;
  port: number;
  password: string | null;
}

export interface SharedServiceSettings {
  useGlobalOpenCodeService?: boolean | undefined;
}

export interface ServiceCliLaunch {
  binary: string;
  args: string[];
}

export interface ConnectSharedServiceOptions {
  resolveBinary?: SharedServiceConnectorDependencies['resolveBinary'];
  buildEnv?: SharedServiceConnectorDependencies['buildEnv'];
  platform?: NodeJS.Platform;
  enterpriseMode?: boolean;
  discoverService?: typeof discover;
  registrationFile?: string | undefined;
  startService?: typeof startSharedCli | undefined;
  resolveLaunch?: ((binary: string) => ServiceCliLaunch) | undefined;
  readCliVersion?: ((launch: ServiceCliLaunch, env: NodeJS.ProcessEnv) => Promise<string>) | undefined;
  allowStart?: boolean;
  assertNotShuttingDown?: (() => void) | undefined;
}

export interface SharedOpenCodeServiceConnector {
  isEnabled: () => Promise<boolean>;
  connect: (options?: Pick<ConnectSharedServiceOptions, 'allowStart' | 'assertNotShuttingDown'>) => Promise<SharedOpenCodeServiceEndpoint>;
  useCredentials: (endpoint: SharedOpenCodeServiceEndpoint) => void;
}

export type OpenCodeUpstreamChanged = (transition: 'restart' | 'shared-endpoint') => void;

export interface SharedServiceConnectorDependencies {
  readSettings: () => SharedServiceSettings | null | Promise<SharedServiceSettings | null>;
  resolveBinary: () => string | null | undefined | Promise<string | null | undefined>;
  applyBinarySettings: () => Promise<string | null>;
  buildEnv: () => NodeJS.ProcessEnv;
  setAuthPassword: (password: string, source: string) => string | null;
  discoverService?: typeof discover;
  registrationFile?: string;
  startService?: typeof startSharedCli;
  resolveLaunch?: ConnectSharedServiceOptions['resolveLaunch'];
  readCliVersion?: ConnectSharedServiceOptions['readCliVersion'];
}

const PROTECTED_SERVICE_ENV_KEYS = [
  'OPENCODE_PASSWORD',
  'OPENCODE_SERVER_PASSWORD',
  'OPENCODE_CONFIG',
  'OPENCODE_CONFIG_CONTENT',
  'OPENCHAMBER_AGENT_TOOL_URL',
  'OPENCHAMBER_AGENT_TOOL_TOKEN',
] as const;

const PROTECTED_SERVICE_ENV_SET = new Set<string>(PROTECTED_SERVICE_ENV_KEYS);

const isBundledServerLauncher = (binary: string) => binary.endsWith('.mjs') || binary.endsWith('.cjs') || binary.endsWith('.js');

const findCliOnPath = (env: NodeJS.ProcessEnv | undefined, platform: NodeJS.Platform): string | null => {
  const pathValue = env?.PATH ?? env?.Path ?? '';
  if (!pathValue) return null;
  const names = platform === 'win32' ? ['opencode.exe', 'opencode.cmd', 'opencode.bat'] : ['opencode'];
  const accessMode = platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK;
  for (const dir of pathValue.split(path.delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    for (const name of names) {
      const candidate = path.join(trimmed, name);
      try {
        accessSync(candidate, accessMode);
        return candidate;
      } catch {
        continue;
      }
    }
  }
  return null;
};

export const resolveServiceCliBinary = (
  configuredBinary: string | null | undefined,
  env: NodeJS.ProcessEnv | undefined = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null => {
  const trimmed = configuredBinary?.trim() ?? '';
  if (trimmed && !isBundledServerLauncher(trimmed)) return trimmed;
  return findCliOnPath(env, platform);
};

export const sharedOpenCodeServiceEnvironment = (env: NodeJS.ProcessEnv | undefined, platform: NodeJS.Platform = process.platform) => {
  const clean: Record<string, string> = {};
  if (env) {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) continue;
      if (PROTECTED_SERVICE_ENV_SET.has(platform === 'win32' ? key.toUpperCase() : key)) continue;
      clean[key] = value;
    }
  }
  return clean;
};

const buildServiceLaunchSpec = (launch: ServiceCliLaunch, env: NodeJS.ProcessEnv | undefined, platform: NodeJS.Platform) => {
  const cli = [launch.binary, ...launch.args];
  const clean = sharedOpenCodeServiceEnvironment(env, platform);
  if (platform === 'win32') {
    for (const key of PROTECTED_SERVICE_ENV_KEYS) clean[key] = '';
    return { command: [...cli, 'serve', '--service'], env: clean };
  }
  return {
    command: ['/usr/bin/env', ...PROTECTED_SERVICE_ENV_KEYS.flatMap((key) => ['-u', key]), ...cli, 'serve', '--service'],
    env: clean,
  };
};

export const parseSharedServiceEndpoint = (endpoint: { readonly url: string; readonly auth?: Endpoint['auth'] | undefined }): SharedOpenCodeServiceEndpoint => {
  const parsed = new URL(endpoint.url);
  const explicitPort = parsed.port ? Number.parseInt(parsed.port, 10) : NaN;
  const port = Number.isInteger(explicitPort) && explicitPort > 0
    ? explicitPort
    : (parsed.protocol === 'https:' ? 443 : 80);
  const password = endpoint.auth?.type === 'basic' && endpoint.auth.password.length > 0
    ? endpoint.auth.password
    : null;
  return {
    origin: parsed.origin,
    port,
    password,
  };
};

export const isSharedOpenCodeServiceEnabled = (settings: SharedServiceSettings | null | undefined): boolean => (
  settings?.useGlobalOpenCodeService === true
);

async function hasLiveRegistration(file: string) {
  const source = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (source === null) return false;
  const { pid } = z.object({ pid: z.number().int().positive() }).parse(JSON.parse(source));
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (z.object({ code: z.literal('ESRCH') }).safeParse(error).success) return false;
    throw error;
  }
}

async function startSharedCli(spec: ReturnType<typeof buildServiceLaunchSpec>) {
  const [binary, ...args] = spec.command;
  if (!binary) throw new Error('Missing shared service command');
  const child = spawn(binary, args, { env: spec.env, stdio: 'ignore', detached: true, windowsHide: true });
  await new Promise<void>((resolve, reject) => { child.once('error', reject); child.once('spawn', resolve); });
  child.unref();
}

export class UnsupportedSharedServiceError extends Error {
  version: string;

  constructor(version: string) {
    super(`The shared OpenCode service (${version}) is not the OpenChamber fork.`);
    this.name = 'UnsupportedSharedServiceError';
    this.version = version;
  }
}

const sharedIdentity = z.object({ version: z.string().min(1), pid: z.number().int().positive(), distribution: z.string().min(1).optional() });

export const connectSharedOpenCodeService = async ({
  resolveBinary,
  buildEnv = () => process.env,
  platform = process.platform,
  enterpriseMode = isEnterpriseMode(),
  discoverService = discover,
  registrationFile = fallback(),
  startService = startSharedCli,
  resolveLaunch = (cliBinary) => ({ binary: cliBinary, args: [] }),
  readCliVersion = (launch, cliEnv) => readOpenCodeCliVersion(launch, { env: cliEnv }),
  allowStart = true,
  assertNotShuttingDown,
}: ConnectSharedServiceOptions = {}): Promise<SharedOpenCodeServiceEndpoint> => {
  const find = async () => {
    const endpoint = await discoverService({ file: registrationFile });
    if (!endpoint) return null;
    const shared = parseSharedServiceEndpoint(endpoint);
    const response = await fetch(new URL('/api/info', shared.origin), {
      headers: headers(endpoint.auth ? { url: endpoint.url, auth: endpoint.auth } : { url: endpoint.url }) ?? {},
      redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    const info = response.ok && sharedIdentity.safeParse(await response.json());
    if (!info || !info.success) throw new Error('The shared OpenCode service did not return its identity.');
    if (info.data.distribution !== 'openchamber') throw new UnsupportedSharedServiceError(info.data.version);
    return shared;
  };
  const existing = await find();
  if (existing) return existing;
  if (await hasLiveRegistration(registrationFile)) throw new Error('The registered shared OpenCode service is not responding. Check it before reconnecting.');
  if (enterpriseMode) {
    throw new Error('No running shared OpenCode service was found. Enterprise mode does not start a user-configured OpenCode daemon.');
  }
  if (!allowStart) throw new Error('No running shared OpenCode service was found.');
  assertNotShuttingDown?.();
  const configured = await resolveBinary?.();
  const env = buildEnv();
  const cliBinary = resolveServiceCliBinary(configured, env, platform);
  if (!cliBinary) {
    throw new Error('No running shared OpenCode service was found, and no OpenCode CLI binary is configured to start one. Install the OpenCode CLI or set the OpenCode binary path.');
  }
  const launch = resolveLaunch(cliBinary);
  await readCliVersion(launch, env);
  assertNotShuttingDown?.();
  await startService(buildServiceLaunchSpec(launch, env, platform));
  const deadline = Date.now() + 30_000;
  do {
    assertNotShuttingDown?.();
    const started = await find();
    if (started) return started;
    await delay(150);
  } while (Date.now() < deadline);
  throw new Error('Timed out waiting for the shared OpenChamber fork service to start.');
};

export const createSharedOpenCodeServiceConnector = ({
  readSettings,
  resolveBinary,
  applyBinarySettings,
  buildEnv,
  setAuthPassword,
  discoverService = discover,
  registrationFile,
  startService,
  resolveLaunch,
  readCliVersion,
}: SharedServiceConnectorDependencies): SharedOpenCodeServiceConnector => ({
  isEnabled: async () => isSharedOpenCodeServiceEnabled(await Promise.resolve(readSettings()).catch(() => null)),
  connect: async (options = {}) =>
    connectSharedOpenCodeService({
      ...options,
      resolveBinary: async () => (await applyBinarySettings()) ?? resolveBinary(),
      buildEnv,
      discoverService,
      registrationFile,
      startService,
      resolveLaunch,
      readCliVersion,
    }),
  useCredentials: (endpoint) => { setAuthPassword(endpoint.password ?? '', 'shared-service'); },
});

export interface SharedServiceLifecycleTarget {
  assertNotShuttingDown: () => void;
  state: {
    openCodeBaseUrl: string | null;
    openCodePort: number | null;
    isOpenCodeReady: boolean;
    isExternalOpenCode: boolean;
    lastOpenCodeError: unknown;
    openCodeNotReadySince: number;
    openCodeProcess: { close: () => Promise<boolean | void> } | null;
    expressApp: unknown;
  };
  setOpenCodePort: (port: number) => void;
  lastVerifiedOrigin?: string | null;
  rememberVerifiedOrigin?: (origin: string) => void;
  recordDiagnostic: (event: string) => void;
  syncToHmrState: () => void;
  setupProxy: () => void;
  ensureOpenCodeApiPrefix: () => void;
  onUpstreamChanged?: OpenCodeUpstreamChanged | null;
}

export const selectExternalOpenCode = (
  target: Pick<SharedServiceLifecycleTarget, 'state' | 'setOpenCodePort' | 'recordDiagnostic' | 'syncToHmrState'>,
  port: number, origin: string | null | undefined, ready: boolean,
) => {
  target.state.openCodeBaseUrl = origin ?? null;
  target.setOpenCodePort(port);
  target.state.isExternalOpenCode = true;
  target.state.isOpenCodeReady = ready;
  if (ready) {
    target.state.lastOpenCodeError = null;
    target.state.openCodeNotReadySince = 0;
    target.recordDiagnostic('external connected');
  }
  target.syncToHmrState();
};

export const attachSharedService = async (
  connector: SharedOpenCodeServiceConnector,
  target: SharedServiceLifecycleTarget,
  { stopManaged = false, allowStart = true, whileStopped }: { stopManaged?: boolean; allowStart?: boolean; whileStopped?: () => Promise<void> } = {},
) => {
  const endpoint = await connector.connect({ allowStart, assertNotShuttingDown: target.assertNotShuttingDown });
  target.assertNotShuttingDown();
  const previous = target.state.openCodeBaseUrl ?? target.lastVerifiedOrigin;
  const changed = stopManaged || (previous != null && previous !== endpoint.origin);
  if (stopManaged && target.state.openCodeProcess) {
    await target.state.openCodeProcess.close();
    target.state.openCodeProcess = null;
    target.syncToHmrState();
    target.assertNotShuttingDown();
  }
  await whileStopped?.();
  target.assertNotShuttingDown();
  connector.useCredentials(endpoint);
  console.log(`Connected to shared OpenCode service at ${endpoint.origin}`);
  selectExternalOpenCode(target, endpoint.port, endpoint.origin, true);
  target.rememberVerifiedOrigin?.(endpoint.origin);
  if (target.state.expressApp) {
    target.setupProxy();
    target.ensureOpenCodeApiPrefix();
  }
  target.onUpstreamChanged?.(stopManaged ? 'restart' : 'shared-endpoint');
  return changed;
};

export const disconnectSharedService = (target: SharedServiceLifecycleTarget) => {
  target.state.openCodePort = null;
  target.state.openCodeBaseUrl = null;
  target.state.isExternalOpenCode = true;
  target.state.isOpenCodeReady = false;
  target.state.openCodeNotReadySince = Date.now();
  target.recordDiagnostic('external unavailable');
  target.syncToHmrState();
  target.onUpstreamChanged?.('shared-endpoint');
};
