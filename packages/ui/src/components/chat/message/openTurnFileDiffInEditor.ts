import type { EditorAPI } from '@/lib/api/types';
import { resolveTurnFile, type TurnSnapshotDiff } from '@/components/views/turnSnapshotDiff';

import { extractFirstChangedLineFromDiff } from './parts/toolDiffUtils';

export const openTurnFileDiffInEditor = async ({
    directory,
    editor,
    file,
    openPath,
    snapshotFile,
    turnDiff,
}: {
    directory: string;
    editor: EditorAPI;
    file: string;
    openPath?: string;
    snapshotFile?: string;
    turnDiff: readonly TurnSnapshotDiff[];
}): Promise<void> => {
    const { diskPath, listed } = resolveTurnFile(directory, { file, openPath, snapshotFile }, turnDiff);
    const patch = listed ? turnDiff.find((entry) => entry.file === listed)?.patch : undefined;
    if (!patch) {
        await editor.openFile(diskPath);
        return;
    }
    await editor.openDiff('', diskPath, undefined, { line: extractFirstChangedLineFromDiff(patch), patch, snapshot: true });
};
