import { describe, expect, test } from 'bun:test';
import type { AssistantMessage, Metadata, Part, TextPart, ToolPart } from '@/lib/opencode/model';
import { answerChunkCuts } from './answerChunks';
import { projectTurnRecords } from './projectTurnRecords';
import { buildTimelineRows, groupAllKey, type TimelineRowsOptions } from './timelineRows';
import type { TimelineEntry } from './timelineEntries';
import type { ChatMessageEntry } from './types';
import { completedFileReports, getNormalizedMessageForDisplay } from '../messageDisplayNormalization';
import { segmentActivity } from './activityGroups';
import { buildLiveStreamingEntry } from './streamingTailEntry';
import { summarizeLiveActivity } from './liveActivitySummary';

const paragraph = (index: number) => `Paragraph ${index} explains one more step of the call sequence in plain words, long enough to wrap.\n\n`;
const longAnswer = Array.from({ length: 60 }, (_, index) => paragraph(index)).join('');

const textPart = (id: string, text: string, ended = true): TextPart => {
    const part: TextPart = { type: 'text', id, text, sessionID: 'session', messageID: 'message' };
    if (ended) part.time = { start: 1, end: 2 };
    return part;
};
const readPart: ToolPart = {
    type: 'tool', tool: 'read', id: 'read', callID: 'read', sessionID: 'session', messageID: 'step',
    state: { status: 'completed', input: { filePath: '/project/a.ts' }, output: 'code', metadata: {}, time: { start: 1, end: 2 } },
};

const assistant = (id: string, parts: Part[], finish?: AssistantMessage['finish']): ChatMessageEntry => {
    const info: AssistantMessage = {
        id, sessionID: 'session', role: 'assistant', time: { created: 2, completed: finish ? 3 : undefined },
        modelID: 'model', providerID: 'provider', agent: 'build',
        cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, finish,
    };
    return { info, parts };
};

const turnEntry = (messages: ChatMessageEntry[], isLastTurn = true): TimelineEntry => {
    const turn = projectTurnRecords([
        { info: { id: 'user', sessionID: 'session', role: 'user', time: { created: 1 } }, parts: [textPart('prompt', 'Explain')] },
        ...messages,
    ]).turns[0]!;
    return { kind: 'turn', key: `turn:${turn.turnId}`, turn, isLastTurn };
};

const summary: TimelineRowsOptions = { expandedTurns: new Map(), showReasoningTraces: true };

describe('answerChunkCuts', () => {
    test('leaves a short text whole', () => {
        expect(answerChunkCuts(textPart('final', paragraph(1).repeat(10)))).toEqual([]);
    });

    test('cuts a long text only where a paragraph starts, into pieces that join back', () => {
        const cuts = answerChunkCuts(textPart('final', longAnswer));
        expect(cuts.length).toBeGreaterThan(1);
        for (const cut of cuts) expect(longAnswer.slice(cut).startsWith('Paragraph ')).toBe(true);
        const pieces = [0, ...cuts].map((start, index) => longAnswer.slice(start, cuts[index]));
        expect(pieces.join('')).toBe(longAnswer);
    });

    test('never starts a piece at a list, a code block or a table', () => {
        const text = Array.from({ length: 40 }, (_, index) => `${paragraph(index)}- item ${index}\n- next\n\n\`\`\`ts\nconst a = ${index};\n\`\`\`\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n`).join('');
        const cuts = answerChunkCuts(textPart('final', text));
        expect(cuts.length).toBeGreaterThan(0);
        for (const cut of cuts) expect(text.slice(cut).startsWith('Paragraph ')).toBe(true);
    });

    test('leaves a text with footnotes or link definitions whole', () => {
        expect(answerChunkCuts(textPart('final', `${longAnswer}[^1]: The note.\n`))).toEqual([]);
        expect(answerChunkCuts(textPart('final', `${longAnswer}[docs]: https://example.com\n`))).toEqual([]);
    });

    test('never cuts inside a display equation that spans a blank line', () => {
        const text = `${'Lorem ipsum dolor sit amet. '.repeat(75)}\n\n\\[\nx\n\ny\n\\]\n\n${'Tail words here. '.repeat(75)}`;
        const cuts = answerChunkCuts(textPart('final', text));
        expect(cuts.length).toBeGreaterThan(0);
        for (const cut of cuts) expect(text.slice(cut).startsWith('Tail ')).toBe(true);
    });

    test('cuts each settled answer once, however many long answers the chat holds', () => {
        const answers = Array.from({ length: 65 }, (_, answer) => textPart(`final-${answer}`, `Answer ${answer}.\n\n${longAnswer}`));
        const first = answers.map((part) => answerChunkCuts(part));
        expect(first.every((cuts) => cuts.length > 0)).toBe(true);
        answers.forEach((part, index) => expect(answerChunkCuts(part)).toBe(first[index]));
    });

    test('cuts an answer again when its part holds another text', () => {
        const part = textPart('final', longAnswer);
        expect(answerChunkCuts(part)).toEqual([2080, 4170]);
        part.text = `Answer.\n\n${longAnswer}`;
        expect(answerChunkCuts(part)).toEqual([2089, 4179]);
    });
});

