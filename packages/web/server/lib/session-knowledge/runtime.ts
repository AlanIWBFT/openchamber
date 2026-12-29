import type {
  Checkout,
  KnowledgeEntries,
  KnowledgeInput,
  KnowledgeNote,
  KnowledgePlan,
  KnowledgeSummary,
  MemoryIndex,
  MemoryIndexMeasurement,
  MemoryTitle,
  SessionKnowledgeDependencies,
  SessionMetadata,
  SessionPins,
} from './contracts.js';
import { hasMessage, isNonEmptyString, isOpenChamberMetadata, isSessionMetadata, isStoredPins } from './guards.js';
import { z } from 'zod';
import type { PinCopy } from './contracts.js';

import { UI_BLOCKS_ASKING_GUIDANCE, UI_BLOCKS_GUIDANCE } from './ui-blocks-guidance.js';
import { leadBriefEntry, leadGuidance } from '../session-lead/guidance.js';
import { readLead, type Lead } from '../session-lead/metadata.js';
import { childOwnerOf } from '../session-lineage.js';
import { isActionDenied } from '../opencode/permission-rules.js';
import { workerGuidance, workerLink } from '../pools/worker-policy.js';
import { createKeyedSerializer } from '../shared/keyed-serializer.js';

const pinCopies = z.array(z.object({ kind: z.enum(['note', 'plan']), id: z.string(), body: z.string(), title: z.string() }));
const PINS_METADATA_KEY = 'project_context_pins';

export const KNOWLEDGE_ENTRY_KEYS = {
  checkout: 'openchamber.checkout',
  pinned: 'openchamber.pinned',
  memory: 'openchamber.memory',
  guidance: 'openchamber.guidance',
  delegation: 'openchamber.delegation',
  naming: 'openchamber.naming',
  machines: 'openchamber.machines',
  actions: 'openchamber.actions',
  render: 'openchamber.render',
  secrets: 'openchamber.secrets',
  workflow: 'openchamber.workflow',
  cards: 'openchamber.cards',
  memoryRules: 'openchamber.memory-rules',
  responseStyle: 'openchamber.response-style',
  extensions: 'openchamber.extensions',
  lead: 'openchamber.lead',
  leadBrief: 'openchamber.lead-brief',
} as const;

const ROLE_ENTRY_KEYS = [
  KNOWLEDGE_ENTRY_KEYS.guidance,
  KNOWLEDGE_ENTRY_KEYS.delegation,
  KNOWLEDGE_ENTRY_KEYS.naming,
  KNOWLEDGE_ENTRY_KEYS.machines,
  KNOWLEDGE_ENTRY_KEYS.render,
  KNOWLEDGE_ENTRY_KEYS.secrets,
  KNOWLEDGE_ENTRY_KEYS.workflow,
  KNOWLEDGE_ENTRY_KEYS.cards,
  KNOWLEDGE_ENTRY_KEYS.lead,
  KNOWLEDGE_ENTRY_KEYS.leadBrief,
] as const;

const TOOL_ENTRY_KEYS = [...ROLE_ENTRY_KEYS, KNOWLEDGE_ENTRY_KEYS.memory, KNOWLEDGE_ENTRY_KEYS.memoryRules, KNOWLEDGE_ENTRY_KEYS.checkout, KNOWLEDGE_ENTRY_KEYS.actions];

const CONTROL_TOOL = 'openchamber';
const MEMORY_TOOL = 'openchamber_memory';
const RENDER_TOOL = 'openchamber_render';
const SECRET_TOOL = 'openchamber_secret';
const WORKFLOW_TOOL = 'openchamber_workflow';
const ACTIONS_TOOL = 'openchamber_actions';

const KNOWLEDGE_MAX_LENGTH = 8000;

const truncate = (value: string) => (
  value.length <= KNOWLEDGE_MAX_LENGTH
    ? value
    : `${value.slice(0, KNOWLEDGE_MAX_LENGTH - 1)}…\n\n(truncated)`
);

const describeCheckout = ({ directory, branch, placeholder = false }: Checkout) => {
  if (!branch) return `This session works in \`${directory}\`, with no branch checked out.`;
  const where = `This session works in \`${directory}\`, on branch \`${branch}\`.`;
  return placeholder ? `${where} ${placeholderBranchGuidance(branch)}` : where;
};

