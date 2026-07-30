import { open } from 'node:fs/promises';

export type RunRemote = (script: string, inputFd?: number) => Promise<string>;

export type InstallMethod = 'auto' | 'npm' | 'bun';

export const REMOTE_USER_PREFIX = '$HOME/.openchamber/npm-global';
const REMOTE_BUN_CANDIDATE = '"${BUN_INSTALL:-$HOME/.bun}/bin/bun"';
const REMOTE_NVM_BIN = '${NVM_DIR:-$HOME/.nvm}/versions/node/v$(ls -1 "${NVM_DIR:-$HOME/.nvm}/versions/node" 2>/dev/null | sed "s/^v//" | sort -t. -k1,1n -k2,2n -k3,3n | tail -n 1)/bin';
export const REMOTE_OPENCODE_CANDIDATES = [
  '"${OPENCODE_BINARY:-}"',
  '"$HOME/.opencode/bin/opencode"',
  '"${BUN_INSTALL:-$HOME/.bun}/bin/opencode"',
  '"${XDG_CACHE_HOME:-$HOME/.cache}/.bun/bin/opencode"',
  '"$HOME/.local/bin/opencode"',
  '"$HOME/.openchamber/npm-global/bin/opencode"',
  `"${REMOTE_NVM_BIN}/opencode"`,
];
export const REMOTE_PATH_PREFIX = `$HOME/.opencode/bin:\${BUN_INSTALL:-$HOME/.bun}/bin:\${XDG_CACHE_HOME:-$HOME/.cache}/.bun/bin:$HOME/.local/bin:$HOME/.openchamber/npm-global/bin:${REMOTE_NVM_BIN}`;
const REMOTE_BIN_CANDIDATES = [
  '"$HOME/.openchamber/npm-global/bin/openchamber"',
  '"${BUN_INSTALL:-$HOME/.bun}/bin/openchamber"',
  '"${XDG_CACHE_HOME:-$HOME/.cache}/.bun/bin/openchamber"',
];

