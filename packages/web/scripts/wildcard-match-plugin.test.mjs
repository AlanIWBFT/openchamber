import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { sourceRootFor } from '../../../scripts/lib/fork-server-inputs.mjs';
import { replaceWildcardMatch } from './wildcard-match-plugin.mjs';

describe('replaceWildcardMatch', () => {
  test('replaces the wildcard regex of the fork once', () => {
    const root = sourceRootFor(path.resolve(import.meta.dirname, '../../..'), process.env);
    const rewritten = replaceWildcardMatch(fs.readFileSync(path.join(root, 'packages/core/src/util/wildcard.ts'), 'utf8'));
    expect(rewritten).toContain('return __ocMatchWildcard(input, pattern, ignoreCase);');
    expect(rewritten).not.toContain('new RegExp("^" + escaped');
  });

  test('refuses a wildcard function that changed, and leaves other code alone', () => {
    expect(() => replaceWildcardMatch('export function match(input, pattern) {}')).toThrow('Cannot find the OpenCode wildcard regex');
    expect(replaceWildcardMatch('const a = 1;')).toBeUndefined();
  });
});
