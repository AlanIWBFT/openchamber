import { describe, expect, test } from 'bun:test';

import type { CompactionMessage, Message, Part, ToolPart } from './opencode/model';
import { leadConversation, withLeadStream } from './leadConversation';
import { readLeadCards } from './leadQuestionParts';
import { readSessionNotice } from './opencode/session-notices';
import { attachSyntheticContext } from '@/components/chat/lib/attachSyntheticContext';
import { projectTurnRecords } from '@/components/chat/lib/turns/projectTurnRecords';
import { buildLiveStreamingEntry } from '@/components/chat/lib/turns/streamingTailEntry';
import { compareLeadStream } from '@/components/chat/column/leadStream';
import { getShownPages } from '@/components/chat/lib/turns/liveActivity';

type Entry = { info: Message; parts: Part[] };

const entry = (info: Message, parts: Part[] = []): Entry => ({ info, parts });
const assistant = (id: string, created: number, parts: Part[] = []): Entry => entry({
  id, sessionID: 'synthetic-session', role: 'assistant', agent: 'lead', providerID: 'fixture', modelID: 'fixture',
  finish: 'stop', time: { created, completed: created + 1 },
}, parts);
const text = (messageID: string, value: string): Part => ({
  id: `${messageID}:text:0`, sessionID: 'synthetic-session', messageID, type: 'text', text: value,
});

