import { describe, expect, it } from 'vitest';
import type {
  CodeSessionMountDetail,
  CodeSessionSummary,
  PullRequestBinding,
  SpawnChildSpec,
  Worktree,
} from '@singularity/contracts';
import {
  buildManualChildSpec,
  clampAgentIdleVacuumHours,
  clampBotAutonomousCycleLimit,
  clampCodeSpawnPause,
  counterpartJumpTarget,
  counterpartRowLabel,
  descendantSignal,
  detectSplitOwnsOverlap,
  editedSplitPayload,
  flattenCodeSessionRail,
  hasLiveDescendantTurn,
  isHarnessManagedSession,
  parentGlancePullRequest,
  parseSplitChildren,
  treePullRequestBindings,
  validateSplitSpecs,
} from './code-session-tree';

const T1 = '2026-12-24T10:00:00.000Z';
const T2 = '2026-12-24T10:05:00.000Z';

function makeWorktree(overrides: Partial<Worktree> = {}): Worktree {
  return {
    id: 'wt_1',
    workspaceId: 'ws_1',
    projectId: 'proj_1',
    origin: 'managed',
    path: '/tmp/wt_1',
    branch: 'singularity/parent',
    createdByCodeSessionId: 'cs_parent',
    createdAt: T1,
    ...overrides,
  };
}

function makeMount(overrides: Partial<CodeSessionMountDetail> = {}): CodeSessionMountDetail {
  const worktree = overrides.worktree ?? makeWorktree();
  return {
    workspaceId: 'ws_1',
    codeSessionId: 'cs_parent',
    worktreeId: worktree.id,
    role: 'writer',
    mountedAt: T1,
    worktree,
    projectName: 'singularity',
    ...overrides,
  };
}

