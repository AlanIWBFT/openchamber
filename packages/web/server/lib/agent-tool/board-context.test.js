import crypto from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createRuntime, loadTools, prepareManagedEnv } from './runtime.test-support.js';

it('keeps thread and post references within the escaped directory budget across three full boards', async () => {
  const { dataDir, runtime } = await createRuntime();
  const env = await prepareManagedEnv(runtime, { includeControl: true });
  const hooks = {};
  const tools = await loadTools(dataDir, 'full-directory', hooks);
  const post = n => ({ threadId: n, postId: n + 10, title: `clock${n}<${'>'.repeat(110)}` });
  const boards = [1, 2, 3].map(n => ({
    boardId: `board_${crypto.randomUUID()}`, title: `Project ${n}`, newest: 16,
    topics: [6, 5, 4].map(post), pending: [1, 2, 3].map(post),
  }));
  vi.stubEnv('OPENCHAMBER_AGENT_TOOL_URL', env.OPENCHAMBER_AGENT_TOOL_URL);
  vi.stubEnv('OPENCHAMBER_AGENT_TOOL_TOKEN', env.OPENCHAMBER_AGENT_TOOL_TOKEN);
  vi.stubGlobal('fetch', async () => Response.json({ boards, more: true, worker: false }));
  try {
    const draft = { sessionID: 'ses_owner', agent: 'build', messages: [], tools: { openchamber: tools.openchamber } };
    await hooks.context(draft);
    const text = draft.messages[0].content[0].text;
    expect(text).not.toMatch(/[<>]/);
    const encoded = text.slice(text.indexOf('{"boards":'));
    expect(encoded.length).toBeLessThanOrEqual(3000);
    const directory = JSON.parse(encoded);
    expect(directory.more).toBe(true);
    expect(directory.boards.map(b => b.boardId)).toEqual(boards.map(b => b.boardId));
    for (const board of directory.boards) {
      expect(board.topics.map(p => p.postId)).toEqual([16, 15, 14]);
      expect(board.pending.map(p => p.postId)).toEqual([11, 12, 13]);
      for (const p of [...board.topics, ...board.pending]) expect(p.title).toContain(`clock${p.threadId}<`);
    }
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});
