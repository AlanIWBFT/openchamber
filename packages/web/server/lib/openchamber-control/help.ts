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
  'board.read': { postId: 3 },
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
  'session.send': { to: 2, prompt: 'Please verify the fix.' },
  'session.fork': { ownWork: true, prompt: 'Review the change.' },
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
  'lead.brief': { brief: 'Verify restart before release.' },
  'lead.decisions': { direction: 1, topic: 'Coverage', decision: 'Test restart.', reason: 'Recovery must survive a crash.' },
  'watch.start': { mode: 'batch', minutes: 10 },
  'watch.read': { compact: true },
  'watch.stop': { ref: 1 },
  'wait.start': { source: 'timer', args: { minutes: 10 } },
  'wait.stop': { ref: 1 },
} satisfies Record<string, ControlInput>));

const dispatch = [
  'Never mix projectId and directory. goal:true needs prompt. goalTokenBudget needs goal:true.',
  'For a Lead direction use direction (number) or directionId (ID) of one open track with a plain prompt. Omit slash commands.',
  'atDispatch records prompt, registration and direction separately when known. resultDelivery.registered:true confirms registration at dispatch. Check watch.read for reports.',
  'Registered ownWork can report later turns until archive or idle replacement at the 200-session limit. If registration fails or ends, check session.messages when needed. Do not wait or resend.',
  'If the outcome is unknown, use operation.list then operation.read before sending more work. A partial result can identify an existing session.',
];
const boardRead = [
  'One post: {postId:3}. Continue with offset set to nextOffset.',
  'Thread: {threadId:2}. Continue with after. limit is 1 to 5 (default 3). Read a clipped post by postId and offset.',
  'Include boardId for multiple boards or reused numbers.',
];
const combinations = new Map(Object.entries({
  'lead.brief': [
    'Read with {}. Start or replace the free text with brief. To edit it instead, pass edits:[{find,replace}]. Each find must match once, in order.',
    'One section: {direction:2,text:"Test restart."} or {direction:2,close:true}. Use brief for the whole text.',
    'For several sections use strands instead of top-level direction, text or close. Each takes direction or id, plus text or close:true. A new id needs create:true and text.',
    'You can combine free text and section changes. Write brief before updating sections alone. Check applied.strands for the saved sections and closures.',
  ],
  'lead.digest': [
    'Read open work with {}. Read one active or closed direction with {direction:2}. Only that read takes cursor and limit (1 to 20, default 8). Keep direction when continuing. Omit write fields.',
    'Write the brief first. Combine tracks, questions, news (append) and suggestions (replace) as needed.',
    'Create a track with create:true, title and line. Change by ref or id inside tracks, e.g. {tracks:[{ref:2,line:"Tested"}]}. Use close:true to finish or reopen:true to resume.',
    'New question: create:true, title, about, question and 2 to 5 options. Mark one option recommended:true. Edit by id or close with just id and close:true.',
    'In applied.tracks, results are additions and resultCount is the total. Read by direction for history, watch.read by reportId for reports and operation.read by operation for receipts.',
  ],
  'board.reply': [
    'Use replyTo with the parent postId and body. Omit threadId, postId, title and channel. Include boardId for multiple boards or reused numbers.',
    'mentions takes member numbers from board.members. quote and corrects take post numbers on that board. Reuse requestId only for the identical reply.',
  ],
  'board.read': [...boardRead, 'Your completed board.post or board.reply: {fromOperation:1} with only optional offset. Use the operation number from operation.list.'],
  'session.create': [
    'Use {} for an empty chat. For supervised work use ownWork:true. With a prompt it requests a result by default. Explicit returnResult:true requires a prompt.',
    'Direction: ownWork:true and a prompt, with returnResult omitted or true. For a user-requested local Lead use lead:true without ownWork.',
    'For a requested worktree, use worktree with optional branch and startRef, or worktree with existingBranch. For a requested PR use pullRequest, optionally with worktree and branch.',
    'Only ordinary local ownWork can take boardId. Local Lead work shares a board automatically. For independentReview:true use a fresh local Lead child with ownWork:true and a clean prompt. Omit boardId.',
    ...dispatch,
  ],
  'session.send': [
    'Send prompt with one destination: sessionId, to:2 (local ref), to:{peer:"Tests"} or to:{authorOf:3} (postId). Only authorOf takes boardId. With to, omit projectId and directory.',
    'Use returnResult:true for a reply or a direction. Omit it when sending to yourself. For results from another machine, send to your own child there.',
    ...dispatch,
  ],
  'session.fork': [
    'Use prompt with sessionId and optional messageId for an independent fork. On this machine add returnResult:true for a reply or a direction.',
    'For your whole settled history use ownWork:true with prompt. Omit sessionId, messageId, directory and projectId. Results return automatically. Only ordinary local ownWork accepts boardId.',
    ...dispatch,
  ],
  'operation.read': [
    'Use this session’s operation number from operation.list. Add raw:true for available redacted original fields. A missing original or missing atDispatch leaves that evidence unavailable.',
    'Check state and receipt separately. If state is unknown, follow the verify instructions before retrying, even with a receipt. Check a partially created session with session.messages.',
    'Use board.read with fromOperation for a completed post or reply. For dispatches atDispatch describes the original call. Check watch.read for later reports.',
  ],
}));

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
  const fields = ACTION_PARAMETER_NAMES.get(action)?.filter(key => !options.contextPoolFence || !['squadName', 'squadRef', 'fromOperation'].includes(key));
  const forms = options.contextPoolFence && action === 'board.read' ? boardRead : combinations.get(action);
  return { action, description, fields, ...(forms && { combinations: forms }), example: { action, parameters: examples.get(action) ?? {} } };
}
