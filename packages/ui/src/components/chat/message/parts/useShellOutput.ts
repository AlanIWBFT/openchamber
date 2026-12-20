import React from 'react';
import { opencodeClient } from '@/lib/opencode/client';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { afterDelay } from '@/lib/timing/afterDelay';

const POLL_INTERVAL_MS = 1_000;
const MAX_POLL_INTERVAL_MS = 4_000;
const MAX_OUTPUT_CHARS = 256 * 1024;

export const keepTail = (text: string): string => {
    if (text.length <= MAX_OUTPUT_CHARS) return text;
    const cut = text.slice(text.length - MAX_OUTPUT_CHARS);
    const lineStart = cut.indexOf('\n');
    return lineStart === -1 ? cut : cut.slice(lineStart + 1);
};

type Listener = (text: string) => void;
type Stream = { output?: string; listeners: Set<Listener>; cancel?: () => void };
const streams = new Map<string, Stream>();

const startReading = (shellID: string, directory: string, stream: Stream) => {
    let cursor: number | undefined;
    let delay = POLL_INTERVAL_MS;

    const publish = (text: string) => {
        stream.output = keepTail((stream.output ?? '') + text);
        for (const listener of stream.listeners) listener(stream.output);
    };

    const read = async () => {
        try {
            const page = await opencodeClient.readShellOutput(shellID, directory, cursor);
            if (!stream.listeners.size) return;
            const first = cursor === undefined;
            cursor = page.cursor;
            let text = page.output;
            if (first && page.skipped) {
                const lineStart = text.indexOf('\n');
                text = lineStart === -1 ? '' : text.slice(lineStart + 1);
            }
            if (first || text) publish(text);
            delay = first || text ? POLL_INTERVAL_MS : Math.min(delay * 2, MAX_POLL_INTERVAL_MS);
        } catch {
            if (stream.output === undefined) publish('');
            delay = Math.min(delay * 2, MAX_POLL_INTERVAL_MS);
        }
        if (stream.listeners.size) stream.cancel = afterDelay(delay, read);
    };
    void read();
};

export const useShellOutput = (shellID: string, directory: string | undefined, enabled: boolean): string => {
    const [output, setOutput] = React.useState('');
    const runtime = getRuntimeKey();
    React.useEffect(() => {
        if (!enabled || !directory) return;
        const key = JSON.stringify([runtime, directory, shellID]);
        const stream: Stream = streams.get(key) ?? { listeners: new Set() };
        stream.listeners.add(setOutput);
        setOutput(stream.output ?? '');
        if (stream.listeners.size === 1) {
            streams.set(key, stream);
            startReading(shellID, directory, stream);
        }

        return () => {
            stream.listeners.delete(setOutput);
            if (stream.listeners.size) return;
            stream.cancel?.();
            streams.delete(key);
        };
    }, [directory, enabled, runtime, shellID]);

    return output;
};
