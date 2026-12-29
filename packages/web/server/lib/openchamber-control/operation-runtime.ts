import { z } from 'zod';
import { ownerKeyOfSession } from '../dispatch-results/remote-owner.js';
import { isUnderNodesRoot } from '../nodes/paths.js';
import { isActionDenied } from '../opencode/permission-rules.js';
import { REVIEW_AGENT } from '../opencode/review-plugin.js';
import { readLead } from '../session-lead/metadata.js';
import { childOwnerOf } from '../session-lineage.js';
import { asNonEmptyString, isRecord, isString } from '../shared/object-guards.js';
import { mapLimited } from '../shared/map-limited.js';
import { isSpaceDirectory } from '../upstreams/remote-directory.js';
import type { Boards } from '../boards/runtime.js';
import type { CompletedPost } from '../boards/calls.js';
import type { ControlClient } from './opencode-client.js';
import type { ControlInput, ControlOptions } from './contracts.js';
import type { ControlDependencies } from './service.js';
import type { createSessionListing } from './session-listing.js';
import { createAgentToolGate } from './agent-tool-gate.js';
import { controlErrorFields, isExplicitControlError, OpenChamberControlError, unverifiedSession } from './error.js';
import { dispatchReceipt, originalFields, postReceipt } from './operation-history.js';
import { operationFingerprint, operationIdentity, operationRequestId } from './operation-identity.js';
import { protectedActions } from './operation-schema.js';
import { createOperationStore, summary, type Operation } from './operation-store.js';

type Resolve = ReturnType<typeof createSessionListing>['resolveTarget'];
type Claim = { operation: Operation; binding: Binding; local: boolean; targetFailure?: 'before-selection' | 'after-selection' };
interface Dependencies {
  dataDir: string;
  getClient: (directory?: string | null) => Promise<ControlClient>;
  readSettingsFromDiskMigrated: ControlDependencies['readSettingsFromDiskMigrated'];
  isHiddenSession: NonNullable<ControlDependencies['isHiddenSession']>;
  resolveTarget: Resolve;
  boards?: Pick<Boards, 'local' | 'sessionBinding' | 'isIndependentReviewer' | 'watchReceiptAccess' | 'checkPostReceipt' | 'lookupPostReceipt'>;
}

const id = z.string().min(1).max(256);
const selector = z.union([z.int().positive(), z.strictObject({ authorOf: z.int().positive() })]);
const bindingSchema = z.object({
  ownWork: z.boolean(), callerMember: id.nullable(), leadMark: z.number().finite().optional(),
  to: selector.optional(), peer: z.string().optional(), requiresBoard: z.boolean(),
  author: z.object({ boardId: id, memberId: id }).optional(),
  sessionId: id.optional(), owner: id.nullable().optional(), member: id.nullable().optional(),
  partialAction: z.enum(['session-created', 'fork-created']).optional(),
  remote: z.boolean().optional(), directoryHash: z.string().optional(), indexFailed: z.boolean().optional(), promptUnconfirmed: z.boolean().optional(),
});
type Binding = z.infer<typeof bindingSchema>;
type AssignmentKey = { assignmentId: string; sessionId: string; machineId: string | null };
type Unavailable = 'missing' | 'ambiguous' | 'unknown' | 'denied';
type CheckedDispatch = { binding: Binding; operation: Operation; receipt: z.infer<typeof dispatchReceipt> };
type AssignmentResult = {
  operation: number; action: string; state: Operation['state']; receipt: z.infer<typeof dispatchReceipt>;
} | { unavailable: Unavailable };
export type AssignmentReceipts = (options: ControlOptions, mark: number, keys: readonly AssignmentKey[]) => Promise<readonly AssignmentResult[]>;
const denied = () => new OpenChamberControlError('This receipt is unavailable with your current access.', 403, { code: 'operation_unavailable' });
const bindingOf = (operation: Operation) => bindingSchema.parse(JSON.parse(operation.binding ?? '{}'));
const assignmentIndex = (operation: Operation) => bindingOf(operation).indexFailed ? 'failed' : 'unconfirmed';
const guidance = (operation: Operation) => {
  const binding = bindingOf(operation);
  if (binding.partialAction) {
    return `The session was created. Check operation.read with operation ${operation.number} and session.messages to verify the prompt. Do not create another session.`;
  }
  if (operation.receipt && operation.action.startsWith('session.')) {
    const detail = binding.promptUnconfirmed ? 'Prompt execution is unconfirmed.' : `Lead assignment indexing: ${assignmentIndex(operation)}.`;
    return `A dispatch receipt was recorded. ${detail} Check operation.read with operation ${operation.number} and session.messages. Do not resend.`;
  }
  const check = operation.action.startsWith('board.') ? 'Check board.topics or board.search.'
    : operation.action === 'session.send' ? 'Check the target with session.messages.' : 'Check session.list and the resulting session before starting more work.';
  return `The outcome of ${operation.action} is unknown. Use operation.read with operation ${operation.number}. ${check} Do not repeat the request until verified.`;
};
const uncertain = (operation: Operation, fields?: ReturnType<typeof controlErrorFields>) => new OpenChamberControlError(guidance(operation), 409, {
  code: 'operation_unknown',
  ...(fields?.partial === true && { partial: true, partialAction: fields.partialAction, sessionId: fields.sessionId, directory: fields.directory }),
});
const directoryHash = (directory: string) => operationFingerprint({ directory }, undefined);
const peerHash = (title: string) => operationFingerprint({ title: title.trim() }, undefined);

