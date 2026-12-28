import React from 'react';
import { Icon } from '@/components/icon/Icon';
import { Button, ButtonFeedback } from '@/components/ui/button';
import { useLeadView } from '@/hooks/useLeadView';
import { useMinuteTickerNow } from '@/hooks/useDurationTicker';
import { useI18n } from '@/lib/i18n';
import { markdownToPlainText } from '@/lib/markdownText';
import { answeredQuestionKey, type LeadQuestion } from '@/lib/sessionLead';
import type { LeadCard } from '@/lib/leadQuestionParts';
import { useChatTranscriptDirectory } from '../chatColumnSession';
import { PageAskStatus } from '../message/parts/PageAskStatus';
import { BlockStack, BlockText } from '../uiBlocks/BlockLayout';
import { ChoiceInput } from '../uiBlocks/ChoiceInput';
import { SendButton } from '../uiBlocks/SendButton';
import { isDecided, type QuestionDraft } from './leadDigestDraft';
import { useLeadVisible, useVisibleDigest } from '@/hooks/useLeadOverview';
import { useDigest, useDecisions, type LeadProps } from './useLeadDecisions';
import { AnsweredQuestionCard, LeadQuestionCard, LeadQuestionProse } from './LeadQuestionCard';
import { useLeadChildren, type LeadChild } from './leadTracks';

type Translate = ReturnType<typeof useI18n>['t'];

const MINUTE_MS = 60_000;

