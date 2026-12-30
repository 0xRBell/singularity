import { describe, expect, it } from 'vitest';
import {
  applyStarterInstructions,
  botHasRunningOwnedAgent,
  botPresenceAvatarProps,
  buildReturnContextForConversation,
  buildReturnContextForHarnesses,
  closeTabInList,
  computeCollapsedTeamIndicator,
  computePendingApprovalCountsForRail,
  ENGINEERING_MANAGER_STARTER_INSTRUCTIONS,
  findRootCodeSessionId,
  isStandaloneTreeContextKey,
  loadTeamCollapsed,
  openTabInList,
  pruneCodeSessionTabsMap,
  resolveBotDisplayStatus,
  resolveBotPresence,
  resolveChannelDisplayStatus,
  resolveStandaloneTreeRootId,
  saveTeamCollapsed,
  shouldAutoOpenSessionsInspector,
  standaloneTreeContextKey,
  TEAM_COLLAPSED_STORAGE_KEY,
} from './workbench-state';

describe('unified Left Rail Bots & Channels collapse state and collapsed indicator', () => {
  it('persists collapse preference under singularity.leftRail.teamCollapsed', () => {
    const map = new Map<string, string>();
    const storage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => {
        map.set(k, v);
      },
    };

    expect(TEAM_COLLAPSED_STORAGE_KEY).toBe('singularity.leftRail.teamCollapsed');
    expect(loadTeamCollapsed(storage)).toBe(false);

    saveTeamCollapsed(storage, true);
    expect(map.get('singularity.leftRail.teamCollapsed')).toBe('true');
    expect(loadTeamCollapsed(storage)).toBe(true);

    saveTeamCollapsed(storage, false);
    expect(loadTeamCollapsed(storage)).toBe(false);
    expect(loadTeamCollapsed(null)).toBe(false);
  });

  it('computes collapsed live indicator with waiting_approval taking precedence over active thinking', () => {
    const bots = [{ id: 'bot_em' }, { id: 'bot_qa' }];

    expect(
      computeCollapsedTeamIndicator({
        bots,
        botStatuses: { bot_em: 'idle', bot_qa: 'idle' },
      }),
    ).toEqual({
      tone: 'none',
      activeCount: 0,
      waitingApprovalCount: 0,
      label: null,
    });

    expect(
      computeCollapsedTeamIndicator({
        bots,
        botStatuses: { bot_em: 'thinking', bot_qa: 'idle' },
      }),
    ).toEqual({
      tone: 'accent',
      activeCount: 1,
      waitingApprovalCount: 0,
      label: '1 active',
    });

    expect(
      computeCollapsedTeamIndicator({
        bots,
        botStatuses: { bot_em: 'waiting_approval', bot_qa: 'thinking' },
      }),
    ).toEqual({
      tone: 'warn',
      activeCount: 1,
      waitingApprovalCount: 1,
      label: '1 waiting · 1 active',
    });

    // Active turns inside a Channel also trigger the collapsed active indicator
    expect(
      computeCollapsedTeamIndicator({
        bots,
        botStatuses: { bot_em: 'idle', bot_qa: 'idle' },
        channelIds: ['chan_eng'],
        activeTurnsByConversation: { chan_eng: [{ turnId: 't_1' }] },
      }),
    ).toEqual({
      tone: 'accent',
      activeCount: 1,
      waitingApprovalCount: 0,
      label: '1 active',
    });
  });

  it('derives effective Bot and Channel display status with pending approvals taking precedence', () => {
    expect(resolveBotDisplayStatus(undefined)).toBe('idle');
    expect(resolveBotDisplayStatus('idle', 0)).toBe('idle');
    expect(resolveBotDisplayStatus('thinking', 0)).toBe('thinking');
    expect(resolveBotDisplayStatus('error', 0)).toBe('error');
    expect(resolveBotDisplayStatus('waiting_approval', 0)).toBe('waiting_approval');

    // Pending approvals promote idle, thinking, error, or missing statuses to waiting_approval
    expect(resolveBotDisplayStatus(undefined, 1)).toBe('waiting_approval');
    expect(resolveBotDisplayStatus('idle', 2)).toBe('waiting_approval');
    expect(resolveBotDisplayStatus('thinking', 1)).toBe('waiting_approval');
    expect(resolveBotDisplayStatus('error', 1)).toBe('waiting_approval');

    // Channel status: waiting_approval > working > idle
    expect(resolveChannelDisplayStatus(0, 0)).toBe('idle');
    expect(resolveChannelDisplayStatus(1, 0)).toBe('working');
    expect(resolveChannelDisplayStatus(0, 2)).toBe('waiting_approval');
    expect(resolveChannelDisplayStatus(2, 1)).toBe('waiting_approval');
  });

  it('counts pending approvals from approvalsStore maps in the collapsed team indicator', () => {
    const bots = [{ id: 'bot_em' }, { id: 'bot_qa' }];

    // Reloaded state: botStatuses are idle/empty, but approvalsStore has a pending approval for bot_em
    expect(
      computeCollapsedTeamIndicator({
        bots,
        botStatuses: {},
        pendingApprovalCountByBot: { bot_em: 2 },
      }),
    ).toEqual({
      tone: 'warn',
      activeCount: 0,
      waitingApprovalCount: 1,
      label: '1 waiting',
    });

    // Bot promoted by pending approval does not double-count as active thinking
    expect(
      computeCollapsedTeamIndicator({
        bots,
        botStatuses: { bot_em: 'thinking', bot_qa: 'thinking' },
        pendingApprovalCountByBot: { bot_em: 1 },
      }),
    ).toEqual({
      tone: 'warn',
      activeCount: 1,
      waitingApprovalCount: 1,
      label: '1 waiting · 1 active',
    });

    // Pending approval on a Channel triggers warn state and takes precedence over active turn in that Channel
    expect(
      computeCollapsedTeamIndicator({
        bots,
        botStatuses: { bot_em: 'idle', bot_qa: 'idle' },
        channelIds: ['chan_eng'],
        activeTurnsByConversation: { chan_eng: [{ turnId: 't_1' }] },
        pendingApprovalCountByChannel: { chan_eng: 1 },
      }),
    ).toEqual({
      tone: 'warn',
      activeCount: 0,
      waitingApprovalCount: 1,
      label: '1 waiting',
    });

    // A pending approval attributed to both a Bot and its Channel is not double-counted
    expect(
      computeCollapsedTeamIndicator({
        bots,
        botStatuses: { bot_em: 'idle', bot_qa: 'idle' },
        channelIds: ['chan_eng'],
        pendingApprovalCountByBot: { bot_em: 1 },
        pendingApprovalCountByChannel: { chan_eng: 1 },
      }),
    ).toEqual({
      tone: 'warn',
      activeCount: 0,
      waitingApprovalCount: 1,
      label: '1 waiting',
    });

    // Multiple waiting Bots or Channels report the higher waiting count
    expect(
      computeCollapsedTeamIndicator({
        bots,
        botStatuses: { bot_em: 'waiting_approval', bot_qa: 'idle' },
        channelIds: ['chan_eng'],
        pendingApprovalCountByBot: { bot_qa: 1 },
        pendingApprovalCountByChannel: { chan_eng: 1 },
      }),
    ).toEqual({
      tone: 'warn',
      activeCount: 0,
      waitingApprovalCount: 2,
      label: '2 waiting',
    });
  });
});

