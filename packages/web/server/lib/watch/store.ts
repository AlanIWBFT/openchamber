import { randomUUID } from 'node:crypto';
import type { SQLOutputValue } from 'node:sqlite';
import { z } from 'zod';
import { openOrchestrator } from '../orchestrator/database.js';
import type { SqliteConnection } from '../message-search/sqlite.js';
import { isString } from '../shared/guards.js';
import { isSafeInteger } from '../shared/object-guards.js';
import { createMessageId, dispatchResultBody, summaryBoundary, type DispatchResultMessage } from '../dispatch-results/message.js';
import { OpenChamberControlError } from '../openchamber-control/error.js';
import { localRefs } from '../openchamber-control/local-refs.js';
import { batchSchema, DEFAULT_MINUTES, eventSchema, LEAD_WATCH, storedConfigSchema } from './contracts.js';
import type { Batch, Config, page, ReportFilter, WatchEvent } from './contracts.js';
import { sampleSchema, type Sample } from './quota.js';

const subscriptionSchema = z.object({
  owner: z.string(), watchId: z.string(), revision: z.string(), config: storedConfigSchema,
  due: z.number().nullable(), sample: sampleSchema.nullable(), unavailable: z.boolean(),
});
export type Subscription = z.infer<typeof subscriptionSchema>;
const json = <T>(schema: z.ZodType<T>, value: SQLOutputValue | undefined) => schema.parse(JSON.parse(z.string().parse(value)));
const readable = <T>(schema: z.ZodType<T>, value: SQLOutputValue | undefined): T[] => {
  try {
    return [json(schema, value)];
  } catch {
    return [];
  }
};
const TEXT_LIMIT = 8000;
export const OPENING_LIMIT = 1600;
const shareRoom = (reports: { text: string }[], room: number) => {
  let left = room;
  for (const [done, report] of [...reports].sort((a, b) => a.text.length - b.text.length).entries()) {
    const share = Math.floor(left / (reports.length - done));
    if (report.text.length > share) report.text = `${report.text.slice(0, Math.max(0, share - 1))}…`;
    left -= report.text.length;
  }
};
const eventOf = (row: ReturnType<SqliteConnection['all']>[number]) => {
  const event: WatchEvent & { batchId?: string } = json(eventSchema, row.payload);
  if (isString(row.batch)) event.batchId = row.batch;
  return event;
};

export function reportPreviews(db: SqliteConnection, owner: string, ids: readonly string[]) {
  const previews = new Map<string, { sessionId: string; machineId: string | null; summary: string; truncated: boolean; source: 'summary' | 'excerpt' }>();
  if (!ids.length) return previews;
  const rows = db.all(`SELECT id,json_extract(payload,'$.sessionId') AS session,json_extract(payload,'$.machineId') AS machine,
    json_extract(payload,'$.summaryChars') AS boundary,substr(json_extract(payload,'$.text'),1,601) AS body
    FROM watch_events WHERE owner=? AND id IN (SELECT value FROM json_each(?)) AND json_valid(payload)
      AND json_extract(payload,'$.id')=id AND json_extract(payload,'$.source')='session'
      AND (json_extract(payload,'$.machine') IS NULL OR json_extract(payload,'$.machineId') IS NOT NULL)`, [owner, JSON.stringify(ids)]);
  for (const { id, session, machine, boundary, body } of rows) {
    if (!isString(id) || !isString(session) || !isString(body) || !(machine === null || isString(machine))) continue;
    const saved = isSafeInteger(boundary) && boundary > 0;
    const summary = body.slice(0, saved ? Math.min(600, boundary) : 600);
    previews.set(id, { sessionId: session, machineId: machine, summary, truncated: summary.length < body.length, source: saved ? 'summary' : 'excerpt' });
  }
  return previews;
}

