import { describe, expect, it } from 'vitest';
import type {
  CodeSessionMountDetail,
  CodeSessionSummary,
  PullRequestBinding,
  Worktree,
} from '@singularity/contracts';
import {
  COLLAPSED_PROJECTS_STORAGE_KEY,
  computeCollapsedProjectGlance,
  computePopoverPosition,
  getSessionBranchSummary,
  getSessionStatusDescriptor,
  isFailingPullRequestGlance,
  isOpenPullRequestGlance,
  loadCollapsedProjects,
  POPOVER_CLOSE_DELAY_MS,
  POPOVER_OPEN_DELAY_MS,
  pruneCollapsedProjects,
  saveCollapsedProjects,
  setProjectCollapsedInMap,
} from './code-rail-state';

const T1 = '2026-12-26T10:00:00.000Z';
const T2 = '2026-12-26T10:15:00.000Z';

function makeWorktree(overrides: Partial<Worktree> = {}): Worktree {
  return {
    id: 'wt_1',
    workspaceId: 'ws_1',
    projectId: 'proj_1',
    origin: 'managed',
    path: '/tmp/wt_1',
    branch: 'singularity/feature-a',
    createdByCodeSessionId: 'cs_1',
    createdAt: T1,
    ...overrides,
  };
}

function makeMount(overrides: Partial<CodeSessionMountDetail> = {}): CodeSessionMountDetail {
  const worktree = overrides.worktree ?? makeWorktree();
  return {
    workspaceId: 'ws_1',
    codeSessionId: 'cs_1',
    worktreeId: worktree.id,
    role: 'writer',
    mountedAt: T1,
    worktree,
    projectName: 'singularity',
    ...overrides,
  };
}

function makeSession(overrides: Partial<CodeSessionSummary> = {}): CodeSessionSummary {
  return {
    id: 'cs_1',
    workspaceId: 'ws_1',
    parentCodeSessionId: null,
    title: 'Refactor auth middleware',
    slug: 'refactor-auth',
    lifecycle: 'collaborative',
    providerProfileId: 'prof_1',
    model: null,
    effort: null,
    autonomyPolicy: 'code_default',
    approvalRules: [],
    codeMode: 'off',
    status: 'active',
    briefJson: null,
    linkedConversationId: null,
    linkedBotId: null,
    createdAt: T1,
    updatedAt: T2,
    mounts: [makeMount()],
    runtimeState: 'idle',
    lastTurnStatus: null,
    pendingApprovalCount: 0,
    pullRequestBindings: [],
    pinnedPullRequest: null,
    primaryPullRequest: null,
    childCount: 0,
    ...overrides,
  };
}

function makePr(overrides: Partial<PullRequestBinding> = {}): PullRequestBinding {
  return {
    host: 'github.com',
    owner: '0xrbell',
    repo: 'singularity',
    number: 42,
    url: 'https://github.com/0xrbell/singularity/pull/42',
    title: 'Implement collapsible project groups',
    state: 'OPEN',
    isDraft: false,
    glance: 'open',
    origin: 'lookup',
    githubUpdatedAt: T2,
    fetchedAt: T2,
    ...overrides,
  };
}

