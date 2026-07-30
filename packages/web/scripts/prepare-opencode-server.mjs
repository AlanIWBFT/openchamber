// external: https://github.com/anomalyco/opencode/blob/v2.3.2/packages/cli/vite.node.config.ts
import { helperOutput, windowsServiceHelpers } from '../../../scripts/lib/fork-server-helpers.mjs';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { retryKindPlugin } from './retry-kind-plugin.mjs';
import { wildcardMatchPlugin } from './wildcard-match-plugin.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const webRoot = path.resolve(__dirname, '..');
export const opencodeServerEntry = path.join(webRoot, 'opencode-server', 'serve.mjs');
const defaultOutputDir = path.join(webRoot, 'build', 'opencode-server');
const defaultCacheRoot = path.join(webRoot, '.cache', 'opencode-server');

const WEB_NATIVE_DEPENDENCIES = [
  '@lydell/node-pty',
  '@parcel/watcher',
  '@ff-labs/fff-node',
  '@opencode/pty',
];

export const packageDir = (name, fromDir) => {
  for (let dir = fromDir; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'node_modules', ...name.split('/'));
    if (fs.existsSync(path.join(candidate, 'package.json'))) return fs.realpathSync(candidate);
    if (path.dirname(dir) === dir) throw new Error(`Cannot find installed package ${name} from ${fromDir}`);
  }
};

export const readManifest = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));

export const tarballUrl = (name, version) => `https://registry.npmjs.org/${name}/-/${name.split('/').pop()}-${version}.tgz`;

