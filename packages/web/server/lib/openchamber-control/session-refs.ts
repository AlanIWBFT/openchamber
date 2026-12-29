import { z } from 'zod';
import type { Boards } from '../boards/runtime.js';
import { isUnderNodesRoot } from '../nodes/paths.js';
import { REVIEW_AGENT } from '../opencode/review-plugin.js';
import { isActionDenied, type PermissionRule } from '../opencode/permission-rules.js';
import { childOwnerOf } from '../session-lineage.js';
import { readLead } from '../session-lead/metadata.js';
import { asNonEmptyString, isRecord } from '../shared/guards.js';
import { mapLimited } from '../shared/map-limited.js';
import { isSpaceDirectory } from '../upstreams/remote-directory.js';
import type { ControlInput, ControlOptions, SessionActionResult } from './contracts.js';
import { controlErrorFields, OpenChamberControlError, unverifiedSession } from './error.js';
import type { ListedSessionRecord } from './listed-session.js';
import type { LocalRefs } from './local-refs.js';
import type { ControlClient } from './opencode-client.js';

interface Dependencies {
  localRefs?: LocalRefs;
  boards?: Pick<Boards, 'local' | 'sessionBinding' | 'resolvePostAuthor'>;
  getClient: (directory?: string | null) => Promise<ControlClient>;
  isHiddenSession: (id: string | null, record?: ListedSessionRecord) => boolean;
}

type Binding = Exclude<ReturnType<Boards['sessionBinding']>, 'retired'>;
type Agents = Map<string, Promise<readonly PermissionRule[] | 'unverified' | null>>;
type Viewer = { caller: string; owner: string; mark: number | null; binding: Binding; peers: boolean; agents: Agents };
type Contact = { sessionId: string; key: string; directory: string; title: string; memberId: string | undefined };
type Target = { input: ControlInput; recheck?: ControlOptions['recheckSessionTarget']; author?: { boardId: string; memberId: string } };
const identity = z.tuple([z.string().min(1), z.string().nullable(), z.string().nullable(), z.number().nullable()]);
const selector = z.union([
  z.int().positive().transform(ref => ({ ref })),
  z.strictObject({ peer: z.string().trim().min(1) }),
  z.strictObject({ authorOf: z.int().positive() }),
]);
const rules = z.object({ permissions: z.array(z.object({ action: z.string(), resource: z.string(), effect: z.enum(['allow', 'deny', 'ask']) })) });
const scope = (caller: string, owner: string) => ({ caller, kind: 'session', scope: owner });
const unavailable = () => new OpenChamberControlError('No current local session matches this reference. Check session.list.', 403, { code: 'session_reference_unavailable' });
const invalid = (message: string) => new OpenChamberControlError(message, 400);
const directoryOf = (record: ListedSessionRecord) => asNonEmptyString(record.location?.directory ?? record.directory);
const managed = (options: ControlOptions) => options.controlToolAuthorized === true && !options.hubCaller && options.startedByExtension === undefined && options.contextPoolFence === undefined
  ? asNonEmptyString(options.contextSessionId) : null;

function sessionOf(key: string | null) {
  if (!key) return null;
  return identity.parse(JSON.parse(key))[0];
}

export function ownedSessionId(refs: LocalRefs, owner: string, ref: number) {
  return sessionOf(refs.resolve(scope(owner, owner), ref));
}

