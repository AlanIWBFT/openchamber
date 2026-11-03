import { normalizeFilePath } from '@/lib/path-utils';

type ParsedFileReference = {
    path: string;
    line?: number;
    column?: number;
    endLine?: number;
};

const KNOWN_FILE_BASENAMES = new Set([
    'dockerfile',
    'makefile',
    'readme',
    'license',
    '.env',
    '.gitignore',
    '.npmrc',
]);
const KNOWN_BASENAME_PATTERN = Array.from(KNOWN_FILE_BASENAMES)
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');

export const normalizeReferencePath = (value: string): string => normalizeFilePath(value);

export const isBareFilePosition = (value: string): boolean => {
    const match = /^([A-Za-z][A-Za-z\d+.-]*):(\d+)(?:([:-])(\d+))?$/.exec(value);
    if (!match) return false;
    const [, name, line, separator, end] = match;
    return (/\.[A-Za-z\d_-]{1,16}$/.test(name) || KNOWN_FILE_BASENAMES.has(name.toLowerCase()))
        && Number.isSafeInteger(Number(line)) && Number(line) > 0
        && (!end || (Number.isSafeInteger(Number(end)) && Number(end) > 0))
        && (separator !== '-' || Number(end) >= Number(line));
};

export const localFileUrl = (value: string): URL | null => {
    let parsed: URL;
    try {
        parsed = new URL(value.trim());
    } catch {
        return null;
    }

    if (parsed.protocol !== 'file:' || (parsed.hostname && parsed.hostname !== 'localhost')) {
        return null;
    }

    return parsed.pathname.startsWith('/') ? parsed : null;
};

export const localPathFromFileUrl = (value: string): string | null => {
    const url = localFileUrl(value);
    if (!url) return null;
    try {
        return decodeURIComponent(url.pathname).replace(/^\/(?=[A-Za-z]:\/)/, '');
    } catch {
        return null;
    }
};

export const trimPathCandidate = (value: string): string => {
    let next = (value || '').trim();
    if (!next) {
        return '';
    }

    if ((next.startsWith('`') && next.endsWith('`')) || (next.startsWith('"') && next.endsWith('"')) || (next.startsWith("'") && next.endsWith("'"))) {
        next = next.slice(1, -1).trim();
    }

    next = next.replace(/[.,;!?]+$/g, '');

    if (!next.endsWith(')') && !next.endsWith(']')) return next;

    let parentheses = 0;
    let brackets = 0;
    for (const character of next) {
        switch (character) {
            case '(': parentheses += 1; break;
            case ')': parentheses -= 1; break;
            case '[': brackets += 1; break;
            case ']': brackets -= 1; break;
        }
    }
    let end = next.length;
    while (end > 0) {
        if (next[end - 1] === ')' && parentheses < 0) parentheses += 1;
        else if (next[end - 1] === ']' && brackets < 0) brackets += 1;
        else break;
        end -= 1;
    }
    return next.slice(0, end);
};

const stripTrailingReference = (value: string): string => {
    let next = trimPathCandidate(value);
    if (!next) {
        return '';
    }

    const semicolonIndex = next.indexOf(';');
    if (semicolonIndex >= 0) {
        next = next.slice(0, semicolonIndex);
    }

    next = next.replace(/#.*$/, '');

    const extensionSuffixMatch = next.match(/^(.*\.[A-Za-z0-9_-]{1,16}):.*$/);
    if (extensionSuffixMatch) {
        next = extensionSuffixMatch[1] ?? next;
    }

    const basenameSuffixMatch = KNOWN_BASENAME_PATTERN.length > 0
        ? next.match(new RegExp(`^(.*(?:/|^)(${KNOWN_BASENAME_PATTERN})):.*$`, 'i'))
        : null;
    if (basenameSuffixMatch) {
        next = basenameSuffixMatch[1] ?? next;
    }

    return trimPathCandidate(next);
};

export const parseFileReference = (value: string): ParsedFileReference | null => {
    const trimmed = trimPathCandidate(value);
    if (!trimmed) {
        return null;
    }

    const semicolonIndex = trimmed.indexOf(';');
    const withoutSemicolonSuffix = semicolonIndex >= 0
        ? trimPathCandidate(trimmed.slice(0, semicolonIndex))
        : trimmed;
    if (!withoutSemicolonSuffix) {
        return null;
    }

    const rangeMatch = withoutSemicolonSuffix.match(/^(.*?):(\d+)-(\d+)$/)
        ?? withoutSemicolonSuffix.match(/^(.*)#L(\d+)-L?(\d+)$/i);
    if (rangeMatch) {
        const path = stripTrailingReference(rangeMatch[1] ?? '');
        const line = Number.parseInt(rangeMatch[2] ?? '', 10);
        const endLine = Number.parseInt(rangeMatch[3] ?? '', 10);
        if (!path || !Number.isFinite(line) || !Number.isFinite(endLine) || endLine < line) {
            return null;
        }

        return { path, line, endLine };
    }

    const hashMatch = withoutSemicolonSuffix.match(/^(.*)#L(\d+)(?:C(\d+))?$/i);
    if (hashMatch) {
        const path = stripTrailingReference(hashMatch[1] ?? '');
        const line = Number.parseInt(hashMatch[2] ?? '', 10);
        const column = hashMatch[3] ? Number.parseInt(hashMatch[3], 10) : undefined;
        if (!path || !Number.isFinite(line)) {
            return null;
        }

        return {
            path,
            line,
            column: Number.isFinite(column ?? Number.NaN) ? column : undefined,
        };
    }

    const colonMatch = withoutSemicolonSuffix.match(/^(.*?):(\d+)(?::(\d+))?$/);
    if (colonMatch) {
        const path = stripTrailingReference(colonMatch[1] ?? '');
        const line = Number.parseInt(colonMatch[2] ?? '', 10);
        const column = colonMatch[3] ? Number.parseInt(colonMatch[3], 10) : undefined;
        if (!path || !Number.isFinite(line)) {
            return null;
        }

        return {
            path,
            line,
            column: Number.isFinite(column ?? Number.NaN) ? column : undefined,
        };
    }

    const pathOnly = stripTrailingReference(withoutSemicolonSuffix);
    if (!pathOnly) {
        return null;
    }

    return { path: pathOnly };
};

export const BLOCK_PATH_TOKEN_RE = /file:\/\/[^\s<>"'`]+|(?:[A-Za-z]:[\\/])?[\w.\-/@+]*[\w\-/@+]\.[A-Za-z0-9]{1,8}(?::\d+(?:-\d+|:\d+)?|#L\d+(?:C\d+|-L?\d+)?)?/gi;
