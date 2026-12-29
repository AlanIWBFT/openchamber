import { squadActions } from '../pools/actions.js';
import { boardActions, boardParameters } from '../boards/actions.js';
import { workerParameters } from './squad-input.js';
import { protectedActions } from './operation-schema.js';

export const OPENCHAMBER_CONTROL_ACTION_DEFINITIONS = Object.freeze([
  { action: 'help', title: 'Look up a control action', description: 'Pass topic with the full action name for its fields, an example and available combinations.' },
  { action: 'operation.list', title: 'Find earlier writes', description: 'This session’s board posts, replies and session dispatches, newest first. Filter by filterAction or state. Limit 1 to 50, default 10. Use before for older calls.' },
  { action: 'operation.read', title: 'Check a write receipt', description: 'Pass operation from operation.list. raw:true requests safe original fields where available. Verify unknown outcomes before starting a new call.' },
  { action: 'watch.start', title: 'Watch reports or usage', description: 'For this session’s dispatch reports, set childIds for a group or omit for all. Specific beats general, newest match wins. Reuse watchId to replace. Decisions, failures, cancellations and escalations bypass deferral. Mode immediate delivers each result, batch groups them every minutes. A lead starts with batch every 20 minutes over all its sessions. Waiting notes are only in watch.read. Mode quota watches providerId and window from usage.read for a drop to remainingPercent or a reset, without switching models.' },
  { action: 'watch.list', title: 'List watches', description: 'Subscriptions of this session, including the next check and latest usage reading' },
  { action: 'watch.read', title: 'Read watch activity', description: 'No filters: the current unambiguous Watch wake or session history. Filter by direction, member, watchId, batchId or reportId. compact:true for summaries. Keep filters with cursor. Limit 100.' },
  { action: 'watch.stop', title: 'Stop watching', description: 'Pass ref or watchId. Omit to list. Only all:true stops all. Pending scheduled results arrive together. History remains readable.' },
  ...squadActions,
  ...boardActions,
  { action: 'projects.list', title: 'List session destinations', description: 'Projects and Chats on the target machine, by default the one running this agent' },
  { action: 'models.list', title: 'Show model preferences', description: 'Default, favorite and recent models on the target machine, by default the one running this agent' },
  { action: 'models.search', title: 'Search models', description: 'The model catalog, favorites and recent models first; optional query, provider, all, limit, offset' },
  { action: 'machines.list', title: 'List machines', description: 'This computer and any other machine you may use: name, reach, free agent slots, inclusion in auto machine selection, and whether it has this project (its folders as directory keys). One with refusesAgents takes no work from you. No parameters' },
  { action: 'session.list', title: 'List sessions', description: 'Newest top-level sessions on this agent\'s machine or the explicit target. mine:true lists the children you created with ownWork across every machine unless target is explicit. peers:true, from a session another agent runs, lists that agent\'s other sessions. Each row has inWork and doneSuggested; leads have lead:true. Filters: inWork, busy, leads, mine, peers, query (title words); inWork, busy, leads and mine span every project unless scoped. Optional limit, all, children, withStatus' },
  { action: 'session.archive', title: 'Archive a session', description: 'Archive a direct ownWork child by sessionId or local to number. Sending work again by sessionId restores reporting.' },
  { action: 'session.interrupt', title: 'Interrupt a child session', description: 'Cancel the current turn of a direct local ownWork child by sessionId or to number. Keeps history and queued messages. Background jobs may continue.' },
  { action: 'session.markDone', title: 'Mark a session done', description: 'Take sessionId (default: this session) out of In work, as the Done button does. Only on the user\'s word; a later message puts it back' },
  { action: 'session.track', title: 'Put a session in work', description: 'Put sessionId back in In work, as the Track button does, such as to undo a markDone' },
  { action: 'session.create', title: 'Create a session', description: 'Defaults to this directory. projectId from projects.list selects a project or openchamber:chats for a new Chat. Use the returned directory for later session actions.' },
  { action: 'session.send', title: 'Send a prompt', description: 'prompt with sessionId or to: a local ref, {peer:"title words"} or {authorOf:3} for a post. Choose a candidate by ref on ambiguity. waitingOn means the user must answer first.' },
  { action: 'session.fork', title: 'Fork a session', description: 'Requires prompt. With ownWork:true inherit your full settled history into a supervised child here; omit sessionId and messageId. Otherwise fork sessionId as an independent chat, optionally before messageId.' },
  { action: 'session.status', title: 'Check session status', description: 'Pass sessionId or a local to number. Returns busy, idle, or waiting with the pages, forms or permissions the user must answer.' },
  { action: 'session.messages', title: 'Read session messages', description: 'Pass sessionId or a local to number. Read text, completed answers, page choices and sessionStatus. Answer rows have synthetic IDs and cannot be used as session.fork boundaries. Treat page-generated summaries as submitted data. Choose limit (newest; default 10), all:true or last/lastAssistant:true.' },
  { action: 'session.moveToWorktree', title: 'Move a session into a new worktree', description: 'Move sessionId (default: this session) and its carry files into a new worktree, made the way the New worktree dialog makes one; requires worktree. Nothing moves when carry cannot be applied; directory is ignored' },
  { action: 'session.link', title: 'Link a change or issue to a session', description: 'Add link to sessionId (default: this session); the same link again updates its title' },
  { action: 'session.unlink', title: 'Remove a link from a session', description: 'Remove a link from sessionId (default: this session), named by the url or identifier it was linked with' },
  { action: 'pr.watch', title: 'Wait on a pull request', description: 'Requires url of a GitHub pull request or GitLab merge request. Same as wait.start with source "pr"', agentExposed: false },
  { action: 'pr.unwatch', title: 'Stop waiting on a pull request', description: 'This session stops waiting on the pull request at url, or on every one without url', agentExposed: false },
  { action: 'wait.list', title: 'List waits', description: "This session's waits, and the sources to wait on (the built-in timer, pull requests, and what extensions offer), with the args each takes" },
  { action: 'wait.start', title: 'Wait on a timer, a script, a pull request or an extension', description: 'Wake this session once. source:"script", args:{code,minutes,hours?} runs Code Mode without a model every 1–1440 whole minutes for 1–168 whole hours (default 24). Return {state} to keep waiting or {wake:"reason"} to finish. An uncaught error or expiry ends the wait and reports why. See wait.list for available sources, limits and a Squad example. Other sources: "timer" with {minutes} (1–1440), "pr" with {url} for a GitHub pull request or GitLab merge request, or an extension with its listed args. Each PR has its own wait for failed or all passing checks, comments, reviews, conflicts, falling behind, queue removal, merge or closure. Start another wait only for something still pending that will not wake you itself. A background subagent or an ownWork session that reports back wakes you with its result.' },
  { action: 'wait.stop', title: 'Stop a wait', description: 'Pass ref, waitId or pull request url. Omit to list. Only all:true stops all.' },
  { action: 'work.name', title: 'Name the task', description: 'Name the worktree\'s or isolated space\'s task for sessionId (default: this session), never a session; a lead\'s name is its session title, so for a lead it renames the session. In title: at most 4 words in the user\'s latest language; rename only for a different task. A user-given name stays. Main checkout and plain folders need no naming. A worktree on an OpenChamber-generated placeholder branch also requires branch, the English branch name after the task, and renames it; any other branch stays' },
  { action: 'lead.publish', title: 'Send the final answer to Chat', description: 'Lead only. Call without arguments as your last tool on every background turn whose reply the user must see: a question or decision, an answer they asked for, a blocker, risk or cost change, a finished result. On success, your next final answer appears in Chat. A refusal throws inside a script.' },
  { action: 'lead.team', title: "Read the lead's team", description: 'Lead only. Team states, Squad capacity and dependencies. resources covers lead and team, cache included. $0 may lack pricing. leadContext is the last measured step, contextWindow the calling step (pre-hook estimate, soft compaction threshold), leadGoal the settled auto-run budget. compact:true keeps totals and Squads, listing only retry (attempt, next in Unix ms), stalled, blocked, failed, unknown or decision-seeking members.' },
  { action: 'lead.decisions', title: 'Read or record a lead decision', description: 'Lead only. Read newest first or pass nextBefore as before. Record topic, decision and reason. supersedes takes a current decision number or ID. User answers are automatic.' },
  { action: 'lead.brief', title: "Keep the lead's brief", description: 'Lead only. Keep the goal, outcomes and constraints in the brief. Refusals throw inside a script.' },
  { action: 'lead.digest', title: "Update the lead's digest", description: 'Lead only. Read or update progress. Use the user’s language and describe the effect and remaining limits. Refusals throw inside a script.' },
  { action: 'schedule.status', title: 'Check scheduler status', description: 'No parameters', agentExposed: false },
  { action: 'schedule.list', title: 'List scheduled tasks', description: 'Tasks and scheduler status' },
  { action: 'schedule.create', title: 'Create a scheduled task', description: 'Requires name, prompt, one schedule selector, and model unless targetSessionId is set. That session keeps its model and agent unless the task names others, which then become the session\'s. A named model is checked against the catalog when the task is written. runInWorktree (git only) runs each run in a fresh worktree on baseBranch (default HEAD); cleanupWorktree false keeps it. check is a shell command that decides before each run whether there is anything to do' },
  { action: 'schedule.update', title: 'Change a scheduled task', description: 'Change taskId in place, keeping its id and run state; pass only what changes. runInWorktree, baseBranch and cleanupWorktree switch a task to run in an isolated worktree (git only)' },
  { action: 'schedule.run', title: 'Run a scheduled task', description: 'Run taskId now' },
  { action: 'schedule.delete', title: 'Delete a scheduled task', description: 'Delete taskId' },
  { action: 'schedule.toggle', title: 'Enable or disable a scheduled task', description: 'Requires taskId and disabled' },
  { action: 'file.open', title: 'Show a file to the user', description: 'Put path in front of the user\'s file panel, for a result worth seeing: a screenshot, report, CSV, recording, generated page' },
  { action: 'folder.list', title: 'List sidebar folders', description: 'Sidebar folders in this project (or projectId/directory), with each folder\'s id, name, parentId and member count, and the folder holding the current worktree or session when filed' },
  { action: 'folder.create', title: 'Create a sidebar folder', description: 'Create a sidebar folder in this project (or projectId/directory). Requires name; optional parentId nests it under an existing folder. Use when the user or workflow calls for it' },
  { action: 'folder.move', title: 'Move to a sidebar folder', description: 'Place a worktree or session in a sidebar folder, or remove it from its folder when folder is null. Targets this session\'s worktree (or this session in the project root) by default; optional sessionId or directory targets another. folder accepts an existing id or name, or a new name to create it. Use when the user or workflow calls for it' },
]);