export function createOperations(dependencies: Dependencies) {
  const { getClient, boards, resolveTarget, isHiddenSession } = dependencies;
  const gate = createAgentToolGate(dependencies);
  const store = createOperationStore(dependencies.dataDir);
  const running = new Map<string, Promise<void>>();
  const claims = new WeakMap<ControlOptions, Claim>();

  function member(session: string) {
    const link = boards?.sessionBinding(session);
    return link === 'retired' ? 'retired' : link?.memberId ?? null;
  }

  async function live(sessionID: string) {
    if (boards && !boards.local()) throw denied();
    const record = await getClient().then(client => client.session.get({ sessionID })).catch(() => null);
    const meta = record?.metadata?.openchamber;
    if (!record || record.id !== sessionID || record.time.archived || !record.location.directory || isHiddenSession(sessionID, record) ||
      record.agent === REVIEW_AGENT || isSpaceDirectory(record.location.directory) ||
      (isRecord(meta) && (meta.movedTo || meta.forkPending || meta.remoteOwner)) || isUnderNodesRoot(record.location.directory)) throw denied();
    return record;
  }

  type Session = Awaited<ReturnType<typeof live>>;
  async function agentPolicy(record: Session) {
    const client = await getClient(record.location.directory).catch(() => { throw denied(); });
    const agent = record.agent ? (await client.agent.get({ agentID: record.agent }).catch(() => null))?.data : (await client.agent.list().catch(() => null))?.data[0];
    if (!agent?.permissions) throw denied();
    return { client, permissions: agent.permissions };
  }
  type Policies = Map<string, ReturnType<typeof agentPolicy>>;
  async function permitted(record: Session, policies?: Policies) {
    const key = JSON.stringify([record.location.directory, record.agent]);
    const policy = policies?.get(key) ?? agentPolicy(record);
    policies?.set(key, policy);
    const { client, permissions } = await policy;
    if (isActionDenied([...permissions, ...(record.permissions ?? [])], 'openchamber')) throw denied();
    return client;
  }

  async function viewer(caller: string) {
    return permitted(await live(caller));
  }

  async function bindTarget(options: ControlOptions, resolved: Awaited<ReturnType<Resolve>>) {
    const active = claims.get(options);
    if (!active) return;
    active.local = true;
    if (active.operation.action !== 'session.send') return;
    const { operation, binding } = active;
    const sessionId = asNonEmptyString(resolved.input.sessionId);
    if (!sessionId) throw new OpenChamberControlError('sessionId is required', 400);
    const lookup = async () => (await getClient()).session.get({ sessionID: sessionId });
    const record = await lookup().catch(error => {
      const fields = controlErrorFields(error);
      const status = Number(fields?.statusCode ?? fields?.status);
      if (fields?._tag === 'SessionNotFoundError' || (status >= 400 && status < 500) || options.signal?.aborted) return null;
      return lookup().catch(() => null);
    });
    const directory = record?.location?.directory;
    if (!record || record.id !== sessionId || !id.safeParse(record.id).success || !directory?.trim()) {
      throw new OpenChamberControlError('Could not verify the local target. No prompt was sent. Check session.list before making a new request.', 409, { code: 'operation_target_unavailable' });
    }
    binding.sessionId = sessionId;
    binding.directoryHash = directoryHash(directory);
    binding.owner = childOwnerOf(record)?.sessionId ?? null;
    binding.member = member(sessionId);
    if (resolved.author) binding.author = resolved.author;
    operation.binding = JSON.stringify(binding);
    store.save(operation);
    const goalOwner = resolved.input.goal === true ? ownerKeyOfSession({ metadata: record.metadata }) : undefined;
    const verifyTarget = async () => {
      const session = (await getClient()).session;
      const pending = await session.inbox.list({ sessionID: sessionId });
      const current = await session.get({ sessionID: sessionId });
      if (pending.some(item => item.type === 'move') || current?.id !== sessionId || current.location?.directory !== directory) {
        throw new OpenChamberControlError('The local session location changed. Check session.list before making a new request.', 409);
      }
      if (goalOwner !== undefined && ownerKeyOfSession({ metadata: current.metadata }) !== goalOwner) {
        throw new OpenChamberControlError('Session ownership changed. Check session.list before making a new request.', 409);
      }
    };
    let started = false;
    const verify = async (agent?: string | null) => {
      try {
        if (resolved.recheck) await resolved.recheck(agent);
        else await verifyTarget();
      } catch (error) {
        active.targetFailure = started ? 'after-selection' : 'before-selection';
        if (error instanceof OpenChamberControlError && error.statusCode !== 503) throw error;
        throw unverifiedSession();
      }
    };
    const recheck = Object.assign(verify, resolved.recheck, { startSelection: () => { started = true; } });
    return { directory, recheck };
  }

  function bindMember(options: ControlOptions, sessionId: string) {
    const active = claims.get(options);
    if (!active || active.operation.action !== 'session.send') return;
    const { operation, binding } = active;
    if (binding.sessionId !== sessionId || binding.member !== null || binding.owner !== operation.caller) return;
    const link = boards?.sessionBinding(sessionId);
    if (link && link !== 'retired' && link.owner === operation.caller && link.mark !== undefined) {
      binding.member = link.memberId;
      operation.binding = JSON.stringify(binding);
      store.save(operation);
    }
  }

  function checkpoint<T>(operation: Operation, binding: Binding, result: T, stage?: 'index-failed' | 'direction-checked', mark?: number) {
    if (stage === 'direction-checked') {
      if (mark === undefined || !Number.isFinite(mark) || binding.leadMark !== undefined) throw denied();
      binding.leadMark = mark;
      operation.binding = JSON.stringify(binding);
      store.save(operation);
      return;
    }
    if (stage === 'index-failed') {
      binding.indexFailed = true;
      if (operation.receipt) operation.receipt = JSON.stringify(dispatchReceipt.parse(result));
      operation.binding = JSON.stringify(binding);
      store.save(operation);
      return;
    }
    const receipt = dispatchReceipt.safeParse(result).data;
    if (!receipt || !isRecord(result)) return;
    if (result.promptError && !receipt.promptDispatched) binding.promptUnconfirmed = true;
    if (isString(result.directory)) {
      binding.remote = isUnderNodesRoot(result.directory);
      binding.directoryHash ??= directoryHash(result.directory);
    }
    if (operation.action !== 'session.send') {
      binding.sessionId = receipt.sessionId;
      binding.member = member(receipt.sessionId);
      binding.owner = binding.ownWork ? operation.caller : null;
    }
    operation.binding = JSON.stringify(binding);
    operation.receipt = JSON.stringify(receipt);
    store.save(operation);
  }

  const completedPost: CompletedPost = async (options, number) => {
    const { caller } = operationIdentity(options);
    if (!options.boardToolAuthorized || options.contextPoolFence !== undefined || !boards?.local() || !Number.isSafeInteger(number) || number <= 0) throw denied();
    try {
      await gate.assertOn('operation.read');
      await viewer(caller);
      const operation = store.get(caller, number);
      const { action, message, call } = operation;
      if ((action !== 'board.post' && action !== 'board.reply') || operation.state !== 'completed' || !operation.receipt) throw denied();
      const receipt = postReceipt.parse(JSON.parse(operation.receipt));
      await boards.checkPostReceipt(options, receipt.boardId, receipt.postId, receipt.memberId);
      return { action, receipt, call: operationRequestId({ ...options, contextMessageId: message, contextCallId: call }) };
    } catch {
      throw denied();
    }
  };

  async function recoverPost(operation: Operation, options: ControlOptions) {
    if (!boards) throw denied();
    if (operation.receipt) {
      const receipt = postReceipt.parse(JSON.parse(operation.receipt));
      await boards.checkPostReceipt(options, receipt.boardId, receipt.postId, receipt.memberId);
      return receipt;
    }
    if (operation.state !== 'unknown') return;
    const found = await boards.lookupPostReceipt({ ...options, contextMessageId: operation.message, contextCallId: operation.call });
    if (!found) return;
    const receipt = postReceipt.parse(found);
    operation.receipt = JSON.stringify(receipt);
    operation.state = 'completed';
    store.save(operation);
    return receipt;
  }

  function checkDestination(record: Session, binding: Binding) {
    if ((binding.directoryHash && binding.directoryHash !== directoryHash(record.location.directory)) ||
      (childOwnerOf(record)?.sessionId ?? null) !== binding.owner || record.parentID) throw denied();
  }

  async function checkSelector(operation: Operation, options: ControlOptions, binding: Binding, target: string, title?: string, request?: ControlInput) {
    const input: ControlInput = {};
    if (binding.to !== undefined) input.to = binding.to;
    else if (binding.peer) {
      if (!title || peerHash(title) !== binding.peer) throw denied();
      input.to = { peer: title };
    } else input.sessionId = target;
    if (binding.author && binding.requiresBoard) input.boardId = binding.author.boardId;
    const resolved = await resolveTarget(operation.action, request ?? input, options).catch(() => { throw denied(); });
    if (asNonEmptyString(resolved.input.sessionId) !== target || resolved.author?.memberId !== binding.author?.memberId ||
      resolved.author?.boardId !== binding.author?.boardId) throw denied();
    await resolved.recheck?.().catch(() => { throw denied(); });
  }

  async function recoverDispatch(operation: Operation, options: ControlOptions, request?: ControlInput) {
    const binding = bindingOf(operation);
    const receipt = operation.receipt ? dispatchReceipt.parse(JSON.parse(operation.receipt)) : undefined;
    const target = binding.sessionId;
    if (!target && !receipt) {
      await checkDispatchLead(operation, binding);
      return;
    }
    if (!target || binding.remote || (receipt && target !== receipt.sessionId)) throw denied();
    const access = boards?.watchReceiptAccess([operation.caller, target]);
    try {
      const record = await live(target);
      await permitted(record);
      const directory = record.location.directory;
      checkDestination(record, binding);
      if (operation.action === 'session.send') await checkSelector(operation, options, binding, target, record.title, request);
      const link = boards?.sessionBinding(target);
      const boardMark = link && link !== 'retired' && link.owner === operation.caller ? link.mark : undefined;
      if (binding.leadMark !== undefined) {
        if (boardMark !== undefined && boardMark !== binding.leadMark) throw denied();
        await checkDispatchLead(operation, binding);
      } else if (boardMark !== undefined && readLead((await live(operation.caller)).metadata)?.at !== boardMark) throw denied();
      if (access && (!access.unchanged.has(operation.caller) || !access.unchanged.has(target))) throw denied();
      if (binding.callerMember !== member(operation.caller) || binding.member !== member(target) ||
          (binding.requiresBoard && !binding.author && binding.member === null)) throw denied();
      return { receipt, target, directory, partialAction: binding.partialAction };
    } finally {
      access?.close();
    }
  }

  async function checkLead(caller: string, mark: number) {
    await gate.assertOn('operation.read');
    const record = await live(caller);
    const meta = record.metadata?.openchamber;
    if (record.parentID || !isRecord(meta) || meta.kind === 'workflow-agent' || meta.kind === 'operator-child' ||
      meta.poolId || meta.parentID || readLead(record.metadata)?.at !== mark) throw denied();
    await permitted(record);
    const identity = member(caller);
    if (!boards?.local() || (identity !== null && identity !== 'retired')) throw denied();
    return identity;
  }

  async function checkDispatchLead(operation: Operation, binding: Binding) {
    if (binding.leadMark !== undefined && await checkLead(operation.caller, binding.leadMark) !== binding.callerMember) throw denied();
  }

  const assignmentReceipts: AssignmentReceipts = async (options, mark, keys) => {
    const { caller } = operationIdentity(options);
    if (!boards || options.contextPoolFence !== undefined || !Number.isFinite(mark)) throw denied();
    const page = keys.slice(0, 40);
    const access = boards.watchReceiptAccess([caller, ...page.map(key => key.sessionId)]);
    try {
      const { checked, targets } = await checkAssignments(options, caller, mark, page);
      if (!access.unchanged.has(caller)) throw denied();
      const members = new Map<string, ReturnType<Boards['sessionBinding']> | 'reviewer'>();
      return keys.map((key, index): AssignmentResult => {
        if (!access.unchanged.has(key.sessionId)) return { unavailable: 'denied' };
        const item = checked[index];
        if (!item || isString(item)) return { unavailable: item ?? 'unknown' };
        const record = targets.get(key.sessionId);
        if (!record) return { unavailable: 'denied' };
        try {
          checkDestination(record, item.binding);
          if (!members.has(key.sessionId)) {
            const current = boards.sessionBinding(key.sessionId);
            members.set(key.sessionId, current === 'retired' && boards.isIndependentReviewer(record.id) ? 'reviewer' : current);
          }
        } catch {
          return { unavailable: 'denied' };
        }
        const link = members.get(key.sessionId);
        const { binding } = item;
        if (link === 'retired') return { unavailable: 'denied' };
        if (link === 'reviewer') {
          if (binding.member !== 'retired' || item.operation.action !== 'session.create' || !binding.ownWork || binding.requiresBoard ||
            binding.owner !== caller || binding.leadMark !== mark || item.receipt.ref !== undefined) return { unavailable: 'denied' };
        } else if ((link?.memberId ?? null) !== binding.member || (binding.requiresBoard && !binding.author && !link) ||
          (link && (binding.owner !== caller || link.owner !== caller || (link.mark !== undefined && link.mark !== mark))) ||
          (binding.leadMark === undefined && link?.mark !== mark)) return { unavailable: 'denied' };
        const { number, action, state } = item.operation;
        return { operation: number, action, state, receipt: item.receipt };
      });
    } finally {
      access.close();
    }
  };

  async function checkAssignments(options: ControlOptions, caller: string, mark: number, page: readonly AssignmentKey[]) {
    const callerMember = await checkLead(caller, mark);
    const ids = page.filter(key => key.machineId === null).map(key => key.assignmentId);
    const operations = ids.length ? store.assignments(caller, ids) : new Map<string, Operation>();
    const selectors = new Map<string, Promise<void>>();
    const checked = await mapLimited(page, 6, async (key): Promise<CheckedDispatch | Unavailable> => {
      if (!key || key.machineId !== null) return 'denied';
      const operation = operations.get(key.assignmentId);
      if (!operation) return callerMember === 'retired' ? 'denied' : 'missing';
      if (isString(operation)) return operation;
      try {
        const binding = bindingOf(operation);
        const receipt = dispatchReceipt.parse(JSON.parse(operation.receipt ?? 'null'));
        const target = key.sessionId;
        if (!operation.action.startsWith('session.') || binding.remote !== false || binding.sessionId !== target || receipt.sessionId !== target ||
          receipt.assignmentId !== key.assignmentId || binding.callerMember !== callerMember || binding.member === undefined ||
          !binding.directoryHash || binding.peer !== undefined ||
          (binding.owner !== caller && binding.owner !== null) ||
          (binding.leadMark !== undefined && binding.leadMark !== mark)) return 'denied';
        if (binding.to !== undefined || binding.author) {
          const selectorKey = JSON.stringify([target, binding.to, binding.author, binding.requiresBoard]);
          const selected = selectors.get(selectorKey) ?? checkSelector(operation, options, binding, target);
          selectors.set(selectorKey, selected);
          await selected;
        }
        return { binding, operation, receipt };
      } catch (error) {
        return error instanceof OpenChamberControlError ? 'denied' : 'unknown';
      }
    });
    const policies: Policies = new Map();
    const targets = new Map<string, Session>();
    const distinct = new Set(checked.flatMap(item => isString(item) ? [] : [item.receipt.sessionId]));
    await mapLimited([...distinct], 6, async target => {
      if (!target) return;
      try {
        const record = await live(target);
        const meta = record.metadata?.openchamber;
        if (isRecord(meta) && (meta.kind === 'workflow-agent' || meta.poolId)) return;
        await permitted(record, policies);
        targets.set(target, record);
      } catch {
        return;
      }
    });
    if (await checkLead(caller, mark) !== callerMember) throw denied();
    return { checked, targets };
  }

  async function read(options: ControlOptions, input: ControlInput) {
    const { caller } = operationIdentity(options);
    const client = await viewer(caller);
    const { operation, raw } = store.read(caller, input);
    const board = operation.action.startsWith('board.');
    const dispatch = board ? undefined : await recoverDispatch(operation, options);
    const receipt = board ? await recoverPost(operation, options) : dispatch?.receipt;
    const original = raw ? await originalFields(client, operation, receipt) : undefined;
    if (raw) {
      await gate.assertOn(operation.action);
      await viewer(caller);
      if (board) await recoverPost(operation, options);
      else await recoverDispatch(operation, options);
    }
    return {
      ...summary(operation), ...(receipt && { receipt }), ...(original && { original }),
      ...(operation.state === 'unknown' && {
        verify: guidance(operation), ...(dispatch && { sessionId: dispatch.target }),
        ...(dispatch?.partialAction && { partial: true, partialAction: dispatch.partialAction }),
        ...(dispatch?.receipt?.assignmentId && { assignmentIndex: assignmentIndex(operation) }),
      }),
    };
  }

  async function replay(operation: Operation, options: ControlOptions, input: ControlInput) {
    await viewer(operation.caller);
    if (operation.action.startsWith('board.')) {
      const receipt = await recoverPost(operation, options);
      if (receipt) return receipt;
    }
    if (operation.state === 'failed') {
      throw new OpenChamberControlError(`Operation ${operation.number} failed. Review the original call before making a new request.`, 409, { code: 'operation_failed' });
    }
    if (operation.state !== 'completed') {
      const binding = bindingOf(operation);
      if (binding.partialAction) {
        const result = await recoverDispatch(operation, options);
        if (result?.partialAction) throw uncertain(operation, {
          partial: true, partialAction: result.partialAction, sessionId: result.target, directory: result.directory,
        });
      } else await checkDispatchLead(operation, binding);
      throw uncertain(operation);
    }
    const result = await recoverDispatch(operation, options, input);
    if (!result?.receipt) throw denied();
    const { resultDelivery } = result.receipt;
    return {
      ...result.receipt, directory: result.directory,
      ...(resultDelivery && { resultDelivery: { ...resultDelivery, note: 'Original dispatch receipt. Current delivery is unverified. Nothing was resent or registered again.' } }),
    };
  }

  async function run<T>(action: string, input: ControlInput, options: ControlOptions, execute: (resolved: Awaited<ReturnType<Resolve>>) => Promise<T>) {
    if (action.startsWith('operation.')) {
      const { caller } = operationIdentity(options);
      await gate.assertOn(action);
      if (action === 'operation.read') return read(options, input);
      if (action !== 'operation.list') throw new OpenChamberControlError('Unknown operation query.', 400);
      await viewer(caller);
      return store.list(caller, input);
    }
    if (!protectedActions.includes(action) || !options.controlToolAuthorized) return execute(await resolveTarget(action, input, options));
    const identity = operationIdentity(options);
    await gate.assertOn(action);
    const key = operationRequestId(options);
    const binding: Binding = { ownWork: input.ownWork === true, callerMember: member(identity.caller), requiresBoard: input.boardId !== undefined };
    if (action === 'session.send') {
      binding.to = selector.safeParse(input.to).data;
      if (isRecord(input.to) && isString(input.to.peer)) binding.peer = peerHash(input.to.peer);
    }
    const { operation, fresh } = store.claim(identity, action, operationFingerprint(input, options.contextPoolFence), JSON.stringify(binding));
    if (!fresh) {
      const pending = running.get(key);
      if (pending) {
        await pending;
        await gate.assertOn(action);
      }
      return replay(store.get(identity.caller, operation.number), options, input);
    }
    let finish: (() => void) | undefined;
    const done = new Promise<void>(resolve => { finish = resolve; });
    running.set(key, done);
    const claim: Claim = { operation, binding, local: false };
    claims.set(options, claim);
    const previous = options.onDispatchReceipt;
    const previousMember = options.onDispatchMember;
    const board = action.startsWith('board.');
    if (!board) options.onDispatchReceipt = (result, stage, mark) => checkpoint(operation, binding, result, stage, mark);
    if (action === 'session.send') options.onDispatchMember = sessionId => bindMember(options, sessionId);
    let resolving = true;
    try {
      const resolved = await resolveTarget(action, input, options);
      resolving = false;
      const result = await execute(resolved);
      if (board) operation.receipt = JSON.stringify(postReceipt.parse(result));
      else if (!operation.receipt) checkpoint(operation, binding, result);
      else if (isRecord(result) && result.atDispatch) operation.receipt = JSON.stringify(dispatchReceipt.parse(result));
      if (!operation.receipt || binding.promptUnconfirmed) throw uncertain(operation);
      operation.state = 'completed';
      store.save(operation);
      return result;
    } catch (error) {
      const fields = controlErrorFields(error);
      const status = Number(fields?.statusCode);
      const created = operation.action === 'session.create' ? 'session-created' : operation.action === 'session.fork' ? 'fork-created' : undefined;
      if (claim.local && created && fields?.partial === true && fields.partialAction === created && !operation.receipt) {
        const sessionId = id.safeParse(fields.sessionId).data;
        if (sessionId && isString(fields.directory) && fields.directory) {
          binding.partialAction = created;
          binding.sessionId = sessionId;
          binding.directoryHash = directoryHash(fields.directory);
          binding.remote = isUnderNodesRoot(fields.directory);
          binding.member = member(sessionId);
          binding.owner = binding.ownWork ? operation.caller : null;
          operation.binding = JSON.stringify(binding);
          store.save(operation);
        }
      }
      const refused = status >= 400 && status < 499 && status !== 408 && claim.targetFailure !== 'after-selection';
      const verifying = (resolving && input.to !== undefined) || claim.targetFailure === 'before-selection';
      const lookupFailed = verifying && action === 'session.send' && status === 503;
      if (isExplicitControlError(fields) && !operation.receipt && !fields?.partial && fields?.code !== 'operation_unknown' && (refused || lookupFailed)) {
        operation.state = 'failed';
        store.save(operation);
        throw error;
      }
      if (fields?.partial) await checkDispatchLead(operation, binding);
      throw uncertain(operation, fields);
    } finally {
      options.onDispatchReceipt = previous;
      options.onDispatchMember = previousMember;
      claims.delete(options);
      running.delete(key);
      finish?.();
    }
  }
  return { run, bindTarget, completedPost, assignmentReceipts, close: store.close };
}
