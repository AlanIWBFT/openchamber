import { describe, expect, it } from 'vitest';
import { createLeadHandover } from './handover.js';
import { createSessionKnowledgeRuntime } from '../session-knowledge/runtime.js';

const createError = (message, status) => Object.assign(new Error(message), { status });
const LEAD = { openchamber: { lead: { at: 1 } } };

describe('handing a session to a lead', () => {
  const setup = ({ sessions = {}, busy = false, failMetadata = false, failWake = false, revert = undefined, malformed = false } = {}) => {
    const metadata = { ses_lead: LEAD, ses_old: {}, ...sessions };
    const calls = [];
    const entries = new Map([['openchamber.render', 'ask the user']]);
    const knowledge = createSessionKnowledgeRuntime({
      resolveProjectId: async () => null, readSessionMetadata: async id => metadata[id],
      isMemoryToolAvailable: async () => false, isSessionLinkingAvailable: () => true, isPageRenderingAvailable: () => true,
      instructionEntries: {
        put: async (id, _, key, value) => { if (id === 'ses_old') entries.set(key, value); },
        remove: async (id, _, key) => { if (id === 'ses_old') entries.delete(key); },
      },
    });
    const records = Array.from({ length: busy ? 101 : 0 }, (_, i) => ({ id: `msg_turn${i}`, type: 'assistant' }));
    records.push({ id: 'msg_idle', type: 'idle' });
    const client = {
      session: {
        get: async ({ sessionID }) => ({ id: sessionID, title: 'Old work', revert: sessionID === 'ses_lead' ? revert : undefined, permissions: [{ action: 'edit', resource: '*', effect: 'allow' }] }),
        update: async (input) => { calls.push(['update', input.sessionID, input.permissions.map((rule) => rule.action)]); },
        synthetic: async (input) => {
          if (failWake && input.resume) throw new Error('lead unreachable');
          calls.push(['synthetic', input.sessionID, input.resume === true, input.text]);
        },
      },
      message: { list: async ({ type, limit }) => ({ data: malformed ? null : records.filter((record) => !type || record.type === type).slice(0, limit) }) },
    };
    const handover = createLeadHandover({
      syncKnowledge: knowledge.sync,
      resolveSessionDirectory: async () => '/repo',
      readSessionMetadata: async (id) => metadata[id],
      updateMetadata: async (id, decide) => {
        if (failMetadata) throw new Error('disk full');
        const patch = decide(metadata[id]);
        if (patch) metadata[id] = patch;
        return { changed: patch !== null };
      },
      openCode: () => client,
      isBusy: async () => busy,
      registerResult: async (entry) => { calls.push(['register', entry.parentSessionId, entry.sessionId, entry.afterIdleId, entry.requiresOwner]); },
      createError,
      now: () => 7,
    });
    return { handover, calls, metadata, entries };
  };

  it('makes the session one of the lead\'s own and wakes the lead with it', async () => {
    const { handover, calls, metadata, entries } = setup({ busy: true });
    await handover.handOver('ses_old', 'ses_lead');
    expect(entries.has('openchamber.render')).toBe(false);
    expect(entries.get('openchamber.guidance')).toContain('openchamber_report');
    expect(metadata.ses_old).toEqual({ openchamber: { kind: 'operator-child', parentID: 'ses_lead' } });
    expect(calls[0]).toEqual(['update', 'ses_old', ['edit', 'question', 'openchamber_secret', 'openchamber_report']]);
    expect(calls).toContainEqual(['register', 'ses_lead', 'ses_old', 'msg_idle', true]);
    const wake = calls.find(([kind, id]) => kind === 'synthetic' && id === 'ses_lead');
    expect(wake[2]).toBe(true);
    expect(wake[3]).toContain('"Old work" (ses_old)');
    expect(wake[3]).toContain('Its answer comes to you');
    expect(wake[3]).toContain('continue with session.send and returnResult:true or delegate to another agent');
    expect(wake[3]).not.toContain('Finish the work yourself');
  });

  it('starts following an idle session too, so every later answer of it reaches the lead', async () => {
    const { handover, calls } = setup({ busy: false });
    await handover.handOver('ses_old', 'ses_lead');
    expect(calls).toContainEqual(['register', 'ses_lead', 'ses_old', 'msg_idle', true]);
  });

  it('keeps the handover time as the boundary when the idle page is unreadable', async () => {
    const { handover, calls } = setup({ malformed: true });
    await handover.handOver('ses_old', 'ses_lead');
    expect(calls).toContainEqual(['register', 'ses_lead', 'ses_old', undefined, true]);
  });

  it('refuses a lead, a session another one runs and the lead itself, and undoes the permissions when the link fails', async () => {
    const refused = setup({ sessions: { ses_other_lead: LEAD, ses_theirs: { openchamber: { kind: 'operator-child', parentID: 'ses_x' } }, ses_hubs: { openchamber: { kind: 'operator-child', remoteOwner: { hub: 'hub-server-id-0123456789', hubLabel: 'Laptop', sessionId: 'ses_hubparent' } } } } });
    for (const sessionId of ['ses_other_lead', 'ses_theirs', 'ses_hubs', 'ses_lead']) {
      await expect(refused.handover.handOver(sessionId, 'ses_lead')).rejects.toHaveProperty('status');
    }
    await expect(refused.handover.handOver('ses_old', 'ses_old')).rejects.toMatchObject({ status: 400 });
    expect(refused.calls).toEqual([]);

    const failing = setup({ failMetadata: true });
    await expect(failing.handover.handOver('ses_old', 'ses_lead')).rejects.toThrow('disk full');
    expect(failing.calls.at(-1)).toEqual(['update', 'ses_old', ['edit']]);
    expect(failing.calls.some(([kind]) => kind === 'synthetic')).toBe(false);
  });

  it('gives the session back when the lead cannot be woken, and refuses a lead with an undo waiting', async () => {
    const unreachable = setup({ failWake: true, busy: true });
    await expect(unreachable.handover.handOver('ses_old', 'ses_lead')).rejects.toThrow('lead unreachable');
    expect(unreachable.entries.get('openchamber.render')).toBe('ask the user');
    expect(unreachable.metadata.ses_old).toEqual({ openchamber: { kind: null, parentID: null, report: null } });
    expect(unreachable.calls.at(-1)).toEqual(['update', 'ses_old', ['edit']]);
    expect(unreachable.calls.some(([kind]) => kind === 'register')).toBe(false);

    const reverting = setup({ revert: { messageID: 'msg_1' } });
    await expect(reverting.handover.handOver('ses_old', 'ses_lead')).rejects.toMatchObject({ status: 409 });
    expect(reverting.calls).toEqual([]);
  });

  it('hands one session to one lead when two ask at once', async () => {
    const { handover, calls, metadata } = setup({ sessions: { ses_lead2: LEAD } });
    const results = await Promise.allSettled([handover.handOver('ses_old', 'ses_lead'), handover.handOver('ses_old', 'ses_lead2')]);
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected']);
    expect(metadata.ses_old.openchamber.parentID).toBe('ses_lead');
    expect(calls.filter(([kind]) => kind === 'update')).toEqual([['update', 'ses_old', ['edit', 'question', 'openchamber_secret', 'openchamber_report']]]);
  });
});
