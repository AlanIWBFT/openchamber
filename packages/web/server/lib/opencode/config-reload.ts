import type { OpenCodeLifecycleState } from './lifecycle.js';

interface ReloadDependencies {
  state: OpenCodeLifecycleState;
  prepare: () => Promise<void>;
  restart: (reason: string) => Promise<boolean>;
  waitForOpenCodeReady: () => Promise<void>;
  waitForAgentPresence: (name: string) => Promise<void>;
  markUnavailable: () => void;
}

export function createConfigReload({ state, prepare, restart, waitForOpenCodeReady, waitForAgentPresence, markUnavailable }: ReloadDependencies) {
  let pending: Promise<unknown> = Promise.resolve();
  return (reason: string, { agentName }: { agentName?: string } = {}) => {
    const next = pending.then(async () => {
      const wasExternal = state.isExternalOpenCode;
      await prepare();
      const replaced = await restart(reason || 'config-change');
      const external = state.isExternalOpenCode;
      try {
        await waitForOpenCodeReady();
        if (agentName && !external) await waitForAgentPresence(agentName);
        state.openCodeNotReadySince = 0;
      } catch (error) {
        markUnavailable();
        throw error;
      }
      const manualRestart = external && wasExternal && !replaced;
      return { reloaded: !manualRestart, external: manualRestart };
    });
    pending = next.catch(() => {});
    return next;
  };
}