const relativeTime = (t: Translate, at: number, now: number): string => {
  const minutes = Math.floor(Math.max(0, now - at) / MINUTE_MS);
  if (minutes < 1) return t('common.relative.justNow');
  if (minutes < 60) return t('common.relative.minutesAgoShort', { count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t('common.relative.hoursAgoShort', { count: hours });
  return t('common.relative.daysAgoShort', { count: Math.floor(hours / 24) });
};

export function DigestItems({ items, children }: {
  items: readonly { sessionId?: string }[];
  children: (byId: ReadonlyMap<string, LeadChild>, now: number) => React.ReactNode;
}) {
  const visible = useLeadVisible();
  const byId = useLeadChildren(visible ? items.flatMap(item => item.sessionId ? [item.sessionId] : []) : []);
  const now = useMinuteTickerNow(visible && items.length > 0);
  return children(useVisibleDigest(visible, byId), now);
}

export function QuestionItems({ actions }: { actions: ReturnType<typeof useDecisions> }) {
  const { t } = useI18n();
  const { draft, sending, openQuestions, reopen, pick, writeNote, answerWithNote } = actions;
  return (
    <DigestItems items={openQuestions}>{(childrenById, now) => openQuestions.map((item) => {
      const key = answeredQuestionKey(item);
      const answer = draft.answers.get(key);
      if (answer && isDecided(answer) && !answer.editing) {
        return <AnsweredQuestionCard key={key} item={item} draft={answer} disabled={sending} onChange={() => reopen(key)} />;
      }
      return (
        <LeadQuestionCard
          key={key}
          item={item}
          origin={item.sessionId ? childrenById.get(item.sessionId)?.session.title : undefined}
          age={relativeTime(t, item.at, now)}
          draft={answer}
          disabled={sending}
          onPick={(option) => pick(key, option)}
          onNote={(note) => writeNote(key, { note })}
          onOpenNote={() => writeNote(key, { noteOpen: true })}
          onAnswerWithNote={() => answerWithNote(key)}
        />
      );
    })}</DigestItems>
  );
}

export function SendDecisions({ actions }: { actions: ReturnType<typeof useDecisions> }) {
  const { t } = useI18n();
  const { staged, sending, send, draft } = actions;
  return staged > 0 || sending ? (
    <div className="flex shrink-0 justify-end border-t border-[var(--interactive-border)] px-4 py-2">
      <Button size="sm" disabled={staged === 0 || sending} aria-busy={sending} onClick={() => send(draft)}>
        <ButtonFeedback state={sending ? 'pending' : null}>{t('chat.leadDigest.send')}</ButtonFeedback>
      </Button>
    </div>
  ) : null;
}

type ChatCards = { sessionId: string; cards: readonly LeadCard[] };

type QuestionEditor = {
  disabled: boolean;
  draft?: QuestionDraft;
  onPick: (option: string) => void;
  onNote: (change: { note?: string; noteOpen?: boolean }) => void;
};

function ChatQuestionBody({ item, pick, editor }: { item: LeadQuestion; pick?: string; editor?: QuestionEditor }) {
  const { t } = useI18n();
  const title = item.title.replace(/[\\`*_~<&[$]/g, '\\$&');
  return (
    <BlockStack>
      <BlockText source={`**${title}**\n\n${item.about}`} enableFileReferences={false} className={editor ? undefined : 'pe-8'} />
      <ChoiceInput
        label={item.question}
        labelContent={<LeadQuestionProse text={item.question} />}
        question={item.question || item.title}
        options={item.options.map(({ label, effect }) => ({
          label, description: effect, hint: label === item.recommended ? t('chat.leadDigest.recommended') : undefined,
        }))}
        chosen={pick ? [pick] : []}
        disabled={editor?.disabled ?? true}
        readOnly={!editor}
        onToggle={(option) => editor?.onPick(option)}
        note={editor?.draft?.note ?? ''}
        onNote={(note) => editor?.onNote({ note })}
        noteOpen={editor?.draft?.noteOpen ?? false}
        onNoteOpenChange={(noteOpen) => editor?.onNote({ noteOpen })}
        showNoteLink
      />
    </BlockStack>
  );
}

function notePreview(note: string) {
  const chars = Array.from(note.trim().replace(/\s+/g, ' '));
  return chars.length > 80 ? `${chars.slice(0, 79).join('')}…` : chars.join('');
}

function LeadAnswerRecord({ item, pick, note }: { item: LeadQuestion; pick?: string; note?: string }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = React.useState(false);
  const answered = t('chat.leadDigest.question.answered');
  const question = expanded && pick ? markdownToPlainText(item.question) : '';
  const summary = pick ? (question ? `${question} · ${pick}` : pick) : t('chat.leadDigest.question.noteOnly');
  return (
    <li className="relative min-w-0 [overflow-wrap:anywhere]" data-lead-question={item.id} data-lead-question-state="sent">
      <button
        type="button"
        className={expanded ? 'absolute end-0 top-0 z-10 flex size-8 items-center justify-center' : 'flex w-full min-w-0 items-center gap-1.5 py-2 text-start'}
        aria-expanded={expanded}
        aria-label={expanded ? `${answered} · ${item.title}` : undefined}
        onClick={() => setExpanded((value) => !value)}
      >
        {!expanded && <>
          <Icon name="checkbox-circle" className="size-3.5 shrink-0 text-[var(--status-success)]" />
          <span className="shrink-0 typography-micro text-muted-foreground">{answered}</span>
          <span className="flex min-w-0 flex-1 items-baseline gap-1.5 typography-meta">
            <bdi className="min-w-0 max-w-[40%] truncate text-muted-foreground">{item.title}</bdi>
            <bdi className="min-w-0 flex-1 truncate font-medium text-foreground oc-ui-start-align">{pick || notePreview(note ?? '')}</bdi>
          </span>
        </>}
        <Icon name="arrow-down-s" className={expanded ? 'size-4 rotate-180 text-muted-foreground' : 'size-4 shrink-0 text-muted-foreground'} />
      </button>
      {expanded && <div className="oc-ui-block">
        <ChatQuestionBody item={item} pick={pick} />
        {note ? <div className="mt-2 typography-meta">
          <span className="typography-micro text-muted-foreground">{t('chat.uiBlock.note.label')}</span>
          <div dir="auto" className="whitespace-pre-wrap">{note}</div>
        </div> : null}
        <div className="mt-2 flex items-center gap-2">
          <Icon name="checkbox-circle" className="size-4 shrink-0 text-[var(--status-success)]" />
          <PageAskStatus ask={{ kind: 'answered', summary, data: null }} answeredSummary={summary} inControls />
        </div>
      </div>}
    </li>
  );
}

function PendingCards({ sessionId, cards }: ChatCards) {
  const directory = useChatTranscriptDirectory();
  const { key } = useLeadView(sessionId, directory ?? undefined);
  return key && directory ? <ChatDecisions key={key} sessionId={sessionId} owner={key} directory={directory} cards={cards} /> : null;
}

function ChatDecisions({ cards, ...props }: LeadProps & ChatCards) {
  const { t } = useI18n();
  const state = useDigest(props.sessionId, props.directory, props.owner);
  const { draft, sending, openQuestions, pick, writeNote, staged, send } = useDecisions(props, state, cards);
  const open = new Set(openQuestions.map(answeredQuestionKey));
  const pending = cards.some(({ item, answer }) => !answer && !state.current.sentAnswers.has(answeredQuestionKey(item)));
  const submitting = cards.some(({ item }) => state.sendingKeys?.includes(answeredQuestionKey(item)));
  return (
    <div className={pending ? 'oc-ui-block my-3' : undefined}>
      <ul className="flex min-w-0 flex-col gap-3">
        {cards.map(({ item, answer }) => {
          const key = answeredQuestionKey(item);
          const entry = draft.answers.get(key);
          if (answer || state.current.sentAnswers.has(key)) {
            return <LeadAnswerRecord key={key} item={item} pick={answer ? answer.answer : entry?.pick} note={answer ? answer.note : entry?.note.trim()} />;
          }
          return (
            <li key={key} data-lead-question={item.id} className="min-w-0 [overflow-wrap:anywhere]">
              <ChatQuestionBody item={item} pick={entry?.pick} editor={{
                disabled: sending || !open.has(key),
                draft: entry,
                onPick: (option) => pick(key, option),
                onNote: (change) => writeNote(key, change),
              }} />
            </li>
          );
        })}
      </ul>
      {pending ? <div className="mt-2">
        <SendButton label={t('chat.uiBlock.send')} disabled={sending || staged === 0} feedback={submitting ? 'pending' : null} onSend={() => send(draft)} />
      </div> : null}
    </div>
  );
}

export function LeadChatQuestions({ sessionId, cards }: ChatCards) {
  if (cards.some(({ answer }) => !answer)) return <PendingCards sessionId={sessionId} cards={cards} />;
  return (
    <ul className="flex min-w-0 flex-col gap-2">
      {cards.map(({ item, answer }) => <LeadAnswerRecord key={answeredQuestionKey(item)} item={item} pick={answer?.answer} note={answer?.note} />)}
    </ul>
  );
}