describe('resolveBotPresence', () => {
  const makeSession = (
    overrides: Partial<{
      id: string;
      status: 'active' | 'archived';
      parentCodeSessionId: string | null;
      linkedBotId: string | null;
      linkedConversationId: string | null;
      pendingApprovalCount: number;
      runtimeState: 'idle' | 'running' | 'waiting_approval';
    }> & { id: string },
  ) => ({
    status: 'active' as const,
    parentCodeSessionId: null,
    linkedBotId: null,
    linkedConversationId: null,
    pendingApprovalCount: 0,
    runtimeState: 'idle' as const,
    ...overrides,
  });

  it('returns agents_working for an owned running root Agent', () => {
    const sessions = [
      makeSession({
        id: 'cs_root',
        linkedBotId: 'bot_em',
        linkedConversationId: 'dm_em',
        runtimeState: 'running',
      }),
    ];

    expect(botHasRunningOwnedAgent('bot_em', sessions)).toBe(true);
    expect(
      resolveBotPresence({
        botId: 'bot_em',
        runtimeStatus: 'idle',
        sessions,
      }),
    ).toBe('agents_working');
    expect(botPresenceAvatarProps('agents_working')).toEqual({ status: 'idle', working: true });
  });

  it('returns agents_working when an owned nested child is running and the root is idle', () => {
    const sessions = [
      makeSession({
        id: 'cs_root',
        linkedBotId: 'bot_em',
        runtimeState: 'idle',
      }),
      makeSession({
        id: 'cs_child',
        parentCodeSessionId: 'cs_root',
        runtimeState: 'running',
      }),
      makeSession({
        id: 'cs_grandchild',
        parentCodeSessionId: 'cs_child',
        runtimeState: 'running',
      }),
    ];

    expect(
      resolveBotPresence({
        botId: 'bot_em',
        runtimeStatus: 'idle',
        sessions,
      }),
    ).toBe('agents_working');
  });

  it('stays idle when owned Agents exist but are idle between turns', () => {
    const sessions = [
      makeSession({
        id: 'cs_root',
        linkedBotId: 'bot_em',
        runtimeState: 'idle',
      }),
      makeSession({
        id: 'cs_child',
        parentCodeSessionId: 'cs_root',
        runtimeState: 'idle',
      }),
    ];

    expect(
      resolveBotPresence({
        botId: 'bot_em',
        runtimeStatus: 'idle',
        sessions,
      }),
    ).toBe('idle');
    expect(botPresenceAvatarProps('idle')).toEqual({ status: 'idle', working: false });
  });

  it('counts an unlinked-from-conversation Agent that still has linkedBotId', () => {
    const sessions = [
      makeSession({
        id: 'cs_unlinked',
        linkedBotId: 'bot_em',
        linkedConversationId: null,
        runtimeState: 'running',
      }),
    ];

    expect(
      resolveBotPresence({
        botId: 'bot_em',
        runtimeStatus: 'idle',
        sessions,
      }),
    ).toBe('agents_working');
  });

  it('does not animate a Bot for conversation-only Agents with linkedBotId null', () => {
    const sessions = [
      makeSession({
        id: 'cs_channel',
        linkedBotId: null,
        linkedConversationId: 'chan_eng',
        runtimeState: 'running',
      }),
    ];

    expect(botHasRunningOwnedAgent('bot_em', sessions)).toBe(false);
    expect(
      resolveBotPresence({
        botId: 'bot_em',
        runtimeStatus: 'idle',
        sessions,
      }),
    ).toBe('idle');
  });

  it('does not animate a Bot when another Bot owns the running Agent', () => {
    const sessions = [
      makeSession({
        id: 'cs_qa',
        linkedBotId: 'bot_qa',
        runtimeState: 'running',
      }),
    ];

    expect(
      resolveBotPresence({
        botId: 'bot_em',
        runtimeStatus: 'idle',
        sessions,
      }),
    ).toBe('idle');
  });

  it('prefers waiting_approval over a running Agent when an Agent Approval is attributed to the Bot', () => {
    const sessions = [
      makeSession({
        id: 'cs_waiting',
        linkedBotId: 'bot_em',
        runtimeState: 'waiting_approval',
        pendingApprovalCount: 1,
      }),
      makeSession({
        id: 'cs_running',
        linkedBotId: 'bot_em',
        runtimeState: 'running',
      }),
    ];

    expect(
      resolveBotPresence({
        botId: 'bot_em',
        runtimeStatus: 'idle',
        pendingApprovalCount: 1,
        sessions,
      }),
    ).toBe('waiting_approval');
    expect(botPresenceAvatarProps('waiting_approval')).toEqual({
      status: 'waiting_approval',
      working: false,
    });
  });

  it('treats an owned Agent waiting_approval runtime as waiting even before rail counts hydrate', () => {
    const sessions = [
      makeSession({
        id: 'cs_waiting',
        linkedBotId: 'bot_em',
        runtimeState: 'waiting_approval',
      }),
    ];

    expect(
      resolveBotPresence({
        botId: 'bot_em',
        runtimeStatus: 'idle',
        pendingApprovalCount: 0,
        sessions,
      }),
    ).toBe('waiting_approval');
  });

  it('keeps Bot thinking ahead of agents_working', () => {
    const sessions = [
      makeSession({
        id: 'cs_root',
        linkedBotId: 'bot_em',
        runtimeState: 'running',
      }),
    ];

    expect(
      resolveBotPresence({
        botId: 'bot_em',
        runtimeStatus: 'thinking',
        sessions,
      }),
    ).toBe('thinking');
    expect(botPresenceAvatarProps('thinking')).toEqual({ status: 'thinking', working: false });
  });

  it('keeps Bot error ahead of agents_working unless an Approval is pending', () => {
    const sessions = [
      makeSession({
        id: 'cs_root',
        linkedBotId: 'bot_em',
        runtimeState: 'running',
      }),
    ];

    expect(
      resolveBotPresence({
        botId: 'bot_em',
        runtimeStatus: 'error',
        sessions,
      }),
    ).toBe('error');
    expect(botPresenceAvatarProps('error')).toEqual({ status: 'error', working: false });

    expect(
      resolveBotPresence({
        botId: 'bot_em',
        runtimeStatus: 'error',
        pendingApprovalCount: 1,
        sessions,
      }),
    ).toBe('waiting_approval');
  });

  it('ignores archived Agents even when they look running', () => {
    const sessions = [
      makeSession({
        id: 'cs_archived',
        status: 'archived',
        linkedBotId: 'bot_em',
        runtimeState: 'running',
      }),
    ];

    expect(botHasRunningOwnedAgent('bot_em', sessions)).toBe(false);
    expect(
      resolveBotPresence({
        botId: 'bot_em',
        runtimeStatus: 'idle',
        sessions,
      }),
    ).toBe('idle');
  });

  it('falls back to Bot-only status when the Code Sessions store is empty', () => {
    expect(
      resolveBotPresence({
        botId: 'bot_em',
        runtimeStatus: 'thinking',
        sessions: [],
      }),
    ).toBe('thinking');
    expect(
      resolveBotPresence({
        botId: 'bot_em',
        runtimeStatus: undefined,
      }),
    ).toBe('idle');
  });

  it('counts agents_working Bots in the collapsed team indicator', () => {
    const sessions = [
      makeSession({
        id: 'cs_root',
        linkedBotId: 'bot_em',
        runtimeState: 'running',
      }),
    ];

    expect(
      computeCollapsedTeamIndicator({
        bots: [{ id: 'bot_em' }, { id: 'bot_qa' }],
        botStatuses: { bot_em: 'idle', bot_qa: 'idle' },
        codeSessions: sessions,
      }),
    ).toEqual({
      tone: 'accent',
      activeCount: 1,
      waitingApprovalCount: 0,
      label: '1 active',
    });
  });
});

