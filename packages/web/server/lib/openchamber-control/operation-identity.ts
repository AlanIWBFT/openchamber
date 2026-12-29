import { createHash } from 'node:crypto';
import type { JsonValue } from '../shared/json-values.js';
import { asNonEmptyString, isRecord } from '../shared/object-guards.js';
import type { ControlInput, ControlOptions } from './contracts.js';
import { OpenChamberControlError } from './error.js';

export function operationIdentity(options: ControlOptions) {
  const caller = asNonEmptyString(options.contextSessionId);
  const message = asNonEmptyString(options.contextMessageId);
  const call = asNonEmptyString(options.contextCallId);
  if (!options.controlToolAuthorized || options.hubCaller || options.startedByExtension !== undefined ||
    !caller || !message || !call || [caller, message, call].some(id => id.includes('\0'))) {
    throw new OpenChamberControlError('Use the OpenChamber tool from the calling session.', 403);
  }
  return { caller, message, call };
}

export function operationRequestId(options: ControlOptions): string {
  const { caller, message, call } = operationIdentity(options);
  return createHash('sha256').update(JSON.stringify([caller, message, call])).digest('hex');
}

export function operationFingerprint(input: ControlInput, fence: string | undefined): string {
  const text = JSON.stringify([fence, input], (_key, value: JsonValue) =>
    isRecord(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  return createHash('sha256').update(text).digest('hex');
}
