import type { Part } from '@/lib/opencode/model';
import { isLeadProjection } from '@/lib/leadConversation';
import { readLeadCards } from '@/lib/leadQuestionParts';
import { isSessionNoticePart, sessionNoticePlacement } from '@/lib/opencode/session-notices';

import { completedFileReports, getNormalizedMessageForDisplay } from '../messageDisplayNormalization';
import { projectTurnRecords } from './projectTurnRecords';
import type { ChatMessageEntry, TurnRecord } from './types';

export type StreamingTailEntry =
    | {
        kind: 'ungrouped';
        key: string;
        message: ChatMessageEntry;
        nextMessage?: ChatMessageEntry;
    }
    | { kind: 'turn'; key: string; turn: TurnRecord; isLastTurn: boolean };

type BuildLiveStreamingEntryOptions = {
    livePartsByMessageId: Readonly<Record<string, Part[]>>;
    showTurnChangedFiles: boolean;
    mergeHiddenUserTurns?: boolean;
};

const liveMessageByRecord = new WeakMap<ChatMessageEntry, { parts: Part[]; message: ChatMessageEntry }>();

const withNoticeRows = (recordParts: readonly Part[], liveParts: Part[]): Part[] => {
    if (!recordParts.some((part) => isSessionNoticePart(part) || readLeadCards(part))) return liveParts;
    const before = recordParts.filter((part) => sessionNoticePlacement(part) === 'before');
    const after = recordParts.filter((part) => readLeadCards(part) || sessionNoticePlacement(part) === 'after');
    return [...before, ...liveParts, ...after];
};

const withLiveParts = (
    message: ChatMessageEntry,
    livePartsByMessageId: Readonly<Record<string, Part[]>>,
): ChatMessageEntry => {
    const liveParts = livePartsByMessageId[message.info.id];
    if (!liveParts || liveParts.length === 0 || message.parts === liveParts || isLeadProjection(message.info)) {
        return message;
    }

    const remembered = liveMessageByRecord.get(message);
    if (remembered?.parts === liveParts) return remembered.message;
    const merged = { ...message, parts: withNoticeRows(message.parts, liveParts) };
    liveMessageByRecord.set(message, { parts: liveParts, message: merged });
    return merged;
};

const normalizeLiveMessages = (messages: ChatMessageEntry[]) => {
    const live = completedFileReports(messages);
    return messages.map((message) => {
        const previous = message.fileReports;
        if (!live) return getNormalizedMessageForDisplay(message);
        if (!previous) return getNormalizedMessageForDisplay(message, live);
        return getNormalizedMessageForDisplay(message, {
            jobs: live.jobs.size ? new Map([...previous.jobs, ...live.jobs]) : previous.jobs,
            manual: live.manual.size ? new Set([...previous.manual, ...live.manual]) : previous.manual,
        });
    });
};

export const buildLiveStreamingEntry = <TEntry extends StreamingTailEntry>(
    entry: TEntry,
    options: BuildLiveStreamingEntryOptions,
): TEntry => {
    const livePartsByMessageId = options.livePartsByMessageId;

    if (entry.kind === 'ungrouped') {
        const message = withLiveParts(entry.message, livePartsByMessageId);
        if (message === entry.message) {
            return entry;
        }
        return {
            ...entry,
            message: normalizeLiveMessages([message])[0]!,
        };
    }

    let changed = false;
    const merged = entry.turn.assistantMessages.map((message) => {
        const next = withLiveParts(message, livePartsByMessageId);
        if (next !== message) {
            changed = true;
        }
        return next;
    });

    if (!changed) {
        return entry;
    }

    const assistantMessages = normalizeLiveMessages(merged);
    const liveMessageById = new Map(assistantMessages.map((message) => [message.info.id, message]));
    const sourceMessages = entry.turn.messages.length > 0
        ? entry.turn.messages
            .slice()
            .sort((left, right) => left.order - right.order)
            .map((record) => liveMessageById.get(record.messageId) ?? record.message)
        : [entry.turn.userMessage, ...assistantMessages];

    const projection = projectTurnRecords(sourceMessages, {
        showTurnChangedFiles: options.showTurnChangedFiles,
        mergeHiddenUserTurns: options.mergeHiddenUserTurns,
        firstMessageOpensTurn: true,
    });
    const turn = projection.turns[0] ?? {
        ...entry.turn,
        assistantMessages,
        assistantMessageIds: assistantMessages.map((message) => message.info.id),
    };

    return {
        ...entry,
        turn,
    };
};
