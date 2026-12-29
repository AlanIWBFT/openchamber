import { localRefs } from '../openchamber-control/local-refs.js';
import { isSafeInteger, isString } from '../shared/object-guards.js';
import type { LeadJournal } from './journal.js';
import type { LeadTrack } from './metadata.js';

const matchingAssignment = `a.owner=f.owner AND a.id=json_extract(f.body,'$.assignment.id')
  AND a.member=coalesce(json_extract(f.body,'$.machineId')||':','')||json_extract(f.body,'$.sessionId')`;

export function directionLinks(journal: LeadJournal, error: (message: string, status: number) => Error) {
  const scope = (owner: string) => ({ caller: owner, kind: 'direction', scope: owner });
  const issue = (owner: string, id: string) => localRefs(journal.database()).issue(scope(owner), id);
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
        const key = String(member);
        const colon = key.indexOf(':');
        return { assignmentId, sessionId: key.slice(colon + 1), machineId: colon < 0 ? null : key.slice(0, colon),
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
  return { issue, resolve, reports, recent };
}
