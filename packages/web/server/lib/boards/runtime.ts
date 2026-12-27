import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { SessionInfo } from '@opencode/client';
import type { SqliteConnection } from '../message-search/sqlite.js';
import { isUnderNodesRoot } from '../nodes/paths.js';
import type { ControlInput, ControlOptions } from '../openchamber-control/contracts.js';
import { createAgentToolGate } from '../openchamber-control/agent-tool-gate.js';
import { isActionDenied } from '../opencode/permission-rules.js';
import { REVIEW_AGENT } from '../opencode/review-plugin.js';
import type { SessionClient } from '../openchamber-sessions/opencode-client-contract.js';
import type { createSessionMetadataStore, SessionMetadata } from '../openchamber-sessions/session-metadata-store.js';
import { hasOrchestrator, openOrchestrator } from '../orchestrator/database.js';
import { shownId } from '../pools/names.js';
import { parseScheduledCommandPrompt } from '../scheduled-tasks/runtime.js';
import { childOwnerOf } from '../session-lineage.js';
import { leadMarkSchema } from '../session-lead/metadata.js';
import type { CreateOptions } from '../openchamber-sessions/create-session.js';
import { enroll, groupAction, groupForDispatch } from './groups.js';
import { asNonEmptyString, isRecord } from '../shared/object-guards.js';
import { isSpaceDirectory } from '../upstreams/remote-directory.js';
import { denied, grantChild, invalid, invalidateOwnership, memberships, memberSchema, openBoard, retireSession, type Member } from './membership.js';
import { handlePosts, parse, parsePost, publish, replay, text } from './posts.js';

interface Dependencies {
  dataDir: string;
  client: (directory?: string) => SessionClient;
  local: () => boolean;
  hidden: (id: string, record: SessionInfo) => boolean;
  runForSession: ReturnType<typeof createSessionMetadataStore>['runForSession'];
  readSettingsFromDiskMigrated: Parameters<typeof createAgentToolGate>[0]['readSettingsFromDiskMigrated'];
}

const current = (db: SqliteConnection, member: Member) => {
  const row = db.get(`${memberships} AND m.id=? AND b.ownerRevision=?`, [member.id, member.ownerRevision]);
  if (!row) throw denied();
  return memberSchema.parse(row);
};
const describe = ({ id, board, session, owner, pool, title, newest }: Member) =>
  ({ boardId: board, memberId: id, owner: session === owner, title, newest, ...(pool && { squadId: shownId(pool) }) });
const page = z.strictObject({ after: text(128).optional() });
const child = z.strictObject({ sessionId: text(128) });
const leadMark = (metadata?: SessionMetadata) => {
  const link = metadata?.openchamber;
  return isRecord(link) && link.lead ? leadMarkSchema.safeParse(link.lead).data : undefined;
};

function summary(db: SqliteConnection, member: Member) {
  const { board, id } = member;
  const pending = db.all(`SELECT p.postId,p.threadId,p.title,substr(p.body,1,72) AS preview,n.mention
    FROM board_pending n JOIN board_posts p ON p.board=? AND p.postId=n.postId
    WHERE n.member=? ORDER BY n.postId LIMIT 3`, [board, id]);
  const topics = db.all(`SELECT p.threadId,p.postId,p.channel,p.title FROM board_topics t
    JOIN board_posts p ON p.board=t.board AND p.postId=t.latest
    WHERE t.board=? ORDER BY t.latest DESC LIMIT 3`, [board]);
  return { ...describe(member), topics: topics.filter(topic => !pending.some(post => post.postId === topic.postId)), pending };
}

