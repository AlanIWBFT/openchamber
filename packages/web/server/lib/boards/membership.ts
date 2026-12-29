import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { SqliteConnection } from '../message-search/sqlite.js';
import { OpenChamberControlError } from '../openchamber-control/error.js';
import type { Pool } from '../pools/contracts.js';

export const denied = () => new OpenChamberControlError('Board access requires an active local membership', 403);
export const invalid = (message: string) => new OpenChamberControlError(message, 400);
export const memberSchema = z.object({
  id: z.string(), session: z.string(), board: z.string(), owner: z.string(), pool: z.string().nullable(), fence: z.string().nullable(),
  task: z.string().nullable(), attempt: z.number().nullable(), title: z.string(), newest: z.number(), ownerRevision: z.number(), mark: z.number().nullable(),
});
export type Member = z.infer<typeof memberSchema>;
export const memberships = `SELECT m.*,b.owner,b.pool,b.title,b.newest,b.ownerRevision,g.mark FROM board_members m JOIN boards b ON b.id=m.board
  LEFT JOIN board_groups g ON g.board=b.id WHERE m.active=1 AND b.closed=0 AND (g.ended IS NULL OR g.ended=0)
  AND NOT EXISTS(SELECT 1 FROM board_reviewers WHERE session=m.session)`;

type SessionBinding = { boardId: string; memberId: string; owner: string; mark?: number } | null | 'retired';

export function childBinding(db: SqliteConnection, session: string): SessionBinding {
  const row = db.get(`${memberships} AND m.session=? AND m.session<>b.owner AND b.pool IS NULL
    AND EXISTS(SELECT 1 FROM board_children WHERE session=m.session AND board=m.board)`, [session]);
  if (row) {
    const { board, id, owner, mark } = memberSchema.parse(row);
    return { boardId: board, memberId: id, owner, ...(mark !== null && { mark }) };
  }
  const previous = db.get(`SELECT 1 FROM board_children WHERE session=?
    UNION ALL SELECT 1 FROM board_reviewers WHERE session=?
    UNION ALL SELECT 1 FROM board_members WHERE session=? AND fence IS NOT NULL LIMIT 1`, [session, session, session]);
  return previous ? 'retired' : null;
}

export function openBoard(db: SqliteConnection, board: string, owner: string, title: string, pool: string | null = null) {
  db.run('INSERT INTO boards(id,owner,title,pool) VALUES(?,?,?,?)', [board, owner, title, pool]);
  db.run('INSERT INTO board_members(id,board,session) VALUES(?,?,?)', [randomUUID(), board, owner]);
  db.run('INSERT INTO board_channels VALUES(?,?,?)', [board, 'general', 'Questions, findings and corrections']);
}

export function grantChild(db: SqliteConnection, board: string, session: string) {
  if (db.get('SELECT 1 FROM board_reviewers WHERE session=?', [session])) throw denied();
  db.run('INSERT OR IGNORE INTO board_children VALUES(?,?)', [session, board]);
  if (!db.get('SELECT 1 FROM board_children WHERE session=? AND board=?', [session, board])) throw invalid('Start a fresh child for a different board');
  const existing = db.get('SELECT id FROM board_members WHERE board=? AND session=? AND active=1', [board, session]);
  if (existing) return { memberId: z.string().parse(existing.id) };
  const memberId = randomUUID();
  db.run('INSERT INTO board_members(id,board,session) VALUES(?,?,?)', [memberId, board, session]);
  return { memberId };
}

export function invalidateOwnership(db: SqliteConnection, session: string, previousOwner?: string) {
  db.transaction(() => {
    db.run('UPDATE boards SET ownerRevision=ownerRevision+1 WHERE owner=? AND closed=0', [session]);
    if (previousOwner && previousOwner !== session) {
      db.run(`UPDATE board_members SET active=0 WHERE active=1 AND session=? AND board IN
        (SELECT id FROM boards WHERE owner=? AND pool IS NULL)`, [session, previousOwner]);
    }
  });
}

export function syncSquadBoard(db: SqliteConnection, pool: Pool) {
  const board = pool.boardId;
  if (!board) return;
  const previous = db.get('SELECT closed FROM boards WHERE id=?', [board]);
  if (previous?.closed) return;
  if (!previous) {
    if (db.get("SELECT 1 FROM pools WHERE id=? AND json_extract(body,'$.boardId') IS NOT NULL", [pool.poolId])) return;
    openBoard(db, board, pool.owner, (pool.title || pool.goal).slice(0, 120), pool.poolId);
  }
  if (pool.closedAt || pool.state === 'stopping' || pool.state === 'stopped') {
    db.run('UPDATE boards SET closed=1 WHERE id=?', [board]);
    return;
  }
  const active = new Set<string>();
  for (const item of pool.tasks) {
    const claim = item.attempt;
    if (item.state !== 'running' || !claim?.sessionId || claim.placed || claim.delivered || claim.report ||
        item.verifies || item.legacyVerify || item.replyTo) continue;
    active.add(claim.fence);
  }
  for (const member of db.all('SELECT id,fence FROM board_members WHERE board=? AND active=1 AND fence IS NOT NULL', [board])) {
    if (!active.has(String(member.fence))) db.run('UPDATE board_members SET active=0 WHERE id=?', [z.string().parse(member.id)]);
  }
  for (const item of pool.tasks) {
    const claim = item.attempt;
    if (!claim?.sessionId || !active.has(claim.fence)) continue;
    db.run(`INSERT INTO board_members(id,board,session,task,attempt,fence) VALUES(?,?,?,?,?,?)
      ON CONFLICT(board,fence) DO NOTHING`, [randomUUID(), board, claim.sessionId, item.key, item.attempts, claim.fence]);
  }
}

export function retireSession(db: SqliteConnection, session: string, deleted: boolean) {
  db.transaction(() => {
    db.run('UPDATE board_members SET active=0 WHERE active=1 AND session=?', [session]);
    db.run('UPDATE boards SET closed=1 WHERE owner=? AND closed=0', [session]);
    db.run('UPDATE board_groups SET ended=1 WHERE owner=? AND ended=0', [session]);
    if (deleted) {
      db.run('DELETE FROM board_groups WHERE owner=?', [session]);
      db.run('DELETE FROM board_reviewers WHERE session=?', [session]);
      db.run('DELETE FROM board_children WHERE session=?', [session]);
      db.run('DELETE FROM boards WHERE owner=?', [session]);
    }
  });
}
