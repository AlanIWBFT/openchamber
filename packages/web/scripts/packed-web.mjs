import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

export const forkSdkCheck = ['node', ['--input-type=module', '-e', `
  const { distribution } = await import('@opencode/protocol/distribution');
  if (distribution !== 'openchamber') throw new Error('@opencode/protocol is not the fork');
  const { OpenCode } = await import('@opencode/client');
  const client = OpenCode.make({ baseUrl: 'http://127.0.0.1' });
  if (typeof client.session.revert?.conversation !== 'function') throw new Error('Missing fork session.revert.conversation API');
`]];

export function verifyPackedWeb(directory) {
  const root = realpathSync(directory);
  const file = (name) => {
    const target = realpathSync(path.join(root, name));
    assert(target.startsWith(root + path.sep) && statSync(target).isFile(), `Expected a bundled file: ${name}`);
    return target;
  };
  const read = (name) => JSON.parse(readFileSync(file(name), 'utf8'));
  const web = read('package.json');
  const version = web.dependencies['@opencode/client'];
  assert(version && version === web.dependencies['@opencode/schema'] && version === web.devDependencies['@opencode/server'], 'OpenCode pins disagree');
  const server = read('build/opencode-server/assets/manifest.json');
  assert.equal(server.distribution, 'openchamber', 'Wrong OpenCode server distribution');
  assert.equal(server.version, version, 'Wrong OpenCode server version');
  file('build/opencode-server/serve.mjs');
  for (const name of ['@opencode/client', '@opencode/schema', '@opencode/protocol', '@openchamber/sdk']) {
    const pkg = read(`node_modules/${name}/package.json`);
    const expected = name === '@openchamber/sdk' ? web.dependencies[name] : version;
    assert.equal(pkg.name, name, `Wrong bundled package for ${name}`);
    assert(expected && pkg.version === expected, `Expected bundled ${name}@${expected}`);
  }
  file('node_modules/@opencode/client/dist/promise/index.js');
  file('node_modules/@opencode/protocol/dist/distribution.js');
  file('node_modules/@opencode/schema/dist/index.js');
  file('node_modules/@openchamber/sdk/dist/index.js');
  execFileSync(...forkSdkCheck, { cwd: root, stdio: 'pipe' });
  return web;
}

export function unpackWeb(root, tarball) {
  const extracted = path.join(root, 'extract');
  mkdirSync(extracted);
  execFileSync('tar', ['-xzf', tarball, '-C', extracted], { stdio: 'pipe' });
  const directory = path.join(extracted, 'package');
  return { directory, manifest: verifyPackedWeb(directory) };
}
