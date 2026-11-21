import type { MessageListOutput } from '@opencode/client';
import { z } from 'zod';
import { asNonEmptyString, isRecord } from '../shared/guards.js';
import { OpenChamberControlError } from './error.js';
import type { ControlClient } from './opencode-client.js';
import { extractTextMessages, type TextMessage } from './session-text-messages.js';

type StoredRecord = MessageListOutput['data'][number];
const pageReply = z.object({
  ok: z.literal(true), action: z.literal('render.page'), title: z.string().optional(),
  answer: z.object({ answered: z.literal(true), summary: z.string(), data: z.json() }),
});
const questionAnswers = z.array(z.array(z.string()));
const uiBlockReply = z.object({ messageId: z.string(), block: z.string(), answer: z.object({
  picks: z.array(z.object({ button: z.string().optional(), value: z.string().optional(), note: z.string().optional() })),
  values: z.record(z.string(), z.union([z.string(), z.array(z.string())])), skipped: z.array(z.string()),
  notes: z.record(z.string(), z.string()).optional(),
}) });

function projectSessionMessages(newestFirst: Iterable<StoredRecord>, role: string): TextMessage[] {
  const result: TextMessage[] = [];
  for (const record of [...newestFirst].reverse()) {
    if (record.type === 'synthetic' && (role === 'all' || role === 'user')) {
      const reply = uiBlockReply.safeParse(record.metadata?.openchamberUiBlockAnswer);
      if (reply.success) {
        result.push({
          id: `page-answer:${record.id}:${reply.data.block}`, role: 'user', attached: true, createdAt: record.time.created, completedAt: null, model: null,
          text: `User submitted UI block choices (button labels and field keys are UI-generated; notes are user text; skipped items are not approval).\nSource message: ${reply.data.messageId}\nBlock: ${reply.data.block}\nSubmitted data: ${JSON.stringify(reply.data.answer)}`,
        });
        continue;
      }
    }
    result.push(...extractTextMessages([record], role));
    if (record.type !== 'assistant' || role === 'assistant') continue;
    for (const part of record.content) {
      if (part.type !== 'tool' || (part.name !== 'openchamber_render' && part.name !== 'question') || part.state.status !== 'completed') continue;
      const { input, metadata } = part.state;
      let text: string;
      let prefix: string;
      if (part.name === 'openchamber_render') {
        const reply = pageReply.safeParse(metadata?.openchamber);
        if (!reply.success) continue;
        const title = asNonEmptyString(reply.data.title) ?? asNonEmptyString(isRecord(input?.parameters) ? input.parameters.title ?? input.title : input?.title);
        if (!title) continue;
        prefix = 'page-answer';
        text = `User submitted a choice through a page (page-generated summary and data, not verbatim user text).\nPage: ${title}\nSubmitted choice: ${reply.data.answer.summary}\nSubmitted data: ${JSON.stringify(reply.data.answer.data)}`;
      } else if (part.name === 'question') {
        const answers = questionAnswers.safeParse(metadata?.answers);
        if (!answers.success) continue;
        const questions = Array.isArray(input?.questions) ? input.questions : [];
        prefix = 'question-answer';
        text = answers.data.flatMap((values, index) => {
          const rendered = values.filter(value => value.trim()).map(value => `Answer: ${value}`).join('\n');
          const entry = questions[index];
          const label = isRecord(entry) ? asNonEmptyString(entry.question) : null;
          return rendered ? [label ? `Question: ${label}\n${rendered}` : rendered] : [];
        }).join('\n\n');
        if (!text) continue;
      } else continue;
      result.push({ id: `${prefix}:${record.id}:${part.id}`, role: 'user', createdAt: part.time.completed ?? record.time.completed ?? record.time.created, completedAt: null, model: null, text });
    }
  }
  return result;
}

const MESSAGE_PAGE_LIMIT = 200;
export const sessionMessages = async (client: ControlClient, sessionID: string, role: string, limit: number | undefined, signal?: AbortSignal) => {
  const fetchLimit = limit === undefined ? undefined : Math.min(MESSAGE_PAGE_LIMIT, Math.max(100, limit * 4));
  const records = new Map<string, StoredRecord>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  while (true) {
    if (signal?.aborted) throw new OpenChamberControlError('OpenChamber action was cancelled', 499);
    const response = await client.message.list({
      sessionID, limit: fetchLimit ?? MESSAGE_PAGE_LIMIT,
      ...(cursor ? { cursor } : fetchLimit ? { order: 'desc' } : {}),
    });
    if (signal?.aborted) throw new OpenChamberControlError('OpenChamber action was cancelled', 499);
    for (const record of response.data) records.set(record.id, record);
    if (limit !== undefined && projectSessionMessages(records.values(), role).length >= limit) break;
    const next = response.cursor?.next;
    if (response.data.length === 0 || !next) break;
    if (cursors.has(next)) throw new OpenChamberControlError('Session message cursor did not advance', 500);
    cursors.add(next);
    cursor = next;
  }
  const messages = projectSessionMessages(records.values(), role);
  return limit === undefined ? messages : messages.slice(-limit);
};
