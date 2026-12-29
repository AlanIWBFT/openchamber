import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { SessionInfo } from '@opencode/client';
import type { SqliteConnection } from '../message-search/sqlite.js';
import { isUnderNodesRoot } from '../nodes/paths.js';
import type { ControlInput, ControlOptions } from '../openchamber-control/contracts.js';
import { createAgentToolGate } from '../openchamber-control/agent-tool-gate.js';
import { OpenChamberControlError } from '../openchamber-control/error.js';
import { operationRequestId } from '../openchamber-control/operation-identity.js';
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
import { enroll, planDispatch } from './groups.js';
import { asNonEmptyString, isRecord } from '../shared/object-guards.js';
import { isSpaceDirectory } from '../upstreams/remote-directory.js';
import { childBinding, denied, grantChild, invalid, invalidateOwnership, memberships, memberSchema, openBoard, retireSession, type Member } from './membership.js';
import { handlePosts, memberRef, parse, parsePost, publish, replay, text } from './posts.js';
import { bindPost, boardFields, checkPostCall, checkPostRange, checkTarget, lowestPostReference, postReceipt, recordChange, targetState, type CompletedPost } from './calls.js';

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
const operationRead = z.strictObject({ fromOperation: z.int().positive(), offset: z.int().nonnegative().optional() });
const child = z.strictObject({ sessionId: text(128) });
const ambiguous = () => new OpenChamberControlError('Several boards are available. Choose a boardId from board.list.', 400, { code: 'ambiguous_target' });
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
  const sessionBinding = (session: string) => exists() ? childBinding(open(), session) : null;
  const isIndependentReviewer = (session: string) => Boolean(exists() && open().get(`SELECT 1 FROM board_reviewers WHERE session=?
    AND NOT EXISTS(SELECT 1 FROM board_children WHERE session=?)
    AND NOT EXISTS(SELECT 1 FROM board_post_ranges WHERE session=?)`, [session, session, session]));
  const receiptReads = new Set<Set<string>>();
  const watchReceiptAccess = (sessions: readonly string[]) => {
    const unchanged = new Set(sessions);
    receiptReads.add(unchanged);
    return { unchanged, close: () => receiptReads.delete(unchanged) };
  };
  const invalidateReads = (session: string) => {
    for (const unchanged of receiptReads) unchanged.delete(session);
  };
  const retire = (session: string, deleted = false) => {
    invalidateReads(session);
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
    if (session === owner) return isPrimary(identity) && (member.mark === null || member.mark === leadMark(identity.record.metadata)?.at);
    if (!pool) return direct(identity, owner);
    const { link } = identity;
    return Boolean(fence) && link.kind === 'workflow-agent' && link.parentID === owner && link.poolId === pool && link.poolFence === fence;
  }
  async function check(member: Member, fence?: string) {
    if (!matches(await live(member.session), member, fence)) throw denied();
  }
  async function authorize(member: Member, fence?: string) {
    const [, , lead] = await Promise.all([gate.assertOn('board.list'), check(member, fence),
      member.owner !== member.session ? primary(member.owner) : undefined]);
    if (member.owner !== member.session && member.mark !== null && member.mark !== lead?.at) throw denied();
    return current(open(), member);
  }
  async function list(session: string, after: string, limit: number, fence?: string, agent?: string) {
    const db = open();
    const owned = `${memberships} AND m.session=? AND m.board>? AND b.owner=m.session`;
    const rows = db.all(`SELECT * FROM (${owned} AND g.mark IS NULL ORDER BY m.board LIMIT ?)
      UNION ALL ${owned} AND g.mark IS NOT NULL
      UNION ALL ${memberships} AND m.session=? AND b.owner<>m.session ORDER BY board`, [session, after, limit, session, after, session]);
    if (!rows.length && agent !== undefined) return { mine: [] };
    const [identity] = await Promise.all([live(session, agent), gate.assertOn('board.list')]);
    const mark = leadMark(identity.record.metadata)?.at;
    const mine = rows.map(row => memberSchema.parse(row)).filter(m => matches(identity, m, agent === undefined ? fence : m.fence ?? undefined)).slice(0, limit);
    const first = mine[0];
    if (!first && fence) throw denied();
    if (first && first.owner !== session) {
      const lead = await primary(first.owner);
      if (first.board <= after || (first.mark !== null && first.mark !== lead?.at)) return { mine: [] };
    }
    return { mine, mark };
  }
  async function select(session: string, boardId: ControlInput['boardId'], fence?: string, postId?: number) {
    const db = open();
    if (boardId !== undefined) {
      const row = db.get(`${memberships} AND m.board=? AND m.session=?`, [parse(text(128), boardId), session]);
      if (!row) throw denied();
      const member = await authorize(memberSchema.parse(row), fence);
      return () => current(db, member);
    }
    const { mine, mark } = await list(session, '', 2, fence);
    const member = mine[0];
    if (!member) throw denied();
    if (mine.length > 1) throw ambiguous();
    return () => {
      const selected = current(db, member);
      if (member.owner === session && db.get(`${memberships} AND m.session=? AND b.owner=? AND m.id<>?
        AND (g.mark IS NULL OR g.mark=?) LIMIT 1`, [session, session, member.id, mark ?? null])) throw ambiguous();
      if (postId !== undefined) checkPostRange(db, selected, postId);
      return selected;
    };
  }
  async function owned(session: string, board: string) {
    const row = open().get(`${memberships} AND m.board=? AND m.session=? AND b.owner=? AND b.pool IS NULL
      AND NOT EXISTS(SELECT 1 FROM board_groups WHERE board=b.id)`, [board, session, session]);
    if (!row) throw denied();
    return authorize(memberSchema.parse(row));
  }
  async function grant(member: Member, sessionId: string, pending: boolean, commit = () => current(open(), member)) {
    return dependencies.runForSession(sessionId, async () => {
      const [identity, lead] = await Promise.all([live(sessionId), primary(member.owner), gate.assertOn('board.grant')]);
      if (lead || !direct(identity, member.owner, pending)) throw denied();
      return open().transaction(() => {
        const { board } = commit();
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
    const caller = owner && owned && !options.hubCaller && local() ? await client().session.get({ sessionID: owner }) : undefined;
    if (!owner || !caller || !leadMark(caller.metadata)) {
      if (input.independentReview !== undefined) throw denied();
      return;
    }
    if (!options.boardToolAuthorized || options.startedByExtension || options.contextPoolFence || input.boardId !== undefined) throw denied();
    const lead = await leadOwner(owner, caller);
    if (parseScheduledCommandPrompt(asNonEmptyString(input.prompt) ?? undefined)) throw invalid('Use a plain task description for Lead work. A slash command can switch agents.');
    if (input.independentReview !== undefined) {
      if (input.independentReview !== true || action !== 'session.create' || !asNonEmptyString(input.prompt)) {
        throw invalid('independentReview:true requires a fresh local ownWork create with a prompt');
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
    const target = action === 'session.send' ? asNonEmptyString(input.sessionId) : null;
    const plan = planDispatch(open(), lead, target ?? undefined);
    const verify = async (id: string, pending: boolean, agent?: string) => {
      const [identity, currentLead] = await Promise.all([live(id, agent), leadOwner(owner)]);
      if (currentLead.mark !== lead.mark || !direct(identity, owner, pending)) throw denied();
    };
    return {
      ...(target && {
        selectForSend: (agent, apply) => dependencies.runForSession(target, async () => {
          await verify(target, false, agent);
          plan(target);
          await apply();
        }),
      }),
      grantBoard: id => dependencies.runForSession(id, async () => {
        await verify(id, action === 'session.fork');
        return { owner, check: enroll(open(), lead, id, plan), refresh: () => verify(id, false) };
      }),
    };
  }
  async function prepare(action: string, input: ControlInput, options: ControlOptions, completedPost?: CompletedPost) {
    const caller = options.contextSessionId;
    if (!caller || options.hubCaller || options.startedByExtension || !options.boardToolAuthorized || !local()) throw denied();
    if (input.independentReview !== undefined) {
      if (input.boardId !== undefined || input.ownWork !== true || action !== 'session.create' ||
          (input.target !== undefined && !z.strictObject({ kind: z.literal('local') }).safeParse(input.target).success)) {
        throw invalid('independentReview:true requires a fresh local ownWork create with a prompt');
      }
      return {};
    }
    if (action.startsWith('board.')) {
      if (input.target !== undefined) throw denied();
      return { result: await execute(caller, action, input, options, completedPost) };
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

  function trusted(options: ControlOptions) {
    if (!options.contextSessionId || !options.controlToolAuthorized || options.hubCaller || options.startedByExtension !== undefined || !local()) throw denied();
    return options.contextSessionId;
  }

  async function resolvePostAuthor(options: ControlOptions, postId: number, boardId?: string) {
    const session = trusted(options);
    const selected = await select(session, boardId, options.contextPoolFence, postId);
    const db = open();
    const caller = selected();
    const row = db.get(`${memberships} AND m.board=? AND m.id=(SELECT author FROM board_posts WHERE board=? AND postId=?)`,
      [caller.board, caller.board, parse(z.int().positive(), postId)]);
    if (!row) throw denied();
    const author = memberSchema.parse(row);
    const recheck = async () => {
      trusted(options);
      await Promise.all([authorize(caller, options.contextPoolFence), check(author, author.fence ?? undefined)]);
      db.transaction(() => {
        selected();
        current(db, author);
      });
    };
    await recheck();
    return { sessionId: author.session, boardId: caller.board, memberId: author.id, recheck };
  }

  async function checkPostReceipt(options: ControlOptions, boardId: string, postId: number, memberId: string) {
    const session = trusted(options);
    const selected = await select(session, boardId, options.contextPoolFence);
    const db = open();
    db.transaction(() => {
      if (selected().id !== memberId || !db.get('SELECT 1 FROM board_posts WHERE board=? AND postId=? AND author=?', [boardId, postId, memberId])) throw denied();
    });
  }

  async function lookupPostReceipt(options: ControlOptions) {
    const session = trusted(options);
    const receipt = postReceipt(open(), session, operationRequestId(options));
    if (receipt) await checkPostReceipt(options, receipt.boardId, receipt.postId, receipt.memberId);
    return receipt;
  }

  async function execute(session: string, action: string, input: ControlInput, options: ControlOptions, completedPost?: CompletedPost) {
    const fields = boardFields(action, input);
    const fence = options.contextPoolFence;
    const call = options.controlToolAuthorized ? operationRequestId(options) : undefined;
    if (action === 'board.read' && fields.fromOperation !== undefined) {
      if (!call || fence !== undefined) throw denied();
      if (input.boardId !== undefined) throw invalid('Omit boardId. fromOperation selects the original board.');
      const { fromOperation, offset } = parse(operationRead, fields);
      if (!completedPost) throw new OpenChamberControlError('Operation history is unavailable', 503);
      const operation = await completedPost(options, fromOperation);
      const selected = await select(session, operation.receipt.boardId);
      const db = open();
      return db.transaction(() => {
        const member = selected();
        checkPostCall(db, member, operation);
        return handlePosts(db, member, action, { postId: operation.receipt.postId, offset });
      });
    }
    const db = open();
    if (action === 'board.create') {
      if (input.boardId !== undefined || fence) throw denied();
      const { title } = parse(z.strictObject({ title: text(120) }), fields);
      const [lead] = await Promise.all([primary(session), gate.assertOn(action)]);
      if (lead) throw invalid('Local Lead collaborators share a board automatically. Use board.list after dispatch.');
      const boardId = `board_${randomUUID()}`;
      db.transaction(() => {
        openBoard(db, boardId, session, title);
        recordChange(db, action, session, boardId, call);
      });
      return { boardId };
    }
    if (action === 'board.list') {
      const { after = '' } = parse(page, fields);
      const { mine } = await list(session, after, 21, fence);
      const boards = mine.slice(0, 20).map(m => describe(current(db, m)));
      return { boards, ...(mine.length > 20 && { after: boards.at(-1)?.boardId }) };
    }
    const target = action === 'board.grant' || action === 'board.revoke' ? parse(child, fields).sessionId : undefined;
    const before = target ? targetState(db, session, target) : null;
    const selected = await select(session, input.boardId, fence, lowestPostReference(fields));
    const member = selected();
    const { board } = member;
    const change = () => {
      if (!call && input.boardId === undefined) throw invalid('A board change without a managed call requires boardId');
      const result = selected();
      if (target) checkTarget(db, session, target, before);
      recordChange(db, action, session, member.id, call);
      return result;
    };
    if (target) {
      if (session !== member.owner || member.pool || target === session) throw denied();
      if (action === 'board.grant') return grant(member, target, false, change);
      return db.transaction(() => {
        change();
        db.run('UPDATE board_members SET active=0 WHERE board=? AND session=? AND active=1', [board, target]);
        return { revoked: true };
      });
    }
    if (action === 'board.post' || action === 'board.reply') {
      const post = parsePost(db, member, action, fields, call);
      if (call) db.transaction(() => bindPost(db, action, selected(), call));
      if (post.mentions.length && !replay(db, member, post)) {
        await Promise.all(post.mentions.map(async id => {
          const recipient = db.get(`${memberships} AND m.id=? AND m.board=?`, [id, board]);
          if (!recipient) throw denied();
          const target = memberSchema.parse(recipient);
          await check(target, target.fence ?? undefined);
        }));
        await authorize(member, fence);
      }
      return db.transaction(() => {
        const result = publish(db, selected(), post);
        if (!call) return { ...result, boardId: board };
        const prior = bindPost(db, action, member, call);
        if (prior && prior !== result.postId) throw invalid('This call already identifies another post');
        db.run('UPDATE board_calls SET postId=? WHERE session=? AND call=?', [result.postId, session, call]);
        return { ...result, boardId: board, memberId: member.id };
      });
    }
    return db.transaction(() => {
      if (action === 'board.close') {
        parse(z.strictObject({}), fields);
        if (session !== member.owner) throw denied();
        change();
        db.run('UPDATE boards SET closed=1 WHERE id=?', [board]);
        return { closed: true };
      }
      if (action === 'board.members') {
        const { after = '' } = parse(page, fields);
        selected();
        const rows = db.all(`${memberships} AND m.board=? AND m.id>? ORDER BY m.id LIMIT 21`, [board, after]);
        const members = rows.slice(0, 20).map(row => {
          const { id, session, task, attempt } = memberSchema.parse(row);
          return { memberId: id, member: memberRef(db, member, id), sessionId: session, task, attempt };
        });
        return { members, ...(rows.length > 20 && { after: members.at(-1)?.memberId }) };
      }
      const modifies = ['board.channel', 'board.subscribe', 'board.unsubscribe'].includes(action);
      return handlePosts(db, modifies ? change() : selected(), action, fields);
    });
  }

  async function context(session: string, agent: string) {
    if (!local() || !exists()) return;
    const db = open();
    const { mine } = await list(session, '', 4, undefined, agent);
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
    invalidateReads(session);
    if (exists()) invalidateOwnership(open(), session, previous?.kind === 'local' ? previous.sessionId : undefined);
  }
  return { local, context, prepare, dispatch, retire, changed, sessionBinding, isIndependentReviewer, watchReceiptAccess, resolvePostAuthor, checkPostReceipt, lookupPostReceipt,
    close() {
      for (const unchanged of receiptReads) unchanged.clear();
      receiptReads.clear();
      connection?.close();
      connection = undefined;
    } };
}

export type Boards = ReturnType<typeof createBoards>;

export function usesBoard(action: string, input: ControlInput) {
  return action.startsWith('board.') || input.boardId !== undefined || input.independentReview !== undefined ||
    ((action === 'squad.create' || action === 'squad.configure') && isRecord(input.squad) && input.squad.board !== undefined);
}
