import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { SqliteConnection } from '../message-search/sqlite.js';
import type { ControlInput } from '../openchamber-control/contracts.js';
import { localRefs } from '../openchamber-control/local-refs.js';
import { OpenChamberControlError } from '../openchamber-control/error.js';
import { isSafeInteger, isString } from '../shared/object-guards.js';
import { denied, invalid, type Member } from './membership.js';

export const text = (limit: number) => z.string().min(1).max(limit).refine(s => s.trim() && !s.includes('\0') && !/[\uD800-\uDFFF]/u.test(s));
const channel = text(48);
const id = z.int().positive();
const reference = z.union([id, z.uuid()]);
const offset = z.int().nonnegative().default(0);
const write = z.strictObject({
  requestId: text(96).optional(), body: text(32_768), mentions: z.array(reference).max(16).default([]),
  quote: id.optional(), corrects: id.optional(),
});
const topic = write.extend({ channel: channel.default('general'), title: text(120) });
const reply = write.extend({ replyTo: id });
const scope = z.union([z.strictObject({ channel }), z.strictObject({ threadId: id })]);
const browse = z.strictObject({
  channel: channel.optional(), author: reference.optional(), query: text(120).optional(),
  before: id.optional(), snapshot: z.int().nonnegative().optional(), limit: z.int().min(1).max(25).default(10),
});
const read = z.union([z.strictObject({ postId: id, offset }), z.strictObject({ threadId: id, after: offset, limit: z.int().min(1).max(5).default(3) })]);
const describe = z.strictObject({ channel, description: text(320) });
const inbox = z.strictObject({ ack: reference.optional() });
const fields = `p.postId,p.threadId,p.channel,p.title,p.author,m.session AS sessionId,m.task,m.attempt,p.createdAt,p.replyTo,p.quote,p.corrects`;
const posts = 'board_posts p JOIN board_members m ON m.id=p.author';
const preview = `${fields},substr(p.body,1,160) AS preview`;
const targetOf = (value: { threadId: number } | { channel: string }) => 'threadId' in value ? `t:${value.threadId}` : `c:${value.channel}`;

export function parse<T extends z.ZodType>(schema: T, raw: ControlInput['board']): z.output<T> {
  const result = schema.safeParse(raw ?? {});
  if (!result.success) {
    const issue = result.error.issues[0];
    throw invalid(`Invalid board.${issue?.path.join('.') || 'input'}: ${issue?.message}`);
  }
  return result.data;
}

const memberScope = (member: Member) => ({ caller: member.session, kind: 'boardMember', scope: member.id });
export function memberRef(db: SqliteConnection, member: Member, target: string) {
  return localRefs(db).issue(memberScope(member), target);
}

function memberId(db: SqliteConnection, member: Member, ref: number | string) {
  if (isString(ref)) return ref;
  const target = localRefs(db).resolve(memberScope(member), ref);
  if (!target) throw invalid('Unknown member number. Use board.members for this board.');
  return target;
}

export function parsePost(db: SqliteConnection, member: Member, action: string, raw: ControlInput['board'], call?: string) {
  const input = action === 'board.post' ? parse(topic, raw) : parse(reply, raw);
  if (!input.requestId && !call) throw invalid('Posting requires a managed call or an explicit requestId');
  const requestId = input.requestId ?? `openchamber:board:managed-operation:${call}`;
  const mentions = [...new Set(input.mentions.map(ref => memberId(db, member, ref)))].sort();
  return { ...input, requestId, mentions };
}
type Post = ReturnType<typeof parsePost>;

export function replay(db: SqliteConnection, member: Member, post: Post) {
  const old = db.get('SELECT * FROM board_posts WHERE author=? AND requestId=?', [member.id, post.requestId]);
  if (!old) return;
  if (old.body !== post.body || old.mentions !== JSON.stringify(post.mentions) || old.quote !== (post.quote ?? null) ||
      old.corrects !== (post.corrects ?? null) || ('replyTo' in post ? old.replyTo !== post.replyTo : old.replyTo || old.channel !== post.channel || old.title !== post.title)) {
    throw new OpenChamberControlError('This requestId already identifies another post', 409);
  }
  return { postId: id.parse(old.postId), threadId: id.parse(old.threadId) };
}

