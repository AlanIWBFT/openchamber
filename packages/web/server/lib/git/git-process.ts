import { directoryReachability } from '../directory-reachability/index.js';
import { GIT_LAUNCH_DIRECTORY, launchesFrom } from './git-launch.js';
import { simpleGit } from 'simple-git';
import { stripAppImageLauncherEnv } from '../inherited-env.js';
import path from 'path';
import os from 'os';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { overlayEnvironment } from '../environment/variables.js';
import { resolveSshAuthSock } from './ssh-auth-sock.js';
import type { GitEnvironment, GitUnsafeOptions, GitFactoryOptions, GitOptions, GitReadOptions } from './service-contracts.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { resolveGitBinary } from './git-binary.js';
import { runGitReadWorkerTask as dispatchGitReadWorkerTask } from './git-read-worker-client.js';
import type { GitReadInputs, ReadEnvironment, ReadOperation } from './git-read-protocol.js';
import { execFileWithProcessBroker, getProcessBrokerSpawn, type BrokerOptions } from './process-broker.js';

export const execFileAsync = promisify(execFile);

const SIMPLE_GIT_UNSAFE_BINARY_WARNING = 'Invalid value supplied for custom binary, restricted characters must be removed';

export const throwIfGitReadCancelled = (options: GitReadOptions = {}, fallbackError?: Error) => {
  const sharedCancelled = options.cancellationView
    ? Atomics.load(options.cancellationView, 0) !== 0
    : false;
  if (!sharedCancelled && !options.signal?.aborted) {
    return;
  }

  if (options.signal?.reason instanceof Error) {
    throw options.signal.reason;
  }
  if (fallbackError instanceof Error) {
    throw fallbackError;
  }
  throw Object.assign(new Error('Git read cancelled'), { code: 'ABORT_ERR' });
};

const createSimpleGit = (options: GitFactoryOptions) => {
  if (!options?.unsafe?.allowUnsafeCustomBinary) {
    return simpleGit(options);
  }

  const originalWarn = console.warn;
  console.warn = (...args) => {
    if (String(args[0] || '').includes(SIMPLE_GIT_UNSAFE_BINARY_WARNING)) {
      return;
    }
    originalWarn(...args);
  };

  try {
    return simpleGit(options);
  } finally {
    console.warn = originalWarn;
  }
};

export const getGitBinary = () => resolveGitBinary();
export const execGitFileAsync = (args: string[], options: Omit<BrokerOptions, 'stdio'>) => (
  execFileWithProcessBroker(getGitBinary(), args, options)
  || execFileAsync(getGitBinary(), args, options)
);

let gitEnvironment: GitEnvironment | null = null;
const gitReadEnvironment = new AsyncLocalStorage<{ variables: ReadEnvironment }>();
export const withGitReadEnvironment = <T>(variables: ReadEnvironment | undefined, run: () => T) =>
  gitReadEnvironment.run({ variables: variables ?? null }, run);

export const runGitReadWorkerTask = async <K extends ReadOperation>(operation: K, payload: GitReadInputs[K], options: GitReadOptions = {}) => {
  throwIfGitReadCancelled(options);
  const environment = await directoryEnvironmentForGit(payload.directory, { refresh: false });
  throwIfGitReadCancelled(options);
  return dispatchGitReadWorkerTask(operation, { ...payload, environment }, options);
};

export const configureGitEnvironment = (runtime: GitEnvironment | null) => {
  gitEnvironment = runtime;
};

const SIMPLE_GIT_REFUSED_ENV_CATEGORIES = new Map<string, keyof GitUnsafeOptions>([
  ['editor', 'allowUnsafeEditor'],
  ['git_askpass', 'allowUnsafeAskPass'],
  ['git_config', 'allowUnsafeConfigPaths'],
  ['git_config_count', 'allowUnsafeConfigEnvCount'],
  ['git_config_global', 'allowUnsafeConfigPaths'],
  ['git_config_parameters', 'allowUnsafeConfigEnvCount'],
  ['git_config_system', 'allowUnsafeConfigPaths'],
  ['git_editor', 'allowUnsafeEditor'],
  ['git_exec_path', 'allowUnsafeExec'],
  ['git_external_diff', 'allowUnsafeDiffExternal'],
  ['git_pager', 'allowUnsafePager'],
  ['git_proxy_command', 'allowUnsafeGitProxy'],
  ['git_sequence_editor', 'allowUnsafeEditor'],
  ['git_ssh', 'allowUnsafeSshCommand'],
  ['git_ssh_command', 'allowUnsafeSshCommand'],
  ['git_template_dir', 'allowUnsafeTemplateDir'],
  ['pager', 'allowUnsafePager'],
  ['prefix', 'allowUnsafeConfigPaths'],
  ['ssh_askpass', 'allowUnsafeAskPass'],
  ['visual', 'allowUnsafeEditor'],
]);
const isRefusedBySimpleGit = (name: string) => {
  const lower = name.toLowerCase();
  return SIMPLE_GIT_REFUSED_ENV_CATEGORIES.has(lower) || lower.startsWith('git_config_key_') || lower.startsWith('git_config_value_');
};
const REPOSITORY_LOCATION_ENV_NAMES = new Set([
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR', 'GIT_NAMESPACE',
]);
const isKeptOutOfGitOverlay = (name: string) => isRefusedBySimpleGit(name) || REPOSITORY_LOCATION_ENV_NAMES.has(name.toUpperCase());

