import { z } from 'zod';
import { normalizeParts } from '../message/partUtils';
import type { ChatMessageEntry, FileReportContext, ShellFileReport } from './turns/types';
import type { JsonValue, Part, ToolPart } from '@/lib/opencode/model';
import { SHELL_FILE_REPORT } from '@/lib/opencode/tools';
import { readBackgroundShellID } from '@/lib/opencode/background-shell';
import { isRecord } from '@/lib/utils';

const baseline = z.object({ baselineID: z.string(), status: z.string() });
const baselineID = (file: JsonValue) => baseline.safeParse(file).data?.baselineID;
const jobIDSchema = z.string().optional().catch(undefined);
const noFiles: JsonValue[] = [];
const shellReport = (files: JsonValue | undefined, truncated: JsonValue | undefined): ShellFileReport => ({
    files: Array.isArray(files) && files.length ? files : noFiles,
    truncated: truncated === true,
});

export const completedFileReports = (messages: readonly ChatMessageEntry[]): FileReportContext | undefined => {
    const jobs = new Map<string, ShellFileReport>();
    const manual = new Set<string>();
    const rememberJob = (id: JsonValue | undefined, files: JsonValue | undefined, truncated: JsonValue | undefined, seconds?: JsonValue) => {
        const report = shellReport(files, truncated);
        if (typeof seconds === 'number' && seconds >= 0) report.durationMs = Math.round(seconds * 1000);
        if (!report.files.length && !report.truncated && report.durationMs === undefined) return;
        const job = jobIDSchema.parse(id);
        if (job !== undefined) jobs.set(job, report);
    };
    for (const { info, parts } of messages) {
        if (info.role === 'synthetic' && info.metadata) {
            const { source, shellID, jobID, files, shellFiles, shellFilesTruncated } = info.metadata;
            if (source === 'shell') rememberJob(shellID, files, shellFilesTruncated);
            if (source === 'codemode') rememberJob(jobID, shellFiles, shellFilesTruncated);
        }
        if (info.role !== 'assistant') continue;
        for (const part of parts) {
            if (part?.type !== 'tool' || part.state.status !== 'completed') continue;
            if (part.tool === 'cancel' || part.tool === 'wait') {
                const reports = part.tool === 'cancel' ? part.state.metadata?.cancelledShellReports : part.state.metadata?.shellReports;
                if (Array.isArray(reports)) for (const report of reports) {
                    if (isRecord(report) && !Array.isArray(report)) rememberJob(report.jobID, report.files, report.shellFilesTruncated, report.wallTimeSeconds);
                }
            }
            if (part.tool !== 'post_patch') continue;
            const files = part.state.metadata?.files;
            if (!Array.isArray(files)) continue;
            for (const file of files) {
                const id = baselineID(file);
                if (id) manual.add(id);
            }
        }
    }
    return jobs.size || manual.size ? { jobs, manual } : undefined;
};

const reportOwner = (part: Part): part is ToolPart =>
    part.type === 'tool' && (part.tool === 'shell' || part.tool === 'execute');

const reportFor = (part: ToolPart, reports?: FileReportContext) => {
    if (part.state.status !== 'completed' && part.state.status !== 'error') return;
    const metadata = part.state.metadata;
    const job = jobIDSchema.parse(metadata?.jobID ?? (part.tool === 'shell' ? metadata?.shellID : readBackgroundShellID(part)));
    const saved = job !== undefined ? reports?.jobs.get(job) : undefined;
    const files = (part.tool === 'shell' ? metadata?.files : metadata?.shellFiles)
        ?? (part.tool === 'shell' && part.state.status === 'error' ? metadata?.shellFiles : undefined);
    return { job, saved, end: part.state.time.end, report: saved ?? shellReport(files, metadata?.shellFilesTruncated) };
};

const relevantReports = (message: ChatMessageEntry, reports?: FileReportContext) => {
    if (!reports || message.info.role !== 'assistant') return;
    if (!message.info.time.completed) return reports;
    const jobs = new Map<string, ShellFileReport>();
    const manual = new Set<string>();
    for (const part of message.parts) {
        if (!part || !reportOwner(part)) continue;
        const entry = reportFor(part, reports);
        if (!entry) return reports;
        if (entry.job !== undefined && entry.saved) jobs.set(entry.job, entry.saved);
        if (!reports.manual.size) continue;
        for (const file of entry.report.files) {
            const id = baselineID(file);
            if (id && reports.manual.has(id)) manual.add(id);
        }
    }
    return jobs.size || manual.size ? { jobs, manual } : undefined;
};

const sameReports = (a?: FileReportContext, b?: FileReportContext) => a === b || Boolean(a && b &&
    a.jobs.size === b.jobs.size && a.manual.size === b.manual.size &&
    [...a.jobs].every(([id, report]) => {
        const other = b.jobs.get(id);
        return other?.files === report.files && other.truncated === report.truncated && other.durationMs === report.durationMs;
    }) && [...a.manual].every((id) => b.manual.has(id)));

const normalizedMessageBySource = new WeakMap<ChatMessageEntry, ChatMessageEntry>();

export const getNormalizedMessageForDisplay = (message: ChatMessageEntry, completions = message.fileReports): ChatMessageEntry => {
    const reports = relevantReports(message, completions);
    const cached = normalizedMessageBySource.get(message);
    if (cached && sameReports(cached.fileReports, reports)) return cached;
    const parts: Part[] = [];
    for (const part of normalizeParts(message.parts)) {
        if (part.type === 'tool' && part.tool === SHELL_FILE_REPORT) continue;
        parts.push(part);
        if (!reportOwner(part)) continue;
        const entry = reportFor(part, reports);
        if (!entry) continue;
        const { report, end } = entry;
        if (report.durationMs !== undefined && part.state.status === 'completed' && part.state.metadata?.shellDurationMs !== report.durationMs) {
            parts[parts.length - 1] = { ...part, state: { ...part.state, metadata: { ...part.state.metadata, shellDurationMs: report.durationMs } } };
        }
        const files = !reports?.manual.size ? report.files : report.files.filter((file) => {
            const id = baselineID(file);
            return !id || !reports.manual.has(id);
        });
        if (!files.length && !report.truncated) continue;
        const id = `shell-files:${part.id}`;
        const metadata = { files, ...(report.truncated && { shellFilesTruncated: true }) };
        parts.push({ id, type: 'tool', tool: SHELL_FILE_REPORT, callID: id, sessionID: part.sessionID, messageID: part.messageID,
            state: { status: 'completed', time: { start: end, end }, input: {}, output: '', metadata } });
    }
    const sameParts = parts.length === message.parts.length && parts.every((part, i) => part === message.parts[i]);
    const normalized = sameParts && reports === message.fileReports ? message : { ...message, parts: sameParts ? message.parts : parts, fileReports: reports };
    normalizedMessageBySource.set(message, normalized);
    if (normalized !== message) normalizedMessageBySource.set(normalized, normalized);
    return normalized;
};
