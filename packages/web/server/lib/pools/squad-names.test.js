import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { artifactPrompt, captureArtifacts } from './artifacts.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAgentToolRuntime } from '../agent-tool/runtime.js';
import { createOpenChamberControlService } from '../openchamber-control/service.js';
import { openOrchestrator } from '../orchestrator/database.js';
import { createWorkflowAgentSessions } from '../workflows/agent-session.js';
import { POOL_REPORT, createFakeOpenCode } from '../workflows/agent-session.test-support.js';
import { shownNote } from './names.js';
import { createPoolServer } from './server.js';

/** Rows the version before the rename wrote: one worker mid-turn, one question for the owner, one fact. */
const stored = JSON.parse(readFileSync(new URL('./stored-pool.fixture.json', import.meta.url), 'utf8'));
const poolId = stored.pools[0].id;
const squadId = poolId.replace('pool_', 'squad_');

let dir;
let opencode;
let local;
let squads;
let tool;
let changed;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'squad-names-'));
  const db = openOrchestrator(dir);
  for (const [table, rows] of Object.entries(stored)) for (const row of rows) {
    const columns = Object.keys(row);
    db.run(`INSERT INTO ${table}(${columns}) VALUES(${columns.map(() => '?')})`, Object.values(row));
  }
  db.close();
  opencode = createFakeOpenCode();
  opencode.state.active = true;
  local = createWorkflowAgentSessions({ ...opencode.options, pollMs: 5 });
  changed = [];
  const client = () => ({ session: { get: async ({ sessionID }) => ({ id: sessionID, location: { directory: '/repo' } }) } });
  squads = createPoolServer(dir, local, { shutdown() {} }, client, async () => ({}), (owner, pool) => changed.push([owner, pool]));
  const control = createOpenChamberControlService({ poolRuntime: squads });
  tool = createAgentToolRuntime({
    crypto, fsPromises: fs, path, instanceDir: dir, getActivePort: () => 3901,
    executeAction: control.execute, resolveSessionDirectory: async () => '/repo',
  });
});

afterEach(async () => {
  squads.shutdown();
  local.stop();
  await fs.rm(dir, { recursive: true, force: true });
});

const call = async (action, parameters = {}, sessionID = 'ses_owner') => {
  const result = await tool.execute({ tool: 'openchamber', sessionID, input: { action, ...parameters } });
  if (!result.ok) throw new Error(result.error.message);
  return result.data;
};

describe('a pool saved before the rename', () => {
  it('reads as a squad and finishes its running worker, question and facts', async () => {
    const before = await call('squad.status', { squadId });
    expect(before).toMatchObject({ squadId, running: 1, blocked: 1, knowledge: { facts: [{ text: 'The certificate expires in March' }] } });
    expect(JSON.stringify(await call('squad.list'))).not.toMatch(/pool/i);
    expect(changed).toEqual([]);

    squads.wake();
    await vi.waitFor(() => expect(opencode.state.notes[0]?.text).toBe(
      `Squad ${squadId}, task signing: Which key signs it?\nUse squad.answer with squad:{key,answer}.\nUse squadRef:${before.squadRef} for this squad.`));
    await call('squad.answer', { squadId, squad: { key: 'signing', answer: 'The release key' } });
    opencode.endTurn(POOL_REPORT);
    await vi.waitFor(async () => expect((await call('squad.status', { squadId })).tasks[1]).toMatchObject({
      key: 'build', state: 'done', summary: 'Tests pass', sessionId: 'ses_worker',
    }));
    expect(changed.at(-1)).toMatchObject(['ses_owner', { poolId }]);
  });

  it('answers a lead and a worker that still hold the old action and field names', async () => {
    await expect(call('pool.status', { poolId })).resolves.toMatchObject({ squadId, running: 1 });
    await expect(call('pool.knowledge', { poolId, pool: { knowledge: ['Seen by the worker'] } }, 'ses_worker'))
      .resolves.toMatchObject({ facts: [{}, { text: 'Seen by the worker', source: 'build' }] });
    await expect(call('pool.status', { poolId }, 'ses_stranger')).rejects.toThrow(/not found/);
  });
});

