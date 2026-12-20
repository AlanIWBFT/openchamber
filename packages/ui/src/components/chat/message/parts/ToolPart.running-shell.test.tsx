import { act } from 'react';
import { expect, spyOn, test } from 'bun:test';
import { createRoot } from 'react-dom/client';
import { Window } from 'happy-dom';
import { OpenCode } from '@opencode/client';
import type { ToolPart as ToolPartData } from '@/lib/opencode/model';
import { opencodeClient } from '@/lib/opencode/client';
import { SyncProvider } from '@/sync/sync-context';
import { applyBackgroundShellEvents, backgroundShellRevision, replaceDirectoryShells, resetBackgroundShells, useBackgroundShellsStore } from '@/sync/background-shells';
import { I18nProvider } from '@/lib/i18n';
import { toast } from '@/components/ui';
import { ThemeSystemContext, type ThemeContextValue } from '@/contexts/theme-system-context';
import { getDefaultTheme } from '@/lib/theme/themes';
import { useDirectoryStore } from '@/stores/useDirectoryStore';

const { default: ToolPart } = await import('./ToolPart');

const unexpectedThemeChange = (): never => { throw new Error('Rendering must not change the theme'); };
const theme = getDefaultTheme(false);
const themeContext: ThemeContextValue = {
  currentTheme: theme,
  availableThemes: [theme],
  setTheme: unexpectedThemeChange,
  customThemesLoading: false,
  reloadCustomThemes: unexpectedThemeChange,
  importTheme: unexpectedThemeChange,
  deleteImportedTheme: unexpectedThemeChange,
  customThemeIds: [],
  themeMode: 'light',
  setThemeMode: unexpectedThemeChange,
  lightThemeId: theme.metadata.id,
  darkThemeId: getDefaultTheme(true).metadata.id,
  setLightThemePreference: unexpectedThemeChange,
  setDarkThemePreference: unexpectedThemeChange,
};

type Render = (part: ToolPartData, isExpanded?: boolean) => Promise<void>;

const withHarness = async (run: (render: Render, container: HTMLElement) => Promise<void>) => {
  const happyWindow = new Window({ url: 'http://localhost' });
  const globals = {
    window: happyWindow,
    document: happyWindow.document,
    navigator: happyWindow.navigator,
    localStorage: happyWindow.localStorage,
    customElements: happyWindow.customElements,
    Node: happyWindow.Node,
    Text: happyWindow.Text,
    NodeList: happyWindow.NodeList,
    Element: happyWindow.Element,
    HTMLElement: happyWindow.HTMLElement,
    SVGElement: happyWindow.SVGElement,
    requestAnimationFrame: happyWindow.requestAnimationFrame.bind(happyWindow),
    cancelAnimationFrame: happyWindow.cancelAnimationFrame.bind(happyWindow),
    getComputedStyle: happyWindow.getComputedStyle.bind(happyWindow),
    ResizeObserver: happyWindow.ResizeObserver,
    MutationObserver: happyWindow.MutationObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const sdk = OpenCode.make({
    baseUrl: 'http://localhost',
    fetch: async () => new Response('[]', { headers: { 'Content-Type': 'application/json' } }),
  });

  const render: Render = async (part, isExpanded = true) => {
    await act(async () => {
      root.render(
        <SyncProvider sdk={sdk} directory="/workspace">
          <I18nProvider>
            <ThemeSystemContext.Provider value={themeContext}>
              <ToolPart part={part} isExpanded={isExpanded} isMobile={false} onToggle={() => {}} />
            </ThemeSystemContext.Provider>
          </I18nProvider>
        </SyncProvider>,
      );
    });
  };

  const previousDirectory = useDirectoryStore.getState().currentDirectory;
  try {
    useDirectoryStore.setState({ currentDirectory: '/workspace' });
    await run(render, container);
  } finally {
    await act(async () => { root.unmount(); });
    useDirectoryStore.setState({ currentDirectory: previousDirectory });
    resetBackgroundShells();
    await happyWindow.happyDOM.abort();
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
};

// OpenCode's only progress update for a running shell call carries the command's id.
const running: ToolPartData = {
  id: 'prt_ticks', sessionID: 'ses_ticks', messageID: 'msg_ticks',
  type: 'tool', tool: 'shell', callID: 'call_ticks',
  state: { status: 'running', input: { command: 'ticks' }, metadata: { shellID: 'sh_ticks' }, time: { start: 1 } },
};
const tracked = { id: 'sh_ticks', sessionID: 'ses_ticks', command: 'ticks', file: '/tmp/sh_ticks', startedAt: 1 };
const backgroundPart: ToolPartData = {
  ...running,
  state: {
    status: 'completed', input: { command: 'ticks' }, output: 'Command moved to the background (shell ID: sh_ticks).',
    metadata: { status: 'running', shellID: tracked.id }, time: { start: 1, end: 2 },
  },
};
const stopButtons = (container: HTMLElement) => container.querySelectorAll<HTMLButtonElement>('button[aria-label="Stop command"]');

test('an expanded shell call the turn waits for shows the command output while it runs', async () => {
  useBackgroundShellsStore.setState({ byId: new Map([['sh_ticks', { ...tracked, directory: '/repo', background: false }]]) });
  const read = spyOn(opencodeClient, 'readShellOutput').mockResolvedValue({ output: 'tick 1 / 15\ntick 2 / 15\n', cursor: 24, skipped: false });
  try {
    await withHarness(async (render, container) => {
      // A collapsed row shows no output, so it reads nothing.
      await render(running, false);
      expect(container.querySelector('.tabular-nums')).toBeNull();
      expect(stopButtons(container).length).toBe(0);
      expect(read.mock.calls).toHaveLength(0);

      await render(running);
      // The expanded body mounts on the second animation frame.
      await act(async () => { await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))); });
      expect(read.mock.calls[0]).toEqual(['sh_ticks', '/repo', undefined]);
      expect(container.textContent).toContain('tick 2 / 15');
      expect(stopButtons(container).length).toBe(0);

      await render({
        ...running,
        state: { status: 'completed', input: { command: 'ticks' }, output: 'tick 1 / 15\ntick 2 / 15\ntick 3 / 15', metadata: { exit: 0 }, time: { start: 1, end: 3 } },
      });
      expect(container.textContent).toContain('tick 3 / 15');
      expect(container.querySelector('.tabular-nums')).toBeNull();
      expect(stopButtons(container).length).toBe(0);
    });
  } finally {
    read.mockRestore();
  }
});

