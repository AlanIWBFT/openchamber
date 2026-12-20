import React from 'react';
import { createStore, useStore } from 'zustand';
import { shallow } from 'zustand/shallow';
import { useBackgroundShellsStore, type TrackedShell } from '@/sync/background-shells';

type ShellRows = {
    shellMessages: ReadonlyMap<string, string>;
    visibleShells: ReadonlySet<string>;
};

const emptyRows: ShellRows = { shellMessages: new Map(), visibleShells: new Set() };

type CommandHistory = Map<string, 'seen' | 'promoted'>;

const createTimeline = (sessionId: string | null, history: CommandHistory, reveal?: (messageId: string) => void) => {
    const store = createStore<ShellRows & { slot: HTMLSpanElement | null }>(() => ({ ...emptyRows, slot: null }));
    const publish = ({ shellMessages, visibleShells }: ShellRows) => {
        const previous = store.getState();
        if (shallow(previous.shellMessages, shellMessages) && shallow(previous.visibleShells, visibleShells)) return;
        store.setState({ shellMessages, visibleShells });
    };
    const detach = () => store.setState({ shellMessages: emptyRows.shellMessages });
    const attach = (slot: HTMLSpanElement | null) => store.setState({ slot });
    return { sessionId, store, publish, detach, attach, reveal, history };
};

export const ShellTimelineContext = React.createContext(createTimeline(null, new Map()));

export function useColumnShellTimeline(sessionId: string | null, reveal: (messageId: string) => void) {
    const history = React.useMemo<CommandHistory>(() => new Map(), []);
    React.useLayoutEffect(() => useBackgroundShellsStore.subscribe(({ byId }) => {
        for (const id of history.keys()) if (!byId.has(id)) history.delete(id);
    }), [history]);
    return React.useMemo(() => createTimeline(sessionId, history, reveal), [sessionId, history, reveal]);
}

export function usePublishShellRows(sessionId: string, { shellMessages, visibleShells }: ShellRows) {
    const timeline = React.useContext(ShellTimelineContext);
    const owner = timeline.sessionId === sessionId ? timeline : undefined;
    React.useLayoutEffect(() => {
        owner?.publish({ shellMessages, visibleShells });
    }, [owner, shellMessages, visibleShells]);
    React.useLayoutEffect(() => owner?.detach, [owner]);
}

export function useShellTimeline(sessionId: string | null, shells: readonly TrackedShell[]) {
    const { store, history, reveal, sessionId: owner } = React.useContext(ShellTimelineContext);
    const { slot, shellMessages, visibleShells } = useStore(store);
    React.useLayoutEffect(() => {
        if (owner !== sessionId) return;
        const rows = store.getState();
        for (const shell of shells) {
            if (shell.sessionID !== sessionId) continue;
            if (!history.has(shell.id) && (shell.restored || rows.shellMessages.has(shell.id))) history.set(shell.id, 'seen');
            if (history.has(shell.id) && !rows.visibleShells.has(shell.id)) history.set(shell.id, 'promoted');
        }
    }, [owner, history, sessionId, shells, shellMessages, visibleShells, store]);
    const primary = shells.find((shell) => shell.sessionID !== sessionId || !visibleShells.has(shell.id) || history.get(shell.id) === 'promoted');
    return { slot, primary, shellMessages, reveal };
}
