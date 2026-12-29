import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { SqliteConnection } from '../message-search/sqlite.js';
import type { ControlInput } from '../openchamber-control/contracts.js';
import { OpenChamberControlError } from '../openchamber-control/error.js';
import { isRecord, isSafeInteger } from '../shared/object-guards.js';
import { boardActionFields } from './actions.js';
import { denied, invalid, type Member } from './membership.js';

const actions = new Map(Object.entries(boardActionFields));

export function boardFields(action: string, input: ControlInput) {
  const names = actions.get(action);
  if (!names) throw invalid('Unknown board action');
  const nested = input.board;
  if (nested !== undefined && !isRecord(nested)) throw invalid('Expected board fields');
  const fields = new Map(Object.entries(nested ?? {}));
  for (const [key, value] of Object.entries(input)) {
    if (key === 'board' || key === 'boardId' || value === undefined || !names.includes(key)) continue;
    if (fields.has(key) && !isDeepStrictEqual(value, fields.get(key))) throw invalid(`Conflicting ${key} and board.${key}`);
    fields.set(key, value);
  }
  return Object.fromEntries(fields);
}

export function lowestPostReference(fields: ReturnType<typeof boardFields>) {
  const numbers = [fields.postId, fields.threadId, fields.replyTo, fields.quote, fields.corrects].filter(isSafeInteger);
  if (numbers.length) return Math.min(...numbers);
}

export function checkPostRange(db: SqliteConnection, member: Member, postId: number) {
  if (postId > member.newest || postId < 1) return;
  if (db.get(`SELECT 1 FROM board_post_ranges WHERE session=? AND board<>? AND (newest IS NULL OR newest>=?) LIMIT 1`,
    [member.session, member.board, postId])) {
    throw new OpenChamberControlError('Specify boardId from board.list to use this post or thread number.', 400, { code: 'ambiguous_target' });
  }
}

const repeated = () => new OpenChamberControlError('This board call already ran. Check the current board before making another change.', 409);

export function recordChange(db: SqliteConnection, action: string, session: string, member: string, call?: string) {
  if (!call) return;
  if (db.get('SELECT 1 FROM board_calls WHERE session=? AND call=?', [session, call])) throw repeated();
  db.run('INSERT INTO board_calls(session,call,action,member) VALUES(?,?,?,?)', [session, call, action, member]);
}

export function bindPost(db: SqliteConnection, action: string, member: Member, call?: string) {
  if (!call) return;
  const prior = db.get('SELECT action,member,postId FROM board_calls WHERE session=? AND call=?', [member.session, call]);
  if (!prior) {
    recordChange(db, action, member.session, member.id, call);
    return;
  }
  if (prior.member !== member.id) throw denied();
  if (prior.action !== action) throw repeated();
  return z.int().positive().nullable().parse(prior.postId);
}

export function postReceipt(db: SqliteConnection, session: string, call: string) {
  const row = db.get(`SELECT p.board AS boardId,p.author AS memberId,p.postId,p.threadId
    FROM board_calls c JOIN board_members m ON m.id=c.member AND m.session=c.session
    JOIN board_posts p ON p.board=m.board AND p.author=m.id AND p.postId=c.postId
    WHERE c.session=? AND c.call=? AND c.action IN ('board.post','board.reply')`, [session, call]);
  if (row) return z.object({ boardId: z.string(), memberId: z.string(), postId: z.int().positive(), threadId: z.int().positive() }).parse(row);
}

export function targetState(db: SqliteConnection, owner: string, sessionId: string) {
  return db.get(`SELECT count(*) AS total, max(CASE WHEN m.active=1 THEN m.id END) AS active
    FROM board_members m JOIN boards b ON b.id=m.board WHERE m.session=? AND b.owner=? AND b.pool IS NULL`, [sessionId, owner]);
}

export function checkTarget(db: SqliteConnection, owner: string, sessionId: string, before: ReturnType<typeof targetState>) {
  if (!isDeepStrictEqual(targetState(db, owner, sessionId), before)) throw denied();
}
