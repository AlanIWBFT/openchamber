import { isProcessBrokerChild } from './process-broker.js';
import type { NetworkChild, NetworkSpawn } from './network-execution-contracts.js';

export const occupied = <Value>(value: Value | undefined): Value => {
  if (value === undefined) throw new TypeError('Git execution invariant value is missing');
  return value;
};

export const terminateProcessTree = (child: NetworkChild, { platform, spawnImpl, escalationMs }: {
  platform: NodeJS.Platform; spawnImpl: NetworkSpawn; escalationMs: number;
}) => {
  if (isProcessBrokerChild(child)) {
    child.kill();
    return;
  }
  if (!child || child.exitCode !== null || child.signalCode) return;
  try {
    if (platform === 'win32' && Number.isInteger(child.pid)) {
      const killer = spawnImpl('taskkill', ['/pid', String(child.pid), '/t'], {
        shell: false, windowsHide: true, stdio: 'ignore',
      });
      killer.unref?.();
    } else if (Number.isInteger(child.pid)) {
      try { process.kill(-occupied(child.pid), 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { void 0; } }
    } else {
      try { child.kill('SIGTERM'); } catch { void 0; }
    }
  } catch { void 0; }
  const timer = setTimeout(() => {
    if (child.exitCode !== null || child.signalCode) return;
    try {
      if (platform === 'win32' && Number.isInteger(child.pid)) {
        const killer = spawnImpl('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
          shell: false, windowsHide: true, stdio: 'ignore',
        });
        killer.unref?.();
      } else if (Number.isInteger(child.pid)) {
        try { process.kill(-occupied(child.pid), 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { void 0; } }
      } else {
        try { child.kill('SIGKILL'); } catch { void 0; }
      }
    } catch { void 0; }
  }, escalationMs);
  timer.unref?.();
  child.once?.('close', () => clearTimeout(timer));
};
