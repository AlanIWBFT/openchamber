import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { SqliteConnection } from '../message-search/sqlite.js';
import type { ControlInput } from '../openchamber-control/contracts.js';
import { OpenChamberControlError } from '../openchamber-control/error.js';
import { denied, grantChild, invalid, openBoard } from './membership.js';
import { parse, text } from './posts.js';

export type LeadOwner = { owner: string; mark: number };
const groupRow = z.object({ workGroup: z.string(), requestId: z.string(), title: z.string(), boardId: z.string().nullable(), closed: z.number().transform(Boolean) });
const groups = `SELECT rowid AS seq,id AS workGroup,request AS requestId,title,board AS boardId,ended AS closed FROM board_groups WHERE owner=? AND mark=?`;
const binding = z.object({ boardId: z.string(), memberId: z.string().nullable(), workGroup: z.string().nullable(), mark: z.number().nullable() });
const conflict = (message: string) => new OpenChamberControlError(message, 409);

function childBinding(db: SqliteConnection, { owner, mark }: LeadOwner, session: string) {
  if (db.get('SELECT 1 FROM board_reviewers WHERE session=?', [session])) return { state: 'review' } as const;
  const row = db.get(`SELECT c.board AS boardId,m.id AS memberId,g.id AS workGroup,g.mark FROM board_children c
    LEFT JOIN boards b ON b.id=c.board AND b.owner=? AND b.closed=0
    LEFT JOIN board_members m ON m.board=b.id AND m.session=c.session AND m.active=1
    LEFT JOIN board_groups g ON g.board=c.board WHERE c.session=?`, [owner, session]);
  if (!row) return { state: 'unassigned' } as const;
  const member = binding.parse(row);
  if (!member.memberId || (member.mark !== null && member.mark !== mark)) return { state: 'retired' } as const;
  return { state: 'active', boardId: member.boardId, memberId: member.memberId, workGroup: member.workGroup } as const;
}

export function groupAction(db: SqliteConnection, lead: LeadOwner, input: ControlInput) {
  const { owner, mark } = lead;
  const { requestId, title, before, sessionId } = input;
  if (sessionId !== undefined) {
    if (requestId !== undefined || title !== undefined || before !== undefined) throw invalid('Pass sessionId alone to check a direct child');
    return childBinding(db, lead, parse(text(128), sessionId));
  }
  if (requestId === undefined && title === undefined) {
    const cursor = before === undefined ? Number.MAX_SAFE_INTEGER : parse(z.int().positive(), before);
    const rows = db.all(`${groups} AND rowid<? ORDER BY rowid DESC LIMIT 21`, [owner, mark, cursor]);
    return {
      groups: rows.slice(0, 20).map(row => groupRow.parse(row)),
      ...(rows.length > 20 && { nextBefore: rows[19]?.seq }),
    };
  }
  if (before !== undefined || title === undefined || requestId === undefined) throw invalid('Pass title and requestId together to start a group');
  const key = parse(text(96), requestId);
  const name = parse(text(120), title);
  return db.transaction(() => {
    db.run(`INSERT INTO board_groups(id,owner,mark,request,title) VALUES(?,?,?,?,?) ON CONFLICT(owner,mark,request) DO NOTHING`,
      [randomUUID(), owner, mark, key, name]);
    const row = groupRow.parse(db.get(`${groups} AND request=?`, [owner, mark, key]));
    if (row.title !== name) throw conflict('This requestId already names a different task. Use a fresh requestId.');
    return row;
  });
}

export function groupForDispatch(db: SqliteConnection, lead: LeadOwner, id: string | undefined, session?: string) {
  if (session) {
    const bound = childBinding(db, lead, session);
    if (bound.state === 'active') {
      if (id !== undefined && bound.workGroup !== id) throw conflict('Start a fresh child for a different workGroup');
      return bound;
    }
    if (bound.state !== 'unassigned') throw conflict('A reviewer or retired child cannot be reassigned. Start a fresh child.');
  }
  if (!id) throw invalid('Lead ownWork requires workGroup from lead.group. For a fresh independent review use session.create with independentReview:true.');
  const row = db.get(`${groups} AND id=? AND ended=0`, [lead.owner, lead.mark, id]);
  if (!row) throw denied();
  return { state: 'join', ...groupRow.parse(row) } as const;
}

export function enroll(db: SqliteConnection, lead: LeadOwner, session: string, plan: ReturnType<typeof groupForDispatch>) {
  const { memberId, revision } = db.transaction(() => {
    const current = groupForDispatch(db, lead, plan.workGroup ?? undefined, session);
    if (plan.state === 'active' && (current.state !== 'active' || current.memberId !== plan.memberId)) throw denied();
    const board = current.boardId ?? `board_${randomUUID()}`;
    if (current.state === 'join' && !current.boardId) {
      openBoard(db, board, lead.owner, current.title);
      db.run('UPDATE board_groups SET board=? WHERE id=?', [board, current.workGroup]);
    }
    const memberId = current.state === 'active' ? current.memberId : grantChild(db, board, session).memberId;
    const row = db.get('SELECT ownerRevision FROM boards WHERE id=? AND owner=? AND closed=0', [board, lead.owner]);
    if (!row) throw denied();
    return { memberId, revision: z.int().parse(row.ownerRevision) };
  });
  return () => {
    if (!db.get(`SELECT 1 FROM board_members m JOIN boards b ON b.id=m.board
      WHERE m.id=? AND m.active=1 AND b.ownerRevision=?`, [memberId, revision])) throw denied();
  };
}