const placeholderBranchGuidance = (branch: string) => `Its name \`${branch}\` is a placeholder OpenChamber generated, not one the user chose,`
  + ' and it is not pushed yet. Name the task with work.name, passing branch too: work.name renames the branch to it.'
  + " Follow the naming the repository's other branches use (`git branch -a`); with none, `<type>/<short-kebab-case>`"
  + ' with the conventional commit types, such as `fix/login-timeout`. No tool or app prefix.'
  + ' A placeholder made for an issue (`issue-180-merry-salamander`) keeps the issue number: work.name puts `180-` in front of'
  + " your name's last segment (`fix/180-login-timeout`) unless your name already has it.";

const memoryTitleLines = (entries: MemoryTitle[]) => entries
  .slice()
  .sort((a, b) => (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt))
  .map((entry) => `- ${entry.title}`);

const memorySaveGuidance = (isLead: boolean) => 'openchamber_memory persists across sessions. Save durable facts without asking; honor explicit requests to remember. Never store secrets, credentials or facts the user asked you not to keep.'
  + (isLead ? ' What the user says about how you lead goes in lead.brief, not here: corrections to how you run this work or report, its constraints and approvals.' : '')
  + ' A correction or confirmation alone is not a preference. Keep task directions, progress, experiments and anything of uncertain future use in this chat.'
  + ' Put project decisions and reasons in matching AGENTS.md, skills or module docs first. Use project memory only for private facts or when no suitable file exists. Skip what code, docs or skills already explain.'
  + ' Use global scope for cross-project preferences and circumstances. Save one fact per entry with its conditions and reason. Mention saves and doc changes in the final reply after your last tool call.';

export const SESSION_LINK_GUIDANCE = 'For control actions use tools.openchamber inside execute; if execute is unavailable call openchamber directly.'
  + ' For examples use {action:"help",parameters:{topic:"session.send"}}. Lost a post or dispatch receipt? Check operation.list then operation.read before sending again.'
  + ' Immediately session.link each issue, PR or MR assigned for work, investigation or review, opened or resolved here. Skip passing mentions.';

export const WORK_NAME_GUIDANCE = "Call work.name once the task is clear: up to 4 words naming the task, never a step, in the language of the user's latest message. A branch name stays in English. Rename only for a different task. Keep user names.";

const waitForWork = 'Code Mode: JSON.parse openchamber results, check ok before data. Use wait.start only for pending work that will not wake you itself.'
  + ' Background subagents and ownWork results wake you. Continue independent work, then end the turn if blocked. Skip extra timers.';

export const WAIT_GUIDANCE = waitForWork
  + ' Check wait.list, register {source:"script",args:{code,minutes,hours}} for one model-free check and wake, then end turn. No polling or recurring model calls. A recurring check for a duty the user gave you: schedule.create with a check command, which wakes you only on a finding.';

const childGuidance = (local: boolean) => [
  SESSION_LINK_GUIDANCE, waitForWork,
  'See wait.list for one-shot checks. No polling. Ask your owner via openchamber_report (needs-decision). Never consult peers on independent reviews.',
  ...(local ? ['If collaboration is authorized, session.list {peers:true} finds peers by task title, even idle ones. Use session.send with to:ref or to:{authorOf:3} for a post. Add returnResult:true only if you need a reply.'] : []),
].join('\n\n');

const delegationGuidance = (lead: boolean) => (lead
  ? 'As Lead, delegate all substantive investigation, implementation and testing. Own decisions and final acceptance. Work'
  : 'Own the outcome through verification. Work directly, delegate the whole task or share it,')
  + ' within user and project rules, refusals, tool permissions, model approvals and budget. Keep tightly coupled work with one owner.'
  + (lead ? '' : ' Weigh the context a fresh agent needs against the value of keeping a long investigation in its session, even without parallel speedup. Gather what you need to choose.')
  + ' Adapt as evidence changes. Pass on scope, constraints, shared workspace checks and acceptance criteria. Let each owner investigate and verify their part.'
  + ' Ask for concise conclusions, evidence references, risks and open issues. Keep raw data at the source.'
  + (lead ? '' : ' Verify what matters; reuse an agent for follow-up or start fresh for independence.')
  + ' The native general subagent can take a whole task. Set the native subagent model only on explicit user request.'
  + ' For supervised work use OpenChamber actions with {ownWork:true,prompt}: session.create for fresh context or session.fork for your full settled history here. Check promptDispatched and resultDelivery.'
  + ' Omit ownWork for user chats. The separate tools.opencode.session.create requires an explicit user request.';

