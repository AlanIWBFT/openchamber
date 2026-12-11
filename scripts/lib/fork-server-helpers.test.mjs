import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ensureWindowsServiceHelpers, helperOutputs, stageWindowsServiceHelpers, windowsServiceHelpers } from './fork-server-helpers.mjs';

test('HMR rebuilds only the helper with changed sources or a missing binary', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fork-native-inputs-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (file, data) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data); };
  const helpers = windowsServiceHelpers();
  for (const h of helpers) {
    const pkg = path.join(root, 'packages', 'core');
    write(path.join(pkg, 'package.json'), '{}');
    write(path.join(pkg, 'script', `ensure-${h.name}.ts`), 'build');
    write(path.join(pkg, 'src', h.name, 'source.cs'), 'A');
  }
  const builds = [];
  const prepare = (_, helper, env) => {
    if (helper.arch) assert.equal(env.OPENCHAMBER_TARGET_ARCH, helper.arch);
    builds.push(helper.key);
    for (const file of helperOutputs(root, helper)) write(file, helper.arch || 'binary');
  };
  const ensure = (architectures) => ensureWindowsServiceHelpers(root, root, { ...process.env, OPENCHAMBER_TARGET_ARCH: 'other' }, { prepare, architectures });
  ensure();
  ensure();
  assert.deepEqual(builds.splice(0), ['recycleHelper', 'shellFiles']);
  write(path.join(root, 'packages/core/src/windows-recycle/another.cs'), 'B');
  ensure();
  assert.deepEqual(builds.splice(0), ['recycleHelper']);
  fs.renameSync(helperOutputs(root, helpers[0])[0], path.join(root, 'moved.dll'));
  ensure();
  assert.deepEqual(builds.splice(0), ['recycleHelper']);
  const bootstrap = helperOutputs(root, helpers[1]).find(file => file.endsWith('.zip'));
  fs.renameSync(bootstrap, path.join(root, 'moved.zip'));
  const assets = path.join(root, 'assets');
  assert.throws(() => stageWindowsServiceHelpers(root, assets), /sitecustomize\.zip/);
  ensure();
  assert.deepEqual(builds.splice(0), ['shellFiles']);
  const portable = ['x64', 'arm64'];
  ensure(portable);
  assert.deepEqual(builds, ['shellFiles']);
  const { manifest } = stageWindowsServiceHelpers(root, assets, portable);
  for (const arch of portable) {
    for (const name of ['sitecustomize.zip', 'FileApp.props']) assert.equal(fs.readFileSync(path.join(assets, manifest.shellFiles, arch, name), 'utf8'), arch);
  }
});
