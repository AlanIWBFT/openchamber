import type { TranslatedEvent } from '../event-stream/translate-v2.js';
import { createUsageReadAction, type UsageReadDependencies } from '../openchamber-control/usage-read.js';
import type { SessionClient } from '../openchamber-sessions/opencode-client-contract.js';
import { isString } from '../shared/guards.js';
import { createWatchRuntime } from './runtime.js';
import { batchMetadata, type Batch } from './contracts.js';
import { OpenChamberControlError } from '../openchamber-control/error.js';

type Options = Pick<Parameters<typeof createWatchRuntime>[0], 'dataDir' | 'archiveState' | 'recordReport' | 'lead' | 'readTeam' | 'directionReports'> & {
  readSettings: UsageReadDependencies['readSettings'];
  client: () => SessionClient;
  broadcast: (event: { type: 'openchamber:watch-changed'; properties: { sessionId: string } }) => void;
};

async function currentNotice(getClient: Options['client'], sessionID: string, messageId: string, cancelled?: AbortSignal) {
  const timeout = AbortSignal.timeout(5000);
  const signal = cancelled ? AbortSignal.any([cancelled, timeout]) : timeout;
  let notice: Batch['metadata'] | undefined;
  const seen = new Set<string>();
  let cursor: string | undefined;
  try {
    const client = getClient();
    while (seen.size < 8) {
      const response = await client.message.list({ sessionID, limit: 32, ...(cursor ? { cursor } : { order: 'desc' }) }, { signal });
      if (!cursor) {
        const first = response.data[0];
        if (first?.type !== 'assistant' || first.id !== messageId || first.time.completed !== undefined) return;
      }
      for (const message of cursor ? response.data : response.data.slice(1)) {
        if (message.type === 'idle') return notice;
        if (message.type === 'assistant' || message.type === 'system' || message.type === 'skill' || message.type === 'compaction') continue;
        if (message.type !== 'synthetic' || notice) return;
        const metadata = batchMetadata.safeParse(message.metadata);
        if (!metadata.success || metadata.data.batchId !== message.id) return;
        notice = metadata.data;
      }
      if (!response.data.length) return notice;
      if (!response.cursor?.next) return;
      cursor = response.cursor.next;
      if (seen.has(cursor)) return;
      seen.add(cursor);
    }
  } catch {
    if (cancelled?.aborted) throw new OpenChamberControlError('Watch read was cancelled', 499);
  }
}

export const createWatchServer = ({ readSettings, client, broadcast, ...options }: Options) => {
  const usage = createUsageReadAction({ readSettings, loadQuota: () => import('../quota/index.js') });
  const runtime = createWatchRuntime({
    ...options,
    currentNotice: (owner, messageId, signal) => currentNotice(client, owner, messageId, signal),
    onDeferred: (sessionId) => broadcast({ type: 'openchamber:watch-changed', properties: { sessionId } }),
    send: async (batch) => {
      await client().session.synthetic({ ...batch, delivery: 'steer', resume: true }, { signal: AbortSignal.timeout(15_000) });
    },
    readUsage: async (providerId) => (await usage({ providerId })).providers[0],
  });
  const processPayload = (event: TranslatedEvent) => {
    if ((event.type === 'session.deleted' || event.type === 'session.archived') && isString(event.properties?.sessionID)) {
      runtime.remove(event.properties.sessionID, event.type === 'session.deleted');
    }
  };
  return { ...runtime, processPayload };
};
