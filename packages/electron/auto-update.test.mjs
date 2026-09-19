import assert from 'node:assert/strict';
import test from 'node:test';

import {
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
