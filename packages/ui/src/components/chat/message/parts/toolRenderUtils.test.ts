import { describe, expect, test } from 'bun:test';

import {
    formatDirectoryDisplayPath,
    getReadToolDisplayType,
    isExpandableTool,
    isStaticTool,
} from './toolRenderUtils';
import { parseReadToolOutput } from '../toolRenderers';

describe('tool rendering classification', () => {
    test('renders read with the standard expandable tool card', () => {
        expect(isStaticTool('read')).toBe(false);
        expect(isStaticTool('skill')).toBe(true);
        expect(isExpandableTool('read')).toBe(true);
        expect(isExpandableTool('skill')).toBe(false);
    });

    test('expands built-in tools without compact interactions', () => {
        expect(isExpandableTool('grep')).toBe(true);
        expect(isExpandableTool('webfetch')).toBe(true);
        expect(isExpandableTool('bash')).toBe(true);
        expect(isExpandableTool('plan_exit')).toBe(true);
    });

    test('expands custom and MCP tools', () => {
        expect(isExpandableTool('linear_list_issues')).toBe(true);
        expect(isExpandableTool('my-plugin_publish')).toBe(true);
        expect(isStaticTool('linear_list_issues')).toBe(false);
    });

    test('normalizes dotted and indexed tool names', () => {
        expect(isExpandableTool('runtime.read:2')).toBe(true);
        expect(isExpandableTool('runtime.custom_tool:2')).toBe(true);
    });

    test('retains historical Todo calls in the generic expandable renderer', () => {
        expect(isExpandableTool('todowrite')).toBe(true);
        expect(isExpandableTool('todoread')).toBe(true);
    });
});

describe('read tool output', () => {
    test('uses authoritative display metadata before tagged output fallback', () => {
        expect(getReadToolDisplayType({ display: { type: 'directory' } }, '<type>file</type>')).toBe('directory');
        expect(getReadToolDisplayType({}, '<type>directory</type>')).toBe('directory');
        expect(getReadToolDisplayType({}, 'Image read successfully')).toBe('unknown');
    });

    test('adds a trailing slash only when a directory display path has no slash', () => {
        expect(formatDirectoryDisplayPath('.')).toBe('./');
        expect(formatDirectoryDisplayPath('mydir')).toBe('mydir/');
        expect(formatDirectoryDisplayPath('parent/mydir')).toBe('parent/mydir');
        expect(formatDirectoryDisplayPath('/')).toBe('/');
    });

    test('recognizes V2 read headers without mistaking file content for the directory header', () => {
        expect(getReadToolDisplayType({}, 'Read directory /repo/src, entries 1-2\ncomponents/\nindex.ts')).toBe('directory');
        expect(getReadToolDisplayType({}, 'Read directory /repo/empty, 0 entries')).toBe('directory');
        expect(getReadToolDisplayType({}, 'Read file /repo/a.txt, lines 1-1\n1: <type>directory</type>')).toBe('file');
        expect(parseReadToolOutput('Read directory /repo/src, entries 1-2\ncomponents/\nindex.ts').lines.map((line) => line.text))
            .toEqual(['components/', 'index.ts']);
        expect(parseReadToolOutput('Read file /repo/a.txt, lines 1-1\n1: <content>literal</content>').lines.map((line) => line.text))
            .toEqual(['<content>literal</content>']);
    });

    test('converts directory entries to multiline text without result tags', () => {
        const parsed = parseReadToolOutput([
            '<path>/repo/src</path>',
            '<type>directory</type>',
            '<entries>',
            'components/',
            'index.ts',
            '(2 entries)',
            '</entries>',
        ].join('\n'));

        expect(parsed.type).toBe('directory');
        expect(parsed.lines.map((line) => line.text).join('\n')).toBe('components/\nindex.ts\n(2 entries)');
    });
});
