import type { MessageListHandle } from './MessageList';
import type { LinkedMessageState } from '@/hooks/useChatTimelineScroll';
import type { RenderRow } from './timeline/types';
import { getLiveFinalMessage, getShownPages } from './lib/turns/liveActivity';
import type { TurnRecord } from './lib/turns/types';
import { isEmptyTextPart } from './message/partUtils';

export function findPageRow(rows: readonly RenderRow[], turn: TurnRecord | undefined, folded: boolean, messageId: string, partId: string): number {
    if (folded && turn) {
        const final = getLiveFinalMessage(turn.assistantMessages);
        const hoisted = getShownPages(turn.assistantMessages, final).some(part => part.id === partId && part.messageID === messageId);
        if (hoisted) {
            if (final) {
                const firstText = final.parts.find(part => part.type === 'text' && !isEmptyTextPart(part));
                if (firstText && rows.some(row => row.kind === 'turn-message' && row.final && row.messageId === final.info.id)) {
                    return findPageSliceRow(rows, final.info.id, firstText.id);
                }
            } else {
                const pageRow = rows.findIndex(row => row.kind === 'turn-pages' && row.entry.turn.turnId === turn.turnId);
                if (pageRow >= 0) return pageRow;
            }
        }
    }
    return findPageSliceRow(rows, messageId, partId);
}

function findPageSliceRow(rows: readonly RenderRow[], messageId: string, partId: string): number {
    return rows.findIndex(row => {
        if (row.kind !== 'turn-message' || row.messageId !== messageId) return false;
        const parts = row.entry.turn.assistantMessages.find(message => message.info.id === messageId)?.parts;
        const position = parts?.findIndex(part => part.id === partId) ?? -1;
        if (!parts || position < 0) return false;
        const { from, to } = row.slice ?? {};
        if (from) {
            const start = parts.findIndex(part => part.id === from.partId);
            if (start < 0 || position < start) return false;
        }
        if (!to) return true;
        const end = parts.findIndex(part => part.id === to.partId);
        return position < end || (position === end && to.offset > 0);
    });
}

type SessionKeyRef = { current: string | null };
type LoadHistoryUntilMessage = (messageId: string, options: { maxBatches: number }) => Promise<boolean>;
type ScrollToMessage = (messageId: string, options?: { behavior?: ScrollBehavior }) => Promise<boolean>;

export async function loadQuoteSource(
    messageId: string,
    options: {
        currentSessionKey: string | null;
        currentSessionKeyRef: SessionKeyRef;
        onManualNavigation: () => void;
        loadHistoryUntilMessage: LoadHistoryUntilMessage;
        checkLinkedMessage: (messageId: string) => Promise<LinkedMessageState>;
        onLinkedMessageMissing: () => void;
    },
): Promise<boolean> {
    const sessionKey = options.currentSessionKey;
    options.onManualNavigation();

    const alreadyLoaded = await options.loadHistoryUntilMessage(messageId, { maxBatches: 0 });
    if (options.currentSessionKeyRef.current !== sessionKey) return false;
    if (alreadyLoaded) return true;

    const state = await options.checkLinkedMessage(messageId);
    if (options.currentSessionKeyRef.current !== sessionKey) return false;
    if (state === 'missing') {
        options.onLinkedMessageMissing();
        return false;
    }

    return options.loadHistoryUntilMessage(messageId, { maxBatches: Number.POSITIVE_INFINITY });
}

export async function scrollToQuoteSource(
    messageId: string,
    options: {
        currentSessionKey: string | null;
        currentSessionKeyRef: SessionKeyRef;
        scrollToTimelineMessage: ScrollToMessage;
        messageListRef: { current: MessageListHandle | null };
        behavior?: ScrollBehavior;
    },
): Promise<boolean> {
    if (options.currentSessionKeyRef.current !== options.currentSessionKey) return false;
    const scrollOptions = options.behavior ? { behavior: options.behavior } : undefined;
    const scrolled = await options.scrollToTimelineMessage(messageId, scrollOptions);
    if (options.currentSessionKeyRef.current !== options.currentSessionKey) return false;
    return scrolled || (options.messageListRef.current?.scrollToMessageId(messageId, scrollOptions) ?? false);
}
