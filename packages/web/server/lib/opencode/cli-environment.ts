const vaultKeys = ['OPENCHAMBER_PLUGIN_KEY_FILE', 'OPENCHAMBER_PLUGIN_SECRETS_DIR'];

export const PROTECTED_SERVICE_ENV_KEYS = [
  'OPENCODE_PASSWORD',
  'OPENCODE_SERVER_PASSWORD',
  'OPENCODE_CONFIG',
  'OPENCODE_CONFIG_CONTENT',
  'OPENCHAMBER_AGENT_TOOL_URL',
  'OPENCHAMBER_AGENT_TOOL_TOKEN',
  ...vaultKeys,
];

export const openCodeCliEnvironment = (env: NodeJS.ProcessEnv, scope: 'managed' | 'isolated', platform: NodeJS.Platform = process.platform) => {
  const keys = scope === 'managed' ? vaultKeys : PROTECTED_SERVICE_ENV_KEYS;
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !keys.includes(platform === 'win32' ? key.toUpperCase() : key)) clean[key] = value;
  }
  return clean;
};
