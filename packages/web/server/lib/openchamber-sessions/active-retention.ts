import { z } from 'zod';
import type { SessionInfo } from '@opencode/client';

export const activeRetentionRequest = z.object({
  action: z.enum(['archive', 'delete']),
  updatedBefore: z.number().int().positive(),
  directory: z.string().trim().optional(),
});
export type ActiveRetentionRequest = z.infer<typeof activeRetentionRequest>;

export interface RetentionBackend {
  readTime: (id: string) => Promise<SessionInfo['time'] | undefined>;
  setArchived: (id: string, archived: boolean) => Promise<void>;
  stopShells: (id: string) => void;
  remove: (id: string, directory: string | undefined) => Promise<'removed' | 'missing'>;
}

export async function applyActiveRetention(id: string, request: ActiveRetentionRequest, backend: RetentionBackend) {
  const time = await backend.readTime(id);
  if (!time) return { outcome: 'missing' } as const;
  const updated = time.updated ?? time.created;
  if (time.archived || !(updated > 0 && updated < request.updatedBefore)) return { outcome: 'kept' } as const;
  if (request.action === 'delete') {
    const removed = await backend.remove(id, request.directory || undefined);
    return { outcome: removed === 'removed' ? 'deleted' : 'missing' } as const;
  }
  await backend.setArchived(id, true);
  backend.stopShells(id);
  const archivedAt = (await backend.readTime(id))?.archived;
  if (!archivedAt) throw new Error('Archive state changed before confirmation');
  return { outcome: 'archived', archivedAt } as const;
}
