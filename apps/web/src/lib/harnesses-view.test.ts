import { describe, expect, it } from 'vitest';
import type {
  AgentRun,
  CodeSessionMountDetail,
  CodeSessionSummary,
  Worktree,
} from '@singularity/contracts';
import {
  clampMcpApprovalTimeoutSec,
  clampMcpDefaultSyncTimeoutSec,
  computeHarnessesRailBadge,
  extractDistinctHarnesses,
  filterAndSortHarnessSessions,
  formatAllowedRootsText,
  formatRelativeTimestamp,
  formatRunDuration,
  getAgentWorkingDir,
  getAutonomyPolicyLabel,
  getHarnessName,
  matchesStatusFilter,
  parseAllowedRootsText,
  resolveHarnessAgentStatus,
  type HarnessFilterState,
} from './harnesses-view';

const T1 = '2026-12-30T10:00:00.000Z';
const T2 = '2026-12-30T10:02:00.000Z';
const T3 = '2026-12-30T10:05:00.000Z';

function makeWorktree(overrides: Partial<Worktree> = {}): Worktree {
  return {
    id: 'wt_1',
    workspaceId: 'ws_1',
    projectId: 'proj_1',
    origin: 'mounted',
    path: '/Users/ryan/github/singularity',
    branch: 'main',
    createdByCodeSessionId: null,
    createdAt: T1,
    ...overrides,
  };
}

