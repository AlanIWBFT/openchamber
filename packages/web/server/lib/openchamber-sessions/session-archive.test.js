import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createArchiveStore } from './archive-store.js';
import { createOpenCodeClient } from './opencode-client.js';
import { createOpenCodeSessionArchive, createSessionArchive } from './session-archive.js';

const tempDirs = [];

const makeStore = (entries) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-session-archive-'));
  tempDirs.push(dataDir);
  if (entries) fs.writeFileSync(path.join(dataDir, 'sessions-archive.json'), JSON.stringify(entries));
  return createArchiveStore({ dataDir });
};

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const tagged = (tag) => Object.assign(new Error(tag), { _tag: tag });

/**
 * OpenCode as `session-archive.js` sees it: `failures` maps a session to an
 * error tag for every call.
 */
const fakeOpenCode = ({ failures = {}, archived = {} } = {}) => {
  const state = { ...archived };
  const log = [];
  return {
    state,
    log,
    readTime: async (id) => id in state ? { updated: 100, archived: state[id] } : undefined,
    setArchived: vi.fn(async (id, value) => {
      if (failures[id]) throw tagged(failures[id]);
      log.push(['set', id, value]);
      state[id] = value ? 1 : null;
    }),
    readArchivedAt: vi.fn(async (id) => {
      if (failures[id] === 'Unavailable') throw tagged('Unavailable');
      return id in state ? state[id] : undefined;
    }),
    remove: vi.fn(async (id) => {
      if (!(id in state)) return 'missing';
      log.push(['remove', id]);
      delete state[id];
      return 'removed';
    }),
    stopShells: vi.fn(),
  };
};

