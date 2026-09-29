import { keepSessionCookies } from './browser-panel-cookies.mjs';
import { FLUSH_WINDOW_STATE } from './background-window-close.mjs';

export const RENDERER_STORAGE_FLUSH_TIMEOUT_MS = 500;

export const flushDesktopStorage = async ({ BrowserWindow, session, partitions, log }) => {
  const pages = BrowserWindow.getAllWindows()
    .filter((window) => !window.isDestroyed())
    .map((window) => window.webContents
      .executeJavaScript(FLUSH_WINDOW_STATE, true)
      .catch(() => undefined));
  const browsingSessions = partitions.map((partition) => session.fromPartition(partition));
  const panelCookies = browsingSessions.map((browsingSession) => keepSessionCookies(browsingSession.cookies, {
    onError: (error) => log.warn('[electron] could not keep a browser panel session cookie:', error?.message || error),
  })
    .then(() => browsingSession.cookies.flushStore())
    .catch((error) => {
      log.warn('[electron] browser panel cookie flush before quit failed:', error);
    }));
  await Promise.race([
    Promise.all([...pages, ...panelCookies]),
    new Promise((resolve) => setTimeout(resolve, RENDERER_STORAGE_FLUSH_TIMEOUT_MS)),
  ]);
  for (const storageSession of [session.defaultSession, ...browsingSessions]) {
    try {
      storageSession.flushStorageData();
    } catch (error) {
      log.warn('[electron] storage flush before quit failed:', error);
    }
  }
};

export const prepareDesktopQuit = ({ state, idleUpdateController, app, BrowserWindow, globalShortcut, debounceWindowStatePersist, setDesktopKeepAwakeActive }) => {
  if (state.quitPrepared) return;
  state.quitPrepared = true;
  void idleUpdateController.stop();
  state.quitInProgress = true;
  state.quitRequested = true;
  state.quitConfirmed = true;
  state.quitConfirmationPending = false;

  if (state.trayController) {
    try {
      state.trayController.destroy();
    } catch {
    }
    state.trayController = null;
  }
  if (state.trayFocusListener) {
    app.removeListener('browser-window-focus', state.trayFocusListener);
    state.trayFocusListener = null;
  }
  try {
    globalShortcut.unregisterAll();
  } catch {
  }
  if (state.miniChatFocusListener) {
    app.removeListener('browser-window-focus', state.miniChatFocusListener);
    state.miniChatFocusListener = null;
  }

  if (state.mainWindow && !state.mainWindow.isDestroyed()) {
    try {
      debounceWindowStatePersist(state.mainWindow, true);
    } catch {
    }
  }

  for (const browserWindow of BrowserWindow.getAllWindows()) {
    if (!browserWindow.isDestroyed()) browserWindow.hide();
  }

  setDesktopKeepAwakeActive(false);
};
