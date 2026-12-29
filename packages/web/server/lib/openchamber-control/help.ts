import { ACTION_PARAMETER_NAMES } from '../agent-tool/action-parameters.js';
import type { Boards } from '../boards/runtime.js';
import { OPENCHAMBER_AGENT_TOOL_ACTION_DEFINITIONS } from './actions.js';
import type { ControlInput, ControlOptions } from './contracts.js';
import { OpenChamberControlError } from './error.js';
import { operationIdentity } from './operation-identity.js';

const examples = new Map(Object.entries({
  help: { topic: 'session.send' },
  'operation.list': { limit: 5 },
  'operation.read': { operation: 1 },
  'board.create': { title: 'Testing' },
  'board.channel': { channel: 'tests', description: 'Test results' },
  'board.grant': { sessionId: 'ses_child' },
  'board.revoke': { sessionId: 'ses_child' },
  'board.post': { title: 'Test results', body: 'The restart test passed.' },
  'board.reply': { replyTo: 3, body: 'Confirmed on Windows.' },
  'board.read': { threadId: 3 },
  'board.search': { query: 'restart' },
  'board.subscribe': { threadId: 3 },
  'board.unsubscribe': { threadId: 3 },
  'squad.create': { squad: { goal: 'Review changes', approvedModels: ['provider/model'] } },
  'squad.configure': { squad: { title: 'Testing' } },
  'squad.enqueue': { squad: { tasks: [{ key: 'tests', brief: 'Check restart behavior.' }] } },
  'squad.resolve': { squad: { key: 'tests', attempt: 1, decision: 'retry', reason: 'The server is back.' } },
  'squad.accept': { squad: { key: 'tests', reason: 'Verified the results.' } },
  'squad.rework': { squad: { key: 'tests', reason: 'Check restart too.' } },
  'squad.answer': { squad: { key: 'tests', answer: 'Use the fixture.' } },
  'squad.knowledge': { query: 'restart' },
  'squad.message': { to: { task: 'tests' }, text: 'Please check restart.' },
  'squad.messages': { limit: 5 },
  'squad.result': { key: 'tests' },
  'session.list': { mine: true },
  'session.create': { prompt: 'Check the logs.', ownWork: true },
  'session.send': { to: 2, prompt: 'Please verify the fix.', returnResult: true },
  'session.fork': { ownWork: true, prompt: 'Review the change.', returnResult: true },
  'session.status': { to: 2 },
  'session.messages': { to: 2, lastAssistant: true },
  'session.archive': { to: 2 },
  'session.interrupt': { to: 2 },
  'session.link': { link: { url: 'https://github.com/org/repo/issues/1', title: 'Test', kind: 'issue' } },
  'session.unlink': { url: 'https://github.com/org/repo/issues/1' },
  'session.moveToWorktree': { worktree: 'restart-tests' },
  'work.name': { title: 'Restart tests', branch: 'restart-tests' },
  'models.search': { query: 'gpt' },
  'file.open': { path: 'results.txt' },
  'folder.create': { name: 'Testing' },
  'folder.move': { folder: 'Testing' },
  'lead.digest': { tracks: [{ create: true, title: 'Testing', line: 'Restart tests passed.' }] },
  'lead.brief': { direction: 1, text: 'Verify restart before release.' },
  'lead.decisions': { direction: 1, topic: 'Coverage', decision: 'Test restart.', reason: 'Recovery must survive a crash.' },
  'watch.start': { mode: 'batch', minutes: 10 },
  'watch.read': { compact: true },
  'watch.stop': { ref: 1 },
  'wait.start': { source: 'timer', args: { minutes: 10 } },
  'wait.stop': { ref: 1 },
} satisfies Record<string, ControlInput>));

export async function controlHelp(topic: ControlInput['topic'], options: ControlOptions, assertAllowed: (action: string, options: ControlOptions) => Promise<void>, boards?: Boards) {
  operationIdentity(options);
  const definition = OPENCHAMBER_AGENT_TOOL_ACTION_DEFINITIONS.find(entry => entry.action === topic);
  if (!definition) throw new OpenChamberControlError('Pass topic with a full openchamber action name, for example "session.send".', 400);
  const { action, description } = definition;
  if (options.contextPoolFence && action.startsWith('board.')) {
    const participant = { ...options, boardToolAuthorized: true };
    await assertAllowed(action, participant);
    const list = await boards?.prepare('board.list', {}, participant);
    const result = list && 'result' in list ? list.result : null;
    if (!result || !('boards' in result) || !result.boards.length) throw new OpenChamberControlError('No active board grant.', 403);
  } else {
    await assertAllowed(action, options);
  }
  const fields = ACTION_PARAMETER_NAMES.get(action)?.filter(key => !options.contextPoolFence || (key !== 'squadName' && key !== 'squadRef'));
  return { action, description, fields, example: { action, parameters: examples.get(action) ?? {} } };
}
