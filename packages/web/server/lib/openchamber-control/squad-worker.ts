import type { createPoolServer } from '../pools/server.js';
import { workerActions, workerLink } from '../pools/worker-policy.js';
import { storedId } from '../pools/names.js';
import { isActionDenied } from '../opencode/permission-rules.js';
import { asNonEmptyString, isRecord, isString } from '../shared/guards.js';
import type { ControlInput, ControlOptions } from './contracts.js';
import { OpenChamberControlError } from './error.js';
import { operationIdentity } from './operation-identity.js';
import { ACTIONS_BY_TOOL } from './actions.js';
import { participantActions } from '../boards/actions.js';

export type SquadControl = Pick<ReturnType<typeof createPoolServer>, 'executeAction' | 'readCaller'>;

const workTools = ['openchamber_web', 'openchamber_memory', 'openchamber_knowledge', 'openchamber_image',
  'openchamber_usage', 'openchamber_terminal', 'openchamber_actions'];

const stale = () => new OpenChamberControlError('No current claim for this squad worker', 403);

function binding(session: Awaited<ReturnType<SquadControl['readCaller']>>, options: ControlOptions) {
  const link = workerLink(session.metadata);
  const poolFence = options.contextPoolFence;
  const squadId = asNonEmptyString(link?.poolId);
  const parent = asNonEmptyString(link?.parentID);
  if (session.parentID || session.id !== options.contextSessionId || !link || !squadId || !parent || !poolFence || link.poolFence !== poolFence) throw stale();
  if (link.parentKind === 'run') {
    const remote = link.remoteOwner;
    if (parent !== squadId || !isRecord(remote) || remote.sessionId !== squadId) throw stale();
    const workerHub = asNonEmptyString(remote.hub);
    if (!workerHub) throw stale();
    return { squadId, poolFence, workerHub };
  }
  if (link.remoteOwner !== undefined || link.parentKind !== undefined) throw stale();
  return { squadId, poolFence, workerOwner: parent };
}

function callIdentity({ contextMessageId, contextCallId }: ControlOptions) {
  return contextMessageId && contextCallId ? JSON.stringify([contextMessageId, contextCallId]) : undefined;
}

export function createWorkerGate(squads?: SquadControl) {
  const assertAllowed = async (action: string, options: ControlOptions) => {
    const sessionId = asNonEmptyString(options.contextSessionId);
    if (!squads || !sessionId || options.hubCaller || workerActions.includes(action) || action === 'help') return;
    if (action === 'report.send' && options.contextPoolFence) return;
    if (options.boardToolAuthorized && options.contextPoolFence && participantActions.some(item => item.action === action)) return;
    const session = await squads.readCaller(sessionId);
    if (workerLink(session.metadata)) {
      const tool = workTools.find(name => ACTIONS_BY_TOOL[name]?.includes(action));
      if (tool && action !== 'knowledge.show' && !isActionDenied(session.permissions ?? [], tool)) return;
      throw new OpenChamberControlError('Squad workers cannot use this action. Send questions to the owner with openchamber_report.', 403);
    }
  };
  const squad = async (action: string, input: ControlInput, options: ControlOptions) => {
    const sessionId = asNonEmptyString(options.contextSessionId);
    if (!squads || !sessionId || options.hubCaller || options.startedByExtension !== undefined) throw new OpenChamberControlError('Squads require a calling session', 403);
    const { squadId, squadRef, squadName, squad } = input;
    if (isRecord(squad) && ['squadId', 'squadRef', 'squadName', 'poolId', 'poolFence'].some(key => Object.hasOwn(squad, key))) {
      throw new OpenChamberControlError('Pass a squad selector only at the top level', 400);
    }
    const session = await squads.readCaller(sessionId);
    if (session.id !== sessionId || isActionDenied(session.permissions ?? [], 'openchamber')) throw stale();
    const poolReportId = action === 'squad.message' ? callIdentity(options) : undefined;
    const implicit = squadId === undefined && action !== 'squad.create' && action !== 'squad.list';
    const worker = workerLink(session.metadata);
    if (worker && !session.parentID && action === 'squad.knowledge' && worker.poolFence === undefined && options.contextPoolFence === undefined &&
        isString(squadId) && storedId(squadId) === worker.poolId && squadRef === undefined && squadName === undefined &&
        worker.parentKind === undefined && worker.remoteOwner === undefined) {
      return squads.executeAction(action, { squadId, squad, workerOwner: asNonEmptyString(worker.parentID) ?? undefined }, sessionId);
    }
    if (implicit || squadName !== undefined || squadRef !== undefined || worker || options.contextPoolFence !== undefined) operationIdentity(options);
    if (options.contextPoolFence !== undefined || worker) {
      const current = binding(session, options);
      if (!workerActions.includes(action) || squadName !== undefined || squadRef !== undefined ||
          (squadId !== undefined && (!isString(squadId) || storedId(squadId) !== current.squadId))) throw stale();
      return squads.executeAction(action, { ...current, squad, poolReportId }, sessionId);
    }
    const link = session.metadata?.openchamber;
    if (session.parentID || (isRecord(link) && link.kind === 'workflow-agent')) throw stale();
    return squads.executeAction(action, { squad, squadId, squadRef, squadName, poolReportId }, sessionId);
  };
  const report = async (input: ControlInput, options: ControlOptions) => {
    const { contextSessionId: sessionId } = options;
    if (!squads || !sessionId || options.hubCaller || options.startedByExtension !== undefined) throw new OpenChamberControlError('Squad reporting is unavailable', 403);
    const session = await squads.readCaller(sessionId);
    if (isActionDenied(session.permissions ?? [], 'openchamber_report')) throw stale();
    const squad = Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'action'));
    return squads.executeAction('report.send', { ...binding(session, options), poolReportId: callIdentity(options), squad }, sessionId);
  };
  return { assertAllowed, squad, report };
}
