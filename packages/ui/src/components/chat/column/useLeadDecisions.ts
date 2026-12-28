import React from 'react';
import { toast } from '@/components/ui';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { useGlobalSessionsStore } from '@/stores/useGlobalSessionsStore';
import { useI18n } from '@/lib/i18n';
import { answeredQuestionKey, getLeadDigest, getLeadQuestions, type LeadQuestion, type LeadReply } from '@/lib/sessionLead';
import type { LeadCard } from '@/lib/leadQuestionParts';
import { useLeadSessionSelector } from '@/sync/live-session-hooks';
import type { Session } from '@/lib/opencode/model';
import { dismissLeadSuggestions, sendLeadReply } from '@/sync/session-lead';
import { sendsOnLastChoice, type DigestDraft, type QuestionDraft } from './leadDigestDraft';
import { saveDraft, useLeadDraft, useVisibleDigest } from '@/hooks/useLeadOverview';
import { useLeadReplies } from './leadReplies';

type Draft = Pick<DigestDraft, 'answers' | 'suggestions'>;
type SentCard = { item: LeadQuestion; draft: QuestionDraft };

const withEntry = <V>(map: ReadonlyMap<string, V>, key: string, value: V | undefined): Map<string, V> => {
  const next = new Map(map);
  if (value === undefined) next.delete(key);
  else next.set(key, value);
  return next;
};

const merged = <V>(left: ReadonlyMap<string, V>, right: ReadonlyMap<string, V>) => (right.size === 0 ? left : new Map([...left, ...right]));

type Digest = { digest: ReturnType<typeof getLeadDigest>; questions: LeadQuestion[]; suggestions: string[] };
const digestByMetadata = new WeakMap<NonNullable<Session['metadata']>, Digest>();
function digestSelector() {
  let previous: Digest | undefined;
  return (session: Session | undefined) => {
    const metadata = session?.metadata;
    if (!metadata) return undefined;
    if (!digestByMetadata.has(metadata)) {
      const digest = getLeadDigest({ metadata });
      const next = { digest, questions: getLeadQuestions({ metadata }) ?? [], suggestions: digest?.suggestions ?? [] };
      digestByMetadata.set(metadata, previous && previous.digest?.updatedAt === digest?.updatedAt && JSON.stringify(previous) === JSON.stringify(next) ? previous : next);
    }
    previous = digestByMetadata.get(metadata);
    return previous;
  };
}

function useDigestSnapshot(sessionId: string | null, directory: string | undefined) {
  const selectDigest = React.useMemo(digestSelector, []);
  const live = useLeadSessionSelector(sessionId, directory, selectDigest);
  const listed = useGlobalSessionsStore((state) => !sessionId || live !== undefined ? undefined : selectDigest(state.entityById.get(sessionId)));
  return live === undefined ? listed : live;
}

export function useDigestQuestions(sessionId: string | null, directory: string | undefined) {
  return useDigestSnapshot(sessionId, directory)?.questions;
}

export function useDigest(sessionId: string, directory: string, owner: string, active = true) {
  const resolved = useDigestSnapshot(active ? sessionId : null, directory);
  const digest = resolved?.digest ?? null;
  const replies = useLeadReplies(active ? sessionId : '', directory, digest?.updatedAt ?? Number.POSITIVE_INFINITY);
  const { current, sending, sendingKeys, canEdit } = useLeadDraft(owner, active ? resolved : undefined);
  const openQuestions = digest?.questions.filter((item) => {
    const key = answeredQuestionKey(item);
    if (current.sentAnswers.has(key) || replies.answered.has(key)) return false;
    return !!item.messageId || (!replies.answered.has(item.id) && !replies.answered.has(item.title));
  }) ?? [];
  return useVisibleDigest(active, { digest, current, sending, sendingKeys, canEdit, replies, openQuestions });
}

export type LeadProps = { sessionId: string; directory: string; owner: string };

