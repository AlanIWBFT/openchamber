import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const fileLineEditors = new Set(['vscode', 'vscode-insiders', 'cursor']);
const positivePosition = (value) => Number.isSafeInteger(value) && value > 0;
const validFilePosition = (line, column) => positivePosition(line) && (column === undefined || positivePosition(column));

export const editorFileLineUrl = (appId, filePath, line, column) => {
  if (!fileLineEditors.has(appId) || !validFilePosition(line, column)) {
    throw new Error('Unsupported editor or file position');
  }
  const file = pathToFileURL(filePath);
  const pathname = file.host ? `//${file.host}${file.pathname}` : file.pathname;
  return `${appId}://file${pathname}:${line}${column === undefined ? '' : `:${column}`}`;
};

const launchEditor = async (executable, args) => {
  const child = spawn(executable, args, { detached: true, stdio: 'ignore' });
  await once(child, 'spawn');
  child.unref();
};

export const tryOpenAssociatedCodeAtLine = async (filePath, line, column, associatedCommand, launch = launchEditor) => {
  if (!validFilePosition(line, column)) return false;
  try {
    const [executable, ...template] = await associatedCommand(filePath) ?? [];
    if (!executable || !path.win32.isAbsolute(executable) || !/^Code(?: - Insiders)?\.exe$/i.test(path.win32.basename(executable))) return false;
    const args = [];
    let hasFile = false;
    for (const arg of template) {
      if (arg === '%*') continue;
      if (/^%(1|L)$/i.test(arg) && !hasFile) {
        args.push(`${filePath}:${line}${column === undefined ? '' : `:${column}`}`);
        hasFile = true;
      } else if (arg.includes('%')) {
        return false;
      } else {
        args.push(arg);
      }
    }
    if (!hasFile) return false;
    await launch(executable, ['--goto', ...args]);
    return true;
  } catch {
    return false;
  }
};

const accessErrorMessage = (label, targetPath, error) => {
  if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
    return `${label} does not exist: ${targetPath}`;
  }
  if (error?.code === 'EACCES' || error?.code === 'EPERM') {
    return `${label} is not accessible: ${targetPath}`;
  }
  return `${label} could not be checked: ${error?.message || String(error)}`;
};

export const createDesktopPathActions = (shell, windowsShellAddon) => {
  const openValidatedPath = async (validated, line, column) => {
    if (process.platform === 'win32' && validated.stats.isDirectory()) {
      await windowsShellAddon().openDirectory(validated.path);
      return;
    }
    if (process.platform === 'win32' && line !== undefined && validated.stats.isFile()
      && await tryOpenAssociatedCodeAtLine(validated.path, line, column, (file) => windowsShellAddon().associatedCommand(file))) return;
    const errorMessage = await shell.openPath(validated.path);
    if (errorMessage) throw new Error(`Failed to open path: ${errorMessage}`);
  };

  const revealValidatedPath = async (validated) => {
    if (validated.stats.isDirectory()) return openValidatedPath(validated);
    shell.showItemInFolder(validated.path);
  };
  return { openValidatedPath, revealValidatedPath };
};

const normalizeRequiredPath = (rawPath, label = 'Path') => {
  const targetPath = typeof rawPath === 'string' ? (path.isAbsolute(rawPath) ? rawPath : rawPath.trim()) : '';
  if (!targetPath) {
    throw new Error(`${label} is required`);
  }
  return path.resolve(targetPath);
};

export const validateLocalPath = async (rawPath, label = 'Path') => {
  const targetPath = normalizeRequiredPath(rawPath, label);
  let stats;
  try {
    stats = await fsp.stat(targetPath);
  } catch (error) {
    throw new Error(accessErrorMessage(label, targetPath, error));
  }

  const accessMode = stats.isDirectory()
    ? fs.constants.R_OK | fs.constants.X_OK
    : fs.constants.R_OK;
  try {
    await fsp.access(targetPath, accessMode);
  } catch (error) {
    throw new Error(accessErrorMessage(label, targetPath, error));
  }

  return { path: targetPath, stats };
};

export const unsupportedAppSpecificOpenError = (targetKind, platform = process.platform) => {
  const platformName = platform === 'linux'
    ? 'Linux'
    : platform === 'win32'
      ? 'Windows'
      : platform;
  return `Opening ${targetKind} in a specific app is not supported on ${platformName} yet. Use the default open action instead.`;
};
