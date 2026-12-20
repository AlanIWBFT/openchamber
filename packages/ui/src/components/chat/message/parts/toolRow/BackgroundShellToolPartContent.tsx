import React from 'react';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { useSessionMessages } from '@/sync/sync-context';
import { useBackgroundShellsStore, useRunningShell } from '@/sync/background-shells';
import { findShellCancellation, findShellCompletion } from '@/lib/opencode/background-shell';
import { opencodeClient } from '@/lib/opencode/client';
import { toast } from '@/components/ui';
import { useI18n } from '@/lib/i18n';
import { toBackgroundShellPart, type BackgroundShellPhase } from '../backgroundShellPart';
import { useShellOutput } from '../useShellOutput';
import type { ToolRowControllerProps } from './types';
import { ToolPartContent } from './ToolPartContent';

export const BackgroundShellToolPartContent: React.FC<ToolRowControllerProps & { shellID: string }> = ({ shellID, Content = ToolPartContent, ...props }) => {
    const { t } = useI18n();
    const directory = useEffectiveDirectory();
    const running = useRunningShell(shellID);
    const ended = useBackgroundShellsStore((state) => {
        const shell = state.ended.get(shellID);
        return shell?.status === 'unknown' ? undefined : shell;
    });
    const messages = useSessionMessages(props.part.sessionID, directory);
    const completion = React.useMemo(() => findShellCompletion(messages, shellID), [messages, shellID]);
    const cancellation = React.useMemo(() => findShellCancellation(messages, shellID), [messages, shellID]);
    const isRunning = !completion && running !== undefined;
    const script = props.part.tool === 'execute';
    const liveOutput = useShellOutput(shellID, running?.directory, !script && isRunning && props.isExpanded);
    const [stopping, setStopping] = React.useState(false);

    const phase = React.useMemo((): BackgroundShellPhase => {
        if (isRunning) return { kind: 'running', output: liveOutput, startedAt: running.startedAt };
        if (cancellation) {
            return {
                kind: 'stopped',
                endedAt: completion?.endedAt ?? cancellation.stoppedAt,
                durationMs: completion?.durationMs,
                notice: t('chat.toolPart.background.stoppedNotice'),
            };
        }
        return completion ? { kind: 'finished', completion } : { kind: 'unknown' };
    }, [cancellation, completion, isRunning, liveOutput, running, t]);
    const part = React.useMemo(() => toBackgroundShellPart(props.part, phase, ended), [ended, phase, props.part]);
    const state = props.part.state;
    const elapsed = state.status === 'completed' ? state.metadata?.shellDurationMs : undefined;
    const start = running?.startedAt ?? ended?.startedAt ?? ('time' in state ? state.time.start : undefined);
    const duration = completion?.durationMs ?? elapsed;
    const end = ended?.endedAt ?? completion?.endedAt ?? cancellation?.stoppedAt;
    const shellTime = start === undefined ? undefined : isRunning ? { start }
        : typeof duration === 'number' ? { start, end: start + duration }
        : end === undefined ? undefined : { start, end: Math.max(start, end) };

    const stop = React.useCallback(() => {
        if (!running) return;
        setStopping(true);
        opencodeClient.stopBackgroundShells({
            sessionID: props.part.sessionID,
            sessionDirectory: directory,
            shells: [{ shellID, shellDirectory: running.directory, command: running.command }],
        }).catch(() => {
            setStopping(false);
            toast.error(t('chat.toolPart.background.stopFailed'));
        });
    }, [directory, props.part.sessionID, running, shellID, t]);

    return (
        <Content
            {...props}
            part={script ? props.part : part}
            header={{
                label: phase.kind === 'stopped' ? 'stopped' : undefined,
                shellTime,
                stop: isRunning && !stopping ? { onStop: stop, ariaLabel: t('chat.toolPart.background.stop') } : undefined,
            }}
        />
    );
};
