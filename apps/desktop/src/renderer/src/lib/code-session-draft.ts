import type {
  ListProjectBranchesResponse,
  ProjectWithWorktrees,
  Worktree,
} from '@singularity/contracts';

export function filterBranches(branches: readonly string[], query: string): string[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...branches];
  return branches.filter((branch) => branch.toLowerCase().includes(q));
}

export function resolveEffectiveBaseBranch(
  selectedBranch: string,
  branchInfo: ListProjectBranchesResponse | null | undefined,
  project: ProjectWithWorktrees | null,
): string {
  const branches = branchInfo?.branches ?? [];
  if (selectedBranch) {
    if (branches.length === 0 || branches.includes(selectedBranch)) {
      return selectedBranch;
    }
  }
  const preferredDefault = branchInfo?.defaultBranch ?? project?.defaultBranch ?? '';
  if (preferredDefault && (branches.length === 0 || branches.includes(preferredDefault))) {
    return preferredDefault;
  }
  if (branchInfo?.currentBranch && branches.includes(branchInfo.currentBranch)) {
    return branchInfo.currentBranch;
  }
  return branches[0] ?? preferredDefault;
}

export function resolveEffectiveWorktree(
  selectedWorktreeId: string,
  project: ProjectWithWorktrees | null,
): Worktree | null {
  if (!project) return null;
  if (selectedWorktreeId) {
    const match = project.worktrees.find((wt) => wt.id === selectedWorktreeId);
    if (match) return match;
  }
  if (project.primaryWorktreeId) {
    const primary = project.worktrees.find((wt) => wt.id === project.primaryWorktreeId);
    if (primary) return primary;
  }
  return project.worktrees[0] ?? null;
}

export function formatShortPath(fullPath: string): string {
  const normalized = fullPath.trim();
  if (!normalized) return '';
  const homeMatch = normalized.match(/^\/(?:Users|home)\/[^/]+(\/.*)?$/);
  if (homeMatch) {
    return `~${homeMatch[1] ?? ''}`;
  }
  return normalized;
}
