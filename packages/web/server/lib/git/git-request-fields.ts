import { isString } from '../shared/guards.js';
import type { NextFunction, Request, Response } from '../shared/http-contracts.js';
import type { JsonValue } from '../shared/json-values.js';

export type UncheckedFields = {
  readonly operation?: unknown; readonly passphrase?: unknown; readonly candidateId?: unknown;
  readonly expectedFingerprint?: unknown; readonly confirmed?: unknown; readonly directory?: unknown;
  readonly destinationPath?: unknown; readonly digest?: unknown; readonly decision?: unknown;
  readonly fields?: unknown; readonly directories?: unknown; readonly shas?: unknown;
  readonly tempWorktreePath?: unknown; readonly plan?: unknown; readonly state?: unknown;
  readonly repoRoot?: unknown; readonly sourceBranch?: unknown; readonly targetBranch?: unknown;
  readonly commits?: unknown; readonly targetSha?: unknown; readonly pickBase?: unknown; readonly skippedCommits?: unknown; readonly remainingCommits?: unknown;
  readonly currentCommit?: unknown; readonly paths?: unknown; readonly staged?: unknown; readonly context?: unknown;
  readonly path?: unknown; readonly scope?: unknown; readonly patch?: unknown; readonly action?: unknown;
  readonly refs?: unknown; readonly remote?: unknown; readonly expectedHead?: unknown; readonly onto?: unknown;
  readonly branch?: unknown; readonly message?: unknown; readonly addAll?: unknown; readonly files?: unknown;
  readonly stageFiles?: unknown; readonly branches?: unknown; readonly name?: unknown; readonly startPoint?: unknown;
  readonly force?: unknown; readonly oldName?: unknown; readonly newName?: unknown; readonly hash?: unknown;
  readonly mode?: unknown; readonly deleteLocalBranch?: unknown; readonly teardownCommand?: unknown;
  readonly ref?: unknown; readonly id?: unknown; readonly sessionIds?: unknown; readonly title?: unknown;
  readonly deleteBranch?: unknown; readonly worktreeRoot?: unknown; readonly user?: unknown;
  readonly login?: unknown; readonly username?: unknown;
};
type ErrorFields = {
  rangeFetch?: unknown;
  readonly message?: unknown; readonly code?: unknown; readonly status?: unknown; readonly statusCode?: unknown;
  readonly reason?: unknown; readonly stderr?: unknown; readonly stdout?: unknown; readonly remoteName?: unknown;
};
export type RouteHandler = (req: Request, res: Response, next: NextFunction) => Promise<void | Response>;

const hasFields = (value: unknown): value is UncheckedFields => value !== null && value !== undefined;
const hasErrorFields = (value: unknown): value is ErrorFields => value !== null && value !== undefined;
export const fieldsOf = <Value>(value: Value) => (hasFields(value) ? value : undefined);
export const requiredFields = <Value>(value: Value) => {
  if (!hasFields(value)) throw new TypeError('Request body is missing');
  return value;
};
export const errorFields = <Value>(error: Value) => (hasErrorFields(error) ? error : undefined);
export const messageOf = <Value>(error: Value) => errorFields(error)?.message;
export const statusOf = <Value>(error: Value) => {
  const status = errorFields(error)?.status;
  return isInteger(status) ? status : undefined;
};
export const textOf = <Value>(value: Value) => (isString(value) ? value : undefined);
export const isInteger = (value: unknown): value is number => Number.isInteger(value);
const isJsonScalar = (value: unknown): value is null | string | number | boolean => value === null
  || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
const isJsonContainer = (value: unknown): value is object => typeof value === 'object' && value !== null;
const isJsonValue = (value: unknown): value is JsonValue => {
  const pending: unknown[] = [value];
  while (pending.length) {
    const current = pending.pop();
    if (isJsonScalar(current)) continue;
    if (!isJsonContainer(current)) return false;
    for (const item of Array.isArray(current) ? current : Object.values(current)) pending.push(item);
  }
  return true;
};
export const jsonBody = <Value>(value: Value) => (isJsonValue(value) ? value : null);
