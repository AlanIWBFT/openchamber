import type { EditorAPI } from '@/lib/api/types';
import type { Metadata } from '@/lib/opencode/model';
import { toAbsoluteFilePath } from '@/lib/path-utils';

import { extractFirstChangedLineFromDiff, getPatchOpenPath, getPatchText } from './toolDiffUtils';

export const openApplyPatchFileInEditor = ({
    currentDirectory,
    diffLabel,
    editor,
    file,
    isVSCode,
    report = false,
}: {
    currentDirectory: string;
    diffLabel: string;
    editor: EditorAPI;
    file: Metadata;
    isVSCode: boolean;
    report?: boolean;
}): boolean => {
    const filePath = getPatchOpenPath(file, report);
    if (!filePath) {
        return false;
    }

    const patch = getPatchText(file.patch) ?? getPatchText(file.diff);
    const line = patch ? extractFirstChangedLineFromDiff(patch) : undefined;
    const absolutePath = toAbsoluteFilePath(currentDirectory, filePath);
    if (isVSCode && patch) {
        void editor.openDiff('', absolutePath, diffLabel, { line, patch });
    } else {
        void editor.openFile(absolutePath, line);
    }
    return true;
};
