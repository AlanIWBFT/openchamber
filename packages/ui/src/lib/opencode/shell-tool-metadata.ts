import type { ToolMetadata } from '../toolHelpers';

export const shellMetadata = {
  shell: {
    displayName: 'Shell', category: 'system', outputLanguage: 'text',
    inputFields: [
      { key: 'command', label: 'Command', type: 'command', language: 'bash' },
      { key: 'description', label: 'Description', type: 'text' },
      { key: 'timeout', label: 'Timeout (ms)', type: 'text' },
      { key: 'background', label: 'Background', type: 'text' },
    ],
  },
} satisfies Record<string, ToolMetadata>;
