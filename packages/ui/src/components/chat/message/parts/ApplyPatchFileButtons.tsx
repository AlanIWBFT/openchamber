import { HoverTooltip } from '@/components/ui/row-tooltip';
import React from 'react';

import { FileTypeIcon } from '@/components/icons/FileTypeIcon';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { cn } from '@/lib/utils';

import type { Metadata } from '@/lib/opencode/model';
import { getApplyPatchFileEntries } from './applyPatchFileEntries';
import { getPatchOpenPath } from './toolDiffUtils';
import { DiffCount } from '@/components/ui/diff-count';

export const ApplyPatchFileButtons = ({
    animate = true,
    currentDirectory = '',
    metadata,
    onFileClick,
    openDiffLabel,
    openFileLabel,
    report = false,
    showFileIcons = true,
    textClassName,
}: {
    animate?: boolean;
    currentDirectory?: string;
    metadata: Metadata | undefined;
    onFileClick?: (file: Metadata, event: React.MouseEvent<HTMLButtonElement>) => void;
    openDiffLabel: string;
    openFileLabel?: string;
    report?: boolean;
    showFileIcons?: boolean;
    textClassName?: string;
}): React.ReactNode => {
    const entries = getApplyPatchFileEntries(metadata, currentDirectory, report);

    return (
        <>
            {entries.map((entry) => {
                const hasPerFileDiff = entry.added !== null || entry.removed !== null;
                const canOpen = !report && onFileClick && getPatchOpenPath(entry.file, false);
                const content = (
                    <>
                        {showFileIcons ? <FileTypeIcon filePath={entry.path} className="h-3.5 w-3.5" /> : null}
                        <Text
                            variant={animate ? 'generate-effect' : 'static'}
                            className={cn('min-w-0 max-w-full truncate', textClassName)}
                            style={canOpen ? undefined : { color: 'var(--tools-description)' }}
                            title={canOpen ? undefined : entry.path}
                        >
                            {entry.name}
                        </Text>
                        {hasPerFileDiff ? (
                            <DiffCount added={entry.added ?? 0} removed={entry.removed ?? 0} className="typography-meta" />
                        ) : null}
                    </>
                );
                const actionLabel = `${entry.file.comparison ? openFileLabel ?? openDiffLabel : openDiffLabel}: ${entry.path}`;
                return canOpen ? (
                    <HoverTooltip key={entry.key} label={actionLabel}>
                        <Button
                            variant="ghost"
                            size="xs"
                            className={cn(
                                'min-w-0 max-w-full gap-1 normal-case font-normal tracking-normal',
                                'text-[var(--tools-description)] hover:bg-transparent hover:text-foreground focus-visible:text-foreground',
                                textClassName,
                            )}
                            aria-label={actionLabel}
                            onClick={(event) => onFileClick(entry.file, event)}
                        >
                            {content}
                        </Button>
                    </HoverTooltip>
                ) : (
                    <span key={entry.key} className={cn('inline-flex min-w-0 max-w-full items-center gap-1', textClassName)} style={{ color: 'var(--tools-description)' }}>
                        {content}
                    </span>
                );
            })}
        </>
    );
};
