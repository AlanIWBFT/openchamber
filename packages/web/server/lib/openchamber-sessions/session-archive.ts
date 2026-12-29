import { mapLimited } from '../shared/map-limited.js';
import express from 'express';
import { z } from 'zod';
import { asNonEmptyString } from '../shared/guards.js';
import { OpenChamberControlError, asControlError } from '../openchamber-control/error.js';
import type { Application, Response } from '../shared/http-contracts.js';
import { hasMessage, hasTag } from './contracts.js';
import type { createArchiveStore } from './archive-store.js';
import type { SessionClient } from './opencode-client-contract.js';
import { createArchivedSessionShellStop } from './archived-session-shells.js';
import { createKeyedSerializer } from '../shared/keyed-serializer.js';
import { activeRetentionRequest, applyActiveRetention, type ActiveRetentionRequest, type RetentionBackend } from './active-retention.js';

const CONCURRENCY = 4;

const isArchiveTimestamp = (value: unknown): value is number => typeof value === 'number';

const createLimiter = (limit: number) => {
  let running = 0;
  const waiting: Array<() => void> = [];
  return async <Result>(work: () => Promise<Result>): Promise<Result> => {
    if (running < limit) running += 1;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running -= 1;
    }
  };
};

export interface ArchiveReadOptions {
  signal?: AbortSignal | undefined;
}

export interface OpenCodeSessionArchive extends RetentionBackend {
  readArchivedAt: (sessionID: string, options?: ArchiveReadOptions) => Promise<number | null | undefined>;
}

export const createOpenCodeSessionArchive = ({ clientFor }: { clientFor: (directory?: string) => SessionClient }): OpenCodeSessionArchive => {
  const archivedShells = createArchivedSessionShellStop(clientFor);
  const readTime = async (sessionID: string, { signal }: ArchiveReadOptions = {}) => {
    try {
      return (await clientFor().session.get({ sessionID }, { signal })).time;
    } catch (error) {
      if (hasTag(error) && error._tag === 'SessionNotFoundError') return undefined;
      throw error;
    }
  };
  return {
    readTime,
    setArchived: (sessionID, archived) => clientFor().session.update({ sessionID, archived }),
    stopShells: (sessionID) => { void archivedShells.stop(sessionID); },
    remove: async (sessionID, directory) => {
      try {
        await clientFor(directory).session.remove({ sessionID });
        return 'removed';
      } catch (error) {
        if (hasTag(error) && error._tag === 'SessionNotFoundError') return 'missing';
        throw error;
      }
    },
    readArchivedAt: async (sessionID, options) => {
      const time = await readTime(sessionID, options);
      return time ? time.archived ?? null : undefined;
    },
  };
};

interface SessionArchiveOptions {
  store: ReturnType<typeof createArchiveStore>;
  openCode: OpenCodeSessionArchive;
  onSessionArchived?: ((id: string, archivedAt: number | null) => void) | null;
}

