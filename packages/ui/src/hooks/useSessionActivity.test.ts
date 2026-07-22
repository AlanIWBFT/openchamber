import { expect, test } from 'bun:test';
import { getSessionActivity } from './useSessionActivity';

const unresolved = {
  status: undefined,
  statusSnapshotReady: false,
  hasPendingAssistant: true,
  fallbackExpired: false,
  hasBlockingRequest: false,
} as const;

test('the fallback expires without a status snapshot but cannot expire authoritative work', () => {
  expect(getSessionActivity(unresolved).isWorking).toBe(true);
  const expired = { ...unresolved, fallbackExpired: true };
  expect(getSessionActivity(expired).isWorking).toBe(false);
  expect(getSessionActivity({ ...expired, status: { type: 'busy' } }).isWorking).toBe(true);
  expect(getSessionActivity({ ...expired, status: { type: 'retry', attempt: 1, message: 'retrying', next: 100 } }).isWorking).toBe(true);
});

test('explicit idle ends the chat column fallback before the deadline', () => {
  expect(getSessionActivity({ ...unresolved, status: { type: 'idle' } }).isWorking).toBe(false);
});