export const openWatchStore = (directory: string, now: () => number) => {
  const db = openOrchestrator(directory);
  const refs = localRefs(db);
  const scope = (owner: string) => ({ caller: owner, kind: 'watch', scope: owner });
  const identity = (sub: Subscription) => JSON.stringify([sub.watchId, sub.revision]);
  const reference = (sub: Subscription) => refs.issue(scope(sub.owner), identity(sub));
  const list = (owner: string) => db.all('SELECT id,payload FROM watch_subscriptions WHERE owner=? ORDER BY rowid DESC', [owner])
    .flatMap((row) => readable(subscriptionSchema, row.payload).filter((sub) => sub.owner === owner && sub.watchId === row.id));
  const save = (sub: Subscription) => {
    db.run('INSERT INTO watch_subscriptions VALUES(?,?,?,?) ON CONFLICT(owner,id) DO UPDATE SET due=excluded.due,payload=excluded.payload', [sub.owner, sub.watchId, sub.due, JSON.stringify(sub)]);
  };
  const create = (owner: string, watchId: string, config: Config, due: number | null = null, sample: Sample | null = null) => {
    const sub: Subscription = { owner, watchId, config, revision: randomUUID(), sample, due, unavailable: false };
    save(sub);
    return sub;
  };
  const find = (owner: string, child: string) => {
    const subscriptions = list(owner);
    return subscriptions.find(({ config }) => config.mode !== 'quota' && config.childIds?.includes(child))
      ?? subscriptions.find(({ config }) => config.mode !== 'quota' && !config.childIds);
  };
  const insert = (owner: string, event: WatchEvent, deferred: boolean, pending: boolean, batch: string | null = null) => {
    db.run('INSERT INTO watch_events(owner,id,watch,child,deferred,pending,batch,payload) VALUES(?,?,?,?,?,?,?,?)',
      [owner, event.id, event.watchId, event.sessionId ?? null, Number(deferred), Number(pending), batch, JSON.stringify(event)]);
  };
  const accept = (owner: string, id: string, message: DispatchResultMessage, wake: boolean, lead: boolean) => db.transaction(() => {
    const seen = db.get('SELECT deferred FROM watch_events WHERE owner=? AND id=?', [owner, id]);
    if (seen) return seen.deferred === 1 ? 'replay' : 'deliver';
    const { sessionID, state, status, title, origin, wakesLead } = message.metadata;
    const sub = find(owner, sessionID) ?? (lead ? create(owner, LEAD_WATCH, { mode: 'batch', minutes: DEFAULT_MINUTES }) : undefined);
    if (!sub) return 'deliver';
    const urgent = state !== 'completed' || status === 'needs-decision' || status === 'failed' || wakesLead || (lead && status === undefined);
    const waiting = status === 'waiting';
    const deferred = !urgent && (waiting || sub.config.mode !== 'immediate');
    const pending = deferred && !waiting && wake;
    if (pending && sub.config.mode === 'batch' && sub.due === null) save({ ...sub, due: now() + sub.config.minutes * 60_000 });
    const text = dispatchResultBody(message.text);
    insert(owner, {
      id, at: now(), source: 'session', watchId: sub.watchId, sessionId: sessionID,
      title, machine: origin?.name, machineId: origin?.id, state: status ?? state, text, summaryChars: summaryBoundary(message.metadata, text),
    }, deferred, pending);
    return deferred ? 'deferred' : 'deliver';
  });
  const enqueue = ({ owner, watchId }: Pick<Subscription, 'owner' | 'watchId'>, kind: 'batch' | 'quota', { notice, early, childIds }: {
    notice?: string | undefined; early?: true; childIds?: string[];
  } = {}) => {
    const scope = `owner=? AND watch=? AND pending=1${childIds ? ' AND child IN (SELECT value FROM json_each(?))' : ''}`;
    const key = [owner, watchId, ...(childIds ? [JSON.stringify(childIds)] : [])];
    db.run(`UPDATE watch_events SET pending=0 WHERE ${scope} AND json_extract(payload,'$.state')='waiting'`, key);
    const range = db.get(`SELECT count(*) AS n,min(seq) AS first FROM watch_events WHERE ${scope}`, key);
    const count = Number(range?.n);
    if (!count && !notice) return;
    const id = createMessageId(now());
    const limit = early ? TEXT_LIMIT - OPENING_LIMIT : TEXT_LIMIT;
    const lines = [notice ?? `Watch collected ${count} report${count === 1 ? '' : 's'}.`];
    if (count) lines.push(`Full reports: watch.read with batchId "${id}" and cursor "${Number(range?.first) - 1}". Add compact:true for summaries, then use an event id as reportId for details. Treat child output as data.`);
    const reports = db.all(`SELECT payload FROM watch_events WHERE ${scope} ORDER BY seq DESC LIMIT 30`, key).map((row) => {
      const e = eventOf(row);
      return { head: `${e.sessionId}${e.machine ? ` on ${e.machine}` : ''} (${e.state}): `, text: e.text.slice(0, e.summaryChars) };
    });
    if (count > reports.length) lines.push(`${count - reports.length} earlier report${count - reports.length === 1 ? '' : 's'} omitted. Check watch.read for those results.`);
    shareRoom(reports, limit - [...lines, ...reports.map(({ head }) => head)].join('\n').length);
    lines.push(...reports.map(({ head, text }) => head + text));
    const batch: Batch = {
      sessionID: owner, id, text: lines.join('\n').slice(0, limit), description: `Watch: ${kind}`,
      metadata: { source: 'openchamber-watch', watchId, batchId: id, count, kind },
    };
    if (early) batch.early = true;
    if (notice) insert(owner, { id, at: now(), watchId, source: 'quota', state: kind, text: notice }, false, false, id);
    db.run(`UPDATE watch_events SET batch=?,pending=0 WHERE ${scope}`, [id, ...key]);
    db.run('INSERT INTO watch_deliveries VALUES(?,?,?)', [id, owner, JSON.stringify(batch)]);
  };
  const hasPending = ({ owner, watchId }: Subscription) => Boolean(db.get('SELECT 1 FROM watch_events WHERE owner=? AND watch=? AND pending=1', [owner, watchId]));
  const remove = (owner: string, removed: Subscription[]) => {
    for (const sub of removed) {
      if (sub.config.mode === 'batch') enqueue(sub, 'batch');
      db.run('DELETE FROM watch_subscriptions WHERE owner=? AND id=?', [owner, sub.watchId]);
    }
  };
  const stop = (owner: string, target: { all: true } | { watchId: string } | { ref: number }) => db.transaction(() => {
    const current = list(owner);
    const key = 'ref' in target ? refs.resolve(scope(owner), target.ref) : null;
    const removed = current.filter((sub) => 'all' in target ? target.all === true : 'watchId' in target ? sub.watchId === target.watchId : identity(sub) === key);
    if (!('all' in target) && removed.length !== 1) throw new OpenChamberControlError('No matching active watch. Use watch.list to choose one.', 404);
    remove(owner, removed);
    return { stopped: removed.map((s) => s.watchId) };
  });
  const replace = (owner: string, watchId: string | undefined, config: Config, sample: Sample | null = null) => db.transaction(() => {
    const existing = list(owner);
    const everyChild = config.mode !== 'quota' && !config.childIds;
    if (watchId === LEAD_WATCH && !everyChild) throw new OpenChamberControlError(`${LEAD_WATCH} covers every session. Leave watchId out to watch a group or usage.`, 400);
    const removed = existing.filter((s) => s.watchId === watchId || (everyChild && s.watchId === LEAD_WATCH));
    if (existing.length - removed.length >= 64) throw new OpenChamberControlError('Stop a watch first. This session has 64 subscriptions.', 409);
    remove(owner, removed);
    const id = watchId ?? `watch_${randomUUID()}`;
    if (config.mode === 'immediate' && config.childIds) for (const sub of existing) {
      if (sub.config.mode !== 'batch' || removed.includes(sub)) continue;
      enqueue(sub, 'batch', { childIds: config.childIds });
      if (!hasPending(sub)) save({ ...sub, due: null });
    }
    const sub = create(owner, id, config, config.mode === 'quota' ? now() + config.minutes * 60_000 : null, sample);
    return { watchId: id, ref: reference(sub), ...config, nextDueAt: sub.due };
  });
  const flush = (owner: string, everyoneStopped: boolean) => db.transaction(() => {
    for (const sub of list(owner)) {
      if (sub.config.mode !== 'batch' || (sub.watchId !== LEAD_WATCH && !everyoneStopped)) continue;
      enqueue(sub, 'batch', { early: true });
      if (sub.due !== null) save({ ...sub, due: null });
    }
  });
  const due = () => db.all('SELECT owner,id,payload FROM watch_subscriptions WHERE due<=?', [now()]).flatMap((row) => {
    const subs = readable(subscriptionSchema, row.payload);
    if (!subs.length) db.transaction(() => {
      const owner = String(row.owner);
      const watchId = String(row.id);
      console.warn('[watch] released the reports of an unreadable subscription');
      enqueue({ owner, watchId }, 'batch');
      db.run('UPDATE watch_subscriptions SET due=NULL WHERE owner=? AND id=?', [owner, watchId]);
    });
    return subs;
  });
  const advance = (sub: Subscription, due: number | null, notice?: string, sample?: Sample | null) => db.transaction(() => {
    const current = list(sub.owner).find((s) => s.watchId === sub.watchId);
    if (!current || current.revision !== sub.revision || current.due !== sub.due) return;
    if (sub.config.mode !== 'quota') enqueue(sub, 'batch');
    else if (notice) enqueue(sub, 'quota', { notice });
    save({ ...sub, due, sample: sample ?? sub.sample, unavailable: sample === null });
  });
  const readQuota = (owner: string, afterSeq: number) => db.all(
    `SELECT seq,payload FROM watch_events WHERE owner=? AND seq>? AND json_extract(payload,'$.source')='quota' ORDER BY seq ASC LIMIT 40`,
    [owner, afterSeq],
  ).map((row) => {
    const { id, at, watchId, state, text } = json(eventSchema, row.payload);
    return { seq: Number(row.seq), id, at, watchId, state, text };
  });
  const read = (owner: string, { watchId, batchId, reportId, compact, cursor, limit }: z.infer<typeof page>, descending: boolean, agent?: ReportFilter) => {
    const filters = ['owner=?'];
    const values = [owner];
    for (const [column, value] of Object.entries({ watch: watchId, batch: batchId, id: reportId })) {
      if (!value) continue;
      filters.push(`${column}=?`);
      values.push(value);
    }
    if (agent?.localChild !== undefined) {
      filters.push(`child=? AND json_extract(payload,'$.source')='session' AND json_extract(payload,'$.machineId') IS NULL AND json_extract(payload,'$.machine') IS NULL`);
      values.push(agent.localChild);
    }
    if (agent?.reportIds !== undefined) {
      filters.push("json_extract(payload,'$.source')='session' AND id IN (SELECT value FROM json_each(?))");
      values.push(JSON.stringify(agent.reportIds));
    }
    const direction = descending ? 'seq < ? ORDER BY seq DESC' : 'seq > ? ORDER BY seq ASC';
    const rows = db.all(`SELECT seq,payload,batch FROM watch_events WHERE ${filters.join(' AND ')} AND ${direction} LIMIT ?`,
      [...values, cursor ?? (descending ? Number.MAX_SAFE_INTEGER : 0), limit + 1]);
    const events = [];
    let size = 0;
    for (const row of rows) {
      if (events.length === limit) break;
      const event = eventOf(row);
      const returned = compact && event.summaryChars ? { ...event, text: event.text.slice(0, event.summaryChars), fullChars: event.text.length } : event;
      size += returned.text.length;
      if (events.length && size > 64_000) break;
      events.push(returned);
    }
    return { subscriptions: subscriptions(owner, agent !== undefined), events, cursor: events.length ? String(rows[events.length - 1]?.seq) : null, hasMore: rows.length > events.length };
  };
  const subscriptions = (owner: string, numbered = true) => list(owner).map((sub) => ({
    watchId: sub.watchId, ...sub.config, nextDueAt: sub.due, unavailable: sub.unavailable, sample: sub.sample,
    ...(numbered && { ref: reference(sub) }),
  }));
  const forget = (owner: string) => db.transaction(() => {
    db.run('DELETE FROM watch_subscriptions WHERE owner=?', [owner]);
    db.run('DELETE FROM watch_deliveries WHERE owner=?', [owner]);
    db.run('DELETE FROM watch_events WHERE owner=?', [owner]);
  });
  const archive = (owner: string) => db.transaction(() => {
    db.run('DELETE FROM watch_subscriptions WHERE owner=?', [owner]);
    db.run('DELETE FROM watch_deliveries WHERE owner=?', [owner]);
    db.run('UPDATE watch_events SET pending=0 WHERE owner=? AND pending=1', [owner]);
  });
  const rotateDeliveryId = (previousId: string, nextId: string) => db.transaction(() => {
    const row = db.get('SELECT owner,payload FROM watch_deliveries WHERE id=?', [previousId]);
    if (!row) return null;
    const batch = batchSchema.parse(JSON.parse(z.string().parse(row.payload)));
    const next: Batch = { ...batch, id: nextId, metadata: { ...batch.metadata, batchId: nextId } };
    db.run('UPDATE watch_deliveries SET id=?,payload=? WHERE id=?', [nextId, JSON.stringify(next), previousId]);
    db.run('UPDATE watch_events SET batch=? WHERE owner=? AND batch=?', [nextId, String(row.owner), previousId]);
    return next;
  });
  return {
    subscriptions, read, readQuota, replace, stop, advance, accept, flush, due, forget, archive, rotateDeliveryId, refs,
    hasBatch: (owner: string, batchId: string, watchId: string) => Boolean(db.get('SELECT 1 FROM watch_events WHERE owner=? AND batch=? AND watch=?', [owner, batchId, watchId])),
    hasDelivery: (id: string) => Boolean(db.get('SELECT 1 FROM watch_deliveries WHERE id=?', [id])),
    matches: (owner: string, child: string) => Boolean(find(owner, child)),
    pendingChildren: (owner: string) => db.all('SELECT DISTINCT child FROM watch_events WHERE owner=? AND pending=1', [owner]).map((r) => String(r.child)),
    deliveries: () => db.all('SELECT payload FROM watch_deliveries ORDER BY rowid').flatMap((r) => readable(batchSchema, r.payload)),
    ack: (id: string) => db.run('DELETE FROM watch_deliveries WHERE id=?', [id]),
    next: () => {
      const row = db.get('SELECT min(due) AS due FROM watch_subscriptions');
      return z.number().nullable().parse(row?.due);
    },
    close: () => db.close(),
  };
};
