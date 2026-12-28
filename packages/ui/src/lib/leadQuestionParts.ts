import { parseMetadata } from './metadataParse';
import type { Message, Part, ToolPart } from './opencode/model';
import { answeredQuestionKey, LEAD_ANSWER_METADATA_KEY, leadReplySchema, type LeadQuestion, type LeadReply } from './sessionLead';

export type LeadCard = { item: LeadQuestion; answer?: LeadReply['answers'][number] };

const cardsByPart = new WeakMap<Part, readonly LeadCard[]>();
export const readLeadCards = (part: Part) => cardsByPart.get(part);

type Entry = { info: Message; parts: Part[] };
const projected = new WeakMap<Entry, { entry: Entry; part: ToolPart; cards: LeadCard[] }>();

export function leadCardParts(records: readonly Entry[], questions: readonly LeadQuestion[]) {
  const revisions = new Map<string, LeadCard>();
  for (const item of questions) {
    if (item.messageId) revisions.set(answeredQuestionKey(item), { item });
  }
  for (const { info } of records) {
    if (info.role !== 'synthetic') continue;
    const value = info.metadata?.[LEAD_ANSWER_METADATA_KEY];
    if (!value) continue;
    const reply = parseMetadata(leadReplySchema, value).data;
    for (const answer of reply?.answers ?? []) {
      const { id, at, card } = answer;
      if (!id || at === undefined) continue;
      const key = answeredQuestionKey({ id, at });
      const current = revisions.get(key);
      const item = current?.item ?? card;
      if (current?.answer || !item?.messageId || answeredQuestionKey(item) !== key || item.title !== answer.question) continue;
      if (answer.answer && !item.options.some(({ label }) => label === answer.answer)) continue;
      revisions.set(key, { item, answer });
    }
  }
  const groups = new Map<string, LeadCard[]>();
  for (const card of revisions.values()) {
    const anchor = card.item.messageId;
    if (!anchor) continue;
    const group = groups.get(anchor);
    if (group) group.push(card);
    else groups.set(anchor, [card]);
  }
  return (record: Entry) => {
    const { info } = record;
    const cards = groups.get(info.id);
    if (!cards || info.role !== 'assistant') return;
    cards.sort((left, right) => (left.item.messageIndex ?? 0) - (right.item.messageIndex ?? 0));
    const cached = projected.get(record);
    if (cached && cached.cards.length === cards.length && cards.every(({ item, answer }, index) =>
      cached.cards[index]?.item === item && cached.cards[index]?.answer === answer)) return cached;
    const id = `lead-questions:${info.id}`;
    const start = cards[0]!.item.at;
    const part: ToolPart = {
      type: 'tool', id, callID: id, tool: 'lead-questions', sessionID: info.sessionID, messageID: info.id,
      state: { status: 'completed', input: {}, output: '', time: { start, end: start } },
    };
    cardsByPart.set(part, cards);
    const result = { entry: { info, parts: [...record.parts, part] }, part, cards };
    projected.set(record, result);
    return result;
  };
}
