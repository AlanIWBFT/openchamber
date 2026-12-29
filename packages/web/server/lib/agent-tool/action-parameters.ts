import type { ControlInput } from '../openchamber-control/contracts.js';
import { asNonEmptyString, isRecord, isSafeInteger } from '../shared/object-guards.js';
import { squadActions } from '../pools/actions.js';
import { boardActionFields, obsoleteGroupError } from '../boards/actions.js';
import { squadFields } from '../openchamber-control/squad-input.js';
import { SCHEDULE_PARAMETER_NAMES } from './schedule-parameters.js';

export const LINK_PARAMETER = {
  type: 'object',
  properties: {
    url: { type: 'string' },
    title: { type: 'string' },
    kind: { type: 'string', enum: ['change', 'issue'], description: 'change: pull, merge or change request. issue: task or ticket' },
    identifier: { type: 'string', description: 'Short label such as !42 or OPS-7' },
  },
  required: ['url', 'title', 'kind'],
  additionalProperties: true,
};

const project = ['projectId', 'directory'];
const session = [...project, 'sessionId'];
const dispatch = ['prompt', 'model', 'agent', 'variant', 'goal', 'goalTokenBudget', 'returnResult', 'directionId', 'direction'];
const checkout = ['worktree', 'branch', 'startRef', 'existingBranch', 'folder'];
const task = [...project, 'taskId', 'target'];
const target = ['ref', 'selector'];
const browser = ['tabId', 'dialog'];

export const SECRET_RUN_FIELDS = ['program', 'args', 'reason', 'inputs', 'timeoutMs'];

