import { getOctokitCacheIdentity } from './octokit.js';
import { isDiscoveryText } from './contracts.js';
import type { Octokit, DiscoveryPull as Pull, DiscoveryRepository as Repository, RemoteCandidate } from './contracts.js';

export const normalizeText = (value: string | null | undefined) => isDiscoveryText(value) ? value.trim() : '';

export const normalizeLower = (value: string | null | undefined) => normalizeText(value).toLowerCase();

export const normalizeRepoKey = (owner: string | undefined, repo: string | undefined) => {
  const normalizedOwner = normalizeLower(owner);
  const normalizedRepo = normalizeLower(repo);
  if (!normalizedOwner || !normalizedRepo) {
    return '';
  }
  return `${normalizedOwner}/${normalizedRepo}`;
};

export const scopedCacheKey = (octokit: Octokit, key: string) => {
  const identity = getOctokitCacheIdentity(octokit);
  return identity && key ? `${key}::${identity}` : key;
};

export const repoCacheKey = (repo: Repository | null | undefined, extra = '') => {
  const base = normalizeRepoKey(repo?.owner, repo?.repo);
  if (!base) {
    return '';
  }
  const host = normalizeLower(repo?.host) || 'github.com';
  const key = `${host}::${base}`;
  return extra ? `${key}::${extra}` : key;
};

export const parseTrackingRemoteName = (trackingBranch: string | null) => {
  const normalized = normalizeText(trackingBranch);
  if (!normalized) {
    return '';
  }
  const slashIndex = normalized.indexOf('/');
  if (slashIndex <= 0) {
    return '';
  }
  return normalized.slice(0, slashIndex).trim();
};

export const parseTrackingBranchName = (trackingBranch: string | null) => {
  const normalized = normalizeText(trackingBranch);
  if (!normalized) {
    return '';
  }
  const slashIndex = normalized.indexOf('/');
  if (slashIndex <= 0 || slashIndex >= normalized.length - 1) {
    return '';
  }
  return normalized.slice(slashIndex + 1).trim();
};

export const pushUnique = (collection: string[], value: string | null | undefined, keyFn = normalizeLower) => {
  const normalizedValue = normalizeText(value);
  if (!normalizedValue) {
    return;
  }
  const nextKey = keyFn(normalizedValue);
  if (!nextKey) {
    return;
  }
  if (collection.some((item) => keyFn(item) === nextKey)) {
    return;
  }
  collection.push(normalizedValue);
};

export const rankRemoteNames = (remoteNames: string[], explicitRemoteName: string, trackingRemoteName: string) => {
  const ranked: string[] = [];
  pushUnique(ranked, explicitRemoteName);

  if (trackingRemoteName) {
    pushUnique(ranked, trackingRemoteName);
  }

  pushUnique(ranked, 'origin');
  pushUnique(ranked, 'upstream');
  remoteNames.forEach((name) => pushUnique(ranked, name));
  return ranked;
};

const getHeadOwner = (pr: Pull) => {
  const repoOwner = normalizeText(pr?.head?.repo?.owner?.login);
  if (repoOwner) {
    return repoOwner;
  }
  const userOwner = normalizeText(pr?.head?.user?.login);
  if (userOwner) {
    return userOwner;
  }
  const headLabel = normalizeText(pr?.head?.label);
  const separatorIndex = headLabel.indexOf(':');
  if (separatorIndex > 0) {
    return headLabel.slice(0, separatorIndex).trim();
  }
  return '';
};

const getHeadRepoKey = (pr: Pull, fallbackRepoName: string) => {
  const repoOwner = normalizeText(pr?.head?.repo?.owner?.login);
  const repoName = normalizeText(pr?.head?.repo?.name);
  if (repoOwner && repoName) {
    return normalizeRepoKey(repoOwner, repoName);
  }
  const headLabel = normalizeText(pr?.head?.label);
  const separatorIndex = headLabel.indexOf(':');
  if (separatorIndex > 0) {
    const labelOwner = headLabel.slice(0, separatorIndex).trim();
    if (labelOwner && fallbackRepoName) {
      return normalizeRepoKey(labelOwner, fallbackRepoName);
    }
  }
  return '';
};

export const buildSourceMatcher = (sourceCandidates: RemoteCandidate[]) => {
  const repoRank = new Map<string, number>();
  const ownerRank = new Map<string, number>();

  sourceCandidates.forEach((candidate, index) => {
    const repoKey = normalizeRepoKey(candidate.repo?.owner, candidate.repo?.repo);
    if (repoKey && !repoRank.has(repoKey)) {
      repoRank.set(repoKey, index);
    }
    const owner = normalizeLower(candidate.repo?.owner);
    if (owner && !ownerRank.has(owner)) {
      ownerRank.set(owner, index);
    }
  });

  const matches = (pr: Pull, fallbackRepoName: string) => {
    const repoKey = getHeadRepoKey(pr, fallbackRepoName);
    if (repoKey && repoRank.has(repoKey)) {
      return true;
    }
    const owner = normalizeLower(getHeadOwner(pr));
    return Boolean(owner) && ownerRank.has(owner);
  };

  const compare = (left: Pull, right: Pull, fallbackRepoName: string) => {
    const leftRepoRank = repoRank.get(getHeadRepoKey(left, fallbackRepoName));
    const rightRepoRank = repoRank.get(getHeadRepoKey(right, fallbackRepoName));
    const leftRepoScore = leftRepoRank ?? Number.POSITIVE_INFINITY;
    const rightRepoScore = rightRepoRank ?? Number.POSITIVE_INFINITY;
    if (leftRepoScore !== rightRepoScore) {
      return leftRepoScore - rightRepoScore;
    }

    const leftOwnerRank = ownerRank.get(normalizeLower(getHeadOwner(left)));
    const rightOwnerRank = ownerRank.get(normalizeLower(getHeadOwner(right)));
    const leftOwnerScore = leftOwnerRank ?? Number.POSITIVE_INFINITY;
    const rightOwnerScore = rightOwnerRank ?? Number.POSITIVE_INFINITY;
    if (leftOwnerScore !== rightOwnerScore) {
      return leftOwnerScore - rightOwnerScore;
    }

    return 0;
  };

  return { matches, compare };
};