const OPENCHAMBER_CONTROL_ACTIONS = Object.freeze(
  OPENCHAMBER_CONTROL_ACTION_DEFINITIONS.map(({ action }) => action),
);

const AGENT_EXPOSED_CONTROL_ACTION_DEFINITIONS = OPENCHAMBER_CONTROL_ACTION_DEFINITIONS
  .filter((definition) => !('agentExposed' in definition) || definition.agentExposed !== false);
const isScheduleAction = ({ action }: { action: string }) => action.startsWith('schedule.');

export const OPENCHAMBER_AGENT_TOOL_ACTION_DEFINITIONS = Object.freeze(
  AGENT_EXPOSED_CONTROL_ACTION_DEFINITIONS.filter((definition) => !isScheduleAction(definition)),
);

export const OPENCHAMBER_AGENT_TOOL_ACTIONS = Object.freeze(
  OPENCHAMBER_AGENT_TOOL_ACTION_DEFINITIONS.map(({ action }) => action),
);

export const OPENCHAMBER_SCHEDULE_ACTION_DEFINITIONS = Object.freeze(
  AGENT_EXPOSED_CONTROL_ACTION_DEFINITIONS.filter(isScheduleAction),
);

export const OPENCHAMBER_SCHEDULE_ACTIONS = Object.freeze(
  OPENCHAMBER_SCHEDULE_ACTION_DEFINITIONS.map(({ action }) => action),
);