function findPost(db: SqliteConnection, board: string, postId: number) {
  const found = db.get('SELECT threadId,title,channel FROM board_posts WHERE board=? AND postId=?', [board, postId]);
  if (!found) throw invalid('Post not found on this board');
  return found;
}

export function publish(db: SqliteConnection, member: Member, post: Post) {
  const old = replay(db, member, post);
  if (old) return old;
  const { board } = member;
  const parent = 'replyTo' in post ? findPost(db, board, post.replyTo) : null;
  if (post.quote) findPost(db, board, post.quote);
  if (post.corrects) findPost(db, board, post.corrects);
  const source = parent ?? post;
  if (!('channel' in source) || !db.get('SELECT 1 FROM board_channels WHERE board=? AND channel=?', [board, source.channel])) throw invalid('Unknown channel');
  const postId = member.newest + 1;
  const threadId = parent ? Number(parent.threadId) : postId;
  db.run('UPDATE boards SET newest=? WHERE id=?', [postId, board]);
  db.run('INSERT INTO board_posts VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [board, postId, threadId, source.channel, source.title, member.id, Date.now(), post.body, 'replyTo' in post ? post.replyTo : null,
      post.quote ?? null, post.corrects ?? null, post.requestId, JSON.stringify(post.mentions)]);
  db.run('INSERT INTO board_topics VALUES(?,?,?) ON CONFLICT(board,threadId) DO UPDATE SET latest=excluded.latest', [board, threadId, postId]);
  db.run('INSERT OR IGNORE INTO board_subscriptions VALUES(?,?,1)', [member.id, targetOf({ threadId })]);
  const target = parent ? targetOf({ threadId }) : targetOf({ channel: String(source.channel) });
  for (const mention of post.mentions) {
    if (!db.get('SELECT 1 FROM board_members WHERE board=? AND id=? AND active=1', [board, mention])) throw denied();
  }
  db.run(`INSERT INTO board_pending(member,postId,mention)
    SELECT m.id,?,m.id IN (SELECT value FROM json_each(?)) FROM board_members m
    LEFT JOIN board_subscriptions s ON s.member=m.id AND s.target=?
    WHERE m.board=? AND m.active=1 AND m.id<>? AND (s.enabled=1 OR m.id IN (SELECT value FROM json_each(?)))`,
  [postId, JSON.stringify(post.mentions), target, board, member.id, JSON.stringify(post.mentions)]);
  return { postId, threadId };
}

function page(db: SqliteConnection, member: Member, input: z.infer<typeof browse>, topics: boolean) {
  const snapshot = Math.min(input.snapshot ?? member.newest, member.newest);
  const before = Math.min(input.before ?? snapshot + 1, snapshot + 1);
  const query = input.query ?? '';
  const author = input.author === undefined ? null : memberId(db, member, input.author);
  const rows = db.all(`SELECT ${preview},r.author AS starter,r.createdAt AS startedAt,
      (SELECT enabled FROM board_subscriptions WHERE member=? AND target='t:'||p.threadId) AS following
    FROM ${posts} JOIN board_posts r ON r.board=p.board AND r.postId=p.threadId
    WHERE p.board=? AND p.postId<? AND (? IS NULL OR p.channel=?)
      AND (? IS NULL OR ${topics ? 'r' : 'p'}.author=?)
      AND (instr(lower(p.title),lower(?)) OR instr(lower(${topics ? 'r' : 'p'}.body),lower(?)))
      ${topics ? 'AND p.postId=(SELECT max(postId) FROM board_posts WHERE board=p.board AND threadId=p.threadId AND postId<=?)' : ''}
    ORDER BY p.postId DESC LIMIT ?`, [member.id, member.board, before, input.channel ?? null, input.channel ?? null,
    author, author, query, query, ...(topics ? [snapshot] : []), input.limit + 1]);
  const more = rows.length > input.limit;
  if (more) rows.pop();
  return { posts: rows, snapshot, ...(more && { before: rows.at(-1)?.postId }) };
}