describe('computePendingApprovalCountsForRail', () => {
  const makeApproval = (
    overrides: Partial<{
      id: string;
      status: 'pending' | 'approved' | 'denied' | 'expired';
      botId: string | null;
      conversationId: string | null;
      codeSessionId: string | null;
    }> & { id: string },
  ) => ({
    status: 'pending' as const,
    botId: null,
    conversationId: null,
    codeSessionId: null,
    ...overrides,
  });

  const makeSession = (
    overrides: Partial<{
      id: string;
      status: 'active' | 'archived';
      parentCodeSessionId: string | null;
      linkedBotId: string | null;
      linkedConversationId: string | null;
      pendingApprovalCount: number;
    }> & { id: string },
  ) => ({
    status: 'active' as const,
    parentCodeSessionId: null,
    linkedBotId: null,
    linkedConversationId: null,
    pendingApprovalCount: 0,
    ...overrides,
  });

  it('counts direct Bot and Channel approvals and ignores non-channel conversations in byChannel', () => {
    const result = computePendingApprovalCountsForRail({
      approvals: [
        makeApproval({ id: 'ap_dm', botId: 'bot_em', conversationId: 'dm_em' }),
        makeApproval({ id: 'ap_chan', botId: 'bot_em', conversationId: 'chan_eng' }),
        makeApproval({ id: 'ap_chan_only', botId: null, conversationId: 'chan_ops' }),
      ],
      approvalsHydrated: true,
      codeSessions: [],
      channels: [{ id: 'chan_eng' }, { id: 'chan_ops' }],
    });

    expect(result).toEqual({
      byBot: { bot_em: 2 },
      byChannel: { chan_eng: 1, chan_ops: 1 },
    });
  });

  it('rolls up linked Code Session approvals (botId: null, conversationId: null) to owning Bot and Channel', () => {
    const codeSessions = [
      makeSession({
        id: 'cs_dm_root',
        linkedBotId: 'bot_em',
        linkedConversationId: 'dm_em',
      }),
      makeSession({
        id: 'cs_chan_root',
        linkedBotId: 'bot_qa',
        linkedConversationId: 'chan_eng',
      }),
      makeSession({
        id: 'cs_standalone',
        linkedBotId: null,
        linkedConversationId: null,
      }),
    ];

    const result = computePendingApprovalCountsForRail({
      approvals: [
        makeApproval({ id: 'ap_1', codeSessionId: 'cs_dm_root' }),
        makeApproval({ id: 'ap_2', codeSessionId: 'cs_chan_root' }),
        makeApproval({ id: 'ap_3', codeSessionId: 'cs_chan_root' }),
        makeApproval({ id: 'ap_solo', codeSessionId: 'cs_standalone' }),
        makeApproval({ id: 'ap_missing', codeSessionId: 'cs_unknown' }),
      ],
      approvalsHydrated: true,
      codeSessions,
      channels: [{ id: 'chan_eng' }],
    });

    expect(result).toEqual({
      byBot: { bot_em: 1, bot_qa: 2 },
      byChannel: { chan_eng: 2 },
    });

    // Collapsed Bots & Channels indicator reflects rolled-up Code Session approvals
    expect(
      computeCollapsedTeamIndicator({
        bots: [{ id: 'bot_em' }, { id: 'bot_qa' }],
        botStatuses: { bot_em: 'idle', bot_qa: 'idle' },
        channelIds: ['chan_eng'],
        pendingApprovalCountByBot: result.byBot,
        pendingApprovalCountByChannel: result.byChannel,
      }),
    ).toEqual({
      tone: 'warn',
      activeCount: 0,
      waitingApprovalCount: 2,
      label: '2 waiting',
    });
  });

  it('walks parentCodeSessionId for nested child and grandchild Agents and guards against cycles', () => {
    const codeSessions = [
      makeSession({
        id: 'cs_root',
        linkedBotId: 'bot_em',
        linkedConversationId: 'chan_eng',
      }),
      makeSession({
        id: 'cs_child',
        parentCodeSessionId: 'cs_root',
      }),
      makeSession({
        id: 'cs_grandchild',
        parentCodeSessionId: 'cs_child',
      }),
      // Self-cycle
      makeSession({
        id: 'cs_self_cycle',
        parentCodeSessionId: 'cs_self_cycle',
      }),
      // Multi-node cycle
      makeSession({
        id: 'cs_cycle_a',
        parentCodeSessionId: 'cs_cycle_b',
      }),
      makeSession({
        id: 'cs_cycle_b',
        parentCodeSessionId: 'cs_cycle_a',
        linkedBotId: 'bot_qa',
      }),
      // Active child whose root ancestor was archived still resolves its owning Bot/Channel
      makeSession({
        id: 'cs_arch_root',
        status: 'archived',
        linkedBotId: 'bot_ops',
        linkedConversationId: 'chan_ops',
      }),
      makeSession({
        id: 'cs_active_orphan_child',
        status: 'active',
        parentCodeSessionId: 'cs_arch_root',
      }),
    ];

    const result = computePendingApprovalCountsForRail({
      approvals: [
        makeApproval({ id: 'ap_root', codeSessionId: 'cs_root' }),
        makeApproval({ id: 'ap_child', codeSessionId: 'cs_child' }),
        makeApproval({ id: 'ap_grand', codeSessionId: 'cs_grandchild' }),
        makeApproval({ id: 'ap_self', codeSessionId: 'cs_self_cycle' }),
        makeApproval({ id: 'ap_cycle', codeSessionId: 'cs_cycle_a' }),
        makeApproval({ id: 'ap_active_child', codeSessionId: 'cs_active_orphan_child' }),
      ],
      approvalsHydrated: true,
      codeSessions,
      channels: [{ id: 'chan_eng' }, { id: 'chan_ops' }],
    });

    expect(result).toEqual({
      byBot: { bot_em: 3, bot_qa: 1, bot_ops: 1 },
      byChannel: { chan_eng: 3, chan_ops: 1 },
    });
  });

  it('ignores archived Code Sessions and non-pending approvals and avoids double-counting', () => {
    const codeSessions = [
      makeSession({
        id: 'cs_active',
        linkedBotId: 'bot_em',
        linkedConversationId: 'chan_eng',
      }),
      makeSession({
        id: 'cs_archived',
        status: 'archived',
        linkedBotId: 'bot_em',
        linkedConversationId: 'chan_eng',
        pendingApprovalCount: 4,
      }),
    ];

    const result = computePendingApprovalCountsForRail({
      approvals: [
        // Direct botId + conversationId + codeSessionId all point to the same Bot/Channel -> count once
        makeApproval({
          id: 'ap_same',
          botId: 'bot_em',
          conversationId: 'chan_eng',
          codeSessionId: 'cs_active',
        }),
        // Duplicate entry with same approval id -> still counted once
        makeApproval({
          id: 'ap_same',
          botId: 'bot_em',
          conversationId: 'chan_eng',
          codeSessionId: 'cs_active',
        }),
        // Direct Bot approval + distinct Code Session approval sum cleanly
        makeApproval({ id: 'ap_direct_bot', botId: 'bot_em' }),
        // Archived session approval is ignored
        makeApproval({ id: 'ap_archived_cs', codeSessionId: 'cs_archived' }),
        // Non-pending approvals are ignored
        makeApproval({ id: 'ap_approved', status: 'approved', codeSessionId: 'cs_active' }),
        makeApproval({ id: 'ap_denied', status: 'denied', botId: 'bot_em' }),
        makeApproval({ id: 'ap_expired', status: 'expired', conversationId: 'chan_eng' }),
      ],
      approvalsHydrated: true,
      codeSessions,
      channels: [{ id: 'chan_eng' }],
    });

    expect(result).toEqual({
      byBot: { bot_em: 2 },
      byChannel: { chan_eng: 1 },
    });
  });

  it('falls back to Code Session pendingApprovalCount before hydration without double-counting once hydrated', () => {
    const codeSessions = [
      makeSession({
        id: 'cs_root',
        linkedBotId: 'bot_em',
        linkedConversationId: 'chan_eng',
        pendingApprovalCount: 2,
      }),
      makeSession({
        id: 'cs_child',
        parentCodeSessionId: 'cs_root',
        pendingApprovalCount: 1,
      }),
      makeSession({
        id: 'cs_archived',
        status: 'archived',
        linkedBotId: 'bot_em',
        linkedConversationId: 'chan_eng',
        pendingApprovalCount: 5,
      }),
    ];

    // Before hydration with no approvals loaded yet -> falls back to active session counts
    expect(
      computePendingApprovalCountsForRail({
        approvals: [],
        approvalsHydrated: false,
        codeSessions,
        channels: [{ id: 'chan_eng' }],
      }),
    ).toEqual({
      byBot: { bot_em: 3 },
      byChannel: { chan_eng: 3 },
    });

    // Before hydration with one live WS approval already present for cs_root -> fills only remaining delta
    expect(
      computePendingApprovalCountsForRail({
        approvals: [makeApproval({ id: 'ap_ws_1', codeSessionId: 'cs_root' })],
        approvalsHydrated: false,
        codeSessions,
        channels: [{ id: 'chan_eng' }],
      }),
    ).toEqual({
      byBot: { bot_em: 3 },
      byChannel: { chan_eng: 3 },
    });

    // Once hydrated -> uses live approvals only, never double-counting session.pendingApprovalCount
    expect(
      computePendingApprovalCountsForRail({
        approvals: [
          makeApproval({ id: 'ap_1', codeSessionId: 'cs_root' }),
          makeApproval({ id: 'ap_2', codeSessionId: 'cs_root' }),
          makeApproval({ id: 'ap_3', codeSessionId: 'cs_child' }),
        ],
        approvalsHydrated: true,
        codeSessions,
        channels: [{ id: 'chan_eng' }],
      }),
    ).toEqual({
      byBot: { bot_em: 3 },
      byChannel: { chan_eng: 3 },
    });

    // Once hydrated and approvals resolved -> stale summary pendingApprovalCount does not linger
    expect(
      computePendingApprovalCountsForRail({
        approvals: [],
        approvalsHydrated: true,
        codeSessions,
        channels: [{ id: 'chan_eng' }],
      }),
    ).toEqual({
      byBot: {},
      byChannel: {},
    });
  });
});