it('says squad in everything a new squad shows its lead and its worker', async () => {
  const created = await call('squad.create', { squad: {
    goal: 'Inspect', approvedModels: ['provider/approved'], limit: 1, resources: [{ name: 'db' }],
    tasks: [{ key: 'a', brief: 'First', resources: ['db'] }, { key: 'b', brief: 'Second', resources: ['db'] }],
  } });
  expect(created.squadId).toMatch(/^squad_/);
  const status = await call('squad.status', { squadId: created.squadId });
  expect(status.tasks[1].waitingFor.map(({ reason }) => reason)).toContain('squad-limit');
  expect(JSON.stringify(status)).not.toMatch(/pool/i);
  const db = openOrchestrator(dir);
  const { body } = db.get('SELECT body FROM pools WHERE owner=? ORDER BY rowid DESC', ['ses_owner']);
  db.close();
  expect(JSON.parse(body).tasks[0].attempt.prompt).not.toMatch(/pool/i);
});

it('shows a result saved before the rename in the new names and keeps what its tasks wrote', () => {
  expect(shownNote(`Pool ${poolId} done. Read pool.result for evidence.\nbuild: Pool pool_1 and pool.result stay`))
    .toBe(`Squad ${squadId} done. Read squad.result for evidence.\nbuild: Pool pool_1 and pool.result stay`);
});

