import { z } from 'zod';
import { getRelativeFilePath, isAbsoluteFilePath, normalizeFilePath, toAbsoluteFilePath } from '@/lib/path-utils';
import { isExecuteTool, isFileChangeTool, isPatchReport, isPatchTool, SHELL_FILE_REPORT } from '@/lib/opencode/tools';
import type { ChatMessageEntry } from './types';

const patchTextSchema = z.string().regex(/\S/);
const patchSchema = z.union([patchTextSchema, z.object({ patch: patchTextSchema }).transform((value) => value.patch)]);
const optionalText = z.string().trim().min(1).optional().catch(undefined);
const optionalCount = z.number().int().nonnegative().optional().catch(undefined);
const fileSchema = z.object({
    file: optionalText,
    openPath: z.string().nullable().optional(),
    snapshotFile: z.string().optional(),
    filePath: optionalText,
    relativePath: optionalText,
    movePath: optionalText,
    type: optionalText,
    status: optionalText,
    patch: patchSchema.optional().catch(undefined),
    diff: patchSchema.optional().catch(undefined),
    additions: optionalCount,
    deletions: optionalCount,
});
const metadataSchema = z.object({
    shellFilesTruncated: z.boolean().optional().catch(undefined),
    files: z.array(fileSchema.nullable().catch(null)).optional().catch(undefined),
    filediff: fileSchema.optional().catch(undefined),
    patch: patchSchema.optional().catch(undefined),
    diff: patchSchema.optional().catch(undefined),
});
const inputSchema = z.object({
    path: optionalText,
    filePath: optionalText,
    file_path: optionalText,
});

interface TurnFileChange {
    path: string;
    openPath?: string;
    snapshotFile?: string;
    inTurnDiff?: false;
    additions?: number;
    deletions?: number;
}

export interface LiveActivitySummary {
    uncompared: number;
    files: number;
    changedFiles: TurnFileChange[];
    additions: number;
    deletions: number;
    hasCompleteDiff: boolean;
}

function countPatch(patch: string | undefined): { additions: number; deletions: number } | undefined {
    if (!patch) return undefined;
    let additions = 0;
    let deletions = 0;
    let hasHunk = false;
    let oldRemaining = 0;
    let newRemaining = 0;
    // external: https://git-scm.com/docs/diff-format Count added and deleted hunk lines, including source lines beginning with ++ or --.
    for (const line of patch.split('\n')) {
        const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
        if (hunk) {
            if (oldRemaining !== 0 || newRemaining !== 0) return undefined;
            hasHunk = true;
            oldRemaining = Number(hunk[2] ?? 1);
            newRemaining = Number(hunk[4] ?? 1);
        } else if (oldRemaining > 0 || newRemaining > 0) {
            if (line.startsWith('+') && newRemaining > 0) {
                additions++;
                newRemaining--;
            } else if (line.startsWith('-') && oldRemaining > 0) {
                deletions++;
                oldRemaining--;
            } else if (line.startsWith(' ') && oldRemaining > 0 && newRemaining > 0) {
                oldRemaining--;
                newRemaining--;
            } else if (!line.startsWith('\\ No newline')) {
                return undefined;
            }
        }
    }
    return hasHunk && oldRemaining === 0 && newRemaining === 0 ? { additions, deletions } : undefined;
}

interface FileChangeRecord {
    path: string;
    openPath?: string;
    snapshotFile?: string;
    inTurnDiff: boolean;
    additions: number;
    deletions: number;
    complete: boolean;
}

