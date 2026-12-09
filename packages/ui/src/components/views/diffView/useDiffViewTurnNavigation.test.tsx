import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Window } from 'happy-dom';

import type { FilesAPI, GitAPI } from '@/lib/api/types';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { useUIStore } from '@/stores/useUIStore';
import { useDiffViewTurnNavigation } from './useDiffViewTurnNavigation';
import { useTurnChipNavigation } from '../git/useTurnChipNavigation';
import { changed as workingFile, status } from '../git/repositoriesServer.fixture';
import type { DiffScope, FileEntry } from './types';

const browser = new Window({ url: 'http://localhost/' });
Object.assign(globalThis, {
  window: browser, document: browser.document, navigator: browser.navigator,
  Node: browser.Node, Element: browser.Element, HTMLElement: browser.HTMLElement,
  Event: browser.Event, IS_REACT_ACT_ENVIRONMENT: true,
});

const ROOT = '/repo';
const PANEL_SESSION = 'panel-session';
const PINNED_SESSION = 'pinned-session';
const changed: FileEntry = { path: 'src/a.ts', index: ' ', working_dir: 'M', insertions: 1, deletions: 0, isNew: false };

type Deferred = { promise: Promise<void>; resolve: () => void };
const deferred = (): Deferred => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
};

let reactRoot: Root | null = null;
let shown: string[] = [];
let statusRead: Deferred;
let read: string[] = [];
const files: FilesAPI = {
  listDirectory: async () => ({ directory: ROOT, entries: [] }),
  search: async () => [],
  createDirectory: async (path) => ({ success: true, path }),
  statFile: async (path) => ({ path, isFile: true, size: 5 }),
  readFile: async (path) => { read.push(path); return { path, content: 'notes' }; },
};

type Request = NonNullable<ReturnType<typeof useUIStore.getState>['pendingTurnDiffFile']>;
type ProbeProps = { request: Request | null; initialScope?: DiffScope; panelSessionId?: string; turnDiffSettled?: boolean; visible?: boolean; fileRead?: Deferred };

const Probe: React.FC<ProbeProps> = ({ request, initialScope = 'turn', panelSessionId = PANEL_SESSION, turnDiffSettled = true, visible = true, fileRead }) => {
  const [activeDiffScope, setActiveDiffScope] = React.useState<DiffScope>(initialScope);
  // DiffView follows its diffScope prop one render late, in an effect that runs before the hook's.
  React.useEffect(() => { setActiveDiffScope('turn'); }, []);
  const [pending, setPending] = React.useState(request);
  const [, setDisplayFile] = React.useState<string | null>(null);
  const [, setDisplayFileStaged] = React.useState(false);
  const [, setScrollRequestNonce] = React.useState(0);
  const shouldPinAfterAlignRef = React.useRef(false);
  const pendingScrollTargetRef = React.useRef<string | null>(null);
  const fileApi = React.useMemo<FilesAPI>(() => fileRead || request?.openPath ? {
    ...files,
    readFile: async (path) => { shown.push(path); await fileRead?.promise; return { path, content: 'original' }; },
  } : files, [fileRead, request?.openPath]);
  useDiffViewTurnNavigation({
    visible, activeDiffScope, setActiveDiffScope, setDisplayFile, setDisplayFileStaged,
    shouldPinAfterAlignRef, pendingScrollTargetRef, expandStackedFile: (path) => { shown.push(path); },
    setScrollRequestNonce, pendingTurnDiffFile: pending, setPendingTurnDiffFile: setPending, diffScope: 'turn',
    panelSessionId, turnDiffSettled, rootDirectory: ROOT,
    // Snapshots off: the turn diff lists nothing.
    lastTurnDiffs: [], onDiffScopeChange: undefined, effectiveDirectory: ROOT,
    repositoriesKnown: true, rootIsGitRepo: true, nestedRepos: [], repositoryOptions: [],
    selectNestedRepo: async () => {},
    fetchStatus: async () => { await statusRead.promise; return true; },
    // SAFETY: the fallback hands git only to the fetchStatus stub above.
    git: {} as GitAPI,
    changedFiles: [changed],
    files: fileApi,
  });
  return null;
};

const pinnedChip: Request = { file: 'src/a.ts', sessionId: PINNED_SESSION, turnId: 'older-turn', panelSessionId: PANEL_SESSION };

