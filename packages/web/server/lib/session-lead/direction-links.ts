import { localRefs } from '../openchamber-control/local-refs.js';
import { isSafeInteger, isString } from '../shared/object-guards.js';
import type { LeadJournal } from './journal.js';
import type { Lead, LeadTrack } from './metadata.js';
import type { Strand } from './brief-document.js';
import { directionSchema } from './directions.js';
import { z } from 'zod';

const matchingMember = `a.member=coalesce(json_extract(f.body,'$.machineId')||':','')||json_extract(f.body,'$.sessionId')`;
const matchingAssignment = `a.owner=f.owner AND a.id=json_extract(f.body,'$.assignment.id') AND ${matchingMember}`;
const qualified = `(json_extract(f.body,'$.machine') IS NULL OR json_extract(f.body,'$.machineId') IS NOT NULL)`;

const assignment = z.object({
  rowid: z.int(), assignmentId: z.string(), member: z.string(), direction: z.string().nullable(), sent: z.int(), superseded: z.int().nullable(),
});
const fact = z.object({
  reportId: z.string(), sessionId: z.string(), machineId: z.string().nullable(), assignmentId: z.string().nullable(),
  direction: z.string().nullable(), state: z.string(), at: z.number(), sequence: z.int(),
});

export function memberIdentity(member: string) {
  const colon = member.indexOf(':');
  return { sessionId: member.slice(colon + 1), machineId: colon < 0 ? null : member.slice(0, colon) };
}

export function directionHistory(journal: LeadJournal, owner: string, track: LeadTrack) {
  const db = journal.database();
  const extras = JSON.stringify(track.assignmentIds ?? []);
  const missingLinks = () => !track.assignmentIds?.length ? 0 : Number(db.get(`SELECT count(*) AS missing FROM json_each(?) k
    WHERE NOT EXISTS (SELECT 1 FROM lead_assignments a WHERE a.owner=? AND a.id=k.value)`, [extras, owner])?.missing);
  const otherMarks = (items: { direction: string | null }[], mark: number) => {
    const ids = new Set(items.flatMap(item => item.direction && item.direction !== track.id ? [item.direction] : []));
    if (!ids.size) return new Set<string>();
    const rows = db.all(`SELECT id FROM lead_directions WHERE owner=? AND id IN (SELECT value FROM json_each(?))
      AND json_extract(body,'$.mark')<>?`, [owner, JSON.stringify([...ids]), mark]);
    return new Set(rows.map(row => String(row.id)));
  };
  const page = (limit: number, after?: number) => {
    if (after === 0) return [];
    const anchor = after ? db.get(`SELECT sent,id FROM lead_assignments WHERE owner=? AND rowid=?
      AND (direction=? OR id IN (SELECT value FROM json_each(?)))`, [owner, after, track.id, extras]) : null;
    if (after && !anchor) return null;
    const boundary = anchor ? 'AND (sent,id)<(?,?)' : '';
    const params = anchor ? [anchor.sent ?? null, anchor.id ?? null] : [];
    const select = 'SELECT rowid AS rowid,id AS assignmentId,member,direction,sent,superseded FROM lead_assignments WHERE owner=?';
    const order = 'ORDER BY sent DESC,assignmentId DESC LIMIT ?';
    const rows = db.all(`SELECT * FROM (${select} AND direction=? ${boundary} ${order})
      UNION ALL ${select} AND direction IS NOT ? AND id IN (SELECT value FROM json_each(?)) ${boundary}
      ${order}`, [owner, track.id, ...params, limit, owner, track.id, extras, ...params, limit]);
    return rows.map(row => assignment.parse(row));
  };
  const reports = (assignments: readonly string[], citations: readonly string[]) => {
    if (!assignments.length && !citations.length) return [];
    const rows = db.all(`WITH wanted AS (
      SELECT value FROM json_each(?) UNION
      SELECT f.id FROM json_each(?) k CROSS JOIN lead_assignments a ON a.owner=? AND a.id=k.value
        CROSS JOIN lead_facts f ON f.sequence IN (
          SELECT f.sequence FROM lead_facts f WHERE f.owner=a.owner AND json_extract(f.body,'$.assignment.id')=+a.id AND ${matchingMember} AND ${qualified}
            AND json_extract(f.body,'$.source')='session' ORDER BY f.sequence DESC LIMIT 3))
      SELECT f.id AS reportId,f.sequence,json_extract(f.body,'$.sessionId') AS sessionId,json_extract(f.body,'$.machineId') AS machineId,
        json_extract(f.body,'$.state') AS state,json_extract(f.body,'$.at') AS at,a.id AS assignmentId,a.direction
      FROM wanted CROSS JOIN lead_facts f ON f.owner=? AND f.id=wanted.value LEFT JOIN lead_assignments a ON ${matchingAssignment}
      WHERE json_extract(f.body,'$.source')='session' AND ${qualified} AND (json_extract(f.body,'$.assignment.id') IS NULL OR a.id IS NOT NULL)
      ORDER BY f.sequence DESC`, [JSON.stringify(citations), JSON.stringify(assignments), owner, owner]);
    return rows.flatMap(row => {
      const parsed = fact.safeParse(row);
      return parsed.success ? [parsed.data] : [];
    });
  };
  return { page, reports, missingLinks, otherMarks };
}