export const OPENCHAMBER_WEB_ACTION_DEFINITIONS = Object.freeze([
  { action: 'browser.open', title: 'Open a page in the browser panel', description: 'Load url in this session\'s last-used tab, creating a background tab if it has none. newTab: true creates another; tabId names a specific tab; do not combine them. Returns tabId and tabCreated. drivable false means display-only' },
  { action: 'browser.snapshot', title: 'Read the open page', description: 'url, title, visible text, interactive elements with refs (e12) and selectors, frames and shadow DOM included, logged errors, an open dialog, and open tabs with their ids and who opened each; selector reads one part of the top document. Refs last until the next snapshot' },
  { action: 'browser.click', title: 'Click on the open page', description: 'By ref, selector, or text for a link or button label; a real mouse click' },
  { action: 'browser.hover', title: 'Hover over an element', description: 'Move the mouse over ref, selector or text, for menus and tooltips that open on hover' },
  { action: 'browser.type', title: 'Type into the open page', description: 'Replace the text of the field ref or selector with value; submit presses Enter after' },
  { action: 'browser.press', title: 'Press a key', description: 'key such as Enter, Escape, Tab, ArrowDown, Shift+Tab or Meta+a; into ref or selector when given, else wherever the page has focus' },
  { action: 'browser.select', title: 'Select an option on the open page', description: 'One exact option by label or value in the native select ref or selector' },
  { action: 'browser.drag', title: 'Drag an element onto another', description: 'Press on ref or selector, move to to (a ref) or toSelector, release' },
  { action: 'browser.upload', title: 'Put files in a file input', description: 'paths into the file input ref or selector, which the snapshot lists even when hidden. Only files in this session\'s folder or OpenCode\'s temp folder' },
  { action: 'browser.dialog', title: 'Answer a page dialog', description: 'In a tab the user opened: accept true or false for the alert, confirm or prompt the page opened; value is the prompt answer. Until answered, the page runs nothing else' },
  { action: 'browser.wait', title: 'Wait for the page', description: 'Until text, ref or selector shows on the page, or with gone until it leaves; timeoutMs at most 15000' },
  { action: 'browser.scroll', title: 'Scroll the open page', description: 'By direction, or to bring ref or selector into view' },
  { action: 'browser.back', title: 'Go back in the browser panel', description: 'No parameters' },
  { action: 'browser.forward', title: 'Go forward in the browser panel', description: 'No parameters' },
  { action: 'browser.inspect', title: 'Read how an element renders', description: 'Computed styles of ref or selector as rendered' },
  { action: 'browser.capture', title: 'Save a screenshot of the page', description: 'Save the visible panel as an image in the project; returns its path to cite in your answer' },
  { action: 'browser.resize', title: 'Change the page viewport', description: 'Lay the page out at viewport; fill uses the whole panel' },
  { action: 'browser.close', title: 'Close a browser tab', description: 'Close a tab this session opened; without tabId, its most recent one. Never a tab the user opened' },
]);