export const DISPATCH_GUIDANCE = 'Fresh context: subagent tool (reuse via sessionID).'
  + ' Find via session.list. Use a local ref as to on session.send. For results add returnResult:true to session.send or session.fork prompts.'
  + ' Batch noisy results with watch.start (childIds, minutes); watch.read for detail. For queues, dependencies or shared resources consider squad.create within approved models; verify squad.result evidence.';

export const WAKE_REPLY_GUIDANCE = 'After a background or session wake, say in your final reply what changed since your last one and repeat outstanding questions, decisions and user steps. Do not recap earlier findings.';

export const directToolsGuidance = (names: string[]) =>
  `For ${names.join(', ')}, call directly when offered as a direct tool. Otherwise in execute use search({query: name, limit: 1}) with the exact tool name alone (no namespace or keywords), then await the call.`;

const SHOW_PAGE_GUIDANCE = 'openchamber_render: one inline HTML page per answer for mockups (match project CSS/theme) or custom drawings. Always use reply blocks for data, charts and comparisons. Show display-only pages just before final reply; avoid repeating them.';

export const RENDER_PAGE_GUIDANCE = SHOW_PAGE_GUIDANCE
  + ' Visual design choices: html with awaitAnswer. For any nonblocking choice use answerLater instead and continue; answers arrive as messages.';

export const LEAD_ASKING_GUIDANCE = 'Asking the user: a decision goes on a lead.digest question card, never in a block of your reply or the question tool.'
  + ' When the answer needs what a card cannot hold, such as a visual comparison or typed fields, use openchamber_render with answerLater:'
  + ' the call returns at once, so reports keep reaching you while the page is open.';

const LEAD_UI_BLOCKS_GUIDANCE = UI_BLOCKS_GUIDANCE.replace(UI_BLOCKS_ASKING_GUIDANCE, () => LEAD_ASKING_GUIDANCE);

const memoryRules = ({ global, project, enabled }: MemoryIndex, isLead: boolean) => [
  enabled ? memorySaveGuidance(isLead) : '',
  enabled || global.length || project.length
    ? 'Memory titles only, newest first. Before working or delegating, read every relevant entry via openchamber_memory for conditions and reasons, once per conversation and again after summarization. Verify files, flags and commands.'
    : '',
].filter(Boolean).join('\n\n');

const buildMemoryBlock = ({ global, project, enabled = false, complete = false }: MemoryIndex) => {
  if (global.length === 0 && project.length === 0) {
    return enabled && complete ? 'Nothing is stored yet.' : '';
  }
  const scopes = [
    { heading: '### About the user', lines: memoryTitleLines(global) },
    { heading: '### About this project', lines: memoryTitleLines(project) },
  ].filter((scope) => scope.lines.length > 0);

  const OMITTED_NOTE_RESERVE = 120;
  let budget = KNOWLEDGE_MAX_LENGTH - OMITTED_NOTE_RESERVE
    - scopes.reduce((sum, scope) => sum + scope.heading.length + 4, 0);
  let omitted = 0;
  const sections = scopes.map((scope) => {
    const kept = [];
    for (const line of scope.lines) {
      if (line.length + 1 > budget) {
        budget = 0;
        omitted += 1;
        continue;
      }
      kept.push(line);
      budget -= line.length + 1;
    }
    return kept.length > 0 ? `${scope.heading}\n\n${kept.join('\n')}` : '';
  }).filter(Boolean);

  return [
    ...sections,
    ...(omitted > 0 ? [`${omitted} older titles did not fit here; memory.list gives every title.`] : []),
  ].join('\n\n');
};

export const measureMemoryIndex = ({ global, project }: Pick<MemoryIndex, 'global' | 'project'>): MemoryIndexMeasurement => {
  const block = buildMemoryBlock({ global, project, enabled: true, complete: true });
  const omitted = Number(/(\d+) older titles did not fit here/.exec(block)?.[1] ?? 0);
  return { budget: KNOWLEDGE_MAX_LENGTH, used: block.length, omitted };
};