describe('collapsed project persistence helpers', () => {
  it('persists collapsed project IDs as a sorted JSON array and defaults to expanded', () => {
    const map = new Map<string, string>();
    const storage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, value);
      },
    };

    expect(COLLAPSED_PROJECTS_STORAGE_KEY).toBe('singularity.leftRail.collapsedProjects');
    expect(loadCollapsedProjects(storage)).toEqual({});
    expect(loadCollapsedProjects(null)).toEqual({});

    let state = setProjectCollapsedInMap({}, 'proj_b', true);
    state = setProjectCollapsedInMap(state, 'proj_a', true);
    saveCollapsedProjects(storage, state);

    expect(map.get(COLLAPSED_PROJECTS_STORAGE_KEY)).toBe('["proj_a","proj_b"]');
    expect(loadCollapsedProjects(storage)).toEqual({ proj_a: true, proj_b: true });

    state = setProjectCollapsedInMap(state, 'proj_a', false);
    saveCollapsedProjects(storage, state);
    expect(loadCollapsedProjects(storage)).toEqual({ proj_b: true });
  });

  it('gracefully handles malformed JSON and object format in storage', () => {
    const badStorage = {
      getItem: () => '{invalid-json',
      setItem: () => {},
    };
    expect(loadCollapsedProjects(badStorage)).toEqual({});

    const objectStorage = {
      getItem: () => JSON.stringify({ proj_1: true, proj_2: false }),
      setItem: () => {},
    };
    expect(loadCollapsedProjects(objectStorage)).toEqual({ proj_1: true });
  });

  it('prunes deleted project IDs from collapsed state', () => {
    expect(
      pruneCollapsedProjects({ proj_1: true, proj_2: true, proj_gone: true }, new Set(['proj_2'])),
    ).toEqual({ proj_2: true });
  });
});

