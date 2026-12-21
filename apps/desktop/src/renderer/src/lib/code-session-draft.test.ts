import type { ProjectWithWorktrees } from '@singularity/contracts';
import { describe, expect, it } from 'vitest';
import {
  filterBranches,
  formatShortPath,
  resolveEffectiveBaseBranch,
  resolveEffectiveWorktree,
} from './code-session-draft';

const sampleProject: ProjectWithWorktrees = {
  id: 'proj_1',
  workspaceId: 'ws_1',
  name: 'singularity',
  rootPath: '/Users/ryan/code/singularity',
  primaryWorktreeId: 'wt_primary',
  defaultBranch: 'main',
  createdAt: '2026-12-01T00:00:00.000Z',
  worktrees: [
    {
      id: 'wt_secondary',
      workspaceId: 'ws_1',
      projectId: 'proj_1',
      origin: 'managed',
      path: '/Users/ryan/.singularity/worktrees/proj_1/feat-x',
      branch: 'singularity/feat-x',
      createdByCodeSessionId: 'cs_1',
      createdAt: '2026-12-02T00:00:00.000Z',
    },
    {
      id: 'wt_primary',
      workspaceId: 'ws_1',
      projectId: 'proj_1',
      origin: 'mounted',
      path: '/Users/ryan/code/singularity',
      branch: 'main',
      createdByCodeSessionId: null,
      createdAt: '2026-12-01T00:00:00.000Z',
    },
  ],
};

describe('code-session-draft helpers', () => {
  it('filters branches case-insensitively and preserves order', () => {
    const branches = ['main', 'feat/New-UI', 'fix/auth', 'release/v1'];
    expect(filterBranches(branches, '')).toEqual(branches);
    expect(filterBranches(branches, '   ')).toEqual(branches);
    expect(filterBranches(branches, 'FEAT')).toEqual(['feat/New-UI']);
    expect(filterBranches(branches, 'v1')).toEqual(['release/v1']);
    expect(filterBranches(branches, 'nonexistent')).toEqual([]);
  });

  it('resolves effective base branch with default fallback and stale-selection guard', () => {
    const info = {
      branches: ['main', 'develop', 'feat/a'],
      currentBranch: 'develop',
      defaultBranch: 'main',
    };

    expect(resolveEffectiveBaseBranch('', info, sampleProject)).toBe('main');
    expect(resolveEffectiveBaseBranch('feat/a', info, sampleProject)).toBe('feat/a');
    // Stale selection not present in loaded branches falls back to defaultBranch
    expect(resolveEffectiveBaseBranch('deleted-branch', info, sampleProject)).toBe('main');
    // Unborn / empty branch list falls back to project defaultBranch
    expect(
      resolveEffectiveBaseBranch(
        '',
        { branches: [], currentBranch: null, defaultBranch: 'main' },
        sampleProject,
      ),
    ).toBe('main');
    // If defaultBranch is missing from branches, falls back to currentBranch
    expect(
      resolveEffectiveBaseBranch(
        '',
        { branches: ['develop', 'feat/a'], currentBranch: 'develop', defaultBranch: 'main' },
        sampleProject,
      ),
    ).toBe('develop');
  });

  it('resolves effective worktree preferring explicit selection, then primaryWorktreeId, then first', () => {
    expect(resolveEffectiveWorktree('', sampleProject)?.id).toBe('wt_primary');
    expect(resolveEffectiveWorktree('wt_secondary', sampleProject)?.id).toBe('wt_secondary');
    expect(resolveEffectiveWorktree('wt_missing', sampleProject)?.id).toBe('wt_primary');
    expect(
      resolveEffectiveWorktree('', { ...sampleProject, primaryWorktreeId: null })?.id,
    ).toBe('wt_secondary');
    expect(resolveEffectiveWorktree('', null)).toBeNull();
  });

  it('shortens macOS and Linux home paths to ~', () => {
    expect(formatShortPath('/Users/ryan/code/singularity')).toBe('~/code/singularity');
    expect(formatShortPath('/home/alice/repos/app')).toBe('~/repos/app');
    expect(formatShortPath('/Users/ryan')).toBe('~');
    expect(formatShortPath('/opt/work/repo')).toBe('/opt/work/repo');
  });
});
