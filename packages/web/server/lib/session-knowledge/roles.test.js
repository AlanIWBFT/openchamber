import { expect, test } from 'vitest';
import { KNOWLEDGE_ENTRY_KEYS, LEAD_ASKING_GUIDANCE, createSessionKnowledgeRuntime } from './runtime.js';

const DIRECTORY = '/work/project';
const {
  checkout: CHECKOUT, memory: MEMORY, guidance: GUIDANCE, delegation: DELEGATION, naming: NAMING,
  actions: ACTIONS, render: RENDER, workflow: WORKFLOW, secrets: SECRETS, cards: CARDS,
} = KNOWLEDGE_ENTRY_KEYS;

function createEntriesStub() {
  const held = new Map();
  const calls = [];
  return {
    held, calls,
    list: async () => Array.from(held, ([key, value]) => ({ key, value })),
    put: async (_, dir, key, value) => { calls.push(key); held.set(key, value); },
    remove: async (_, dir, key) => { calls.push(key); held.delete(key); },
  };
}

const createRuntime = options => createSessionKnowledgeRuntime({
  resolveProjectId: async () => 'project',
  agentMemoryRuntime: { readAll: async () => ({ global: [{ title: 'Test memory' }], project: [] }) },
  isSessionLinkingAvailable: () => true, isPageRenderingAvailable: () => true, isSecretRequestAvailable: () => true,
  isWorkNamingAvailable: () => true, isWorkflowAvailable: () => true, hasProjectActions: () => true,
  readCheckoutBranch: async () => 'main',
  ...options,
});

test('a Squad worker gets review ownership and no ordinary delegation or user prompts', async () => {
  const instructionEntries = createEntriesStub();
  instructionEntries.held.set(DELEGATION, 'inherited delegation guidance');
  const runtime = createRuntime({
    instructionEntries, readSessionMetadata: async () => ({ openchamber: { kind: 'workflow-agent', poolId: 'pool_a' } }),
  });
  await runtime.sync('ses_worker', DIRECTORY);
  expect(instructionEntries.held.has(DELEGATION)).toBe(false);
  const text = [...instructionEntries.held.values()].join('\n');
  expect(text).toContain('The owner arranges');
  expect(text).toContain('topic:"squad.message"');
  expect(text).not.toMatch(/session\.create|squad\.create|openchamber_workflow|openchamber_render/);
});

test('a supervised fork must replace the inherited role under the confirmed owner before dispatch', async () => {
  const instructionEntries = createEntriesStub();
  instructionEntries.held.set(DELEGATION, 'parent policy');
  instructionEntries.held.set(KNOWLEDGE_ENTRY_KEYS.lead, 'parent role');
  instructionEntries.held.set(RENDER, LEAD_ASKING_GUIDANCE);
  const owner = { openchamber: { kind: 'operator-child', parentID: 'ses_parent' } };
  const sync = (metadata, host = true) => createRuntime({
    instructionEntries, readSessionMetadata: async () => metadata, isToolHost: () => host,
  }).sync('ses_child', DIRECTORY, '', undefined, 'ses_parent');
  expect(await sync({})).toBe(false);
  expect(await sync(owner, null)).toBe(false);
  expect(await sync({ openchamber: { ...owner.openchamber, lead: { at: 1 } } })).toBe(false);
  expect(await sync(owner)).toBe(true);
  expect(instructionEntries.held.has(DELEGATION)).toBe(false);
  expect(instructionEntries.held.has(KNOWLEDGE_ENTRY_KEYS.lead)).toBe(false);
  expect(instructionEntries.held.has(RENDER)).toBe(false);
  expect(instructionEntries.held.get(GUIDANCE)).toContain('openchamber_report');
});

test('a child keeps the checkout location without inheriting a request to rename the shared branch', async () => {
  const instructionEntries = createEntriesStub();
  const branch = 'agile-chipmunk';
  let metadata = {};
  const runtime = createRuntime({
    instructionEntries,
    readSessionMetadata: async () => {
      if (!metadata) throw new Error('unreadable');
      return metadata;
    },
    readCheckoutBranch: async () => branch,
    readPlaceholderBranch: async () => branch,
  });
  const sync = () => runtime.sync('ses_a', DIRECTORY);
  await sync();
  expect(instructionEntries.held.get(CHECKOUT)).toContain('work.name');
  for (const role of [
    { openchamber: { kind: 'operator-child', parentID: 'ses_parent' } },
    null,
    { openchamber: { kind: 'operator-child', remoteOwner: { hub: 'hub', hubLabel: 'Other', sessionId: 'ses_parent' } } },
  ]) {
    metadata = role;
    await sync();
    expect(instructionEntries.held.has(NAMING)).toBe(false);
    const checkout = instructionEntries.held.get(CHECKOUT);
    expect(checkout).toContain(DIRECTORY);
    expect(checkout).toContain(branch);
    expect(checkout).not.toContain('work.name');
  }
});

test('a child gets owner questions and local peer discovery while the user chat gets its own tools back on takeover', async () => {
  const instructionEntries = createEntriesStub();
  const { held, calls } = instructionEntries;
  let link = {};
  const runtime = createRuntime({
    instructionEntries,
    readSessionMetadata: async () => {
      if (!link) throw new Error('unreadable');
      return { openchamber: link };
    },
  });
  const sync = () => runtime.sync('ses_a', DIRECTORY);
  await sync();
  const original = new Map(held);
  link = { kind: 'operator-child', parentID: 'ses_owner' };
  await sync();
  for (const key of [RENDER, SECRETS, NAMING, DELEGATION]) expect(held.has(key)).toBe(false);
  expect(held.get(CARDS)).not.toMatch(/openchamber_render|openchamber_secret/);
  expect(held.get(WORKFLOW)).toMatch(/user approval.*plan and models/);
  for (const key of [CHECKOUT, MEMORY, ACTIONS]) {
    expect(original.has(key)).toBe(true);
    expect(held.get(key)).toBe(original.get(key));
  }
  const text = held.get(GUIDANCE);
  for (const hint of ['session.link', 'wait.start', 'peers:true', 'session.send', 'to:{authorOf:3}', 'operation.list', 'operation.read', 'returnResult:true', 'openchamber_report']) expect(text).toContain(hint);
  expect(text).not.toMatch(/board\.|squad\.create|schedule\.create|user steps/);
  expect(text).toMatch(/never consult peers.*independent reviews/i);
  calls.length = 0;
  await sync();
  link = null;
  await sync();
  expect(calls).toEqual([]);
  link = { kind: 'operator-child', remoteOwner: { hub: 'hub', hubLabel: 'Other', sessionId: 'ses_owner' } };
  await sync();
  expect(held.get(GUIDANCE)).not.toContain('peers:true');
  expect(held.get(GUIDANCE)).toContain('openchamber_report');
  expect(held.has(RENDER)).toBe(false);
  link = {};
  await sync();
  expect(held).toEqual(original);
});
