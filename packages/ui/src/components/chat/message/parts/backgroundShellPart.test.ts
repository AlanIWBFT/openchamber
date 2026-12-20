import { describe, expect, test } from 'bun:test';
import type { ShellCompletion } from '@/lib/opencode/background-shell';
import type { ToolPart } from '@/lib/opencode/model';
import { toBackgroundShellPart, toInterruptedShellPart } from './backgroundShellPart';

const NOTICE = 'Command moved to the background (shell ID: sh_1).\nOutput is streaming to: /tmp/sh_1.out';

const call: ToolPart = {
    id: 'prt_1',
    sessionID: 'ses_1',
    messageID: 'msg_1',
    type: 'tool',
    callID: 'call_1',
    tool: 'shell',
    state: {
        status: 'completed',
        input: { command: 'sleep 300', background: true },
        output: `${NOTICE}\n\nYou will be notified automatically when the command finishes. DO NOT poll.`,
        metadata: { status: 'running', shellID: 'sh_1', truncated: false },
        time: { start: 1000, end: 1100 },
    },
};

const completion = (overrides: Partial<ShellCompletion> = {}): ShellCompletion => ({
    shellID: 'sh_1',
    state: 'completed',
    exit: 0,
    output: '5 minutes elapsed',
    endedAt: 301_000,
    ...overrides,
});

describe('toBackgroundShellPart', () => {
    test('a running command counts from process launch, not the earlier tool call', () => {
        expect(toBackgroundShellPart(call, { kind: 'running', output: 'tick\n', startedAt: 1080 }).state).toEqual({
            status: 'running',
            input: { command: 'sleep 300', background: true },
            metadata: { output: 'tick\n' },
            time: { start: 1080 },
        });
    });

    test('old history without process timing falls back to the completion message', () => {
        const state = toBackgroundShellPart(call, { kind: 'finished', completion: completion() }).state;
        expect(state).toMatchObject({ status: 'completed', output: '5 minutes elapsed', time: { start: 1000, end: 301_000 } });
    });

    test('delayed delivery does not extend the duration, even after reloading history', () => {
        const exit = { startedAt: 1080, endedAt: 6480 };
        const phase = { kind: 'finished', completion: completion({ durationMs: 5400 }) } as const;
        expect(toBackgroundShellPart(call, { kind: 'finished', completion: completion() }, exit).state)
            .toMatchObject({ time: { start: 1080, end: 6480 } });
        for (const knownExit of [exit, undefined]) {
            const { state } = toBackgroundShellPart(call, phase, knownExit);
            expect(state.status === 'completed' && state.time.end - state.time.start).toBe(5400);
        }
    });

    test('a failed command reads as a failed tool call', () => {
        const state = toBackgroundShellPart(call, {
            kind: 'finished',
            completion: completion({ exit: 2, output: 'boom\n\nExited with code 2' }),
        }).state;
        expect(state).toMatchObject({ status: 'error', error: 'exited (2)', output: 'boom\n\nExited with code 2' });
    });

    test('an unknown state shows the notice without the instruction for the model', () => {
        const state = toBackgroundShellPart(call, { kind: 'unknown' }).state;
        expect(state.status === 'completed' ? state.output : undefined).toBe(NOTICE);
    });

    test('a waited-for command the user interrupted reads as stopped with the output it printed', () => {
        const modelNotice = '[full output saved to /tmp/sh_1.out]\n\nCommand interrupted by the user (shell ID: sh_1).';
        const failedCall = (error: string, metadata: Record<string, string | boolean>): ToolPart => ({
            ...call,
            state: { status: 'error', input: call.state.input, error, metadata, time: { start: 1000, end: 9000 } },
        });
        const interrupted = { interrupted: true, shellID: 'sh_1', notice: modelNotice };
        expect(toInterruptedShellPart(failedCall(`line 1\nline 2\n\n${modelNotice}`, interrupted), 'Stopped by you.').state)
            .toMatchObject({ status: 'completed', output: 'line 1\nline 2', time: { start: 1000, end: 9000 } });

        expect(toInterruptedShellPart(failedCall(modelNotice, interrupted), 'Stopped by you.').state)
            .toMatchObject({ output: 'Stopped by you.' });

        const plainFailure = failedCall('exit 1', {});
        expect(toInterruptedShellPart(plainFailure, 'Stopped by you.')).toBe(plainFailure);
    });

    test('a command the user stopped reads as stopped, not failed', () => {
        const stopped = { kind: 'stopped', endedAt: 20_000, notice: 'Stopped by you.' } as const;
        const state = toBackgroundShellPart(call, stopped).state;
        expect(state).toMatchObject({ status: 'completed', output: 'Stopped by you.', time: { start: 1000, end: 20_000 } });
        const saved = { ...stopped, durationMs: 6100 };
        const exit = { startedAt: 1080, endedAt: 7300 };
        for (const knownExit of [exit, undefined]) {
            const { state } = toBackgroundShellPart(call, saved, knownExit);
            expect(state.status === 'completed' && state.time.end - state.time.start).toBe(6100);
        }
    });
});
