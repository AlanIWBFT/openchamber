const EXPANDED_TOOLS_CACHE_MAX = 4000;
const expandedToolsStateCache = new Map<string, Set<string>>();
type Listener = (toolId?: string) => void;
const listeners = new Map<string, Set<Listener>>();

export const readExpandedToolsCache = (messageId: string): Set<string> =>
    new Set(expandedToolsStateCache.get(messageId));

export const isToolExpandedInCache = (messageId: string, toolId: string): boolean =>
    expandedToolsStateCache.get(messageId)?.has(toolId) ?? false;

const trim = () => {
    if (expandedToolsStateCache.size <= EXPANDED_TOOLS_CACHE_MAX) return;
    for (const id of expandedToolsStateCache.keys()) {
        if (!listeners.has(id)) expandedToolsStateCache.delete(id);
        if (expandedToolsStateCache.size <= EXPANDED_TOOLS_CACHE_MAX) break;
    }
};

export const subscribeExpandedTools = (messageId: string, listener: Listener) => {
    const subscribers = listeners.get(messageId) ?? new Set();
    subscribers.add(listener);
    listeners.set(messageId, subscribers);
    return () => {
        subscribers.delete(listener);
        if (subscribers.size === 0) listeners.delete(messageId);
        trim();
    };
};

export const writeExpandedToolsCache = (messageId: string, value: Set<string>, toolId?: string): void => {
    expandedToolsStateCache.set(messageId, new Set(value));
    trim();
    for (const listener of listeners.get(messageId) ?? []) listener(toolId);
};

export const toggleExpandedTool = (messageId: string, toolId: string, open = !isToolExpandedInCache(messageId, toolId)) => {
    const next = readExpandedToolsCache(messageId);
    if (open) next.add(toolId);
    else next.delete(toolId);
    writeExpandedToolsCache(messageId, next, toolId);
};
