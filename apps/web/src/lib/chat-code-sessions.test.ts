import { describe, expect, it } from 'vitest';
import type {
  Approval,
  CodeSessionMountDetail,
  CodeSessionSummary,
  Worktree,
} from '@singularity/contracts';
import {
  formatChatCodeSessionsChipLabel,
  formatChecklistProgressLine,
  projectChatCodeSessions,
  projectTreeChildCodeSessions,
  resolveBotAttributionMode,
  shouldShowBotAttribution,
} from './chat-code-sessions';

const T1 = '2026-12-22T10:00:00.000Z';
const T2 = '2026-12-22T10:05:00.000Z';
const T3 = '2026-12-22T10:10:00.000Z';
const T4 = '2026-12-22T10:15:00.000Z';

function makeWorktree(overrides: Partial<Worktree> = {}): Worktree {
  return {
    id: 'wt_1',
    workspaceId: 'ws_1',
    projectId: 'proj_1',
    origin: 'managed',
    path: '/tmp/wt_1',
    branch: 'singularity/fix-auth',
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

function makeSummary(overrides: Partial<CodeSessionSummary> = {}): CodeSessionSummary {
  return {
    id: 'cs_1',
    workspaceId: 'ws_1',
    parentCodeSessionId: null,
    title: 'Fix auth redirect',
    slug: 'fix-auth-redirect',
    lifecycle: 'collaborative',
    providerProfileId: 'prof_1',
    model: 'claude-sonnet-4',
    effort: 'medium',
    autonomyPolicy: 'code_default',
    codeMode: 'unsupported',
    status: 'active',
    briefJson: null,
    linkedConversationId: 'conv_1',
    linkedBotId: 'bot_1',
    createdAt: T1,
    updatedAt: T1,
    mounts: [makeMount()],
    runtimeState: 'idle',
    lastTurnStatus: null,
    pendingApprovalCount: 0,
    pullRequestBindings: [],
    pinnedPullRequest: null,
    primaryPullRequest: null,
    ...overrides,
  };
}

function makeApproval(overrides: Partial<Approval> = {}): Approval {
  return {
    id: 'appr_1',
    workspaceId: 'ws_1',
    botId: null,
    codeSessionId: 'cs_1',
    conversationId: null,
    messageId: null,
    routineRunId: null,
    category: 'shell',
    title: 'Run tests',
    payload: { command: 'pnpm test' },
    status: 'pending',
    resolvedByActorId: null,
    resolutionNote: null,
    createdAt: T1,
    resolvedAt: null,
    ...overrides,
  };
}

describe('projectChatCodeSessions', () => {
  it('hides the chip at 0 active sessions even when archived sessions exist and excludes child sessions', () => {
    const result = projectChatCodeSessions({
      conversationId: 'conv_1',
      conversationKind: 'direct_chat',
      directChatBotId: 'bot_1',
      sessions: [
        makeSummary({ id: 'cs_archived_1', status: 'archived', updatedAt: T1 }),
        makeSummary({ id: 'cs_archived_2', status: 'archived', updatedAt: T2 }),
        makeSummary({
          id: 'cs_child',
          parentCodeSessionId: 'cs_parent',
          runtimeState: 'running',
        }),
        makeSummary({
          id: 'cs_other_conv',
          linkedConversationId: 'conv_other',
          linkedBotId: 'bot_other',
        }),
      ],
    });

    expect(result.chip.visible).toBe(false);
    expect(result.activeRows).toHaveLength(0);
    expect(result.archivedRows.map((r) => r.session.id)).toEqual([
      'cs_archived_2',
      'cs_archived_1',
    ]);
    expect(result.archivedRows.every((r) => !r.canStop)).toBe(true);
  });

  it('keeps child rows out of the popover and shows a quiet descendant signal on the root', () => {
    const result = projectChatCodeSessions({
      conversationId: 'conv_1',
      conversationKind: 'direct_chat',
      directChatBotId: 'bot_1',
      sessions: [
        makeSummary({ id: 'cs_root', childCount: 2 }),
        makeSummary({
          id: 'cs_child_running',
          parentCodeSessionId: 'cs_root',
          runtimeState: 'running',
        }),
        makeSummary({
          id: 'cs_child_idle',
          parentCodeSessionId: 'cs_root',
          runtimeState: 'idle',
        }),
      ],
    });

    expect(result.activeRows.map((row) => row.session.id)).toEqual(['cs_root']);
    expect(result.activeRows[0]?.descendantCount).toBe(2);
    expect(result.activeRows[0]?.descendantRunningCount).toBe(1);
  });

  it('sorts active rows by urgency rank (waiting_approval > running > failed > interrupted > idle), then updatedAt DESC, then id ASC', () => {
    const result = projectChatCodeSessions({
      conversationId: 'conv_1',
      conversationKind: 'channel',
      sessions: [
        makeSummary({ id: 'cs_idle_old', updatedAt: T1, lastTurnStatus: 'completed' }),
        makeSummary({ id: 'cs_idle_new_b', updatedAt: T4, lastTurnStatus: null }),
        makeSummary({ id: 'cs_idle_new_a', updatedAt: T4, lastTurnStatus: 'completed' }),
        makeSummary({ id: 'cs_interrupted', updatedAt: T4, lastTurnStatus: 'interrupted' }),
        makeSummary({ id: 'cs_failed', updatedAt: T1, lastTurnStatus: 'failed' }),
        makeSummary({ id: 'cs_running', updatedAt: T1, runtimeState: 'running' }),
        makeSummary({
          id: 'cs_waiting',
          updatedAt: T1,
          runtimeState: 'waiting_approval',
          pendingApprovalCount: 1,
        }),
      ],
    });

    expect(result.activeRows.map((r) => [r.session.id, r.attentionState])).toEqual([
      ['cs_waiting', 'waiting_approval'],
      ['cs_running', 'running'],
      ['cs_failed', 'failed'],
      ['cs_interrupted', 'interrupted'],
      ['cs_idle_new_a', 'idle'],
      ['cs_idle_new_b', 'idle'],
      ['cs_idle_old', 'idle'],
    ]);
    expect(result.attentionGroup).toHaveLength(4);
    expect(result.idleGroup).toHaveLength(3);
    expect(result.hasSplitGroups).toBe(true);
    expect(result.idleCollapsedByDefault).toBe(false);
  });

  it('collapses idle group by default iff attentionGroup > 0 and idleGroup > 3', () => {
    const fourIdle = [1, 2, 3, 4].map((i) =>
      makeSummary({ id: `cs_idle_${i}`, updatedAt: T1 }),
    );

    // 0 attention + 4 idle -> NOT collapsed
    const allIdle = projectChatCodeSessions({
      conversationId: 'conv_1',
      conversationKind: 'direct_chat',
      directChatBotId: 'bot_1',
      sessions: fourIdle,
    });
    expect(allIdle.hasSplitGroups).toBe(false);
    expect(allIdle.idleCollapsedByDefault).toBe(false);

    // 1 attention + 4 idle -> collapsed
    const mixed = projectChatCodeSessions({
      conversationId: 'conv_1',
      conversationKind: 'direct_chat',
      directChatBotId: 'bot_1',
      sessions: [makeSummary({ id: 'cs_run', runtimeState: 'running' }), ...fourIdle],
    });
    expect(mixed.hasSplitGroups).toBe(true);
    expect(mixed.idleCollapsedByDefault).toBe(true);
  });

  it('escalates chip tone warn > accent > err > neutral and computes threadCountLabel', () => {
    const warnRes = projectChatCodeSessions({
      conversationId: 'conv_1',
      conversationKind: 'channel',
      sessions: [
        makeSummary({ id: 'cs_w1', runtimeState: 'waiting_approval', pendingApprovalCount: 2 }),
        makeSummary({ id: 'cs_w2', runtimeState: 'waiting_approval', pendingApprovalCount: 0 }),
        makeSummary({ id: 'cs_r1', runtimeState: 'running' }),
        makeSummary({ id: 'cs_f1', lastTurnStatus: 'failed' }),
      ],
    });
    expect(warnRes.chip.tone).toBe('warn');
    expect(warnRes.chip.pulsing).toBe(false);
    expect(warnRes.chip.waitingApprovalsTotal).toBe(3); // 2 + max(1, 0)
    expect(warnRes.chip.threadCountLabel).toBe('3');
    expect(warnRes.chip.label).toBe('3 approvals · 1 running');

    const accentRes = projectChatCodeSessions({
      conversationId: 'conv_1',
      conversationKind: 'channel',
      sessions: [
        makeSummary({ id: 'cs_r1', runtimeState: 'running' }),
        makeSummary({ id: 'cs_r2', runtimeState: 'running' }),
        makeSummary({ id: 'cs_f1', lastTurnStatus: 'failed' }),
        makeSummary({ id: 'cs_i1' }),
      ],
    });
    expect(accentRes.chip.tone).toBe('accent');
    expect(accentRes.chip.pulsing).toBe(true);
    expect(accentRes.chip.threadCountLabel).toBe('2');
    expect(accentRes.chip.label).toBe('2 running · 1 failed (+1)');

    const errRes = projectChatCodeSessions({
      conversationId: 'conv_1',
      conversationKind: 'channel',
      sessions: [
        makeSummary({ id: 'cs_int1', lastTurnStatus: 'interrupted' }),
        makeSummary({ id: 'cs_int2', lastTurnStatus: 'interrupted' }),
      ],
    });
    expect(errRes.chip.tone).toBe('err');
    expect(errRes.chip.pulsing).toBe(false);
    expect(errRes.chip.threadCountLabel).toBe('2');
    expect(errRes.chip.label).toBe('2 interrupted');

    const neutralRes = projectChatCodeSessions({
      conversationId: 'conv_1',
      conversationKind: 'channel',
      sessions: [makeSummary({ id: 'cs_idle1', lastTurnStatus: 'completed' })],
    });
    expect(neutralRes.chip.tone).toBe('neutral');
    expect(neutralRes.chip.pulsing).toBe(false);
    expect(neutralRes.chip.threadCountLabel).toBe('1');
    expect(neutralRes.chip.label).toBe('1 Agent');
  });

  it('respects approvalsHydrated semantics for pendingApprovalCount', () => {
    const session = makeSummary({
      id: 'cs_1',
      runtimeState: 'idle',
      pendingApprovalCount: 1,
    });
    const resolvedApproval = makeApproval({ status: 'approved' });

    // Hydrated store is authoritative -> drops to 0 and idle
    const hydrated = projectChatCodeSessions({
      conversationId: 'conv_1',
      conversationKind: 'direct_chat',
      directChatBotId: 'bot_1',
      sessions: [session],
      approvals: [resolvedApproval],
      approvalsHydrated: true,
    });
    expect(hydrated.activeRows[0]?.pendingApprovalCount).toBe(0);
    expect(hydrated.activeRows[0]?.attentionState).toBe('idle');

    // Unhydrated store uses Math.max safeguard -> stays 1 and waiting_approval
    const unhydrated = projectChatCodeSessions({
      conversationId: 'conv_1',
      conversationKind: 'direct_chat',
      directChatBotId: 'bot_1',
      sessions: [session],
      approvals: [resolvedApproval],
      approvalsHydrated: false,
    });
    expect(unhydrated.activeRows[0]?.pendingApprovalCount).toBe(1);
    expect(unhydrated.activeRows[0]?.attentionState).toBe('waiting_approval');
  });

  it('picks Default Worktree (first managed mount, else first mount) and reports extra mount count', () => {
    const mounted = makeMount({
      worktreeId: 'wt_mounted',
      worktree: makeWorktree({ id: 'wt_mounted', origin: 'mounted', branch: 'main' }),
    });
    const managed = makeMount({
      worktreeId: 'wt_managed',
      worktree: makeWorktree({
        id: 'wt_managed',
        origin: 'managed',
        branch: 'singularity/feat-x',
        projectId: 'proj_2',
      }),
      projectName: 'beta',
    });

    const result = projectChatCodeSessions({
      conversationId: 'conv_1',
      conversationKind: 'direct_chat',
      directChatBotId: 'bot_1',
      sessions: [makeSummary({ mounts: [mounted, managed] })],
    });

    expect(result.activeRows[0]?.primaryBranch).toBe('singularity/feat-x');
    expect(result.activeRows[0]?.primaryProjectId).toBe('proj_2');
    expect(result.activeRows[0]?.extraMountCount).toBe(1);
  });
});

describe('formatChatCodeSessionsChipLabel', () => {
  it('formats all spec combinations deterministically', () => {
    expect(
      formatChatCodeSessionsChipLabel({
        activeCount: 1,
        waitingApprovalsTotal: 0,
        runningCount: 0,
        failedCount: 0,
        interruptedCount: 0,
        idleCount: 1,
      }),
    ).toBe('1 Agent');

    expect(
      formatChatCodeSessionsChipLabel({
        activeCount: 3,
        waitingApprovalsTotal: 0,
        runningCount: 0,
        failedCount: 0,
        interruptedCount: 0,
        idleCount: 3,
      }),
    ).toBe('3 Agents');

    // 2 running + 5 idle = 7 active sessions
    expect(
      formatChatCodeSessionsChipLabel({
        activeCount: 7,
        waitingApprovalsTotal: 0,
        runningCount: 2,
        failedCount: 0,
        interruptedCount: 0,
        idleCount: 5,
      }),
    ).toBe('2 running · 7 agents');

    // 1 approval + 2 running + 2 idle
    expect(
      formatChatCodeSessionsChipLabel({
        activeCount: 5,
        waitingApprovalsTotal: 1,
        runningCount: 2,
        failedCount: 0,
        interruptedCount: 0,
        idleCount: 2,
      }),
    ).toBe('1 approval · 2 running (+2)');

    // 1 failed + 1 interrupted -> 2 failed
    expect(
      formatChatCodeSessionsChipLabel({
        activeCount: 2,
        waitingApprovalsTotal: 0,
        runningCount: 0,
        failedCount: 1,
        interruptedCount: 1,
        idleCount: 0,
      }),
    ).toBe('2 failed');

    // 3 simultaneous attention tiers: joins first 2 segments; appends (+idle) only when idle > 0
    expect(
      formatChatCodeSessionsChipLabel({
        activeCount: 3,
        waitingApprovalsTotal: 1,
        runningCount: 1,
        failedCount: 1,
        interruptedCount: 0,
        idleCount: 0,
      }),
    ).toBe('1 approval · 1 running');
    expect(
      formatChatCodeSessionsChipLabel({
        activeCount: 5,
        waitingApprovalsTotal: 1,
        runningCount: 1,
        failedCount: 1,
        interruptedCount: 0,
        idleCount: 2,
      }),
    ).toBe('1 approval · 1 running (+2)');
  });

  it('handles empty mounts and detached HEAD mounts cleanly', () => {
    const emptyRes = projectChatCodeSessions({
      conversationId: 'conv_1',
      conversationKind: 'direct_chat',
      directChatBotId: 'bot_1',
      sessions: [makeSummary({ id: 'cs_empty', mounts: [] })],
    });
    expect(emptyRes.activeRows[0]?.primaryBranch).toBeNull();
    expect(emptyRes.activeRows[0]?.primaryProjectName).toBeNull();
    expect(emptyRes.activeRows[0]?.primaryProjectId).toBeNull();
    expect(emptyRes.activeRows[0]?.extraMountCount).toBe(0);

    const detachedMount = makeMount({
      worktree: makeWorktree({ branch: null, projectId: 'proj_detached' }),
      projectName: undefined,
    });
    const detachedRes = projectChatCodeSessions({
      conversationId: 'conv_1',
      conversationKind: 'direct_chat',
      directChatBotId: 'bot_1',
      sessions: [makeSummary({ id: 'cs_detached', mounts: [detachedMount] })],
    });
    expect(detachedRes.activeRows[0]?.primaryBranch).toBeNull();
    expect(detachedRes.activeRows[0]?.primaryProjectName).toBeNull();
    expect(detachedRes.activeRows[0]?.primaryProjectId).toBe('proj_detached');
  });
});

describe('Bot attribution rules', () => {
  it('resolves attribution mode by conversation kind and parent kind', () => {
    expect(resolveBotAttributionMode('channel')).toBe('always');
    expect(resolveBotAttributionMode('thread', 'channel')).toBe('always');
    expect(resolveBotAttributionMode('thread', null)).toBe('always');
    expect(resolveBotAttributionMode('direct_chat')).toBe('mismatch_only');
    expect(resolveBotAttributionMode('thread', 'direct_chat')).toBe('mismatch_only');
  });

  it('shows Bot attribution in Channels/Channel Threads and mismatched Direct Chats, omitting matching Direct Chats and null linkedBotId', () => {
    expect(
      shouldShowBotAttribution({ linkedBotId: null, mode: 'always' }),
    ).toBe(false);
    expect(
      shouldShowBotAttribution({ linkedBotId: 'bot_1', mode: 'always' }),
    ).toBe(true);
    expect(
      shouldShowBotAttribution({
        linkedBotId: 'bot_1',
        mode: 'mismatch_only',
        directChatBotId: 'bot_1',
      }),
    ).toBe(false);
    expect(
      shouldShowBotAttribution({
        linkedBotId: 'bot_2',
        mode: 'mismatch_only',
        directChatBotId: 'bot_1',
      }),
    ).toBe(true);
  });
});

describe('Direct Chat vs. Channel scoping, Checklist progress & child expansion rules', () => {
  it('scopes Direct Chat by linkedBotId and splits This chat vs. From Channels only when both are non-empty', () => {
    const dmSession = makeSummary({
      id: 'cs_dm',
      title: 'DM task',
      linkedBotId: 'bot_em',
      linkedConversationId: 'dm_em',
      runtimeState: 'running',
      updatedAt: T2,
    });
    const chanSession = makeSummary({
      id: 'cs_chan',
      title: 'Channel task',
      linkedBotId: 'bot_em',
      linkedConversationId: 'chan_eng',
      runtimeState: 'idle',
      updatedAt: T3,
    });
    const unlinkedSession = makeSummary({
      id: 'cs_unlinked',
      title: 'Unlinked task',
      linkedBotId: 'bot_em',
      linkedConversationId: null,
      runtimeState: 'idle',
      updatedAt: T1,
    });
    const otherBotSession = makeSummary({
      id: 'cs_other_bot',
      title: 'Other bot task',
      linkedBotId: 'bot_other',
      linkedConversationId: 'chan_eng',
      runtimeState: 'running',
    });

    const both = projectChatCodeSessions({
      conversationId: 'dm_em',
      conversationKind: 'direct_chat',
      directChatBotId: 'bot_em',
      sessions: [dmSession, chanSession, unlinkedSession, otherBotSession],
    });
    expect(both.activeRows.map((r) => r.session.id)).toEqual([
      'cs_dm',
      'cs_chan',
      'cs_unlinked',
    ]);
    expect(both.hasOriginGroups).toBe(true);
    expect(both.thisChatRows.map((r) => r.session.id)).toEqual(['cs_dm']);
    expect(both.fromChannelsRows.map((r) => r.session.id)).toEqual([
      'cs_chan',
      'cs_unlinked',
    ]);

    // When only From Channels sessions exist, do not split into empty This chat header
    const channelOnly = projectChatCodeSessions({
      conversationId: 'dm_em',
      conversationKind: 'direct_chat',
      directChatBotId: 'bot_em',
      sessions: [chanSession, otherBotSession],
    });
    expect(channelOnly.activeRows.map((r) => r.session.id)).toEqual(['cs_chan']);
    expect(channelOnly.hasOriginGroups).toBe(false);

    // Channel view scopes strictly by linkedConversationId and shows @bot attribution
    const inChannel = projectChatCodeSessions({
      conversationId: 'chan_eng',
      conversationKind: 'channel',
      sessions: [dmSession, chanSession, unlinkedSession, otherBotSession],
    });
    expect(inChannel.activeRows.map((r) => r.session.id)).toEqual([
      'cs_other_bot',
      'cs_chan',
    ]);
    expect(inChannel.hasOriginGroups).toBe(false);
    expect(inChannel.activeRows.every((r) => r.showBotAttribution)).toBe(true);
  });

  it('expands child Code Sessions by default iff any active child is running or waiting_approval', () => {
    const root = makeSummary({ id: 'cs_root', linkedConversationId: 'conv_1', linkedBotId: 'bot_1' });
    const idleChild = makeSummary({
      id: 'cs_c_idle',
      parentCodeSessionId: 'cs_root',
      runtimeState: 'idle',
      createdAt: T1,
    });
    const runningChild = makeSummary({
      id: 'cs_c_run',
      parentCodeSessionId: 'cs_root',
      runtimeState: 'running',
      createdAt: T2,
    });
    const waitingChild = makeSummary({
      id: 'cs_c_wait',
      parentCodeSessionId: 'cs_root',
      runtimeState: 'waiting_approval',
      pendingApprovalCount: 1,
      createdAt: T3,
    });

    const idleProj = projectChatCodeSessions({
      conversationId: 'conv_1',
      conversationKind: 'channel',
      sessions: [root, idleChild],
    });
    expect(idleProj.activeRows[0]?.childRows.map((c) => c.session.id)).toEqual(['cs_c_idle']);
    expect(idleProj.activeRows[0]?.childrenExpandedByDefault).toBe(false);

    const runningProj = projectChatCodeSessions({
      conversationId: 'conv_1',
      conversationKind: 'channel',
      sessions: [root, idleChild, runningChild],
    });
    expect(runningProj.activeRows[0]?.childrenExpandedByDefault).toBe(true);

    const waitingProj = projectChatCodeSessions({
      conversationId: 'conv_1',
      conversationKind: 'channel',
      sessions: [root, idleChild, waitingChild],
    });
    expect(waitingProj.activeRows[0]?.childrenExpandedByDefault).toBe(true);
  });

  it('surfaces live Checklist progress summary and formats progress lines cleanly', () => {
    const withChecklist = makeSummary({
      id: 'cs_chk',
      checklist: {
        items: [
          { title: 'Read files', status: 'completed' },
          { title: 'Write migration', status: 'completed' },
          { title: 'Add tests', status: 'in_progress' },
          { title: 'Open PR', status: 'pending' },
        ],
        actorBotId: null,
        actorBotSlug: null,
        turnId: 't_1',
        updatedAt: T2,
      },
    });
    const proj = projectChatCodeSessions({
      conversationId: 'conv_1',
      conversationKind: 'channel',
      sessions: [withChecklist],
    });
    expect(proj.activeRows[0]?.checklistProgress).toEqual({
      total: 4,
      completed: 2,
      inProgress: 1,
      currentStepTitle: 'Add tests',
    });
    expect(formatChecklistProgressLine(proj.activeRows[0]?.checklistProgress)).toBe(
      '2/4 · Add tests',
    );
    expect(
      formatChecklistProgressLine({
        total: 3,
        completed: 3,
        inProgress: 0,
        currentStepTitle: null,
      }),
    ).toBe('3/3 · Complete');
    expect(formatChecklistProgressLine(null)).toBeNull();
  });
});

describe('projectTreeChildCodeSessions', () => {
  it('projects direct children of a standalone root sorted by urgency with nested grandchildren and chip counts', () => {
    const root = makeSummary({
      id: 'cs_root',
      parentCodeSessionId: null,
      linkedConversationId: null,
      linkedBotId: null,
      title: 'Root Agent',
    });
    const idleChild = makeSummary({
      id: 'cs_child_idle',
      parentCodeSessionId: 'cs_root',
      linkedConversationId: null,
      linkedBotId: null,
      title: 'Idle child',
      runtimeState: 'idle',
      updatedAt: T3,
    });
    const runningChild = makeSummary({
      id: 'cs_child_running',
      parentCodeSessionId: 'cs_root',
      linkedConversationId: null,
      linkedBotId: null,
      title: 'Running child',
      runtimeState: 'running',
      updatedAt: T1,
    });
    const waitingChild = makeSummary({
      id: 'cs_child_waiting',
      parentCodeSessionId: 'cs_root',
      linkedConversationId: null,
      linkedBotId: null,
      title: 'Waiting child',
      runtimeState: 'waiting_approval',
      pendingApprovalCount: 1,
      updatedAt: T2,
    });
    const grandchild = makeSummary({
      id: 'cs_grandchild',
      parentCodeSessionId: 'cs_child_running',
      linkedConversationId: null,
      linkedBotId: null,
      title: 'Grandchild worker',
      runtimeState: 'running',
      updatedAt: T4,
    });
    const archivedChild = makeSummary({
      id: 'cs_child_archived',
      parentCodeSessionId: 'cs_root',
      linkedConversationId: null,
      linkedBotId: null,
      title: 'Archived child',
      status: 'archived',
      updatedAt: T1,
    });
    const unrelated = makeSummary({
      id: 'cs_other',
      parentCodeSessionId: null,
      linkedConversationId: null,
      linkedBotId: null,
      title: 'Unrelated root',
    });

    const result = projectTreeChildCodeSessions({
      rootCodeSessionId: 'cs_root',
      sessions: [root, idleChild, runningChild, waitingChild, grandchild, archivedChild, unrelated],
      approvals: [makeApproval({ codeSessionId: 'cs_child_waiting' })],
      approvalsHydrated: true,
    });

    expect(result.activeRows.map((r) => r.session.id)).toEqual([
      'cs_child_waiting',
      'cs_child_running',
      'cs_child_idle',
    ]);
    expect(result.archivedRows.map((r) => r.session.id)).toEqual(['cs_child_archived']);
    expect(result.hasOriginGroups).toBe(false);
    expect(result.activeRows.every((r) => !r.showBotAttribution)).toBe(true);

    const runningRow = result.activeRows.find((r) => r.session.id === 'cs_child_running');
    expect(runningRow?.childRows.map((c) => c.session.id)).toEqual(['cs_grandchild']);
    expect(runningRow?.descendantCount).toBe(1);
    expect(runningRow?.descendantRunningCount).toBe(1);
    expect(runningRow?.childrenExpandedByDefault).toBe(true);

    expect(result.chip.visible).toBe(true);
    expect(result.chip.tone).toBe('warn');
    expect(result.chip.activeCount).toBe(3);
    expect(result.chip.archivedCount).toBe(1);
    expect(result.chip.waitingApprovalsTotal).toBe(1);
    expect(result.chip.runningCount).toBe(1);
  });

  it('hides the chip when a standalone root has no active children', () => {
    const root = makeSummary({
      id: 'cs_solo',
      parentCodeSessionId: null,
      linkedConversationId: null,
      linkedBotId: null,
    });
    const result = projectTreeChildCodeSessions({
      rootCodeSessionId: 'cs_solo',
      sessions: [root],
    });
    expect(result.chip.visible).toBe(false);
    expect(result.activeRows).toHaveLength(0);
  });
});
