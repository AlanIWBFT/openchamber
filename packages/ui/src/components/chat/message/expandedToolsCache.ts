const EXPANDED_TOOLS_CACHE_MAX = 4000;
const expandedToolsStateCache = new Map<string, Set<string>>();
const listeners = new Map<string, Set<() => void>>();
const empty = new Set<string>();

export const readExpandedToolsCache = (messageId: string): Set<string> =>
    expandedToolsStateCache.get(messageId) ?? empty;

export const isToolExpandedInCache = (messageId: string, toolId: string): boolean =>
    expandedToolsStateCache.get(messageId)?.has(toolId) ?? false;

const trim = () => {
    if (expandedToolsStateCache.size <= EXPANDED_TOOLS_CACHE_MAX) return;
    for (const id of expandedToolsStateCache.keys()) {
        if (!listeners.has(id)) expandedToolsStateCache.delete(id);
        if (expandedToolsStateCache.size <= EXPANDED_TOOLS_CACHE_MAX) break;
    }
};

export const subscribeExpandedTools = (messageId: string, listener: () => void) => {
    const subscribers = listeners.get(messageId) ?? new Set();
    subscribers.add(listener);
    listeners.set(messageId, subscribers);
    return () => {
        subscribers.delete(listener);
        if (subscribers.size === 0) listeners.delete(messageId);
        trim();
    };
};

export const writeExpandedToolsCache = (messageId: string, value: Set<string>): void => {
    expandedToolsStateCache.set(messageId, new Set(value));
    trim();
    for (const listener of listeners.get(messageId) ?? []) listener();
};

export const toggleExpandedTool = (messageId: string, toolId: string, open?: boolean) => {
    const current = readExpandedToolsCache(messageId);
    if (current.has(toolId) === open) return;
    const next = new Set(current);
    if (next.has(toolId)) next.delete(toolId);
    else next.add(toolId);
    writeExpandedToolsCache(messageId, next);
};