export function createSessionRefs({ localRefs, boards, getClient, isHiddenSession }: Dependencies) {
  async function permissions(directory: string, agentID: string | null) {
    try {
      const client = await getClient(directory);
      const agent = agentID ? (await client.agent.get({ agentID })).data : (await client.agent.list()).data[0];
      return rules.safeParse(agent).data?.permissions ?? 'unverified';
    } catch (error) {
      const fields = controlErrorFields(error);
      if ((fields?.statusCode ?? fields?.status) === 403) return null;
      return 'unverified';
    }
  }

  async function allowed(record: ListedSessionRecord, agents: Agents, agent = asNonEmptyString(record.agent), requireVerified = true) {
    const directory = directoryOf(record);
    if (!directory || agent === REVIEW_AGENT) return false;
    const extra = 'permissions' in record && record.permissions !== undefined ? rules.safeParse(record).data?.permissions : [];
    if (extra && isActionDenied(extra, 'openchamber')) return false;
    const key = JSON.stringify([directory, agent]);
    const pending = agents.get(key) ?? permissions(directory, agent);
    agents.set(key, pending);
    const policy = await pending;
    if (!policy) return false;
    if (policy === 'unverified' || !extra) {
      if (requireVerified) throw unverifiedSession();
      return false;
    }
    return !isActionDenied([...policy, ...extra], 'openchamber');
  }

  function usable(record: ListedSessionRecord) {
    const directory = directoryOf(record);
    const meta = record.metadata?.openchamber;
    if (!directory || !record.id || record.parentID || record.time?.archived || record.agent === REVIEW_AGENT ||
        isHiddenSession(record.id, record) || isSpaceDirectory(directory) || isUnderNodesRoot(directory)) return false;
    if (isRecord(meta) && (meta.kind === 'workflow-agent' || meta.remoteOwner || meta.poolId || meta.movedTo || meta.forkPending)) return false;
    return true;
  }

  async function live(sessionID: string) {
    if (!boards?.local()) throw unavailable();
    const client = await getClient();
    const record = await client.session.get({ sessionID }).catch(error => {
      const fields = controlErrorFields(error);
      if (fields?._tag === 'SessionNotFoundError' || (fields?.statusCode ?? fields?.status) === 403) throw unavailable();
      throw unverifiedSession();
    });
    if (!record || record.id !== sessionID || !usable(record)) throw unavailable();
    return record;
  }

  async function viewer(caller: string, peers: boolean): Promise<Viewer> {
    const record = await live(caller);
    const relation = childOwnerOf(record);
    if (peers && relation?.kind !== 'local') throw unavailable();
    const owner = peers && relation ? relation.sessionId : caller;
    const parent = peers ? await live(owner) : record;
    const mark = readLead(parent.metadata)?.at ?? null;
    const agents: Agents = new Map();
    if (!await allowed(record, agents) || (peers && !await allowed(parent, agents))) throw unavailable();
    const binding = boards?.sessionBinding(caller) ?? null;
    if (binding === 'retired' || (peers && owner === caller)) throw unavailable();
    if (binding && (relation?.sessionId !== binding.owner || (peers && (childOwnerOf(parent) || (binding.mark !== undefined && binding.mark !== mark))))) throw unavailable();
    if (!peers && binding?.mark !== undefined) {
      const lead = await live(binding.owner);
      if (childOwnerOf(lead) || readLead(lead.metadata)?.at !== binding.mark || !await allowed(lead, agents)) throw unavailable();
    }
    return { caller, owner, binding, mark, peers, agents };
  }

  async function refresh(view: Viewer) {
    const current = await viewer(view.caller, view.peers);
    if (current.owner !== view.owner || current.binding?.memberId !== view.binding?.memberId || current.mark !== view.mark) throw unavailable();
    return current;
  }

  function contact(view: Viewer, record: ListedSessionRecord): Contact | null {
    const { caller, owner, binding, mark, peers } = view;
    const relation = childOwnerOf(record);
    const directory = directoryOf(record);
    if (!directory || record.id === caller || record.id === owner || relation?.kind !== 'local' || relation.sessionId !== owner || !usable(record)) return null;
    const target = boards?.sessionBinding(record.id) ?? null;
    if (target === 'retired' || (mark !== null && !target)) return null;
    if (target && (target.owner !== owner || (target.mark !== undefined && target.mark !== mark))) return null;
    if (peers && binding?.boardId !== target?.boardId) return null;
    const key = JSON.stringify([record.id, binding?.memberId ?? null, target?.memberId ?? null, mark]);
    return { key, sessionId: record.id, directory, title: asNonEmptyString(record.title) ?? '', memberId: target?.memberId };
  }

  function issue(view: Viewer, target: Contact) {
    if (!localRefs) throw unavailable();
    return localRefs.issue(scope(view.caller, view.owner), target.key);
  }

  async function directoryView(options: ControlOptions, peers: boolean) {
    const caller = managed(options);
    if (!caller || !localRefs) return null;
    if (!boards) throw unavailable();
    return viewer(caller, peers);
  }

  async function memberRefs(options: ControlOptions, mark: number, ids: readonly string[], directionMark?: number) {
    const caller = managed(options);
    if (caller && boards?.sessionBinding(caller) === 'retired') {
      const record = await live(caller);
      const meta = record.metadata?.openchamber;
      if (directionMark !== mark || !isRecord(meta) || meta.parentID || meta.kind === 'operator-child' ||
        readLead(record.metadata)?.at !== mark || !await allowed(record, new Map()) || boards.sessionBinding(caller) !== 'retired') throw unavailable();
      return new Map<string, { ref: number | null; title: string }>();
    }
    const view = await directoryView(options, false);
    if (!view || !localRefs || view.mark !== mark || view.binding) throw unavailable();
    const contacts = await mapLimited([...new Set(ids)], 6, async id => {
      if (!id) return null;
      const record = await live(id).catch(() => null);
      if (!record) return null;
      const target = contact(view, record);
      if (!target || !await allowed(record, view.agents, undefined, false)) return null;
      return { record, target };
    });
    const current = await refresh(view);
    const members = new Map<string, { ref: number | null; title: string }>();
    for (const item of contacts) {
      if (!item || contact(current, item.record)?.key !== item.target.key) continue;
      const { key, sessionId, title } = item.target;
      members.set(sessionId, { ref: localRefs.lookup(scope(current.caller, current.owner), key), title });
    }
    return members;
  }

  async function withRef(action: string, input: ControlInput, options: ControlOptions, result: SessionActionResult) {
    if (input.ownWork !== true || input.independentReview === true || (action !== 'session.create' && action !== 'session.fork')) return result;
    try {
      const view = await directoryView(options, false);
      if (!view) return result;
      const record = await live(result.sessionId);
      if (!await allowed(record, view.agents)) return result;
      const target = contact(view, record);
      if (target) return { ...result, ref: issue(view, target) };
    } catch { return result; }
    return result;
  }

  async function peerByTitle(view: Viewer, title: string) {
    const client = await getClient();
    const records = new Map<string, ListedSessionRecord>();
    const terms = title.toLowerCase().split(/\s+/);
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (;;) {
      const page = await client.session.list({ parentID: null, limit: 200, ...(cursor && { cursor }) });
      if (!Array.isArray(page?.data)) throw unavailable();
      for (const record of page.data) {
        const name = asNonEmptyString(record.title)?.toLowerCase();
        if (!name || !terms.every(term => name.includes(term))) continue;
        if (childOwnerOf(record)?.sessionId === view.owner) records.set(record.id, record);
      }
      cursor = asNonEmptyString(page.cursor?.next) ?? undefined;
      if (!cursor) break;
      if (seen.has(cursor) || !page.data.length) throw unavailable();
      seen.add(cursor);
    }
    const found = await mapLimited([...records.values()], 6, async record => {
      const candidate = record && contact(view, record);
      if (!candidate) return null;
      const latest = await live(candidate.sessionId).catch(error => {
        if (error instanceof OpenChamberControlError && error.code === 'session_reference_unavailable') return null;
        throw error;
      });
      if (!latest) return null;
      const target = contact(view, latest);
      if (target?.key !== candidate.key || target.title !== candidate.title) return null;
      return await allowed(latest, view.agents, undefined, target.title === title) ? latest : null;
    });
    const current = await refresh(view);
    const matches = found.map(record => record && contact(current, record)).filter(item => item !== null);
    const exact = matches.filter(item => item.title === title);
    if (exact.length === 1 && exact[0]) return exact[0];
    const candidates = (exact.length ? exact : matches).slice(0, 20).map(item => ({ ref: issue(view, item), title: item.title }));
    throw new OpenChamberControlError('Use a unique full peer title or choose a session number from session.list with peers:true.', 409,
      { code: 'session_peer_ambiguous', candidates });
  }

  async function resolveTarget(action: string, input: ControlInput, options: ControlOptions): Promise<Target> {
    if (!action.startsWith('session.') || input.to === undefined) return { input };
    const send = action === 'session.send';
    const ownerOnly = action === 'session.archive' || action === 'session.interrupt';
    if (!send && !ownerOnly && action !== 'session.status' && action !== 'session.messages') throw invalid('This action does not take to');
    if (input.sessionId !== undefined) throw invalid('Choose either to or sessionId');
    if (input.target !== undefined && !z.strictObject({ kind: z.literal('local') }).safeParse(input.target).success) throw invalid('Session references are local');
    const to = selector.safeParse(input.to).data;
    if (!to || (!send && !('ref' in to))) throw invalid('Use a positive session number. A send also accepts {peer:title} or {authorOf:postNumber}.');
    const byPost = 'authorOf' in to;
    const boardId = asNonEmptyString(input.boardId);
    if (input.boardId !== undefined && (!byPost || !boardId)) throw invalid('boardId requires a post author and a nonempty board ID');
    const caller = managed(options);
    if (!caller || !localRefs || !boards?.local()) throw unavailable();
    const author = byPost ? await boards.resolvePostAuthor(options, to.authorOf, boardId ?? undefined) : undefined;
    const ownKey = 'ref' in to ? localRefs.resolve(scope(caller, caller), to.ref) : null;
    const peers = author ? childOwnerOf(await live(author.sessionId))?.sessionId !== caller : !ownKey;
    if (peers && ownerOnly) throw unavailable();
    const view = await viewer(caller, peers);
    const named = 'peer' in to ? await peerByTitle(view, to.peer) : undefined;
    const key = 'ref' in to ? ownKey ?? localRefs.resolve(scope(caller, view.owner), to.ref) : named?.key;
    const sessionId = author?.sessionId ?? sessionOf(key ?? null);
    if (!sessionId) throw unavailable();
    const check = async (effectiveAgent?: string | null) => {
      const [current, record] = await Promise.all([refresh(view), live(sessionId)]);
      const candidate = contact(current, record);
      if (!candidate || (key && candidate.key !== key) || (named && candidate.title !== named.title)) throw unavailable();
      const requested = send ? asNonEmptyString(input.agent) : null;
      if (!await allowed(record, current.agents) || (requested && !await allowed(record, current.agents, requested))) throw unavailable();
      if (effectiveAgent && !await allowed(record, current.agents, effectiveAgent)) throw unavailable();
      const binding = boards.sessionBinding(caller);
      if (binding === 'retired' || binding?.memberId !== current.binding?.memberId) throw unavailable();
      const target = contact(current, record);
      if (target?.key !== candidate.key || (named && target.title !== named.title)) throw unavailable();
      if (author) await author.recheck();
      return target;
    };
    const selected = await check();
    if (input.projectId !== undefined || (input.directory !== undefined && asNonEmptyString(input.directory) !== selected.directory)) {
      throw invalid('Omit projectId and directory to use the directory of the referenced session');
    }
    const resolved = { ...input, sessionId };
    delete resolved.to;
    delete resolved.boardId;
    delete resolved.target;
    const checkMembers = () => {
      const source = boards.sessionBinding(caller);
      const target = boards.sessionBinding(sessionId);
      if (!boards.local() || source === 'retired' || target === 'retired' || source?.memberId !== view.binding?.memberId || target?.memberId !== selected.memberId) throw unavailable();
    };
    const verify = async (agent?: string | null) => {
      const current = await check(agent);
      if (current.key !== selected.key || current.directory !== selected.directory) throw unavailable();
      checkMembers();
    };
    const recheck = Object.assign(verify, { membership: { owner: view.owner, check: checkMembers } });
    return { input: resolved, recheck, ...(author && { author: { boardId: author.boardId, memberId: author.memberId } }) };
  }

  const visible = (record: ListedSessionRecord, agents: Agents) => allowed(record, agents, undefined, false);
  return { directoryView, contact, allowed: visible, refresh, issue, memberRefs, withRef, resolveTarget };
}
