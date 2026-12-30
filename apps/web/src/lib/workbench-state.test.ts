import { describe, expect, it } from 'vitest';
import {
  applyStarterInstructions,
  buildReturnContextForConversation,
  buildReturnContextForHarnesses,
  closeTabInList,
  computeCollapsedTeamIndicator,
  ENGINEERING_MANAGER_STARTER_INSTRUCTIONS,
  findRootCodeSessionId,
  isStandaloneTreeContextKey,
  loadTeamCollapsed,
  openTabInList,
  pruneCodeSessionTabsMap,
  resolveBotDisplayStatus,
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
