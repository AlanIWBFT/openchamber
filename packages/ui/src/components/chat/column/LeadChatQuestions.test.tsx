import { expect, spyOn, test } from 'bun:test';
import React, { act } from 'react';
import type { Message, Session, TextPart } from '@/lib/opencode/model';
import { installDom } from '../engine/native/testing/dom';

test('a background decision shares its draft with Overview, retries once and replays at the step after digest cleanup', async () => {
  const dom = installDom((input) => String(input instanceof Request ? input.url : input).includes('/api/openchamber/control')
    ? Promise.resolve(Response.json({ answered: [] })) : new Promise<Response>(() => {}));
  const { createRoot } = await import('react-dom/client');
  const { ParityProviders } = await import('../engine/native/testing/ParityProviders');
  const { default: MessageList } = await import('../MessageList');
  const { useColumnMessages } = await import('./useColumnMessages');
  const { LeadContextPanel, LeadDigestRow } = await import('./LeadDigestRow');
  const { getSyncChildStores } = await import('@/sync/sync-refs');
  const { useSessionUIStore } = await import('@/sync/session-ui-store');
  const { useProjectsStore } = await import('@/stores/useProjectsStore');
  const { opencodeClient } = await import('@/lib/opencode/client');
  const { loadMarkdownRendererModule } = await import('../markdownRendererLoader');
  await loadMarkdownRendererModule();
  const geometry = spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return new DOMRect(0, 0, 720, this.hasAttribute('data-transcript') ? 960 : 48);
  });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get() { return this.getBoundingClientRect().height; } });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const sessionID = 'decision';
  const directory = '/project';
  const wake: Message = { id: 'wake', sessionID, role: 'synthetic', text: 'Wake', time: { created: 1 }, metadata: { source: 'openchamber-session' } };
  const step: Message = { id: 'step', sessionID, role: 'assistant', agent: 'lead', providerID: 'p', modelID: 'm', finish: 'tool-calls', time: { created: 2, completed: 3 } };
  const user: Message = { id: 'user', sessionID, role: 'user', time: { created: 5 } };
  const later: Message = { ...step, id: 'later', finish: 'stop', time: { created: 6, completed: 7 } };
  const messages = [wake, step, user, later];
  const text = (messageID: string, value: string): TextPart => ({ id: `${messageID}-text`, type: 'text', messageID, sessionID, text: value });
  const options = [{ label: 'List', effect: 'One row per item' }, { label: 'Grid', effect: 'Two columns' }];
  const first = { id: 'a', title: 'Layout', about: 'A **mobile** dashboard.', question: 'Which layout?', at: 2, options, messageId: 'step' };
  const second = { ...first, id: 'b', title: 'Default', question: 'Which default?' };
  const other = { ...first, id: 'c', title: 'Separate', at: 6, messageId: 'later', recommended: 'List' };
  const session = (questions: typeof first[], answered: string[] = []): Session => ({
    id: sessionID, directory, title: 'Lead', projectID: 'test', cost: 0, time: { created: 1, updated: 7 },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    metadata: { openchamber: { lead: { at: 1, answered, digest: { questions, news: [], suggestions: [], updatedAt: 6 } } } },
  });
  let fail!: (error: Error) => void;
  const failure = new Promise<void>((_, reject) => { fail = reject; });
  const resume = spyOn(opencodeClient, 'resumeWithSyntheticInput').mockImplementationOnce(() => failure).mockResolvedValue(undefined);
  const saved = useSessionUIStore.getState();
  const projects = useProjectsStore.getState().projects;
  function Column() {
    const data = useColumnMessages({ active: true, currentSessionId: sessionID, currentSessionKey: sessionID, effectiveSessionDirectory: directory });
    return <>
      <LeadDigestRow sessionId={sessionID} directory={directory} />
      <main><MessageList sessionKey={sessionID} directory={directory} messages={data.sessionMessages} sessionIsWorking={false}
        activeStreamingMessageId={data.streamingMessageId} activeStreamingPhase={data.activeStreamingPhase} isLoadingOlder={false} /></main>
      <aside><LeadContextPanel directory={directory} /></aside>
    </>;
  }
  const render = (key: string) => act(async () => root.render(<ParityProviders sessionId={sessionID} directory={directory}><Column key={key} /></ParityProviders>));
  const card = (id: string, place = 'main') => host.querySelector<HTMLElement>(`${place} [data-lead-question="${id}"]`)!;
  const button = (where: Element, label: string) => [...where.querySelectorAll('button')].find((node) => node.textContent === label)!;
  const option = (where: Element, label: string) => where.querySelector<HTMLButtonElement>(`button[aria-pressed][aria-label="${label}"]`)!;
  const stepSend = (where: Element) => button(where.closest('ul')!.parentElement!, 'Send');
  const write = (where: Element, value: string) => act(async () => {
    const input = where.querySelector('textarea')!;
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const badge = () => host.querySelector('[data-lead-digest] [aria-hidden="true"]')?.textContent;
  try {
    useProjectsStore.setState({ projects: [{ id: 'test', path: directory }] });
    await render('original');
    const store = getSyncChildStores().getChild(directory)!;
    const questions = [first, second, other];
    const composer = document.createElement('input');
    host.before(composer);
    composer.focus();
    await act(async () => store.setState({
      session: [session(questions)], message: { [sessionID]: messages },
      part: { step: [text('step', 'Private work')], user: [text('user', 'Continue')], later: [text('later', 'Later reply')] },
    }));
    const chat = host.querySelector('main')!;
    await act(async () => useSessionUIStore.setState({ currentSessionId: sessionID, currentSessionDirectory: directory }));
    expect(useSessionUIStore.getState().currentSessionId).toBe(sessionID);
    expect(document.activeElement).toBe(composer);
    expect(chat.textContent).not.toContain('Private work');
    expect([...chat.querySelectorAll('[data-lead-question]')].map((node) => node.getAttribute('data-lead-question'))).toEqual(['a', 'b', 'c']);
    expect(chat.textContent.indexOf('Layout')).toBeLessThan(chat.textContent.indexOf('Continue'));
    expect(badge()).toBe('3');
    expect(card('a').querySelector('strong')?.textContent).toBe('Layout');
    for (const value of ['A mobile dashboard.', 'Which layout?', 'One row per item', 'Two columns']) expect(card('a').textContent).toContain(value);
    expect(card('a').querySelector('[aria-expanded]')).toBeNull();
    expect(chat.querySelector('[data-oc-ui-block], [data-waiting-page]')).toBeNull();
    expect(card('c').textContent).toContain('List (Recommended)');
    expect(stepSend(card('a')).disabled).toBe(true);
    expect(stepSend(card('a'))).toBe(stepSend(card('b')));
    expect(stepSend(card('c')).disabled).toBe(true);
    await act(async () => option(card('a'), 'Grid').click());
    expect(stepSend(card('a')).disabled).toBe(false);
    expect(option(card('a'), 'Grid').getAttribute('aria-pressed')).toBe('true');
    await act(async () => option(card('a'), 'List').click());
    expect(option(card('a'), 'Grid').getAttribute('aria-pressed')).toBe('false');
    expect(option(card('a'), 'List').getAttribute('aria-pressed')).toBe('true');
    expect(card('a', 'aside').dataset.leadQuestionState).toBe('staged');
    await act(async () => button(card('a', 'aside'), 'Change').click());
    expect(option(card('a'), 'List').getAttribute('aria-pressed')).toBe('true');
    expect(button(card('a', 'aside'), 'List').getAttribute('aria-pressed')).toBe('true');
    await act(async () => button(card('a'), 'Add a note').click());
    expect(card('a').querySelectorAll('textarea')).toHaveLength(1);
    await write(card('a'), 'For mobile');
    expect(card('a', 'aside').querySelector('textarea')?.value).toBe('For mobile');
    await act(async () => host.querySelector<HTMLButtonElement>('[data-lead-activity]')!.click());
    expect(chat.querySelector('[data-lead-question]')).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-lead-chat]')!.click());
    expect(card('a').querySelector('textarea')?.value).toBe('For mobile');
    expect(option(card('a'), 'List').getAttribute('aria-pressed')).toBe('true');
    await act(async () => option(card('b'), 'Grid').click());
    expect(resume).not.toHaveBeenCalled();
    await act(async () => button(card('c', 'aside'), 'Grid').click());
    expect(resume).not.toHaveBeenCalled();
    expect(option(card('c'), 'Grid').getAttribute('aria-pressed')).toBe('true');
    const overviewSend = button(host.querySelector('aside')!, 'Send');
    await act(async () => {
      stepSend(card('b')).click();
      overviewSend.click();
    });
    expect(resume).toHaveBeenCalledTimes(1);
    expect(stepSend(card('b')).disabled).toBe(true);
    expect(stepSend(card('b')).getAttribute('aria-busy')).toBe('true');
    expect(stepSend(card('c')).disabled).toBe(true);
    expect(stepSend(card('c')).getAttribute('aria-busy')).toBe('false');
    expect(option(card('c'), 'Grid').disabled).toBe(true);
    expect(resume.mock.calls[0]![0].metadata.openchamberLeadAnswer).toMatchObject({
      answers: [{ id: 'a', answer: 'List', note: 'For mobile', card: { messageId: 'step' } }, { id: 'b', answer: 'Grid' }], suggestions: [],
    });
    await act(async () => store.setState({ session: [session(questions, ['a@2', 'b@2'])] }));
    await act(async () => fail(new Error('Not admitted')));
    await act(async () => store.setState({ session: [session(questions)] }));
    expect(card('a').querySelector('textarea')?.value).toBe('For mobile');
    expect(option(card('a'), 'List').getAttribute('aria-pressed')).toBe('true');
    await act(async () => stepSend(card('a')).click());
    expect(resume).toHaveBeenCalledTimes(2);
    const sent = resume.mock.calls[1]![0];
    expect(sent.metadata).toEqual(resume.mock.calls[0]![0].metadata);
    expect(badge()).toBe('1');
    expect(option(card('c'), 'Grid').getAttribute('aria-pressed')).toBe('true');
    expect(card('a').dataset.leadQuestionState).toBe('sent');
    expect(card('a').querySelector('[aria-expanded="false"]')?.textContent).toContain('List');
    expect(card('b').querySelector('[aria-expanded="false"]')?.textContent).toContain('Grid');
    const answer: Message = { role: 'synthetic', sessionID, time: { created: 8 }, id: sent.id, text: sent.text, metadata: sent.metadata };
    await act(async () => store.setState({ session: [session([other])], message: { [sessionID]: [...messages, { ...answer, pending: true }] } }));
    expect(chat.querySelectorAll('[data-lead-question-state="sent"]')).toHaveLength(2);
    await act(async () => store.setState({ message: { [sessionID]: [...messages, answer] } }));
    expect(chat.querySelectorAll('[data-notice-row]')).toHaveLength(1);
    await act(async () => button(host.querySelector('aside')!, 'Send').click());
    expect(resume).toHaveBeenCalledTimes(3);
    const last = resume.mock.calls[2]![0];
    expect(last.metadata.openchamberLeadAnswer).toMatchObject({ answers: [{ id: 'c', answer: 'Grid', card: { messageId: 'later' } }] });
    expect(card('c').dataset.leadQuestionState).toBe('sent');
    expect(badge()).toBeUndefined();
    await render('reloaded');
    const replay = host.querySelector('main')!;
    expect(replay.querySelectorAll('[data-lead-question-state="sent"]')).toHaveLength(3);
    expect(replay.querySelectorAll('[data-notice-row]')).toHaveLength(1);
    expect(replay.textContent.indexOf('Layout')).toBeLessThan(replay.textContent.indexOf('Continue'));
    const disclose = (record: HTMLElement) => act(async () => record.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click());
    const checkOptions = async (record: HTMLElement, pick?: string) => {
      expect(record.querySelectorAll('button:not(:disabled), textarea, input')).toHaveLength(1);
      expect(record.querySelector('button[aria-expanded="true"]')).not.toBeNull();
      expect(record.querySelector('[data-waiting-page], [data-oc-ui-block]')).toBeNull();
      const group = record.querySelector('[role="group"]')!;
      const radios = [...group.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')];
      expect(radios).toHaveLength(options.length);
      for (const [index, { label, effect }] of options.entries()) {
        const radio = radios[index]!;
        const row = group.children[index]!;
        expect(radio.disabled).toBe(true);
        expect(row.textContent).toContain(label);
        expect(row.textContent).toContain(effect);
        expect(radio.getAttribute('aria-pressed')).toBe(String(label === pick));
        await act(async () => {
          radio.click();
          radio.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
          row.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        });
        expect(radio.getAttribute('aria-pressed')).toBe(String(label === pick));
      }
    };
    expect(card('a').textContent).toContain('List');
    for (const value of ['Grid', 'For mobile', 'Which layout?']) expect(card('a').textContent).not.toContain(value);
    await disclose(card('a'));
    await checkOptions(card('a'), 'List');
    expect(card('a').textContent.split('Layout')).toHaveLength(2);
    expect([...card('a').querySelectorAll('strong')].map((node) => node.textContent)).toEqual(['Layout', 'mobile']);
    for (const value of ['Which layout?', 'For mobile']) expect(card('a').textContent).toContain(value);
    expect(card('a').querySelector('[data-html-render-status="answered"]')?.textContent).toContain('List');
    expect(card('b').querySelector('[role="group"]')).toBeNull();
    await disclose(card('a'));
    expect(card('a').querySelector('[role="group"]')).toBeNull();
    expect(card('a').textContent).toContain('List');
    await disclose(card('c'));
    await checkOptions(card('c'), 'Grid');
    expect(card('c').textContent).toContain('List (Recommended)');
    expect(resume).toHaveBeenCalledTimes(3);
    // With no user message or published text after the wake, the reply still appears once.
    await act(async () => store.setState({ session: [session([])], message: { [sessionID]: [wake, step, answer] } }));
    expect(replay.querySelectorAll('[data-lead-question-state="sent"]')).toHaveLength(2);
    expect(replay.querySelectorAll('[data-notice-row]')).toHaveLength(1);
    expect(replay.textContent).not.toContain('Private work');
    const followup = { ...first, messageId: 'later', at: 9, question: 'Choose again?' };
    const legacy: Message = { ...answer, id: 'legacy', metadata: { openchamberLeadAnswer: { question: 'Layout', answer: 'List' } } };
    await act(async () => store.setState({ session: [session([followup])], message: { [sessionID]: [wake, step, answer, legacy, later] } }));
    expect(badge()).toBe('1');
    const fresh = replay.querySelector<HTMLElement>('[data-lead-question="a"]:not([data-lead-question-state])')!;
    expect(fresh.textContent).toContain('Choose again?');
    expect(fresh.querySelector('textarea')).toBeNull();
    await act(async () => fresh.querySelector<HTMLButtonElement>('[aria-label="Add a note to Choose again?"]')!.click());
    await write(fresh, '   ');
    expect(stepSend(fresh).disabled).toBe(true);
    await write(fresh, '已回答');
    expect(stepSend(fresh).disabled).toBe(false);
    expect(fresh.querySelectorAll('textarea')).toHaveLength(1);
    expect(resume).toHaveBeenCalledTimes(3);
    await act(async () => button(replay, 'Send').click());
    expect(resume).toHaveBeenCalledTimes(4);
    const only = resume.mock.calls[3]![0];
    expect(only.metadata.openchamberLeadAnswer).toMatchObject({
      answers: [{ id: 'a', at: 9, note: '已回答', card: { messageId: 'later' } }], suggestions: [],
    });
    const note: Message = { ...answer, id: only.id, text: only.text, metadata: only.metadata, time: { created: 10 } };
    await act(async () => store.setState({ session: [session([])], message: { [sessionID]: [wake, step, answer, legacy, later, note] } }));
    await render('note-only');
    const lastRecord = host.querySelectorAll<HTMLElement>('main [data-lead-question="a"]')[1]!;
    expect(lastRecord.querySelector('[aria-expanded="false"]')?.textContent).toContain('已回答');
    const notice = [...host.querySelectorAll('main [data-notice-row]')].find((node) => node.textContent.includes('已回答'));
    expect(notice?.textContent).toBe('You answered “Layout”: 已回答');
    await disclose(lastRecord);
    await checkOptions(lastRecord);
    for (const value of ['Choose again?', '已回答', 'Note only · no option selected']) expect(lastRecord.textContent).toContain(value);
    expect(resume).toHaveBeenCalledTimes(4);

    // A reload can see the provisional marker before the original reply reaches history.
    await act(async () => store.setState({ session: [session([first], ['a@2'])], message: { [sessionID]: [wake, step] } }));
    await render('disconnected');
    expect(option(card('a'), 'List').disabled).toBe(true);
    expect(stepSend(card('a')).disabled).toBe(true);
    expect(badge()).toBeUndefined();
    const identical = { ...first, at: 11, messageId: 'again' };
    const again: Message = { ...later, id: 'again', time: { created: 11, completed: 12 } };
    await act(async () => store.setState({ session: [session([identical])], message: { [sessionID]: [wake, step, again] } }));
    expect(badge()).toBe('1');
    expect(option(card('a'), 'Grid').disabled).toBe(false);
    await act(async () => store.setState({ message: { [sessionID]: [wake, step, answer, again] } }));
    const reopened = host.querySelector<HTMLElement>('main [data-lead-question="a"]:not([data-lead-question-state])')!;
    expect(badge()).toBe('1');
    expect(resume).toHaveBeenCalledTimes(4);
    await act(async () => option(reopened, 'Grid').click());
    expect(resume).toHaveBeenCalledTimes(4);
    await act(async () => option(reopened, 'Grid').dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true })));
    expect(stepSend(reopened).disabled).toBe(true);
    await act(async () => option(reopened, 'Grid').click());
    await act(async () => button(card('a', 'aside'), 'Change').click());
    await act(async () => button(card('a', 'aside'), 'List').click());
    expect(option(reopened, 'List').getAttribute('aria-pressed')).toBe('true');
    expect(resume).toHaveBeenCalledTimes(4);
    await act(async () => option(reopened, 'Grid').click());
    await act(async () => button(reopened, 'Add a note').click());
    await write(reopened, 'Desktop only');
    expect(resume).toHaveBeenCalledTimes(4);
    await act(async () => stepSend(reopened).click());
    expect(resume).toHaveBeenCalledTimes(5);
    expect(resume.mock.calls[4]![0].metadata.openchamberLeadAnswer).toMatchObject({
      answers: [{ id: 'a', at: 11, answer: 'Grid', note: 'Desktop only', card: { messageId: 'again' } }], suggestions: [],
    });
    await act(async () => store.setState({ session: [session([{ ...other, at: 12 }])] }));
    await act(async () => button(card('c', 'aside'), 'List (Recommended)').click());
    expect(resume).toHaveBeenCalledTimes(6);
    expect(resume.mock.calls[5]![0].metadata.openchamberLeadAnswer).toMatchObject({
      answers: [{ id: 'c', at: 12, answer: 'List' }], suggestions: [],
    });

    const pair = (at: number) => [{ ...first, at, question: 'Keep **both** versions?' }, { ...second, at }];
    await act(async () => store.setState({ session: [session(pair(13))], message: { [sessionID]: [wake, step] } }));
    expect([...card('a').querySelectorAll('strong')].map((node) => node.textContent)).toContain('both');
    expect(card('a').textContent).not.toContain('**both**');
    await act(async () => button(card('a', 'aside'), 'List').click());
    await act(async () => button(card('a'), 'Add a note').click());
    const untouched = card('a').querySelector('textarea')!;
    await act(async () => untouched.focus());
    await act(async () => untouched.blur());
    expect(card('a').querySelector('textarea')).toBeNull();
    await act(async () => button(card('b', 'aside'), 'Grid').click());
    expect(resume).toHaveBeenCalledTimes(7);
    expect(resume.mock.calls[6]![0].metadata.openchamberLeadAnswer).toMatchObject({
      answers: [{ id: 'a', at: 13, answer: 'List' }, { id: 'b', at: 13, answer: 'Grid' }], suggestions: [],
    });

    await act(async () => store.setState({ session: [session(pair(14))] }));
    await act(async () => button(card('a'), 'Add a note').click());
    await write(card('a'), 'First draft');
    await act(async () => card('a').querySelector('textarea')!.blur());
    await act(async () => button(card('a', 'aside'), 'Answer with the note only').click());
    expect(card('a', 'aside').dataset.leadQuestionState).toBe('staged');
    const editor = card('a').querySelector('textarea')!;
    await act(async () => editor.focus());
    expect(document.activeElement).toBe(editor);
    await write(card('a'), '');
    expect(card('a').querySelector('textarea')).toBe(editor);
    expect(document.activeElement).toBe(editor);
    expect(stepSend(card('a')).disabled).toBe(true);
    await write(card('a'), 'Rewritten');
    await act(async () => button(card('b', 'aside'), 'Grid').click());
    expect(resume).toHaveBeenCalledTimes(7);
    await act(async () => stepSend(card('a')).click());
    expect(resume).toHaveBeenCalledTimes(8);
    expect(resume.mock.calls[7]![0].metadata.openchamberLeadAnswer).toMatchObject({
      answers: [{ id: 'a', at: 14, note: 'Rewritten' }, { id: 'b', at: 14, answer: 'Grid' }], suggestions: [],
    });

    const title = 'A long title '.repeat(18).trim();
    const longNote = `Only on mobile\n${'Details '.repeat(36)}at the end`;
    const [layout, fallback] = pair(15);
    await act(async () => store.setState({ session: [session([{ ...layout, title }, fallback])] }));
    await act(async () => button(card('a'), 'Add a note').click());
    await write(card('a'), longNote);
    await act(async () => stepSend(card('a')).click());
    expect(resume).toHaveBeenCalledTimes(9);
    const partial = resume.mock.calls[8]![0];
    expect(partial.metadata.openchamberLeadAnswer).toMatchObject({
      answers: [{ id: 'a', at: 15, note: longNote, card: { title } }], suggestions: [],
    });
    const partialReply: Message = { ...answer, id: partial.id, text: partial.text, metadata: partial.metadata, time: { created: 16 } };
    await act(async () => store.setState({ session: [session([fallback])], message: { [sessionID]: [wake, step, partialReply] } }));
    await render('partial');
    const preview = card('a').querySelector('[aria-expanded="false"]')!;
    expect(preview.textContent).toContain('Only on mobile Details');
    expect(preview.textContent).not.toContain('at the end');
    expect(preview.textContent).toContain('…');
    expect(stepSend(card('b')).disabled).toBe(true);
    await act(async () => option(card('b'), 'List').click());
    await disclose(card('a'));
    await checkOptions(card('a'));
    expect([...card('a').querySelectorAll('strong')].map((node) => node.textContent)).toEqual([title, 'mobile', 'both']);
    expect(card('a').textContent).toContain(longNote);
    expect(option(card('b'), 'List').getAttribute('aria-pressed')).toBe('true');
    expect(resume).toHaveBeenCalledTimes(9);
    await act(async () => stepSend(card('b')).click());
    expect(resume).toHaveBeenCalledTimes(10);
    expect(resume.mock.calls[9]![0].metadata.openchamberLeadAnswer).toMatchObject({
      answers: [{ id: 'b', at: 15, answer: 'List' }], suggestions: [],
    });
  } finally {
    await act(async () => root.unmount());
    useSessionUIStore.setState(saved);
    useProjectsStore.setState({ projects });
    geometry.mockRestore();
    Reflect.deleteProperty(HTMLElement.prototype, 'clientHeight');
    resume.mockRestore();
    await dom.restore();
  }
});