const buildPinnedBlock = ({ notes, plans }: { notes: KnowledgeNote[]; plans: KnowledgePlan[] }) => {
  const sections = [];
  if (notes.length > 0) {
    const rendered = notes
      .slice()
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((note) => `- ${note.body.trim()}`)
      .join('\n');
    sections.push(`## Pinned notes\n\n${rendered}`);
  }
  for (const plan of plans) {
    sections.push(plan.body
      ? `## Pinned plan: ${plan.title}\n\n${plan.body}`
      : `## Pinned plan: ${plan.title}\n\n(plan content unavailable)`);
  }
  if (sections.length === 0) return '';

  return [
    'The user pinned the following project context.',
    ...sections,
  ].join('\n\n');
};

export const REPLY_COMMAND_GUIDANCE = 'Commands for the user to run: reply with a ```bash fence and end turn. Run uses the session folder without stdin; no prompts. Continue automatically on output.';

export const WORKFLOW_GUIDANCE = 'Consider openchamber_workflow for repeated phases or cross-checks at scale. Before proposing, check models.list via tools.openchamber inside execute or directly if execute is unavailable. Recommend an available model per phase based on capability and quota. Unspecified agents inherit your model.'
  + ' For planning only, give the workflow proposal in your reply without asking for approval yet. Run on request after chat approval of plan and models even with auto-approval; never start one unasked.';

export const SECRET_REQUEST_GUIDANCE = 'Always request API keys, tokens, passwords and other secrets privately via openchamber_secret (action "secret.request" for a file, "secret.run" for a command). Never ask for them in chat text. Call secret.list before asking for a new one and reuse a listed name exactly.';

export const PROJECT_ACTIONS_GUIDANCE = 'Start this app via saved actions.list then actions.run (tools.openchamber_actions in execute or direct if unavailable). Avoid duplicate shell runs.';

export const MACHINES_GUIDANCE = 'machines.list: free slots and project folders. Target remote work by {kind:"node",node:"id or name"} (session.create, models.search). session.create also takes {kind:"auto"} for most slots including local. Use project-relative prompts. Missing project: project menu → Use on a machine….';

export const WORKFLOW_MACHINES_GUIDANCE = 'Workflow agent target: {kind:"node",node:"name"} or {kind:"auto"} (includes local); omit with forkFrom. Remote uses host default model, needs project there and relative paths.';

export const buildKnowledgeEntries = ({ notes, plans, memory, linking = false, naming = false, rendering = false, secrets = false, workflows = false, projectActions = false, machines = false, checkout = null, responseStyleInstruction, extensions, lead }: KnowledgeInput) => {
  const isLead = linking && Boolean(lead);
  const directTools = [rendering ? RENDER_TOOL : '', secrets ? SECRET_TOOL : '', workflows ? WORKFLOW_TOOL : ''].filter(Boolean);
  const entries: KnowledgeEntries = {
    [KNOWLEDGE_ENTRY_KEYS.memoryRules]: memoryRules(memory, isLead),
    [KNOWLEDGE_ENTRY_KEYS.memory]: truncate(buildMemoryBlock(memory)),
    [KNOWLEDGE_ENTRY_KEYS.guidance]: linking ? [
      SESSION_LINK_GUIDANCE, WAIT_GUIDANCE,
      ...(isLead ? [] : [DISPATCH_GUIDANCE, WAKE_REPLY_GUIDANCE]),
    ].join('\n\n') : '',
    [KNOWLEDGE_ENTRY_KEYS.naming]: linking && naming ? WORK_NAME_GUIDANCE : '',
    [KNOWLEDGE_ENTRY_KEYS.render]: rendering ? [
      isLead ? LEAD_UI_BLOCKS_GUIDANCE : UI_BLOCKS_GUIDANCE,
      isLead ? SHOW_PAGE_GUIDANCE : RENDER_PAGE_GUIDANCE,
      REPLY_COMMAND_GUIDANCE,
    ].join('\n\n') : '',
    [KNOWLEDGE_ENTRY_KEYS.secrets]: secrets ? SECRET_REQUEST_GUIDANCE : '',
    [KNOWLEDGE_ENTRY_KEYS.workflow]: workflows && !isLead ? WORKFLOW_GUIDANCE : '',
    [KNOWLEDGE_ENTRY_KEYS.cards]: directTools.length ? directToolsGuidance(directTools) : '',
    [KNOWLEDGE_ENTRY_KEYS.actions]: projectActions ? PROJECT_ACTIONS_GUIDANCE : '',
    [KNOWLEDGE_ENTRY_KEYS.machines]: [
      machines && linking ? MACHINES_GUIDANCE : '',
      machines && workflows ? WORKFLOW_MACHINES_GUIDANCE : '',
    ].filter(Boolean).join('\n\n'),
  };
  if (!linking || lead !== undefined) entries[KNOWLEDGE_ENTRY_KEYS.delegation] = linking ? delegationGuidance(isLead) : '';
  if (notes && plans) entries[KNOWLEDGE_ENTRY_KEYS.pinned] = truncate(buildPinnedBlock({ notes, plans }));
  if (responseStyleInstruction !== undefined) {
    entries[KNOWLEDGE_ENTRY_KEYS.responseStyle] = (responseStyleInstruction ?? '').trim();
  }
  if (extensions !== undefined) entries[KNOWLEDGE_ENTRY_KEYS.extensions] = truncate(extensions);
  if (!linking) entries[KNOWLEDGE_ENTRY_KEYS.checkout] = '';
  else if (checkout) entries[KNOWLEDGE_ENTRY_KEYS.checkout] = describeCheckout(checkout);
  if (!linking || lead === null) {
    entries[KNOWLEDGE_ENTRY_KEYS.lead] = '';
    entries[KNOWLEDGE_ENTRY_KEYS.leadBrief] = '';
  } else if (lead) {
    entries[KNOWLEDGE_ENTRY_KEYS.lead] = leadGuidance(lead.modelApproval);
    if (lead.brief !== undefined) entries[KNOWLEDGE_ENTRY_KEYS.leadBrief] = leadBriefEntry(lead.brief);
  }
  return entries;
};

