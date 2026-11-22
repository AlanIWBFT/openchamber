import { isGuestApproved, requestedGuestCapabilities } from '@openchamber/sdk';
import type { GuestWaitParam, WaitContribution } from '@openchamber/sdk';
import type { GuestRecord } from '../guests/contracts.js';
import type { WaitArgs } from './wake-message.js';
import { BUILT_IN_EXTENSION, isBuiltIn } from './builtin-waits.js';
import type { Wait } from './runtime.js';

export const TIMER_SOURCE = 'timer';

export const TIMER_MINUTES_MAX = 24 * 60;

export const TIMER = {
  source: TIMER_SOURCE,
  extension: 'OpenChamber',
  title: 'Timer',
  description: 'Wakes the session once the given number of minutes has passed',
  params: { minutes: { type: 'number', description: `Whole minutes, 1 to ${TIMER_MINUTES_MAX}`, required: true } },
} satisfies PublicWaitSource;

export type WaitProvider = GuestRecord & { waits: WaitContribution[] };

export interface PublicWait {
  waitId: string;
  sessionID: string;
  directory: string | null;
  source: string;
  extension: string;
  title: string;
  label: string | null;
  args: WaitArgs;
  startedAt: number;
  status: 'waking' | 'waiting';
}

export interface PublicWaitSource {
  source: string;
  extension: string;
  title: string;
  description: string;
  params: Record<string, GuestWaitParam>;
}

export const isWaitProvider = (guest: GuestRecord | null | undefined): guest is WaitProvider => {
  const granted = Array.isArray(guest?.capabilityGrants) ? guest.capabilityGrants : [];
  return !!guest
    && guest.enabled !== false
    && Array.isArray(guest.waits)
    && guest.waits.length > 0
    && granted.includes('service')
    && granted.includes('wake')
    && isGuestApproved({ requested: requestedGuestCapabilities(guest), granted });
};

export const sourceOf = (wait: Wait) => (isBuiltIn(wait) ? wait.type : `${wait.guestId}/${wait.type}`);

export const toPublicWait = (wait: Wait): PublicWait => ({
  waitId: wait.id,
  sessionID: wait.sessionID,
  directory: wait.directory,
  source: sourceOf(wait),
  extension: wait.extensionName ?? wait.guestId ?? BUILT_IN_EXTENSION,
  title: wait.title,
  label: wait.label,
  args: { ...wait.args },
  startedAt: wait.startedAt,
  status: wait.wake ? 'waking' : 'waiting',
});

export const toPublicSource = (guest: WaitProvider, wait: WaitContribution): PublicWaitSource => ({
  source: `${guest.id}/${wait.id}`,
  extension: guest.name || guest.id,
  title: wait.title,
  description: wait.description,
  params: { ...(wait.params ?? {}) },
});