export const ACTION_PARAMETER_NAMES = new Map(Object.entries({
  ...boardActionFields,
  ...Object.fromEntries(squadActions.map(({ action }) => [action, squadFields(action)])),
  help: ['topic'],
  'operation.list': ['filterAction', 'state', 'limit', 'before'],
  'operation.read': ['operation', 'raw'],
  'projects.list': ['target'],
  'models.list': ['target'],
  'models.search': ['directory', 'query', 'provider', 'all', 'limit', 'offset', 'target'],
  'machines.list': [],
  'session.list': [...project, 'limit', 'all', 'query', 'inWork', 'busy', 'mine', 'peers', 'leads', 'children', 'withStatus', 'target'],
  'session.archive': ['sessionId', 'to'],
  'session.interrupt': ['sessionId', 'to'],
  'session.markDone': ['sessionId'],
  'session.track': ['sessionId'],
  'session.create': [...project, ...dispatch, ...checkout, 'title', 'setUpstream', 'pullRequest', 'ownWork', 'lead', 'target', 'boardId', 'independentReview'],
  'session.send': [...session, ...dispatch, 'to', 'boardId'],
  'session.fork': [...session, ...dispatch, 'messageId', 'ownWork', 'boardId'],
  'session.status': [...session, 'to'],
  'session.messages': [...session, 'to', 'lastAssistant', 'all', 'last', 'limit', 'role'],
  'session.moveToWorktree': [...session, ...checkout, 'carry'],
  'session.link': [...session, 'link', 'url', 'title', 'kind', 'identifier'],
  'session.unlink': [...session, 'link', 'url', 'title', 'kind', 'identifier'],
  'wait.list': [],
  'watch.start': ['watchId', 'mode', 'childIds', 'minutes', 'providerId', 'window', 'remainingPercent', 'reset'],
  'watch.list': [],
  'watch.read': ['watchId', 'batchId', 'reportId', 'compact', 'cursor', 'limit', 'member', 'direction'],
  'watch.stop': ['watchId', 'ref', 'all'],
  'wait.start': ['source', 'args'],
  'wait.stop': ['waitId', 'url', 'ref', 'all'],
  'work.name': ['sessionId', 'title', 'branch'],
  'lead.brief': [...session, 'brief', 'edits', 'strands', 'direction', 'text', 'close'],
  'lead.publish': [],
  'lead.team': ['compact'],
  'lead.decisions': [...session, 'topic', 'decision', 'reason', 'supersedes', 'directionId', 'direction', 'before'],
  'lead.digest': [...session, 'questions', 'tracks', 'news', 'suggestions', 'direction', 'cursor', 'limit'],
  'file.open': ['path', 'directory'],
  'folder.list': project,
  'folder.create': [...project, 'name', 'parentId'],
  'folder.move': [...session, 'folder'],
  'schedule.list': [...project, 'target'],
  'schedule.create': SCHEDULE_PARAMETER_NAMES.filter((name) => name !== 'taskId'),
  'schedule.update': SCHEDULE_PARAMETER_NAMES,
  'schedule.run': task,
  'schedule.delete': task,
  'schedule.toggle': [...task, 'disabled'],
  'browser.open': [...browser, 'url', 'viewport', 'newTab'],
  'browser.snapshot': [...browser, 'selector'],
  'browser.click': [...browser, ...target, 'text'],
  'browser.hover': [...browser, ...target, 'text'],
  'browser.type': [...browser, ...target, 'value', 'submit'],
  'browser.press': [...browser, ...target, 'key'],
  'browser.select': [...browser, ...target, 'label', 'value'],
  'browser.drag': [...browser, ...target, 'to', 'toSelector'],
  'browser.upload': [...browser, ...target, 'paths'],
  'browser.dialog': ['tabId', 'accept', 'value'],
  'browser.wait': [...browser, ...target, 'text', 'gone', 'timeoutMs'],
  'browser.scroll': [...browser, ...target, 'direction'],
  'browser.back': browser,
  'browser.forward': browser,
  'browser.inspect': [...browser, ...target],
  'browser.capture': [...browser, 'label', 'directory'],
  'browser.resize': [...browser, 'viewport'],
  'browser.close': browser,
  'memory.read': ['scope', 'memoryId', 'title'],
  'memory.list': ['scope'],
  'memory.save': ['scope', 'memoryId', 'title', 'body', 'type', 'sessionId'],
  'memory.delete': ['scope', 'memoryId'],
  'knowledge.list': [...project, 'kind', 'planId', 'ready'],
  'knowledge.save': [...project, 'kind', 'id', 'body', 'completed', 'planId', 'dependsOn', 'sessionId', 'expected'],
  'knowledge.delete': [...project, 'kind', 'id'],
  'knowledge.show': [...project, 'kind', 'id'],
  'notify.send': ['title', 'body', 'showWhenFocused'],
  'render.page': ['ui', 'html', 'title', 'awaitAnswer', 'answerLater', 'share'],
  'image.generate': ['prompt', 'images', 'aspect', 'resolution', 'count', 'path'],
  'secret.run': SECRET_RUN_FIELDS,
  'secret.request': ['label', 'reason', 'placeholder'],
  'secret.forget': ['saved'],
  'secret.list': [],
  'usage.read': ['providerId', 'target'],
  'terminal.list': ['directory'],
  'terminal.read': ['sessionId', 'maxBytes'],
  'actions.list': [],
  'actions.run': ['name'],
  'actions.logs': ['name', 'maxBytes'],
  'actions.stop': ['name'],
  'workflow.check': ['script', 'name', 'roundPlan'],
  'workflow.run': ['script', 'name', 'args', 'roundPlan'],
  'workflow.advance': ['runId', 'args'],
  'workflow.status': ['runId'],
  'workflow.result': ['runId', 'agent'],
  'workflow.stop': ['runId'],
  'workflow.resume': ['runId'],
  'workflow.save': ['script', 'overwrite'],
  'workflow.list': [],
  'workflow.answer': ['answer'],
  'report.send': ['state', 'summary', 'waitingFor', 'waitingOn', 'minutes', 'question', 'waitOver'],
}));

const DISPATCH_ACTIONS = new Set(['session.create', 'session.send', 'session.fork']);
export const RECOVERY_ACTIONS = new Set([...DISPATCH_ACTIONS, 'board.post', 'board.reply', 'board.read', 'operation.read', 'lead.brief', 'lead.digest']);

export function rejectedInput(action: string, message: string) {
  const reason = /[.!?]$/.test(message) ? message : `${message}.`;
  switch (action) {
    case 'board.reply': return `${reason} This attempt posted no reply.`;
    case 'board.post': return `${reason} This attempt posted no topic.`;
    case 'session.create':
    case 'session.fork': return `${reason} This attempt created no session and sent no prompt.`;
    case 'session.send': return `${reason} This attempt sent no prompt.`;
    case 'lead.brief':
    case 'lead.digest': return reason.endsWith('Nothing was saved.') ? reason : `${reason} Nothing was saved.`;
    default: return message;
  }
}

export function unconfirmedControl(action: string, worker: boolean) {
  switch (action) {
    case 'lead.brief':
    case 'lead.digest': return `No confirmation. Read ${action} with {} before repeating any update.`;
    case 'board.post':
    case 'board.reply':
      if (worker) return 'No confirmation. Check board.topics or board.search before posting again.';
      return 'Outcome unknown. Check operation.list then operation.read before posting again.';
    case 'session.create':
    case 'session.send':
    case 'session.fork': return 'Outcome unknown. Check operation.list then operation.read before repeating the request.';
    case 'board.read':
    case 'operation.read': return `Could not confirm the result of ${action}. Retry the read.`;
    default: return undefined;
  }
}