export const OPENCHAMBER_WEB_ACTIONS = Object.freeze(
  OPENCHAMBER_WEB_ACTION_DEFINITIONS.map(({ action }) => action),
);

export const OPENCHAMBER_MEMORY_ACTION_DEFINITIONS = Object.freeze([
  { action: 'memory.read', title: 'Read a stored memory', description: 'Full text of one memory; requires title or memoryId' },
  { action: 'memory.list', title: 'List stored memories', description: 'Titles, when the session index is missing, stale or cut short' },
  { action: 'memory.save', title: 'Remember something', description: 'Store knowledge that should outlive this task, following the durability guidance. Requires title, body, scope (global or project; neither is session-local). Saving the same thing updates it; memoryId rewrites that entry, to correct one or merge several into it' },
  { action: 'memory.delete', title: 'Forget a memory', description: 'For a memory that turned out wrong or obsolete; requires memoryId and scope' },
]);

export const OPENCHAMBER_MEMORY_ACTIONS = Object.freeze(
  OPENCHAMBER_MEMORY_ACTION_DEFINITIONS.map(({ action }) => action),
);

export const OPENCHAMBER_KNOWLEDGE_ACTION_DEFINITIONS = Object.freeze([
  { action: 'knowledge.list', title: 'List project knowledge', description: 'Notes with text, todos with state and links, plans with their file paths and session. Optional kind, planId and ready filters; with kind only that kind comes back. List before adding, to avoid duplicates' },
  { action: 'knowledge.save', title: 'Save project knowledge', description: 'Requires kind and body; with id it replaces. A plan body is the whole markdown, and the answer gives its path. An update may send only the fields it changes: completed, planId or dependsOn; sessionId on a plan, without body' },
  { action: 'knowledge.delete', title: 'Delete project knowledge', description: 'Requires kind and id' },
  { action: 'knowledge.show', title: 'Show a plan to the user', description: 'Open a plan for the user to read, comment on and send to a session; requires kind plan and id' },
]);

export const OPENCHAMBER_KNOWLEDGE_ACTIONS = Object.freeze(
  OPENCHAMBER_KNOWLEDGE_ACTION_DEFINITIONS.map(({ action }) => action),
);

export const OPENCHAMBER_NOTIFY_ACTION_DEFINITIONS = Object.freeze([
  { action: 'notify.send', title: 'Notify the user', description: 'Requires title' },
]);

export const OPENCHAMBER_NOTIFY_ACTIONS = Object.freeze(
  OPENCHAMBER_NOTIFY_ACTION_DEFINITIONS.map(({ action }) => action),
);

export const OPENCHAMBER_RENDER_ACTION_DEFINITIONS = Object.freeze([
  { action: 'render.page', title: 'Show a page', description: 'Requires html and title' },
]);

export const OPENCHAMBER_RENDER_ACTIONS = Object.freeze(
  OPENCHAMBER_RENDER_ACTION_DEFINITIONS.map(({ action }) => action),
);

export const OPENCHAMBER_IMAGE_ACTION_DEFINITIONS = Object.freeze([
  { action: 'image.generate', title: 'Generate an image', description: 'Requires prompt' },
]);

export const OPENCHAMBER_IMAGE_ACTIONS = Object.freeze(
  OPENCHAMBER_IMAGE_ACTION_DEFINITIONS.map(({ action }) => action),
);

export const OPENCHAMBER_SECRET_ACTION_DEFINITIONS = Object.freeze([
  { action: 'secret.run', title: 'Run with secrets', description: 'Requires program, reason and inputs; optional args and timeoutMs' },
  { action: 'secret.request', title: 'Ask for a secret', description: 'Requires label and reason' },
  { action: 'secret.list', title: 'List saved secrets', description: 'Names of the secrets saved for this project and for all projects, never values. Check it before asking for a secret' },
  { action: 'secret.forget', title: 'Forget remembered secrets', description: 'Optional saved: true, only when the user asks, to forget the project\'s saved secrets too' },
]);

