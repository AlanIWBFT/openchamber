import { describe, expect, test } from 'bun:test';
import { createStore } from 'zustand/vanilla';
import type { Message, Part, Session, ToolPart } from '@/lib/opencode/model';
import { projectSubagentHistory } from '@/lib/opencode/subagent-run';

import type { DirectoryStore } from './child-store';
import { buildSessionMessageRecordsSnapshot, readSessionMessageRecordsSnapshot } from './sync-context';
import { INITIAL_STATE, type State } from './types';
import { buildTimelineRows } from '@/components/chat/lib/turns/timelineRows';
import { getLiveFinalMessage, getShownPages } from '@/components/chat/lib/turns/liveActivity';
import { projectTurnRecords } from '@/components/chat/lib/turns/projectTurnRecords';
import { buildLiveStreamingEntry } from '@/components/chat/lib/turns/streamingTailEntry';
import { completedFileReports, getNormalizedMessageForDisplay } from '@/components/chat/lib/messageDisplayNormalization';

// v2 messages carry no `parentID`; the argument is kept only so the fixtures
// still read as "this reply belongs to that prompt".
const message = (id: string, role: 'user' | 'assistant', _parentID?: string, created = 1): Message =>
  role === 'user'
    ? { id, role, sessionID: 'ses_1', time: { created } }
    : { id, role, sessionID: 'ses_1', time: { created }, agent: 'build', providerID: 'provider', modelID: 'model' };

const textPart = (id: string, text: string, messageID = 'msg_1'): Part => ({
  id,
  sessionID: 'ses_1',
  messageID,
  type: 'text',
  text,
});

const taskPart = (id: string, sessionId?: string): Part => ({
  id,
  sessionID: 'ses_1',
  messageID: 'msg_1',
  type: 'tool',
  callID: id,
  tool: 'task',
  state: {
    status: 'running',
    input: {},
    time: { start: 1 },
    metadata: sessionId ? { sessionId } : {},
  },
});

const session = (overrides: Partial<Session> = {}): Session => ({
  id: 'ses_1',
  projectID: 'proj_1',
  directory: '/repo',
  title: 'Session',
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1, updated: 1 },
  ...overrides,
});

const state = (partial: Partial<State>): State => ({
  ...INITIAL_STATE,
  ...partial,
});

