import React from 'react';

const EXPANDED_TOOLS_CACHE_MAX = 4000;
const expandedToolsStateCache = new Map<string, Set<string>>();
const expandedToolsListeners = new Map<string, Set<() => void>>();
const EMPTY_EXPANDED_TOOLS = new Set<string>();

const readExpandedToolsCache = (messageId: string): Set<string> => {
    return expandedToolsStateCache.get(messageId) ?? EMPTY_EXPANDED_TOOLS;
};

const trimExpandedToolsCache = (): void => {
    for (const id of expandedToolsStateCache.keys()) {
        if (expandedToolsStateCache.size <= EXPANDED_TOOLS_CACHE_MAX) break;
        if (!expandedToolsListeners.has(id)) expandedToolsStateCache.delete(id);
    }
};

export function useExpandedTools(messageId: string) {
    const subscribe = React.useCallback((listener: () => void) => {
        const listeners = expandedToolsListeners.get(messageId) ?? new Set<() => void>();
        listeners.add(listener);
        expandedToolsListeners.set(messageId, listeners);
        return () => {
            listeners.delete(listener);
            if (!listeners.size) expandedToolsListeners.delete(messageId);
            trimExpandedToolsCache();
        };
    }, [messageId]);
    const snapshot = React.useCallback(() => readExpandedToolsCache(messageId), [messageId]);
    const expanded = React.useSyncExternalStore(subscribe, snapshot, snapshot);
    const toggle = React.useCallback((toolId: string, open?: boolean) => {
        const current = readExpandedToolsCache(messageId);
        if (current.has(toolId) === open) return;
        const next = new Set(current);
        if (next.has(toolId)) next.delete(toolId);
        else next.add(toolId);
        expandedToolsStateCache.set(messageId, next);
        trimExpandedToolsCache();
        for (const listener of expandedToolsListeners.get(messageId) ?? []) listener();
    }, [messageId]);
    return [expanded, toggle] as const;
}
