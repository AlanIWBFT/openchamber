import { isRecord } from '../shared/guards.js';
import type { ControlInput } from './contracts.js';
import { OpenChamberControlError } from './error.js';

const page = ['after', 'limit'] as const;
const fields = new Map(Object.entries({
  'squad.message': ['to', 'text'],
  'squad.knowledge': ['knowledge', 'query', ...page],
  'squad.result': ['key', 'attempt', ...page],
  'squad.messages': page,
} satisfies Record<string, readonly (keyof ControlInput)[]>));

export function squadFields(action: string) {
  if (action === 'squad.list') return [];
  if (action === 'squad.create') return ['squad'];
  return ['squadId', 'squadName', 'squadRef', 'squad', ...(fields.get(action) ?? [])];
}

export function squadInput(action: string, input: ControlInput) {
  const flat = fields.get(action)?.filter(name => input[name] !== undefined);
  if (!flat?.length) return input;
  if (input.squad !== undefined && !isRecord(input.squad)) throw new OpenChamberControlError('squad must be an object', 400);
  const squad = new Map(Object.entries(input.squad ?? {}));
  const result = { ...input };
  for (const name of flat) {
    if (squad.has(name)) throw new OpenChamberControlError(`Use ${name} or squad.${name} only once`, 400);
    squad.set(name, input[name]);
    Reflect.deleteProperty(result, name);
  }
  return { ...result, squad: Object.fromEntries(squad) };
}

export const workerParameters = {
  squadId: { type: 'string' },
  squad: { type: 'object', additionalProperties: true },
  to: {
    type: 'object',
    properties: {
      task: { type: 'string' }, tasks: { type: 'array', items: { type: 'string' } },
      agent: { type: 'string' }, role: { type: 'string' }, group: { type: 'string' },
    },
    description: 'squad.message: one task, tasks, agent, role or group',
  },
  text: { type: 'string' },
  key: { type: 'string' },
  attempt: { type: 'integer', minimum: 1 },
  knowledge: { type: 'array', items: { type: 'string' } },
  after: { type: 'integer', minimum: 0 },
  query: { type: 'string' },
  limit: { type: 'integer', minimum: 1 },
  topic: { type: 'string', description: 'help: full action name' },
};
