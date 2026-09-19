import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import {
  createSystemShutdownTracker,
  readAutoUpdateEnabled,
  startBackgroundDesktopUpdateDownload,
  shouldInstallUpdateOnQuit,
} from './auto-update.mjs';

const noopLog = { info: () => {}, warn: () => {}, error: () => {} };

test('readAutoUpdateEnabled defaults to true and respects explicit false', () => {
  assert.equal(readAutoUpdateEnabled(() => ({})), true);
  assert.equal(readAutoUpdateEnabled(() => ({ desktopAutoUpdateEnabled: true })), true);
  assert.equal(readAutoUpdateEnabled(() => ({ desktopAutoUpdateEnabled: false })), false);
});

test('startBackgroundDesktopUpdateDownload skips when disabled, ineligible, or Linux deb/rpm, and rechecks after channel switch', async () => {
  let downloads = 0;
  let releaseFirst;
  let resolveSecond;
  const firstPending = new Promise((resolve) => { releaseFirst = resolve; });
  const secondFinished = new Promise((resolve) => { resolveSecond = resolve; });
  const autoUpdater = {
    downloadUpdate: async () => {
      downloads += 1;
      if (downloads === 1) await firstPending;
      if (downloads === 2) queueMicrotask(resolveSecond);
      return ['/cache/app.zip'];
    },
  };
  const app = { isPackaged: true, isInApplicationsFolder: () => true };

  // Disabled -> skipped
  const disabledState = { pendingUpdate: { version: '2.9.0', electronUpdate: {} } };
  assert.equal(startBackgroundDesktopUpdateDownload({
    app, autoUpdater, state: disabledState, log: noopLog, readAutoUpdateEnabled: () => false, isLinuxPackageInstall: () => false, platform: 'darwin',
  }), null);
  assert.equal(downloads, 0);

  // macOS outside /Applications or Linux deb/rpm -> skipped
  assert.equal(startBackgroundDesktopUpdateDownload({
    app: { isPackaged: true, isInApplicationsFolder: () => false },
    autoUpdater, state: disabledState, log: noopLog, readAutoUpdateEnabled: () => true, isLinuxPackageInstall: () => false, platform: 'darwin',
  }), null);
  assert.equal(startBackgroundDesktopUpdateDownload({
    app, autoUpdater, state: disabledState, log: noopLog, readAutoUpdateEnabled: () => true, isLinuxPackageInstall: () => true, platform: 'linux',
  }), null);
  assert.equal(downloads, 0);

  // Start downloading A, switch pendingUpdate to B mid-flight -> B starts once A finishes
  const state = { pendingUpdate: { version: '2.9.0', electronUpdate: {} } };
  const first = startBackgroundDesktopUpdateDownload({
    app, autoUpdater, state, log: noopLog, readAutoUpdateEnabled: () => true, isLinuxPackageInstall: () => false, platform: 'darwin',
  });
  state.pendingUpdate = { version: '2.9.1', electronUpdate: {} };
  startBackgroundDesktopUpdateDownload({
    app, autoUpdater, state, log: noopLog, readAutoUpdateEnabled: () => true, isLinuxPackageInstall: () => false, platform: 'darwin',
  });
  releaseFirst();
  await first;
  await secondFinished;
  await Promise.resolve();
  assert.equal(downloads, 2);
  assert.equal(state.pendingUpdate.version, '2.9.1');
  assert.equal(state.pendingUpdate.downloaded, true);
});

test('only eligible downloaded updates can take over normal quit', () => {
  const options = { app: { isPackaged: true }, state: { pendingUpdate: { downloaded: true } }, readAutoUpdateEnabled: () => true, platform: 'linux' };
  assert.equal(shouldInstallUpdateOnQuit(options), true);
  assert.equal(shouldInstallUpdateOnQuit({ ...options, state: {} }), false);
  assert.equal(shouldInstallUpdateOnQuit({ ...options, isLinuxPackageInstall: () => true }), false);
  assert.equal(shouldInstallUpdateOnQuit({ ...options, readAutoUpdateEnabled: () => false }), false);
});

test('createSystemShutdownTracker handles Windows query-session-end grace window and permanent session-end across early and new windows', () => {
  let clock = 10_000;
  const committedSources = [];
  const tracker = createSystemShutdownTracker({
    platform: 'win32',
    graceMs: 60_000,
    now: () => clock,
    onCommitted: (source) => committedSources.push(source),
    log: noopLog,
  });

  const app = new EventEmitter();
  const earlyWindow = new EventEmitter();
  const laterWindow = new EventEmitter();
  tracker.attachApp({
    app,
    BrowserWindow: { getAllWindows: () => [earlyWindow] },
    powerMonitor: new EventEmitter(),
  });
  // Re-attaching the same window does not register duplicate listeners
  tracker.attachWindow(earlyWindow);
  app.emit('browser-window-created', {}, laterWindow);

  assert.equal(tracker.isActive(), false);

  // query-session-end suppresses install-on-quit for graceMs without marking committed
  earlyWindow.emit('query-session-end');
  assert.equal(tracker.isActive(), true);
  assert.deepEqual(committedSources, []);

  // Cancelled shutdown expires after graceMs so a later user quit still installs
  clock += 60_000;
  assert.equal(tracker.isActive(), false);

  // session-end from multiple windows permanently marks shutdown and triggers onCommitted once
  earlyWindow.emit('session-end');
  laterWindow.emit('session-end');
  assert.equal(tracker.isActive(), true);
  assert.deepEqual(committedSources, ['session-end']);

  clock += 300_000;
  assert.equal(tracker.isActive(), true);
});

test('createSystemShutdownTracker uses grace window on macOS and permanent shutdown on Linux', () => {
  let clock = 10_000;
  const macCommitted = [];
  const macTracker = createSystemShutdownTracker({
    platform: 'darwin',
    graceMs: 60_000,
    now: () => clock,
    onCommitted: (source) => macCommitted.push(source),
    log: noopLog,
  });
  const macPower = new EventEmitter();
  macTracker.attachApp({ app: new EventEmitter(), BrowserWindow: { getAllWindows: () => [] }, powerMonitor: macPower });

  macPower.emit('shutdown');
  assert.equal(macTracker.isActive(), true);
  assert.deepEqual(macCommitted, []);
  clock += 60_000;
  assert.equal(macTracker.isActive(), false);

  const linuxCommitted = [];
  const linuxTracker = createSystemShutdownTracker({
    platform: 'linux',
    graceMs: 60_000,
    now: () => clock,
    onCommitted: (source) => linuxCommitted.push(source),
    log: noopLog,
  });
  const linuxPower = new EventEmitter();
  linuxTracker.attachApp({ app: new EventEmitter(), BrowserWindow: { getAllWindows: () => [] }, powerMonitor: linuxPower });

  linuxPower.emit('shutdown');
  linuxPower.emit('shutdown');
  assert.equal(linuxTracker.isActive(), true);
  assert.deepEqual(linuxCommitted, ['power-monitor-shutdown']);
  clock += 300_000;
  assert.equal(linuxTracker.isActive(), true);
});
