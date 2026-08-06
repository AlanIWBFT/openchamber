import { z } from 'zod';

const countSchema = z.coerce.number().refine(Number.isFinite).catch(0).default(0);
const scheduledSchema = z.object({
  enabledScheduledTasksCount: countSchema,
  runningScheduledTasksCount: countSchema,
  hasEnabledScheduledTasks: z.boolean().catch(false).default(false),
  hasRunningScheduledTasks: z.boolean().catch(false).default(false),
});
const tunnelSchema = z.object({ active: z.unknown() });
const sessionActivitySchema = z.record(z.string(), z.object({ type: z.string() }));
const quitRiskStatusSchema = z.object({
  scheduledTasks: z.unknown(),
  tunnel: tunnelSchema.optional(),
  sessionActivity: z.object({ runningSessionsCount: countSchema }).optional(),
});

const fetchJson = async (url) => {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(2_000) });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
};

export const createQuitRisk = ({ getServerHandle, getServerUrl }) => {
  const risk = {
    hasActiveTunnel: false,
    hasRunningScheduledTasks: false,
    hasEnabledScheduledTasks: false,
    runningScheduledTasksCount: 0,
    enabledScheduledTasksCount: 0,
    runningSessionsCount: 0,
  };

  const applyScheduled = (input) => {
    const parsed = scheduledSchema.safeParse(input);
    if (!parsed.success) return;
    const scheduled = parsed.data;
    risk.enabledScheduledTasksCount = scheduled.enabledScheduledTasksCount;
    risk.runningScheduledTasksCount = scheduled.runningScheduledTasksCount;
    risk.hasEnabledScheduledTasks = scheduled.hasEnabledScheduledTasks || risk.enabledScheduledTasksCount > 0;
    risk.hasRunningScheduledTasks = scheduled.hasRunningScheduledTasks || risk.runningScheduledTasksCount > 0;
  };

  const refreshFromServerRoutes = async () => {
    const base = (getServerUrl() ?? '').trim().replace(/\/$/, '');
    if (!base) return;
    const [scheduled, tunnel, activity] = await Promise.all([
      fetchJson(`${base}/api/openchamber/scheduled-tasks/status`),
      fetchJson(`${base}/api/openchamber/tunnel/status`),
      fetchJson(`${base}/api/session-activity`),
    ]);
    applyScheduled(scheduled);
    const parsedTunnel = tunnelSchema.safeParse(tunnel);
    if (parsedTunnel.success) risk.hasActiveTunnel = Boolean(parsedTunnel.data.active);
    const sessions = sessionActivitySchema.safeParse(activity);
    if (sessions.success) risk.runningSessionsCount = Object.values(sessions.data).filter(({ type }) => type === 'busy').length;
  };

  return {
    refresh: async () => {
      const handle = getServerHandle();
      if (handle) {
        try {
          const status = quitRiskStatusSchema.parse(await handle.getQuitRiskStatus());
          applyScheduled(status.scheduledTasks);
          risk.hasActiveTunnel = Boolean(status.tunnel?.active);
          risk.runningSessionsCount = status.sessionActivity?.runningSessionsCount ?? 0;
          return;
        } catch {
        }
      }
      await refreshFromServerRoutes();
    },
    requiresConfirmation: () => risk.hasActiveTunnel || risk.hasRunningScheduledTasks || risk.hasEnabledScheduledTasks || risk.runningSessionsCount > 0,
    message: () => {
      const reasons = [];
      if (risk.runningSessionsCount > 0) {
        reasons.push(`${risk.runningSessionsCount} working session${risk.runningSessionsCount === 1 ? '' : 's'}`);
      }
      if (risk.hasActiveTunnel) reasons.push('an active tunnel');
      if (risk.runningScheduledTasksCount > 0) {
        reasons.push(`${risk.runningScheduledTasksCount} running scheduled task${risk.runningScheduledTasksCount === 1 ? '' : 's'}`);
      }
      if (risk.enabledScheduledTasksCount > 0) {
        reasons.push(`${risk.enabledScheduledTasksCount} enabled scheduled task${risk.enabledScheduledTasksCount === 1 ? '' : 's'}`);
      }
      if (reasons.length === 0) return 'Quitting stops the OpenChamber server, its terminals and SSH connections.';
      return `Quitting stops the OpenChamber server, so ${reasons.join(', ')} will stop until you open OpenChamber again.`;
    },
  };
};

export const createQuitRequest = ({ state, quitRisk, keepsServerAfterQuit, isDesktopAutoUpdateEnabled, performConfirmedQuit, BrowserWindow, showWindow, dialog, log }) => async ({ stopServer = false } = {}) => {
  if (state.updateInstallPending || state.installingUpdate || state.quitInProgress || state.quitConfirmationPending) return;
  const proceed = () => {
    if (stopServer) state.stopServerOnQuit = true;
    return performConfirmedQuit();
  };
  const installsUpdate = state.pendingUpdate?.downloaded === true && isDesktopAutoUpdateEnabled();
  if (!stopServer && !installsUpdate && keepsServerAfterQuit()) return proceed();
  state.quitConfirmationPending = true;
  try {
    await quitRisk.refresh();
    if (state.quitInProgress || state.updateInstallPending || state.installingUpdate) return;
    if (!quitRisk.requiresConfirmation()) return proceed();
    const windows = BrowserWindow.getAllWindows().filter((window) => !window.isDestroyed());
    if (windows.length && !windows.some((window) => window.isVisible())) {
      showWindow(windows[0]);
      windows[0].focus();
    }
    const result = await dialog.showMessageBox({
      type: 'warning',
      title: 'Quit OpenChamber?',
      message: 'Quit OpenChamber?',
      detail: quitRisk.message(),
      buttons: ['Quit', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
    });
    if (result.response === 0 && !state.updateInstallPending && !state.installingUpdate) return proceed();
  } catch (error) {
    log.warn('[electron] quit confirmation dialog failed:', error);
  } finally {
    state.quitConfirmationPending = false;
  }
};