describe('computeCollapsedProjectGlance', () => {
  it('counts active and archived standalone Agents while excluding Bot/conversation-managed Agents', () => {
    const standalone = makeSession({ id: 'cs_standalone' });
    const archived = makeSession({ id: 'cs_archived', status: 'archived' });
    const botManaged = makeSession({
      id: 'cs_bot',
      linkedBotId: 'bot_em',
      linkedConversationId: 'conv_em',
      runtimeState: 'running',
    });
    const botChild = makeSession({
      id: 'cs_bot_child',
      parentCodeSessionId: 'cs_bot',
      runtimeState: 'waiting_approval',
    });
    const otherProject = makeSession({
      id: 'cs_other',
      mounts: [makeMount({ worktree: makeWorktree({ id: 'wt_other', projectId: 'proj_2' }) })],
    });

    const glance = computeCollapsedProjectGlance({
      projectId: 'proj_1',
      sessions: [standalone, archived, botManaged, botChild, otherProject],
    });

    expect(glance).toEqual({
      activeCount: 1,
      archivedCount: 1,
      runningCount: 0,
      waitingApprovalCount: 0,
      failingPrCount: 0,
      openPrCount: 0,
      primaryPrGlance: null,
      urgency: 'none',
      ariaSummary: '1 active Agent',
    });
  });

  it('excludes Harness-managed Agents and their descendants from collapsed Project glance by default', () => {
    const standalone = makeSession({ id: 'cs_standalone', runtimeState: 'idle' });
    const harnessRoot = makeSession({
      id: 'cs_harness_root',
      createdByActorKind: 'harness',
      createdByActorId: 'cursor',
      runtimeState: 'waiting_approval',
      pendingApprovalCount: 2,
    });
    const harnessChild = makeSession({
      id: 'cs_harness_child',
      parentCodeSessionId: 'cs_harness_root',
      runtimeState: 'running',
    });

    const glance = computeCollapsedProjectGlance({
      projectId: 'proj_1',
      sessions: [standalone, harnessRoot, harnessChild],
      pendingApprovalCountBySession: { cs_harness_root: 2 },
    });

    expect(glance).toEqual({
      activeCount: 1,
      archivedCount: 0,
      runningCount: 0,
      waitingApprovalCount: 0,
      failingPrCount: 0,
      openPrCount: 0,
      primaryPrGlance: null,
      urgency: 'none',
      ariaSummary: '1 active Agent',
    });
  });

  it('prioritizes waiting approval > failing PR > running > open PR and uses live approval counts', () => {
    const readyPr = makePr({ number: 10, glance: 'ready' });
    const failingPr = makePr({ number: 11, glance: 'checks_failing' });
    const conflictPr = makePr({ number: 12, glance: 'conflicts' });
    const mergedPr = makePr({ number: 13, state: 'MERGED', glance: 'merged' });

    const idleMerged = makeSession({
      id: 'cs_merged',
      pullRequestBindings: [mergedPr],
      primaryPullRequest: mergedPr,
    });
    expect(
      computeCollapsedProjectGlance({ projectId: 'proj_1', sessions: [idleMerged] }).urgency,
    ).toBe('none');

    const openOnly = makeSession({
      id: 'cs_open',
      pullRequestBindings: [readyPr],
      primaryPullRequest: readyPr,
    });
    const openGlance = computeCollapsedProjectGlance({
      projectId: 'proj_1',
      sessions: [openOnly],
    });
    expect(openGlance.urgency).toBe('pr_open');
    expect(openGlance.primaryPrGlance).toBe('ready');

    const runningSession = makeSession({ id: 'cs_running', runtimeState: 'running' });
    const runningGlance = computeCollapsedProjectGlance({
      projectId: 'proj_1',
      sessions: [openOnly, runningSession],
    });
    expect(runningGlance.urgency).toBe('running');
    expect(runningGlance.runningCount).toBe(1);
    expect(runningGlance.primaryPrGlance).toBe('ready');

    const failingSession = makeSession({
      id: 'cs_fail',
      pullRequestBindings: [failingPr],
      primaryPullRequest: failingPr,
    });
    const conflictSession = makeSession({
      id: 'cs_conflict',
      pullRequestBindings: [conflictPr],
      primaryPullRequest: conflictPr,
    });
    const failingGlance = computeCollapsedProjectGlance({
      projectId: 'proj_1',
      sessions: [runningSession, failingSession, conflictSession],
    });
    expect(failingGlance.urgency).toBe('pr_failing');
    expect(failingGlance.failingPrCount).toBe(2);
    expect(failingGlance.primaryPrGlance).toBe('conflicts');

    const approvalGlance = computeCollapsedProjectGlance({
      projectId: 'proj_1',
      sessions: [runningSession, failingSession],
      pendingApprovalCountBySession: { cs_fail: 2 },
    });
    expect(approvalGlance.urgency).toBe('approval');
    expect(approvalGlance.waitingApprovalCount).toBe(1);
    expect(approvalGlance.ariaSummary).toContain('1 waiting for Approval');
  });

  it('classifies open vs failing PR glances cleanly', () => {
    expect(isFailingPullRequestGlance('conflicts')).toBe(true);
    expect(isFailingPullRequestGlance('checks_failing')).toBe(true);
    expect(isFailingPullRequestGlance('changes_requested')).toBe(true);
    expect(isFailingPullRequestGlance('ready')).toBe(false);
    expect(isOpenPullRequestGlance('open')).toBe(true);
    expect(isOpenPullRequestGlance('checks_pending')).toBe(true);
    expect(isOpenPullRequestGlance('merged')).toBe(false);
    expect(isOpenPullRequestGlance('closed')).toBe(false);
    expect(isOpenPullRequestGlance('draft')).toBe(false);
  });
});