describe('buildTimelineRows', () => {
    test('a shell report stays beside the folded command group, retaining the original call and its output', () => {
        const files = [{ file: 'outside.txt', comparison: 'unavailable' }];
        for (const owner of ['shell', 'execute']) {
            const metadata: Metadata = owner === 'shell' ? { files, shellFilesTruncated: true } : { shellFiles: files, shellFilesTruncated: true };
            const state = { status: 'completed' as const, input: {}, output: 'original output', time: { start: 1, end: 2 },
                metadata };
            const call = { ...readPart, tool: owner, state };
            const raw = assistant('command', [call], 'tool-calls');
            const view = getNormalizedMessageForDisplay(raw);
            expect(view.parts[0]).toBe(call);
            expect(view.parts[1]).toMatchObject({ type: 'tool', tool: 'shell-file-report', state: { metadata: { files, shellFilesTruncated: true } } });
            expect(raw.parts).toEqual([call]);
            expect(getNormalizedMessageForDisplay(raw)).toBe(view);
            const groups = segmentActivity([assistant('prior', [{ ...readPart, id: 'prior', tool: owner }]), view], true, true);
            expect(groups[0]?.grouped).toBe(true);
            expect(groups[1]).toMatchObject({ grouped: false, parts: [view.parts[1]] });
        }
    });
    test('a background completion joins only the matching command when history or the live tail is projected again', () => {
        const files = [{ file: 'bg.txt', comparison: 'unavailable' }];
        const metadata = { shellID: 'sh_1', status: 'running' };
        const part: ToolPart = { ...readPart, tool: 'shell', state: { status: 'completed', time: { start: 1, end: 2 }, input: {}, output: 'running', metadata } };
        const started = assistant('bg', [part]);
        const completions = completedFileReports([{ info: { role: 'synthetic', id: 'result', sessionID: 'session', time: { created: 3 }, text: '',
            metadata: { source: 'shell', shellID: 'sh_1', state: 'completed', files } }, parts: [] }]);
        expect(getNormalizedMessageForDisplay(started).parts).toHaveLength(1);
        const ended = getNormalizedMessageForDisplay(started, completions);
        expect(ended.parts[1]).toMatchObject({ tool: 'shell-file-report', state: { metadata: { files } } });
        expect(getNormalizedMessageForDisplay({ ...ended, parts: [part] }).parts).toEqual(ended.parts);
        expect(getNormalizedMessageForDisplay(started).parts).toEqual([part]);
        const running = assistant('bg', [{ ...part, state: { status: 'running', input: {}, time: { start: 1 } } }]);
        const snapshot = getNormalizedMessageForDisplay(running, completions);
        const live = buildLiveStreamingEntry({ kind: 'ungrouped', key: 'bg', message: snapshot }, {
            livePartsByMessageId: { bg: [part] }, showTurnChangedFiles: true,
        });
        expect(live.message.parts).toEqual(ended.parts);
        expect(getNormalizedMessageForDisplay(ended).parts).toEqual(ended.parts);
    });
    test('wait attaches a consumed shell result and its measured time to the original command', () => {
        const files = [{ file: 'a.txt', status: 'modified', additions: 2 }];
        const command = assistant('cmd', [{ ...readPart, tool: 'shell', state: {
            status: 'completed', input: {}, output: '', metadata: { shellID: 'sh_1', status: 'running' }, time: { start: 1, end: 2 },
        } }], 'tool-calls');
        const waited = assistant('wait', [{ ...readPart, tool: 'wait', state: {
            status: 'completed', input: {}, output: '', metadata: { shellReports: [{ jobID: 'sh_1', files, wallTimeSeconds: 1.5 }] }, time: { start: 2, end: 3000 },
        } }], 'tool-calls');
        const view = getNormalizedMessageForDisplay(command, completedFileReports([command, waited]));
        expect(view.parts[0]).toMatchObject({ state: { metadata: { shellDurationMs: 1500 } } });
        expect(view.parts[1]).toMatchObject({ tool: 'shell-file-report', state: { metadata: { files } } });
    });
    test('quiet cancellation attaches each report to its original command in history and in live parts', () => {
        const call = (id: string, tool: string, metadata: Metadata): ToolPart => ({ ...readPart, id, callID: id, tool,
            state: { status: 'completed', input: {}, metadata, output: '', time: { start: 1, end: 2 } } });
        const script = assistant('script', [call('script', 'execute', { jobID: 'cm_1' })], 'tool-calls');
        const shell = assistant('cmd', [call('cmd', 'shell', { shellID: 'sh_2' })], 'tool-calls');
        const other = assistant('other', [call('other', 'shell', { shellID: 'sh_3' })], 'tool-calls');
        const a = [{ file: 'a.txt', comparison: 'unavailable' }];
        const b = [{ file: 'b.txt', status: 'added', additions: 1 }];
        const cancel = call('stop', 'cancel', { cancelledShellReports: [{ jobID: 'cm_1', files: a, shellFilesTruncated: true }, { jobID: 'sh_2', files: b }] });
        const stopped = assistant('stop', [cancel], 'tool-calls');
        const messages = [script, shell, other, stopped];
        const reports = completedFileReports(messages);
        const check = (projected: readonly ChatMessageEntry[]) => {
            expect(projected[0]?.parts[1]).toMatchObject({ tool: 'shell-file-report', state: { metadata: { files: a, shellFilesTruncated: true } } });
            expect(projected[1]?.parts[1]).toMatchObject({ tool: 'shell-file-report', state: { metadata: { files: b } } });
            expect(projected[1]?.parts[1]).not.toHaveProperty('state.metadata.shellFilesTruncated');
            expect(projected[2]?.parts).toEqual(other.parts);
            expect(projected[3]?.parts).toEqual([cancel]);
        };
        check(messages.map((message) => getNormalizedMessageForDisplay(message, reports)));
        const running = assistant('stop', [{ ...cancel, state: { status: 'running', input: {}, time: { start: 1 } } }]);
        const live = buildLiveStreamingEntry(turnEntry([script, shell, other, running]), {
            livePartsByMessageId: { stop: [cancel] }, showTurnChangedFiles: true,
        });
        if (live.kind !== 'turn') throw new Error('expected a turn');
        check(live.turn.assistantMessages);
    });
    test('a job supplies its own display limit even if it reuses the receipt paths or has no rows left', () => {
        const files = [{ file: 'kept.txt', status: 'added' }];
        const receipt = assistant('cmd', [{ ...readPart, tool: 'execute', state: {
            status: 'completed', input: {}, output: '', metadata: { jobID: 'cm_1', shellFiles: files, shellFilesTruncated: true }, time: { start: 1, end: 2 },
        } }], 'tool-calls');
        const project = (metadata: Metadata) => getNormalizedMessageForDisplay(receipt, completedFileReports([{
            info: { role: 'synthetic', id: 'result', sessionID: 'session', time: { created: 3 }, text: '',
                metadata: { source: 'codemode', jobID: 'cm_1', ...metadata } }, parts: [],
        }]));
        const full = project({ shellFiles: files, truncated: true });
        expect(full.parts[1]).toMatchObject({ state: { metadata: { files } } });
        expect(full.parts[1]).not.toHaveProperty('state.metadata.shellFilesTruncated');
        expect(project({ shellFiles: files })).toBe(full);
        expect(project({ shellFiles: files, shellFilesTruncated: true }).parts[1]).toMatchObject({ state: { metadata: { files, shellFilesTruncated: true } } });
        const empty = project({ shellFilesTruncated: true });
        expect(empty.parts[1]).toMatchObject({ state: { metadata: { files: [], shellFilesTruncated: true } } });
        expect(segmentActivity([empty], true, true).at(-1)?.parts).toEqual([empty.parts[1]]);
    });
    test('a repaired shell receipt joins the Code Mode background result by job ID', () => {
        const files = [{ file: 'repaired.txt', status: 'added' }];
        const receipt = assistant('cmd', [{ ...readPart, tool: 'shell', state: {
            status: 'completed', input: {}, output: 'running', metadata: { jobID: 'cm_1' }, time: { start: 1, end: 2 },
        } }], 'tool-calls');
        const reports = completedFileReports([{ info: { role: 'synthetic', id: 'result', sessionID: 'session', time: { created: 3 }, text: '',
            metadata: { source: 'codemode', jobID: 'cm_1', shellFiles: files } }, parts: [] }]);
        expect(getNormalizedMessageForDisplay(receipt, reports).parts[1]).toMatchObject({ tool: 'shell-file-report', state: { metadata: { files } } });
    });
    test('a cancelled shell reads its older Code Mode report only when it has no direct report', () => {
        const saved = [{ file: 'partial.txt', comparison: 'unavailable' }];
        const current = [{ file: 'current.txt', comparison: 'unavailable' }];
        const cases: Metadata[] = [{ shellFiles: saved }, { shellFiles: saved, files: current }];
        for (const metadata of cases) {
            const call: ToolPart = { ...readPart, tool: 'shell', state: {
                status: 'error', input: {}, error: 'Interrupted', time: { start: 1, end: 2 }, metadata,
            } };
            const view = getNormalizedMessageForDisplay(assistant('cancelled', [call], 'tool-calls'));
            expect(view.parts).toHaveLength(2);
            expect(view.parts[1]).toMatchObject({ tool: 'shell-file-report', state: { metadata: { files: metadata.files ?? saved } } });
        }
    });
    test('counts distinct shell writes but draws only one report for a change covered by a completed manual baseline', () => {
        const file = { file: 'a.txt', status: 'modified', additions: 1, deletions: 0 };
        const call = (id: string, tool: string, metadata: Metadata) => assistant(id, [{ ...readPart, id, callID: id, tool,
            state: { status: 'completed', input: {}, output: '', metadata, time: { start: 1, end: 2 } },
        }], 'tool-calls');
        const auto = call('script', 'execute', { shellFiles: [{ ...file, baselineID: 'window' }, file, { ...file, additions: 2 }] });
        const post = call('post', 'post_patch', { files: [{ ...file, baselineID: 'window' }] });
        const total = (messages: ChatMessageEntry[]) => {
            const reports = completedFileReports(messages);
            return summarizeLiveActivity(messages.map((message) => getNormalizedMessageForDisplay(message, reports)));
        };
        expect(total([auto])).toMatchObject({ files: 1, additions: 4 });
        expect(total([auto, post])).toMatchObject({ files: 1, additions: 4 });
        const covered = call('cmd', 'shell', { files: [{ ...file, baselineID: 'window' }] });
        const reports = completedFileReports([covered, post]);
        expect(getNormalizedMessageForDisplay(covered, reports).parts).toHaveLength(1);
        expect(total([covered, post])).toMatchObject({ files: 1, additions: 1 });
        const pending = assistant('post', [{ ...readPart, tool: 'post_patch', state: { status: 'running', input: {}, time: { start: 1 } } }]);
        const live = buildLiveStreamingEntry(turnEntry([getNormalizedMessageForDisplay(covered), pending]), {
            livePartsByMessageId: { post: post.parts }, showTurnChangedFiles: true,
        });
        if (live.kind !== 'turn') throw new Error('expected a turn');
        expect(live.turn.assistantMessages[0]?.parts).toHaveLength(1);
        expect(summarizeLiveActivity(live.turn.assistantMessages)).toMatchObject({ files: 1, additions: 1, deletions: 0 });
    });
    test('preparation and empty reports do not create virtual rows or fold a single visible command', () => {
        const pre = assistant('pre', [
            { type: 'reasoning', text: '', id: 'empty', messageID: 'pre', sessionID: 'session', time: { start: 1, end: 2 } },
            { ...readPart, tool: 'pre_patch' },
        ], 'tool-calls');
        const post = assistant('post', [{ ...readPart, tool: 'post_patch', state: {
            status: 'completed', input: {}, output: '', metadata: { files: [] }, time: { start: 1, end: 2 },
        } }], 'tool-calls');
        const shell = assistant('cmd', [{ ...readPart, tool: 'shell' }], 'tool-calls');
        const answer = assistant('answer', [textPart('final', 'Done')], 'stop');
        for (const options of [summary, { ...summary, expandedTurns: new Map([['user', true]]) }]) {
            const keys = (messages: ChatMessageEntry[]) => buildTimelineRows([turnEntry(messages)], options, []).map((row) => row.key);
            expect(keys([pre, shell, post, answer])).toEqual(keys([shell, answer]));
            expect(keys([pre])).toEqual(['turn:user']);
            if (post.info.role === 'assistant') {
                const failed = { ...post, info: { ...post.info, error: { type: 'api' as const, message: 'Disconnected' } } };
                expect(keys([pre, failed])).toContain('step:post');
            }
        }
    });
    test('draws a turn of one work item as its prompt row and a row per step, with no header', () => {
        const rows = buildTimelineRows([turnEntry([
            assistant('step', [readPart], 'tool-calls'),
            assistant('answer', [textPart('final', 'Done')], 'stop'),
        ])], summary, []);
        expect(rows.map((row) => row.key)).toEqual(['turn:user', 'step:step', 'step:answer']);
        expect(rows.map((row) => row.kind !== 'ungrouped' && row.gapBelow)).toEqual([false, false, true]);
    });

    test('a turn ending in a line has no gap before a prompt another session sent, drawn as a line too', () => {
        const entry = turnEntry([assistant('step', [textPart('empty', '')], 'stop')]);
        const next: ChatMessageEntry = { info: { id: 'prompted', sessionID: 'session', role: 'user', time: { created: 9 } }, parts: [textPart('asked', 'Check this')] };
        const withNext: TimelineEntry = entry.kind === 'turn' ? { ...entry, isLastTurn: false, nextEntryFirstMessage: next } : entry;
        const gapOf = (sessionPrompts: ReadonlySet<string>) => {
            const superseded = { plan: { superseded: new Map(), sessionPrompts, latestExchangeId: undefined, turnIds: [] }, folded: new Set<string>(), unreadSince: undefined };
            const last = buildTimelineRows([withNext], { ...summary, superseded }, []).at(-1);
            return last?.kind !== 'ungrouped' && last?.gapBelow;
        };
        expect(gapOf(new Set(['prompted']))).toBe(false);
        expect(gapOf(new Set())).toBe(true);
    });

    test('cuts a finished long answer into rows that name their slice', () => {
        const rows = buildTimelineRows([turnEntry([assistant('answer', [textPart('final', longAnswer)], 'stop')])], summary, []);
        expect(rows.map((row) => row.key)).toEqual(['turn:user', 'step:answer', 'step:answer:final:2080', 'step:answer:final:4170']);
        const slices = rows.flatMap((row) => (row.kind === 'turn-message' ? [row.slice] : []));
        expect(slices).toEqual([
            { to: { partId: 'final', offset: 2080 }, index: 0, count: 3 },
            { from: { partId: 'final', offset: 2080 }, to: { partId: 'final', offset: 4170 }, index: 1, count: 3 },
            { from: { partId: 'final', offset: 4170 }, index: 2, count: 3 },
        ]);
    });

    test('cuts a step that ran dozens of calls into rows of parts under its opened group, while it still runs', () => {
        const calls: Part[] = Array.from({ length: 30 }, (_, index) => ({ ...readPart, id: `read-${index}`, callID: `read-${index}` }));
        const rows = buildTimelineRows([turnEntry([assistant('step', calls)])], { ...summary, working: true, expandedTurns: new Map([['group:read-0', true], [groupAllKey('group:read-0'), true]]) }, []);
        expect(rows.map((row) => row.key)).toEqual(['turn:user', 'group:read-0', 'step:step', 'step:step:read-24:0']);
        expect(rows[2]?.kind === 'turn-message' && rows[2].slice).toEqual({ to: { partId: 'read-24', offset: 0 }, index: 0, count: 2 });
        expect(rows[2]?.kind === 'turn-message' && rows[2].lineKeys).toEqual(['group:read-0']);
        expect(rows[3]?.kind === 'turn-message' && rows[3].lineKeys).toEqual(['group:read-0']);
    });

    test('keeps an answer still being written in one row', () => {
        const rows = buildTimelineRows([turnEntry([assistant('answer', [textPart('final', longAnswer, false)])])], summary, []);
        expect(rows.map((row) => row.key)).toEqual(['turn:user', 'step:answer']);
    });

    test('an answered turn of several work items is its header and the answer, and its steps once opened', () => {
        const entry = turnEntry([
            assistant('step', [readPart, textPart('note', 'Reading')], 'tool-calls'),
            assistant('answer', [textPart('final', 'Done')], 'stop'),
        ]);
        const rows = buildTimelineRows([entry], summary, []);
        expect(rows.map((row) => row.key)).toEqual(['turn:user', 'fold:user', 'step:answer']);

        const opened = buildTimelineRows([entry], { ...summary, expandedTurns: new Map([['user', true]]) }, []);
        expect(opened.map((row) => row.key)).toEqual(['turn:user', 'fold:user', 'step:step', 'step:step:note:0', 'step:answer']);
    });

    test('a finished turn is walked once, and again when its steps open or notes are kept', () => {
        let reads = 0;
        const step = assistant('step', [readPart], 'tool-calls');
        const parts = step.parts;
        Object.defineProperty(step, 'parts', { get: () => { reads += 1; return parts; } });
        const entry = turnEntry([step, assistant('final', [textPart('answer', 'Done')], 'stop')], false);
        const first = buildTimelineRows([entry], summary, []);
        reads = 0;
        expect(buildTimelineRows([entry], { ...summary, working: true }, first)).toBe(first);
        expect(reads).toBe(0);

        const turnId = entry.kind === 'turn' ? entry.turn.turnId : '';
        const opened = { ...summary, expandedTurns: new Map([[turnId, true]]) };
        const fresh = buildTimelineRows([{ ...entry }], opened, []);
        expect(buildTimelineRows([entry], opened, first).map((row) => row.key)).toEqual(fresh.map((row) => row.key));
        reads = 0;
        buildTimelineRows([entry], { ...opened, keepNotes: true }, first);
        expect(reads).toBeGreaterThan(0);
    });

    test('keeps the row objects that did not change', () => {
        const entry = turnEntry([assistant('answer', [textPart('final', 'Done')], 'stop')]);
        const first = buildTimelineRows([entry], summary, []);
        expect(buildTimelineRows([entry], summary, first)).toBe(first);
        const opened = buildTimelineRows([entry], { ...summary, expandedTurns: new Map([['user', true]]) }, first);
        expect(opened[0]).toBe(first[0]);
    });
});
