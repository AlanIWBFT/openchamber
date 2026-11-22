import { isString } from '../shared/object-guards.js';

type UsageModelGroupInput = {
  customGroups?: unknown;
  modelAssignments?: unknown;
  renamedGroups?: unknown;
};
type UsageGroupInput = {
  id?: unknown;
  label?: unknown;
  models?: unknown;
  order?: unknown;
};
const hasUsageGroupFields = (value: unknown): value is UsageGroupInput => Boolean(value);
export const hasUsageModelGroupFields = (value: unknown): value is UsageModelGroupInput => value != null;
export const hasUsageGroupLabels = (value: unknown): value is { id: string; label: string; models?: unknown; order?: unknown } => {
  if (!hasUsageGroupFields(value)) return false;
  return isString(value.id) && isString(value.label);
};