const directoryEnvironmentForGit = async (directory: string, options?: { refresh: boolean }) => {
  const request = gitReadEnvironment.getStore();
  if (request) return request.variables;
  if (!gitEnvironment || !directory) return null;
  const normalized = normalizeDirectoryPath(directory);
  const variables = options ? await gitEnvironment.forDirectory(normalized, options) : await gitEnvironment.forDirectory(normalized);
  if (!variables) return null;
  return Object.fromEntries(Object.entries(variables).filter(([name]) => !isKeptOutOfGitOverlay(name)));
};

export const buildGitEnv = async (directory: string) => {
  const inherited = stripAppImageLauncherEnv({ ...process.env });
  const variables = await directoryEnvironmentForGit(directory);
  const env = variables ? overlayEnvironment(inherited, variables) : inherited;
  if (process.platform === 'win32') {
    env.MSYS = [env.MSYS, 'noglob'].filter(Boolean).join(' ');
  }
  if (!env.SSH_AUTH_SOCK || !env.SSH_AUTH_SOCK.trim()) {
    const resolved = await resolveSshAuthSock();
    if (resolved) {
      env.SSH_AUTH_SOCK = resolved;
    }
  }
  if (env.GIT_TERMINAL_PROMPT === undefined || variables?.GIT_TERMINAL_PROMPT !== undefined) {
    env.GIT_TERMINAL_PROMPT = '0';
  }
  return env;
};

const simpleGitEnvOptions = (env: NodeJS.ProcessEnv) => {
  const unsafe: GitUnsafeOptions = {};
  for (const [key, value] of Object.entries(env)) {
    const category = SIMPLE_GIT_REFUSED_ENV_CATEGORIES.get(key.toLowerCase());
    if (category && process.env[key] === value) {
      unsafe[category] = true;
    }
  }
  return { allowEnvironment: Object.keys(env), unsafe };
};

export const createGit = async (directory: string, options: GitOptions = {}) => {
  await directoryReachability.assertReachable(directory);
  const { signal, stallTimeoutMs = 0, optionalLocks = true, extraEnv } = options;
  throwIfGitReadCancelled(options);
  const env = { ...(await buildGitEnv(directory)), ...extraEnv };
  throwIfGitReadCancelled(options);
  if (!optionalLocks) {
    env.GIT_OPTIONAL_LOCKS = '0';
  }
  const spawnOptions = { windowsHide: true };
  const timeout = stallTimeoutMs > 0 ? { block: stallTimeoutMs } : undefined;
  const binary = getGitBinary();
  const hasCustomBinary = binary.trim() && binary !== 'git' && binary !== 'git.exe';
  const { allowEnvironment, unsafe } = simpleGitEnvOptions(env);
  if (hasCustomBinary) {
    unsafe.allowUnsafeCustomBinary = true;
  }
  const baseDir = normalizeDirectoryPath(directory);
  if (!isPrimitiveString(baseDir) || !baseDir.trim()) {
    throw new Error('Git directory is required');
  }
  const gitOptions: GitFactoryOptions = {
    baseDir: GIT_LAUNCH_DIRECTORY,
    spawnOptions,
    binary,
    unsafe,
    allowEnvironment,
  };
  if (timeout) gitOptions.timeout = timeout;
  const managedSpawn = getProcessBrokerSpawn();
  if (managedSpawn) {
    gitOptions.spawn = managedSpawn;
    gitOptions.completion = { onClose: true, onExit: false };
  }
  if (signal) {
    gitOptions.abort = signal;
  }
  return launchesFrom(createSimpleGit(gitOptions), baseDir).env(env);
};

export const createGitForGlobalConfig = async () => createGit(os.homedir());

export const isPrimitiveString = (value: unknown): value is string => typeof value === 'string';

export const normalizeDirectoryPath = <Value>(value: Value) => {
  if (!isPrimitiveString(value)) {
    return value;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return trimmed;
  }

  if (trimmed === '~') {
    return os.homedir();
  }

  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }

  return trimmed;
};

export const normalizePath = <Value>(value: Value) => {
  const normalized = normalizeDirectoryPath(value);
  if (!isPrimitiveString(normalized)) {
    return normalized;
  }
  return normalized.replace(/\\/g, '/');
};
