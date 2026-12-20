import React from 'react';
import type { ToolPart as ToolPartType } from '@/lib/opencode/model';
import { useRunningShell } from '@/sync/background-shells';
import { readRunningShellID } from '@/lib/opencode/background-shell';
import { useI18n } from '@/lib/i18n';
import { toInterruptedShellPart } from '../backgroundShellPart';
import { useShellOutput } from '../useShellOutput';
import type { ToolRowControllerProps } from './types';
import { ToolPartContent } from './ToolPartContent';

export const ShellToolPartContent: React.FC<ToolRowControllerProps> = ({ Content = ToolPartContent, ...props }) => {
    const { t } = useI18n();
    const shellID = readRunningShellID(props.part);
    const running = useRunningShell(shellID);
    const liveOutput = useShellOutput(shellID ?? '', running?.directory, shellID !== undefined && props.isExpanded);
    const interrupted = props.part.state.status === 'error' && props.part.state.metadata?.interrupted === true;
    const part = React.useMemo((): ToolPartType => {
        const { state } = props.part;
        if (interrupted) return toInterruptedShellPart(props.part, t('chat.toolPart.background.stoppedNotice'));
        if (!liveOutput || state.status !== 'running') return props.part;
        return { ...props.part, state: { ...state, metadata: { ...state.metadata, output: liveOutput } } };
    }, [interrupted, liveOutput, props.part, t]);

    return <Content {...props} part={part} header={interrupted ? { label: 'stopped' } : undefined} />;
};
