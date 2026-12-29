import type { SessionActivityProbe } from '../opencode/session-activity.js';
import type { DispatchEntry } from './runtime.js';

export const BUSY_PARENT_RECHECK_MS = 5_000;

type ActivityProbe = Pick<SessionActivityProbe, 'fetchActiveSessionStatuses'>;

export const createBusyParentGate = (activityProbe: ActivityProbe, recordsQuietly: (entry: DispatchEntry) => boolean) => async (entry: DispatchEntry): Promise<boolean> => {
  if (recordsQuietly(entry)) return false;
  const statuses = await activityProbe.fetchActiveSessionStatuses();
  return statuses === null || Boolean(statuses[entry.parentSessionId]);
};
