import type { ControlOptions } from '../openchamber-control/service.js';
import { asNonEmptyString, isBoolean, isRecord, isSafeInteger } from '../shared/object-guards.js';
import type { ControlInput } from '../openchamber-control/contracts.js';
import { usesBoard } from '../boards/runtime.js';

export interface AgentToolInput extends ControlInput {
  action?: unknown;
  overwrite?: unknown;
  script?: unknown;
  runId?: unknown;
  answer?: unknown;
  scope?: unknown;
  memoryId?: unknown;
  type?: unknown;
}

export interface AgentToolPayload {
  poolFence?: unknown;
  input?: AgentToolInput | null;
  tool?: unknown;
  contextWindow?: unknown;
  contextDirectory?: unknown;
  sessionID?: unknown;
  contextSessionId?: unknown;
  callID?: unknown;
  messageID?: unknown;
}

type Guards = Pick<typeof import('../shared/object-guards.js'), 'isRecord' | 'isBoolean' | 'isSafeInteger'>;

function readWindow(value: AgentToolPayload['contextWindow'], guards: Guards): ControlOptions['contextWindow'] {
  if (!guards.isRecord(value) || !guards.isBoolean(value.autoCompact)) return;
  const { autoCompact, inputLimit, compactionThreshold, estimatedPromptTokens } = value;
  const known = guards.isSafeInteger(inputLimit) && inputLimit > 0;
  return {
    autoCompact,
    ...(known && { inputLimit }),
    ...(autoCompact && known && guards.isSafeInteger(compactionThreshold) && compactionThreshold > 0 && compactionThreshold <= inputLimit && { compactionThreshold }),
    ...(guards.isSafeInteger(estimatedPromptTokens) && estimatedPromptTokens > 0 && { estimatedPromptTokens }),
  };
}

export const TEAM_WINDOW = `contextWindow: typeof args.action === "string" && ["lead.team", "team"].includes(args.action.trim())
              ? (${readWindow.toString()})(context.contextWindow, { isRecord: ${isRecord.toString()}, isBoolean: ${isBoolean.toString()}, isSafeInteger: ${isSafeInteger.toString()} })
              : undefined,`;

export function callContext(action: string, payload: AgentToolPayload, sessionId: string | null, options: ControlOptions) {
  const result = { ...options };
  const callId = asNonEmptyString(payload.callID);
  const messageId = asNonEmptyString(payload.messageID);
  if (sessionId) result.contextSessionId = sessionId;
  if (payload.tool === 'openchamber' && sessionId && callId && messageId) {
    result.controlToolAuthorized = true;
    result.contextMessageId = messageId;
  }
  if (sessionId && callId && payload.tool === 'openchamber' && (action === 'session.send' || payload.input?.ownWork === true || usesBoard(action, payload.input ?? {}))) result.boardToolAuthorized = true;
  if (callId) result.contextCallId = callId;
  if (action === 'lead.team' && payload.tool === 'openchamber' && sessionId && messageId && callId) {
    const snapshot = readWindow(payload.contextWindow, { isRecord, isBoolean, isSafeInteger });
    if (snapshot) result.contextWindow = snapshot;
  }
  if ((action === 'lead.publish' || action === 'lead.digest' || (action === 'report.send' && payload.poolFence)) && sessionId && messageId) result.contextMessageId = messageId;
  if (action === 'secret.run' && payload.tool === 'openchamber_secret') result.secretRunAuthorized = true;
  return result;
}