export const shellQuote = (value: string | number) => `'${String(value).replace(/'/g, `'\\''`)}'`;
export const remoteCli = (binPath: string) => `PATH="${REMOTE_PATH_PREFIX}:$PATH" ${shellQuote(binPath)}`;

export const parseVersionToken = (raw: string) => {
  for (const token of String(raw).split(/\s+/)) {
    const candidate = token.trim().replace(/^v/, '').replace(/[,)]+$/g, '');
    if (/^\d+(\.\d+)+(-[0-9A-Za-z.]+)?$/.test(candidate)) return candidate;
  }
  return null;
};

export const resolveRemoteTool = async (run: RunRemote, commandName: string, extraCandidates: string[] = []) => {
  const candidateList = [...extraCandidates, `"$(command -v ${commandName} 2>/dev/null)"`].join(' ');
  const script = [
    `export PATH="${REMOTE_PATH_PREFIX}:$PATH";`,
    `for candidate in ${candidateList}; do`,
    '  [ -f "$candidate" ] && [ -x "$candidate" ] || continue;',
    commandName === 'opencode' ? `  "$candidate" --openchamber-info 2>/dev/null | node -e 'const i=JSON.parse(require("fs").readFileSync(0));if(i.distribution!=="openchamber"||!i.version)process.exit(1)' 2>/dev/null || continue;` : '',
    `  printf '%s' "$candidate";`,
    '  exit 0;',
    'done',
  ].join(' ');
  try {
    return (await run(script)).trim() || null;
  } catch {
    return null;
  }
};

export interface RemoteOpenChamber {
  binPath: string;
  version: string | null;
}

export const listRemoteOpenChambers = async (run: RunRemote): Promise<RemoteOpenChamber[]> => {
  const script = [
    `export PATH="${REMOTE_PATH_PREFIX}:$PATH";`,
    `for candidate in ${REMOTE_BIN_CANDIDATES.join(' ')} "$(command -v openchamber 2>/dev/null)"; do`,
    '  [ -n "$candidate" ] || continue;',
    '  [ -x "$candidate" ] || continue;',
    '  info=$("$candidate" --version --json 2>/dev/null) || continue;',
    `  version=$(printf '%s' "$info" | node -p 'const p=JSON.parse(require("fs").readFileSync(0,"utf8"));if(p.distribution!=="openchamber"||typeof p.version!=="string")process.exit(1);p.version' 2>/dev/null) || continue;`,
    `  printf '%s\t%s\n' "$candidate" "$version";`,
    'done',
  ].join(' ');
  let output = '';
  try {
    output = await run(script);
  } catch {
    return [];
  }
  const candidates: RemoteOpenChamber[] = [];
  const seen = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    const [binPath = '', versionRaw = ''] = line.split('\t');
    const trimmed = binPath.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    candidates.push({ binPath: trimmed, version: parseVersionToken(versionRaw) });
  }
  return candidates;
};

export type ResolveTool = (commandName: string, extraCandidates: string[]) => Promise<string | null>;

export const installRemoteOpenChamber = async (
  run: RunRemote,
  version: string,
  file: string | null | undefined,
  preferred: InstallMethod = 'auto',
  resolveTool: ResolveTool = (name, extra) => resolveRemoteTool(run, name, extra),
) => {
  const bunPath = await resolveTool('bun', [REMOTE_BUN_CANDIDATE, '"${XDG_CACHE_HOME:-$HOME/.cache}/.bun/bin/bun"']);
  const npmPath = await resolveTool('npm', [`"${REMOTE_NVM_BIN}/npm"`]);
  const bunCommand = bunPath ? `${shellQuote(bunPath)} add -g "$tmp/web.tgz"` : null;
  const npmCommand = npmPath
    ? `mkdir -p "${REMOTE_USER_PREFIX}" && PATH="$(dirname ${shellQuote(npmPath)}):$PATH" ${shellQuote(npmPath)} install -g --prefix "${REMOTE_USER_PREFIX}" "$tmp/web.tgz"`
    : null;

  const commands: string[] = [];
  if (preferred === 'npm') {
    if (npmCommand) commands.push(npmCommand);
    if (bunCommand) commands.push(bunCommand);
  } else {
    if (bunCommand) commands.push(bunCommand);
    if (npmCommand) commands.push(npmCommand);
  }

  if (commands.length === 0) {
    throw new Error('Remote host has neither bun nor npm available');
  }

  if (!file) throw new Error('Set OPENCHAMBER_WEB_PACKAGE or select the matching OpenChamber fork Web tarball.');
  const archive = await open(file, 'r');
  try {
    const script = [
      `export PATH="${REMOTE_PATH_PREFIX}:$PATH"`,
      'set -eu', 'umask 077', 'tmp=$(mktemp -d)', `trap 'rm -f "$tmp/web.tgz"; rmdir "$tmp"' EXIT`,
      'cat > "$tmp/web.tgz"',
      `tar -xOzf "$tmp/web.tgz" package/package.json | node -e 'const p=JSON.parse(require("fs").readFileSync(0)); if(p.name!=="@openchamber/web" || p.version!==process.argv[1])process.exit(1)' ${shellQuote(version)}`,
      `tar -xOzf "$tmp/web.tgz" package/build/opencode-server/assets/manifest.json | node -e 'const p=JSON.parse(require("fs").readFileSync(0)); if(p.distribution!=="openchamber")process.exit(1)'`,
      commands.map(command => `(${command})`).join(' || '),
    ].join('; ');
    await run(script, archive.fd);
  } finally {
    await archive.close();
  }
};

export const remoteHasBundledOpenCode = async (run: RunRemote, binPath: string | null) => {
  if (!binPath) return false;
  const probeScript = [
    `PATH="${REMOTE_PATH_PREFIX}:$PATH"`,
    'node --input-type=module -e',
    shellQuote(`
      import fs from "node:fs";
      import path from "node:path";
      import { pathToFileURL } from "node:url";
      import { execFileSync } from "node:child_process";
      const bin = fs.realpathSync(process.argv[1]);
      const module = path.resolve(path.dirname(bin), "../server/lib/opencode/bundled-opencode-server.js");
      const runtime = await import(pathToFileURL(module).href);
      if (!runtime.canRunBundledOpenCodeServer(() => null)) process.exit(1);
      const directory = runtime.resolvePackageBundledOpenCodeServerDir();
      if (!directory) process.exit(1);
      const info = JSON.parse(execFileSync(process.execPath, [path.join(directory, "serve.mjs"), "--openchamber-info"], { encoding: "utf8", timeout: 10000 }));
      if (info.distribution !== "openchamber" || !info.version) process.exit(1);
      console.log("bundled");
    `),
    shellQuote(binPath),
    '2>/dev/null || true',
  ].join(' ');
  try {
    return (await run(probeScript)).trim() === 'bundled';
  } catch {
    return false;
  }
};

export const startRemoteOpenChamber = async (run: RunRemote, { binPath, port, bindHost, password, accountApiUrl = null }: { binPath: string; port: number; bindHost: '127.0.0.1' | '0.0.0.0'; password: string | null; accountApiUrl?: string | null }, {
  resolveTool = (name, extra) => resolveRemoteTool(run, name, extra),
  hasBundledOpenCode: probeBundled = (path) => remoteHasBundledOpenCode(run, path),
}: { resolveTool?: ResolveTool; hasBundledOpenCode?: (binPath: string) => Promise<boolean> } = {}) => {
  const hasBundledOpenCode = await probeBundled(binPath);
  const opencodePath = hasBundledOpenCode ? null : await resolveTool('opencode', REMOTE_OPENCODE_CANDIDATES);
  if (!hasBundledOpenCode && !opencodePath) {
    throw new Error('The fork opencode CLI is not installed on the remote machine and no supported bundled backend is available.');
  }
  if (bindHost === '0.0.0.0' && !password) throw new Error('Exposing the remote server to its network requires a UI password');
  let envPrefix = `PATH="${REMOTE_PATH_PREFIX}:$PATH" OPENCHAMBER_RUNTIME=ssh-remote`;
  if (opencodePath) envPrefix += ` OPENCODE_BINARY=${shellQuote(opencodePath)}`;
  if (password) envPrefix += ` OPENCHAMBER_UI_PASSWORD=${shellQuote(password)}`;
  if (accountApiUrl) envPrefix += ` OPENCHAMBER_ACCOUNT_API_URL=${shellQuote(accountApiUrl)}`;
  const output = await run(`${envPrefix} ${shellQuote(binPath)} serve --hostname ${bindHost} --port ${port}`);
  const started = output.split(/\s+/).map((token) => Number.parseInt(token, 10)).find((value) => Number.isFinite(value));
  return started || port;
};