function readPage(db: SqliteConnection, board: string, input: z.infer<typeof read>) {
  const single = 'postId' in input;
  const start = single ? input.offset : 0;
  const size = single ? 4096 : 1200;
  const rows = db.all(`SELECT ${fields},substr(p.body,?,?) AS body,length(p.body) AS length,p.mentions FROM ${posts}
    WHERE p.board=? AND ${single ? 'p.postId=?' : 'p.threadId=? AND p.postId>?'} ORDER BY p.postId LIMIT ?`,
  [start + 1, size, board, ...(single ? [input.postId, 1] : [input.threadId, input.after, input.limit + 1])]);
  if (!rows.length && (single || !input.after)) throw invalid('Unknown post or thread');
  const more = !single && rows.length > input.limit;
  if (more) rows.pop();
  return { posts: rows.map(row => ({ ...row, mentions: JSON.parse(String(row.mentions)),
    ...(Number(row.length) > start + size && { nextOffset: start + size }) })), ...(more && { after: rows.at(-1)?.postId }) };
}

function notices(db: SqliteConnection, member: Member, { ack }: z.infer<typeof inbox>) {
  const scope = { caller: member.session, kind: 'boardBatch', scope: member.id };
  const refs = localRefs(db);
  const confirmed = isSafeInteger(ack) ? refs.resolve(scope, ack) : ack;
  if (ack && !confirmed) throw invalid('Unknown batch. Read board.inbox before confirming.');
  if (confirmed) db.run('DELETE FROM board_pending WHERE member=? AND batch=?', [member.id, confirmed]);
  let batchId = db.get('SELECT batch FROM board_pending WHERE member=? ORDER BY postId LIMIT 1', [member.id])?.batch;
  if (batchId === undefined) return { notices: [], batch: null, batchId: null };
  if (!batchId) {
    batchId = randomUUID();
    db.run(`UPDATE board_pending SET batch=? WHERE member=? AND postId IN
      (SELECT postId FROM board_pending WHERE member=? ORDER BY postId LIMIT 8)`, [batchId, member.id, member.id]);
  }
  const batch = refs.issue(scope, z.uuid().parse(batchId));
  return { batchId, batch, notices: db.all(`SELECT ${preview},n.mention FROM board_pending n JOIN ${posts}
    WHERE n.member=? AND n.batch=? AND p.board=? AND p.postId=n.postId ORDER BY p.postId`, [member.id, batchId, member.board]) };
}

export function handlePosts(db: SqliteConnection, member: Member, action: string, raw: ControlInput['board']) {
  const { board } = member;
  switch (action) {
    case 'board.channel': {
      if (member.session !== member.owner) throw denied();
      const input = parse(describe, raw);
      if (!db.get('SELECT 1 FROM board_channels WHERE board=? AND channel=?', [board, input.channel]) &&
          Number(db.get('SELECT count(*) AS total FROM board_channels WHERE board=?', [board])?.total) >= 32) throw invalid('Channel limit reached');
      db.run('INSERT OR REPLACE INTO board_channels VALUES(?,?,?)', [board, input.channel, input.description]);
      return input;
    }
    case 'board.channels':
      parse(z.strictObject({}), raw);
      return { channels: db.all(`SELECT channel,description,coalesce(enabled,0) AS following FROM board_channels
        LEFT JOIN board_subscriptions ON member=? AND target='c:'||channel WHERE board=? ORDER BY channel`, [member.id, board]) };
    case 'board.topics':
    case 'board.search': return page(db, member, parse(browse, raw), action === 'board.topics');
    case 'board.read': return readPage(db, board, parse(read, raw));
    case 'board.inbox': return notices(db, member, parse(inbox, raw));
    case 'board.subscribe':
    case 'board.unsubscribe': {
      const input = parse(scope, raw);
      if ('threadId' in input ? findPost(db, board, input.threadId).threadId !== input.threadId :
        !db.get('SELECT 1 FROM board_channels WHERE board=? AND channel=?', [board, input.channel])) throw invalid('Unknown channel or thread');
      const enabled = action === 'board.subscribe';
      const target = targetOf(input);
      db.run('INSERT OR REPLACE INTO board_subscriptions VALUES(?,?,?)', [member.id, target, Number(enabled)]);
      return { ...input, enabled };
    }
    default: throw invalid('Unknown board action');
  }
}
