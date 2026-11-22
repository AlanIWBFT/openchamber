import type { GitProcess, StartGit } from '../git-process/index.js';
import { isProcessBrokerChild } from './process-broker.js';

export const terminateProcessTree = (child: GitProcess, options: {
  platform: NodeJS.Platform; spawnImpl: StartGit; escalationMs: number;
}) => {
  if (!child || child.exitCode !== null || child.signalCode) return;
  if (isProcessBrokerChild(child)) {
    child.kill();
    return;
  }
  const { platform, spawnImpl, escalationMs } = options;
  const pid = child.pid;
  if (pid === undefined || !Number.isInteger(pid)) {
    child.once('spawn', () => terminateProcessTree(child, options));
    return;
  }
  const signalTree = (force: boolean) => {
    try {
      if (platform === 'win32') {
        spawnImpl('taskkill', ['/pid', String(pid), '/t', ...(force ? ['/f'] : [])], {
          shell: false, windowsHide: true, stdio: 'ignore',
        }).unref?.();
        return;
      }
      try { process.kill(-pid, force ? 'SIGKILL' : 'SIGTERM'); } catch { child.kill(force ? 'SIGKILL' : 'SIGTERM'); }
    } catch { void 0; }
  };
  signalTree(false);
  const timer = setTimeout(() => {
    if (child.exitCode === null && !child.signalCode) signalTree(true);
  }, escalationMs);
  timer.unref?.();
  child.once('close', () => clearTimeout(timer));
};