export function summarizeLiveActivity(messages: readonly ChatMessageEntry[]): LiveActivitySummary {
    const summary: LiveActivitySummary = {
        files: 0, uncompared: 0, changedFiles: [], additions: 0, deletions: 0, hasCompleteDiff: true,
    };
    const changedFiles = new Map<string, FileChangeRecord>();
    const uncompared = new Set<string>();
    const seenCalls = new Set<string>();
    for (const message of messages) {
        const cwd = '';
        const root = '';
        const canonicalPath = (path: string) => {
            const absolute = normalizeFilePath(cwd ? toAbsoluteFilePath(cwd, path) : path);
            if (/^[A-Za-z]:\//.test(absolute)) {
                return toAbsoluteFilePath(absolute.slice(0, 3), absolute.slice(3));
            }
            if (absolute.startsWith('//')) {
                const [server, share, ...parts] = absolute.slice(2).split('/');
                return toAbsoluteFilePath(`//${server}/${share}`, parts.join('/'));
            }
            return absolute.startsWith('/') ? toAbsoluteFilePath('/', absolute.slice(1)) : absolute;
        };
        // external: https://learn.microsoft.com/en-us/windows/win32/fileio/naming-a-file#naming-conventions Windows drive and UNC paths compare case-insensitively.
        const keyOf = (canonical: string) => /^([A-Za-z]:\/|\/\/)/.test(canonical) ? canonical.toLowerCase() : canonical;
        for (const part of message.parts) {
            if (part.type !== 'tool') continue;
            const callKey = `${message.info.id}:${part.callID || part.id}`;
            if (seenCalls.has(callKey)) continue;
            seenCalls.add(callKey);
            const state = part.state;
            const tool = part.tool;
            const script = isExecuteTool(tool);
            if (state.status !== 'completed' && !(script && state.status === 'error')) continue;
            if (!script && !isFileChangeTool(tool)) continue;
            const metadata = metadataSchema.safeParse(state.metadata).data;

            const input = inputSchema.safeParse(state.input).data;
            if (tool === SHELL_FILE_REPORT && metadata?.shellFilesTruncated) summary.hasCompleteDiff = false;
            if (metadata?.files?.some((file) => file === null)) summary.hasCompleteDiff = false;
            const entries = metadata?.files?.filter((file) => file !== null);
            if ((script || isPatchReport(tool)) && !entries?.length) continue;
            const files = entries?.length ? entries : [metadata?.filediff ?? {}];
            let callAdditions = 0;
            let callDeletions = 0;
            const callRecords: FileChangeRecord[] = [];
            const unstattedRecords: FileChangeRecord[] = [];
            const callPaths = new Set<string>();
            for (const file of files) {
                const originalPath = file.file ?? file.filePath ?? file.relativePath
                    ?? (isPatchTool(tool) ? undefined : input?.path ?? input?.filePath ?? input?.file_path);
                const path = file.movePath ?? originalPath;
                if (!path) {
                    summary.hasCompleteDiff = false;
                    continue;
                }
                const canonical = canonicalPath(path);
                const key = keyOf(file.openPath ? canonicalPath(file.openPath) : canonical);
                if (isPatchReport(tool) && !file.status) {
                    uncompared.add(key);
                    continue;
                }
                if (callPaths.has(key) && tool !== SHELL_FILE_REPORT && !script) continue;
                callPaths.add(key);
                const stats = countPatch(file.patch ?? file.diff)
                    ?? (file.additions !== undefined && file.deletions !== undefined
                        ? { additions: file.additions, deletions: file.deletions } : undefined);
                const isAddOrDelete = file.type === 'add' || file.type === 'delete'
                    || file.status === 'added' || file.status === 'deleted';
                if (stats && stats.additions === 0 && stats.deletions === 0
                    && !file.movePath && !isAddOrDelete) continue;
                let record = changedFiles.get(key);
                if (file.movePath && originalPath) {
                    const previousKey = keyOf(canonicalPath(originalPath));
                    const previous = previousKey === key ? undefined : changedFiles.get(previousKey);
                    if (previous) {
                        changedFiles.delete(previousKey);
                        if (record) {
                            record.additions += previous.additions;
                            record.deletions += previous.deletions;
                            record.complete &&= previous.complete;
                        } else {
                            record = previous;
                        }
                    }
                }
                if (!record) {
                    record = { path: getRelativeFilePath(canonical, root), additions: 0, deletions: 0, complete: true, inTurnDiff: false };
                } else if (file.movePath) {
                    record.path = getRelativeFilePath(canonical, root);
                    record.openPath = undefined;
                    record.snapshotFile = undefined;
                }
                if (file.openPath != null) {
                    record.openPath = file.openPath;
                    record.snapshotFile = file.snapshotFile;
                }
                record.inTurnDiff ||= file.openPath !== null && (!isPatchReport(tool) || Boolean(file.openPath) || isAbsoluteFilePath(path));
                changedFiles.set(key, record);
                callRecords.push(record);
                if (!stats) {
                    unstattedRecords.push(record);
                } else {
                    record.additions += stats.additions;
                    record.deletions += stats.deletions;
                    callAdditions += stats.additions;
                    callDeletions += stats.deletions;
                }
            }
            if (unstattedRecords.length > 0) {
                const fallback = countPatch(metadata?.patch ?? metadata?.diff);
                if (fallback) {
                    callAdditions = fallback.additions;
                    callDeletions = fallback.deletions;
                    if (callRecords.length === 1) {
                        callRecords[0].additions += fallback.additions;
                        callRecords[0].deletions += fallback.deletions;
                    } else {
                        for (const record of unstattedRecords) record.complete = false;
                    }
                } else {
                    summary.hasCompleteDiff = false;
                    for (const record of unstattedRecords) record.complete = false;
                }
            }
            summary.additions += callAdditions;
            summary.deletions += callDeletions;
        }
    }
    summary.files = changedFiles.size;
    summary.uncompared = uncompared.size;
    summary.changedFiles = Array.from(changedFiles.values(), (record) => ({
        path: record.path,
        ...(record.openPath && { openPath: record.openPath }),
        ...(record.snapshotFile && { snapshotFile: record.snapshotFile }),
        ...(record.complete && { additions: record.additions, deletions: record.deletions }),
        ...(!record.inTurnDiff && { inTurnDiff: false as const }),
    }));
    return summary;
}