export const createSessionKnowledgeRuntime = (dependencies: SessionKnowledgeDependencies) => {
  const {
    projectContextRuntime,
    agentMemoryRuntime,
    resolveProjectId,
    isAgentMemoryEnabled,
    isToolHost = async () => true,
    readAgentRules = async () => [],
    isMemoryToolAvailable,
    isSessionLinkingAvailable = null,
    isWorkNamingAvailable = async () => false,
    readCheckoutBranch = null,
    readPlaceholderBranch = null,
    isPageRenderingAvailable = async () => false,
    isSecretRequestAvailable = async () => false,
    isWorkflowAvailable = async () => false,
    hasProjectActions = async () => false,
    isMachineWorkAvailable = async () => false,
    readExtensionInstructions = async () => '',
    readLeadBrief = null,
    isLeadModelApprovalEnabled,
    readSessionMetadata = null,
    persistSessionMetadata = null,
    instructionEntries = null,
  } = dependencies;

  const requireMetadataStore = () => {
    if (!readSessionMetadata || !persistSessionMetadata) {
      throw new Error('project knowledge needs a session metadata store');
    }
    return { readSessionMetadata, persistSessionMetadata };
  };

  const readStoredSession = async (sessionId: string, options?: { directory: string }) => {
    if (!readSessionMetadata) throw new TypeError('readSessionMetadata is not a function');
    return { metadata: await readSessionMetadata(sessionId, options) };
  };

  const readPins = (session?: { metadata?: unknown } | null): SessionPins => {
    const metadata = isSessionMetadata(session?.metadata) ? session.metadata : {};
    const openchamber = isOpenChamberMetadata(metadata.openchamber) ? metadata.openchamber : {};
    const pins = isStoredPins(openchamber[PINS_METADATA_KEY]) ? openchamber[PINS_METADATA_KEY] : {};
    const copies = pinCopies.safeParse(pins.copies);
    const result: SessionPins = {
      notes: Array.isArray(pins.notes)
        ? [...new Set(pins.notes.filter(isNonEmptyString).map((entry) => entry.trim()))]
        : [],
      plans: Array.isArray(pins.plans)
        ? [...new Set(pins.plans.filter(isNonEmptyString).map((entry) => entry.trim()))]
        : [],
    };
    if (copies.success) result.copies = copies.data;
    return result;
  };

  const toolAccess = async (directory: string, send?: { sessionId: string; nextAgent?: string | undefined }) => {
    const hostHasTools = await Promise.resolve(isToolHost(directory)).catch(() => null);
    const agentRules = hostHasTools === true && send
      ? await readAgentRules(send.sessionId, directory, send.nextAgent).catch(() => null)
      : [];
    const toolHost = agentRules ? hostHasTools : null;
    const has = (tool: string) => toolHost === true && agentRules !== null && !isActionDenied(agentRules, tool);
    const linking = has(CONTROL_TOOL) && isSessionLinkingAvailable
      ? await Promise.resolve(isSessionLinkingAvailable()).catch(() => false)
      : false;
    return { toolHost, has, linking };
  };

  const collect = async (directory: string, pins: SessionPins | null = { notes: [], plans: [] }, send?: { sessionId: string; nextAgent?: string | undefined }) => {
    const projectId = directory ? await resolveProjectId(directory) : '';

    let notes: KnowledgeNote[] | undefined = [];
    let plans: KnowledgePlan[] | undefined = [];
    if (!pins) {
      notes = undefined;
      plans = undefined;
    } else if (projectId && (pins.notes.length > 0 || pins.plans.length > 0)) {
      try {
        const context = await projectContextRuntime.readContext(projectId);
        const noteIds = new Set(pins.notes);
        const planIds = new Set(pins.plans);
        notes = (context.notes || []).filter((note) => noteIds.has(note.id));
        const pinnedPlans = (context.plans || []).filter((plan) => planIds.has(plan.id));
        plans = await Promise.all(pinnedPlans.map(async (plan) => {
          try {
            const content = await projectContextRuntime.readPlan(projectId, plan.id);
            return { id: plan.id, title: plan.title, body: content?.body?.trim() || '' };
          } catch {
            return { id: plan.id, title: plan.title, body: '' };
          }
        }));
      } catch {
        notes = undefined;
        plans = undefined;
      }
    }

    for (const copy of pins?.copies ?? []) {
      if (copy.kind === 'note') notes?.push({ ...copy, createdAt: 0 });
      else plans?.push(copy);
    }
    const { toolHost, has, linking } = await toolAccess(directory, send);

    let memory: MemoryIndex = { global: [], project: [], enabled: false, complete: false };
    const memoryEnabled = has(MEMORY_TOOL) && (isMemoryToolAvailable
      ? await isMemoryToolAvailable().catch(() => false)
      : true);
    if (memoryEnabled) {
      try {
        const stored = await agentMemoryRuntime.readAll(projectId || null);
        const visible = (entries: MemoryTitle[]) => entries.filter((entry) => !entry.flagged);
        memory = {
          global: stored.globalFailed ? [] : visible(stored.global),
          project: stored.projectFailed ? [] : visible(stored.project),
          enabled: true,
          complete: !stored.globalFailed && !stored.projectFailed,
        };
      } catch {
        memory = { global: [], project: [], enabled: true, complete: false };
      }
    }

    const naming = linking && Boolean(directory)
      && await Promise.resolve(isWorkNamingAvailable(directory)).catch(() => false);
    const branch = linking && directory && readCheckoutBranch
      ? await Promise.resolve(readCheckoutBranch(directory)).catch(() => null)
      : null;
    const placeholder = branch && readPlaceholderBranch
      ? await Promise.resolve(readPlaceholderBranch(directory, branch)).then((name) => name === branch, () => false)
      : false;
    const checkout = branch !== null ? { directory, branch, placeholder } : null;

    const rendering = has(RENDER_TOOL) && await Promise.resolve(isPageRenderingAvailable()).catch(() => false);
    const secrets = has(SECRET_TOOL) && await Promise.resolve(isSecretRequestAvailable()).catch(() => false);
    const workflows = has(WORKFLOW_TOOL) && await Promise.resolve(isWorkflowAvailable()).catch(() => false);
    const projectActions = has(ACTIONS_TOOL) && Boolean(directory) && await Promise.resolve(hasProjectActions(directory)).catch(() => false);
    const machines = (linking || workflows) && await Promise.resolve(isMachineWorkAvailable()).catch(() => false);

    return { notes, plans, memory, linking, naming, rendering, secrets, workflows, projectActions, machines, checkout, toolHost };
  };

  const collectSummary = async (directory: string, pins: SessionPins = { notes: [], plans: [] }): Promise<KnowledgeSummary> => {
    const projectId = directory ? await resolveProjectId(directory) : '';
    const empty = { notes: [], plans: [], memory: { global: 0, project: 0 } };
    if (!projectId) return empty;

    let notes: KnowledgeSummary['notes'] = [];
    let plans: KnowledgeSummary['plans'] = [];
    let unreadablePlans: string[] = [];
    if (pins.notes.length > 0 || pins.plans.length > 0) {
      const context = await projectContextRuntime.readContext(projectId);
      const noteIds = new Set(pins.notes);
      const planIds = new Set(pins.plans);
      notes = (context.notes || []).filter((note) => noteIds.has(note.id))
        .map((note) => ({ id: note.id, body: note.body, origin: note.origin ?? null }));
      plans = (context.plans || []).filter((plan) => planIds.has(plan.id))
        .map((plan) => ({ id: plan.id, title: plan.title }));
      if (context.sharedPlansError) {
        const readable = new Set(plans.map((plan) => plan.id));
        unreadablePlans = pins.plans.filter((id) => !readable.has(id));
      }
    }

    let memory = { global: 0, project: 0 };
    const memoryEnabled = isAgentMemoryEnabled
      ? await isAgentMemoryEnabled().catch(() => false)
      : true;
    if (memoryEnabled) {
      try {
        const stored = await agentMemoryRuntime.readAll(projectId);
        memory = {
          global: stored.globalFailed ? 0 : stored.global.length,
          project: stored.projectFailed ? 0 : stored.project.length,
        };
      } catch {
        memory = { global: 0, project: 0 };
      }
    }

    const summary: KnowledgeSummary = { notes, plans, memory };
    if (unreadablePlans.length > 0) summary.unreadablePlans = unreadablePlans;
    return summary;
  };

  const collectSummaryForSession = async (sessionId: string, directory: string) => {
    const pins = readPins(readSessionMetadata ? await readStoredSession(sessionId) : null);
    const summary = await collectSummary(directory, pins);
    for (const copy of pins.copies ?? []) {
      if (copy.kind === 'note') summary.notes.push({ id: copy.id, body: copy.body });
      else summary.plans.push({ id: copy.id, title: copy.title });
    }
    return summary;
  };

  const syncOnce = async (sessionId: string, directory: string, responseStyleInstruction?: string | null, nextAgent?: string, forkOwner?: string) => {
    if (!instructionEntries || !sessionId) return false;
    try {
      const session = await readStoredSession(sessionId).catch(() => null);
      const { toolHost, ...collected } = await collect(directory, session ? readPins(session) : null, { sessionId, nextAgent });
      const owner = childOwnerOf(session);
      if (forkOwner && (owner?.kind !== 'local' || owner.sessionId !== forkOwner || toolHost !== true || readLead(session?.metadata))) return false;
      if (collected.checkout && (owner || (!session && readSessionMetadata))) collected.checkout.placeholder = false;
      const entries: Partial<KnowledgeEntries> = buildKnowledgeEntries({
        ...collected,
        ...(owner && { rendering: false, secrets: false, naming: false }),
        responseStyleInstruction,
        extensions: await readExtensionInstructions(directory).catch(() => null) ?? undefined,
        lead: collected.linking && !owner && !workerLink(session?.metadata) ? await readLeadContext(sessionId, session) : null,
      });
      if (owner) {
        entries[KNOWLEDGE_ENTRY_KEYS.delegation] = '';
        if (collected.workflows) entries[KNOWLEDGE_ENTRY_KEYS.workflow] = 'Run openchamber_workflow only on request with user approval of the plan and models, even with auto-approval.';
        if (collected.linking) entries[KNOWLEDGE_ENTRY_KEYS.guidance] = childGuidance(owner.kind === 'local');
      }
      if (workerLink(session?.metadata)) {
        for (const key of ROLE_ENTRY_KEYS) entries[key] = '';
        entries[KNOWLEDGE_ENTRY_KEYS.guidance] = workerGuidance;
      } else if (toolHost === null) {
        for (const key of TOOL_ENTRY_KEYS) delete entries[key];
      } else if (!session && readSessionMetadata) {
        for (const key of [...ROLE_ENTRY_KEYS, KNOWLEDGE_ENTRY_KEYS.memoryRules]) if (entries[key]) delete entries[key];
      }
      const current = await instructionEntries.list?.(sessionId, directory).catch(() => undefined);
      const held = current && new Map(current.map(({ key, value }) => [key, value]));
      const changed = Object.entries(entries).filter(([key, text]) =>
        !held || (text ? held.get(key) !== text : held.has(key)));
      const writes = await Promise.allSettled(changed.map(([key, text]) => (text
        ? instructionEntries.put(sessionId, directory, key, text)
        : instructionEntries.remove(sessionId, directory, key))));
      const failed = writes.find((write) => write.status === 'rejected');
      if (failed) console.warn('[session-knowledge] entry write failed:', failed.reason?.message || failed.reason);
      return !failed;
    } catch (error) {
      console.warn('[session-knowledge] sync failed:', (hasMessage(error) ? error.message : undefined) || error);
      return false;
    }
  };

  const briefDigest = z.object({ lead: z.object({ digest: z.object({
    tracks: z.array(z.object({ id: z.string().min(1) })),
    questions: z.array(z.object({ directionId: z.string().min(1).optional() })),
  }) }) });
  const leadForBrief = (metadata: SessionMetadata | undefined): Lead | null => {
    const lead = readLead(metadata);
    if (!lead?.digest) return lead;
    const stored = briefDigest.safeParse(metadata?.openchamber).data?.lead.digest;
    return stored && stored.tracks.length === lead.digest.tracks.length && stored.questions.length === lead.digest.questions.length ? lead : { at: lead.at };
  };

  const readLeadContext = async (sessionId: string, session: { metadata: SessionMetadata | undefined } | null): Promise<KnowledgeInput['lead'] | undefined> => {
    if (!session) return undefined;
    const lead = leadForBrief(session.metadata);
    if (!lead) return null;
    const [brief, modelApproval] = await Promise.all([
      readLeadBrief?.(sessionId, lead).catch(() => undefined),
      isLeadModelApprovalEnabled?.() ?? true,
    ]);
    return { brief, modelApproval };
  };

  const serializeSync = createKeyedSerializer();
  const syncLeadBrief = (sessionId: string, resolveDirectory: (id: string) => Promise<string | null>, refreshOrExpire: (lead: Lead | null | 'expire-legacy') => Promise<string | null>) =>
    serializeSync(sessionId, async () => {
      const expire = async () => {
        await refreshOrExpire(null);
        return false;
      };
      const directory = await resolveDirectory(sessionId).catch(() => null);
      if (!directory || !instructionEntries) return expire();
      const readCurrent = async () => {
        const session = await readStoredSession(sessionId, { directory }).catch(() => null);
        if (!session || childOwnerOf(session) || workerLink(session.metadata)) return null;
        return leadForBrief(session.metadata);
      };
      const initial = await readCurrent();
      if (!initial || !(await toolAccess(directory, { sessionId })).linking) return expire();
      const lead = await readCurrent();
      if (!lead) return expire();
      if (lead.at !== initial.at) {
        await refreshOrExpire('expire-legacy');
        return false;
      }
      const brief = await refreshOrExpire(lead);
      if (!brief) return false;
      const value = leadBriefEntry(brief);
      const key = KNOWLEDGE_ENTRY_KEYS.leadBrief;
      const current = await instructionEntries.list?.(sessionId, directory).catch(() => undefined);
      if (!current?.some(entry => entry.key === key && entry.value === value)) await instructionEntries.put(sessionId, directory, key, value);
      return true;
    });

  const sync = (sessionId: string, directory: string, responseStyleInstruction?: string | null, nextAgent?: string, forkOwner?: string) => {
    if (!sessionId) return Promise.resolve(false);
    return serializeSync(sessionId, () => syncOnce(sessionId, directory, responseStyleInstruction, nextAgent, forkOwner));
  };

  const serializePin = createKeyedSerializer();
  const setPin = (sessionId: string, directory: string, kind: 'note' | 'plan', id: string, pinned: boolean, copy?: Pick<PinCopy, 'body' | 'title'>): Promise<SessionPins> => serializePin(sessionId, async () => {
    const { persistSessionMetadata } = requireMetadataStore();
    const pins = readPins(await readStoredSession(sessionId));
    const key = kind === 'note' ? 'notes' : 'plans';
    const next = new Set(pins[key]);
    if (pinned && !copy) next.add(id);
    else next.delete(id);
    const copies = pins.copies?.filter((item) => item.id !== id || item.kind !== kind) ?? [];
    if (pinned && copy) copies.push({ ...copy, id, kind });
    const stored = { ...pins, [key]: [...next] };
    if (copies.length || pins.copies) stored.copies = copies;
    await persistSessionMetadata(sessionId, directory, {
      openchamber: { [PINS_METADATA_KEY]: stored },
    });
    return {
      notes: [...stored.notes, ...copies.filter((item) => item.kind === 'note').map((item) => item.id)],
      plans: [...stored.plans, ...copies.filter((item) => item.kind === 'plan').map((item) => item.id)],
    };
  });

  return {
    collect,
    collectSummary,
    collectSummaryForSession,
    sync,
    syncLeadBrief,
    readPins,
    setPin,
  };
};
