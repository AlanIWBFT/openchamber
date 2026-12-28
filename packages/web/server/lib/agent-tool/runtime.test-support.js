import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { afterEach, vi } from 'vitest';
import { createAgentToolRuntime } from './runtime.js';

const temporaryDirectories = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

export const createRuntime = async (overrides = {}) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'openchamber-agent-tool-'));
  temporaryDirectories.push(dataDir);
  const executeAction = vi.fn(async () => ({ projects: [] }));
  const runtime = createAgentToolRuntime({
    crypto,
    fsPromises: fs,
    path,
    instanceDir: dataDir,
    getActivePort: () => 3901,
    executeAction,
    ...overrides,
  });
  return { runtime, dataDir, executeAction };
};

export const pluginDirectoryFor = (dataDir) => path.join(dataDir, 'agent-tool', 'openchamber-agent-tool');

/** What a managed OpenCode child start does: write the plugin, mint a token. */
export const prepareManagedEnv = async (runtime, options) => {
  const pluginDirectory = await runtime.materializePlugin(options);
  return { pluginDirectory, ...runtime.createChildEnv() };
};

/** Loads the generated plugin and returns the tools it registers, by name. */
// `hooks` collects the session hooks the plugin registers, by name, and
// `removed` the ids of OpenCode's own tools it takes away, `namespaces` the
// namespaces it registers.
// `context` adds plugin context domains a test needs, such as `permission`.
export const loadTools = async (dataDir, tag, hooks = {}, removed = [], namespaces = [], context = {}) => {
  const entrypoint = path.join(pluginDirectoryFor(dataDir), 'index.js');
  const pluginModule = await import(`${pathToFileURL(entrypoint).href}?${tag}=${Date.now()}`);
  const registered = {};
  await pluginModule.default.setup({
    ...context,
    tool: {
      ...context.tool,
      transform: (edit) => {
        edit({
          add: (tool) => { registered[tool.name] = tool; },
          remove: (id) => { removed.push(id); },
          namespace: (namespace) => { namespaces.push(namespace); },
        });
      },
    },
    session: {
      ...context.session,
      hook: async (name, callback) => {
        const earlier = hooks[name];
        hooks[name] = earlier ? async (draft) => { await earlier(draft); await callback(draft); } : callback;
      },
    },
  });
  return registered;
};
