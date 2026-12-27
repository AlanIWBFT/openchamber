import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { SqliteConnection } from '../message-search/sqlite.js';
import { OpenChamberControlError } from '../openchamber-control/error.js';
import { denied, grantChild, openBoard } from './membership.js';

type LeadOwner = { owner: string; mark: number };
type Plan = { board: string | null; epoch: string | null; memberId?: string };
const shared = z.object({ id: z.string(), board: z.string(), ended: z.number() });
const binding = z.object({ board: z.string(), memberId: z.string().nullable(), epoch: z.string().nullable(), mark: z.number().nullable() });
const retired = () => new OpenChamberControlError('A reviewer or retired child cannot be reassigned. Start a fresh child.', 409);

function destination(db: SqliteConnection, { owner, mark }: LeadOwner, session?: string): Plan {
  if (session) {
    if (db.get('SELECT 1 FROM board_reviewers WHERE session=?', [session])) throw retired();
    const row = db.get(`SELECT c.board,m.id AS memberId,g.id AS epoch,g.mark FROM board_children c
      LEFT JOIN boards b ON b.id=c.board AND b.owner=? AND b.closed=0
      LEFT JOIN board_members m ON m.board=b.id AND m.session=c.session AND m.active=1
      LEFT JOIN board_groups g ON g.board=c.board WHERE c.session=?`, [owner, session]);
    if (row) {
      const { board, memberId, epoch, mark: original } = binding.parse(row);
      if (!memberId || (original !== null && original !== mark)) throw retired();
      return { board, memberId, epoch };
    }
  }
  const row = db.get("SELECT id,board,ended FROM board_groups WHERE owner=? AND mark=? AND request=''", [owner, mark]);
  if (!row) return { board: null, epoch: `lead:${mark}:${owner}` };
  const { id, board, ended } = shared.parse(row);
  return ended ? { board: null, epoch: board } : { board, epoch: id };
}

export function planDispatch(db: SqliteConnection, lead: LeadOwner, session?: string) {
  const plan = destination(db, lead, session);
  return (id: string) => {
    const current = destination(db, lead, id);
    if (plan.epoch !== current.epoch || (plan.memberId && current.memberId !== plan.memberId)) throw denied();
    return current;
  };
}

export function enroll(db: SqliteConnection, lead: LeadOwner, session: string, check: ReturnType<typeof planDispatch>) {
  const { memberId, revision } = db.transaction(() => {
    const current = check(session);
    const board = current.board ?? `board_${randomUUID()}`;
    if (!current.board) {
      const title = 'Lead collaborators';
      openBoard(db, board, lead.owner, title);
      db.run(`INSERT INTO board_groups(id,owner,mark,request,title,board) VALUES(?,?,?,'',?,?)
        ON CONFLICT(owner,mark,request) DO UPDATE SET id=excluded.id, board=excluded.board, ended=0`,
        [current.epoch, lead.owner, lead.mark, title, board]);
    }
    const memberId = current.memberId ?? grantChild(db, board, session).memberId;
    const row = db.get('SELECT ownerRevision FROM boards WHERE id=? AND owner=? AND closed=0', [board, lead.owner]);
    if (!row) throw denied();
    return { memberId, revision: z.int().parse(row.ownerRevision) };
  });
  return () => {
    if (!db.get(`SELECT 1 FROM board_members m JOIN boards b ON b.id=m.board
      WHERE m.id=? AND m.active=1 AND b.ownerRevision=?`, [memberId, revision])) throw denied();
  };
}