function makeMount(overrides: Partial<CodeSessionMountDetail> = {}): CodeSessionMountDetail {
  const worktree = overrides.worktree ?? makeWorktree();
  return {
    workspaceId: 'ws_1',
    codeSessionId: 'cs_h1',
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
    id: 'cs_h1',
    workspaceId: 'ws_1',
    parentCodeSessionId: null,
    title: 'Review PR #58 auth flow',
    slug: 'review-pr-58',
    lifecycle: 'collaborative',
    providerProfileId: 'prof_codex',
    model: 'gpt-5-codex',
    effort: 'medium',
    autonomyPolicy: 'code_default',
    approvalRules: [],
    codeMode: 'unsupported',
    status: 'active',
    briefJson: null,
    linkedConversationId: null,
    linkedBotId: null,
    createdByActorKind: 'harness',
    createdByActorId: 'claude-code',
    externalCwd: null,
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

function makeRun(overrides: Partial<AgentRun> = {}): AgentRun {
  return {
    id: 'run_1',
    workspaceId: 'ws_1',
    codeSessionId: 'cs_h1',
    turnId: 'turn_1',
    initiatorKind: 'harness',
    initiatorId: 'claude-code',
    status: 'completed',
    output: 'Done',
    stopReason: 'end_turn',
    error: null,
    durationMs: 14_000,
    toolCallCount: 3,
    startedAt: T1,
    completedAt: T2,
    updatedAt: T2,
    ...overrides,
  };
}

function defaultFilters(overrides: Partial<HarnessFilterState> = {}): HarnessFilterState {
  return {
    tab: 'active',
    query: '',
    harnessName: 'all',
    providerProfileId: 'all',
    status: 'all',
    ...overrides,
  };
}

describe('harnesses-view metadata helpers', () => {
  it('resolves Harness display name with "mcp" fallback', () => {
    expect(getHarnessName({ createdByActorId: 'claude-code' })).toBe('claude-code');
    expect(getHarnessName({ createdByActorId: '  cursor  ' })).toBe('cursor');
    expect(getHarnessName({ createdByActorId: '' })).toBe('mcp');
    expect(getHarnessName({ createdByActorId: null })).toBe('mcp');
    expect(getHarnessName({})).toBe('mcp');
  });

  it('resolves working directory preferring externalCwd, then managed mount, then mounted mount', () => {
    const mountedWt = makeWorktree({
      id: 'wt_mounted',
      origin: 'mounted',
      path: '/Users/ryan/github/singularity',
    });
    const managedWt = makeWorktree({
      id: 'wt_managed',
      origin: 'managed',
      path: '/Users/ryan/.singularity/worktrees/proj_1/branch-a',
    });

    expect(
      getAgentWorkingDir({
        externalCwd: '/Users/ryan/github/singularity/apps/web',
        mounts: [makeMount({ worktree: managedWt })],
      }),
    ).toBe('/Users/ryan/github/singularity/apps/web');

    expect(
      getAgentWorkingDir({
        externalCwd: null,
        mounts: [makeMount({ worktree: mountedWt }), makeMount({ worktree: managedWt })],
      }),
    ).toBe('/Users/ryan/.singularity/worktrees/proj_1/branch-a');

    expect(
      getAgentWorkingDir({
        externalCwd: null,
        mounts: [makeMount({ worktree: mountedWt })],
      }),
    ).toBe('/Users/ryan/github/singularity');

    expect(getAgentWorkingDir({ externalCwd: null, mounts: [] })).toBeNull();
  });

  it('maps Autonomy Policy codes to canonical UI labels', () => {
    expect(getAutonomyPolicyLabel('code_default')).toBe('Supervised');
    expect(getAutonomyPolicyLabel('code_loose')).toBe('Auto');
  });
});

describe('resolveHarnessAgentStatus & matchesStatusFilter', () => {
  it('derives effective status across archived, waiting_approval, running, error, interrupted, completed, and idle', () => {
    expect(
      resolveHarnessAgentStatus(makeSession({ status: 'archived', runtimeState: 'running' })),
    ).toBe('archived');
    expect(resolveHarnessAgentStatus(makeSession({ runtimeState: 'waiting_approval' }))).toBe(
      'waiting_approval',
    );
    expect(resolveHarnessAgentStatus(makeSession({ runtimeState: 'running' }), 1)).toBe(
      'waiting_approval',
    );
    expect(resolveHarnessAgentStatus(makeSession({ runtimeState: 'running' }), 0)).toBe('running');
    expect(resolveHarnessAgentStatus(makeSession({ lastTurnStatus: 'failed' }))).toBe('error');
    expect(resolveHarnessAgentStatus(makeSession(), 0, makeRun({ status: 'failed' }))).toBe(
      'error',
    );
    expect(resolveHarnessAgentStatus(makeSession({ lastTurnStatus: 'interrupted' }))).toBe(
      'interrupted',
    );
    expect(resolveHarnessAgentStatus(makeSession(), 0, makeRun({ status: 'cancelled' }))).toBe(
      'interrupted',
    );
    expect(resolveHarnessAgentStatus(makeSession({ lastTurnStatus: 'completed' }))).toBe(
      'completed',
    );
    expect(resolveHarnessAgentStatus(makeSession())).toBe('idle');
  });

  it('matches status filters accurately', () => {
    expect(matchesStatusFilter('waiting_approval', 'all')).toBe(true);
    expect(matchesStatusFilter('waiting_approval', 'waiting_approval')).toBe(true);
    expect(matchesStatusFilter('running', 'waiting_approval')).toBe(false);
    expect(matchesStatusFilter('running', 'running')).toBe(true);
    expect(matchesStatusFilter('error', 'error')).toBe(true);
    expect(matchesStatusFilter('idle', 'idle')).toBe(true);
    expect(matchesStatusFilter('completed', 'idle')).toBe(true);
    expect(matchesStatusFilter('interrupted', 'idle')).toBe(true);
    expect(matchesStatusFilter('error', 'idle')).toBe(false);
  });
});

describe('extractDistinctHarnesses & filterAndSortHarnessSessions', () => {
  const humanSession = makeSession({
    id: 'cs_human',
    title: 'Human Agent',
    createdByActorKind: 'human',
    createdByActorId: null,
  });
  const waitingSession = makeSession({
    id: 'cs_waiting',
    title: 'Review PR #58 auth flow',
    createdByActorKind: 'harness',
    createdByActorId: 'claude-code',
    providerProfileId: 'prof_codex',
    runtimeState: 'waiting_approval',
    pendingApprovalCount: 1,
    updatedAt: T1,
  });
  const runningSession = makeSession({
    id: 'cs_running',
    title: 'Implement CLI stdio bridge',
    createdByActorKind: 'harness',
    createdByActorId: 'cursor',
    providerProfileId: 'prof_claude',
    externalCwd: '/Users/ryan/github/singularity/apps/cli',
    runtimeState: 'running',
    updatedAt: T2,
  });
  const failedSession = makeSession({
    id: 'cs_failed',
    title: 'Audit SQLite migrations',
    createdByActorKind: 'harness',
    createdByActorId: null,
    providerProfileId: 'prof_claude',
    runtimeState: 'idle',
    lastTurnStatus: 'failed',
    updatedAt: T3,
  });
  const archivedSession = makeSession({
    id: 'cs_archived',
    title: 'Archived audit run',
    createdByActorKind: 'harness',
    createdByActorId: 'codex',
    providerProfileId: 'prof_codex',
    status: 'archived',
    updatedAt: T3,
  });
  const harnessChild = makeSession({
    id: 'cs_harness_child',
    parentCodeSessionId: 'cs_running',
    title: 'Child worker',
    createdByActorKind: 'human',
    createdByActorId: 'cursor',
    providerProfileId: 'prof_claude',
    runtimeState: 'idle',
    lastTurnStatus: 'completed',
    updatedAt: T3,
  });

  const allSessions = [
    humanSession,
    waitingSession,
    runningSession,
    failedSession,
    archivedSession,
    harnessChild,
  ];
  const providerNameById = new Map([
    ['prof_codex', 'Codex'],
    ['prof_claude', 'Claude'],
  ]);

  it('extracts sorted unique harness names across harness-managed sessions only', () => {
    expect(extractDistinctHarnesses(allSessions)).toEqual([
      'claude-code',
      'codex',
      'cursor',
      'mcp',
    ]);
  });

  it('filters out non-harness sessions and sorts active rows by waiting_approval > running > error > completed/idle', () => {
    const active = filterAndSortHarnessSessions({
      sessions: allSessions,
      filters: defaultFilters(),
      providerNameById,
    });
    expect(active.map((s) => s.id)).toEqual([
      'cs_waiting',
      'cs_running',
      'cs_failed',
      'cs_harness_child',
    ]);

    const archived = filterAndSortHarnessSessions({
      sessions: allSessions,
      filters: defaultFilters({ tab: 'archived' }),
      providerNameById,
    });
    expect(archived.map((s) => s.id)).toEqual(['cs_archived']);
  });

  it('filters by query (title, cwd, harness, provider), harnessName, providerProfileId, and status', () => {
    expect(
      filterAndSortHarnessSessions({
        sessions: allSessions,
        filters: defaultFilters({ query: 'apps/cli' }),
        providerNameById,
      }).map((s) => s.id),
    ).toEqual(['cs_running']);

    expect(
      filterAndSortHarnessSessions({
        sessions: allSessions,
        filters: defaultFilters({ query: 'CLAUDE-CODE' }),
        providerNameById,
      }).map((s) => s.id),
    ).toEqual(['cs_waiting']);

    expect(
      filterAndSortHarnessSessions({
        sessions: allSessions,
        filters: defaultFilters({ harnessName: 'mcp' }),
        providerNameById,
      }).map((s) => s.id),
    ).toEqual(['cs_failed']);

    expect(
      filterAndSortHarnessSessions({
        sessions: allSessions,
        filters: defaultFilters({ providerProfileId: 'prof_codex' }),
        providerNameById,
      }).map((s) => s.id),
    ).toEqual(['cs_waiting']);

    expect(
      filterAndSortHarnessSessions({
        sessions: allSessions,
        filters: defaultFilters({ status: 'error' }),
        providerNameById,
      }).map((s) => s.id),
    ).toEqual(['cs_failed']);

    expect(
      filterAndSortHarnessSessions({
        sessions: allSessions,
        filters: defaultFilters({ status: 'idle' }),
        providerNameById,
      }).map((s) => s.id),
    ).toEqual(['cs_harness_child']);
  });
});

describe('computeHarnessesRailBadge', () => {
  it('returns none when idle, accent when running, and warn when waiting for Approval', () => {
    const humanRunning = makeSession({
      id: 'cs_human',
      createdByActorKind: 'human',
      runtimeState: 'waiting_approval',
      pendingApprovalCount: 3,
    });
    const archivedHarness = makeSession({
      id: 'cs_arch',
      status: 'archived',
      runtimeState: 'running',
    });
    const idleHarness = makeSession({ id: 'cs_idle', runtimeState: 'idle' });
    const runningHarness = makeSession({ id: 'cs_run', runtimeState: 'running' });
    const waitingHarness = makeSession({
      id: 'cs_wait',
      runtimeState: 'waiting_approval',
      pendingApprovalCount: 2,
    });

    expect(computeHarnessesRailBadge([humanRunning, archivedHarness, idleHarness])).toEqual({
      totalActive: 1,
      runningCount: 0,
      waitingApprovalCount: 0,
      pendingApprovalCount: 0,
      tone: 'none',
    });

    expect(computeHarnessesRailBadge([humanRunning, idleHarness, runningHarness])).toEqual({
      totalActive: 2,
      runningCount: 1,
      waitingApprovalCount: 0,
      pendingApprovalCount: 0,
      tone: 'accent',
    });

    expect(computeHarnessesRailBadge([runningHarness, waitingHarness])).toEqual({
      totalActive: 2,
      runningCount: 1,
      waitingApprovalCount: 1,
      pendingApprovalCount: 2,
      tone: 'warn',
    });

    // Live approval map can promote a running harness agent to warn
    expect(computeHarnessesRailBadge([runningHarness], { cs_run: 1 })).toEqual({
      totalActive: 1,
      runningCount: 0,
      waitingApprovalCount: 1,
      pendingApprovalCount: 1,
      tone: 'warn',
    });
  });
});

describe('time & MCP governance helpers', () => {
  it('formats relative timestamps and run durations deterministically', () => {
    const now = Date.parse('2026-12-30T10:10:00.000Z');
    expect(formatRelativeTimestamp('2026-12-30T10:09:58.000Z', now)).toBe('just now');
    expect(formatRelativeTimestamp('2026-12-30T10:09:46.000Z', now)).toBe('14s ago');
    expect(formatRelativeTimestamp('2026-12-30T10:08:00.000Z', now)).toBe('2m ago');
    expect(formatRelativeTimestamp('2026-12-30T07:00:00.000Z', now)).toBe('3h ago');
    expect(formatRelativeTimestamp('2026-12-28T10:10:00.000Z', now)).toBe('2d ago');
    expect(formatRelativeTimestamp('invalid', now)).toBe('');

    expect(formatRunDuration(400)).toBe('<1s');
    expect(formatRunDuration(14_000)).toBe('14s');
    expect(formatRunDuration(120_000)).toBe('2m');
    expect(formatRunDuration(145_000)).toBe('2m 25s');
    expect(formatRunDuration(3_720_000)).toBe('1h 2m');
    expect(formatRunDuration(Number.NaN)).toBe('0s');
  });

  it('parses/formats allowed roots and clamps MCP timeout settings to schema bounds', () => {
    expect(
      parseAllowedRootsText('  /Users/ryan/github \n\n /tmp/work \n /Users/ryan/github '),
    ).toEqual(['/Users/ryan/github', '/tmp/work']);
    expect(parseAllowedRootsText('   \n  ')).toEqual([]);
    expect(formatAllowedRootsText(['/a', '/b'])).toBe('/a\n/b');
    expect(formatAllowedRootsText(undefined)).toBe('');

    expect(clampMcpApprovalTimeoutSec(2)).toBe(10);
    expect(clampMcpApprovalTimeoutSec(300.4)).toBe(300);
    expect(clampMcpApprovalTimeoutSec(9999)).toBe(3600);
    expect(clampMcpApprovalTimeoutSec(Number.NaN)).toBe(300);

    expect(clampMcpDefaultSyncTimeoutSec(1)).toBe(5);
    expect(clampMcpDefaultSyncTimeoutSec(120.2)).toBe(120);
    expect(clampMcpDefaultSyncTimeoutSec(999)).toBe(300);
    expect(clampMcpDefaultSyncTimeoutSec(Number.NaN)).toBe(120);
  });
});
