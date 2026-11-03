import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { editorFileLineUrl, tryOpenAssociatedCodeAtLine, validateLocalPath } from './path-open-utils.mjs';

test('editor file links keep filename characters separate from the cursor position', () => {
  const file = path.resolve('dir', 'a #50%.ts');
  for (const editor of ['vscode', 'vscode-insiders', 'cursor']) {
    const url = new URL(editorFileLineUrl(editor, file, 42, 3));
    assert.equal(url.protocol, `${editor}:`);
    assert.equal(url.host, 'file');
    assert.equal(decodeURIComponent(url.pathname).replace(/^\/(?=[A-Z]:)/i, ''), `${file.replaceAll('\\', '/')}:42:3`);
    assert.equal(url.hash, '');
    assert.ok(editorFileLineUrl(editor, file, 42).endsWith('.ts:42'));
  }
  assert.throws(() => editorFileLineUrl('finder', file, 42));
  assert.throws(() => editorFileLineUrl('vscode', file, -1));
  assert.throws(() => editorFileLineUrl('vscode', file, 1, '3'));
});

test('local path validation preserves whitespace in an absolute filename', async () => {
  const target = path.resolve('report.md  ');
  const stats = { isDirectory: () => false };
  const checked = [];
  mock.method(fsp, 'stat', async (value) => { checked.push(value); return stats; });
  mock.method(fsp, 'access', async (value) => { checked.push(value); });
  try {
    assert.deepEqual(await validateLocalPath(target), { path: target, stats });
    assert.deepEqual(checked, [target, target]);
    await assert.rejects(validateLocalPath('   '), /Path is required/);
  } finally {
    mock.restoreAll();
  }
});

test('the current Windows file association gets the location only for VS Code', async () => {
  const file = String.raw`C:\work\示例 #50%.xml`;
  let executable = String.raw`C:\Editors\VS Code\Code.exe`;
  const queries = [];
  const launches = [];
  const lookup = async (target) => { queries.push(target); return executable ? [executable, '%1'] : null; };
  const launch = async (program, args) => { launches.push({ program, args }); };
  assert.equal(await tryOpenAssociatedCodeAtLine(file, 42, 3, lookup, launch), true);
  assert.deepEqual(launches[0], { program: executable, args: ['--goto', `${file}:42:3`] });
  executable = String.raw`C:\Editors\Code - Insiders.EXE`;
  assert.equal(await tryOpenAssociatedCodeAtLine(file, 7, undefined, lookup, launch), true);
  assert.deepEqual(launches[1], { program: executable, args: ['--goto', `${file}:7`] });
  for (executable of [String.raw`C:\Other\notepad.exe`, String.raw`C:\Other\VSCodium.exe`, 'code.exe', null]) {
    assert.equal(await tryOpenAssociatedCodeAtLine(file, 42, 3, lookup, launch), false);
  }
  assert.deepEqual(queries, Array(6).fill(file));
  assert.equal(launches.length, 2);
});

test('goto preserves associated editor arguments and replaces only the file placeholder', async () => {
  const program = String.raw`C:\VS Code\Code.exe`;
  const file = String.raw`C:\work\示例 #%1.xml`;
  const launch = mock.fn();
  for (const placeholder of ['%1', '%L', '%l']) {
    const lookup = () => [program, '--profile', 'XML tools', '--new-window', '--', placeholder, '%*'];
    assert.equal(await tryOpenAssociatedCodeAtLine(file, 42, 3, lookup, launch), true);
    assert.deepEqual(launch.mock.calls.at(-1).arguments, [program, ['--goto', '--profile', 'XML tools', '--new-window', '--', `${file}:42:3`]]);
  }
  for (const args of [[], ['--profile', '%LOCALAPPDATA%', '%1'], ['prefix%1'], ['%1', '%L']]) {
    assert.equal(await tryOpenAssociatedCodeAtLine(file, 7, undefined, () => [program, ...args], launch), false);
  }
  assert.equal(launch.mock.callCount(), 3);
});

test('an unavailable association or editor falls back to normal file opening', async () => {
  const fail = async () => { throw new Error('unavailable'); };
  const file = String.raw`C:\work\file.ts`;
  assert.equal(await tryOpenAssociatedCodeAtLine(file, 1, undefined, fail), false);
  assert.equal(await tryOpenAssociatedCodeAtLine(file, 1, undefined, () => [String.raw`C:\Editors\Code.exe`, '%1'], fail), false);
  const lookup = mock.fn();
  for (const [line, column] of [[undefined, undefined], [0, 1], [42, '3'], [Infinity, 3]]) {
    assert.equal(await tryOpenAssociatedCodeAtLine(file, line, column, lookup), false);
  }
  assert.equal(lookup.mock.callCount(), 0);
});