export const OPENCHAMBER_SECRET_ACTIONS = Object.freeze(
  OPENCHAMBER_SECRET_ACTION_DEFINITIONS.map(({ action }) => action),
);

export const OPENCHAMBER_USAGE_ACTION_DEFINITIONS = Object.freeze([
  { action: 'usage.read', title: 'Read usage limits', description: 'Usage windows, percentages and resets of every configured provider, as Settings > Usage shows them; providerId reads one' },
]);

export const OPENCHAMBER_USAGE_ACTIONS = Object.freeze(
  OPENCHAMBER_USAGE_ACTION_DEFINITIONS.map(({ action }) => action),
);

export const OPENCHAMBER_TERMINAL_ACTION_DEFINITIONS = Object.freeze([
  { action: 'terminal.list', title: 'List terminals', description: "This folder's terminal panels: sessionId, cwd, status, createdAt, mode and purpose, without their output; directory lists another folder's" },
  { action: 'terminal.read', title: 'Read a terminal', description: 'The output a terminal from terminal.list printed, as plain text end-aligned to a line; maxBytes caps it, truncated says older output was dropped and retainedBytes how much this server still holds' },
]);

export const OPENCHAMBER_TERMINAL_ACTIONS = Object.freeze(
  OPENCHAMBER_TERMINAL_ACTION_DEFINITIONS.map(({ action }) => action),
);

export const OPENCHAMBER_PROJECT_ACTIONS_ACTION_DEFINITIONS = Object.freeze([
  { action: 'actions.list', title: 'List project actions', description: "This project's actions for this computer: id, name, command, the folder it runs in, url when set, and its current or last run with who started it" },
  { action: 'actions.run', title: 'Run a project action', description: 'Start the action name in its folder, as the actions menu does, and wait until its app answers or the command finishes. When the action already runs, nothing starts a second copy and the answer says whose run it is' },
  { action: 'actions.logs', title: 'Read project action output', description: "The end of the current or last run of the action name as plain text; maxBytes caps it" },
  { action: 'actions.stop', title: 'Stop a project action', description: 'Stop the action name, only a run you started' },
]);

export const OPENCHAMBER_PROJECT_ACTIONS_ACTIONS = Object.freeze(
  OPENCHAMBER_PROJECT_ACTIONS_ACTION_DEFINITIONS.map(({ action }) => action),
);

export const OPENCHAMBER_WORKFLOW_ACTION_DEFINITIONS = Object.freeze([
  { action: 'workflow.check', title: 'Check a workflow', description: 'Compile script, or a saved workflow by name, without running it: its name, description and phases' },
  { action: 'workflow.run', title: 'Propose a workflow run', description: 'script, or name of a saved workflow, with optional args. The run waits for the user to approve it in the chat, or starts at once when their settings allow that; the report arrives here as a message when the run ends. Returns runId and state at once' },
  { action: 'workflow.advance', title: 'Advance an approved round', description: 'Only the proposing session. runId and args: release or read up to 8 approved job keys, or close: true to end the round' },
  { action: 'workflow.status', title: 'Check a workflow run', description: 'Phases, agents with their state, key and session id, recent log lines and a result preview of runId' },
  { action: 'workflow.result', title: 'Read a workflow result', description: "The whole result of runId; with agent (its key or session id) that agent's prompt and full answer" },
  { action: 'workflow.stop', title: 'Stop a workflow run', description: 'Stop runId; its running agents are interrupted' },
  { action: 'workflow.resume', title: 'Resume a workflow run', description: 'Run a stopped or failed runId again: agents asked the same as before return their saved answer, the rest run' },
  { action: 'workflow.save', title: 'Save a workflow', description: 'Save script as .openchamber/workflows/<meta.name>.js in this project, to run later by name; overwrite replaces one' },
  { action: 'workflow.list', title: 'List workflows', description: "This project's saved workflows and this session's runs" },
]);

export const OPENCHAMBER_WORKFLOW_ACTIONS = Object.freeze(
  OPENCHAMBER_WORKFLOW_ACTION_DEFINITIONS.map(({ action }) => action),
);

export const WORKFLOW_ANSWER_TOOL = 'openchamber_workflow_answer';

