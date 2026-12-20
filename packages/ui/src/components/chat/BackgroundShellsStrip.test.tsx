import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { I18nProvider } from '@/lib/i18n';
import { KeepAlive } from '@/components/ui/KeepAlive';
import type { RunningShell } from '@/lib/opencode/background-shell';
import { opencodeClient } from '@/lib/opencode/client';
import type { SyncEvent } from '@/lib/opencode/events';
import type { Session } from '@/lib/opencode/model';
import { useGlobalSessionsStore } from '@/stores/useGlobalSessionsStore';
import { applyBackgroundShellEvents, backgroundShellRevision, replaceDirectoryShells, resetBackgroundShells } from '@/sync/background-shells';
import { applyBackgroundImageEvents, resetBackgroundImages } from '@/sync/background-images';
import { BackgroundShellsStrip } from './BackgroundShellsStrip';
import { usePublishShellRows } from '@/hooks/useShellTimeline';
import { ShellCountSlot, ShellTimelineProvider } from './shellTimeline';
import { useTimelineRowIndexes } from './timeline/useTimelineRowIndexes';
import { buildTimelineRows, groupAllKey } from './lib/turns/timelineRows';
import { projectTurnRecords } from './lib/turns/projectTurnRecords';
import type { ChatMessageEntry } from './lib/turns/types';
import type { TimelineEntry } from './lib/turns/timelineEntries';

const session = (id: string, parentID?: string): Session => ({
  id, parentID, projectID: 'project', directory: '/repo', title: id, cost: 0,
  time: { created: 1, updated: 1 },
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
});

const shell = (id: string, sessionID: string, command: string, startedAt = Date.now()): RunningShell => ({
  id, sessionID, command, file: `/tmp/${id}.out`, startedAt,
});

const startEvent = (value: RunningShell): SyncEvent => ({ type: 'shell.started', properties: { shell: value } });

const calledShell = (sessionID: string, callID: string, input: { command: string; background?: boolean; workdir?: string; description?: string }): SyncEvent => ({
  type: 'message.tool.transition',
  properties: {
    sessionID,
    messageID: 'msg_1',
    partID: callID,
    transition: { kind: 'called', input, executed: true, start: 1 },
  },
});

const shellOutput = (output: string, cursor: number) => ({ output, cursor, skipped: false });
const shellGroup = 'group:call_sh_1';
const entries = (length: number, { current = true, parallel = false } = {}): TimelineEntry[] => {
  const sessionID = 'ses_root';
  const messages: ChatMessageEntry[] = [{
    info: { id: 'u', sessionID, role: 'user', time: { created: 1 } },
    parts: [{ type: 'text', id: 'prompt', messageID: 'u', sessionID, text: 'Go' }],
  }];
  for (let i = 1; i <= length; i++) {
    const messageID = `msg_${parallel ? 1 : i}`;
    if (!parallel || i === 1) messages.push({
      info: { id: messageID, sessionID, role: 'assistant', finish: 'tool-calls', time: { created: 2, completed: 3 },
        agent: 'build', providerID: 'p', modelID: 'm', cost: 0, tokens: session(sessionID).tokens },
      parts: [],
    });
    messages[messages.length - 1].parts.push({
      type: 'tool', id: `call_sh_${i}`, messageID, sessionID, tool: 'shell', callID: `c_${i}`,
      state: { status: 'completed', input: { command: `run ${i}` }, output: '', time: { start: 1, end: 2 }, metadata: { status: 'running', shellID: `sh_${i}` } },
    });
  }
  const [turn] = projectTurnRecords(messages).turns;
  return [{ kind: 'turn', key: 'turn:u', turn, isLastTurn: current }];
};

const Timeline = ({ data, expandedTurns }: { data: TimelineEntry[]; expandedTurns: Map<string, boolean> }) => {
  const rows = buildTimelineRows(data, { working: true, showReasoningTraces: true, expandedTurns }, []);
  usePublishShellRows('ses_root', useTimelineRowIndexes(rows, data));
  return null;
};