test('the Git panel prefers the exact snapshot, then follows a rename in the current worktree', async () => {
  const request = { ...pinnedChip, openPath: '/original/src/a.ts', snapshotFile: 'nested/src/a.ts' };
  const reads: string[] = [];
  const git = {
    async getGitStatus(directory: string) {
      reads.push(directory);
      return status('main', [{ ...workingFile('src/renamed.ts'), previousPath: 'src/a.ts' }]);
    },
  };
  const Panel = ({ hasSnapshot }: { hasSnapshot: boolean }) => {
    useTurnChipNavigation({
      visible: true, isTurnScope: true, currentSessionId: PANEL_SESSION, turnDiffSettled: true,
      lastTurnDiffs: hasSnapshot ? [{ file: 'src/a.ts' }, { file: request.snapshotFile }] : [{ file: 'src/a.ts' }],
      rootDirectory: ROOT, effectiveDirectory: ROOT, rootIsGitRepo: true, nestedRepos: [], repositoryOptions: [], repositoriesPending: false,
      // SAFETY: this fixture only reads Git status. A file read would fail the test.
      git: git as GitAPI, files: {} as FilesAPI, reveal: (path) => { shown.push(path); },
    });
    return null;
  };
  reactRoot = createRoot(document.createElement('div'));
  try {
    useUIStore.getState().setPendingTurnDiffFile(request);
    await act(async () => reactRoot?.render(<Panel hasSnapshot />));
    expect(shown).toEqual([request.snapshotFile]);
    expect(reads).toEqual([]);
    await act(async () => {
      useUIStore.getState().setPendingTurnDiffFile({ ...request });
      reactRoot?.render(<Panel hasSnapshot={false} />);
    });
    expect(reads).toEqual([ROOT]);
    expect(useUIStore.getState().pendingDiffFile).toBe('/repo/src/renamed.ts');
  } finally {
    useUIStore.getState().setPendingTurnDiffFile(null);
    useUIStore.getState().setPendingDiffFile(null);
  }
});

const render = async (props: ProbeProps) => {
  reactRoot ??= createRoot(document.createElement('div'));
  await act(async () => reactRoot?.render(<Probe {...props} />));
};

beforeEach(() => {
  useUIStore.setState({ contextPanelByDirectory: {} });
  shown = [];
  read = [];
  statusRead = deferred();
  useSessionUIStore.setState({ currentSessionId: PANEL_SESSION });
});

afterEach(async () => {
  await act(async () => reactRoot?.unmount());
  reactRoot = null;
});

describe('useDiffViewTurnNavigation', () => {
  for (const action of ['hide', 'unmount']) {
    test(`a historical file read cannot open a tab after ${action}`, async () => {
      const open = spyOn(useUIStore.getState(), 'openContextFile').mockImplementation(() => {});
      const fileRead = deferred();
      const props = { request: { ...pinnedChip, openPath: '/old/src/a.ts' }, fileRead };
      try {
        await render(props);
        expect(shown).toEqual(['/old/src/a.ts']);
        if (action === 'hide') await render({ ...props, visible: false });
        else {
          await act(async () => reactRoot?.unmount());
          reactRoot = null;
        }
        await act(async () => fileRead.resolve());
        expect(open).not.toHaveBeenCalled();
      } finally {
        open.mockRestore();
      }
    });
  }

  test('a reported path outside the moved session is read instead of the same file name in Changed', async () => {
    await render({ request: { ...pinnedChip, openPath: '/original/src/a.ts', snapshotFile: 'src/a.ts' } });
    await act(async () => statusRead.resolve());
    expect(shown).toEqual(['/original/src/a.ts']);
  });

  test('a pinned chat chip whose file misses the turn list reveals it in Changed', async () => {
    await render({ request: pinnedChip });
    await act(async () => statusRead.resolve());
    expect(shown).toEqual(['src/a.ts']);
  });

  test('a pinned chat chip survives the panel catching up from Working to turn scope', async () => {
    await render({ request: pinnedChip, initialScope: 'working' });
    await act(async () => statusRead.resolve());
    expect(shown).toEqual(['src/a.ts']);
  });

  test('a panel that moves to another session before the snapshot settles drops the request', async () => {
    await render({ request: pinnedChip, turnDiffSettled: false });
    await act(async () => useSessionUIStore.setState({ currentSessionId: 'another-session' }));
    await render({ request: pinnedChip, turnDiffSettled: false, panelSessionId: 'another-session' });
    await render({ request: pinnedChip, panelSessionId: 'another-session' });
    await act(async () => statusRead.resolve());
    expect(shown).toEqual([]);
  });

  test('a chip of a file outside the worktree opens that file', async () => {
    await render({ request: { ...pinnedChip, file: '/shared/docs/plan.md' } });
    await act(async () => {});
    expect(read).toEqual(['/shared/docs/plan.md']);
    expect(shown).toEqual([]);
    const panel = useUIStore.getState().contextPanelByDirectory[ROOT];
    expect(panel?.tabs.map((tab) => tab.targetPath)).toEqual(['/shared/docs/plan.md']);
  });

  test('leaving the panel session drops the pending reveal', async () => {
    await render({ request: pinnedChip });
    await act(async () => useSessionUIStore.setState({ currentSessionId: 'another-session' }));
    await act(async () => statusRead.resolve());
    expect(shown).toEqual([]);
  });
});
