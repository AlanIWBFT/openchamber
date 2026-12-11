import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolveBunExecutable } from './bun-executable.mjs';
import { cachePath, inputIds } from './fork-server-inputs.mjs';

export const shellHostFiles = ['OpenCode.ShellFiles.dll', 'OpenCode.ShellFiles.node', 'dotnet.exe', 'FileApp.props', 'node.exe', 'python.exe', 'sitecustomize.zip', 'preload.cjs', 'License.md', 'Detours-LICENSE.txt'];
export const windowsServiceHelpers = (architectures = [process.arch]) => [
  { key: 'recycleHelper', name: 'windows-recycle', binary: 'bin/Release/netstandard2.0/OpenCode.Windows.RecycleBin.dll' },
  ...architectures.map(arch => ({ key: 'shellFiles', name: 'windows-shell-files', binary: `bin/shell-files/${arch}`, files: shellHostFiles, arch })),
];
const project = (h) => `packages/core/src/${h.name}`;
export const helperOutputs = (source, helper) => {
  const root = path.join(source, project(helper), helper.binary);
  return helper.files ? helper.files.map(file => path.join(root, file)) : [root];
};

export function stageWindowsServiceHelpers(source, assets, architectures) {
  const manifest = {};
  const files = [];
  for (const helper of windowsServiceHelpers(architectures)) {
    const name = helper.arch ? 'shell-files' : path.basename(helper.binary);
    manifest[helper.key] = name;
    const outputs = helperOutputs(source, helper);
    outputs.forEach((file, index) => {
      const dest = helper.files ? path.join(assets, name, helper.arch, helper.files[index]) : path.join(assets, name);
      if (!fs.existsSync(file)) throw new Error(`Missing fork helper for Windows: ${file}. Prepare the Windows service helpers before packing.`);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(file, dest);
      files.push(file);
    });
  }
  return { manifest, files };
}

function sources(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const name = path.join(directory, entry.name);
    if (entry.isDirectory()) return ['bin', 'obj', '__pycache__'].includes(entry.name) ? [] : sources(name);
    return /\.(?:cs|csproj|props|targets|cpp|cjs|py|txt)$/i.test(entry.name) ? [name] : [];
  });
}

function build(source, helper, env) {
  const args = ['run', '--cwd', path.join(source, 'packages', 'core'), `build:${helper.name}`];
  console.log(`[dev] Building ${helper.name}`);
  execFileSync(resolveBunExecutable({ env }), args, { cwd: source, env, windowsHide: true, stdio: 'inherit' });
}

export function ensureWindowsServiceHelpers(electron, source, env, { architectures, prepare = build } = {}) {
  const cacheDir = path.dirname(cachePath(electron));
  fs.mkdirSync(cacheDir, { recursive: true });
  for (const helper of windowsServiceHelpers(architectures)) {
    const pkg = path.join(source, 'packages', 'core');
    const files = [path.join(pkg, 'package.json'), path.join(pkg, 'script', `ensure-${helper.name}.ts`), ...sources(path.join(source, project(helper)))].sort();
    const outputs = helperOutputs(source, helper);
    const cache = path.join(cacheDir, `${helper.name}${helper.arch ? '-' + helper.arch : ''}.json`);
    const inputs = inputIds(files, source, env);
    const record = () => JSON.stringify([files, inputs, inputIds(outputs, source, env)]);
    if (fs.existsSync(cache) && outputs.every(file => fs.existsSync(file)) && fs.readFileSync(cache, 'utf8') === record()) continue;
    prepare(source, helper, helper.arch ? { ...env, OPENCHAMBER_TARGET_ARCH: helper.arch } : env);
    fs.writeFileSync(cache, record());
  }
}
