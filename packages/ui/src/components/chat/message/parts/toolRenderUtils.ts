import { OPENCODE_TOOLS, isNavigationTool, normalizeToolName, type ToolName } from '@/lib/opencode/tools';

const STANDALONE_TOOL_NAMES = new Set<string>([OPENCODE_TOOLS.subagent]);

export const isExpandableTool = (toolName: ToolName): boolean => {
    return !isStaticTool(toolName);
};

export const isStandaloneTool = (toolName: ToolName): boolean => {
    return STANDALONE_TOOL_NAMES.has(normalizeToolName(toolName));
};

export const isStaticTool = (toolName: ToolName): boolean => isNavigationTool(toolName);

export { getReadToolDisplayType } from '@/lib/opencode/exploration';

export const formatDirectoryDisplayPath = (path: string): string => {
    return path && !path.includes('/') ? `${path}/` : path;
};