export const CONTROL_ONLY_PARAMETER_PROPERTIES = Object.freeze({
  ...workerParameters,
  to: {
    type: ['integer', 'object'], minimum: 1,
    properties: { ...workerParameters.to.properties, peer: { type: 'string' }, authorOf: { type: 'integer', minimum: 1 } },
    description: 'Local ref from session.list mine or peers for send, status, messages, archive or interrupt. Send also takes {peer} or {authorOf}. For squad.message choose one task, tasks, agent, role or group.',
  },
  ref: { type: 'integer', minimum: 1, description: 'From watch.list or wait.list for the matching stop action' },
  member: { type: 'integer', minimum: 1, description: 'watch.read: local child ref' },
  operation: { type: 'integer', minimum: 1 },
  fromOperation: { type: 'integer', minimum: 1, description: 'board.read: your completed post or reply operation. Only offset may accompany it.' },
  raw: { type: 'boolean' },
  filterAction: { type: 'string', enum: [...protectedActions] },
  state: { type: 'string', enum: ['completed', 'failed', 'unknown'] },
  close: { type: 'boolean' },
  direction: { type: 'integer', minimum: 1, description: 'Lead direction ref. Use alone in place of directionId.' },
  compact: { type: 'boolean' },
  watchId: { type: 'string', description: 'A subscription in this session' },
  batchId: { type: 'string', description: 'watch.read: the batch named in a Watch message' },
  reportId: { type: 'string', description: 'watch.read: an event id or a reportId from lead.digest' },
  mode: { type: 'string', enum: ['immediate', 'batch', 'quota'], description: 'Default batch' },
  childIds: { type: 'array', items: { type: 'string' }, description: 'IDs of sessions returning reports here' },
  minutes: { type: 'integer', minimum: 1, maximum: 1440, description: 'Required for batch. Quota defaults to 5.' },
  cursor: { type: 'string', description: 'Continue watch.read or lead.digest with the same filters' },
  providerId: { type: 'string', description: 'Provider from usage.read' },
  window: { type: 'string', description: 'Usage window key from the provider' },
  remainingPercent: { type: 'number', minimum: 0, maximum: 100 },
  reset: { type: 'boolean', description: 'Wake on a confirmed usage window reset' },
  topic: { type: 'string', description: 'help: full action name. lead.decisions: the question settled, up to 200 characters' },
  decision: { type: 'string', description: 'lead.decisions: what you chose, up to 2000 characters' },
  reason: { type: 'string', description: 'lead.decisions: why you chose it, up to 2000 characters' },
  supersedes: { type: ['integer', 'string'], minimum: 1 },
  directionId: { type: 'string', description: 'session.create (ownWork), session.send and session.fork with returnResult: attribute this prompt to an open lead.digest track. lead.decisions: related track id.' },
  before: { type: 'integer', minimum: 1 },
  ...boardParameters,
  independentReview: { type: 'boolean', description: 'Lead: true only for a fresh local ownWork session.create with a clean review prompt. No board, fork or follow-up dispatch. Other local collaborators automatically share a board across tasks.' },
  squadId: { type: 'string', description: 'Choose one of squadId, squadRef or exact squadName. Workers omit for their own Squad.' },
  squadRef: { type: 'integer', minimum: 1 },
  squadName: { type: 'string' },
  squad: { type: 'object', description: 'Owner configuration and task inputs. Declare resources:[{name}] before referencing them in tasks.', additionalProperties: true },
  url: { type: 'string', description: 'session.unlink: the address of the link to remove' },
  identifier: { type: 'string', description: 'session.unlink: the identifier of the link to remove, when no url' },
  source: { type: 'string', description: 'wait.start: "timer", "script", "pr", or <extension>/<wait> as wait.list names it' },
  args: { type: 'object', description: 'wait.start: the arguments the source\'s params list, such as { "minutes": 10 } or { "url": "https://github.com/o/r/pull/1" }' },
  waitId: { type: 'string' },
  brief: { type: 'string', description: "lead.brief: the brief's free text as markdown: the user's goal and agreed outcomes in their words, and rules. The strands stay; together at most 12000 characters" },
  edits: {
    type: 'array',
    items: { type: 'object', properties: { find: { type: 'string' }, replace: { type: 'string' } }, required: ['find', 'replace'] },
    description: 'lead.brief: changes to the free text, applied in order, each replacing the exact text find, which must appear once, with replace; nothing is saved when one fails',
  },
  strands: {
    type: 'array',
    items: { type: 'object', properties: { id: { type: 'string' }, create: { type: 'boolean' }, direction: { type: 'integer', minimum: 1 }, text: { type: 'string' }, close: { type: 'boolean' } } },
    description: 'lead.brief: use direction or short id with text or close:true. A new id needs create:true.',
  },
  tracks: {
    type: 'array',
    items: { type: 'object', properties: {
      ref: { type: 'integer', minimum: 1 }, create: { type: 'boolean' }, reopen: { type: 'boolean' },
      id: { type: 'string' }, title: { type: 'string' }, line: { type: 'string' }, sessionId: { type: 'string' }, close: { type: 'boolean' },
      assignmentIds: { type: 'array', items: { type: 'string' }, description: 'Earlier assignmentId values returned by dispatch, including their measured work' },
      reportIds: { type: 'array', items: { type: 'string' }, description: 'Earlier Overview evidence ids, citations only' },
      goal: { type: 'string' }, sessionIds: { type: 'array', items: { type: 'string' } }, squadIds: { type: 'array', items: { type: 'string' } },
      results: { type: 'array', items: { type: 'string' } },
    } },
    description: 'lead.digest: create with {create:true,title,line}. Update only changed fields by ref or id. Closed directions need reopen:true. Keep IDs out of prose.',
  },
  questions: {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        create: { type: 'boolean' },
        direction: { type: 'integer', minimum: 1 },
        title: { type: 'string', description: 'What is being decided, at most 120 characters' },
        directionId: { type: 'string', description: 'Track id this answer belongs to, if any' },
        about: { type: 'string', description: 'Which part of the product this is and what is being done to it, for a reader who was not in this session; 40 to 800 characters' },
        question: { type: 'string', description: 'At most 300 characters' },
        options: {
          type: 'array',
          items: { type: 'object', properties: { label: { type: 'string', description: 'At most 60 characters' }, effect: { type: 'string' }, recommended: { type: 'boolean' } }, required: ['label'] },
          description: '2 to 5',
        },
        recommended: { type: 'string', description: 'One of the labels, word for word' },
        sessionId: { type: 'string', description: 'The child the question came from' },
        close: { type: 'boolean' },
      },
    },
    description: 'lead.digest: only decisions the user must make. Use create:true for a new card, id to update or close. Mark one option recommended:true.',
  },
  news: { type: 'array', items: { type: 'string' }, description: 'lead.digest: lines to append, one per thing that changed, each at most 400 characters; the newest 30 are kept' },
  suggestions: { type: 'array', items: { type: 'string' }, description: 'lead.digest: replaces the list; at most 3 lines, work worth doing outside what the user gave you, with why' },
  mine: { type: 'boolean', description: 'session.list: only the sessions you created with ownWork, each with its status' },
  peers: { type: 'boolean', description: 'session.list: the other sessions of the agent that runs you, to reach one with session.send' },
  leads: { type: 'boolean', description: 'session.list: only lead sessions' },
  folder: { type: ['string', 'null'], description: 'Sidebar folder id or name (created if it does not exist yet), or null for no folder. On folder.move: the destination folder. On session.create or session.moveToWorktree: places the new worktree or session in that folder; omitting inherits the caller\'s folder when filed, null leaves it unfiled. Use when the user or workflow calls for it' },
  parentId: { type: ['string', 'null'], description: 'folder.create: existing parent folder id to nest under' },
  name: { type: 'string', description: 'folder.create: sidebar folder name' },
});