function makeSummary(overrides: Partial<CodeSessionSummary> = {}): CodeSessionSummary {
  return {
    id: 'cs_parent',
    workspaceId: 'ws_1',
    parentCodeSessionId: null,
    title: 'Parent',
    slug: 'parent',
    lifecycle: 'collaborative',
    providerProfileId: 'prof_1',
    model: null,
    effort: null,
    autonomyPolicy: 'code_default',
    approvalRules: [],
    codeMode: 'off',
    status: 'active',
    briefJson: null,
    linkedConversationId: 'conv_1',
    linkedBotId: 'bot_1',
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

function makeBinding(overrides: Partial<PullRequestBinding> = {}): PullRequestBinding {
  return {
    host: 'github.com',
    owner: 'acme',
    repo: 'singularity',
    number: 7,
    title: 'Child PR',
    url: 'https://github.com/acme/singularity/pull/7',
    state: 'OPEN',
    isDraft: false,
    glance: 'open',
    origin: 'session_action',
    githubUpdatedAt: T2,
    fetchedAt: T2,
    ...overrides,
  };
}

function brief(owns: string[]): SpawnChildSpec['brief'] {
  return {
    goal: 'Do the slice',
    owns,
    constraints: [],
    acceptanceCheck: 'tests pass',
    sharedDecisions: [],
  };
}

describe('code session tree helpers', () => {
  const parent = makeSummary({ childCount: 1 });
  const child = makeSummary({
    id: 'cs_child',
    parentCodeSessionId: 'cs_parent',
    title: 'Child',
    slug: 'child',
    createdAt: T2,
    updatedAt: T2,
    mounts: [
      makeMount({
        codeSessionId: 'cs_child',
        worktree: makeWorktree({ id: 'wt_child', createdByCodeSessionId: 'cs_child' }),
      }),
    ],
    runtimeState: 'running',
    pullRequestBindings: [makeBinding()],
    primaryPullRequest: makeBinding(),
  });

  it('keeps nested rail rows collapsed by default and expands only requested parents', () => {
    const collapsed = flattenCodeSessionRail([parent, child], {
      projectId: 'proj_1',
      archived: false,
      expandedIds: new Set(),
    });
    expect(collapsed.map((row) => row.session.id)).toEqual(['cs_parent']);
    expect(collapsed[0]?.childCount).toBe(1);
    expect(collapsed[0]?.expanded).toBe(false);

    const expanded = flattenCodeSessionRail([parent, child], {
      projectId: 'proj_1',
      archived: false,
      expandedIds: new Set(['cs_parent']),
    });
    expect(expanded.map((row) => [row.session.id, row.depth])).toEqual([
      ['cs_parent', 0],
      ['cs_child', 1],
    ]);
  });

  it('rolls a parent glance up to a descendant Pull Request when the parent has none', () => {
    expect(parentGlancePullRequest(parent, [parent, child])?.number).toBe(7);
    expect(
      treePullRequestBindings(parent, [parent, child]).map((binding) => binding.number),
    ).toEqual([7]);
  });

  it('shows an active child under the Project when its parent is archived', () => {
    const archivedParent = makeSummary({ status: 'archived' });
    const rows = flattenCodeSessionRail([archivedParent, child], {
      projectId: 'proj_1',
      archived: false,
      expandedIds: new Set(),
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.session.id).toBe('cs_child');
    expect(rows[0]?.parentBadge).toBe('Parent');
  });

  it('detects live descendants, chat signals, counterpart jumps, split overlap, and spawn pause clamp', () => {
    expect(hasLiveDescendantTurn([parent, child], 'cs_parent')).toBe(true);
    expect(descendantSignal([parent, child], 'cs_parent')).toEqual({ count: 1, running: 1 });
    expect(
      counterpartJumpTarget(
        { codeSessionId: 'cs_parent', counterpartCodeSessionId: 'cs_child' },
        'cs_parent',
      ),
    ).toBe('cs_child');
    expect(
      detectSplitOwnsOverlap([
        { title: 'api', brief: brief(['src/api']) },
        { title: 'tests', brief: brief(['src/api']) },
      ]),
    ).toEqual(['api and tests overlap on src/api']);
    expect(
      parseSplitChildren({ children: [{ title: 'api', brief: brief(['src/api']) }] }),
    ).toHaveLength(1);
    expect(clampCodeSpawnPause(0)).toBe(1);
    expect(clampCodeSpawnPause(8.4)).toBe(8);
    expect(clampCodeSpawnPause(140)).toBe(100);
  });

  it('builds a manual child Brief without a lifecycle picker and keeps split-card edits', () => {
    const spec = buildManualChildSpec({
      title: '  api  ',
      goal: ' Build the API ',
      owns: 'src/api\n\nsrc/api/routes.ts',
      constraints: 'no schema change',
      acceptanceCheck: ' tests pass ',
      sharedDecisions: 'use existing auth',
      projectId: 'proj_1',
      baseBranch: 'singularity/parent',
      providerProfileId: 'prof_1',
      model: 'claude-sonnet-4',
      effort: 'high',
    });
    expect(spec).toEqual({
      title: 'api',
      projectId: 'proj_1',
      baseBranch: 'singularity/parent',
      providerProfileId: 'prof_1',
      model: 'claude-sonnet-4',
      effort: 'high',
      brief: {
        goal: 'Build the API',
        owns: ['src/api', 'src/api/routes.ts'],
        constraints: ['no schema change'],
        acceptanceCheck: 'tests pass',
        sharedDecisions: ['use existing auth'],
        projectId: 'proj_1',
        baseBranch: 'singularity/parent',
      },
    });
    expect('lifecycle' in spec).toBe(false);

    const edited = editedSplitPayload([
      {
        title: ' api ',
        brief: {
          goal: ' Build API ',
          owns: [' src/api ', ''],
          constraints: [],
          acceptanceCheck: ' tests pass ',
          sharedDecisions: [],
        },
      },
    ]);
    expect(edited.children[0]?.title).toBe('api');
    expect(edited.children[0]?.brief.owns).toEqual(['src/api']);
    expect(edited.children[0]?.brief.goal).toBe('Build API');
  });

  it('shows Stop children only while a descendant turn is live and labels counterpart jumps', () => {
    const idleChild = makeSummary({
      id: 'cs_child',
      parentCodeSessionId: 'cs_parent',
      runtimeState: 'idle',
    });
    expect(hasLiveDescendantTurn([parent, idleChild], 'cs_parent')).toBe(false);
    expect(hasLiveDescendantTurn([parent, child], 'cs_parent')).toBe(true);
    expect(
      counterpartRowLabel(
        { codeSessionId: 'cs_parent', counterpartCodeSessionId: 'cs_child' },
        'cs_parent',
        'Child',
      ),
    ).toBe('To Child');
    expect(
      counterpartRowLabel(
        { codeSessionId: 'cs_parent', counterpartCodeSessionId: 'cs_child' },
        'cs_child',
        'Parent',
      ),
    ).toBe('From Parent');
  });

  it('clamps botAutonomousCycleLimit to 1..50 with default 6 and validates code_dispatch edits + skills', () => {
    expect(clampBotAutonomousCycleLimit(0)).toBe(1);
    expect(clampBotAutonomousCycleLimit(6.4)).toBe(6);
    expect(clampBotAutonomousCycleLimit(99)).toBe(50);
    expect(clampBotAutonomousCycleLimit(Number.NaN)).toBe(6);
    expect(clampAgentIdleVacuumHours(-5)).toBe(0);
    expect(clampAgentIdleVacuumHours(0)).toBe(0);
    expect(clampAgentIdleVacuumHours(24.6)).toBe(25);
    expect(clampAgentIdleVacuumHours(999)).toBe(720);
    expect(clampAgentIdleVacuumHours(Number.NaN)).toBe(24);

    const parsedFromSessions = parseSplitChildren({
      sessions: [
        {
          title: 'Backend API',
          projectId: 'proj_1',
          branch: 'feat/api',
          brief: {
            ...brief(['apps/daemon/src/routes']),
            skills: ['pr-review', 'tdd'],
          },
        },
      ],
    });
    expect(parsedFromSessions).toHaveLength(1);
    expect(parsedFromSessions[0]?.branch).toBe('feat/api');
    expect(parsedFromSessions[0]?.brief.skills).toEqual(['pr-review', 'tdd']);

    const edited = editedSplitPayload([
      {
        title: ' Backend API ',
        projectId: ' proj_1 ',
        branch: ' feat/api ',
        brief: {
          goal: ' Ship endpoint ',
          owns: [' apps/daemon '],
          constraints: [],
          acceptanceCheck: ' pnpm test ',
          sharedDecisions: [],
          skills: [' tdd ', 'tdd', ''],
        },
      },
    ]);
    expect(edited.children[0]?.projectId).toBe('proj_1');
    expect(edited.children[0]?.branch).toBe('feat/api');
    expect(edited.children[0]?.brief.skills).toEqual(['tdd']);

    expect(validateSplitSpecs([], { requireProject: true }).valid).toBe(false);
    expect(
      validateSplitSpecs([{ title: 'No project', brief: brief(['src/a']) }], {
        requireProject: true,
      }).valid,
    ).toBe(false);
    expect(
      validateSplitSpecs([{ title: 'Child split', brief: brief(['src/a']) }], {
        requireProject: false,
      }).valid,
    ).toBe(true);
    expect(
      validateSplitSpecs(
        [{ title: 'With project', projectId: 'proj_1', brief: brief(['src/a']) }],
        { requireProject: true },
      ).valid,
    ).toBe(true);

    // M2: Prefix overlap detection catches ancestor/descendant and glob normalization
    expect(
      detectSplitOwnsOverlap([
        { title: 'Auth Dir', brief: brief(['./src/auth/**']) },
        { title: 'Login File', brief: brief(['src/auth/login.ts']) },
      ]),
    ).toEqual(['Auth Dir and Login File overlap on src/auth ∩ src/auth/login.ts']);

    // H5: Empty/null model and effort are omitted from editedSplit payload so defaults apply
    const fallbackEdited = editedSplitPayload([
      {
        title: 'Fallback Slice',
        projectId: 'proj_1',
        model: null,
        effort: '',
        brief: brief(['src/b']),
      },
    ]);
    expect(fallbackEdited.children[0]?.model).toBeUndefined();
    expect(fallbackEdited.children[0]?.effort).toBeUndefined();
  });

  it('excludes Bot-managed and conversation-linked Agents (and their descendants) from Left Rail Projects when excludeConversationManaged is true', () => {
    const humanRoot = makeSummary({
      id: 'cs_human_root',
      title: 'Human Repo Work',
      linkedBotId: null,
      linkedConversationId: null,
    });
    const botRoot = makeSummary({
      id: 'cs_bot_root',
      title: 'Bot Managed Slice',
      linkedBotId: 'bot_em',
      linkedConversationId: 'conv_em',
    });
    const botChild = makeSummary({
      id: 'cs_bot_child',
      parentCodeSessionId: 'cs_bot_root',
      title: 'Bot Child Slice',
      linkedBotId: null,
      linkedConversationId: null,
    });
    const convHuman = makeSummary({
      id: 'cs_conv_human',
      title: 'Chat Tab Agent',
      linkedBotId: null,
      linkedConversationId: 'conv_em',
    });

    const filtered = flattenCodeSessionRail([humanRoot, botRoot, botChild, convHuman], {
      projectId: 'proj_1',
      archived: false,
      expandedIds: new Set(['cs_bot_root']),
      excludeConversationManaged: true,
    });
    expect(filtered.map((r) => r.session.id)).toEqual(['cs_human_root']);
  });

  it('identifies Harness-managed Agents and excludes them (and descendants) from CodeRail by default', () => {
    const humanRoot = makeSummary({
      id: 'cs_human_root',
      title: 'Human Repo Work',
      linkedBotId: null,
      linkedConversationId: null,
      createdByActorKind: 'human',
    });
    const harnessRoot = makeSummary({
      id: 'cs_harness_root',
      title: 'MCP Fanout Agent',
      linkedBotId: null,
      linkedConversationId: null,
      createdByActorKind: 'harness',
      createdByActorId: 'claude-code',
    });
    const harnessChild = makeSummary({
      id: 'cs_harness_child',
      parentCodeSessionId: 'cs_harness_root',
      title: 'MCP Child Agent',
      linkedBotId: null,
      linkedConversationId: null,
      createdByActorKind: 'human',
    });

    const sessions = [humanRoot, harnessRoot, harnessChild];
    const byId = new Map(sessions.map((s) => [s.id, s]));

    expect(isHarnessManagedSession(humanRoot, byId)).toBe(false);
    expect(isHarnessManagedSession(harnessRoot, byId)).toBe(true);
    expect(isHarnessManagedSession(harnessChild, byId)).toBe(true);

    // Excluded by default even when excludeHarnessManaged is omitted
    const defaultRail = flattenCodeSessionRail(sessions, {
      projectId: 'proj_1',
      archived: false,
      expandedIds: new Set(['cs_harness_root']),
      excludeConversationManaged: true,
    });
    expect(defaultRail.map((r) => r.session.id)).toEqual(['cs_human_root']);

    // Opting out includes Harness sessions again
    const inclusiveRail = flattenCodeSessionRail(sessions, {
      projectId: 'proj_1',
      archived: false,
      expandedIds: new Set(['cs_harness_root']),
      excludeConversationManaged: true,
      excludeHarnessManaged: false,
    });
    expect(inclusiveRail.map((r) => r.session.id)).toEqual([
      'cs_human_root',
      'cs_harness_root',
      'cs_harness_child',
    ]);
  });
});
