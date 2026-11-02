import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';

export function runNativeStartup(args, overrides = {}) {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'oc-startup-'));
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OPENCHAMBER_|OPENCODE_(HOST|PORT)$)/i.test(key)));
    return spawnSync(process.execPath, [
      '--conditions=openchamber-source', '--import', new URL('../../web/scripts/register-server-sources.mjs', import.meta.url).href, ...args,
    ], {
      cwd: new URL('../', import.meta.url),
      env: {
        ...env, HOME: directory, USERPROFILE: directory, OPENCHAMBER_DATA_DIR: directory,
        OPENCHAMBER_ELECTRON_DEV: '1', OPENCHAMBER_HMR_UI_PORT: '5173', OPENCHAMBER_SKIP_OPENCODE_START: 'true', ...overrides,
      },
      encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL', windowsHide: true,
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export async function configureHmrApi() {
  const { pickUnusedPort } = await import('../local-server-config.mjs');
  const port = await pickUnusedPort();
  process.env.OPENCHAMBER_HMR_API_PORT = String(port);
  return `http://127.0.0.1:${port}`;
}

export function installNativeElectron({ directory, app: appOverrides = {}, fetch, onNavigate = () => {} }) {
  const windows = [];
  const handlers = new Map();
  const nativeSession = Object.assign(new EventEmitter(), {
    getUserAgent: () => 'Chrome/145.0.0.0', setUserAgent() {}, registerPreloadScript() {},
    clearCache: async () => {}, getPreloads: () => [], setPreloads() {},
    cookies: { get: async () => [], flushStore: async () => {} }, flushStorageData() {},
    setPermissionRequestHandler() {}, setPermissionCheckHandler() {},
    setDevicePermissionHandler() {},
    webRequest: { onBeforeSendHeaders() {}, onHeadersReceived() {} },
  });
  const app = Object.assign(new EventEmitter(), {
    isPackaged: false, isReady: () => true,
    whenReady: () => new Promise(() => {}),
    getPath: () => directory, getAppPath: () => directory,
    getVersion: () => '2.7.2', getName: () => 'OpenChamber Test',
    isDefaultProtocolClient: () => true,
    exit: (code) => { throw new Error(`Unexpected app exit: ${code}`); },
    focus() {},
    dock: { setBadge() {}, setIcon() {}, setMenu() {}, show: async () => {}, hide() {} },
  }, appOverrides);
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.id = windows.length + 1;
      this.options = options;
      this.webContents = Object.assign(new EventEmitter(), {
        id: this.id, session: nativeSession, getURL: () => this.url || '',
        ipc: Object.assign(new EventEmitter(), { handle: (name, handler) => handlers.set(`${this.id}:${name}`, handler) }),
        isDestroyed: () => this.isDestroyed(),
        setWindowOpenHandler() {}, send() {}, setZoomMode() {},
        executeJavaScript: async () => {}, insertCSS: async () => '',
        setBackgroundThrottling() {},
      });
      windows.push(this);
    }
    static getAllWindows() { return windows.filter((window) => !window.isDestroyed()); }
    static fromWebContents(contents) { return windows.find((window) => window.webContents === contents) || null; }
    static getFocusedWindow() { return BrowserWindow.getAllWindows().at(-1) || null; }
    isDestroyed() { return this.destroyed === true; }
    isVisible() { return true; }
    isMinimized() { return false; }
    isMaximized() { return false; }
    isFullScreen() { return false; }
    getBounds() { return { x: 0, y: 0, width: 1280, height: 800 }; }
    getNormalBounds() { return { x: 0, y: 0, width: 1280, height: 800 }; }
    show() {}
    focus() {}
    setTitle() {}
    async loadURL(url) {
      this.url = url;
      queueMicrotask(() => this.emit('ready-to-show'));
      onNavigate(this, url);
    }
  }
  const electron = {
    app, BrowserWindow, autoUpdater: new EventEmitter(),
    clipboard: {}, ClipboardItem: class {}, dialog: {},
    globalShortcut: { register: () => true, isRegistered: () => false, unregister() {}, unregisterAll() {} },
    ipcMain: Object.assign(new EventEmitter(), { handle: (name, handler) => handlers.set(name, handler) }),
    Menu: { buildFromTemplate: () => new EventEmitter(), setApplicationMenu() {} },
    MessageChannelMain: class {}, nativeTheme: new EventEmitter(),
    net: { fetch }, Notification: class {},
    Tray: class extends EventEmitter {
      setIgnoreDoubleClickEvents() {}
      setTitle() {}
      setImage() {}
      setToolTip() {}
      setContextMenu() {}
    },
    nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
    powerMonitor: new EventEmitter(), powerSaveBlocker: {},
    protocol: { registerSchemesAsPrivileged() {}, handle() {} },
    screen: {
      getAllDisplays: () => [{ bounds: { x: 0, y: 0, width: 1920, height: 1080 } }],
      getPrimaryDisplay: () => ({ workAreaSize: { width: 1920, height: 1080 } }),
    },
    session: { defaultSession: nativeSession, fromPartition: () => nativeSession },
    shell: {}, webContents: {},
    systemPreferences: { getUserDefault: () => '', setUserDefault() {} },
  };
  const log = {
    initialize() {},
    transports: { file: { getFile: () => { throw new Error('no log file'); } }, console: {} },
    functions: {}, info() {}, warn() {}, debug() {}, error() {},
  };
  globalThis.nativeElectronTestEdges = { electron, log };
  if (fetch) globalThis.fetch = fetch;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'electron' || specifier === 'electron-log/main.js') {
        return { url: new URL(specifier === 'electron' ? './electron.cjs' : './log.cjs', import.meta.url).href, shortCircuit: true };
      }
      return nextResolve(specifier, { ...context, conditions: [...context.conditions, 'openchamber-source'] });
    },
    load(url, context, nextLoad) {
      if (url === new URL('./electron.cjs', import.meta.url).href) {
        return { format: 'commonjs', shortCircuit: true, source: Object.keys(electron)
          .map((name) => `exports.${name} = globalThis.nativeElectronTestEdges.electron.${name};`).join('\n') };
      }
      if (url === new URL('./log.cjs', import.meta.url).href) {
        return { format: 'commonjs', shortCircuit: true, source: 'module.exports = globalThis.nativeElectronTestEdges.log;' };
      }
      return nextLoad(url, context);
    },
  });
  const quit = async () => {
    const exited = Promise.withResolvers();
    app.exit = exited.resolve;
    app.emit('before-quit', { preventDefault() {} });
    if (await exited.promise !== 0) throw new Error('Desktop shutdown failed');
  };
  return { electron, app, windows, handlers, hooks, quit };
}