export function useDecisions({ sessionId, directory, owner }: LeadProps, state: ReturnType<typeof useDigest>, scope?: readonly LeadCard[]) {
  const { t } = useI18n();
  const { digest, current, sending, canEdit, replies } = state;
  const openQuestions = scope ? state.openQuestions.filter((item) => scope.some((card) =>
    !card.answer && answeredQuestionKey(card.item) === answeredQuestionKey(item) && card.item.messageId === item.messageId)) : state.openQuestions;
  const [sentCards, setSentCards] = React.useState<readonly SentCard[]>([]);
  const draft: Draft = current;
  const setDraft = (next: Draft) => {
    if (canEdit()) saveDraft(owner, { ...current, ...next });
  };
  const sentSuggestions = merged(replies.suggestions, current.sentSuggestions);

  const suggestions = scope ? [] : digest?.suggestions ?? [];
  const openSuggestions = suggestions.filter((item) => !sentSuggestions.has(item));
  const replyOf = (next: Draft): LeadReply => ({
    answers: openQuestions.flatMap((item) => {
      const { id, at, title } = item;
      const entry = next.answers.get(answeredQuestionKey(item));
      const note = entry?.note.trim();
      if (!entry?.pick && !note) return [];
      const answer: LeadReply['answers'][number] = { id, at, question: title };
      if (item.messageId) answer.card = item;
      if (entry?.pick) answer.answer = entry.pick;
      if (note) answer.note = note;
      return [answer];
    }),
    suggestions: openSuggestions.flatMap((item) => {
      const accepted = next.suggestions.get(item);
      return accepted === undefined ? [] : [{ item, accepted }];
    }),
  });
  const reply = replyOf(draft);
  const staged = reply.answers.length + reply.suggestions.length;

  const send = (next: Draft) => {
    const toSend = replyOf(next);
    if (!canEdit() || toSend.answers.length + toSend.suggestions.length === 0) return;
    const answeredCards = openQuestions.filter((item) => toSend.answers.some(({ id }) => id === item.id));
    const answeredKeys = answeredCards.map(answeredQuestionKey);
    const latest = { ...current, ...next };
    saveDraft(owner, latest, answeredKeys);
    const runtime = getRuntimeKey();
    void sendLeadReply(sessionId, directory, toSend).then(() => {
      saveDraft(owner, {
        ...latest,
        sentAnswers: new Set([...latest.sentAnswers, ...answeredKeys]),
        sentSuggestions: new Map([...latest.sentSuggestions, ...toSend.suggestions.map(({ item, accepted }) => [item, accepted] as const)]),
      });
      if (!scope) setSentCards((latest) => [...latest, ...answeredCards.map((item) => {
        const answer = next.answers.get(answeredQuestionKey(item));
        return { item, draft: { note: answer?.note ?? '', pick: answer?.pick, noteOnly: answer?.pick === undefined } };
      })]);
      const declined = toSend.suggestions.filter((entry) => !entry.accepted).map((entry) => entry.item);
      if (declined.length > 0 && runtime === getRuntimeKey()) {
        void dismissLeadSuggestions(sessionId, directory, declined).catch(() => toast.error(t('chat.leadDigest.dismissFailed')));
      }
    }, () => {
      saveDraft(owner, latest);
      toast.error(t('chat.leadDigest.sendFailed'));
    });
  };
  const decide = (next: Draft) => {
    if (!scope && sendsOnLastChoice(next, openQuestions.map(answeredQuestionKey), openSuggestions)) send(next);
    else setDraft(next);
  };
  const pick = (key: string, option: string) => {
    const previous = draft.answers.get(key);
    const note = previous?.note ?? '';
    const nextPick = scope && previous?.pick === option ? undefined : option;
    const explicitSend = scope ? !!nextPick || !!note.trim() : previous?.explicitSend;
    decide({ ...draft, answers: withEntry(draft.answers, key, { note, pick: nextPick, explicitSend, noteOpen: previous?.noteOpen }) });
  };
  const answerWithNote = (key: string) => {
    const previous = draft.answers.get(key);
    if (!previous?.note.trim()) return;
    const answer = { note: previous.note, noteOpen: previous.noteOpen, noteOnly: true, explicitSend: previous.explicitSend };
    decide({ ...draft, answers: withEntry(draft.answers, key, answer) });
  };
  const reopen = (key: string) => {
    const previous = draft.answers.get(key);
    const note = previous?.note ?? '';
    const answer = previous?.explicitSend ? { ...previous, editing: true, noteOnly: false } : { note, noteOpen: note !== '' };
    setDraft({ ...draft, answers: withEntry(draft.answers, key, answer) });
  };
  const writeNote = (key: string, change: { note?: string; noteOpen?: boolean }) => {
    const answer = { note: '', ...draft.answers.get(key), ...change };
    if (change.note !== undefined && (scope || answer.explicitSend)) {
      answer.explicitSend = !!answer.pick || !!answer.note.trim();
      answer.noteOnly = false;
      answer.noteOpen = true;
    }
    setDraft({ ...draft, answers: withEntry(draft.answers, key, answer) });
  };
  const judge = (item: string, accepted: boolean) => decide({
    ...draft,
    suggestions: withEntry(draft.suggestions, item, draft.suggestions.get(item) === accepted ? undefined : accepted),
  });
  return { sentCards, sentSuggestions, suggestions, draft, staged, send, judge, reopen, pick, writeNote, answerWithNote, sending, openQuestions };
}
