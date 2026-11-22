import { expect, spyOn, test } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { Window } from 'happy-dom';

test('a failed switch keeps the saved preference without a second write from the window', async () => {
  const dom = new Window({ url: 'http://localhost/' });
  const globals = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage, HTMLElement: dom.HTMLElement, Element: dom.Element,
    Node: dom.Node, CustomEvent: dom.CustomEvent, MutationObserver: dom.MutationObserver, IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: dom.requestAnimationFrame.bind(dom), cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
  })) {
    globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  const { I18nProvider } = await import('@/lib/i18n');
  const { toast } = await import('@/components/ui');
  const { OpenCodeCliSettings } = await import('./OpenCodeCliSettings');
  const writes: boolean[] = [];
  let reportError: (message: string) => void = () => {};
  const failed = new Promise<string>((resolve) => { reportError = resolve; });
  const errorToast = spyOn(toast, 'error').mockImplementation((message) => { reportError(String(message)); return 'error'; });
  const requests = spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes('/config/reload')) return Response.json({ error: 'Shared service timed out' }, { status: 503 });
    if (url.includes('/config/settings')) {
      if (init?.body) writes.push(JSON.parse(String(init.body)).useGlobalOpenCodeService);
      return Response.json({ useGlobalOpenCodeService: writes.length > 0 });
    }
    return Response.json({});
  });
  try {
    await act(async () => root.render(<I18nProvider><OpenCodeCliSettings /></I18nProvider>));
    const checkbox = document.querySelector<HTMLElement>('[data-settings-item="sessions.opencode-shared-service"]');
    expect(checkbox).not.toBeNull();
    await act(async () => { checkbox?.click(); await failed; });
    expect(writes).toEqual([true]);
    expect(await failed).toContain('Shared service timed out');
    expect(checkbox?.getAttribute('aria-pressed')).toBe('true');
  } finally {
    requests.mockRestore();
    errorToast.mockRestore();
    await act(async () => root.unmount());
    await dom.happyDOM.close();
    for (const [key, descriptor] of globals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
