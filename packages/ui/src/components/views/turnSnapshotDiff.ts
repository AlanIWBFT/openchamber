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

export const statusToGitCode = (status?: string): string => {
    if (status === 'added') return 'A';
    if (status === 'deleted') return 'D';
    return 'M';
};
