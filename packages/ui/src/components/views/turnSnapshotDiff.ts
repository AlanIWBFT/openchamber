import { findRepoFile, getRelativeFilePath, toAbsoluteFilePath } from '@/lib/path-utils';

type SnapshotLookup = (path: string, directory: string | null | undefined, names: readonly string[]) => string | undefined;
type TurnFile = { file: string; openPath?: string; snapshotFile?: string };

export function resolveTurnFile(directory: string | null | undefined, { file, openPath, snapshotFile }: TurnFile, diffs: readonly TurnSnapshotDiff[], legacyLookup: SnapshotLookup = findRepoFile) {
    const currentPath = toAbsoluteFilePath(directory, file);
    const diskPath = openPath ? toAbsoluteFilePath(directory, openPath) : currentPath;
    const names = diffs.flatMap((diff) => diff.file ?? []);
    const listed = openPath ? names.find((name) => name === snapshotFile) : legacyLookup(currentPath, directory, names);
    const openRecordedFile = Boolean(openPath) && (!snapshotFile || getRelativeFilePath(diskPath, currentPath) !== '.');
    return { diskPath, listed, openRecordedFile };
}

export type TurnSnapshotDiff = {
    file?: string;
    status?: string;
    before?: string;
    after?: string;
    patch?: string;
    additions?: number;
    deletions?: number;
};

const sameTurnDiff = (shown: TurnSnapshotDiff, next: TurnSnapshotDiff): boolean => (
    shown.file === next.file
    && shown.status === next.status
    && shown.before === next.before
    && shown.after === next.after
    && shown.patch === next.patch
    && shown.additions === next.additions
    && shown.deletions === next.deletions
);

export const keepSameTurnDiffs = (shown: TurnSnapshotDiff[], next: TurnSnapshotDiff[]): TurnSnapshotDiff[] => {
    const shownByFile = new Map(shown.map((diff) => [diff.file, diff]));
    const kept = next.map((diff) => {
        const previous = shownByFile.get(diff.file);
        return previous && sameTurnDiff(previous, diff) ? previous : diff;
    });
    return kept.length === shown.length && kept.every((diff, index) => diff === shown[index]) ? shown : kept;
};

export const statusToGitCode = (status?: string): string => {
    if (status === 'added') return 'A';
    if (status === 'deleted') return 'D';
    return 'M';
};
