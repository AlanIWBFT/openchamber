import { afterEach, beforeEach, expect, jest, spyOn, test } from 'bun:test';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { opencodeClient } from '@/lib/opencode/client';
import { useShellOutput } from './useShellOutput';

let root: Root | null = null;
let shown = '';
const originals = new Map<string, PropertyDescriptor | undefined>();

const Host: React.FC = () => {
  shown = useShellOutput('shell_1', '/repo', true);
  return null;
};

const flush = () => act(async () => {
  await Promise.resolve();
  await Promise.resolve();
});

/** Advances fake time and lets the read that falls due settle. */
const advance = async (milliseconds: number) => {
  await act(async () => {
    jest.advanceTimersByTime(milliseconds);
  });
  await flush();
};

beforeEach(() => {
  const dom = new Window({ url: 'http://localhost' });
  const globals = { window: dom, document: dom.document, navigator: dom.navigator, IS_REACT_ACT_ENVIRONMENT: true };
  for (const [name, value] of Object.entries(globals)) {
    originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  jest.useFakeTimers();
  shown = '';
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  jest.useRealTimers();
  for (const [name, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
  originals.clear();
});

test('the transcript and composer share a cursor until the last reader closes', async () => {
  const read = spyOn(opencodeClient, 'readShellOutput').mockImplementation(async (_id, _directory, cursor) => (
    { output: cursor ? 'next' : 'cut\nready ', cursor: (cursor ?? 0) + 10, skipped: cursor === undefined }
  ));
  const container = document.createElement('div');
  root = createRoot(container);
  function Reader() {
    return <pre>{useShellOutput('shell_1', '/repo', true)}</pre>;
  }
  const render = async (ids: string[]) => {
    await act(async () => root?.render(ids.map((id) => <Reader key={id} />)));
    await flush();
  };
  try {
    await render(['transcript']);
    await render(['transcript', 'composer']);
    expect(container.textContent).toBe('ready ready ');
    expect(read).toHaveBeenCalledTimes(1);
    await render(['composer']);
    await advance(1000);
    expect(container.textContent).toBe('ready next');
    expect(read.mock.calls[1]).toEqual(['shell_1', '/repo', 10]);
    await render([]);
    await advance(5000);
    expect(read).toHaveBeenCalledTimes(2);
    await render(['composer']);
    expect(read.mock.calls[2]).toEqual(['shell_1', '/repo', undefined]);
  } finally {
    read.mockRestore();
  }
});

test('reads a quiet command less and less often, up to every 4 s, and every second again once output arrives', async () => {
  const pages = ['ready\n', '', '', '', '', '', 'request\n', ''];
  const readAt: number[] = [];
  let cursor = 0;
  const read = spyOn(opencodeClient, 'readShellOutput').mockImplementation(async () => {
    readAt.push(Date.now());
    const output = pages.shift() ?? '';
    cursor += output.length;
    return { output, cursor, skipped: false };
  });

  const container = document.createElement('div');
  root = createRoot(container);
  await act(async () => root?.render(<Host />));
  await flush();

  for (let step = 0; step < 30; step += 1) await advance(1_000);

  const gaps = readAt.slice(1).map((at, index) => at - readAt[index]);
  expect(gaps.slice(0, 7)).toEqual([1_000, 2_000, 4_000, 4_000, 4_000, 4_000, 1_000]);
  expect(shown).toBe('ready\nrequest\n');
  read.mockRestore();
});
