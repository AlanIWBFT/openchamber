import type { GitStatus } from './api/types';

const GIT_STATUS_CACHE_TTL_MS = 1200;

export const GIT_REPO_CHECK_CACHE_TTL_MS = 5000;

export const gitStatusCache = new Map<string, { value: GitStatus; expiresAt: number }>();

export const gitStatusInFlight = new Map<string, Promise<GitStatus>>();

const gitStatusCacheVersions = new Map<string, number>();

export const gitRepoCache = new Map<string, { value: boolean; expiresAt: number }>();

const normalizeDirectoryKey = (directory: string): string => directory.trim();

export const getDirectoryCacheKey = (runtimeKey: string, directory: string): string =>
  JSON.stringify([runtimeKey, normalizeDirectoryKey(directory)]);

export const getStatusCacheKey = (runtimeKey: string, directory: string, mode?: 'light'): string =>
  JSON.stringify([runtimeKey, normalizeDirectoryKey(directory), mode ?? 'full']);

export const getStatusCacheVersion = (runtimeKey: string, directory: string): number =>
  gitStatusCacheVersions.get(getDirectoryCacheKey(runtimeKey, directory)) ?? 0;

export const cacheGitStatus = (runtimeKey: string, directory: string, mode: 'light' | undefined, version: number, value: GitStatus, isGitRepository?: boolean): void => {
  if (getStatusCacheVersion(runtimeKey, directory) !== version) return;
  if (isGitRepository !== undefined) {
    gitRepoCache.set(getDirectoryCacheKey(runtimeKey, directory), { value: isGitRepository, expiresAt: Date.now() + GIT_REPO_CHECK_CACHE_TTL_MS });
  }
  gitStatusCache.set(getStatusCacheKey(runtimeKey, directory, mode), { value, expiresAt: Date.now() + GIT_STATUS_CACHE_TTL_MS });
};

export const clearGitStatusCache = (runtimeKey: string, directory: string): void => {
  const key = getDirectoryCacheKey(runtimeKey, directory);
  gitStatusCacheVersions.set(key, getStatusCacheVersion(runtimeKey, directory) + 1);
  for (const mode of [undefined, 'light'] as const) {
    const statusKey = getStatusCacheKey(runtimeKey, directory, mode);
    gitStatusCache.delete(statusKey);
    gitStatusInFlight.delete(statusKey);
  }
};
