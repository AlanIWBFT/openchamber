export const DESKTOP_SERVER_STOP_MS = 25_000;

export async function stopDesktopServer({ handle, starting, serverModule, log, keepsServerAfterQuit, serverServiceEnabled, isLocalServerSkipped, stopAsked, stopRunning }) {
  if (!handle && serverServiceEnabled() && (stopAsked || (!keepsServerAfterQuit() && !isLocalServerSkipped()))) {
    await stopEmbeddedServer(starting ?? { stop: stopRunning }, {
      warn: (error) => log.warn('[service] could not stop the starting server:', error?.message || error),
    });
    return;
  }
  if (handle?.detach) {
    if (keepsServerAfterQuit()) return handle.detach();
    return handle.stop({ deadline: Date.now() + DESKTOP_SERVER_STOP_MS });
  }
  const owner = handle ?? (serverModule && { stop: (options) => serverModule.gracefulShutdown(options) });
  await stopEmbeddedServer(owner, { warn: (error) => log.warn('[electron] embedded server shutdown failed:', error) });
}

export async function stopEmbeddedServer(handle, { warn, timeoutMs = DESKTOP_SERVER_STOP_MS }) {
  if (!handle) return;
  let timer;
  try {
    await Promise.race([
      handle.stop({ exitProcess: false, deadline: Date.now() + timeoutMs }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Embedded server shutdown timed out')), timeoutMs);
      }),
    ]);
  } catch (error) {
    warn(error);
  } finally {
    clearTimeout(timer);
  }
}