describe('hover popover timing and viewport edge clamping', () => {
  it('uses hover-intent open (~150-250ms) and close (~120-180ms) delays', () => {
    expect(POPOVER_OPEN_DELAY_MS).toBeGreaterThanOrEqual(150);
    expect(POPOVER_OPEN_DELAY_MS).toBeLessThanOrEqual(250);
    expect(POPOVER_CLOSE_DELAY_MS).toBeGreaterThanOrEqual(120);
    expect(POPOVER_CLOSE_DELAY_MS).toBeLessThanOrEqual(180);
  });

  it('places to the right normally and clamps vertically near top and bottom viewport edges', () => {
    const normal = computePopoverPosition({
      anchorRect: { top: 200, right: 248, bottom: 230, left: 12 },
      panelWidth: 304,
      panelHeight: 190,
      viewportWidth: 1280,
      viewportHeight: 800,
    });
    expect(normal).toEqual({ left: 256, top: 194, placement: 'right' });

    // Near bottom edge: clamps so footer actions never clip below viewport
    const nearBottom = computePopoverPosition({
      anchorRect: { top: 720, right: 248, bottom: 750, left: 12 },
      panelWidth: 304,
      panelHeight: 220,
      viewportWidth: 1280,
      viewportHeight: 800,
    });
    expect(nearBottom.top).toBe(572); // 800 - 220 - 8
    expect(nearBottom.top + 220).toBeLessThanOrEqual(800 - 8);

    // Near top edge: clamps to top margin
    const nearTop = computePopoverPosition({
      anchorRect: { top: 4, right: 248, bottom: 34, left: 12 },
      panelWidth: 304,
      panelHeight: 180,
      viewportWidth: 1280,
      viewportHeight: 800,
    });
    expect(nearTop.top).toBe(8);
  });

  it('flips left or clamps horizontally when right side overflows narrow viewports', () => {
    const flipLeft = computePopoverPosition({
      anchorRect: { top: 120, right: 980, bottom: 150, left: 740 },
      panelWidth: 304,
      panelHeight: 180,
      viewportWidth: 1000,
      viewportHeight: 700,
    });
    expect(flipLeft.placement).toBe('left');
    expect(flipLeft.left).toBe(428); // 740 - 304 - 8

    // Very narrow viewport where neither right nor left fits cleanly: clamps within margins
    const clampedNarrow = computePopoverPosition({
      anchorRect: { top: 120, right: 248, bottom: 150, left: 12 },
      panelWidth: 304,
      panelHeight: 180,
      viewportWidth: 400,
      viewportHeight: 700,
    });
    expect(clampedNarrow.left).toBe(88); // 400 - 304 - 8
    expect(clampedNarrow.left + 304).toBeLessThanOrEqual(400 - 8);
  });
});

describe('popover session metadata helpers', () => {
  it('prefers managed worktree branch and counts extra mounts', () => {
    const primaryWt = makeWorktree({ id: 'wt_primary', origin: 'mounted', branch: 'main' });
    const managedWt = makeWorktree({
      id: 'wt_managed',
      origin: 'managed',
      branch: 'singularity/ui-polish',
    });

    const summary = getSessionBranchSummary({
      mounts: [makeMount({ worktree: primaryWt }), makeMount({ worktree: managedWt })],
    });
    expect(summary).toEqual({ branch: 'singularity/ui-polish', extraMountCount: 1 });

    expect(
      getSessionBranchSummary({
        mounts: [makeMount({ worktree: makeWorktree({ branch: null }) })],
      }),
    ).toEqual({ branch: 'HEAD', extraMountCount: 0 });

    expect(getSessionBranchSummary({ mounts: [] })).toBeNull();
  });

  it('derives crisp status descriptors for archived, approval, running, and idle states', () => {
    expect(
      getSessionStatusDescriptor({
        status: 'archived',
        runtimeState: 'idle',
        pendingApprovalCount: 2,
      }),
    ).toEqual({ label: 'Archived', tone: 'archived' });

    expect(
      getSessionStatusDescriptor(
        { status: 'active', runtimeState: 'waiting_approval', pendingApprovalCount: 1 },
        1,
      ),
    ).toEqual({ label: 'Approval', tone: 'approval' });

    expect(
      getSessionStatusDescriptor(
        { status: 'active', runtimeState: 'idle', pendingApprovalCount: 0 },
        3,
      ),
    ).toEqual({ label: '3 Approvals', tone: 'approval' });

    expect(
      getSessionStatusDescriptor({
        status: 'active',
        runtimeState: 'running',
        pendingApprovalCount: 0,
      }),
    ).toEqual({ label: 'Running', tone: 'running' });

    expect(
      getSessionStatusDescriptor({
        status: 'active',
        runtimeState: 'idle',
        pendingApprovalCount: 0,
      }),
    ).toEqual({ label: 'Idle', tone: 'idle' });
  });
});
