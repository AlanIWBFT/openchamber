import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openLocalRefs } from '../openchamber-control/local-refs.js';
import { dispatchWait } from '../openchamber-control/waits.js';
import { createPrWatchRuntime } from '../pr-watch/runtime.js';
import { createExtensionWaitsRuntime } from './runtime.js';

const owner = 'ses_parent';
const other = 'ses_other';
const url = 'https://github.com/acme/app/pull/7';
const second = 'https://github.com/acme/app/pull/8';
let dataDir;
let localRefs;
let extensionWaits;
let prWatch;

function start() {
  const options = {
    dataDir, now: () => 1_000_000,
    buildOpenCodeUrl: (path) => `http://opencode.test${path}`, getOpenCodeAuthHeaders: () => ({}),
    fetchImpl: async () => Response.json({ version: '2.4.1' }),
  };
  localRefs = openLocalRefs(dataDir);
  extensionWaits = createExtensionWaitsRuntime({
    ...options, listGuests: async () => [], persistPath: join(dataDir, 'extensions.json'),
    proxyServiceRequest: async () => { throw new Error('Unexpected extension'); },
  });
  prWatch = createPrWatchRuntime(options);
  prWatch.attach({
    trackedItems: { setServerInterest() {}, subscribe: () => () => {} },
    readers: { sourceControl: async ({ pulls }) => ({
      status: 'ok', pulls: pulls.map((item) => ({ ...item, state: 'open', title: 'Example', headSha: 'abc', checks: { state: 'pending' }, activity: 0 })),
    }) },
  });
}
async function stop() {
  extensionWaits.stop();
  prWatch.stop();
  await Promise.all([extensionWaits.flush(), prWatch.flush()]);
  localRefs.close();
}
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'wait-refs-'));
  start();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await stop();
  await rm(dataDir, { recursive: true, force: true });
});
const run = (action, input = {}, sessionID = owner) => dispatchWait({
  action, input: { action, ...input }, sessionID, extensionWaits, prWatch, localRefs, resolveDirectory: async () => dataDir,
});
const timer = async (id = owner) => (await run('wait.start', { source: 'timer', args: { minutes: 10 } }, id)).waiting;
const pull = async (address = url, id = owner) => (await run('wait.start', { source: 'pr', args: { url: address } }, id)).watching;

it('keeps list defaults, exposes only caller choices and requires an explicit all:true across sources', async () => {
  const empty = await run('wait.list');
  expect(empty.waiting).toEqual([]);
  expect(empty.sources.slice(0, 2).map((source) => source.source)).toEqual(['timer', 'pr']);
  await expect(run('wait.stop')).rejects.toMatchObject({ statusCode: 400, candidates: [] });
  const t = await timer();
  const p = await pull();
  const foreign = await timer(other);
  await pull(url, other);
  expect(t.ref).toBeGreaterThan(0);
  expect(p.ref).toBeGreaterThan(t.ref);
  const error = await run('wait.stop').catch((cause) => cause);
  expect(error.statusCode).toBe(400);
  expect(error.candidates).toEqual([{ waitId: url, ref: p.ref, source: 'pr' }, { waitId: t.waitId, ref: t.ref, source: 'timer' }]);
  for (const input of [{ waitId: '' }, { url: ' ' }, { all: false }, { all: 'true' }, { ref: '1' }, { ref: 0 }, { ref: 1.5 },
    { waitId: t.waitId, ref: t.ref }, { url, waitId: url }, { all: true, url: '' }, { all: true, ref: p.ref },
    { all: true, waitId: t.waitId }, { all: true, watchId: 'a' }, { all: true, sessionId: other }]) {
    await expect(run('wait.stop', input)).rejects.toMatchObject({ statusCode: 400 });
  }
  await expect(run('wait.stop', { ref: 9999 })).rejects.toMatchObject({ statusCode: 404 });
  await expect(run('wait.stop', { waitId: foreign.waitId })).rejects.toMatchObject({ statusCode: 404 });
  await expect(run('wait.stop', { all: true }, '')).rejects.toMatchObject({ statusCode: 400 });
  expect((await run('wait.list')).waiting.map((w) => w.ref)).toEqual([p.ref, t.ref]);
  expect(await run('wait.stop', { all: true })).toEqual({ stopped: 2, waiting: [] });
  expect((await run('wait.list', {}, other)).waiting).toHaveLength(2);
});

