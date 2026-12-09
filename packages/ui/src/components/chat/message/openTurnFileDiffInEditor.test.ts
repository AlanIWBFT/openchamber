import { describe, expect, test } from 'bun:test';

import type { EditorAPI } from '@/lib/api/types';

import { openTurnFileDiffInEditor } from './openTurnFileDiffInEditor';

const patch = [
    'Index: src/notes.txt',
    '===================================================================',
    '--- src/notes.txt',
    '+++ src/notes.txt',
    '@@ -1,2 +1,2 @@',
    '-alpha',
    '+alpha changed',
    ' line 1',
    '@@ -41,2 +41,2 @@',
    ' line 40',
    '-omega',
    '+omega changed',
].join('\n');

const recordingEditor = () => {
    const calls: unknown[][] = [];
    const editor: EditorAPI = {
        openDiff: async (...args) => { calls.push(['openDiff', ...args]); },
        openFile: async (...args) => { calls.push(['openFile', ...args]); },
    };
    return { calls, editor };
};

describe('openTurnFileDiffInEditor', () => {
    test('opens the whole turn change of the file in the editor diff', async () => {
        const { calls, editor } = recordingEditor();
        await openTurnFileDiffInEditor({
            directory: '/workspace/project',
            editor,
            file: '/workspace/project/src/notes.txt',
            turnDiff: [{ file: 'src/other.txt', patch: 'other' }, { file: 'src/notes.txt', patch }],
        });
        expect(calls).toEqual([['openDiff', '', '/workspace/project/src/notes.txt', undefined, { line: 1, patch, snapshot: true }]]);
    });

    test('finds a relative chip path in the turn diff', async () => {
        const { calls, editor } = recordingEditor();
        await openTurnFileDiffInEditor({
            directory: '/workspace/project',
            editor,
            file: 'src/notes.txt',
            turnDiff: [{ file: 'src/notes.txt', patch }],
        });
        expect(calls).toEqual([['openDiff', '', '/workspace/project/src/notes.txt', undefined, { line: 1, patch, snapshot: true }]]);
    });

    test('opens a file the turn diff does not list as it is', async () => {
        const { calls, editor } = recordingEditor();
        await openTurnFileDiffInEditor({
            directory: '/workspace/project',
            editor,
            file: 'src/ignored.log',
            turnDiff: [{ patch: 'entry without a file' }, { file: 'src/notes.txt', patch }],
        });
        expect(calls).toEqual([['openFile', '/workspace/project/src/ignored.log']]);
    });

    test('a moved session keeps the reported disk target with and without a turn snapshot', async () => {
        const { calls, editor } = recordingEditor();
        const target = { directory: 'D:/new', file: 'pkg/a.ts', openPath: 'D:\\old\\pkg\\a.ts', snapshotFile: 'pkg/a.ts', editor };
        await openTurnFileDiffInEditor({ ...target, turnDiff: [{ file: 'pkg/a.ts', patch }] });
        await openTurnFileDiffInEditor({ ...target, turnDiff: [] });
        expect(calls).toEqual([
            ['openDiff', '', 'D:/old/pkg/a.ts', undefined, { line: 1, patch, snapshot: true }],
            ['openFile', 'D:/old/pkg/a.ts'],
        ]);
    });

    test('moving into a subfolder never substitutes its file for a same-named historical file', async () => {
        const { calls, editor } = recordingEditor();
        const target = { directory: 'D:/repo/nested', file: 'pkg/a.ts', openPath: 'D:\\repo\\pkg\\a.ts', snapshotFile: 'pkg/a.ts', editor };
        const other = { file: 'nested/pkg/a.ts', patch: patch.replace('alpha changed', 'different edit') };
        await openTurnFileDiffInEditor({ ...target, turnDiff: [other, { file: 'pkg/a.ts', patch }] });
        await openTurnFileDiffInEditor({ ...target, turnDiff: [other] });
        expect(calls).toEqual([
            ['openDiff', '', 'D:/repo/pkg/a.ts', undefined, { line: 1, patch, snapshot: true }],
            ['openFile', 'D:/repo/pkg/a.ts'],
        ]);
    });

    test('an ignored file never borrows a patch from a folder named after the worktree', async () => {
        const { calls, editor } = recordingEditor();
        const target = { directory: 'D:/nested/nested', file: 'pkg/a.ts', openPath: 'D:/nested/pkg/a.ts', editor };
        const turnDiff = [{ file: 'nested/pkg/a.ts', patch: 'other file' }];
        await openTurnFileDiffInEditor({ ...target, turnDiff });
        await openTurnFileDiffInEditor({ ...target, snapshotFile: 'pkg/a.ts', turnDiff });
        expect(calls).toEqual([['openFile', target.openPath], ['openFile', target.openPath]]);
    });

    test('a report from a subfolder selects its worktree key even when both suffixes exist', async () => {
        const { calls, editor } = recordingEditor();
        const target = { directory: 'D:/new', file: 'pkg/a.ts', openPath: 'D:\\old\\nested\\pkg\\a.ts', snapshotFile: 'nested/pkg/a.ts', editor };
        const match = { file: 'nested/pkg/a.ts', patch };
        await openTurnFileDiffInEditor({ ...target, turnDiff: [match, { file: 'elsewhere/pkg/a.ts', patch: 'wrong' }] });
        await openTurnFileDiffInEditor({ ...target, turnDiff: [match, { file: 'pkg/a.ts', patch: 'ambiguous' }] });
        await openTurnFileDiffInEditor({ ...target, snapshotFile: undefined, turnDiff: [match, { file: 'pkg/a.ts', patch: 'ambiguous' }] });
        expect(calls).toEqual([
            ['openDiff', '', 'D:/old/nested/pkg/a.ts', undefined, { line: 1, patch, snapshot: true }],
            ['openDiff', '', 'D:/old/nested/pkg/a.ts', undefined, { line: 1, patch, snapshot: true }],
            ['openFile', 'D:/old/nested/pkg/a.ts'],
        ]);
    });
});
