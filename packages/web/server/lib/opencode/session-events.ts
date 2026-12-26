import { isNumber, isString } from '../shared/object-guards.js';
import type { JsonValue } from '../shared/json-values.js';

export interface EventFields {
  type?: JsonValue | undefined;
  id?: JsonValue | undefined;
  properties?: JsonValue | undefined;
  status?: JsonValue | undefined;
  info?: JsonValue | undefined;
  sessionID?: JsonValue | undefined;
  turnStartedAt?: JsonValue | undefined;
  attempt?: JsonValue | undefined;
  message?: JsonValue | undefined;
  next?: JsonValue | undefined;
  form?: JsonValue | undefined;
  requestID?: JsonValue | undefined;
  formID?: JsonValue | undefined;
  role?: JsonValue | undefined;
  error?: JsonValue | undefined;
  tokens?: JsonValue | undefined;
  total?: JsonValue | undefined;
  cache?: JsonValue | undefined;
  input?: JsonValue | undefined;
  output?: JsonValue | undefined;
  read?: JsonValue | undefined;
  reasoning?: JsonValue | undefined;
  write?: JsonValue | undefined;
}

export const isEventObject = (value: unknown): value is EventFields => Boolean(value && typeof value === 'object');
const hasEventFields = (value: unknown): value is EventFields => value != null;
export const eventFields = <Value>(value: Value) => hasEventFields(value) ? value : undefined;
export const isFiniteNumber = (value: unknown): value is number => Number.isFinite(value);
export const readRequestId = <Value>(value: Value) => (isString(value) && value.trim() ? value.trim() : '');

const count = (value: JsonValue | undefined) => isFiniteNumber(value) && value >= 0 ? value : null;

export const contextUsage = (tokens: EventFields) => {
  const cache = eventFields(tokens.cache);
  const input = count(tokens.input);
  const read = count(cache?.read);
  const write = count(cache?.write);
  const output = count(tokens.output);
  const reasoning = count(tokens.reasoning);
  const prompt = (input ?? 0) + (read ?? 0) + (write ?? 0);
  const sum = prompt + (output ?? 0) + (reasoning ?? 0);
  const total = count(tokens.total) || sum;
  const complete = input !== null && read !== null && write !== null && output !== null && reasoning !== null;
  return { total, inputTokens: complete && total === sum && prompt > 0 ? prompt : null };
};

export const extractSessionStatusUpdate = (input: JsonValue | undefined) => {
  const payload = eventFields(input);
  if (!payload || payload.type !== 'session.status') return null;

  const properties = isEventObject(payload.properties) ? payload.properties : {};
  const status = isEventObject(properties.status) ? properties.status : {};
  const info = isEventObject(properties.info) ? properties.info : {};
  const sessionId = readRequestId(properties.sessionID);
  const type = isString(status.type) ? status.type.trim() : readRequestId(info.type);
  if (!sessionId || !type) return null;

  return {
    sessionId,
    type,
    turnStartedAt: isFiniteNumber(properties.turnStartedAt) ? properties.turnStartedAt : null,
    attempt: isNumber(status.attempt) ? status.attempt : (isNumber(info.attempt) ? info.attempt : undefined),
    message: isString(status.message) ? status.message : (isString(info.message) ? info.message : undefined),
    next: isNumber(status.next) ? status.next : (isNumber(info.next) ? info.next : undefined),
  };
};
