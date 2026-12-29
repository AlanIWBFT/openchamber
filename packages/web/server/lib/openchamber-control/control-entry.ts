import { usesBoard } from '../boards/runtime.js';
import { obsoleteGroupError } from '../boards/actions.js';
import { asNonEmptyString } from '../shared/guards.js';
import { createWorkerGate } from './squad-worker.js';
import { createOperations } from './operation-runtime.js';
import { resolveOwnFork } from './dispatch-flags.js';
import { withAssignment } from './assignment.js';
import { OpenChamberControlError } from './error.js';
import { controlHelp } from './help.js';
import type { ControlDependencies } from './service.js';
import type { ControlInput, ControlOptions } from './contracts.js';
import type { ControlClient } from './opencode-client.js';
import type { createSessionListing } from './session-listing.js';
import type { Boards } from '../boards/runtime.js';

type Placement = NonNullable<Parameters<ControlDependencies['sessionService']['create']>[1]>;
type ResolvedTarget = Awaited<ReturnType<EntryDependencies['sessions']['resolveTarget']>>;
type Here<T> = (action: string, input: ControlInput, directory: ControlInput['directory'], options: ControlOptions, placement?: Placement) => Promise<T>;
type EntryDependencies = Pick<ControlDependencies, 'dataDir' | 'poolRuntime' | 'boards' | 'readSettingsFromDiskMigrated' | 'leadActions' | 'machineWork' | 'sessionService'> & {
  sessions: Pick<ReturnType<typeof createSessionListing>, 'resolveTarget'>;
  isHiddenSession: NonNullable<ControlDependencies['isHiddenSession']>;
  getClient: (directory?: string | null) => Promise<ControlClient>;
  now: () => number;
};

export function assertSingleScope(input: ControlInput) {
  if (asNonEmptyString(input.projectId) && asNonEmptyString(input.directory)) {
    throw new OpenChamberControlError('Provide only one of projectId or directory', 400);
  }
}

async function localSend(input: ControlInput, directory: string, service: ControlDependencies['sessionService']) {
  assertSingleScope(input);
  const projectId = asNonEmptyString(input.projectId);
  const named = asNonEmptyString(input.directory);
  const scoped = { ...input, directory };
  delete scoped.projectId;
  if (!projectId && (!named || named === directory)) return scoped;
  const requested = await service.resolveDirectory({ projectId, directory: named });
  if (requested === directory || requested === await service.resolveDirectory({ directory })) return scoped;
  const project = await service.projectPathFor(directory);
  if (requested === project || (project !== directory && requested === await service.resolveDirectory({ directory: project }))) return scoped;
  throw new OpenChamberControlError('Use the session directory or its project, or omit the scope.', 400);
}

export function prepareSend(boards: Boards | undefined, input: ControlInput, options: ControlOptions) {
  if (!boards && !options.recheckSessionTarget) return;
  return async (owned: boolean) => {
    const dispatch = await boards?.dispatch('session.send', input, options, owned);
    const grant = dispatch?.grantBoard;
    const { onDispatchMember, recheckSessionTarget } = options;
    if (!recheckSessionTarget && !onDispatchMember) return dispatch;
    return {
      ...dispatch,
      ...(recheckSessionTarget && { recheckSessionTarget }),
      ...(grant && onDispatchMember && { grantBoard: async (id: string) => {
        const member = await grant(id);
        onDispatchMember(id);
        return member;
      } }),
    };
  };
}

export function createControlEntry({ dataDir, getClient, isHiddenSession, readSettingsFromDiskMigrated, sessions, sessionService, boards, poolRuntime, leadActions, machineWork, now }: EntryDependencies) {
  const worker = createWorkerGate(poolRuntime);
  const operations = dataDir ? createOperations({
    dataDir, getClient, isHiddenSession, readSettingsFromDiskMigrated, resolveTarget: sessions.resolveTarget, ...(boards && { boards }),
  }) : undefined;

  const route = async <T>(action: string, raw: ControlInput, directory: ControlInput['directory'], caller: ControlOptions, here: Here<T>, resolved: ResolvedTarget) => {
    const { input, recheck } = resolved;
    const options = recheck ? { ...caller, recheckSessionTarget: recheck } : caller;
    let placement: Placement | undefined;
    if (usesBoard(action, input)) {
      if (!boards) throw new OpenChamberControlError('Local boards are unavailable', 403);
      const prepared = await boards.prepare(action, input, options, operations?.completedPost);
      if ('result' in prepared) return prepared.result;
      if (prepared.grantBoard) placement = { grantBoard: prepared.grantBoard };
    }
    const local = async (next: ControlInput, folder: ControlInput['directory'], selected = placement) => {
      const bound = await operations?.bindTarget(caller, { ...resolved, input: next });
      if (!bound) return here(action, next, folder, options, selected);
      const scoped = await localSend(next, bound.directory, sessionService);
      return here(action, scoped, folder, { ...options, recheckSessionTarget: bound.recheck }, selected);
    };
    if (action === 'session.fork' && input.ownWork === true) {
      const fork = await resolveOwnFork(input, options.hubCaller ? undefined : options.contextSessionId, async sessionID => (await getClient()).session.get({ sessionID }));
      return withAssignment(action, fork, options, leadActions ?? null, now, () => local(fork, fork.directory));
    }
    const localTarget = action.startsWith('session.') && raw.to !== undefined;
    return withAssignment(action, input, options, leadActions ?? null, now, async () => machineWork && !options.hubCaller && !localTarget
      ? machineWork.route(action, input, directory, options, (next = input, chosenByAuto, bindLocalSlot) =>
        local(next, directory, chosenByAuto ? { chosenByAuto, bindLocalSlot } : placement))
      : local(input, directory));
  };

  const execute = async <T>(action: string, input: ControlInput, directory: ControlInput['directory'], options: ControlOptions, here: Here<T>) => {
    await worker.assertAllowed(action, options);
    if ('workGroup' in input) throw new OpenChamberControlError(obsoleteGroupError, 400);
    if (action === 'help') return controlHelp(input.topic, options, worker.assertAllowed, boards);
    if (action.startsWith('operation.') && !operations) throw new OpenChamberControlError('Operation history is unavailable', 503);
    const run = (resolved: ResolvedTarget) => route(action, input, directory, options, here, resolved);
    return operations ? operations.run(action, input, options, run) : run(await sessions.resolveTarget(action, input, options));
  };
  return { execute, worker, operationRecovery: Boolean(operations), assignmentReceipts: operations?.assignmentReceipts, close: () => operations?.close() };
}