describe('the generated plugin', () => {
  const load = async (get) => {
    const directory = await tool.materializePlugin({ includeControl: true });
    const { default: plugin } = await import(pathToFileURL(path.join(directory, 'index.js')).href);
    const tools = {};
    let before;
    await plugin.setup({
      tool: {
        transform: (edit) => edit({ add: (entry) => { tools[entry.name] = entry; }, remove() {}, namespace() {} }),
        hook: async (name, fn) => { if (name === 'execute.before') before = fn; },
      },
      session: { get, hook: async () => {} },
    });
    const rename = (input, name = 'openchamber') => {
      const event = { tool: name, input };
      before(event);
      return event.input;
    };
    return { tools, rename, before };
  };

  it('expands complete marked shell basenames only for verified worker sessions', async () => {
    const id = 'ses_worker';
    const link = { kind: 'workflow-agent', poolId: 'pool_demo', poolFence: crypto.randomUUID(), parentID: 'ses_owner' };
    const marker = '__OC_SQUAD_ARTIFACT__proof.png';
    const command = `Join-Path $env:TEMP '${marker}'`;
    const session = { id, metadata: { openchamber: link } };
    const get = vi.fn(async () => session);
    const { before } = await load(get);
    const run = async (command, tool = 'shell') => {
      const event = { tool, input: { command, workdir: '/repo', description: marker }, sessionID: id };
      await before(event);
      expect(event.input).toMatchObject({ workdir: '/repo', description: marker });
      return event.input.command;
    };
    for (const value of [command.replace(marker, 'proof.png'), `x${marker}`, `${marker}/extra`, `${marker}:ads`,
      `${marker}?.png`, `${marker}${'a'.repeat(120)}`, '__OC_SQUAD_ARTIFACT__../secret', 'oc-squad-current-proof.png']) {
      expect(await run(value)).toBe(value);
    }
    expect(await run(command, 'read')).toBe(command);
    expect(get).not.toHaveBeenCalled();
    for (const metadata of [{}, { openchamber: { kind: 'workflow-agent', parentID: 'run' } }]) {
      get.mockResolvedValueOnce({ id, metadata });
      expect(await run(command)).toBe(command);
    }
    for (const malformed of [{ poolFence: '' }, { poolFence: 'wrong' }, { poolId: '' }, { parentID: null }, { parentKind: 'run' }]) {
      get.mockResolvedValueOnce({ id, metadata: { openchamber: { ...link, ...malformed } } });
      await expect(run(command)).rejects.toThrow(/claim/);
    }
    for (const value of [null, { ...session, id: 'other' }, { ...session, parentID: 'subagent' }]) {
      get.mockResolvedValueOnce(value);
      await expect(run(command)).rejects.toThrow(/verify/);
    }
    get.mockRejectedValueOnce(new Error('Session unavailable'));
    await expect(run(command)).rejects.toThrow(/unavailable/);
    const expanded = await run(command);
    expect(expanded).toMatch(/^Join-Path \$env:TEMP 'oc-squad-[\da-f]{32}-proof\.png'$/);
    expect(expanded).not.toContain(link.poolFence);
    expect(await run(command)).toBe(expanded);
    expect(await run(`"${marker}" "$env:TEMP\\${marker}" "/tmp/${marker}"`)).not.toContain(marker);
  });

  it('isolates the same short name across concurrent machines and a reused session', async () => {
    const local = { kind: 'workflow-agent', poolId: 'pool_demo', poolFence: crypto.randomUUID(), parentID: 'ses_owner' };
    const remote = { ...local, poolFence: crypto.randomUUID(), parentKind: 'run', parentID: local.poolId, remoteOwner: { hub: 'hub', sessionId: local.poolId } };
    const links = { ses_local: local, ses_remote: remote };
    const { before } = await load(async ({ sessionID }) => ({ data: { id: sessionID, metadata: { openchamber: links[sessionID] } } }));
    const marker = '__OC_SQUAD_ARTIFACT__proof.png';
    expect(artifactPrompt()).toContain(marker);
    expect(artifactPrompt()).not.toMatch(/oc-squad-[\da-f]{32}/);
    const staged = async sessionID => {
      const event = { sessionID, tool: 'shell', input: { command: marker } };
      await before(event);
      expect(event.input.command).toMatch(/^oc-squad-[\da-f]{32}-proof\.png$/);
      return path.join(os.tmpdir(), event.input.command);
    };
    const names = await Promise.all(Object.keys(links).map(staged));
    const input = [{ kind: 'file', name: 'proof.png', label: 'Proof' }];
    try {
      expect(names[0]).not.toBe(names[1]);
      await Promise.all(names.map((file, index) => fs.writeFile(file, `capture ${index}`, { flag: 'wx' })));
      for (const [index, link] of Object.values(links).entries()) {
        const { captured } = captureArtifacts(link.poolFence, input);
        expect(Buffer.from(captured[0], 'base64').toString()).toBe(`capture ${index}`);
      }
      const original = local.poolFence;
      local.poolFence = crypto.randomUUID();
      expect(await staged('ses_local')).not.toBe(names[0]);
      expect(() => captureArtifacts(local.poolFence, input)).toThrow(/staged/);
      captureArtifacts(original, input).discard();
      expect(await fs.readFile(names[1], 'utf8')).toBe('capture 1');
    } finally {
      await Promise.all(names.map(file => fs.rm(file, { force: true })));
    }
  });

  it('turns an old call into one the advertised schema accepts, and never advertises the old names', async () => {
    const { tools, rename } = await load();
    const { action } = tools.openchamber.input.properties;
    const input = rename({ action: 'pool.answer', parameters: { poolId, pool: { key: 'signing', answer: 'Keep "pool" as it is' } } });
    expect(action.enum).toContain(input.action);
    expect(input).toEqual({ action: 'squad.answer', parameters: { squadId: poolId, squad: { key: 'signing', answer: 'Keep "pool" as it is' } } });
    expect(JSON.stringify(tools)).not.toMatch(/pool/i);
  });

  it('renames digest links in a list or its JSON text, and leaves prose and other calls alone', async () => {
    const { rename } = await load();
    const track = { id: 'ship', title: 'The "poolIds": field', poolIds: [poolId] };
    const renamed = { id: 'ship', title: 'The "poolIds": field', squadIds: [poolId] };
    expect(rename({ action: 'lead.digest', parameters: { tracks: [track] } }).parameters.tracks).toEqual([renamed]);
    expect(JSON.parse(rename({ action: 'lead.digest', tracks: JSON.stringify([track]) }).tracks)).toEqual([renamed]);
    expect(rename({ action: 'session.send', parameters: { prompt: 'x', pool: 1 } })).toEqual({ action: 'session.send', parameters: { prompt: 'x', pool: 1 } });
    const other = { action: 'pool.status' };
    expect(rename(other, 'somebody_elses_tool')).toBe(other);
  });
});
