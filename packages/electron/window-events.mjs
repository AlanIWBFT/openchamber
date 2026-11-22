export const isNativeWindowVisible = (window) => Boolean(
  window && !window.isDestroyed() && window.isVisible() && !window.isMinimized(),
);

export const showPendingWindowsSplash = (window, state, classifyDocument) => {
  if (process.platform !== 'win32' || window.__ocLabel !== 'main' || state.startupResolved || state.quitInProgress) return;
  if (classifyDocument(window.webContents.getURL()) !== 'splash' || window.isVisible()) return;
  window.show();
  window.focus();
};

export const attachWindowEvents = (window, emit, platform = process.platform) => {
  const reportVisibility = () => emit(window, 'openchamber:window-visibility', isNativeWindowVisible(window));
  for (const event of ['show', 'hide', 'minimize', 'restore']) window.on(event, reportVisibility);

  if (platform === 'darwin') {
    const reportLayoutChange = () => emit(window, 'openchamber:window-resized');
    for (const event of ['resize', 'enter-full-screen', 'leave-full-screen']) {
      window.on(event, reportLayoutChange);
    }
  }
};
