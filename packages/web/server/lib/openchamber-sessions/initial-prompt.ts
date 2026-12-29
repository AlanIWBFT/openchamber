import { asControlError, OpenChamberControlError } from '../openchamber-control/error.js';
import { childOwnerOf } from '../session-lineage.js';
import { asNonEmptyString } from '../shared/guards.js';
import { pendingForkOwner } from './fork-inheritance.js';
import type { CommandPosition } from './command-position.js';
import type { CreateOptions } from './create-session.js';
import type { SessionClient } from './opencode-client-contract.js';
import type { SessionMetadata } from './session-metadata-store.js';

type Message = Awaited<ReturnType<SessionClient['message']['list']>>['data'][number];

const latestCompletedAssistantMessageID = async (client: SessionClient, sessionID: string) => {
  const page = await client.message.list({ sessionID, limit: 100, order: 'desc' }).catch(() => null);
  if (!Array.isArray(page?.data)) return null;
  let latest: Message | null = null;
  for (const message of page.data) {
    if (message?.type !== 'assistant' || !Number.isFinite(message?.time?.completed)) continue;
    if (!latest || (message.time.created || 0) >= (latest.time?.created || 0)) latest = message;
  }
  return asNonEmptyString(latest?.id);
};

export const checkSendOwner = (metadata: SessionMetadata | undefined, senderSessionId: string | null): { ownedBySender?: true } => {
  if (pendingForkOwner(metadata)) {
    throw new OpenChamberControlError('This supervised fork has not finished setup. If setup failed, start a new fork from the parent session.', 409);
  }
  const owner = childOwnerOf({ metadata });
  return owner?.kind === 'local' && owner.sessionId === senderSessionId ? { ownedBySender: true } : {};
};

export const readPromptBaseline = async (client: SessionClient, sessionID: string, supervisedFork: boolean) => {
  const inheritedThrough = supervisedFork ? (await client.message.list({ sessionID, limit: 1, order: 'desc' })).data[0]?.id : undefined;
  const baselineAssistantMessageId = supervisedFork ? null : await latestCompletedAssistantMessageID(client, sessionID);
  const baselineIdleRecordId = await client.message.list({ sessionID, type: 'idle', limit: 1, order: 'desc' })
    .then((page) => page.data.find((record) => record.type === 'idle')?.id ?? null)
    .catch(() => undefined);
  if (supervisedFork && baselineIdleRecordId === undefined) throw new OpenChamberControlError('Cannot identify the end of the inherited history. No prompt was sent.', 503);
  return { inheritedThrough, baselineAssistantMessageId, baselineIdleRecordId };
};

export interface InitialPromptResult {
  assignmentId?: string;
  commandPosition?: CommandPosition;
  promptDispatched: boolean;
  dispatchedAsCommand: boolean;
  promptError?: string;
}

export const promptReceipt = ({ assignmentId, promptDispatched, dispatchedAsCommand }: InitialPromptResult) => {
  const receipt: InitialPromptResult = { promptDispatched, dispatchedAsCommand };
  if (assignmentId) receipt.assignmentId = assignmentId;
  return receipt;
};

interface InitialPromptContext {
  sessionID: string;
  directory: string;
  beforePrompt: CreateOptions['beforePrompt'];
  grantBoard: CreateOptions['grantBoard'];
  bindLocalSlot: CreateOptions['bindLocalSlot'];
}

export const dispatchInitialPrompt = async <Selection>(
  selection: Selection,
  { sessionID, directory, beforePrompt, grantBoard, bindLocalSlot }: InitialPromptContext,
  send: (() => Promise<Selection & InitialPromptResult>) | undefined,
): Promise<Selection & InitialPromptResult> => {
  const empty = { ...selection, promptDispatched: false, dispatchedAsCommand: false };
  let bound = false;
  try {
    bindLocalSlot?.(sessionID);
    bound = true;
    await beforePrompt?.(sessionID);
    if (send) return await send();
    await grantBoard?.(sessionID);
    return empty;
  } catch (error) {
    const failure = asControlError(error, 'Could not start the prompt');
    if (bound && (beforePrompt || grantBoard)) return { ...empty, promptError: failure.message };
    throw new OpenChamberControlError(failure.message, failure.statusCode, {
      partial: true, partialAction: 'session-created', sessionId: sessionID, directory,
    });
  }
};
