import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { devOpenCodeEnv, ensureBundledOpenCodeServer } from './bundled-opencode-server.mjs';
import { explicitServiceBundler } from './service-bundler.mjs';

test('service preparation rejects an invalid override without selecting another Bun', () => {
  assert.throws(() => explicitServiceBundler({ OPENCHAMBER_OPENCODE_BUN_RUNTIME: os.tmpdir() }), /Local Bun runtime not found/);
  assert.equal(explicitServiceBundler({ OPENCHAMBER_OPENCODE_BUN_RUNTIME: process.execPath }), fs.realpathSync(process.execPath));
});

test('a CLI the caller names wins and nothing is prepared', () => {
  const env = devOpenCodeEnv('missing checkout', { OPENCODE_BINARY: process.execPath, OPENCHAMBER_BUNDLED_OPENCODE_SERVER_DIR: 'unused' });
  assert.deepEqual(env, { OPENCODE_BINARY: process.execPath });
});

test('invalid explicit CLI never falls back to another backend', () => {
  assert.throws(() => devOpenCodeEnv('.', { OPENCODE_BINARY: os.tmpdir() }), /does not name an executable CLI/);
});

test('an explicit service must be a fork of the pinned version but need not have the latest commit', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-selected-server-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'service');
  const cfg = { OPENCHAMBER_BUNDLED_OPENCODE_SERVER_DIR: dir };
  fs.mkdirSync(path.join(root, 'packages/electron'), { recursive: true });
  fs.writeFileSync(path.join(root, 'packages/electron/package.json'), JSON.stringify({ devDependencies: { '@opencode/server': '2.3.2' } }));
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'serve.mjs'), '');
  const manifest = (version, fork) => fs.writeFileSync(path.join(dir, 'assets/manifest.json'), JSON.stringify({ platform: process.platform, arch: process.arch, version, fork }));
  manifest('2.3.2');
  assert.throws(() => devOpenCodeEnv(root, cfg), /Expected a fork/);
  manifest('2.3.0', { commit: 'older', stamp: 'abc' });
  assert.throws(() => devOpenCodeEnv(root, cfg), /Expected a fork/);
  manifest('2.3.2', { commit: 'older', stamp: 'abc' });
  assert.deepEqual(devOpenCodeEnv(root, cfg), cfg);
});

test('a failed preparation stops at once and says what to run', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-bundled-opencode-'));
  try {
    const electron = path.join(root, 'packages', 'electron');
    fs.mkdirSync(path.join(electron, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(electron, 'package.json'), JSON.stringify({ devDependencies: { '@opencode/server': '2.3.0' } }));
    fs.writeFileSync(path.join(electron, 'scripts', 'prepare-opencode-server.mjs'), 'console.error("getaddrinfo ENOTFOUND registry.npmjs.org"); process.exit(1)\n');
    assert.throws(
      () => ensureBundledOpenCodeServer(root),
      /Could not prepare the bundled OpenCode server 2\.3\.0 \(.*ENOTFOUND registry\.npmjs\.org.*\).*prepare:opencode-server.*OPENCODE_BINARY/s,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a same-version bundle is stale when its OpenChamber build recipe changed', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-bundle-revision-'));
  try {
    const electron = path.join(root, 'packages', 'electron');
    const web = path.join(root, 'packages', 'web');
    const artifact = path.join(electron, 'resources', 'opencode-server');
    fs.mkdirSync(path.join(artifact, 'assets'), { recursive: true });
    for (const dir of [electron, web]) {
      fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'scripts', 'prepare-opencode-server.mjs'), '// original recipe');
    }
    fs.writeFileSync(path.join(electron, 'package.json'), JSON.stringify({ devDependencies: { '@opencode/server': '2.5.1' } }));
    fs.writeFileSync(path.join(artifact, 'serve.mjs'), '');
    const manifestPath = path.join(artifact, 'assets', 'manifest.json');
    const manifest = { version: '2.5.1', platform: process.platform, arch: process.arch };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    assert.equal(isBundledOpenCodeServerCurrent(root), false);
    fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, sourceFingerprint: bundledOpenCodeSourceFingerprint(root) }));
    assert.equal(ensureBundledOpenCodeServer(root), artifact);
    for (const plugin of plugins) {
      fs.writeFileSync(plugin, '// patched plugin');
      assert.equal(isBundledOpenCodeServerCurrent(root), false, plugin);
      fs.writeFileSync(plugin, '// original plugin');
      assert.equal(isBundledOpenCodeServerCurrent(root), true, plugin);
    }
    fs.writeFileSync(path.join(web, 'scripts', 'prepare-opencode-server.mjs'), '// patched recipe');
    assert.equal(isBundledOpenCodeServerCurrent(root), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
