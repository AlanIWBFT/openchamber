import { spawnSync, type ChildProcess } from 'node:child_process';
import type { ManagedProcessRegistry } from './managed-process-registry.js';

const MANAGED_SHUTDOWN_TIMEOUT_MS = 15000;
const MANAGED_FORCE_TERMINATION_RESERVE_MS = 2000;
const OPENCODE_STDIN_SHUTDOWN_GRACE_MS = 5000;
const FORCE_KILL_CLOSE_WAIT_MS = 3000;

export const hasChildProcessExited = (child: Pick<ChildProcess, 'exitCode' | 'signalCode'> | null | undefined) => !child
  || (child.exitCode !== null && child.exitCode !== undefined)
  || (child.signalCode !== null && child.signalCode !== undefined);

export const isManagedOpenCodeProcessAlive = (child: {
  pid: number | null;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
} | null | undefined) => {
  if (!child || hasChildProcessExited(child)) return false;
  if (!child.pid) return true;
  try {
    process.kill(child.pid, 0);
    return true;
  } catch {
    return false;
  }
};

export const waitForChildProcessClose = (child: ChildProcess | null | undefined, timeoutMs: number) => new Promise<boolean>((resolve) => {
  if (!child || hasChildProcessExited(child)) {
    resolve(true);
    return;
  }

  let done = false;
  const finish = (closed: boolean) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    child.off('close', onClose);
    child.off('error', onError);
    resolve(closed);
  };

  const onClose = () => finish(true);
  const onError = () => finish(hasChildProcessExited(child));
  const timer = setTimeout(() => finish(hasChildProcessExited(child)), timeoutMs);

  child.once('close', onClose);
  child.once('error', onError);
});

export const stopOpenCodeByClosingStdin = async (child: ChildProcess, {
  forceKillTree,
  graceMs = OPENCODE_STDIN_SHUTDOWN_GRACE_MS,
}: OpenCodeStdinStopOptions) => {
  if (hasChildProcessExited(child)) return 'exited';

  const stdin = child.stdin;
  if (stdin && !stdin.destroyed) {
    try {
      stdin.end();
    } catch {
      void 0;
    }
    if (await waitForChildProcessClose(child, graceMs)) return 'exited';
  }

  forceKillTree(child.pid);
  await waitForChildProcessClose(child, FORCE_KILL_CLOSE_WAIT_MS);
  return 'killed';
};

export interface OpenCodeStdinStopOptions {
  forceKillTree: (pid: number | undefined) => void;
  graceMs?: number;
}

const terminateChildProcess = async (child: ChildProcess | null, timeoutMs: number) => {
  if (!child) {
    return true;
  }

  const pid = child.pid;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  const remaining = () => Math.max(0, deadline - Date.now());
  if (!pid || (process.platform === 'win32' && hasChildProcessExited(child))) {
    return await waitForChildProcessClose(child, Math.min(250, remaining()));
  }

  const signalProcessTree = (signal: NodeJS.Signals) => {
    if (process.platform !== 'win32') {
      try {
        process.kill(-pid, signal);
      } catch {
        void 0;
      }
    }

    try {
      if (!hasChildProcessExited(child)) child.kill(signal);
    } catch {
      void 0;
    }
  };

  const forceProcessTree = () => {
    if (process.platform !== 'win32') {
      signalProcessTree('SIGKILL');
      return;
    }

    try {
      spawnSync('taskkill', ['/pid', String(pid), '/f', '/t'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: Math.max(1, remaining()),
      });
    } catch { void 0; }
    signalProcessTree('SIGKILL');
  };

  if (remaining() === 0) {
    forceProcessTree();
    return await waitForChildProcessClose(child, 0);
  }

  if (process.platform === 'win32') {
    forceProcessTree();
    return await waitForChildProcessClose(child, remaining());
  }

  signalProcessTree('SIGTERM');
  await waitForChildProcessClose(child, Math.min(2500, remaining()));
  signalProcessTree('SIGKILL');

  return await waitForChildProcessClose(child, remaining());
};

export const closeManagedOpenCodeChild = async (child: ChildProcess, deadline: number | undefined, markStopping: () => void, registry?: ManagedProcessRegistry) => {
  const pid = child?.pid;
  let graceful = hasChildProcessExited(child);
  const stopBy = deadline !== undefined && Number.isFinite(deadline)
    ? deadline
    : Date.now() + MANAGED_SHUTDOWN_TIMEOUT_MS;
  const remaining = () => Math.max(0, stopBy - Date.now());
  try {
    if (!hasChildProcessExited(child)) {
      markStopping();
      if (process.platform === 'win32' && child.stdin?.writable) {
        child.stdin.once?.('error', () => {});
        try {
          child.stdin.end();
          const exited = await waitForChildProcessClose(child, Math.max(0, remaining() - MANAGED_FORCE_TERMINATION_RESERVE_MS));
          graceful = exited;
          if (exited) return true;
        } catch (error) {
          console.warn('OpenCode control pipe shutdown failed:', error instanceof Error ? error.message : error);
        }
      }
    }
    if (!(await terminateChildProcess(child, remaining()))) {
      throw Object.assign(new Error(`OpenCode process ${pid || '(unknown)'} did not exit before the shutdown deadline`), { code: 'OPENCHAMBER_OPENCODE_EXIT_UNCONFIRMED' });
    }
    return graceful;
  } finally {
    if (Number.isInteger(pid) && hasChildProcessExited(child)) {
      await registry?.unregisterManagedProcess(pid).catch(() => {
        console.warn(`[lifecycle] could not clear the stopped OpenCode registry record for pid ${pid}`);
      });
    }
  }
};
