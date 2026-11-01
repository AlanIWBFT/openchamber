import { expect, spyOn, test } from 'bun:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Message, TextPart } from '@/lib/opencode/model';
import { installDom } from './engine/native/testing/dom';

test('a user shell row below a streaming reply leaves its text subscribed to new parts', async () => {
    const dom = installDom();
    const { ParityProviders } = await import('./engine/native/testing/ParityProviders');
    const { default: MessageList } = await import('./MessageList');
    const { useColumnMessages } = await import('./column/useColumnMessages');
    const { getSyncChildStores } = await import('@/sync/sync-refs');
    const { useStreamingStore, updateStreamingState } = await import('@/sync/streaming');
    const saved = useStreamingStore.getState();
    const geometry = spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, 720, 600));
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const sessionID = 'shell-during-reply';
    const directory = '/project';
    const prompt: Message = { id: 'prompt', sessionID, role: 'user', time: { created: 1 } };
    const reply: Message = { id: 'reply', sessionID, role: 'assistant', agent: 'build', providerID: 'provider', modelID: 'model', time: { created: 2 } };
    const shell: Message = { id: 'shell', sessionID, role: 'shell', shellID: 'sh_1', command: 'pwd', status: 'running', time: { created: 3 } };
    const text = (messageID: string, value: string): TextPart => ({ id: `${messageID}-text`, type: 'text', messageID, sessionID, text: value });
    function Column() {
        const data = useColumnMessages({ active: true, currentSessionId: sessionID, currentSessionKey: sessionID, effectiveSessionDirectory: directory });
        return <MessageList sessionKey={sessionID} directory={directory} messages={data.sessionMessages} sessionIsWorking
            activeStreamingMessageId={data.streamingMessageId} activeStreamingPhase={data.activeStreamingPhase} isLoadingOlder={false} />;
    }
    try {
        await act(async () => root.render(<ParityProviders sessionId={sessionID} directory={directory}><Column /></ParityProviders>));
        const store = getSyncChildStores().getChild(directory);
        if (!store) throw new Error('Expected mounted directory store');
        await act(async () => {
            store.setState({ session_status: { [sessionID]: { type: 'busy' } }, message: { [sessionID]: [prompt, reply] },
                part: { prompt: [text('prompt', 'Question')], reply: [text('reply', 'First')] } });
            updateStreamingState(store.getState());
        });
        await act(async () => {
            store.setState({ message: { [sessionID]: [prompt, reply, shell] } });
            updateStreamingState(store.getState());
        });
        const append = async (value: string) => {
            await act(async () => store.setState(({ part }) => ({ part: { ...part, reply: [text('reply', value)] } })));
            expect(host.textContent).toContain(value);
            expect(host.textContent.indexOf('pwd')).toBeGreaterThan(host.textContent.indexOf(value));
        };
        await append('First and second');
        await act(async () => {
            const result: Message = { id: 'result', sessionID, role: 'synthetic', time: { created: 5 }, text: '/project',
                metadata: { source: 'shell', shellID: shell.shellID, state: 'completed', exit: 0 } };
            store.setState({ message: { [sessionID]: [prompt, reply, { ...shell, status: 'exited', exit: 0, time: { created: 3, completed: 4 } }, result] } });
            updateStreamingState(store.getState());
        });
        await append('First and second after exit');
    } finally {
        await act(async () => root.unmount());
        useStreamingStore.setState(saved);
        geometry.mockRestore();
        await dom.restore();
    }
});
