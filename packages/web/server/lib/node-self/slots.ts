const SLOT_HOLD_MS = 60_000;
const MAX_EARLY_COMPLETIONS = 256;

class NoFreeSlotError extends Error {
  readonly code = 'no_free_slot';
  readonly statusCode = 409;

  constructor(total: number) {
    super(`All ${total} agent slots of this machine are taken`);
    this.name = 'NoFreeSlotError';
  }
}

interface LocalAuto {
  early?: { sessionId: string; messageId: string }[];
  assignmentId?: string | null;
}

export interface SlotReservation {
  bind(sessionId: string): void;
  trackLocal(): (sessionId: string, assignmentId: string | null) => void;
  release(): void;
}

interface Held {
  at: number;
  sessionId?: string;
  local?: LocalAuto;
}

export function createSlotReservations({ now = Date.now, holdMs = SLOT_HOLD_MS }: { now?: () => number; holdMs?: number } = {}) {
  const held = new Set<Held>();
  let queue: Promise<unknown> = Promise.resolve();

  const complete = (sessionId: string, messageIds: readonly string[]) => {
    for (const reservation of held) {
      const { local } = reservation;
      if (!local || (reservation.sessionId && reservation.sessionId !== sessionId)) continue;
      if (local.assignmentId && messageIds.includes(local.assignmentId)) held.delete(reservation);
      if (local.early) {
        for (const messageId of messageIds) {
          if (local.early.length >= MAX_EARLY_COMPLETIONS) break;
          local.early.push({ sessionId, messageId });
        }
      }
    }
  };

  const outstanding = (busySessionIds: ReadonlySet<string>) => {
    let count = 0;
    for (const reservation of held) {
      const busy = reservation.sessionId && busySessionIds.has(reservation.sessionId);
      if ((busy && !reservation.local) || now() - reservation.at >= holdMs) {
        delete reservation.local?.early;
        held.delete(reservation);
      } else if (!busy) count += 1;
    }
    return count;
  };

  const reserve = (readFree: () => Promise<{ total: number; free: number }>) => {
    const run = queue.then(async (): Promise<SlotReservation> => {
      const slots = await readFree();
      if (slots.free <= 0) throw new NoFreeSlotError(slots.total);
      const reservation: Held = { at: now() };
      held.add(reservation);
      return {
        bind: (id) => {
          reservation.sessionId = id;
          const local = reservation.local;
          if (local?.early?.length) local.early = local.early.filter((entry) => entry.sessionId === id);
        },
        trackLocal: () => {
          const local: LocalAuto = { early: [] };
          reservation.local = local;
          return (sessionId, assignmentId) => {
            reservation.sessionId = sessionId;
            if (local.early?.some((entry) => entry.sessionId === sessionId && entry.messageId === assignmentId)) held.delete(reservation);
            delete local.early;
            local.assignmentId = assignmentId;
          };
        },
        release: () => { held.delete(reservation); },
      };
    });
    queue = run.catch(() => undefined);
    return run;
  };

  return { reserve, outstanding, complete };
}

export type SlotReservations = ReturnType<typeof createSlotReservations>;