describe('session archive', () => {
  it('keeps batch indices and calls for sparse id arrays', async () => {
    const ids = new Array(3);
    ids[0] = 'ses_a';
    ids[2] = 'ses_c';
    const openCode = fakeOpenCode();
    const archive = createSessionArchive({ store: makeStore(), openCode });
    await expect(archive.archive(ids)).resolves.toEqual({
      archived: [{ id: 'ses_a', archivedAt: 1 }, { id: 'ses_c', archivedAt: 1 }],
      failedIds: [],
    });
    expect(openCode.setArchived.mock.calls).toEqual([['ses_a', true], [undefined, true], ['ses_c', true]]);
  });

  it('stops the background commands of each session it archived, and of none it restores', async () => {
    const openCode = fakeOpenCode({ failures: { ses_down: 'Unavailable' } });
    const archive = createSessionArchive({ store: makeStore(), openCode });

    await archive.archive(['ses_a', 'ses_down', 'ses_b'], 1700);
    await archive.unarchive(['ses_a']);

    expect(openCode.stopShells.mock.calls).toEqual([['ses_a'], ['ses_b']]);
  });

  it.each([NaN, Infinity, 900, '900', {}, null])('keeps the number-only archive predicate for %j', async (value) => {
    const archive = createSessionArchive({ store: makeStore(), openCode: fakeOpenCode({ archived: { ses_a: value } }) });
    await expect(archive.isArchived('ses_a')).resolves.toBe(typeof value === 'number');
  });

  it('deletes a session only while it is still archived before the cutoff, after a restore queued ahead of it', async () => {
    const openCode = fakeOpenCode({ archived: { ses_old: 100, ses_restored: 100, ses_recent: 900, ses_active: null } });
    const archive = createSessionArchive({ store: makeStore(), openCode });

    const restore = archive.unarchive(['ses_restored']);
    const outcomes = await Promise.all(['ses_old', 'ses_restored', 'ses_recent', 'ses_active', 'ses_gone']
      .map((id) => archive.deleteIfArchivedBefore(id, 500, '/repo')));
    await restore;

    expect(outcomes).toEqual(['deleted', 'kept', 'kept', 'kept', 'missing']);
    expect(openCode.remove.mock.calls).toEqual([['ses_old', '/repo']]);
    expect(Object.keys(openCode.state).sort()).toEqual(['ses_active', 'ses_recent', 'ses_restored']);
  });

  it('restores with a condition checked in the session\'s turn, and reports a write that throws as failed', async () => {
    const openCode = fakeOpenCode({ archived: { ses_a: 100 } });
    const store = makeStore();
    const archive = createSessionArchive({ store, openCode });
    const earlier = Promise.withResolvers();
    let allowed = true;
    void archive.runForSession('ses_a', () => earlier.promise);
    const refused = archive.unarchiveIf('ses_a', async () => allowed);
    allowed = false;
    earlier.resolve();
    await expect(refused).resolves.toBe('refused');
    expect(openCode.setArchived).not.toHaveBeenCalled();

    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(store, 'forget').mockRejectedValueOnce(new Error('disk full'));
    await expect(archive.unarchiveIf('ses_a', async () => true)).resolves.toBe('failed');
    await expect(archive.unarchiveIf('ses_a', async () => true)).resolves.toBe('restored');
    expect(openCode.state.ses_a).toBeNull();
  });

  it('keeps a session restored by a batch longer than the OpenCode call limit when its delete arrives later', async () => {
    const ids = Array.from({ length: 8 }, (_, index) => `ses_${index}`);
    const openCode = fakeOpenCode({ archived: Object.fromEntries(ids.map((id) => [id, 100])) });
    const pushes = [];
    openCode.setArchived.mockImplementation(async (id, value) => {
      await new Promise((resolve) => pushes.push(resolve));
      openCode.state[id] = value ? 1 : null;
    });
    const archive = createSessionArchive({ store: makeStore(), openCode });

    const restore = archive.unarchive(ids);
    await vi.waitFor(() => expect(pushes).toHaveLength(4));
    const late = archive.deleteIfArchivedBefore('ses_7', 500, '/repo');
    while (pushes.length > 0) {
      pushes.shift()();
      await vi.waitFor(() => expect(pushes.length > 0 || openCode.setArchived.mock.calls.length === ids.length).toBe(true));
    }

    await expect(restore).resolves.toEqual({ restored: ids.map((id) => ({ id, archivedAt: null })), failedIds: [] });
    await expect(late).resolves.toBe('kept');
    expect(openCode.remove).not.toHaveBeenCalled();
  });

  it('defers cleanup for a pending archive or restore without treating either as the backend state', async () => {
    const openCode = fakeOpenCode({ archived: { ses_archive: null, ses_restore: 100, ses_old: 100 } });
    const store = makeStore({ ses_archive: 100, ses_restore: null });
    const archive = createSessionArchive({ store, openCode });
    for (const id of ['ses_archive', 'ses_restore']) {
      await expect(archive.deleteIfArchivedBefore(id, 500, undefined)).resolves.toBe('kept');
      for (const action of ['archive', 'delete']) {
        await expect(archive.retainActive(id, { action, updatedBefore: 500 })).resolves.toEqual({ outcome: 'kept' });
      }
    }
    await expect(archive.deleteIfArchivedBefore('ses_old', 500, undefined)).resolves.toBe('deleted');
    expect(await store.getAll()).toEqual({ ses_archive: 100, ses_restore: null });
  });

  it('deletes nothing while the legacy overlay, which may hold a restore, cannot be read', async () => {
    const openCode = fakeOpenCode({ archived: { ses_old: 100 } });
    const store = makeStore();
    store.getAll = async () => { throw new Error('Could not read the legacy session archive overlay'); };
    const archive = createSessionArchive({ store, openCode });

    await expect(archive.deleteIfArchivedBefore('ses_old', 500, undefined)).rejects.toThrow('legacy session archive');
    for (const action of ['archive', 'delete']) {
      await expect(archive.retainActive('ses_old', { action, updatedBefore: 500 })).rejects.toThrow('legacy session archive');
    }
    expect(openCode.setArchived).not.toHaveBeenCalled();
    expect(openCode.remove).not.toHaveBeenCalled();
  });

  it('rechecks activity inside the archive queue before applying either retention action', async () => {
    const openCode = fakeOpenCode({ archived: { ses_old: null, ses_moved: null, ses_delete: null } });
    const onSessionArchived = vi.fn();
    const archive = createSessionArchive({ store: makeStore(), openCode, onSessionArchived });
    const remove = { action: 'delete', updatedBefore: 500, directory: '/repo' };
    const pending = archive.archive(['ses_moved']);
    await expect(archive.retainActive('ses_moved', remove)).resolves.toEqual({ outcome: 'kept' });
    await pending;
    await expect(archive.retainActive('ses_old', { action: 'archive', updatedBefore: 500 })).resolves.toEqual({ outcome: 'archived', archivedAt: 1 });
    await expect(archive.retainActive('ses_delete', remove)).resolves.toEqual({ outcome: 'deleted' });
    expect(onSessionArchived).toHaveBeenCalledWith('ses_old', 1);
    expect(openCode.stopShells).toHaveBeenCalledWith('ses_old');
    expect(openCode.remove.mock.calls).toEqual([['ses_delete', '/repo']]);
  });

  it('limits a batch to four writes and keeps result order across an individual failure', async () => {
    const openCode = fakeOpenCode();
    const releases = [];
    let active = 0;
    let peak = 0;
    openCode.setArchived.mockImplementation(async (id) => {
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => releases.push(resolve));
      active -= 1;
      if (id === 'ses_2') throw tagged('SessionNotFoundError');
      openCode.state[id] = 100 + Number(id.slice(4));
    });
    const archive = createSessionArchive({ store: makeStore(), openCode });
    const ids = Array.from({ length: 9 }, (_, index) => `ses_${index}`);
    const writing = archive.archive(ids);
    await vi.waitFor(() => expect(releases).toHaveLength(4));
    expect(openCode.setArchived).toHaveBeenCalledTimes(4);
    for (let index = 0; index < ids.length; index += 1) {
      await vi.waitFor(() => expect(releases.length).toBeGreaterThan(index));
      releases[index]();
    }
    await expect(writing).resolves.toEqual({
      archived: ids.filter((id) => id !== 'ses_2').map((id) => ({ id, archivedAt: 100 + Number(id.slice(4)) })),
      failedIds: ['ses_2'],
    });
    expect(peak).toBe(4);
  });

  it('reports the confirmed backend timestamp to archive observers', async () => {
    const store = makeStore();
    const onSessionArchived = vi.fn();
    const openCode = fakeOpenCode();
    const archive = createSessionArchive({ store, openCode, onSessionArchived });

    await expect(archive.archive(['ses_a'])).resolves.toEqual({ archived: [{ id: 'ses_a', archivedAt: 1 }], failedIds: [] });
    expect(openCode.state.ses_a).toBe(1);
    expect(onSessionArchived).toHaveBeenCalledWith('ses_a', 1);
  });

  it('retires a legacy entry and notifies observers after a confirmed restore', async () => {
    const store = makeStore({ ses_a: 500 });
    const onSessionArchived = vi.fn();
    const archive = createSessionArchive({ store, openCode: fakeOpenCode(), onSessionArchived });

    await archive.unarchive(['ses_a']);
    await expect(store.getAll()).resolves.toEqual({});
    expect(onSessionArchived).toHaveBeenCalledWith('ses_a', null);
  });

  it('keeps the file entry when OpenCode refuses, and reports the session failed', async () => {
    const store = makeStore({ ses_a: 500 });
    const onSessionArchived = vi.fn();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const archive = createSessionArchive({ store, openCode: fakeOpenCode({ failures: { ses_a: 'UnknownError' } }), onSessionArchived });

    await expect(archive.unarchive(['ses_a'])).resolves.toEqual({ restored: [], failedIds: ['ses_a'] });
    await expect(store.getAll()).resolves.toEqual({ ses_a: 500 });
    expect(onSessionArchived).not.toHaveBeenCalled();
  });

  it('keeps the legacy entry when a successful write cannot be confirmed on OpenCode', async () => {
    const store = makeStore({ ses_changed: 500 });
    const openCode = fakeOpenCode();
    openCode.readArchivedAt.mockResolvedValueOnce(600);
    const onSessionArchived = vi.fn();
    const archive = createSessionArchive({ store, openCode, onSessionArchived });
    await expect(archive.unarchive(['ses_changed'])).resolves.toEqual({ restored: [], failedIds: ['ses_changed'] });
    await expect(store.getAll()).resolves.toEqual({ ses_changed: 500 });
    expect(onSessionArchived).not.toHaveBeenCalled();
  });

  it('migrates legacy flags without loading locations and retains failed entries', async () => {
    const store = makeStore({ ses_live: 100, ses_restored: null, ses_missing: 400, ses_flaky: 500 });
    const openCode = fakeOpenCode({
      failures: { ses_missing: 'SessionNotFoundError', ses_flaky: 'UnknownError' },
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const archive = createSessionArchive({ store, openCode });

    await expect(archive.migrateLegacy()).resolves.toBe(1);

    expect(openCode.log).toEqual(expect.arrayContaining([
      ['set', 'ses_live', true],
      ['set', 'ses_restored', false],
    ]));
    await expect(store.getAll()).resolves.toEqual({ ses_flaky: 500 });
  });

  it('does not let a migration push land after the user changed the session', async () => {
    const store = makeStore({ ses_a: 100 });
    let release;
    const openCode = fakeOpenCode();
    openCode.setArchived.mockImplementationOnce(async (id, value) => {
      await new Promise((resolve) => { release = resolve; });
      openCode.state[id] = value ? 1 : null;
    });
    const archive = createSessionArchive({ store, openCode });

    const restoring = archive.unarchive(['ses_a']);
    const migrating = archive.migrateLegacy();
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    release();
    await expect(restoring).resolves.toEqual({ restored: [{ id: 'ses_a', archivedAt: null }], failedIds: [] });
    await expect(migrating).resolves.toBe(0);

    // The migration found the entry gone and pushed nothing of its own.
    expect(openCode.setArchived.mock.calls).toEqual([['ses_a', false]]);
    expect(openCode.state.ses_a).toBeNull();
  });

  it('reads only backend archive facts and rejects unknown state', async () => {
    const store = makeStore({ ses_file: 500, ses_restored: null });
    const openCode = fakeOpenCode({ archived: { ses_upstream: 900, ses_restored: 800 }, failures: { ses_down: 'Unavailable' } });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const archive = createSessionArchive({ store, openCode });

    await expect(archive.archivedAt('ses_file')).rejects.toThrow('not found');
    await expect(archive.archivedAt('ses_restored')).resolves.toBe(800);
    await expect(archive.archivedAt('ses_upstream')).resolves.toBe(900);
    await expect(archive.isArchived('ses_unknown')).rejects.toThrow('not found');
    await expect(archive.isArchived('ses_down')).rejects.toThrow('Unavailable');
    expect(openCode.readArchivedAt).toHaveBeenCalledWith('ses_file');
  });

  it('reads backend archive state without trusting legacy entries', async () => {
    const store = makeStore({ ses_file: 500, ses_restored: null });
    const openCode = fakeOpenCode({ archived: { ses_upstream: 900, ses_active: null, ses_file: null, ses_restored: 800 }, failures: { ses_down: 'Unavailable' } });
    const archive = createSessionArchive({ store, openCode });
    const { signal } = new AbortController();

    await expect(archive.archiveState('ses_file')).resolves.toBe('active');
    await expect(archive.archiveState('ses_restored')).resolves.toBe('archived');
    await expect(archive.archiveState('ses_upstream', { signal })).resolves.toBe('archived');
    await expect(archive.archiveState('ses_active')).resolves.toBe('active');
    await expect(archive.archiveState('ses_unknown')).resolves.toBe('unknown');
    await expect(archive.archiveState('ses_down')).resolves.toBe('unknown');
    expect(openCode.readArchivedAt).toHaveBeenCalledWith('ses_upstream', { signal });
  });

  it('cancels a stalled OpenCode read through the caller\'s signal, and calls it unknown', async () => {
    const entered = Promise.withResolvers();
    vi.stubGlobal('fetch', vi.fn(async (_input, init) => {
      entered.resolve(init.signal);
      return new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
    }));
    const archive = createSessionArchive({
      store: makeStore(),
      openCode: createOpenCodeSessionArchive({ clientFor: () => createOpenCodeClient({ baseUrl: 'http://opencode.test', headers: {} }) }),
    });
    const controller = new AbortController();
    const state = archive.archiveState('ses_hanging', { signal: controller.signal });
    const signal = await entered.promise;
    controller.abort(new DOMException('Archive read timed out', 'TimeoutError'));
    await expect(state).resolves.toBe('unknown');
    expect(signal.aborted).toBe(true);
  });
});
