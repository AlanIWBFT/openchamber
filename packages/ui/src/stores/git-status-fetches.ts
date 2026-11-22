import type { GitStatus } from '@/lib/api/types';
import type { GitStatusFetchMode, GitStatusReader, GitAPI } from './useGitStore';

export const inFlightStatusFetches = new Map<string, { promise: Promise<boolean>; statusMutationRevision: number }>();

export const inFlightPassiveStatusFetches = new Map<string, Promise<boolean>>();

export const getStatusFetchKey = (runtimeKey: string, directory: string, mode: GitStatusFetchMode, reader: GitStatusReader): string =>
  JSON.stringify([runtimeKey, directory, mode, reader]);

export const withPassiveStatusReader = (git: GitAPI): GitAPI => {
  if (!git.getPassiveGitStatus) {
    return git;
  }
  return { ...git, getGitStatus: git.getPassiveGitStatus };
};

const haveDiffStatsChanged = (
  previous?: GitStatus['diffStats'],
  next?: GitStatus['diffStats']
): boolean => {
  if (!previous && !next) return false;
  if (!previous || !next) return true;

  for (const scope of ['staged', 'working'] as const) {
    const previousScope = previous[scope] ?? {};
    const nextScope = next[scope] ?? {};
    const paths = new Set([...Object.keys(previousScope), ...Object.keys(nextScope)]);
    for (const path of paths) {
      const prevEntry = previousScope[path];
      const nextEntry = nextScope[path];

      if (!prevEntry && !nextEntry) continue;
      if (!prevEntry || !nextEntry) return true;
      if (
        prevEntry.insertions !== nextEntry.insertions ||
        prevEntry.deletions !== nextEntry.deletions
      ) {
        return true;
      }
    }
  }

  return false;
};

const haveRemoteComparisonChanged = (
  previous?: GitStatus['upstreamComparison'],
  next?: GitStatus['upstreamComparison']
): boolean => {
  if (!previous && !next) return false;
  if (!previous || !next) return true;

  return (
    previous.remote !== next.remote
    || previous.branch !== next.branch
    || previous.ahead !== next.ahead
    || previous.behind !== next.behind
  );
};

export const hasStatusChanged = (oldStatus: GitStatus | null, newStatus: GitStatus | null): boolean => {
  if (!oldStatus && !newStatus) return false;
  if (!oldStatus || !newStatus) return true;

  const oldFiles = oldStatus.files ?? [];
  const newFiles = newStatus.files ?? [];

  if (oldFiles.length !== newFiles.length) return true;
  if (oldStatus.ahead !== newStatus.ahead) return true;
  if (oldStatus.behind !== newStatus.behind) return true;
  if (oldStatus.current !== newStatus.current) return true;
  if (oldStatus.tracking !== newStatus.tracking) return true;
  if (oldStatus.isClean !== newStatus.isClean) return true;
  if (oldStatus.unborn !== newStatus.unborn) return true;
  if (
    newStatus.upstreamComparison !== undefined
    && haveRemoteComparisonChanged(oldStatus.upstreamComparison, newStatus.upstreamComparison)
  ) {
    return true;
  }

  const oldPaths = new Set(oldFiles.map(f => `${f.path}:${f.index}:${f.working_dir}`));
  for (const file of newFiles) {
    if (!oldPaths.has(`${file.path}:${file.index}:${file.working_dir}`)) {
      return true;
    }
  }

  if (newStatus.diffStats !== undefined && haveDiffStatsChanged(oldStatus.diffStats, newStatus.diffStats)) return true;

  return false;
};