export function directionLinks(journal: LeadJournal, error: (message: string, status: number) => Error) {
  const scope = (owner: string) => ({ caller: owner, kind: 'direction', scope: owner });
  const issue = (owner: string, id: string) => localRefs(journal.database()).issue(scope(owner), id);
  const bound = (owner: string, lead: Lead | null, strands: Strand[]) => {
    const refs = new Map<string, number>();
    if (!lead) return refs;
    const keys = strands.flatMap(({ id, binding }) => binding?.at === lead.at ? [[id, binding.ref]] : []);
    if (!keys.length) return refs;
    try {
      const rows = journal.database().all(`SELECT r.id,r.ref,d.body FROM json_each(?) k CROSS JOIN local_refs r
        ON r.caller=? AND r.scope=r.caller AND r.kind='direction' AND r.id=json_extract(k.value,'$[0]') AND r.ref=json_extract(k.value,'$[1]')
        LEFT JOIN lead_directions d ON d.owner=r.caller AND d.id=r.id`, [JSON.stringify(keys), owner]);
      for (const { id, ref, body } of rows) {
        if (!isString(id) || !isSafeInteger(ref)) continue;
        if (body === null) {
          if (lead.digest?.tracks.some(track => track.id === id)) refs.set(id, ref);
          continue;
        }
        const record = directionSchema.safeParse(JSON.parse(String(body))).data;
        if (record?.id === id && (record.mark === undefined || record.mark === lead.at)) refs.set(id, ref);
      }
    } catch {
      return new Map<string, number>();
    }
    return refs;
  };
  const resolve = (owner: string, ref: number | string) => {
    if (isString(ref) && ref) return ref;
    const id = isSafeInteger(ref) && localRefs(journal.database()).resolve(scope(owner), ref);
    if (!id) throw error('Unknown direction. Read lead.digest for the current track numbers.', 409);
    return id;
  };
  const reports = (owner: string, track: LeadTrack) => journal.database().all(`
    SELECT f.id FROM lead_facts f LEFT JOIN lead_assignments a ON ${matchingAssignment}
    WHERE f.owner=? AND json_extract(f.body,'$.source')='session'
      AND (a.direction=? OR a.id IN (SELECT value FROM json_each(?)) OR f.id IN (SELECT value FROM json_each(?)))
    ORDER BY f.sequence DESC`, [owner, track.id, JSON.stringify(track.assignmentIds ?? []), JSON.stringify(track.reportIds ?? [])])
    .map(({ id }) => String(id));

  const recent = (owner: string) => {
    const db = journal.database();
    const assignments = db.all(`SELECT id AS assignmentId,member,direction AS directionId,sent FROM lead_assignments
      WHERE owner=? AND direction IS NOT NULL ORDER BY sent DESC,rowid DESC LIMIT 40`, [owner])
      .map(({ assignmentId, member, directionId, sent }) => {
        return { assignmentId, ...memberIdentity(String(member)),
          directionId, direction: issue(owner, String(directionId)), sent };
      });
    const history = db.all(`SELECT f.id AS reportId,json_extract(f.body,'$.sessionId') AS sessionId,
      json_extract(f.body,'$.machineId') AS machineId,json_extract(f.body,'$.assignment.id') AS assignmentId,
      json_extract(f.body,'$.at') AS at,a.direction AS directionId FROM lead_facts f LEFT JOIN lead_assignments a ON ${matchingAssignment}
      WHERE f.owner=? AND json_extract(f.body,'$.source')='session' ORDER BY f.sequence DESC LIMIT 40`, [owner])
      .map(({ directionId, ...report }) => isString(directionId) ? { ...report, directionId, direction: issue(owner, directionId) } : report);
    if (!assignments.length) return history.length ? { reports: history } : {};
    return history.length ? { assignments, reports: history } : { assignments };
  };
  return { issue, resolve, reports, recent, bound };
}