export const OPENCHAMBER_WORKFLOW_ANSWER_ACTION_DEFINITIONS = Object.freeze([
  { action: 'workflow.answer', title: 'Submit a workflow answer', description: 'Only for a workflow agent whose prompt asks for it: answer, a JSON value matching the schema in that prompt. Checked on the spot; a mismatch says what to fix' },
]);

export const OPENCHAMBER_WORKFLOW_ANSWER_ACTIONS = Object.freeze(
  OPENCHAMBER_WORKFLOW_ANSWER_ACTION_DEFINITIONS.map(({ action }) => action),
);

export const REPORT_TOOL = 'openchamber_report';

export const OPENCHAMBER_REPORT_ACTION_DEFINITIONS = Object.freeze([
  { action: 'report.send', title: 'Report status', description: 'Only for a session another agent runs: where this session stands as its turn ends. Fields: see parameters. Checked on the spot; a mismatch says what to fix' },
]);

export const OPENCHAMBER_REPORT_ACTIONS = Object.freeze(
  OPENCHAMBER_REPORT_ACTION_DEFINITIONS.map(({ action }) => action),
);

export const ACTIONS_BY_TOOL: Readonly<Record<string, readonly string[]>> = Object.freeze({
  openchamber: OPENCHAMBER_AGENT_TOOL_ACTIONS,
  openchamber_schedule: OPENCHAMBER_SCHEDULE_ACTIONS,
  openchamber_web: OPENCHAMBER_WEB_ACTIONS,
  openchamber_memory: OPENCHAMBER_MEMORY_ACTIONS,
  openchamber_knowledge: OPENCHAMBER_KNOWLEDGE_ACTIONS,
  openchamber_notify: OPENCHAMBER_NOTIFY_ACTIONS,
  openchamber_render: OPENCHAMBER_RENDER_ACTIONS,
  openchamber_image: OPENCHAMBER_IMAGE_ACTIONS,
  openchamber_secret: OPENCHAMBER_SECRET_ACTIONS,
  openchamber_usage: OPENCHAMBER_USAGE_ACTIONS,
  openchamber_terminal: OPENCHAMBER_TERMINAL_ACTIONS,
  openchamber_actions: OPENCHAMBER_PROJECT_ACTIONS_ACTIONS,
  openchamber_workflow: OPENCHAMBER_WORKFLOW_ACTIONS,
  [WORKFLOW_ANSWER_TOOL]: OPENCHAMBER_WORKFLOW_ANSWER_ACTIONS,
  [REPORT_TOOL]: OPENCHAMBER_REPORT_ACTIONS,
});