describe('lead conversation projection', () => {
  const first = { id: 'first', at: 2, title: 'Layout', about: '', question: 'Which one?', options: [{ label: 'List' }], messageId: 'step', messageIndex: 0 };
  const second = { ...first, id: 'second', messageIndex: 1 };
  const wake = entry({ id: 'wake', sessionID: 'synthetic-session', role: 'synthetic', time: { created: 1 }, text: 'done', metadata: { source: 'openchamber-session' } });
  const step = assistant('step', 2, [text('step', 'Activity only')]);
  if (step.info.role === 'assistant') step.info.finish = 'tool-calls';
  const reply = (card: typeof first, note: string) => entry({
    id: `reply:${card.id}`, sessionID: 'synthetic-session', role: 'synthetic', time: { created: 5 }, text: 'Reply',
    metadata: { openchamberLeadAnswer: { answers: [{ id: card.id, at: card.at, question: card.title, note, card }], suggestions: [] } },
  });
  const cards = (entries: Entry[]) => entries.flatMap(({ parts }) => parts.flatMap((part) => readLeadCards(part) ?? []));

  test('preserves order across partial submissions, cleanup, a repeated id and paging', () => {
    const answered = reply(first, 'First choice');
    const partial = leadConversation([wake, step, answered], undefined, undefined, null, [second]);
    expect(cards(partial.messages).map(({ item, answer }) => [item.id, answer?.note])).toEqual([['first', 'First choice'], ['second', undefined]]);
    expect(leadConversation([wake, step, answered, assistant('later', 7)], undefined, undefined, null, [second]).messages[1]).toBe(partial.messages[1]);
    const newer = { ...first, at: 8, messageId: 'new' };
    const history = [wake, step, reply(second, 'Second choice'), answered, assistant('new', 8)];
    const chat = leadConversation(history, undefined, undefined, null, [newer]);
    expect(cards(chat.messages).map(({ item, answer }) => [item.id, item.at, answer?.note])).toEqual([
      ['first', 2, 'First choice'], ['second', 2, 'Second choice'], ['first', 8, undefined],
    ]);
    expect(cards(leadConversation(history.slice(2), undefined, undefined, null, [newer]).messages)).toEqual([{ item: newer }]);
    expect(cards(leadConversation([wake, step], undefined, undefined, null, [{ ...first, messageId: undefined }]).messages)).toEqual([]);
    expect(readLeadCards({ ...getShownPages(partial.messages)[0]! })).toBeUndefined();
  });

  test('keeps a single answer notice after an unpublished asking step with no further response', () => {
    const chat = leadConversation([wake, step, reply(first, 'Mobile')]);
    const rows = attachSyntheticContext(chat.messages);
    expect(rows.map(({ info }) => readSessionNotice(info)?.kind).filter(Boolean)).toEqual(['lead-answer']);
    expect(rows.at(-1)?.info.id).toBe('reply:first');
    expect(cards(rows)).toHaveLength(1);
    expect(rows.flatMap(({ parts }) => parts).some((part) => part.type === 'text')).toBe(false);
  });

  test('preserves projected cards in live tails and keeps partial background history private', () => {
    const orphan = leadConversation([step, assistant('extra', 3, [text('extra', 'Private follow-up')])], undefined, undefined, null, [first]);
    expect(orphan.messages.flatMap(({ parts }) => parts).map(({ id }) => id)).toEqual(['lead-questions:step']);
    for (const opener of [wake, entry({ id: 'user', role: 'user', sessionID: 'synthetic-session', time: { created: 1 } })]) {
      const base = leadConversation([opener, step], undefined, undefined, 'step', [first]);
      const live = withLeadStream(base, [text('step', 'New text')]);
      const { turns } = projectTurnRecords(attachSyntheticContext(live.messages));
      const tail = buildLiveStreamingEntry({ kind: 'turn', key: 'step', turn: turns[0]!, isLastTurn: true }, {
        livePartsByMessageId: { step: [text('step', 'Live')] }, showTurnChangedFiles: false,
      });
      expect(cards(tail.turn.assistantMessages)).toEqual([{ item: first }]);
      expect(tail.turn.assistantMessages.flatMap(({ parts }) => parts.filter((part) => part.type === 'text'))).toEqual(opener === wake ? [] : [text('step', 'Live')]);
    }
  });

  test('shows a background secret prompt in Chat only while it waits, including inside a script', () => {
    const wake = entry({ id: 'wake', sessionID: 'synthetic-session', role: 'synthetic', time: { created: 1 },
      text: 'done', metadata: { source: 'openchamber-session' } });
    const input = { action: 'secret.run', parameters: { program: 'deploy', reason: 'Preview',
      inputs: [{ env: 'PASSWORD', label: 'Password' }] } };
    const secret: ToolPart = { type: 'tool', id: 'secret', tool: 'openchamber_secret', callID: 'ask',
      sessionID: 'synthetic-session', messageID: 'step', state: { status: 'running', input, time: { start: 2 } } };
    const script: ToolPart = { ...secret, tool: 'execute', id: 'script', callID: 'outer',
      state: { status: 'running', input: {}, time: { start: 2 }, metadata: { toolCalls: [
        { tool: 'search', status: 'completed' },
        { tool: secret.tool, input, status: 'running', metadata: { openchamberCallID: 'ask' } },
      ] } } };
    const same = compareLeadStream('step', true);
    for (const part of [secret, script]) {
      const privateParts = [text('step', 'internal')];
      const parts = [...privateParts, part];
      const step = assistant('step', 2, parts);
      const chat = leadConversation([wake, step], undefined, undefined, 'step');
      const visible = chat.messages.flatMap((message) => message.parts);
      expect(visible.map((card) => card.type === 'tool' && [card.tool, card.callID, card.messageID]))
        .toEqual([[secret.tool, 'ask', 'step']]);
      expect(getShownPages(chat.messages)).toHaveLength(1);
      const before = { step: privateParts };
      const waiting = { step: parts };
      const done = { step: [{ ...part, state: { status: 'completed', input, output: '', time: { start: 2, end: 3 } } } satisfies ToolPart] };
      expect(same(before, waiting, before)).toBe(false);
      expect(same(waiting, done, waiting)).toBe(false);
      expect(withLeadStream(chat, done.step).messages).toEqual([]);
      expect(withLeadStream(leadConversation([wake, assistant('step', 2)], undefined, undefined, 'step'), parts).messages).toEqual(chat.messages);
    }
  });

  test('keeps ordered compaction notices without exposing unpublished background replies', () => {
    const human = entry({ id: 'human', sessionID: 'synthetic-session', role: 'user', time: { created: 1 } });
    const direct = assistant('direct', 2, [text('direct', 'Visible direct reply')]);
    const running: Entry = entry({
      id: 'running', sessionID: 'synthetic-session', role: 'compaction', time: { created: 4 },
      status: 'running', reason: 'auto', summary: 'Synthetic summary in progress',
      model: { providerID: 'fixture', id: 'summary-model' },
    } satisfies CompactionMessage);
    const background = entry({
      id: 'background', sessionID: 'synthetic-session', role: 'synthetic', time: { created: 5 },
      text: 'Synthetic background report', metadata: { source: 'openchamber-session' },
    });
    const unpublished = assistant('unpublished', 6, [text('unpublished', 'Private background reply')]);
    const completed: Entry = entry({
      id: 'completed', sessionID: 'synthetic-session', role: 'compaction', time: { created: 8 },
      status: 'completed', reason: 'manual', summary: 'Synthetic completed summary',
      model: { providerID: 'fixture', id: 'summary-model' },
    } satisfies CompactionMessage);
    const published = assistant('published', 9, [text('published', 'Published background reply')]);
    const failed: Entry = entry({
      id: 'failed', sessionID: 'synthetic-session', role: 'compaction', time: { created: 11 },
      status: 'failed', reason: 'auto', summary: '',
      error: { type: 'aborted', message: 'Synthetic failure' },
    } satisfies CompactionMessage);

    const projection = leadConversation(
      [human, direct, running, background, unpublished, completed, published, failed],
      { published: true },
    );

    expect(projection.messages.map(({ info }) => info.id)).toEqual([
      'human', 'direct', 'running', 'completed', 'published:published', 'published', 'failed',
    ]);
    expect(projection.messages).not.toContain(unpublished);
    const compactions = projection.messages.filter(
      (item): item is { info: CompactionMessage; parts: Part[] } => item.info.role === 'compaction',
    );
    expect(compactions).toEqual([running, completed, failed]);
    expect(compactions.map(({ info }) => ({
      status: info.status, reason: info.reason, summary: info.summary, model: info.model, error: info.error,
    }))).toEqual([
      {
        status: 'running', reason: 'auto', summary: 'Synthetic summary in progress',
        model: { providerID: 'fixture', id: 'summary-model' }, error: undefined,
      },
      {
        status: 'completed', reason: 'manual', summary: 'Synthetic completed summary',
        model: { providerID: 'fixture', id: 'summary-model' }, error: undefined,
      },
      {
        status: 'failed', reason: 'auto', summary: '', model: undefined,
        error: { type: 'aborted', message: 'Synthetic failure' },
      },
    ]);
  });
});