describe('returnContext breadcrumb builders', () => {
  it('builds exact returnContext labels for Direct Chat, Channel, and Thread', () => {
    expect(
      buildReturnContextForConversation({
        conversation: {
          id: 'dm_em',
          kind: 'direct_chat',
          title: 'Engineering Manager',
          parentConversationId: null,
          defaultResponderBotId: 'bot_em',
        },
        bot: { id: 'bot_em', slug: 'em', name: 'Engineering Manager' },
      }),
    ).toEqual({
      kind: 'bot',
      botId: 'bot_em',
      conversationId: 'dm_em',
      label: '@em',
    });

    expect(
      buildReturnContextForConversation({
        conversation: {
          id: 'chan_eng',
          kind: 'channel',
          title: 'engineering',
          parentConversationId: null,
          defaultResponderBotId: null,
        },
      }),
    ).toEqual({
      kind: 'channel',
      botId: null,
      conversationId: 'chan_eng',
      label: '#engineering',
    });

    expect(
      buildReturnContextForConversation({
        conversation: {
          id: 'thr_1',
          kind: 'thread',
          title: 'Deploy discussion',
          parentConversationId: 'chan_eng',
          defaultResponderBotId: null,
        },
        parentConversation: {
          id: 'chan_eng',
          kind: 'channel',
          title: 'engineering',
          defaultResponderBotId: null,
        },
      }),
    ).toEqual({
      kind: 'thread',
      botId: null,
      conversationId: 'chan_eng',
      threadId: 'thr_1',
      label: '#engineering thread',
    });

    expect(buildReturnContextForHarnesses()).toEqual({
      kind: 'harnesses',
      label: 'Harnesses',
    });
  });
});