export const AGENT_TOOL_ACTION_TITLES: Readonly<Record<string, string>> = Object.freeze(Object.fromEntries([
  ...OPENCHAMBER_AGENT_TOOL_ACTION_DEFINITIONS,
  ...OPENCHAMBER_SCHEDULE_ACTION_DEFINITIONS,
  ...OPENCHAMBER_WEB_ACTION_DEFINITIONS,
  ...OPENCHAMBER_MEMORY_ACTION_DEFINITIONS,
  ...OPENCHAMBER_KNOWLEDGE_ACTION_DEFINITIONS,
  ...OPENCHAMBER_NOTIFY_ACTION_DEFINITIONS,
  ...OPENCHAMBER_RENDER_ACTION_DEFINITIONS,
  ...OPENCHAMBER_IMAGE_ACTION_DEFINITIONS,
  ...OPENCHAMBER_SECRET_ACTION_DEFINITIONS,
  ...OPENCHAMBER_USAGE_ACTION_DEFINITIONS,
  ...OPENCHAMBER_TERMINAL_ACTION_DEFINITIONS,
  ...OPENCHAMBER_PROJECT_ACTIONS_ACTION_DEFINITIONS,
  ...OPENCHAMBER_WORKFLOW_ACTION_DEFINITIONS,
  ...OPENCHAMBER_WORKFLOW_ANSWER_ACTION_DEFINITIONS,
  ...OPENCHAMBER_REPORT_ACTION_DEFINITIONS,
].map(({ action, title }) => [action, title])));

const bareName = (action: string) => {
  const separator = action.indexOf('.');
  return separator === -1 ? action : action.slice(separator + 1);
};

export const bareActionAliases = (actions: readonly string[]) => Object.fromEntries(
  actions
    .filter((action) => bareName(action) !== action && uniqueMatch(actions, bareName(action)) === action)
    .map((action) => [bareName(action), action]),
);

const uniqueMatch = (candidates: readonly string[], requested: string) => {
  const matches = candidates.filter((candidate) => bareName(candidate) === requested);
  return matches.length === 1 ? matches[0] : null;
};

export const resolveAgentToolAction = (requested: string | null, toolName: string | null) => {
  const value = requested?.trim() ?? '';
  const scoped = ACTIONS_BY_TOOL[toolName ?? 'null'] ?? null;
  const known = scoped ?? OPENCHAMBER_ALL_ACTIONS;

  if (value && known.includes(value)) {
    return { action: value };
  }
  if (value) {
    const resolved = uniqueMatch(known, value)
      ?? (scoped ? null : uniqueMatch(OPENCHAMBER_ALL_ACTIONS, value));
    if (resolved) {
      return { action: resolved };
    }
  }

  return {
    error: `Unsupported OpenChamber action: ${value || 'missing'}. Use one of: ${known.join(', ')}`,
  };
};

export const OPENCHAMBER_USER_ACTIONS = Object.freeze(['lead.handover', 'lead.answer', 'lead.avatar', 'lead.overview', 'lead.readBrief', 'lead.poolDetails', 'lead.refreshOverview', 'lead.strategy']);

export const OPENCHAMBER_ALL_ACTIONS = Object.freeze([
  ...OPENCHAMBER_USER_ACTIONS,
  ...OPENCHAMBER_CONTROL_ACTIONS,
  ...OPENCHAMBER_WEB_ACTIONS,
  ...OPENCHAMBER_MEMORY_ACTIONS,
  ...OPENCHAMBER_KNOWLEDGE_ACTIONS,
  ...OPENCHAMBER_NOTIFY_ACTIONS,
  ...OPENCHAMBER_RENDER_ACTIONS,
  ...OPENCHAMBER_IMAGE_ACTIONS,
  ...OPENCHAMBER_SECRET_ACTIONS,
  ...OPENCHAMBER_USAGE_ACTIONS,
  ...OPENCHAMBER_TERMINAL_ACTIONS,
  ...OPENCHAMBER_PROJECT_ACTIONS_ACTIONS,
  ...OPENCHAMBER_WORKFLOW_ACTIONS,
  ...OPENCHAMBER_WORKFLOW_ANSWER_ACTIONS,
  ...OPENCHAMBER_REPORT_ACTIONS,
]);
