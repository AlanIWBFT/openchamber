interface GitStatusFile {
  path: string;
  index: string;
  working_dir: string;
  previousPath?: string;
}

export interface GitMergeInProgress {
  head: string;
  message: string;
}

export interface GitRebaseInProgress {
  headName: string;
  onto: string;
}

export interface GitRemoteComparison {
  remote: string;
  branch: string;
  ahead: number;
  behind: number;
}

export interface GitStatus {
  isGitRepository?: boolean;
  current: string;
  tracking: string | null;
  ahead: number;
  behind: number;
  aheadBase?: string | null;
  upstreamComparison?: GitRemoteComparison | null;
  files: GitStatusFile[];
  isClean: boolean;
  unborn?: boolean;
  diffStats?: {
    staged: Record<string, { insertions: number; deletions: number }>;
    working: Record<string, { insertions: number; deletions: number }>;
  };
  mergeInProgress?: GitMergeInProgress | null;
  rebaseInProgress?: GitRebaseInProgress | null;
  attentionReason?: 'merge' | 'rebase' | 'cherry-pick' | 'revert' | 'bisect' | null;
}

export interface GitUnpushedBranchCounts {
  counts: Record<string, number>;
}
