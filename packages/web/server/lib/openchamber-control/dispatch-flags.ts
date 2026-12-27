import type { SessionInfo } from '@opencode/client';
import { asNonEmptyString, isBoolean, isRecord } from '../shared/guards.js';
import { OpenChamberControlError } from './error.js';
import type { ControlInput, SessionPayload } from './contracts.js';

export const resolveOwnFork = async (input: ControlInput, caller: string | undefined, readSession: (id: string) => Promise<SessionInfo>) => {
  const source = asNonEmptyString(caller);
  if (!source || (input.sessionId !== undefined && asNonEmptyString(input.sessionId) !== source)) {
    throw new OpenChamberControlError('An ownWork fork can only inherit the calling session. For a result from another session, pass returnResult: true with the prompt and omit ownWork.', 400);
  }
  if (input.messageId !== undefined || input.directory !== undefined || input.projectId !== undefined || input.target !== undefined || input.worktree !== undefined) {
    throw new OpenChamberControlError('An ownWork fork uses the whole settled history and directory of this session. Omit messageId, directory, projectId, target and worktree.', 400);
  }
  if (input.returnResult === false || input.wait === true) throw new OpenChamberControlError('An ownWork fork reports back automatically. Omit wait and returnResult.', 400);
  const session = await readSession(source);
  const metadata = session.metadata?.openchamber;
  if (session.parentID || (isRecord(metadata) && (metadata.kind === 'operator-child' || metadata.kind === 'workflow-agent'))) {
    throw new OpenChamberControlError('Start a supervised fork from a primary chat or lead.', 400);
  }
  const directory = asNonEmptyString(session.location?.directory);
  if (!directory) throw new OpenChamberControlError('Cannot determine the calling session’s directory.', 503);
  return { ...input, directory, sessionId: source, returnResult: input.returnResult === undefined ? true : input.returnResult };
};

export const dispatchSessions = (action: string, input: ControlInput, contextSessionId: string | undefined) => {
  const sessionID = asNonEmptyString(input.sessionId);
  const parentSessionID = asNonEmptyString(contextSessionId);
  const ownWork = input.ownWork === true;
  if (ownWork && !parentSessionID) throw new OpenChamberControlError('ownWork needs a calling session to nest the new session under', 400);
  if (ownWork && action === 'session.send') throw new OpenChamberControlError(sessionID === parentSessionID
    ? 'To prompt your own session, omit both ownWork and returnResult'
    : 'To get an answer back from session.send, pass returnResult: true with the prompt', 400);
  return { sessionID, parentSessionID, ownWork };
};

const dispatchMessageId = (action: string, input: ControlInput) => {
  const messageID = asNonEmptyString(input.messageId);
  if (action === 'session.fork' && messageID?.startsWith('question-answer:')) {
    throw new OpenChamberControlError('question-answer IDs are synthetic and cannot be used as session.fork messageId', 400);
  }
  if (action === 'session.fork' && messageID?.startsWith('page-answer:')) {
    throw new OpenChamberControlError('page-answer IDs are synthetic and cannot be used as session.fork messageId', 400);
  }
  return messageID;
};

export const checkDispatchFlags = (action: string, input: ControlInput) => {
  for (const name of ['wait', 'returnResult', 'ownWork', 'lead'] as const) {
    if (input[name] !== undefined && !isBoolean(input[name])) throw new OpenChamberControlError(`${name} must be a boolean`, 400);
  }
  if (input.lead !== true) return false;
  if (action !== 'session.create') {
    throw new OpenChamberControlError('lead applies only to session.create. Only the user turns an existing session into a lead, from its menu', 400);
  }
  if (input.ownWork === true) {
    throw new OpenChamberControlError('lead cannot be combined with ownWork: a lead is a session the user follows and talks to; create it without ownWork', 400);
  }
  return true;
};

const hasText = (value: unknown): value is string => Boolean(asNonEmptyString(value));

export function dispatchPayload(action: string, input: ControlInput, directory: string | null, sessionID: string | null, parentSessionID: string | null) {
  const messageID = dispatchMessageId(action, input);
  const payload: SessionPayload = {};
  if (directory) payload.directory = directory;
  if (hasText(input.projectId)) payload.projectId = input.projectId.trim();
  if (hasText(input.title)) payload.title = input.title.trim();
  if (hasText(input.prompt)) payload.prompt = input.prompt.trim();
  if (hasText(input.model)) payload.model = input.model.trim();
  if (hasText(input.agent)) payload.agent = input.agent.trim();
  if (hasText(input.variant)) payload.variant = input.variant.trim();
  if (input.goal === true) payload.goal = true;
  if (input.goalTokenBudget !== undefined) payload.goalTokenBudget = input.goalTokenBudget;
  if (hasText(input.worktree) || input.pullRequest !== undefined || hasText(input.existingBranch)) {
    const worktree: NonNullable<SessionPayload['worktree']> = {};
    if (hasText(input.worktree)) worktree.name = input.worktree.trim();
    if (hasText(input.branch)) worktree.branchName = input.branch.trim();
    if (hasText(input.startRef)) worktree.startRef = input.startRef.trim();
    if (hasText(input.existingBranch)) worktree.existingBranch = input.existingBranch.trim();
    payload.worktree = worktree;
  }
  if (isBoolean(input.setUpstream)) payload.setUpstream = input.setUpstream;
  if (input.pullRequest !== undefined) payload.pullRequest = input.pullRequest;
  if (parentSessionID && !(action === 'session.send' && sessionID === parentSessionID)) {
    payload.promptedBySessionId = parentSessionID;
  }
  if (messageID) payload.messageId = messageID;
  return payload;
}