export function createBoards(dependencies: Dependencies) {
  const { dataDir, client, local, hidden } = dependencies;
  const gate = createAgentToolGate(dependencies);
  let connection: SqliteConnection | undefined;
  const open = () => connection ??= openOrchestrator(dataDir);
  const exists = () => connection || hasOrchestrator(dataDir);
  const retire = (session: string, deleted = false) => {
    if (exists()) retireSession(open(), session, deleted);
  };

  async function live(session: string, requestedAgent?: string, known?: SessionInfo) {
    if (!local()) throw denied();
    const record = known ?? await client().session.get({ sessionID: session });
    const meta = record.metadata?.openchamber;
    const link = isRecord(meta) ? meta : {};
    const directory = record.location.directory;
    const agentID = requestedAgent ?? record.agent;
    if (record.id !== session || record.parentID || record.time?.archived || hidden(session, record) || !directory || isSpaceDirectory(directory) || isUnderNodesRoot(directory) ||
        link.remoteOwner || link.movedTo || agentID === REVIEW_AGENT || record.agent === REVIEW_AGENT) throw denied();
    const agents = client(directory).agent;
    const agent = agentID ? (await agents.get({ agentID })).data : (await agents.list()).data[0];
    if (!agent || isActionDenied([...agent.permissions, ...(record.permissions ?? [])], 'openchamber')) throw denied();
    return { record, link };
  }

  type Identity = Awaited<ReturnType<typeof live>>;
  function isPrimary({ link }: Identity) {
    return link.kind !== 'workflow-agent' && link.kind !== 'operator-child' && !link.forkPending && !link.parentID;
  }
  async function primary(session: string, known?: SessionInfo) {
    const identity = await live(session, undefined, known);
    if (!isPrimary(identity)) throw denied();
    return leadMark(identity.record.metadata);
  }
  function direct({ record, link }: Identity, owner: string, pending = false) {
    const relation = childOwnerOf(record);
    return record.id !== owner && relation?.kind === 'local' && relation.sessionId === owner && Boolean(link.forkPending) === pending;
  }
  function matches(identity: Identity, member: Member, fence: string | undefined) {
    const { session, owner, pool } = member;
    if ((fence ?? null) !== member.fence) return false;
    if (session === owner) return isPrimary(identity);
    if (!pool) return direct(identity, owner);
    const { link } = identity;
    return Boolean(fence) && link.kind === 'workflow-agent' && link.parentID === owner && link.poolId === pool && link.poolFence === fence;
  }
  async function check(member: Member, fence?: string) {
    if (!matches(await live(member.session), member, fence)) throw denied();
  }
  async function authorize(member: Member, fence?: string) {
    await Promise.all([gate.assertOn('board.list'), check(member, fence),
      ...(member.owner !== member.session ? [primary(member.owner)] : [])]);
    return current(open(), member);
  }
  async function list(session: string, after: string, limit: number, fence?: string, agent?: string) {
    const rows = open().all(`SELECT * FROM (${memberships} AND m.session=? AND m.board>? AND b.owner=m.session ORDER BY m.board LIMIT ?)
      UNION ALL ${memberships} AND m.session=? AND b.owner<>m.session ORDER BY board`, [session, after, limit, session]);
    if (!rows.length && agent !== undefined) return [];
    const [identity] = await Promise.all([live(session, agent), gate.assertOn('board.list')]);
    const mine = rows.map(row => memberSchema.parse(row)).filter(m => matches(identity, m, agent === undefined ? fence : m.fence ?? undefined));
    const first = mine[0];
    if (!first && fence) throw denied();
    if (first && first.owner !== session) {
      await primary(first.owner);
      if (first.board <= after) return [];
    }
    return mine;
  }
  async function owned(session: string, board: string) {
    const row = open().get(`${memberships} AND m.board=? AND m.session=? AND b.owner=? AND b.pool IS NULL
      AND NOT EXISTS(SELECT 1 FROM board_groups WHERE board=b.id)`, [board, session, session]);
    if (!row) throw denied();
    return authorize(memberSchema.parse(row));
  }
  async function grant(member: Member, sessionId: string, pending: boolean) {
    return dependencies.runForSession(sessionId, async () => {
      const [identity, lead] = await Promise.all([live(sessionId), primary(member.owner), gate.assertOn('board.grant')]);
      if (lead || !direct(identity, member.owner, pending)) throw denied();
      return open().transaction(() => {
        const { board } = current(open(), member);
        if (open().get('SELECT 1 FROM board_groups WHERE board=?', [board])) throw denied();
        return grantChild(open(), board, sessionId);
      });
    });
  }
  async function leadOwner(owner: string, known?: SessionInfo) {
    const [lead] = await Promise.all([primary(owner, known), gate.assertOn('board.list')]);
    if (!lead) throw denied();
    return { owner, mark: lead.at };
  }
  async function dispatch(action: string, input: ControlInput, options: ControlOptions, owned = true): Promise<CreateOptions | undefined> {
    const owner = options.contextSessionId;
    const specified = input.workGroup !== undefined || input.independentReview !== undefined;
    const caller = owner && owned && !options.hubCaller && local() ? await client().session.get({ sessionID: owner }) : undefined;
    if (!owner || !caller || !leadMark(caller.metadata)) {
      if (specified) throw denied();
      return;
    }
    if (!options.boardToolAuthorized || options.startedByExtension || options.contextPoolFence || input.boardId !== undefined) throw denied();
    const lead = await leadOwner(owner, caller);
    if (parseScheduledCommandPrompt(asNonEmptyString(input.prompt) ?? undefined)) throw invalid('Use a plain task description for Lead work. A slash command can switch agents.');
    if (input.independentReview !== undefined) {
      if (input.independentReview !== true || input.workGroup !== undefined || action !== 'session.create' || !asNonEmptyString(input.prompt)) {
        throw invalid('independentReview:true requires a fresh ownWork create with a prompt and no workGroup');
      }
      return { beforePrompt: id => dependencies.runForSession(id, async () => {
        const record = await client().session.get({ sessionID: id });
        const relation = childOwnerOf(record);
        if (record.id !== id || relation?.kind !== 'local' || relation.sessionId !== owner || (await leadOwner(owner)).mark !== lead.mark) throw denied();
        open().transaction(() => {
          if (open().get('SELECT 1 FROM board_children WHERE session=?', [id])) throw denied();
          open().run('INSERT INTO board_reviewers VALUES(?)', [id]);
        });
      }) };
    }
    const workGroup = input.workGroup === undefined ? undefined : parse(z.uuid(), input.workGroup);
    const target = action === 'session.send' ? asNonEmptyString(input.sessionId) : null;
    const plan = groupForDispatch(open(), lead, workGroup, target ?? undefined);
    const verify = async (id: string, pending: boolean, agent?: string) => {
      const [identity, currentLead] = await Promise.all([live(id, agent), leadOwner(owner)]);
      if (currentLead.mark !== lead.mark || !direct(identity, owner, pending)) throw denied();
    };
    return {
      ...(target && {
        selectForSend: (agent, apply) => dependencies.runForSession(target, async () => {
          await verify(target, false, agent);
          groupForDispatch(open(), lead, workGroup, target);
          await apply();
        }),
      }),
      grantBoard: id => dependencies.runForSession(id, async () => {
        await verify(id, action === 'session.fork');
        return { owner, check: enroll(open(), lead, id, plan), refresh: () => verify(id, false) };
      }),
    };
  }
  async function prepare(action: string, input: ControlInput, options: ControlOptions) {
    const caller = options.contextSessionId;
    if (!caller || options.hubCaller || options.startedByExtension || !options.boardToolAuthorized || !local()) throw denied();
    if (action === 'lead.group') {
      if (input.target !== undefined || options.contextPoolFence || input.boardId !== undefined) throw denied();
      const lead = await leadOwner(caller);
      if (input.sessionId !== undefined && !direct(await live(parse(text(128), input.sessionId)), caller)) throw denied();
      return { result: groupAction(open(), lead, input) };
    }
    if (input.workGroup !== undefined || input.independentReview !== undefined) {
      if (input.boardId !== undefined || !(action === 'session.send' || (input.ownWork === true && (action === 'session.create' || action === 'session.fork')))) throw denied();
      if (input.target !== undefined && !z.strictObject({ kind: z.enum(['local', 'auto']) }).safeParse(input.target).success) throw denied();
      if (input.independentReview !== undefined && isRecord(input.target) && input.target.kind === 'auto') throw invalid('Start independent reviews locally');
      return {};
    }
    if (action.startsWith('board.')) {
      if (input.target !== undefined) throw denied();
      return { result: await execute(caller, action, input, options.contextPoolFence) };
    }
    if (action === 'squad.create' || action === 'squad.configure') {
      if (input.target !== undefined || input.boardId !== undefined) throw denied();
      await Promise.all([primary(caller), gate.assertOn(action)]);
      return {};
    }
    if (input.ownWork !== true || (action !== 'session.create' && action !== 'session.fork') ||
        (input.target !== undefined && !z.strictObject({ kind: z.literal('local') }).safeParse(input.target).success)) throw denied();
    if (parseScheduledCommandPrompt(asNonEmptyString(input.prompt) ?? undefined)) {
      throw invalid('A slash command can switch agents or start a subagent. With boardId, use a plain task description such as "Inspect /repo/src".');
    }
    const member = await owned(caller, parse(text(128), input.boardId));
    return { grantBoard: async (id: string) => { await grant(member, id, action === 'session.fork'); } };
  }

  async function execute(session: string, action: string, input: ControlInput, fence?: string) {
    const db = open();
    if (action === 'board.create') {
      if (input.boardId !== undefined || fence) throw denied();
      const { title } = parse(z.strictObject({ title: text(120) }), input.board);
      const [lead] = await Promise.all([primary(session), gate.assertOn(action)]);
      if (lead) throw invalid('Use lead.group to start collaborative work');
      const boardId = `board_${randomUUID()}`;
      db.transaction(() => openBoard(db, boardId, session, title));
      return { boardId };
    }
    if (action === 'board.list') {
      const { after = '' } = parse(page, input.board);
      const mine = await list(session, after, 21, fence);
      const boards = mine.slice(0, 20).map(m => describe(current(db, m)));
      return { boards, ...(mine.length > 20 && { after: boards.at(-1)?.boardId }) };
    }
    const board = parse(text(128), input.boardId);
    const row = db.get(`${memberships} AND m.board=? AND m.session=?`, [board, session]);
    if (!row) throw denied();
    const member = await authorize(memberSchema.parse(row), fence);
    if (action === 'board.grant' || action === 'board.revoke') {
      const { sessionId } = parse(child, input.board);
      if (session !== member.owner || member.pool || sessionId === session) throw denied();
      if (action === 'board.grant') return grant(member, sessionId, false);
      db.run('UPDATE board_members SET active=0 WHERE board=? AND session=? AND active=1', [board, sessionId]);
      return { revoked: true };
    }
    if (action === 'board.close') {
      parse(z.strictObject({}), input.board);
      if (session !== member.owner) throw denied();
      db.run('UPDATE boards SET closed=1 WHERE id=?', [board]);
      return { closed: true };
    }
    if (action === 'board.members') {
      const { after = '' } = parse(page, input.board);
      const members = db.all(`SELECT id AS memberId,session AS sessionId,task,attempt FROM board_members
        WHERE board=? AND active=1 AND id>? ORDER BY id LIMIT 21`, [board, after]);
      const more = members.length > 20;
      if (more) members.pop();
      return { members, ...(more && { after: members.at(-1)?.memberId }) };
    }
    if (action === 'board.post' || action === 'board.reply') {
      const post = parsePost(action, input.board);
      const old = replay(db, member, post);
      if (old) return old;
      await Promise.all(post.mentions.map(async id => {
        const recipient = db.get(`${memberships} AND m.id=? AND m.board=?`, [id, board]);
        if (!recipient) throw denied();
        const target = memberSchema.parse(recipient);
        await check(target, target.fence ?? undefined);
      }));
      return db.transaction(() => publish(db, current(db, member), post));
    }
    return db.transaction(() => handlePosts(db, current(db, member), action, input.board));
  }

  async function context(session: string, agent: string) {
    if (!local() || !exists()) return;
    const db = open();
    const mine = await list(session, '', 4, undefined, agent);
    const first = mine[0];
    if (!first) return;
    return db.transaction(() => {
      const boards = mine.slice(0, 3).map(m => summary(db, current(db, m)));
      return { boards, more: mine.length > boards.length, worker: Boolean(first.fence) };
    });
  }
  function changed(session: string, before: SessionMetadata | undefined, after: SessionMetadata) {
    const previous = childOwnerOf({ metadata: before });
    const next = childOwnerOf({ metadata: after });
    if (previous?.kind === next?.kind && previous?.sessionId === next?.sessionId && leadMark(before)?.at === leadMark(after)?.at) return;
    if (exists()) invalidateOwnership(open(), session, previous?.kind === 'local' ? previous.sessionId : undefined);
  }
  return { context, prepare, dispatch, retire, changed, close() { connection?.close(); connection = undefined; } };
}

export type Boards = ReturnType<typeof createBoards>;

export function usesBoard(action: string, input: ControlInput) {
  return action.startsWith('board.') || action === 'lead.group' || input.boardId !== undefined || input.workGroup !== undefined || input.independentReview !== undefined ||
    ((action === 'squad.create' || action === 'squad.configure') && isRecord(input.squad) && input.squad.board !== undefined);
}