export const createSessionArchive = ({ store, openCode, onSessionArchived }: SessionArchiveOptions) => {
  const runForSession = createKeyedSerializer();

  const pushToOpenCode = async (id: string, archived: boolean) => {
    try {
      await openCode.setArchived(id, archived);
      return 'opencode';
    } catch (error) {
      if (hasTag(error) && error._tag === 'SessionNotFoundError') return 'unknown-session';
      console.warn(`[openchamber-sessions] could not ${archived ? 'archive' : 'unarchive'} ${id}:`, (hasMessage(error) ? error.message : undefined) ?? error);
      return 'failed';
    }
  };

  const archivedAt = async (sessionID: string) => {
    const at = await openCode.readArchivedAt(sessionID);
    if (at === undefined) throw new Error(`Session ${sessionID} was not found`);
    return at;
  };

  const apply = async (id: string, archived: boolean) => {
    if (await pushToOpenCode(id, archived) !== 'opencode') return undefined;
    if (archived) openCode.stopShells(id);
    try {
      const at = await archivedAt(id);
      if ((at !== null) !== archived) throw new Error('Archive state changed before confirmation');
      onSessionArchived?.(id, at);
      return (await store.forget([id])).failedIds.length ? undefined : at;
    } catch (error) {
      console.warn(`[openchamber-sessions] could not confirm archive state for ${id}:`, error);
      return undefined;
    }
  };

  const applyBatch = async (ids: string[], archived: boolean, recheck?: () => Promise<void>) => {
    const limit = createLimiter(CONCURRENCY);
    const result = await Promise.all(Array.from(ids, id => runForSession(id, () => limit(async () => {
      if (recheck) await recheck();
      return apply(id, archived);
    }))));
    return { result, failedIds: ids.filter((_, index) => result[index] === undefined) };
  };

  const archiveState = async (sessionID: string, { signal }: ArchiveReadOptions = {}) => {
    try {
      const at = await openCode.readArchivedAt(sessionID, { signal });
      return at === null ? 'active' : Number.isFinite(at) ? 'archived' : 'unknown';
    } catch {
      return 'unknown';
    }
  };

  const unarchiveIf = (id: string, mayRestore: () => Promise<boolean>) => runForSession(id, async () => {
    if (!await mayRestore()) return 'refused';
    return await apply(id, false) === null ? 'restored' : 'failed';
  });

  const deleteIfArchivedBefore = (id: string, cutoff: number, directory: string | undefined) => runForSession(id, async () => {
    const pending = await store.getAll({ requireComplete: true });
    if (Object.hasOwn(pending, id)) return 'kept';
    const at = await openCode.readArchivedAt(id);
    if (at === undefined) return 'missing';
    if (!isArchiveTimestamp(at) || at >= cutoff) return 'kept';
    const removed = await openCode.remove(id, directory);
    return removed === 'removed' ? 'deleted' : 'missing';
  });

  const retainActive = (id: string, request: ActiveRetentionRequest) => runForSession(id, async () => {
    if (Object.hasOwn(await store.getAll({ requireComplete: true }), id)) return { outcome: 'kept' } as const;
    const result = await applyActiveRetention(id, request, openCode);
    if (result.outcome === 'archived') onSessionArchived?.(id, result.archivedAt);
    return result;
  });

  const migrateEntry = (id: string) => runForSession(id, async () => {
    const entry = await store.entry(id);
    if (entry === undefined) return;
    if (await pushToOpenCode(id, entry !== null) === 'failed') return;
    await store.forget([id]);
  });

  const migrateLegacy = async () => {
    const pending = Object.keys(await store.getAll());
    if (pending.length === 0) return 0;
    await mapLimited(pending, CONCURRENCY, async (id) => { if (id !== undefined) await migrateEntry(id); });
    return Object.keys(await store.getAll()).length;
  };

  return {
    archive: async (ids: string[], options?: { recheck?: (() => Promise<void>) | undefined }) => {
      const { result, failedIds } = await applyBatch(ids, true, options?.recheck);
      return { archived: ids.flatMap((id, i) => isArchiveTimestamp(result[i]) ? [{ id, archivedAt: result[i] }] : []), failedIds };
    },
    unarchive: async (ids: string[]) => {
      const { result, failedIds } = await applyBatch(ids, false);
      return { restored: ids.flatMap((id, i) => result[i] === null ? [{ id, archivedAt: null }] : []), failedIds };
    },
    unarchiveIf,
    archivedAt,
    deleteIfArchivedBefore,
    retainActive,
    runForSession,
    isArchived: async (sessionID: string) => isArchiveTimestamp(await archivedAt(sessionID)),
    archiveState,
    migrateLegacy,
  };
};

const archivedDeleteRequest = z.object({ archivedBefore: z.number().int().positive(), directory: z.string().optional() });

export function registerSessionRetentionRoutes(
  app: Application,
  { deleteIfArchivedBefore, retainActive }: ReturnType<typeof createSessionArchive>,
  sendError: (res: Response, error: OpenChamberControlError, fallback: string) => Response,
) {
  app.post('/api/openchamber/sessions/:sessionId/active-retention', express.json({ limit: '16kb' }), async (req, res) => {
    try {
      const id = asNonEmptyString(req.params.sessionId);
      const request = activeRetentionRequest.safeParse(req.body);
      if (!id || !request.success) throw new OpenChamberControlError('Invalid session retention request', 400);
      return res.json(await retainActive(id, request.data));
    } catch (error) {
      return sendError(res, asControlError(error, 'Failed to apply session retention'), 'Failed to apply session retention');
    }
  });
  app.post('/api/openchamber/sessions/:sessionId/delete-if-archived', express.json({ limit: '16kb' }), async (req, res) => {
    try {
      const id = asNonEmptyString(req.params.sessionId);
      const request = archivedDeleteRequest.safeParse(req.body);
      if (!id) throw new OpenChamberControlError('a session id is required', 400);
      if (!request.success) throw new OpenChamberControlError('archivedBefore must be a positive integer timestamp', 400);
      const { archivedBefore, directory } = request.data;
      return res.json({ outcome: await deleteIfArchivedBefore(id, archivedBefore, asNonEmptyString(directory) || undefined) });
    } catch (error) {
      console.error('[OpenChamberSessions] failed to delete an archived session:', error);
      return sendError(res, asControlError(error, 'Failed to delete the archived session'), 'Failed to delete the archived session');
    }
  });
}
