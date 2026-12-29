import { sentPromptOf } from '../dispatch-results/asked.js';
import type { createDispatchResultsRuntime } from '../dispatch-results/runtime.js';
import { asNonEmptyString, isRecord } from '../shared/guards.js';
import type { ControlInput, SessionActionResult } from './contracts.js';
import { OpenChamberControlError } from './error.js';

const RESULT_PENDING_NOTE = 'The answer will be delivered to you automatically. Do not poll or sleep. Continue other work or end your turn. '
  + 'ownWork follows later answers until archive or an answered, idle session yields its place at the 200-session limit. Then use session.messages.';

interface ResultReturnsDependencies {
  dispatchResults: ReturnType<typeof createDispatchResultsRuntime> | null;
  readSession: (sessionID: string) => Promise<{ metadata?: { openchamber?: unknown } | undefined }>;
}

export const publicSessionResult = (result: SessionActionResult, input: ControlInput, returningResult: boolean) => {
  const receipt = { ...result };
  delete receipt.baselineAssistantMessageId;
  delete receipt.ownedBySender;
  delete receipt.inheritedThrough;
  if (input.remoteOwner === undefined) delete receipt.commandPosition;
  if (returningResult || input.remoteOwner === undefined) delete receipt.baselineIdleRecordId;
  return receipt;
};

export const createResultReturns = ({ dispatchResults, readSession }: ResultReturnsDependencies) => {
  const assertReturnResult = (action: string, input: ControlInput, parentSessionID: string | null) => {
    if (input.wait === true) throw new OpenChamberControlError('returnResult cannot be combined with wait', 400);
    if (!dispatchResults) throw new OpenChamberControlError('Returning a session result is not available on this server', 503);
    if (!parentSessionID) throw new OpenChamberControlError('returnResult needs a calling session to deliver the result to', 400);
    if (!asNonEmptyString(input.prompt)) throw new OpenChamberControlError('returnResult requires prompt', 400);
    if (action === 'session.send' && asNonEmptyString(input.sessionId) === parentSessionID) {
      throw new OpenChamberControlError('returnResult cannot deliver a session\'s result to itself', 400);
    }
    return { dispatchResults, parentSessionID, ownedStart: input.ownWork === true ? action : undefined };
  };

  const scheduleResultDelivery = async (result: SessionActionResult, delivery: ReturnType<typeof assertReturnResult>, dispatchedAt: number, chosenByAuto?: true):
    Promise<NonNullable<SessionActionResult['resultDelivery']>> => {
    const { parentSessionID, ownedStart } = delivery;
    const afterIdleId = ownedStart === 'session.create' ? null : result.baselineIdleRecordId;
    if (result.promptDispatched !== true) {
      return { status: 'not-scheduled', reason: 'Prompt dispatch was not confirmed. Check session.messages before retrying.' };
    }
    try {
      const sent = 'action' in result && result.action === 'send';
      const sentSession = sent ? await readSession(result.sessionId).catch(() => null) : null;
      const placement = sentSession?.metadata?.openchamber;
      const registration: Parameters<typeof delivery.dispatchResults.register>[0] = {
        parentSessionId: parentSessionID,
        sessionId: result.sessionId,
        dispatchedAt,
      };
      if (ownedStart || result.ownedBySender) registration.requiresOwner = true;
      if (afterIdleId !== undefined) registration.afterIdleId = afterIdleId;
      if (result.inheritedThrough) registration.inheritedThrough = result.inheritedThrough;
      const prompt = sent ? sentPromptOf(result) : undefined;
      if (prompt) registration.prompt = prompt;
      if (chosenByAuto || (isRecord(placement) && placement.chosenByAuto === true)) registration.chosenByAuto = true;
      await delivery.dispatchResults.register(registration);
      return { status: 'pending', registered: true, note: RESULT_PENDING_NOTE };
    } catch (error) {
      return {
        status: 'not-scheduled',
        reason: `Prompt dispatched. Result registration failed: ${error instanceof Error ? error.message : String(error)}. Do not resend or wait for a wake. Read the answer with session.messages.`,
      };
    }
  };

  const noteParentMessage = async (result: SessionActionResult, parentSessionId: string, dispatchedAt: number) => {
    const prompt = result.promptDispatched ? sentPromptOf(result) : undefined;
    if (!prompt || !dispatchResults) return;
    await dispatchResults.noteParentMessage({ parentSessionId, sessionId: result.sessionId, dispatchedAt, prompt }).catch((error: Error) => {
      console.warn(`[OpenChamberControl] could not note a message to ${result.sessionId}; its answer may stay quiet:`, error.message);
    });
  };

  return { assertReturnResult, scheduleResultDelivery, noteParentMessage };
};
