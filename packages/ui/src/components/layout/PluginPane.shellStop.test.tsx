import { expect, spyOn, test } from 'bun:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { OpenCode } from '@opencode/client';
import { Window } from 'happy-dom';
import { hostMessageSchema } from '@openchamber/sdk/schemas';
import type { GuestMessage, HostMessage } from '@openchamber/sdk';

import { ThemeSystemContext, type ThemeContextValue } from '@/contexts/theme-system-context';
import { getDefaultTheme } from '@/lib/theme/themes';
import { I18nProvider } from '@/lib/i18n';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { useGuestsStore } from '@/lib/guests/store';
import type { InstalledGuest } from '@/lib/guests/types';
import { SyncProvider } from '@/sync/sync-context';
import { PluginPane } from './PluginPane';

test('shell access does not grant knowledge or workflow access', async () => {
  const dom = new Window({ url: 'http://guest.test', settings: { disableIframePageLoading: true } });
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({ window: dom, document: dom.document, navigator: dom.navigator,
    localStorage: dom.localStorage, getComputedStyle: dom.getComputedStyle.bind(dom), Event: dom.Event, MessageEvent: dom.MessageEvent,
    IS_REACT_ACT_ENVIRONMENT: true })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const fetch = spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const target = String(input instanceof Request ? input.url : input);
    if (target.includes('/frame-grant')) return Response.json({ grant: 'grant-test', expiresAt: Date.now() + 60_000 });
    if (target.includes('/auth/url-token')) return Response.json({ token: 'scoped-test', expiresAt: Date.now() + 60_000 });
    if (target.includes('/event')) return new Response(new ReadableStream(), { headers: { 'content-type': 'text/event-stream' } });
    if (target.includes('/session/active')) return Response.json({});
    if (target.includes('/location')) return Response.json({ directory: '/visible', project: { id: 'project', directory: '/visible', canonical: '/visible' } });
    return Response.json({ data: [] });
  });
  const sdk = OpenCode.make({ baseUrl: 'http://sync.test', fetch: async (request) => {
    const path = new URL(request instanceof Request ? request.url : request.toString()).pathname;
    if (path.endsWith('/event')) return new Response(new ReadableStream(), { headers: { 'content-type': 'text/event-stream' } });
    const body = path.endsWith('/location')
      ? { directory: '/visible', project: { id: 'project', directory: '/visible', canonical: '/visible' } }
      : path.endsWith('/session/active') ? {}
      : { data: [] };
    return Response.json(body);
  } });
  const theme = getDefaultTheme(false);
  const themeContext: ThemeContextValue = {
    currentTheme: theme, availableThemes: [theme], customThemeIds: [], setTheme: () => {}, customThemesLoading: false,
    reloadCustomThemes: async () => {}, importTheme: async () => theme, deleteImportedTheme: async () => {},
    themeMode: 'light', setThemeMode: () => {},
    lightThemeId: theme.metadata.id, darkThemeId: theme.metadata.id, setLightThemePreference: () => {}, setDarkThemePreference: () => {},
  };
  const writer: InstalledGuest = {
    id: 'writer', storageId: 'store-1', name: 'Writer', icon: 'window', entry: 'panel/index.html', source: 'path',
    capabilities: { requested: ['shells'], granted: ['shells'] },
  };
  const runtimeKey = getRuntimeKey();
  useGuestsStore.getState().resetForRuntimeSwitch(runtimeKey);
  useGuestsStore.getState().replaceCatalog([writer], runtimeKey);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const restores: Array<() => void> = [];
  const pane = (open: boolean, headless = false) => (
    <I18nProvider><ThemeSystemContext.Provider value={themeContext}>
      <SyncProvider sdk={sdk} directory="/visible">{open ? <PluginPane mode="plugin:writer" surface="panel" headless={headless} /> : null}</SyncProvider>
    </ThemeSystemContext.Provider></I18nProvider>
  );
  // Mount the panel and attach a stand-in for the document inside its frame.
  const openPanel = async (headless = false) => {
    await act(async () => root.render(pane(true, headless)));
    for (let attempt = 0; attempt < 100 && !container.querySelector('iframe'); attempt++) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    }
    const frame = container.querySelector<HTMLIFrameElement>('iframe');
    if (!frame) throw new Error('Panel iframe did not mount');
    const guestWindow = new Window();
    restores.push(() => { void guestWindow.happyDOM.close(); });
    Object.defineProperty(frame, 'contentWindow', { configurable: true, value: guestWindow });
    const frameWindow = frame.contentWindow;
    if (!frameWindow) throw new Error('Guest window is missing');
    const received: HostMessage[] = [];
    const post = spyOn(frameWindow, 'postMessage').mockImplementation((data) => { received.push(hostMessageSchema.parse(data)); });
    restores.push(() => post.mockRestore());
    const send = async (message: GuestMessage) => {
      await act(async () => { window.dispatchEvent(new MessageEvent('message', { source: frameWindow, data: message })); });
    };
    await send({ channel: 'openchamber.sdk', v: 1, type: 'hello' });
    return { received, send };
  };
  try {
    const panel = await openPanel();
    await panel.send({ channel: 'openchamber.sdk', v: 1, type: 'knowledge-list', id: 'knowledge-list-unapproved', payload: { projectId: 'project' } });
    await panel.send({ channel: 'openchamber.sdk', v: 1, type: 'knowledge-subscribe', id: 'knowledge-subscribe-unapproved', payload: { projectId: 'project', subscriptionId: 'sub' } });
    await panel.send({ channel: 'openchamber.sdk', v: 1, type: 'knowledge-read-plan', id: 'knowledge-read-unapproved', payload: { projectId: 'project', planId: 'plan' } });
    await panel.send({ channel: 'openchamber.sdk', v: 1, type: 'knowledge-open-plan', id: 'knowledge-open-unapproved', payload: { projectId: 'project', planId: 'plan' } });
    expect(panel.received.flatMap((message) => message.type === 'result' && message.id.startsWith('knowledge-') && !message.ok
      ? [{ id: message.id, code: message.code }] : [])).toEqual(
      ['list', 'subscribe', 'read', 'open'].map((method) => ({ id: `knowledge-${method}-unapproved`, code: 'NOT_GRANTED' })),
    );
    await panel.send({ channel: 'openchamber.sdk', v: 1, type: 'workflow-runs-list', id: 'workflow-list-unapproved', payload: { sessionId: 'ses_root' } });
    await panel.send({ channel: 'openchamber.sdk', v: 1, type: 'workflow-runs-subscribe', id: 'workflow-subscribe-unapproved', payload: { sessionId: 'ses_root', subscriptionId: 'sub' } });
    await panel.send({ channel: 'openchamber.sdk', v: 1, type: 'workflow-run-open', id: 'workflow-open-unapproved', payload: { sessionId: 'ses_root', runId: 'run' } });
    expect(panel.received.filter((message) => message.type === 'result' && message.id.startsWith('workflow-'))).toMatchObject(
      ['list', 'subscribe', 'open'].map((method) => ({ id: `workflow-${method}-unapproved`, ok: false, code: 'NOT_GRANTED' })),
    );
  } finally {
    await act(async () => root.unmount());
    for (const restore of restores) restore();
    fetch.mockRestore();
    await dom.happyDOM.close();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