describe('buildSessionMessageRecordsSnapshot', () => {
  test('publishes quiet cancellation to the previous turn without resuming ordinary streaming updates', () => {
    const messages = [message('u1', 'user'), message('owner', 'assistant'), message('u2', 'user'), message('stop', 'assistant')];
    const shell: Part = { type: 'tool', tool: 'shell', id: 'shell', callID: 'shell', sessionID: 'ses_1', messageID: 'owner',
      state: { status: 'completed', input: {}, output: '', metadata: { shellID: 'sh_1' }, time: { start: 1, end: 2 } } };
    const cancel: Part = { ...shell, tool: 'cancel', id: 'cancel', messageID: 'stop', state: { status: 'running', input: {}, time: { start: 3 } } };
    const owner = [shell];
    const snapshot = (parts: Part[], previous?: ReturnType<typeof buildSessionMessageRecordsSnapshot>) =>
      buildSessionMessageRecordsSnapshot(state({ message: { ses_1: messages }, part: { owner, stop: parts } }), 'ses_1', previous, true, 'stop');
    const started = snapshot([cancel, textPart('p', 'stopping', 'stop')]);
    const files = [{ file: 'partial.txt', comparison: 'unavailable' }];
    const stopped: Part = { ...cancel, state: { status: 'completed', input: {}, output: 'Cancelled sh_1.',
      metadata: { cancelledShellReports: [{ jobID: 'sh_1', files }] }, time: { start: 3, end: 4 } } };
    const first = snapshot([stopped, textPart('p', 'done', 'stop')], started);
    const viewed = (records: typeof first) => getNormalizedMessageForDisplay(records.byId.get('owner')!, completedFileReports(records.list));
    expect(viewed(started).parts).toHaveLength(1);
    expect(viewed(first).parts[1]).toMatchObject({ tool: 'shell-file-report', state: { metadata: { files } } });
    expect(snapshot([stopped, textPart('p', 'done for now', 'stop')], first)).toBe(first);
    const removed = snapshot([cancel, textPart('p', 'done for now', 'stop')], first);
    expect(viewed(removed).parts).toHaveLength(1);
  });
  for (const fence of ['```', '~~~']) test(`keeps prose visible when a streamed ${fence}openui-lang block becomes a page`, () => {
    const user = message('user_1', 'user');
    const assistant = message('assistant_1', 'assistant');
    if (assistant.role !== 'assistant') throw new Error('Expected assistant fixture');
    const messages = [user, assistant];
    const read: Part = { id: 'read', sessionID: 'ses_1', messageID: assistant.id, type: 'tool', callID: 'read', tool: 'read',
      state: { status: 'completed', input: {}, output: 'done', metadata: {}, time: { start: 1, end: 2 } } };
    const prose = 'Wi-Fi baseline completed.\n\n';
    const options = { showTurnChangedFiles: false };
    let snapshot = buildSessionMessageRecordsSnapshot(state({ message: { ses_1: messages }, part: { assistant_1: [read, textPart('text', prose, assistant.id)] } }),
      'ses_1', undefined, true, assistant.id);
    for (const [suffix, page, changed] of [
      [fence + 'openui-lan', false, false],
      [fence + 'openui-lang', true, true],
      [fence + 'openui-lang literal', false, true],
      [fence + ' openui-lang', true, true],
      [fence + ' openui-lang literal', false, true],
      [fence + 'openui-lang\nroot = Stack([', true, true],
      [fence + 'openui-lang\nroot = Stack([Text("Result")])\n' + fence + '\nAfter table.', true, false],
    ] as const) {
      const parts = [read, textPart('text', prose + suffix, assistant.id)];
      const next = buildSessionMessageRecordsSnapshot(state({ message: { ses_1: messages }, part: { assistant_1: parts } }), 'ses_1', snapshot, true, assistant.id);
      expect(next === snapshot).toBe(!changed);
      const base = { kind: 'turn' as const, key: 'turn:user_1', turn: projectTurnRecords(next.list, options).turns[0], isLastTurn: true };
      const rows = buildTimelineRows([base], { expandedTurns: new Map([[user.id, true]]), showReasoningTraces: false }, []);
      const live = buildLiveStreamingEntry(base, { ...options, livePartsByMessageId: { assistant_1: parts } });
      expect(rows.some(row => row.kind === 'turn-message' && row.messageId === assistant.id)).toBe(true);
      expect(getShownPages(base.turn.assistantMessages).some(part => part.id === 'text')).toBe(page);
      expect(live.turn.assistantMessages[0].parts).toContain(parts[1]);
      snapshot = next;
    }
    const finished: Message = { ...assistant, time: { created: 1, completed: 3 }, finish: 'stop' };
    const parts = [read, { ...textPart('text', prose + fence + 'openui-lang\nroot = Stack([Text("Result")])\n' + fence, assistant.id), time: { start: 1, end: 3 } }];
    const final = buildSessionMessageRecordsSnapshot(state({ message: { ses_1: [user, finished] }, part: { assistant_1: parts } }), 'ses_1', snapshot);
    const [turn] = projectTurnRecords(final.list, options).turns;
    const finalMessage = getLiveFinalMessage(turn.assistantMessages);
    expect(finalMessage?.info.id).toBe(assistant.id);
    expect(getShownPages(turn.assistantMessages, finalMessage)).toEqual([]);
  });

  for (const [tool, input, output] of [
    ['openchamber_render', { html: '<p>Pick</p>', awaitAnswer: true }, undefined],
    ['openchamber_secret', { label: 'Token', reason: 'Connect' }, undefined],
    ['openchamber_workflow', {}, { ok: true, action: 'workflow.run', data: { runId: 'run_1' } }],
    ['openchamber_image', {}, { ok: true, action: 'image.generate', data: { images: [{ path: '/image.png' }] } }],
  ] as const) test(`publishes ${tool} card appearance, state changes and removal`, () => {
    const assistant = message('assistant_1', 'assistant');
    const messages = [assistant];
    const snapshot = (parts: Part[], previous?: ReturnType<typeof buildSessionMessageRecordsSnapshot>) =>
      buildSessionMessageRecordsSnapshot(state({ message: { ses_1: messages }, part: { assistant_1: parts } }), 'ses_1', previous, true, assistant.id);
    const pending: Extract<Part, { type: 'tool' }> = { id: 'card', sessionID: 'ses_1', messageID: assistant.id, type: 'tool', callID: 'card', tool,
      state: { status: 'pending', input, raw: '' } };
    const previous = snapshot([pending]);
    const card: Part = { ...pending, state: output
      ? { status: 'completed', input, output: JSON.stringify(output), time: { start: 1, end: 2 }, metadata: {} }
      : { status: 'running', input, time: { start: 1 } } };
    const shown = snapshot([card], previous);
    expect(shown.list[0].parts).toEqual([card]);
    expect(snapshot([{ ...card }], shown)).toBe(shown);
    if (!output) {
      const stopped: Part = { ...card, state: { status: 'error', input, error: 'Interrupted', time: { start: 1, end: 2 } } };
      expect(snapshot([stopped], shown).list[0].parts).toEqual([stopped]);
    }
    expect(snapshot([], shown).list[0].parts).toEqual([]);
  });

  test('publishes a waiting page into timeline rows while its message is still streaming', () => {
    const user = message('user_1', 'user');
    const assistant = message('assistant_1', 'assistant');
    const messages = [user, assistant];
    const initial = [textPart('text_1', 'Choosing a certificate', assistant.id)];
    const previous = buildSessionMessageRecordsSnapshot(state({ message: { ses_1: messages }, part: { assistant_1: initial } }), 'ses_1', undefined, true, assistant.id);
    const page: Part = {
      id: 'page', sessionID: 'ses_1', messageID: assistant.id, type: 'tool', callID: 'page', tool: 'openchamber_render',
      state: { status: 'running', input: { action: 'render.page', parameters: { ui: 'root = Stack([Button("Continue")])', awaitAnswer: true } }, time: { start: 1 } },
    };
    const next = buildSessionMessageRecordsSnapshot(state({ message: { ses_1: messages }, part: { assistant_1: [...initial, page] } }), 'ses_1', previous, true, assistant.id);
    const projection = projectTurnRecords(next.list, { showTurnChangedFiles: false });
    const rows = buildTimelineRows(projection.turns.map(turn => ({ kind: 'turn' as const, key: `turn:${turn.turnId}`, turn, isLastTurn: true })),
      { expandedTurns: new Map([[user.id, true]]), showReasoningTraces: false }, []);
    expect(rows.some(row => row.kind === 'turn-message' && row.messageId === assistant.id)).toBe(true);
    expect(getShownPages(projection.turns[0].assistantMessages)).toEqual([page]);
    const delta = [...initial, { ...page, state: { ...page.state, metadata: { progress: 'still waiting' } } }];
    const unchanged = buildSessionMessageRecordsSnapshot(state({ message: { ses_1: messages }, part: { assistant_1: delta } }), 'ses_1', next, true, assistant.id);
    expect(unchanged).toBe(next);
  });

  test('renders and reverts a rollover-spanning transcript by array chronology', () => {
    const before = message('msg_ffffffffffffBefore', 'user', undefined, 100);
    const marker = message('msg_000000000000Marker', 'user', undefined, 200);
    const after = message('msg_000000000001After', 'assistant', marker.id, 300);

    const snapshot = buildSessionMessageRecordsSnapshot(
      state({
        session: [session({ revert: { messageID: marker.id } })],
        message: { ses_1: [before, marker, after] },
      }),
      'ses_1',
    );

    expect(snapshot.list.map((record) => record.info.id)).toEqual([before.id]);
  });

  test('only suspends part updates for the active streaming message', () => {
    const user = message('user_1', 'user');
    const assistant1 = message('assistant_1', 'assistant', 'user_1');
    const assistant2 = message('assistant_2', 'assistant', 'user_1');
    const messages = [user, assistant1, assistant2];
    const assistant1InitialParts = [textPart('assistant_1_initial', 'initial')];
    const assistant2InitialParts = [textPart('assistant_2_initial', 'initial')];

    const previous = buildSessionMessageRecordsSnapshot(
      state({
        message: { ses_1: messages },
        part: {
          assistant_1: assistant1InitialParts,
          assistant_2: assistant2InitialParts,
        },
      }),
      'ses_1',
      undefined,
      true,
      'assistant_1',
    );

    const assistant1FinalParts = [textPart('assistant_1_initial', 'final')];
    const assistant2LiveParts = [textPart('assistant_2_initial', 'live')];
    const next = buildSessionMessageRecordsSnapshot(
      state({
        message: { ses_1: messages },
        part: {
          assistant_1: assistant1FinalParts,
          assistant_2: assistant2LiveParts,
        },
      }),
      'ses_1',
      previous,
      true,
      'assistant_2',
    );

    expect(next.byId.get('assistant_1')?.parts).toBe(assistant1FinalParts);
    expect(next.byId.get('assistant_2')?.parts).toBe(assistant2InitialParts);
  });

  test('publishes the first visible prose after a Steer without publishing every token', () => {
    const assistant = message('answer', 'assistant');
    const messages = [message('original', 'user'), assistant, message('steer', 'user', undefined, 2)];
    const tools: Part[] = ['a', 'b'].map(id => ({ type: 'tool', id, callID: id, tool: 'read', sessionID: 'ses_1', messageID: assistant.id,
      state: { status: 'completed', input: {}, output: '', metadata: {}, time: { start: 1, end: 2 } } }));
    const snapshot = (text: string, previous?: ReturnType<typeof buildSessionMessageRecordsSnapshot>) => buildSessionMessageRecordsSnapshot(
      state({ message: { ses_1: messages }, part: { answer: [...tools, { ...textPart('prose', text), messageID: assistant.id }] } }), 'ses_1', previous, true, assistant.id);
    const before = snapshot('');
    const appeared = snapshot('Update', before);
    expect(before.byId.get(assistant.id)?.parts.at(-1)).toMatchObject({ text: '' });
    expect(appeared.byId.get(assistant.id)?.parts.at(-1)).toMatchObject({ text: 'Update' });
    expect(snapshot('Updated again', appeared)).toBe(appeared);
  });

  test('publishes task session identity while other streaming part updates are suspended', () => {
    const assistant = message('assistant_1', 'assistant');
    const initialParts = [taskPart('task_1')];
    const previous = buildSessionMessageRecordsSnapshot(
      state({ message: { ses_1: [assistant] }, part: { assistant_1: initialParts } }),
      'ses_1',
      undefined,
      true,
      assistant.id,
    );
    const identifiedParts = [taskPart('task_1', 'child_1')];

    const next = buildSessionMessageRecordsSnapshot(
      state({ message: { ses_1: [assistant] }, part: { assistant_1: identifiedParts } }),
      'ses_1',
      previous,
      true,
      assistant.id,
    );

    expect(next.byId.get(assistant.id)?.parts).toBe(identifiedParts);
  });

  test('a report arriving during another tool in the follow-up step cannot replace the launch result', () => {
    const launch: ToolPart = {
      type: 'tool', tool: 'subagent', id: 'first', callID: 'first', sessionID: 'ses_1', messageID: 'a',
      state: { status: 'completed', input: {}, metadata: { sessionID: 'child', status: 'running' }, output: '', time: { start: 1, end: 2 } },
    };
    const report = (id: string, created: number): Message => ({
      role: 'synthetic', id, sessionID: 'ses_1', time: { created }, text: id,
      metadata: { source: 'subagent', childID: 'child', state: 'completed' },
    });
    const messages = [message('a', 'assistant'), report('original', 3), message('b', 'assistant')];
    const pending: ToolPart = { ...launch, messageID: 'b', id: 'next', callID: 'next', state: { status: 'pending', input: {}, raw: '' } };
    const slow: ToolPart = { ...pending, id: 'slow', callID: 'slow', tool: 'shell', state: { status: 'running', input: {}, time: { start: 4 } } };
    const before = buildSessionMessageRecordsSnapshot(state({ message: { ses_1: messages }, part: { a: [launch], b: [slow, pending] } }), 'ses_1', undefined, true, 'b');
    const followUp: ToolPart = { ...pending, state: { status: 'running', input: { sessionID: 'child' }, time: { start: 5 } } };
    const current = buildSessionMessageRecordsSnapshot(state({
      message: { ses_1: [...messages, report('later', 6)] }, part: { a: [launch], b: [slow, followUp] },
    }), 'ses_1', before, true, 'b');
    expect(projectSubagentHistory(current.list).reports.get('child')).toMatchObject({ output: 'original', reportedAt: 3 });
  });
});

describe('readSessionMessageRecordsSnapshot', () => {
  test('suspends a message again from its latest parts, not from a snapshot cached before the wait', () => {
    const assistant = message('assistant_1', 'assistant');
    const messages = [assistant];
    const store = createStore<DirectoryStore>(() => ({
      ...state({ message: { ses_1: messages }, part: { assistant_1: [textPart('before', 'before the page')] } }),
      patch: () => undefined,
      replace: () => undefined,
    }));
    const empty = buildSessionMessageRecordsSnapshot(state({}), 'ses_1');

    const streaming = readSessionMessageRecordsSnapshot(store, 'ses_1', empty, true, assistant.id);
    const pageParts = [textPart('before', 'before the page'), textPart('page', 'the page')];
    store.setState({ part: { assistant_1: pageParts } });

    const waiting = readSessionMessageRecordsSnapshot(store, 'ses_1', streaming, false);
    expect(waiting.byId.get(assistant.id)?.parts).toBe(pageParts);

    const answered = readSessionMessageRecordsSnapshot(store, 'ses_1', waiting, true, assistant.id);
    expect(answered.byId.get(assistant.id)?.parts).toBe(pageParts);
  });
});