/** Starts commands whose calls went to the background. */
const start = (...shells: RunningShell[]) => act(async () => {
  applyBackgroundShellEvents('/repo', shells.flatMap((value): SyncEvent[] => [
    startEvent(value),
    {
      type: 'message.tool.transition',
      properties: {
        sessionID: value.sessionID,
        messageID: 'msg_1',
        partID: `call_${value.id}`,
        transition: { kind: 'success', output: '', metadata: { status: 'running', shellID: value.id }, executed: true, end: value.startedAt },
      },
    },
  ]));
});

/** An image job the session started, as its `image_generate` call settles. */
const startImage = (jobID: string, sessionID: string, path: string) => act(async () => {
  applyBackgroundImageEvents('/repo', [{
    type: 'message.tool.transition',
    properties: {
      sessionID,
      messageID: 'msg_1',
      partID: `call_${jobID}`,
      transition: { kind: 'success', output: '', metadata: { jobID, path, model: 'openai/gpt-image-2' }, executed: true, end: Date.now() - 5_000 },
    },
  }]);
});

describe('BackgroundShellsStrip', () => {
  let windowInstance: Window;
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    windowInstance = new Window();
    Object.assign(globalThis, {
      window: windowInstance,
      document: windowInstance.document,
      HTMLElement: windowInstance.HTMLElement,
      Element: windowInstance.Element,
      Node: windowInstance.Node,
      ResizeObserver: windowInstance.ResizeObserver,
      MutationObserver: windowInstance.MutationObserver,
      requestAnimationFrame: windowInstance.requestAnimationFrame.bind(windowInstance),
      cancelAnimationFrame: windowInstance.cancelAnimationFrame.bind(windowInstance),
      getComputedStyle: windowInstance.getComputedStyle.bind(windowInstance),
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    resetBackgroundShells();
    resetBackgroundImages();
    useGlobalSessionsStore.setState({
      entityById: new Map([
        ['ses_root', session('ses_root')],
        ['ses_child', session('ses_child', 'ses_root')],
        ['ses_other', session('ses_other')],
      ]),
    });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root.render(
        <I18nProvider>
          <BackgroundShellsStrip sessionId="ses_root" directory="/repo" />
        </I18nProvider>,
      );
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    Object.assign(globalThis, { ResizeObserver: windowInstance.ResizeObserver });
    await windowInstance.happyDOM.close();
    resetBackgroundShells();
    resetBackgroundImages();
  });

  const buttons = () => [...host.querySelectorAll('button')];
  const button = (label: string) => buttons().find((item) => item.textContent === label || item.getAttribute('aria-label') === label);
  const jumps: string[] = [];
  const reveal = (id: string) => jumps.push(id);
  const renderColumn = (data: TimelineEntry[] | null, expandedTurns = new Map<string, boolean>(), sessionId = 'ses_root') => act(async () => {
    root.render(
      <I18nProvider>
        <ShellTimelineProvider sessionId={sessionId} reveal={reveal}>
          <KeepAlive cacheKey={data ? sessionId : null} capacity={2}>
            <Timeline data={data ?? []} expandedTurns={expandedTurns} />
          </KeepAlive>
          <BackgroundShellsStrip key={sessionId} sessionId={sessionId} directory="/repo" compact />
          <footer><ShellCountSlot /></footer>
        </ShellTimelineProvider>
      </I18nProvider>,
    );
  });

  test('renders nothing while no command of the session runs', async () => {
    await start(shell('sh_other', 'ses_other', 'bun run dev'));
    expect(host.innerHTML).toBe('');
  });

  test('a command the turn is still waiting for stays out', async () => {
    await act(async () => {
      applyBackgroundShellEvents('/repo', [startEvent(shell('sh_waited', 'ses_root', 'bun run type-check'))]);
    });
    expect(host.innerHTML).toBe('');
  });

  test('one command is its own row with a stop action', async () => {
    await start(shell('sh_1', 'ses_root', 'bun run dev --port 5391', Date.now() - 65_000));
    expect(host.textContent).toContain('bun run dev --port 5391');
    expect(host.textContent).toContain('1m 5s');
    expect(button('Stop')).toBeDefined();
  });

  test('a command a list has not titled shows its raw command and opens it with its live output', async () => {
    const read = spyOn(opencodeClient, 'readShellOutput').mockResolvedValue(shellOutput('server ready\n', 13));
    try {
      const value: RunningShell = { ...shell('sh_dev', 'ses_root', 'bun run dev --port 5391'), callID: 'call_sh_dev' };
      await start(value);
      await act(async () => {
        applyBackgroundShellEvents('/repo', [calledShell('ses_root', 'call_sh_dev', { command: value.command, background: true, workdir: '/repo' })]);
      });
      expect(host.textContent).toContain('bun run dev --port 5391');
      const row = host.querySelector<HTMLButtonElement>('button[aria-expanded]');
      expect(row?.tagName).toBe('BUTTON');
      expect(row?.getAttribute('aria-expanded')).toBe('false');
      expect(row?.getAttribute('aria-controls')).toBeNull();

      await act(async () => {
        row?.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(row?.getAttribute('aria-expanded')).toBe('true');
      const panelId = row?.getAttribute('aria-controls');
      const panel = document.getElementById(panelId ?? '');
      expect(panel?.textContent).toContain('bun run dev --port 5391');
      expect(panel?.textContent).toContain('server ready');
      expect(read.mock.calls[0]).toEqual(['sh_dev', '/repo', undefined]);
      expect(button('Stop')).toBeDefined();

      await act(async () => row?.click());
      expect(row?.getAttribute('aria-expanded')).toBe('false');
      expect(row?.getAttribute('aria-controls')).toBeNull();
      expect(document.getElementById(panelId ?? '')).toBeNull();
    } finally {
      read.mockRestore();
    }
  });

  test('a command without a description keeps its own text: its folder change and absolute path stay', async () => {
    const command = 'cd /repo && /repo/node_modules/.bin/vite --host';
    await start(shell('sh_raw', 'ses_root', command));
    expect(host.querySelector('button[aria-expanded]')?.textContent).toBe(command);
  });

  test('open output drops terminal control codes', async () => {
    const read = spyOn(opencodeClient, 'readShellOutput').mockResolvedValue(shellOutput('\u001B[32mready\u001B[39m in 10%\r\u001B[2Kready in 300 ms\n', 40));
    try {
      await start(shell('sh_dev', 'ses_root', 'vite'));
      const row = host.querySelector<HTMLButtonElement>('button[aria-expanded]');
      await act(async () => {
        row?.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      const lines = [...document.getElementById(row?.getAttribute('aria-controls') ?? '')?.querySelectorAll('pre') ?? []];
      expect(lines.at(-1)?.textContent).toBe('ready in 300 ms');
    } finally {
      read.mockRestore();
    }
  });

  test('a titled command shows its description beside its command, and the command alone in the open panel', async () => {
    const read = spyOn(opencodeClient, 'readShellOutput').mockResolvedValue(shellOutput('ready\n', 6));
    try {
      const command = '\n\nbun run build --watch\n--configuration production';
      const value: RunningShell = { ...shell('sh_build', 'ses_root', command), callID: 'call_sh_build' };
      await start(value);
      await act(async () => {
        applyBackgroundShellEvents('/repo', [calledShell('ses_root', 'call_sh_build', { command, description: 'Build the app' })]);
      });
      const row = host.querySelector<HTMLButtonElement>('button[aria-expanded]');
      expect(row?.querySelector('[dir="auto"]')?.textContent).toBe('Build the app');
      expect(row?.querySelector('[dir="ltr"]')?.textContent).toBe(command);
      expect(row?.textContent?.startsWith('Build the app ')).toBe(true);
      expect(button('Stop')).toBeDefined();

      await act(async () => {
        row?.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      const panel = document.getElementById(row?.getAttribute('aria-controls') ?? '');
      expect(row?.textContent).toBe('Build the app');
      expect(panel?.textContent).toContain('\n\nbun run build --watch\n--configuration production');
      expect(panel?.textContent).toContain('ready');
    } finally {
      read.mockRestore();
    }
  });

  test('a titled subagent row keeps its command preview, marker, elapsed time and Stop alongside long text', async () => {
    const read = spyOn(opencodeClient, 'readShellOutput').mockResolvedValue(shellOutput('', 0));
    const command = 'bun run build --watch --configuration production';
    const title = 'Build the production bundle and watch every change';
    try {
      const value: RunningShell = {
        ...shell('sh_long', 'ses_child', command, Date.now() - 65_000),
        callID: 'call_sh_long',
      };
      await start(value);
      await act(async () => {
        applyBackgroundShellEvents('/repo', [calledShell('ses_child', 'call_sh_long', { command, description: title })]);
      });
      const row = host.querySelector<HTMLButtonElement>('button[aria-expanded]');
      expect(row?.querySelector('[dir="auto"]')?.textContent).toBe(title);
      expect(row?.querySelector('[dir="ltr"]')?.textContent).toBe(command);
      expect(row?.textContent).toContain(`${title} ${command}`);
      expect(row?.textContent).toContain('subagent');
      expect(host.textContent).toContain('1m 5s');
      expect(button('Stop')).toBeDefined();

      await act(async () => {
        row?.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      const panel = document.getElementById(row?.getAttribute('aria-controls') ?? '');
      expect(row?.textContent).toContain(title);
      expect(panel?.textContent).toContain(command);
    } finally {
      read.mockRestore();
    }
  });

  test('a subagent command opens its live output from its own directory', async () => {
    const read = spyOn(opencodeClient, 'readShellOutput').mockResolvedValue(shellOutput('child output\n', 13));
    try {
      await act(async () => {
        applyBackgroundShellEvents('/child-repo', [
          startEvent(shell('sh_child', 'ses_child', 'bun test')),
          {
            type: 'message.tool.transition',
            properties: {
              sessionID: 'ses_child',
              messageID: 'msg_1',
              partID: 'call_sh_child',
              transition: { kind: 'success', output: '', metadata: { status: 'running', shellID: 'sh_child' }, executed: true, end: Date.now() },
            },
          },
        ]);
      });
      expect(host.textContent).toContain('subagent');
      const row = host.querySelector<HTMLButtonElement>('button[aria-expanded]');
      await act(async () => {
        row?.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(read.mock.calls[0]).toEqual(['sh_child', '/child-repo', undefined]);
      expect(host.textContent).toContain('child output');
      expect(button('Stop')).toBeDefined();
    } finally {
      read.mockRestore();
    }
  });

  test('Stop stays separate from the row toggle and leaves the row open', async () => {
    const read = spyOn(opencodeClient, 'readShellOutput').mockResolvedValue(shellOutput('ready\n', 6));
    const stop = spyOn(opencodeClient, 'stopBackgroundShells').mockResolvedValue(undefined);
    try {
      await start(shell('sh_dev', 'ses_root', 'bun run dev'));
      const row = host.querySelector<HTMLButtonElement>('button[aria-expanded]');
      await act(async () => {
        row?.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(host.textContent).toContain('ready');
      await act(async () => button('Stop')?.click());
      expect(row?.getAttribute('aria-expanded')).toBe('true');
      expect(host.textContent).toContain('ready');
      expect(button('Stop')?.disabled).toBe(true);
    } finally {
      read.mockRestore();
      stop.mockRestore();
    }
  });

  test('folding the command group alone promotes its three parallel shells until they finish', async () => {
    const data = entries(3, { parallel: true });
    await renderColumn(data);
    await start(...[1, 2, 3].map((i) => shell(`sh_${i}`, 'ses_root', `run ${i}`, i)));
    expect(host.querySelector('footer button')?.textContent).toBe('3');
    await renderColumn(data, new Map([[shellGroup, false]]));
    expect(host.querySelector('footer button')).toBeNull();
    expect(host.textContent).toContain('run 1');
    expect(host.textContent).toContain('+2');
    await renderColumn(data, new Map([[shellGroup, true]]));
    expect(host.textContent).toContain('run 1');
    await act(async () => button('Background commands: 3')?.click());
    expect(buttons().filter((item) => item.textContent === 'Stop')).toHaveLength(3);
    await act(async () => replaceDirectoryShells('/repo', [], backgroundShellRevision()));
    expect(buttons()).toHaveLength(0);
  });

  test('a command leaving the rolling group preview stays promoted after reveal, then leaves on exit', async () => {
    await renderColumn(entries(2));
    await start({ ...shell('sh_1', 'ses_root', 'run 1'), callID: 'c_1' });
    expect(host.querySelector('footer button')?.textContent).toBe('1');
    expect(host.textContent).not.toContain('run 1');
    await renderColumn(entries(10));
    expect(host.querySelector('footer button')).toBeNull();
    expect(host.textContent).toContain('run 1');
    await act(async () => button('Go to message')?.click());
    expect(jumps).toEqual(['msg_1']);
    await renderColumn(entries(10), new Map([[groupAllKey(shellGroup), true]]));
    await act(async () => applyBackgroundShellEvents('/repo', [calledShell('ses_root', 'c_1', { command: 'run 1', description: 'Run checks' })]));
    expect(host.textContent).toContain('Run checks');
    expect(host.textContent).toContain('run 1');
    await act(async () => replaceDirectoryShells('/repo', [], backgroundShellRevision()));
    expect(buttons()).toHaveLength(0);
  });

  test('expanding the desktop editor hides the transcript without folding its commands', async () => {
    const data = entries(2);
    await renderColumn(data);
    await start(shell('sh_1', 'ses_root', 'run 1'));
    await renderColumn(null);
    expect(host.querySelector('footer button')?.textContent).toBe('1');
    await renderColumn(data);
    expect(host.querySelector('footer button')?.textContent).toBe('1');
    await renderColumn(null);
    await renderColumn(entries(10));
    expect(host.textContent).toContain('run 1');
  });

  test('a folded slice promotes its command even when a different call in that message is shown', async () => {
    const data = entries(8, { parallel: true });
    await renderColumn(data, new Map([[groupAllKey(shellGroup), true]]));
    await start(shell('sh_1', 'ses_root', 'hidden', 2000), shell('sh_2', 'ses_root', 'still shown', 1000));
    expect(host.querySelector('footer button')?.textContent).toBe('2');
    await renderColumn(data);
    expect(host.textContent).toContain('hidden');
    expect(host.textContent).not.toContain('still shown');
    expect(host.textContent).toContain('+1');
  });

  test('a past turn, subagent or missing restored source uses the strip, even with current commands visible', async () => {
    await renderColumn(entries(1), new Map([['u', true]]));
    await start(shell('sh_1', 'ses_root', 'run 1', 1000), shell('child', 'ses_child', 'watch', 2000));
    expect(host.textContent).toContain('watch');
    await renderColumn(entries(1, { current: false }), new Map([['u', true]]));
    expect(host.textContent).toContain('run 1');
    await renderColumn([], undefined, 'ses_other');
    expect(buttons()).toHaveLength(0);
    await act(async () => replaceDirectoryShells('/repo', [shell('sh_2', 'ses_root', 'restored')], backgroundShellRevision(), new Set(['sh_2'])));
    await renderColumn([]);
    expect(host.textContent).toContain('restored');
    expect(button('Go to message')).toBeUndefined();
    await renderColumn(entries(2));
    expect(host.textContent).toContain('restored');
  });

  test('the compact control reads output on demand and keeps the output open across promotion', async () => {
    const read = spyOn(opencodeClient, 'readShellOutput').mockResolvedValue({ output: 'build 1\rbuild 2\n', cursor: 16, skipped: false });
    try {
      await renderColumn(entries(2));
      await start(shell('sh_1', 'ses_root', 'run 1'));
      expect(read).not.toHaveBeenCalled();
      await act(async () => button('Background commands: 1')?.click());
      expect(host.querySelector('[role="region"]')?.textContent).toContain('build 2');
      await renderColumn(entries(10));
      expect(host.querySelector('[role="region"]')?.textContent).toContain('build 2');
      expect(read.mock.calls).toEqual([['sh_1', '/repo', undefined]]);
      await act(async () => host.querySelector<HTMLButtonElement>('button[aria-expanded="true"]')?.click());
      expect(host.querySelector('pre')).toBeNull();
    } finally {
      read.mockRestore();
    }
  });

  test('several commands show the oldest promoted command and expand in place', async () => {
    await start(shell('sh_1', 'ses_root', 'bun run dev'), shell('sh_2', 'ses_child', 'python -m http.server'));
    expect(host.textContent).toContain('bun run dev');
    expect(host.textContent).toContain('+1');

    const header = button('Background commands: 2');
    expect(header?.getAttribute('aria-expanded')).toBe('false');
    await act(async () => header?.click());
    expect(header?.getAttribute('aria-expanded')).toBe('true');
    expect(host.textContent).toContain('bun run dev');
    expect(host.textContent).toContain('python -m http.server');
    expect(host.textContent).toContain('subagent');
    expect(buttons().filter((item) => item.textContent === 'Stop')).toHaveLength(2);
  });

  const openInLongList = async (index: number, top: number) => {
    const observers = new Set<(target: Element) => void>();
    const resize = (target: Element) => observers.forEach((notify) => notify(target));
    globalThis.ResizeObserver = class implements ResizeObserver {
      private targets = new Set<Element>();
      constructor(callback: ResizeObserverCallback) {
        observers.add((target) => { if (this.targets.has(target)) callback([], this); });
      }
      observe(target: Element) { this.targets.add(target); }
      unobserve(target: Element) { this.targets.delete(target); }
      disconnect() { this.targets.clear(); }
    };
    const read = spyOn(opencodeClient, 'readShellOutput').mockResolvedValue({ output: 'starting', cursor: 8, skipped: false });
    try {
      await start(...Array.from({ length: 7 }, (_, i) => shell(`sh_${i}`, 'ses_root', `job ${i}`, i + 1)));
      await act(async () => button('Background commands: 7')?.click());
      await act(async () => buttons().find((item) => item.textContent?.includes(`job ${index}`))?.click());
      const list = host.querySelector<HTMLElement>('[role="group"] .overlay-scrollbar-container');
      const row = host.querySelector('[role="region"]')?.parentElement;
      const content = row?.parentElement;
      if (!list || !row || !content) throw new Error('Expected an expanded command');
      let above = index * 32;
      const below = (6 - index) * 32;
      let height = 68;
      Object.defineProperties(list, { clientHeight: { value: 200 }, scrollHeight: { get: () => above + height + below } });
      list.getBoundingClientRect = () => new windowInstance.DOMRect(0, 0, 360, 200);
      row.getBoundingClientRect = () => new windowInstance.DOMRect(0, above - list.scrollTop, 360, height);
      list.scrollTop = top;
      resize(row);

      const scroll = (position: number) => {
        list.scrollTop = position;
        list.dispatchEvent(new window.Event('scroll'));
      };
      const endFirst = async () => {
        await act(async () => applyBackgroundShellEvents('/repo', [
          { type: 'shell.ended', properties: { shellID: 'sh_0', end: { kind: 'removed' }, endedAt: 2000 } },
        ]));
        above -= 32;
        scroll(27);
        resize(content);
      };
      const grow = () => {
        height += 48;
        resize(row);
      };
      return { list, scroll, endFirst, grow, resize };
    } finally {
      read.mockRestore();
    }
  };

  test('output stays in view after another command ends, but a one-pixel scroll up releases it', async () => {
    const { list, scroll, endFirst, grow } = await openInLongList(6, 60);
    await endFirst();
    grow();
    expect(list.scrollTop).toBe(76);
    scroll(list.scrollTop - 1);
    grow();
    expect(list.scrollTop).toBe(75);
  });

  test('scrolling down to other commands releases the open row before the list shrinks', async () => {
    const { list, scroll, endFirst } = await openInLongList(1, 32);
    scroll(60);
    await endFirst();
    expect(list.scrollTop).toBe(27);
  });

  test('switching closes the previous output before the new read finishes, and only the open row moves the list', async () => {
    const { list, grow, resize } = await openInLongList(6, 60);
    let finish!: (page: ReturnType<typeof shellOutput>) => void;
    const page = new Promise<ReturnType<typeof shellOutput>>((resolve) => { finish = resolve; });
    const read = spyOn(opencodeClient, 'readShellOutput').mockReturnValue(page);
    try {
      const first = button('job 0');
      await act(async () => {
        button('job 3')?.click();
        first?.click();
      });
      expect(button('job 6')?.getAttribute('aria-expanded')).toBe('false');
      expect(button('job 3')?.getAttribute('aria-expanded')).toBe('false');
      expect(host.querySelectorAll('[role="region"]')).toHaveLength(1);
      const target = host.querySelector('[aria-label="job 0"][role="region"]')?.parentElement;
      if (!target) throw new Error('Expected the last command clicked to be open');
      expect(target.querySelector('pre')?.textContent).toBe('job 0');
      await act(async () => finish(shellOutput('ready', 5)));
      expect(target.textContent).toContain('ready');
      target.getBoundingClientRect = () => new windowInstance.DOMRect(0, -list.scrollTop, 360, 68);
      resize(target);
      expect(list.scrollTop).toBe(0);
      grow();
      expect(list.scrollTop).toBe(0);
      await act(async () => first?.click());
      expect(host.querySelector('[role="region"]')).toBeNull();
      expect(button('Background commands: 7')?.getAttribute('aria-expanded')).toBe('true');
      grow();
      expect(list.scrollTop).toBe(0);
    } finally {
      read.mockRestore();
    }
  });

  test('stop goes through the shared stop flow, addressed to the session that owns the command', async () => {
    const stop = spyOn(opencodeClient, 'stopBackgroundShells').mockResolvedValue(undefined);
    try {
      await start(shell('sh_child', 'ses_child', 'vite preview'));
      await act(async () => button('Stop')?.click());
      expect(stop.mock.calls).toEqual([[{
        sessionID: 'ses_child',
        sessionDirectory: '/repo',
        shells: [{ shellID: 'sh_child', shellDirectory: '/repo', command: 'vite preview' }],
      }]]);
      expect(button('Stop')?.disabled).toBe(true);

      // The row leaves when OpenCode reports the end.
      await act(async () => {
        applyBackgroundShellEvents('/repo', [{ type: 'shell.ended', properties: { shellID: 'sh_child', end: { kind: 'removed' }, endedAt: 2000 } }]);
      });
      expect(host.innerHTML).toBe('');
    } finally {
      stop.mockRestore();
    }
  });

  test('stop all stops every command with one call per owning session', async () => {
    const stop = spyOn(opencodeClient, 'stopBackgroundShells').mockResolvedValue(undefined);
    try {
      await start(
        shell('sh_1', 'ses_root', 'bun run dev'),
        shell('sh_2', 'ses_root', 'bun run watch'),
        shell('sh_3', 'ses_child', 'vite preview'),
      );
      expect(button('Stop')).toBeUndefined();
      await act(async () => button('Stop all')?.click());
      expect(stop.mock.calls).toEqual([
        [{
          sessionID: 'ses_root',
          sessionDirectory: '/repo',
          shells: [
            { shellID: 'sh_1', shellDirectory: '/repo', command: 'bun run dev' },
            { shellID: 'sh_2', shellDirectory: '/repo', command: 'bun run watch' },
          ],
        }],
        [{
          sessionID: 'ses_child',
          sessionDirectory: '/repo',
          shells: [{ shellID: 'sh_3', shellDirectory: '/repo', command: 'vite preview' }],
        }],
      ]);
      expect(button('Stop all')?.disabled).toBe(true);
    } finally {
      stop.mockRestore();
    }
  });

  test('Stop all skips a command already stopping when another command appears', async () => {
    const stop = spyOn(opencodeClient, 'stopBackgroundShells').mockResolvedValue(undefined);
    try {
      await start(shell('sh_test', 'ses_root', 'bun run test'));
      await act(async () => button('Stop')?.click());
      await start(shell('sh_dev', 'ses_root', 'bun run dev'));
      await act(async () => button('Stop all')?.click());
      expect(stop.mock.calls.map(([call]) => call.shells.map((shell) => shell.shellID))).toEqual([['sh_test'], ['sh_dev']]);
      expect(button('Stop all')?.disabled).toBe(true);
    } finally {
      stop.mockRestore();
    }
  });

  test('a failed stop makes its commands stoppable again', async () => {
    const stop = spyOn(opencodeClient, 'stopBackgroundShells').mockRejectedValue(new Error('offline'));
    try {
      await start(shell('sh_1', 'ses_root', 'bun run dev'), shell('sh_2', 'ses_root', 'bun run watch'));
      await act(async () => button('Stop all')?.click());
      expect(stop.mock.calls).toHaveLength(1);
      expect(button('Stop all')?.disabled).toBe(false);
    } finally {
      stop.mockRestore();
    }
  });

  test('a child video can retry a failed cancellation and leaves only after a terminal event', async () => {
    const stop = spyOn(opencodeClient, 'cancelBackgroundJob').mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
    try {
      await startImage('video_1', 'ses_child', '/repo/preview.mp4');
      expect(host.textContent).toContain('Generating a video');
      await act(async () => button('Stop preview.mp4')?.click());
      expect(button('Stop')?.disabled).toBe(false);
      await act(async () => button('Stop')?.click());
      expect(stop.mock.calls).toEqual([['video_1', '/repo'], ['video_1', '/repo']]);
      expect(host.textContent).toContain('preview.mp4');
      await act(async () => applyBackgroundImageEvents('/repo', [{
        type: 'media.job.updated', properties: { id: 'video_1', sessionID: 'ses_child', job: null },
      }]));
      expect(host.innerHTML).toBe('');
    } finally {
      stop.mockRestore();
    }
  });

  test('an image the session generates is its own row, without a stop', async () => {
    await startImage('image_1', 'ses_root', '/repo/assets/hero');
    expect(host.textContent).toContain('Generating an image');
    expect(host.textContent).toContain('hero');
    expect(button('Stop')).toBeUndefined();
  });

  test('a command and an image of a subagent collapse into one count; Stop all stops the command only', async () => {
    const stop = spyOn(opencodeClient, 'stopBackgroundShells').mockResolvedValue(undefined);
    await start(shell('sh_1', 'ses_root', 'bun run dev'));
    await startImage('image_1', 'ses_child', '/tmp/images/image_1');
    await act(async () => button('In the background: 2')?.click());
    expect(host.textContent).toContain('image_1');

    await act(async () => button('Stop all')?.click());
    expect(stop.mock.calls.map(([input]) => input.shells.map((item) => item.shellID))).toEqual([['sh_1']]);
    stop.mockRestore();
  });

  test('a shell row expands in place inside a mixed list while the image row stays as it was', async () => {
    const read = spyOn(opencodeClient, 'readShellOutput').mockResolvedValue(shellOutput('dev ready\n', 10));
    try {
      await start(shell('sh_1', 'ses_root', 'bun run dev'));
      await startImage('image_1', 'ses_child', '/tmp/images/hero');
      const header = button('In the background: 2');
      await act(async () => header?.click());
      expect(header?.getAttribute('aria-expanded')).toBe('true');
      expect(host.textContent).toContain('Generating an image');
      const row = [...host.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')].find((item) => item !== header);
      expect(row).toBeDefined();

      await act(async () => {
        row?.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(read.mock.calls[0]).toEqual(['sh_1', '/repo', undefined]);
      expect(document.getElementById(row?.getAttribute('aria-controls') ?? '')?.textContent).toContain('dev ready');
      expect(host.textContent).toContain('Generating an image');
      expect(header?.getAttribute('aria-expanded')).toBe('true');
      expect(button('Stop all')).toBeDefined();
    } finally {
      read.mockRestore();
    }
  });
});
