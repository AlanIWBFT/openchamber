import { isPlainObject, isString } from '../shared/guards.js';
import type { Application, Request, Response } from '../shared/http-contracts.js';
import type { createBindingService } from '../source-control/binding-service.js';
import type { createNetworkOperations } from './network-operations.js';
import { createSubmoduleWorkReader } from './worktree-submodule-work.js';
import { fetchMissingRangeRef, prepareRangeFetch } from './range-fetch.js';

type GitLibraries = typeof import('./index.js');

export interface GitRangeRouteDependencies {
  sendNetworkOperationError?: (req: Request, res: Response, error: Error) => Response;
  networkOperations?: ReturnType<typeof createNetworkOperations> | undefined;
  getSourceControlBinding?: ReturnType<typeof createBindingService>['get'] | undefined;
}

const resolveQueryString = (value: Request['query'][string]): string | null => {
  if (isString(value)) {
    const trimmed = value.trim();
    return trimmed || null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (isString(item) && item.trim()) return item.trim();
    }
  }
  return null;
};

const formatErrorMessage = (fallback: string, error: Error | null): string =>
  error?.message || fallback;

export function registerGitRangeRoutes(
  app: Application,
  getGitLibraries: () => Promise<GitLibraries>,
  dependencies: GitRangeRouteDependencies = {},
): void {
  const missing = (response: Response) => (ref: { directory: string; remote: string; branch: string }) => fetchMissingRangeRef({ ...dependencies, ...ref, response });

  app.get('/api/git/range-diff', async (req, res) => {
    const { getRangeDiff } = await getGitLibraries();
    try {
      const directory = req.query.directory;
      if (!directory || !isString(directory)) {
        return res.status(400).json({ error: 'directory parameter is required' });
      }

      const base = req.query.base;
      const head = req.query.head;
      if (!base || !isString(base) || !head || !isString(head)) {
        return res.status(400).json({ error: 'base and head parameters are required' });
      }

      const pathParam = isString(req.query.path) && req.query.path ? req.query.path : undefined;
      const context = req.query.context ? parseInt(String(req.query.context), 10) : undefined;
      const previousPath = String(req.query.previousPath ?? '') || undefined;

      const diff = await getRangeDiff(directory, {
        base,
        head,
        includeWorkingTree: req.query.includeWorkingTree === 'true',
        path: pathParam,
        previousPath,
        contextLines: Number.isFinite(context) ? context : 3,
        fetchMissingRef: missing(res),
      });

      res.json({ diff });
    } catch (error) {
      if (error instanceof Error && 'rangeFetch' in error && dependencies.sendNetworkOperationError) return dependencies.sendNetworkOperationError(req, res, error);
      console.error('Failed to get git range diff:', error);
      res.status(500).json({ error: formatErrorMessage('Failed to get git range diff', error instanceof Error ? error : null) });
    }
  });

  app.get('/api/git/range-file-versions', async (req, res) => {
    const { getRangeFileVersions } = await getGitLibraries();
    try {
      const directory = resolveQueryString(req.query.directory);
      const [base, head, filePath] = [req.query.base, req.query.head, req.query.path].map((value) => String(value ?? ''));
      if (!directory) {
        return res.status(400).json({ error: 'directory parameter is required' });
      }
      if (!base || !head || !filePath) {
        return res.status(400).json({ error: 'base, head and path parameters are required' });
      }
      const previousPath = String(req.query.previousPath ?? '') || undefined;
      res.json(await getRangeFileVersions(directory, { base, head, path: filePath, previousPath, includeWorkingTree: req.query.includeWorkingTree === 'true', fetchMissingRef: missing(res) }));
    } catch (error) {
      if (error instanceof Error && 'rangeFetch' in error && dependencies.sendNetworkOperationError) return dependencies.sendNetworkOperationError(req, res, error);
      console.error('Failed to read file versions:', error);
      res.status(500).json({ error: formatErrorMessage('Failed to read file versions', error instanceof Error ? error : null) });
    }
  });

  app.get('/api/git/blame', async (req, res) => {
    const { getBlame } = await getGitLibraries();
    try {
      const directory = resolveQueryString(req.query.directory);
      const filePath = String(req.query.path ?? '');
      if (!directory || !filePath) {
        return res.status(400).json({ error: 'directory and path parameters are required' });
      }
      res.json(await getBlame(directory, filePath));
    } catch (error) {
      const notFound = error instanceof Error && 'code' in error && error.code === 'path_not_found';
      if (!notFound) console.error('Failed to read git blame:', error);
      res.status(notFound ? 404 : 500).json({ error: formatErrorMessage('Failed to read git blame', error instanceof Error ? error : null) });
    }
  });

  app.get('/api/git/branch-base', async (req, res) => {
    const { getBranchBase } = await getGitLibraries();
    try {
      const directory = resolveQueryString(req.query.directory);
      if (!directory) {
        return res.status(400).json({ error: 'directory parameter is required' });
      }

      const branch = resolveQueryString(req.query.branch);
      if (!branch) {
        return res.status(400).json({ error: 'branch parameter is required' });
      }

      const result = await getBranchBase(directory, branch);
      res.json(result);
    } catch (error) {
      console.error('Failed to get branch base:', error);
      res.status(500).json({ error: formatErrorMessage('Failed to get branch base', error instanceof Error ? error : null) });
    }
  });

  app.get('/api/git/range-files', async (req, res) => {
    const { getRangeFiles } = await getGitLibraries();
    try {
      const directory = resolveQueryString(req.query.directory);
      if (!directory) {
        return res.status(400).json({ error: 'directory parameter is required' });
      }

      const base = resolveQueryString(req.query.base);
      const head = resolveQueryString(req.query.head);
      if (!base || !head) {
        return res.status(400).json({ error: 'base and head parameters are required' });
      }

      const files = await getRangeFiles(directory, { base, head, includeWorkingTree: req.query.includeWorkingTree === 'true', fetchMissingRef: missing(res) });
      res.json({ files });
    } catch (error) {
      if (error instanceof Error && 'rangeFetch' in error && dependencies.sendNetworkOperationError) return dependencies.sendNetworkOperationError(req, res, error);
      console.error('Failed to get git range files:', error);
      res.status(500).json({ error: formatErrorMessage('Failed to get git range files', error instanceof Error ? error : null) });
    }
  });

  app.get('/api/git/worktrees/submodule-work', async (req, res) => {
    const directory = resolveQueryString(req.query.directory);
    if (!directory) return res.status(400).json({ error: 'directory parameter is required' });
    try {
      const { runGitCommand } = await getGitLibraries();
      const { uncommitted, unpushed } = await createSubmoduleWorkReader(runGitCommand)(directory);
      res.json({ uncommitted, unpushed });
    } catch (error) {
      console.error('Failed to read the work in the worktree submodules:', error);
      res.status(500).json({ error: formatErrorMessage('Failed to read the work in the worktree submodules', error instanceof Error ? error : null) });
    }
  });

  app.post('/api/git/refresh-remote-ref', async (req, res) => {
    const { refreshRemoteRef } = await getGitLibraries();
    try {
      const directory = resolveQueryString(req.query.directory);
      if (!directory) {
        return res.status(400).json({ error: 'directory parameter is required' });
      }

      const body = isPlainObject(req.body) ? req.body : {};
      const ref = body.ref;
      if (!ref || !isString(ref)) {
        return res.status(400).json({ error: 'ref parameter is required' });
      }

      const controller = new AbortController();
      const cancel = () => controller.abort();
      if (res.destroyed) cancel();
      res.once('close', cancel);
      const result = await refreshRemoteRef(directory, ref, { force: body.force === true, signal: controller.signal,
        prepareFetch: (directory, { remote, branch }) => prepareRangeFetch({ ...dependencies, directory, remote, branch }),
      })
        .finally(() => res.off('close', cancel));
      if (controller.signal.aborted) return;
      res.json(result);
    } catch (error) {
      console.error('Failed to refresh remote git ref:', error);
      if (error instanceof Error && 'rangeFetch' in error && dependencies.sendNetworkOperationError) return dependencies.sendNetworkOperationError(req, res, error);
      res.status(500).json({ error: formatErrorMessage('Failed to refresh remote git ref', error instanceof Error ? error : null) });
    }
  });
}
