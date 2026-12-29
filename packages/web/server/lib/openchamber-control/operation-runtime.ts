import { z } from 'zod';
import { ownerKeyOfSession } from '../dispatch-results/remote-owner.js';
import { isUnderNodesRoot } from '../nodes/paths.js';
import { isActionDenied } from '../opencode/permission-rules.js';
import { REVIEW_AGENT } from '../opencode/review-plugin.js';
import { readLead } from '../session-lead/metadata.js';
import { childOwnerOf } from '../session-lineage.js';
import { asNonEmptyString, isRecord, isString } from '../shared/object-guards.js';
import { isSpaceDirectory } from '../upstreams/remote-directory.js';
import type { Boards } from '../boards/runtime.js';
import type { ControlClient } from './opencode-client.js';
import type { ControlInput, ControlOptions } from './contracts.js';
import type { ControlDependencies } from './service.js';
import type { createSessionListing } from './session-listing.js';
import { createAgentToolGate } from './agent-tool-gate.js';
import { controlErrorFields, OpenChamberControlError, unverifiedSession } from './error.js';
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
  boards?: Pick<Boards, 'local' | 'sessionBinding' | 'checkPostReceipt' | 'lookupPostReceipt'>;
}

const id = z.string().min(1).max(256);
const selector = z.union([z.int().positive(), z.strictObject({ authorOf: z.int().positive() })]);
const bindingSchema = z.object({
  ownWork: z.boolean(), callerMember: id.nullable(),
  to: selector.optional(), peer: z.string().optional(), requiresBoard: z.boolean(),
  author: z.object({ boardId: id, memberId: id }).optional(),
  sessionId: id.optional(), owner: id.nullable().optional(), member: id.nullable().optional(),
  partialAction: z.enum(['session-created', 'fork-created']).optional(),
  remote: z.boolean().optional(), directoryHash: z.string().optional(), indexFailed: z.boolean().optional(), promptUnconfirmed: z.boolean().optional(),
});
type Binding = z.infer<typeof bindingSchema>;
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

  async function permitted(record: Awaited<ReturnType<typeof live>>) {
    const client = await getClient(record.location.directory).catch(() => { throw denied(); });
    const agent = record.agent ? (await client.agent.get({ agentID: record.agent }).catch(() => null))?.data : (await client.agent.list().catch(() => null))?.data[0];
    if (!agent?.permissions || isActionDenied([...agent.permissions, ...(record.permissions ?? [])], 'openchamber')) throw denied();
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

  function checkpoint<T>(operation: Operation, binding: Binding, result: T, stage?: 'index-failed') {
    if (stage === 'index-failed') {
      binding.indexFailed = true;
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

  async function recoverDispatch(operation: Operation, options: ControlOptions, request?: ControlInput) {
    const binding = bindingOf(operation);
    const receipt = operation.receipt ? dispatchReceipt.parse(JSON.parse(operation.receipt)) : undefined;
    const target = binding.sessionId;
    if (!target && !receipt) return;
    if (!target || binding.remote || (receipt && target !== receipt.sessionId)) throw denied();
    const record = await live(target);
    await permitted(record);
    const directory = record.location.directory;
    if ((binding.directoryHash && binding.directoryHash !== directoryHash(directory)) ||
      (childOwnerOf(record)?.sessionId ?? null) !== binding.owner || record.parentID) throw denied();
    if (operation.action === 'session.send') {
      const input: ControlInput = {};
      if (binding.to !== undefined) input.to = binding.to;
      else if (binding.peer) {
        if (!record.title || peerHash(record.title) !== binding.peer) throw denied();
        input.to = { peer: record.title };
      } else input.sessionId = target;
      if (binding.author && binding.requiresBoard) input.boardId = binding.author.boardId;
      const resolved = await resolveTarget(operation.action, request ?? input, options).catch(() => { throw denied(); });
      if (asNonEmptyString(resolved.input.sessionId) !== target || resolved.author?.memberId !== binding.author?.memberId ||
        resolved.author?.boardId !== binding.author?.boardId) throw denied();
      await resolved.recheck?.().catch(() => { throw denied(); });
    }
    const link = boards?.sessionBinding(target);
    if (link && link !== 'retired' && link.mark !== undefined && link.owner === operation.caller &&
      readLead((await live(operation.caller)).metadata)?.at !== link.mark) throw denied();
    if (binding.callerMember !== member(operation.caller) || binding.member !== member(target) ||
        (binding.requiresBoard && !binding.author && binding.member === null)) throw denied();
    return { receipt, target, directory, partialAction: binding.partialAction };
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
      if (bindingOf(operation).partialAction) {
        const result = await recoverDispatch(operation, options);
        if (result?.partialAction) throw uncertain(operation, {
          partial: true, partialAction: result.partialAction, sessionId: result.target, directory: result.directory,
        });
      }
      throw uncertain(operation);
    }
    const result = await recoverDispatch(operation, options, input);
    if (!result?.receipt) throw denied();
    return { ...result.receipt, directory: result.directory };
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
    if (!board) options.onDispatchReceipt = (result, stage) => checkpoint(operation, binding, result, stage);
    if (action === 'session.send') options.onDispatchMember = sessionId => bindMember(options, sessionId);
    let resolving = true;
    try {
      const resolved = await resolveTarget(action, input, options);
      resolving = false;
      const result = await execute(resolved);
      if (board) operation.receipt = JSON.stringify(postReceipt.parse(result));
      else if (!operation.receipt) checkpoint(operation, binding, result);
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
      const lookupFailed = verifying && action === 'session.send' && status === 503 && error instanceof OpenChamberControlError;
      if (!operation.receipt && !fields?.partial && fields?.code !== 'operation_unknown' && (refused || lookupFailed)) {
        operation.state = 'failed';
        store.save(operation);
        throw error;
      }
      throw uncertain(operation, fields);
    } finally {
      options.onDispatchReceipt = previous;
      options.onDispatchMember = previousMember;
      claims.delete(options);
      running.delete(key);
      finish?.();
    }
  }
  return { run, bindTarget, close: store.close };
}
