import { FLUSH_WINDOW_STATE } from './background-window-close.mjs';
import { keepSessionCookies } from './browser-panel-cookies.mjs';

export const RENDERER_STORAGE_FLUSH_TIMEOUT_MS = 500;

export const flushWindowStorage = async ({ BrowserWindow, session, partitions, log }) => {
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