export const agentOnlyUsageError = (action: string, input: ControlInput) => {
  if (action === 'board.reply') {
    const board = input.board;
    if ([input.threadId, input.postId].some(value => isSafeInteger(value) || asNonEmptyString(value)) || (isRecord(board) && ('threadId' in board || 'postId' in board))) {
      return 'Omit threadId and postId. Use replyTo with the parent post number and body. Read the thread with board.read if needed.';
    }
  }
  if (!action.startsWith('session.')) return null;
  if ('workGroup' in input) return obsoleteGroupError;
  if (input.wait === true || input.timeout !== undefined) {
    return action === 'session.messages'
      ? 'session.messages does not wait: it returns the current messages and sessionStatus. To get a session\'s answer when it finishes, dispatch the prompt with returnResult'
      : 'wait is not available to agents: a dispatch returns at once. Set returnResult to have the session\'s final answer delivered to you when it finishes';
  }
  if (input.lastAssistant === true && DISPATCH_ACTIONS.has(action)) {
    return 'lastAssistant belongs to session.messages. To get a dispatched session\'s answer when it finishes, set returnResult';
  }
  return null;
};

export function replyUsageError(input: ControlInput) {
  const board = isRecord(input.board) ? input.board : undefined;
  const replyTo = input.replyTo ?? board?.replyTo;
  if (!isSafeInteger(replyTo) || replyTo < 1 || !asNonEmptyString(input.body ?? board?.body)) {
    return 'Use replyTo with a positive parent post number and body with nonempty text.';
  }
  return null;
}

export interface ParameterSchema {
  type: string | string[];
  description?: string;
  enum?: string[];
  properties?: Record<string, ParameterSchema>;
  items?: ParameterSchema;
  required?: string[];
  additionalProperties?: boolean;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  maxLength?: number;
}

type ParameterEntry = readonly [name: string | number, value: unknown];
type ParameterGuards = Pick<typeof import('../shared/guards.js'), 'isRecord' | 'isString'>;

export const unknownParameterError = (
  input: ControlInput,
  names: readonly string[],
  schemas: Readonly<Record<string, ParameterSchema>>,
  action: string,
  guards: ParameterGuards,
  placeholderNames: readonly string[] = [],
  guardNames = false,
) => {
  const fieldError = (scope: string, field: string, allowed: readonly string[]) => {
    const name = guardNames && !/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(field) ? 'has an unknown field' : `has no field ${JSON.stringify(field)}`;
    return `${scope} ${name}. ${allowed.length ? `Expected fields: ${allowed.join(', ')}.` : 'This action takes no parameters.'}`;
  };

  const nestedError = ([name, value]: ParameterEntry, schema: ParameterSchema, parent = ''): string | null => {
    const path = Number.isInteger(name) ? `${parent}[${name}]` : [parent, name].filter(Boolean).join('.');
    let list = value;
    if (schema.items?.properties && guards.isString(list)) {
      try { list = JSON.parse(list); } catch { return null; }
    }
    if (Array.isArray(list) && schema.items) {
      for (const entry of list.entries()) {
        const error = nestedError(entry, schema.items, path);
        if (error) return error;
      }
    }
    if (!schema.properties || !guards.isRecord(value)) return null;
    for (const entry of Object.entries(value)) {
      const [key, child] = entry;
      if (child === undefined) continue;
      const property = Object.hasOwn(schema.properties, key) ? schema.properties[key] : undefined;
      if (!property) {
        const expected = Object.keys(schema.properties).map((name) => schema.required?.includes(name) ? name : `${name}?`);
        return fieldError(path, key, expected);
      }
      const error = nestedError(entry, property, path);
      if (error) return error;
    }
    return null;
  };

  for (const entry of Object.entries(input)) {
    const [key, value] = entry;
    if (key === 'action' || value === undefined) continue;
    if (!names.includes(key)) {
      const placeholder = value === null || value === '' || value === false
        || (Array.isArray(value) && value.length === 0)
        || (guards.isRecord(value) && Object.keys(value).length === 0);
      if (placeholder && placeholderNames.includes(key)) continue;
      return fieldError(action, key, names);
    }
    const schema = Object.hasOwn(schemas, key) ? schemas[key] : undefined;
    if (!schema) continue;
    const error = nestedError(entry, schema);
    if (error) return error;
  }
  return null;
};