describe('shouldAutoOpenSessionsInspector', () => {
  const botDispatchedRoot = {
    parentCodeSessionId: null,
    status: 'active' as const,
    linkedBotId: 'bot_em',
    linkedConversationId: 'dm_em',
  };

  it('auto-opens RightInspector to sessions on matching Bot-linked root session unless dismissed', () => {
    expect(
      shouldAutoOpenSessionsInspector({
        session: botDispatchedRoot,
        activeView: 'chat',
        selectedConversationId: 'dm_em',
        selectedBotId: 'bot_em',
        inspectorOpen: false,
        inspectorTab: 'details',
        dismissedForVisit: false,
      }),
    ).toBe(true);

    // Respects explicit dismissal during current conversation visit
    expect(
      shouldAutoOpenSessionsInspector({
        session: botDispatchedRoot,
        activeView: 'chat',
        selectedConversationId: 'dm_em',
        selectedBotId: 'bot_em',
        inspectorOpen: false,
        inspectorTab: 'details',
        dismissedForVisit: true,
      }),
    ).toBe(false);

    // Matches Direct Chat when Bot dispatches from a Channel too
    expect(
      shouldAutoOpenSessionsInspector({
        session: { ...botDispatchedRoot, linkedConversationId: 'chan_eng' },
        activeView: 'chat',
        selectedConversationId: 'dm_em',
        selectedBotId: 'bot_em',
        inspectorOpen: false,
        inspectorTab: 'details',
        dismissedForVisit: false,
      }),
    ).toBe(true);

    // Matches open Channel when linkedConversationId matches
    expect(
      shouldAutoOpenSessionsInspector({
        session: { ...botDispatchedRoot, linkedConversationId: 'chan_eng' },
        activeView: 'chat',
        selectedConversationId: 'chan_eng',
        selectedBotId: null,
        inspectorOpen: false,
        inspectorTab: 'details',
        dismissedForVisit: false,
      }),
    ).toBe(true);
  });

  it('suppresses auto-open for child sessions, standalone sessions, non-chat views, narrow viewports, or open Thread/Files tabs', () => {
    expect(
      shouldAutoOpenSessionsInspector({
        session: { ...botDispatchedRoot, parentCodeSessionId: 'cs_parent' },
        activeView: 'chat',
        selectedConversationId: 'dm_em',
        selectedBotId: 'bot_em',
        inspectorOpen: false,
        inspectorTab: 'details',
        dismissedForVisit: false,
      }),
    ).toBe(false);

    expect(
      shouldAutoOpenSessionsInspector({
        session: { ...botDispatchedRoot, linkedBotId: null, linkedConversationId: null },
        activeView: 'chat',
        selectedConversationId: 'dm_em',
        selectedBotId: 'bot_em',
        inspectorOpen: false,
        inspectorTab: 'details',
        dismissedForVisit: false,
      }),
    ).toBe(false);

    expect(
      shouldAutoOpenSessionsInspector({
        session: botDispatchedRoot,
        activeView: 'code_session',
        selectedConversationId: 'dm_em',
        selectedBotId: 'bot_em',
        inspectorOpen: false,
        inspectorTab: 'details',
        dismissedForVisit: false,
      }),
    ).toBe(false);

    expect(
      shouldAutoOpenSessionsInspector({
        session: botDispatchedRoot,
        activeView: 'harnesses',
        selectedConversationId: 'dm_em',
        selectedBotId: 'bot_em',
        inspectorOpen: false,
        inspectorTab: 'details',
        dismissedForVisit: false,
      }),
    ).toBe(false);

    expect(
      shouldAutoOpenSessionsInspector({
        session: botDispatchedRoot,
        activeView: 'chat',
        selectedConversationId: 'dm_em',
        selectedBotId: 'bot_em',
        inspectorOpen: false,
        inspectorTab: 'details',
        dismissedForVisit: false,
        isNarrowViewport: true,
      }),
    ).toBe(false);

    expect(
      shouldAutoOpenSessionsInspector({
        session: botDispatchedRoot,
        activeView: 'chat',
        selectedConversationId: 'dm_em',
        selectedBotId: 'bot_em',
        inspectorOpen: true,
        inspectorTab: 'thread',
        dismissedForVisit: false,
      }),
    ).toBe(false);
  });
});