it('keeps exact timer IDs, both PR URL selectors and the remaining numbers after single stops', async () => {
  const t = await timer();
  const p = await pull();
  await expect(run('wait.stop', { waitId: t.waitId })).resolves.toMatchObject({ stopped: 1, waiting: [{ waitId: url, ref: p.ref }] });
  const next = await timer();
  await expect(run('wait.stop', { ref: t.ref })).rejects.toMatchObject({ statusCode: 404 });
  await expect(run('wait.stop', { waitId: url })).resolves.toMatchObject({ stopped: 1, waiting: [{ ref: next.ref }] });
  await pull();
  await expect(run('wait.stop', { url })).resolves.toMatchObject({ stopped: 1, waiting: [{ ref: next.ref }] });
  expect(await run('wait.stop', { ref: next.ref })).toEqual({ stopped: 1, waiting: [] });
});

it('rechecks a number at deletion when another start replaces the same PR in the same millisecond', async () => {
  const first = await pull();
  const current = await pull();
  expect(current.ref).not.toBe(first.ref);
  await expect(run('wait.stop', { ref: first.ref })).rejects.toMatchObject({ statusCode: 404 });
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const load = extensionWaits.load;
  vi.spyOn(extensionWaits, 'load').mockImplementationOnce(async () => {
    await load();
    entered.resolve();
    await resume.promise;
  });
  const stopping = run('wait.stop', { ref: current.ref });
  await entered.promise;
  const replacement = await pull();
  resume.resolve();
  await expect(stopping).rejects.toMatchObject({ statusCode: 404 });
  await stop();
  start();
  expect((await run('wait.list')).waiting).toMatchObject([{ ref: replacement.ref, waitId: url }]);
  await expect(run('wait.stop', { ref: current.ref })).rejects.toMatchObject({ statusCode: 404 });
  expect(await run('wait.stop', { ref: replacement.ref })).toEqual({ stopped: 1, waiting: [] });
});

it('restores legacy waits without generation and rejects ambiguous generations', async () => {
  const t = await timer();
  await pull();
  await stop();
  const file = join(dataDir, 'pr-watch.json');
  const legacy = JSON.parse(await readFile(file, 'utf8'));
  delete legacy.watches[0].generation;
  await writeFile(file, JSON.stringify(legacy));
  start();
  const [old] = (await run('wait.list')).waiting;
  expect(old.ref).toBeGreaterThan(0);
  await stop();
  start();
  expect((await run('wait.list')).waiting).toMatchObject([{ ref: old.ref }, { ref: t.ref }]);
  const newer = await pull();
  await expect(run('wait.stop', { ref: old.ref })).rejects.toMatchObject({ statusCode: 404 });
  await pull(second);
  await stop();
  const duplicated = JSON.parse(await readFile(file, 'utf8'));
  duplicated.watches[1].generation = duplicated.watches[0].generation;
  await writeFile(file, JSON.stringify(duplicated));
  start();
  await expect(run('wait.stop', { ref: newer.ref })).rejects.toMatchObject({ statusCode: 404 });
  expect((await run('wait.list')).waiting.map((w) => w.waitId)).toEqual([url, second, t.waitId]);
  await run('wait.stop', { url });
  await expect(run('wait.stop', { ref: newer.ref })).rejects.toMatchObject({ statusCode: 404 });
  expect((await run('wait.list')).waiting.map((w) => w.waitId)).toEqual([second, t.waitId]);
});