export const fetchPackage = async ({ name, version }, cacheRoot, fallbackCacheRoots = []) => {
  const folder = `${name.replace('/', '+')}@${version}`;
  for (const candidateRoot of [cacheRoot, ...fallbackCacheRoots]) {
    const cachedPackage = path.join(candidateRoot, folder, 'package');
    if (fs.existsSync(path.join(cachedPackage, 'package.json'))) return cachedPackage;
  }
  const dir = path.join(cacheRoot, folder);
  const packageRoot = path.join(dir, 'package');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const url = tarballUrl(name, version);
  console.log(`[opencode-server] downloading ${name}@${version}`);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Failed to download ${url}: ${response.status} ${response.statusText}`);
  const archive = path.join(dir, 'package.tgz');
  fs.writeFileSync(archive, Buffer.from(await response.arrayBuffer()));
  const result = spawnSync('tar', ['-xzf', 'package.tgz'], { cwd: dir, encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw new Error(`Failed to extract ${archive}: ${result.stderr || result.error?.message}`);
  fs.rmSync(archive, { force: true });
  return packageRoot;
};

export const copy = (from, to, executable = false) => {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, { recursive: true, filter: (source) => !source.endsWith('.pdb') });
  if (executable && process.platform !== 'win32') fs.chmodSync(to, 0o755);
};

// external: https://github.com/anomalyco/opencode/blob/v2.3.2/packages/cli/vite.node.config.ts
const claudeAgentSdkPlugin = (sdkEntry) => ({
  name: 'claude-agent-sdk',
  setup(build) {
    build.onResolve({ filter: /^@anthropic-ai\/claude-agent-sdk$/ }, () => ({ path: sdkEntry }));
  },
});

const pluginOptionsPlugin = (rewritten) => ({
  name: 'opencode-plugin-options',
  setup(build) {
    build.onResolve({ filter: /^openchamber:plugin-secrets$/ }, () => ({ path: path.join(webRoot, 'opencode-server', 'plugin-secrets.mjs') }));
    build.onLoad({ filter: /[/\\]core[/\\]src[/\\]plugin[/\\]module\.ts$/ }, async (args) => {
      const code = await Bun.file(args.path).text();
      const revision = 'const revision = JSON.stringify([operation, server ? server.version : installed?.revision])';
      const effect = 'effect: (host) => plugin.effect({ ...host, options: operation.options })';
      if (!code.includes(revision) || !code.includes(effect)) throw new Error('Cannot locate OpenCode plugin revision and effect options');
      const resolved = `const __ocResolved = yield* Effect.promise(() => __ocResolvePluginOptions(operation.target, operation.options))
  const revision = __ocResolved?.revision !== undefined
    ? JSON.stringify([operation, server ? server.version : installed?.revision, __ocResolved.revision])
    : JSON.stringify([operation, server ? server.version : installed?.revision])`;
      const contents = `import { resolveOpenChamberPluginOptions as __ocResolvePluginOptions } from "openchamber:plugin-secrets";\n${code}`
        .replace(revision, resolved)
        .replace(effect, 'effect: (host) => plugin.effect({ ...host, options: __ocResolved?.options ?? operation.options })');
      rewritten.add(args.path);
      return { loader: 'ts', contents };
    });
  },
});

const mcpPoolCwdPlugin = (rewritten) => ({
  name: 'opencode-mcp-pool-cwd',
  setup(build) {
    build.onLoad({ filter: /[/\\]core[/\\]src[/\\]mcp[/\\](index|pool)\.ts$/ }, async (args) => {
      let code = new Bun.Transpiler({ loader: 'ts', target: 'node' }).transformSync(await Bun.file(args.path).text());
      const original = code;
      const sharedDirectory = 'spec.target.type === "local" && spec.target.config.cwd === undefined ? (globalThis.__openchamberMcpCwd?.(spec.directory) ?? spec.directory) : spec.directory';
      const poolAnchor = 'const open = (key, spec) => {';
      if (code.includes(poolAnchor)) {
        const start = code.indexOf(poolAnchor);
        const field = /spec,(\s*endpointLoads,\s*shared: true,)/y;
        field.lastIndex = code.indexOf('spec,', start);
        const match = field.lastIndex === -1 ? null : field.exec(code);
        if (!match) throw new Error('Cannot find MCP pooled connection spec');
        rewritten.add('shared-directory');
        code = `${code.slice(0, match.index)}spec: { ...spec, directory: ${sharedDirectory} },${match[1]}${code.slice(match.index + match[0].length)}`;
        const warning = 'input.spec.target.type === "local" && input.spec.target.config.cwd === undefined && !unfixed.has(input.spec.name)';
        if (!code.includes(warning)) throw new Error('Cannot find MCP unfixed cwd warning');
        code = code.replace(warning, `${warning} && globalThis.__openchamberIsChatDirectory?.(input.spec.directory) !== true`);
      }
      const keyCwd = 'resolveCwd(spec.directory, configuredCwd)';
      if (code.includes(keyCwd)) {
        rewritten.add('pool-key');
        code = code.replace(keyCwd, `resolveCwd(${sharedDirectory}, configuredCwd)`);
      }
      const anchor = 'const makeEntry = (name, config, started) => {';
      const pooledLine = 'const pooled = identity === undefined && config.protocol !== "legacy" && (config.type === "remote" ? config.pool !== false : config.pool === true && environment.local === true);';
      const makeEntryIdx = code.indexOf(anchor);
      if (makeEntryIdx === -1) return code === original ? undefined : { loader: 'js', contents: code };
      const pooledIdx = code.indexOf(pooledLine, makeEntryIdx);
      if (pooledIdx === -1) return undefined;
      rewritten.add('defaults');
      const pooledReplacement = 'const isChatDir = globalThis.__openchamberIsChatDirectory?.(location.directory) === true; const pooled = identity === undefined && config.protocol !== "legacy" && (config.type === "remote" ? config.pool !== false : environment.local === true && (config.pool === true || (isChatDir && config.pool !== false)));';
      return {
        loader: 'js',
        contents: `${code.slice(0, pooledIdx)}${pooledReplacement}${code.slice(pooledIdx + pooledLine.length)}`,
      };
    });
  },
});

const sqliteStatementsPlugin = (rewritten) => ({
  name: 'opencode-sqlite-statements',
  setup(build) {
    build.onResolve({ filter: /^openchamber:sqlite-statements$/ }, () => ({
      path: path.join(webRoot, 'opencode-server', 'sqlite-statements.mjs'),
    }));
    build.onResolve({ filter: /^openchamber:history-pack$/ }, () => ({
      path: path.join(webRoot, 'opencode-server', 'history-pack.mjs'),
    }));
    build.onLoad({ filter: /[/\\]@effect[/\\]sql-sqlite-node[/\\]dist[/\\]SqliteClient\.js$/ }, async (args) => {
      const code = await Bun.file(args.path).text();
      const cache = `const prepareCache = yield* Cache.makeWith(prepare, {
      capacity: options.prepareCacheSize ?? 200,
      timeToLive: exit => Exit.isSuccess(exit) ? prepareCacheTTL : Duration.zero
    });`;
      const lookup = 'Cache.get(prepareCache, sql)';
      const prepare = `const prepare = sql => Effect.try({
      try: () => db.prepare(sql),`;
      if (!code.includes(cache) || code.split(lookup).length !== 3 || !code.includes(prepare)) {
        throw new Error('SQLite preparation changed. Check whether cached queries still retain Effect fibers.');
      }
      const opened = 'setLoadExtensionEnabled(db, false);';
      const read = 'return statement.all(...params);';
      if (!code.includes(opened) || code.split(read).length !== 4) {
        throw new Error('SQLite reads changed. Every row must pass through the history unpacker.');
      }
      const next = code
        .replace(prepare, 'const prepare = (sql, source = db) => Effect.try({ try: () => source.prepare(sql),')
        .replace(cache, 'const cached = { prepare: cacheStatements(db, options.prepareCacheSize ?? 200, Duration.toMillis(prepareCacheTTL)) };')
        .replaceAll(lookup, 'prepare(sql, cached)')
        .replace(opened, `${opened}\n    const { unpackRows } = createUnpacker(db);`)
        .replaceAll(read, 'return unpackRows(statement.all(...params));');
      rewritten.add(args.path);
      return { loader: 'js', contents: `import { cacheStatements } from "openchamber:sqlite-statements";\nimport { createUnpacker } from "openchamber:history-pack";\n${next}` };
    });
  },
});

const CLIENT_TLS_AGENT = 'new Agent({ connect: {';

const clientTlsHttp1Plugin = (rewritten) => ({
  name: 'opencode-client-tls-http1',
  setup(build) {
    build.onLoad({ filter: /[/\\]core[/\\]src[/\\]effect[/\\]client-tls[/\\]client-tls\.node\.ts$/ }, async (args) => {
      const code = await Bun.file(args.path).text();
      if (!code.includes(CLIENT_TLS_AGENT)) return undefined;
      rewritten.add(args.path);
      return { loader: 'ts', contents: code.replace(CLIENT_TLS_AGENT, 'new Agent({ allowH2: false, connect: {') };
    });
  },
});

const workerUrlPlugin = (rewritten) => ({
  name: 'opencode-worker-urls',
  setup(build) {
    build.onLoad({ filter: /[/\\]core[/\\]src[/\\](image[/\\]photon|plugin[/\\]provider[/\\]claude-agent[/\\]claude[/\\]io)\.ts$/ }, async (args) => {
      const code = await Bun.file(args.path).text();
      let next = code;
      if (next.includes('"./photon-worker.js"')) {
        next = next.replaceAll('"./photon-worker.js"', '"./photon-worker.mjs"');
        rewritten.add('photon-worker');
      }
      if (next.includes('"./claude-folder-worker.js"')) {
        next = next.replaceAll('"./claude-folder-worker.js"', '"./claude-folder-worker.mjs"');
        rewritten.add('claude-folder-worker');
      }
      if (next === code) return undefined;
      return { loader: 'ts', contents: next };
    });
  },
});

const v1MigrationPlugin = (coreDir) => ({
  name: 'opencode-v1-migration',
  setup(build) {
    const migration = path.join(coreDir, 'src', 'database', 'v1-migration.bun.ts');
    if (!fs.existsSync(migration)) throw new Error(`@opencode/core no longer ships its 1.x session import: ${migration}`);
    build.onResolve({ filter: /^#v1-migration$/ }, () => ({ path: migration }));
    build.onResolve({ filter: /^bun:sqlite$/ }, () => ({ path: path.join(webRoot, 'opencode-server', 'bun-sqlite.mjs') }));
    build.onLoad({ filter: /[/\\]database[/\\]v1-migration\.bun\.ts$/ }, async (args) => {
      const code = await Bun.file(args.path).text();
      const contents = code.replaceAll('new Bun.CryptoHasher("sha256")', 'createHash("sha256")');
      if (contents === code || /\bBun\./.test(contents)) throw new Error('Failed to rewrite the 1.x session import for Node');
      return { loader: 'ts', contents: `import { createHash } from "node:crypto"\n${contents}` };
    });
  },
});

const undiciPlugin = {
  name: 'opencode-undici',
  setup(build) {
    build.onResolve({ filter: /^undici(?:\/|$)/ }, (args) => ({
      path: path.join(packageDir('undici', webRoot), args.path === 'undici' ? 'index.js' : args.path.slice('undici/'.length)),
    }));
  },
};

const assertUndiciNotOlder = (coreDir) => {
  const pinned = readManifest(webRoot).dependencies?.undici;
  const expected = readManifest(coreDir).dependencies?.undici;
  if (!expected) throw new Error('@opencode/core no longer lists undici in dependencies');
  if (Bun.semver.order(pinned, expected) < 0) {
    throw new Error(`packages/web/package.json pins undici ${pinned}, older than the ${expected} @opencode/core names`);
  }
};

const nativeLoaderPlugin = {
  name: 'opencode-native-loaders',
  setup(build) {
    build.onResolve({ filter: /^@parcel\/watcher\/wrapper\.js$/ }, () => ({ path: path.join(packageDir('@parcel/watcher', webRoot), 'wrapper.js') }));
    build.onResolve({ filter: /^jsonc-parser$/ }, (args) => {
      const umd = Bun.resolveSync(args.path, path.dirname(args.importer));
      const esm = umd.replace(/([/\\])umd([/\\])main\.js$/, '$1esm$2main.js');
      if (esm === umd || !fs.existsSync(esm)) throw new Error(`Unexpected jsonc-parser entry: ${umd}`);
      return { path: esm };
    });
    build.onLoad({ filter: /[/\\]ffi-rs[/\\]index\.js$/ }, async (args) => {
      const code = await Bun.file(args.path).text();
      const start = code.indexOf('if (!nativeBinding) {');
      if (start === -1) throw new Error('Failed to rewrite the ffi-rs native binding loader');
      return {
        loader: 'js',
        contents: `const unavailable = () => { throw new Error("ffi-rs native binding unavailable") }
const nativeBinding = globalThis.__OPENCODE_FFF_FFI ?? {
  DataType: new Proxy({}, { get: (target, key) => target[key] ?? key }),
  PointerType: {}, FFITypeTag: {},
  open: unavailable, close: unavailable, load: unavailable, isNullPointer: unavailable, createPointer: unavailable,
  restorePointer: unavailable, unwrapPointer: unavailable, wrapPointer: unavailable, freePointer: unavailable,
}
const loadError = undefined
${code.slice(start)}`,
      };
    });
    build.onLoad({ filter: /[/\\]fff-node[/\\]dist[/\\]src[/\\]binary\.js$/ }, async (args) => {
      const code = await Bun.file(args.path).text();
      const contents = code.replace('export function findBinary() {', 'export function findBinary() { if (process.env.FFF_BINARY_PATH) return process.env.FFF_BINARY_PATH;');
      if (contents === code) throw new Error('Failed to rewrite the FFF binary loader');
      return { loader: 'js', contents };
    });
    build.onLoad({ filter: /[/\\]turndown[/\\]lib[/\\]turndown\.es\.js$/ }, async (args) => {
      const code = await Bun.file(args.path).text();
      const contents = code.replace("    var domino = require('@mixmark-io/domino');", '');
      if (contents === code) throw new Error("Failed to rewrite Turndown's Domino require");
      return { loader: 'js', contents: `import domino from "@mixmark-io/domino"\n${contents}` };
    });
  },
};

export const bundleOpenCodeServer = async ({
  packageRoot = webRoot,
  outputDir = defaultOutputDir,
  cacheRoot = defaultCacheRoot,
  fallbackCacheRoots = [],
  entry = opencodeServerEntry,
} = {}) => {
  const source = process.env.OPENCHAMBER_OPENCODE_SOURCE_DIR;
  if (!source) throw new Error('Set OPENCHAMBER_OPENCODE_SOURCE_DIR to the OpenChamber fork of OpenCode before packaging.');
  const serverDir = path.join(source, 'packages/server');
  const coreDir = packageDir('@opencode/core', serverDir);
  const pinnedVersion = readManifest(packageRoot).devDependencies?.['@opencode/server'];
  const serverVersion = readManifest(serverDir).version;
  if (!pinnedVersion || serverVersion !== pinnedVersion) {
    throw new Error(`Installed @opencode/server ${serverVersion} does not match the pinned ${pinnedVersion}; run bun install.`);
  }

  assertUndiciNotOlder(coreDir);
  assertWebNativeDependenciesMatch(coreDir, source);

  const assetsDir = path.join(outputDir, 'assets');
  fs.rmSync(outputDir, { recursive: true, force: true });
  fs.mkdirSync(assetsDir, { recursive: true });

  const claudeAgentSdk = { name: '@anthropic-ai/claude-agent-sdk', version: readManifest(coreDir).peerDependencies?.['@anthropic-ai/claude-agent-sdk'] };
  if (!claudeAgentSdk.version) throw new Error('@opencode/core no longer names its Claude Agent SDK version');
  const claudeAgentSdkDir = await fetchPackage(claudeAgentSdk, cacheRoot, fallbackCacheRoots);
  const claudeAgentSdkEntry = path.join(claudeAgentSdkDir, readManifest(claudeAgentSdkDir).exports['.'].default);

  const retryKinds = new Set();
  const mcpPoolCwds = new Set();
  const workerUrls = new Set();
  const clientTlsAgents = new Set();
  const sqliteClients = new Set();
  const rewrittenPluginOptions = new Set();
  const wildcardMatches = new Set();
  const forkSource = {
    name: 'openchamber-local-opencode',
    setup(build) {
      build.onResolve({ filter: /^(?:@opencode\/|@effect\/|effect(?:\/|$))/ }, (args) =>
        path.dirname(args.importer) === path.dirname(entry) ? { path: Bun.resolveSync(args.path, path.join(source, 'packages/cli')) } : undefined);
    },
  };
  const result = await Bun.build({
    entrypoints: [entry],
    throw: false,
    outdir: outputDir,
    target: 'node',
    format: 'esm',
    splitting: true,
    minify: true,
    sourcemap: 'none',
    metafile: true,
    naming: { entry: '[name].mjs', chunk: 'chunks/[name]-[hash].mjs', asset: 'chunks/[name]-[hash].[ext]' },
    conditions: ['node'],
    define: {
      __OPENCODE_SERVER_VERSION__: JSON.stringify(serverVersion),
      'process.env.WS_NO_BUFFER_UTIL': JSON.stringify('1'),
      'process.env.NODE_ENV': 'process.env.NODE_ENV',
    },
    plugins: [
      forkSource,
      pluginOptionsPlugin(rewrittenPluginOptions),
      claudeAgentSdkPlugin(claudeAgentSdkEntry),
      retryKindPlugin(retryKinds),
      wildcardMatchPlugin(wildcardMatches),
      mcpPoolCwdPlugin(mcpPoolCwds),
      workerUrlPlugin(workerUrls),
      clientTlsHttp1Plugin(clientTlsAgents),
      undiciPlugin,
      sqliteStatementsPlugin(sqliteClients),
      v1MigrationPlugin(coreDir),
      nativeLoaderPlugin,
    ],
  });
  if (!result.success) {
    for (const message of result.logs) console.error(message);
    throw new Error('Bundling the OpenCode server failed');
  }
  if (retryKinds.size !== 2) throw new Error('Failed to pass the request kind and session model to the OpenCode retry hook');
  if (wildcardMatches.size !== 1) throw new Error('Failed to replace the OpenCode wildcard regex');
  if (clientTlsAgents.size === 0) throw new Error('Failed to keep the client-certificate agent on HTTP/1.1');
  if (!sqliteClients.size) throw new Error('Failed to isolate SQLite statements from request contexts');
  if (rewrittenPluginOptions.size === 0) throw new Error('Failed to rewrite OpenCode plugin option resolution');
  for (const part of ['defaults', 'shared-directory', 'pool-key']) {
    if (!mcpPoolCwds.has(part)) throw new Error(`Failed to rewrite MCP pooling ${part}`);
  }
  if (!workerUrls.has('photon-worker') || !workerUrls.has('claude-folder-worker')) {
    throw new Error(`Failed to rewrite OpenCode worker URLs (found: ${[...workerUrls].join(', ') || 'none'})`);
  }

  const workerEntries = [
    path.join(coreDir, 'src', 'image', 'photon-worker.ts'),
    path.join(coreDir, 'src', 'plugin', 'provider', 'claude-agent', 'claude', 'claude-folder-worker.ts'),
    path.join(webRoot, 'opencode-server', 'history-compact.mjs'),
  ];
  for (const workerEntry of workerEntries) {
    if (!fs.existsSync(workerEntry)) throw new Error(`Missing OpenCode worker entrypoint: ${workerEntry}`);
  }
  const workerResult = await Bun.build({
    entrypoints: workerEntries,
    outdir: path.join(outputDir, 'chunks'),
    target: 'node',
    format: 'esm',
    splitting: false,
    metafile: true,
    minify: true,
    sourcemap: 'none',
    naming: { entry: '[name].mjs' },
    conditions: ['node'],
    define: {
      __OPENCODE_SERVER_VERSION__: JSON.stringify(serverVersion),
      'process.env.WS_NO_BUFFER_UTIL': JSON.stringify('1'),
      'process.env.NODE_ENV': 'process.env.NODE_ENV',
    },
    plugins: [claudeAgentSdkPlugin(claudeAgentSdkEntry), nativeLoaderPlugin],
  });
  if (!workerResult.success) {
    for (const message of workerResult.logs) console.error(message);
    throw new Error('Bundling the OpenCode worker threads failed');
  }

  const inputs = [...Object.keys(result.metafile.inputs), ...Object.keys(workerResult.metafile.inputs)];
  for (const name of ['packages/server/src/process.ts', 'packages/protocol/src/distribution.ts']) {
    if (!inputs.some(input => path.resolve(input) === path.resolve(source, name))) throw new Error(`Bundle does not include local ${name}`);
  }

  const photonDir = packageDir('@silvia-odwyer/photon-node', coreDir);
  copy(path.join(photonDir, 'photon_rs_bg.wasm'), path.join(assetsDir, 'photon_rs_bg.wasm'));

  return { source, inputs, coreDir, serverDir, serverVersion, outputDir, assetsDir, photonFile: path.join(photonDir, 'photon_rs_bg.wasm'), photonWasm: 'photon_rs_bg.wasm' };
};

const assertWebNativeDependenciesMatch = (coreDir, source) => {
  const webManifest = readManifest(webRoot);
  const coreManifest = readManifest(coreDir);
  const catalog = readManifest(source).workspaces.catalog;
  for (const name of WEB_NATIVE_DEPENDENCIES) {
    const declared = coreManifest.dependencies?.[name];
    const named = declared === 'catalog:' ? catalog?.[name] : declared;
    const pinned = webManifest.dependencies?.[name];
    if (!named) throw new Error(`@opencode/core no longer lists ${name} in dependencies`);
    if (!pinned) throw new Error(`packages/web/package.json must list ${name} in dependencies`);
    const bundled = readManifest(packageDir(name, name === '@parcel/watcher' ? webRoot : coreDir)).version;
    if (pinned !== bundled) {
      throw new Error(`packages/web/package.json pins ${name} to ${pinned}, but the bundle takes its JavaScript from ${bundled}. Pin ${named}, which @opencode/core names, or set ${pinned} in the root package.json overrides too`);
    }
    if (Bun.semver.order(pinned, named) < 0) {
      throw new Error(`The override holds ${name} at ${pinned}, older than the ${named} @opencode/core names. Remove it and pin ${named}`);
    }
  }
};

const prepareWebOpenCodeServer = async () => {
  if (process.env.OPENCHAMBER_SKIP_BUNDLED_OPENCODE_SERVER === '1') {
    console.log('[web] skipping bundled OpenCode server (OPENCHAMBER_SKIP_BUNDLED_OPENCODE_SERVER=1)');
    return;
  }
  const { distribution } = await import('@opencode/protocol/distribution');
  if (distribution !== 'openchamber') throw new Error('Link the fork SDK before packaging Web.');
  const electronCacheRoot = path.resolve(webRoot, '..', 'electron', '.cache', 'opencode-server');
  const { source, serverVersion, assetsDir, photonWasm } = await bundleOpenCodeServer({
    packageRoot: webRoot,
    outputDir: defaultOutputDir,
    cacheRoot: defaultCacheRoot,
    fallbackCacheRoots: [electronCacheRoot],
  });
  const helpers = Object.fromEntries(windowsServiceHelpers.map(helper => {
    const file = helperOutput(source, helper);
    if (!fs.existsSync(file)) throw new Error(`Missing fork helper for Windows: ${file}. Prepare the Windows service helpers before packing Web.`);
    copy(file, path.join(assetsDir, path.basename(file)));
    return [helper.key, path.basename(file)];
  }));
  fs.writeFileSync(
    path.join(assetsDir, 'manifest.json'),
    `${JSON.stringify({ distribution: 'openchamber', version: serverVersion, mode: 'node_modules', photonWasm, ...helpers }, null, 2)}\n`,
  );
  console.log(`[web] prepared OpenCode server ${serverVersion}: ${path.relative(webRoot, defaultOutputDir)}`);
};

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  prepareWebOpenCodeServer().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