describe('Engineering Manager starter instructions snippet', () => {
  it('fills editable markdown without wiping existing text or duplicating, using canonical glossary terms', () => {
    expect(applyStarterInstructions('', ENGINEERING_MANAGER_STARTER_INSTRUCTIONS)).toBe(
      ENGINEERING_MANAGER_STARTER_INSTRUCTIONS,
    );
    const appended = applyStarterInstructions(
      'Always reply in Spanish.',
      ENGINEERING_MANAGER_STARTER_INSTRUCTIONS,
    );
    expect(appended).toContain('Always reply in Spanish.');
    expect(appended).toContain(ENGINEERING_MANAGER_STARTER_INSTRUCTIONS);
    expect(applyStarterInstructions(appended, ENGINEERING_MANAGER_STARTER_INSTRUCTIONS)).toBe(
      appended,
    );

    // Must not use forbidden _Avoid_ terms from GLOSSARY.md
    expect(ENGINEERING_MANAGER_STARTER_INSTRUCTIONS).not.toMatch(/Managed Session/i);
    expect(ENGINEERING_MANAGER_STARTER_INSTRUCTIONS).not.toMatch(/\bOrchestrator\b/i);
  });
});

describe('workspace Code Session tab strip state helpers', () => {
  it('opens tabs idempotently and closes active tabs cleanly with adjacent fallback to anchor', () => {
    let tabs = openTabInList([], 'cs_1');
    tabs = openTabInList(tabs, 'cs_2');
    tabs = openTabInList(tabs, 'cs_3');
    tabs = openTabInList(tabs, 'cs_2');
    expect(tabs).toEqual(['cs_1', 'cs_2', 'cs_3']);

    // Closing an inactive tab keeps active selection intact
    const closeInactive = closeTabInList(tabs, 'cs_3', 'cs_2');
    expect(closeInactive).toEqual({ nextTabs: ['cs_1', 'cs_2'], nextActiveSessionId: 'cs_2' });

    // Closing the active middle/last tab falls back to previous tab
    const closeActiveLast = closeTabInList(closeInactive.nextTabs, 'cs_2', 'cs_2');
    expect(closeActiveLast).toEqual({ nextTabs: ['cs_1'], nextActiveSessionId: 'cs_1' });

    // Closing the first tab while active picks the next remaining tab
    const closeActiveFirst = closeTabInList(['cs_1', 'cs_2'], 'cs_1', 'cs_1');
    expect(closeActiveFirst).toEqual({ nextTabs: ['cs_2'], nextActiveSessionId: 'cs_2' });

    // Closing the last remaining tab returns null (returns to pinned anchor tab)
    const closeLast = closeTabInList(['cs_1'], 'cs_1', 'cs_1');
    expect(closeLast).toEqual({ nextTabs: [], nextActiveSessionId: null });
  });

  it('prunes deleted Code Sessions and drops standalone tree contexts whose root was deleted', () => {
    const pruned = pruneCodeSessionTabsMap(
      {
        conv_em: ['cs_1', 'cs_deleted', 'cs_2'],
        conv_empty: ['cs_deleted'],
        [standaloneTreeContextKey('cs_root_gone')]: ['cs_child_1'],
        [standaloneTreeContextKey('cs_root_alive')]: ['cs_child_alive', 'cs_deleted'],
      },
      new Set(['cs_1', 'cs_2', 'cs_root_alive', 'cs_child_alive']),
    );
    expect(pruned).toEqual({
      conv_em: ['cs_1', 'cs_2'],
      [standaloneTreeContextKey('cs_root_alive')]: ['cs_child_alive'],
    });
    expect(isStandaloneTreeContextKey(standaloneTreeContextKey('cs_root_alive'))).toBe(true);
    expect(isStandaloneTreeContextKey('conv_em')).toBe(false);
  });

  it('resolves standalone tree root only when viewing a child or a root with active children', () => {
    const sessions = [
      { id: 'cs_solo', parentCodeSessionId: null, status: 'active' as const },
      { id: 'cs_root', parentCodeSessionId: null, status: 'active' as const },
      { id: 'cs_child', parentCodeSessionId: 'cs_root', status: 'active' as const },
      { id: 'cs_grandchild', parentCodeSessionId: 'cs_child', status: 'active' as const },
      { id: 'cs_root_arch_child', parentCodeSessionId: null, status: 'active' as const },
      {
        id: 'cs_arch_child',
        parentCodeSessionId: 'cs_root_arch_child',
        status: 'archived' as const,
      },
    ];

    expect(resolveStandaloneTreeRootId('cs_solo', sessions)).toBeNull();
    expect(resolveStandaloneTreeRootId('cs_root_arch_child', sessions)).toBeNull();
    expect(resolveStandaloneTreeRootId('cs_root', sessions)).toBe('cs_root');
    expect(resolveStandaloneTreeRootId('cs_child', sessions)).toBe('cs_root');
    expect(resolveStandaloneTreeRootId('cs_grandchild', sessions)).toBe('cs_root');

    expect(findRootCodeSessionId('cs_solo', sessions)).toBe('cs_solo');
    expect(findRootCodeSessionId('cs_root_arch_child', sessions)).toBe('cs_root_arch_child');
    expect(findRootCodeSessionId('cs_grandchild', sessions)).toBe('cs_root');
    expect(findRootCodeSessionId('missing', sessions)).toBeNull();
  });

  it('auto-opens Agents inspector when a child Agent spawns in the currently viewed standalone tree', () => {
    const sessions = [
      { id: 'cs_root', parentCodeSessionId: null },
      { id: 'cs_child_1', parentCodeSessionId: 'cs_root' },
      { id: 'cs_other_root', parentCodeSessionId: null },
    ];
    const spawnedChild = {
      parentCodeSessionId: 'cs_root',
      status: 'active' as const,
      linkedBotId: null,
      linkedConversationId: null,
    };

    // Viewing the root Agent directly
    expect(
      shouldAutoOpenSessionsInspector({
        session: spawnedChild,
        activeView: 'code_session',
        selectedConversationId: null,
        selectedBotId: null,
        selectedCodeSessionId: 'cs_root',
        sessions,
        inspectorOpen: false,
        inspectorTab: 'details',
        dismissedForVisit: false,
      }),
    ).toBe(true);

    // Viewing a sibling in the same tree
    expect(
      shouldAutoOpenSessionsInspector({
        session: spawnedChild,
        activeView: 'code_session',
        selectedConversationId: null,
        selectedBotId: null,
        selectedCodeSessionId: 'cs_child_1',
        sessions,
        inspectorOpen: false,
        inspectorTab: 'details',
        dismissedForVisit: false,
      }),
    ).toBe(true);

    // Viewing an unrelated tree does not auto-open
    expect(
      shouldAutoOpenSessionsInspector({
        session: spawnedChild,
        activeView: 'code_session',
        selectedConversationId: null,
        selectedBotId: null,
        selectedCodeSessionId: 'cs_other_root',
        sessions,
        inspectorOpen: false,
        inspectorTab: 'details',
        dismissedForVisit: false,
      }),
    ).toBe(false);

    // Respects explicit dismissal
    expect(
      shouldAutoOpenSessionsInspector({
        session: spawnedChild,
        activeView: 'code_session',
        selectedConversationId: null,
        selectedBotId: null,
        selectedCodeSessionId: 'cs_root',
        sessions,
        inspectorOpen: false,
        inspectorTab: 'details',
        dismissedForVisit: true,
      }),
    ).toBe(false);
  });
});