test('Stop appears with the timer at handoff, even if the command was already listed as background, and leaves on exit', async () => {
  replaceDirectoryShells('/repo', [tracked], backgroundShellRevision());
  await withHarness(async (render, container) => {
    await render(running, false);
    expect(container.querySelector('.tabular-nums')).toBeNull();
    expect(stopButtons(container).length).toBe(0);

    await render(backgroundPart, false);
    expect(container.textContent).not.toContain('in background');
    expect(container.querySelector('.tabular-nums')).not.toBeNull();
    expect(stopButtons(container).length).toBe(1);

    await act(async () => {
      applyBackgroundShellEvents('/repo', [{ type: 'shell.ended', properties: { shellID: tracked.id, end: { kind: 'exited', status: 'exited', exit: 0 }, endedAt: 9401 } }]);
    });
    expect(stopButtons(container).length).toBe(0);
    expect(container.querySelector('.tabular-nums')?.textContent).toBe('9.4s');
  });
});

const clickStop = async (container: HTMLElement) => {
  const button = stopButtons(container)[0];
  if (!button) throw new Error('Stop action is missing');
  await act(async () => { button.click(); });
};

test('Stop targets the running background command in its own directory and hides while stopping', async () => {
  replaceDirectoryShells('/repo', [tracked], backgroundShellRevision());
  const stop = spyOn(opencodeClient, 'stopBackgroundShells').mockResolvedValue(undefined);
  try {
    await withHarness(async (render, container) => {
      await render(backgroundPart, false);
      await clickStop(container);
      expect(stop.mock.calls).toEqual([[{
        sessionID: 'ses_ticks', sessionDirectory: '/workspace',
        shells: [{ shellID: tracked.id, shellDirectory: '/repo', command: 'ticks' }],
      }]]);
      expect(container.querySelector('.tabular-nums')).not.toBeNull();
      expect(stopButtons(container).length).toBe(0);
    });
  } finally {
    stop.mockRestore();
  }
});

test('a failed stop says so and the background row offers its own Stop again', async () => {
  replaceDirectoryShells('/repo', [tracked], backgroundShellRevision());
  const stop = spyOn(opencodeClient, 'stopBackgroundShells').mockRejectedValue(new Error('offline'));
  const error = spyOn(toast, 'error');
  try {
    await withHarness(async (render, container) => {
      await render(backgroundPart, false);
      await clickStop(container);
      expect(stop).toHaveBeenCalledTimes(1);
      expect(error.mock.calls).toEqual([["Couldn't stop the command"]]);
      expect(stopButtons(container).length).toBe(1);
    });
  } finally {
    stop.mockRestore();
    error.mockRestore();
  }
});

test('a background call whose command the index does not know offers no Stop', async () => {
  await withHarness(async (render, container) => {
    await render(backgroundPart, false);
    expect(stopButtons(container).length).toBe(0);
  });
});
