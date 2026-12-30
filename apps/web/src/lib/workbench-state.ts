import type {
  Approval,
  Bot,
  BotRuntimeStatus,
  CodeSession,
  CodeSessionRuntimeState,
  CodeSessionSummary,
  Conversation,
} from '@singularity/contracts';

export const TEAM_COLLAPSED_STORAGE_KEY = 'singularity.leftRail.teamCollapsed';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export type MainView =
  | 'chat'
  | 'code_session'
  | 'new_code_session'
  | 'approvals'
  | 'harnesses'
  | 'routines'
  | 'services'
  | 'plugins'
  | 'providers'
  | 'usage'
  | 'settings';

export type InspectorTab = 'sessions' | 'details' | 'thread' | 'files';

export type CodeInspectorTab = 'worktree' | 'sessions';

export function standaloneTreeContextKey(rootCodeSessionId: string): string {
  return `tree:${rootCodeSessionId}`;
}

export function isStandaloneTreeContextKey(key: string | null | undefined): boolean {
  return Boolean(key && key.startsWith('tree:'));
}

export function openTabInList(tabs: readonly string[], sessionId: string): string[] {
  if (!sessionId || tabs.includes(sessionId)) return [...tabs];
  return [...tabs, sessionId];
}

export function closeTabInList(
  tabs: readonly string[],
  sessionId: string,
  activeSessionId: string | null,
): { nextTabs: string[]; nextActiveSessionId: string | null } {
  const index = tabs.indexOf(sessionId);
  if (index === -1) {
    return { nextTabs: [...tabs], nextActiveSessionId: activeSessionId };
  }
  const nextTabs = tabs.filter((id) => id !== sessionId);
  if (activeSessionId !== sessionId) {
    return { nextTabs, nextActiveSessionId: activeSessionId };
  }
  const nextActiveSessionId = index > 0 ? (nextTabs[index - 1] ?? null) : (nextTabs[0] ?? null);
  return { nextTabs, nextActiveSessionId };
}

export function pruneCodeSessionTabsMap(
  tabsByContext: Readonly<Record<string, readonly string[]>>,
  validSessionIds: ReadonlySet<string>,
): Record<string, string[]> {
  const next: Record<string, string[]> = {};
  for (const [key, tabs] of Object.entries(tabsByContext)) {
    if (isStandaloneTreeContextKey(key)) {
      const rootId = key.slice('tree:'.length);
      if (!validSessionIds.has(rootId)) continue;
    }
    const kept = tabs.filter((id) => validSessionIds.has(id));
    if (kept.length > 0) {
      next[key] = kept;
    }
  }
  return next;
}

export function findRootCodeSessionId(
  sessionId: string | null | undefined,
  sessions: readonly Pick<CodeSession, 'id' | 'parentCodeSessionId'>[],
): string | null {
  if (!sessionId) return null;
  const byId = new Map(sessions.map((s) => [s.id, s]));
  let current = byId.get(sessionId);
  if (!current) return null;

  const visited = new Set<string>([current.id]);
  while (current.parentCodeSessionId) {
    if (visited.has(current.parentCodeSessionId)) break;
    const parent = byId.get(current.parentCodeSessionId);
    if (!parent) break;
    visited.add(parent.id);
    current = parent;
  }

  return current.id;
}

export function resolveStandaloneTreeRootId(
  sessionId: string | null | undefined,
  sessions: readonly Pick<CodeSession, 'id' | 'parentCodeSessionId' | 'status'>[],
): string | null {
  const rootId = findRootCodeSessionId(sessionId, sessions);
  if (!rootId) return null;
  if (rootId !== sessionId) return rootId;
  const hasActiveChild = sessions.some(
    (s) => s.parentCodeSessionId === rootId && s.status === 'active',
  );
  return hasActiveChild ? rootId : null;
}

export interface ReturnContext {
  kind: 'bot' | 'channel' | 'thread' | 'harnesses';
  botId?: string | null;
  conversationId?: string | null;
  threadId?: string | null;
  label: string;
}

export function buildReturnContextForHarnesses(): ReturnContext {
  return {
    kind: 'harnesses',
    label: 'Harnesses',
  };
}

export interface CollapsedTeamIndicator {
  tone: 'warn' | 'accent' | 'none';
  activeCount: number;
  waitingApprovalCount: number;
  label: string | null;
}

export function loadTeamCollapsed(storage?: StorageLike | null): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(TEAM_COLLAPSED_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

export function saveTeamCollapsed(
  storage: StorageLike | null | undefined,
  collapsed: boolean,
): void {
  if (!storage) return;
  try {
    storage.setItem(TEAM_COLLAPSED_STORAGE_KEY, collapsed ? 'true' : 'false');
  } catch {
    // Ignore storage restrictions
  }
}

export type ChannelDisplayStatus = 'idle' | 'working' | 'waiting_approval';

export function resolveBotDisplayStatus(
  runtimeStatus: BotRuntimeStatus | undefined,
  pendingApprovalCount = 0,
): BotRuntimeStatus {
  if (pendingApprovalCount > 0) return 'waiting_approval';
  return runtimeStatus ?? 'idle';
}

export type BotPresence = 'error' | 'waiting_approval' | 'thinking' | 'agents_working' | 'idle';

export interface BotPresenceAvatarProps {
  status: BotRuntimeStatus;
  working: boolean;
}

export function botPresenceAvatarProps(presence: BotPresence): BotPresenceAvatarProps {
  switch (presence) {
    case 'waiting_approval':
      return { status: 'waiting_approval', working: false };
    case 'error':
      return { status: 'error', working: false };
    case 'thinking':
      return { status: 'thinking', working: false };
    case 'agents_working':
      return { status: 'idle', working: true };
    default:
      return { status: 'idle', working: false };
  }
}

export function resolveChannelDisplayStatus(
  activeTurnCount: number,
  pendingApprovalCount = 0,
): ChannelDisplayStatus {
  if (pendingApprovalCount > 0) return 'waiting_approval';
  if (activeTurnCount > 0) return 'working';
  return 'idle';
}

export interface RailPendingApprovalCounts {
  byBot: Record<string, number>;
  byChannel: Record<string, number>;
}

export type RailApprovalInput = Pick<
  Approval,
  'id' | 'status' | 'botId' | 'conversationId' | 'codeSessionId'
>;

export type RailCodeSessionInput = Pick<
  CodeSessionSummary,
  | 'id'
  | 'status'
  | 'parentCodeSessionId'
  | 'linkedBotId'
  | 'linkedConversationId'
  | 'pendingApprovalCount'
>;

export type BotPresenceCodeSessionInput = RailCodeSessionInput &
  Pick<CodeSessionSummary, 'runtimeState'>;

export function resolveCodeSessionRailOwnership(
  session: RailCodeSessionInput,
  sessionsById: ReadonlyMap<string, RailCodeSessionInput>,
): { botId: string | null; conversationId: string | null } {
  let botId: string | null = null;
  let conversationId: string | null = null;
  let cursor: RailCodeSessionInput | undefined = session;
  const visited = new Set<string>();

  while (cursor && (!botId || !conversationId)) {
    if (visited.has(cursor.id)) break;
    visited.add(cursor.id);
    if (!botId && cursor.linkedBotId) {
      botId = cursor.linkedBotId;
    }
    if (!conversationId && cursor.linkedConversationId) {
      conversationId = cursor.linkedConversationId;
    }
    if (!cursor.parentCodeSessionId) break;
    cursor = sessionsById.get(cursor.parentCodeSessionId);
  }

  return { botId, conversationId };
}

export function computePendingApprovalCountsForRail(params: {
  approvals: readonly RailApprovalInput[];
  approvalsHydrated?: boolean;
  codeSessions: readonly RailCodeSessionInput[];
  channels: readonly Pick<Conversation, 'id'>[];
}): RailPendingApprovalCounts {
  const approvalsHydrated = params.approvalsHydrated ?? true;
  const channelIds = new Set(params.channels.map((channel) => channel.id));
  const sessionsById = new Map(params.codeSessions.map((session) => [session.id, session]));

  const botApprovalIds = new Map<string, Set<string>>();
  const channelApprovalIds = new Map<string, Set<string>>();
  const livePendingApprovalIdsBySession = new Map<string, Set<string>>();

  const addApprovalId = (map: Map<string, Set<string>>, key: string, approvalId: string) => {
    let ids = map.get(key);
    if (!ids) {
      ids = new Set<string>();
      map.set(key, ids);
    }
    ids.add(approvalId);
  };

  for (const approval of params.approvals) {
    if (approval.status !== 'pending') continue;

    if (approval.botId) {
      addApprovalId(botApprovalIds, approval.botId, approval.id);
    }

    if (approval.conversationId && channelIds.has(approval.conversationId)) {
      addApprovalId(channelApprovalIds, approval.conversationId, approval.id);
    }

    if (approval.codeSessionId) {
      const session = sessionsById.get(approval.codeSessionId);
      if (session && session.status === 'active') {
        addApprovalId(livePendingApprovalIdsBySession, session.id, approval.id);
        const owner = resolveCodeSessionRailOwnership(session, sessionsById);
        if (owner.botId) {
          addApprovalId(botApprovalIds, owner.botId, approval.id);
        }
        if (owner.conversationId && channelIds.has(owner.conversationId)) {
          addApprovalId(channelApprovalIds, owner.conversationId, approval.id);
        }
      }
    }
  }

  const byBot: Record<string, number> = {};
  for (const [botId, ids] of botApprovalIds) {
    if (ids.size > 0) {
      byBot[botId] = ids.size;
    }
  }

  const byChannel: Record<string, number> = {};
  for (const [channelId, ids] of channelApprovalIds) {
    if (ids.size > 0) {
      byChannel[channelId] = ids.size;
    }
  }

  if (!approvalsHydrated) {
    for (const session of params.codeSessions) {
      if (session.status !== 'active') continue;
      const summaryPending = Number.isFinite(session.pendingApprovalCount)
        ? Math.max(0, session.pendingApprovalCount)
        : 0;
      if (summaryPending <= 0) continue;

      const liveCount = livePendingApprovalIdsBySession.get(session.id)?.size ?? 0;
      const fallbackExtra = Math.max(0, summaryPending - liveCount);
      if (fallbackExtra <= 0) continue;

      const owner = resolveCodeSessionRailOwnership(session, sessionsById);
      if (owner.botId) {
        byBot[owner.botId] = (byBot[owner.botId] ?? 0) + fallbackExtra;
      }
      if (owner.conversationId && channelIds.has(owner.conversationId)) {
        byChannel[owner.conversationId] = (byChannel[owner.conversationId] ?? 0) + fallbackExtra;
      }
    }
  }

  return { byBot, byChannel };
}

function ownedActiveSessionsForBot(
  botId: string,
  sessions: readonly BotPresenceCodeSessionInput[],
): BotPresenceCodeSessionInput[] {
  const sessionsById: ReadonlyMap<string, RailCodeSessionInput> = new Map(
    sessions.map((session) => [session.id, session]),
  );
  return sessions.filter((session) => {
    if (session.status !== 'active') return false;
    return resolveCodeSessionRailOwnership(session, sessionsById).botId === botId;
  });
}

function botHasOwnedAgentRuntime(
  botId: string,
  sessions: readonly BotPresenceCodeSessionInput[],
  runtimeState: CodeSessionRuntimeState,
): boolean {
  return ownedActiveSessionsForBot(botId, sessions).some(
    (session) => session.runtimeState === runtimeState,
  );
}

export function botHasRunningOwnedAgent(
  botId: string,
  sessions: readonly BotPresenceCodeSessionInput[],
): boolean {
  return botHasOwnedAgentRuntime(botId, sessions, 'running');
}

export function resolveBotPresence(params: {
  botId: string;
  runtimeStatus?: BotRuntimeStatus;
  pendingApprovalCount?: number;
  sessions?: readonly BotPresenceCodeSessionInput[];
}): BotPresence {
  const pendingApprovalCount = params.pendingApprovalCount ?? 0;
  const sessions = params.sessions ?? [];
  const displayStatus = resolveBotDisplayStatus(params.runtimeStatus, pendingApprovalCount);

  if (displayStatus === 'waiting_approval') return 'waiting_approval';
  if (botHasOwnedAgentRuntime(params.botId, sessions, 'waiting_approval')) {
    return 'waiting_approval';
  }
  if (displayStatus === 'error') return 'error';
  if (displayStatus === 'thinking') return 'thinking';
  if (botHasRunningOwnedAgent(params.botId, sessions)) return 'agents_working';
  return 'idle';
}

export function computeCollapsedTeamIndicator(params: {
  bots: readonly Pick<Bot, 'id'>[];
  botStatuses: Readonly<Record<string, BotRuntimeStatus | undefined>>;
  channelIds?: readonly string[];
  activeTurnsByConversation?: Readonly<Record<string, readonly unknown[] | undefined>>;
  pendingApprovalCountByBot?: Readonly<Record<string, number | undefined>>;
  pendingApprovalCountByChannel?: Readonly<Record<string, number | undefined>>;
  codeSessions?: readonly BotPresenceCodeSessionInput[];
}): CollapsedTeamIndicator {
  let waitingBots = 0;
  let thinkingBots = 0;

  for (const bot of params.bots) {
    const presence = resolveBotPresence({
      botId: bot.id,
      runtimeStatus: params.botStatuses[bot.id],
      pendingApprovalCount: params.pendingApprovalCountByBot?.[bot.id] ?? 0,
      sessions: params.codeSessions,
    });
    if (presence === 'waiting_approval') {
      waitingBots += 1;
    } else if (presence === 'thinking' || presence === 'agents_working') {
      thinkingBots += 1;
    }
  }

  let waitingChannels = 0;
  let activeChannels = 0;
  if (params.channelIds) {
    for (const channelId of params.channelIds) {
      const channelStatus = resolveChannelDisplayStatus(
        params.activeTurnsByConversation?.[channelId]?.length ?? 0,
        params.pendingApprovalCountByChannel?.[channelId] ?? 0,
      );
      if (channelStatus === 'waiting_approval') {
        waitingChannels += 1;
      } else if (channelStatus === 'working') {
        activeChannels += 1;
      }
    }
  }

  const waitingApprovalCount = Math.max(waitingBots, waitingChannels);
  const activeCount = Math.max(thinkingBots, activeChannels);

  if (waitingApprovalCount > 0) {
    return {
      tone: 'warn',
      activeCount,
      waitingApprovalCount,
      label:
        activeCount > 0
          ? `${waitingApprovalCount} waiting · ${activeCount} active`
          : `${waitingApprovalCount} waiting`,
    };
  }

  if (activeCount > 0) {
    return {
      tone: 'accent',
      activeCount,
      waitingApprovalCount: 0,
      label: `${activeCount} active`,
    };
  }

  return {
    tone: 'none',
    activeCount: 0,
    waitingApprovalCount: 0,
    label: null,
  };
}

export function buildReturnContextForConversation(params: {
  conversation: Pick<
    Conversation,
    'id' | 'kind' | 'title' | 'parentConversationId' | 'defaultResponderBotId'
  > | null;
  bot?: Pick<Bot, 'id' | 'slug' | 'name'> | null;
  parentConversation?: Pick<Conversation, 'id' | 'kind' | 'title' | 'defaultResponderBotId'> | null;
}): ReturnContext | null {
  const { conversation, bot, parentConversation } = params;
  if (!conversation) {
    if (!bot) return null;
    return {
      kind: 'bot',
      botId: bot.id,
      conversationId: null,
      label: `@${bot.slug}`,
    };
  }

  if (conversation.kind === 'thread') {
    const parentLabel =
      parentConversation?.kind === 'channel'
        ? `#${parentConversation.title} thread`
        : bot
          ? `@${bot.slug} thread`
          : 'Thread';
    return {
      kind: 'thread',
      botId:
        parentConversation?.kind === 'direct_chat'
          ? (bot?.id ?? parentConversation.defaultResponderBotId ?? null)
          : null,
      conversationId: conversation.parentConversationId ?? null,
      threadId: conversation.id,
      label: parentLabel,
    };
  }

  if (conversation.kind === 'channel') {
    return {
      kind: 'channel',
      botId: null,
      conversationId: conversation.id,
      label: `#${conversation.title}`,
    };
  }

  return {
    kind: 'bot',
    botId: bot?.id ?? conversation.defaultResponderBotId ?? null,
    conversationId: conversation.id,
    label: bot ? `@${bot.slug}` : conversation.title,
  };
}

export function shouldAutoOpenSessionsInspector(params: {
  session: Pick<
    CodeSession,
    'parentCodeSessionId' | 'status' | 'linkedBotId' | 'linkedConversationId'
  >;
  activeView: MainView;
  selectedConversationId: string | null;
  selectedBotId: string | null;
  selectedCodeSessionId?: string | null;
  sessions?: readonly Pick<CodeSession, 'id' | 'parentCodeSessionId'>[];
  inspectorOpen: boolean;
  inspectorTab: InspectorTab;
  dismissedForVisit: boolean;
  isNarrowViewport?: boolean;
}): boolean {
  const {
    session,
    activeView,
    selectedConversationId,
    selectedBotId,
    selectedCodeSessionId = null,
    sessions = [],
    inspectorOpen,
    inspectorTab,
    dismissedForVisit,
    isNarrowViewport = false,
  } = params;

  if (dismissedForVisit) return false;
  if (isNarrowViewport) return false;
  if (session.status !== 'active') return false;

  if (activeView === 'code_session') {
    if (session.parentCodeSessionId === null) return false;
    if (!selectedCodeSessionId) return false;
    if (session.parentCodeSessionId === selectedCodeSessionId) return true;
    const viewedRoot = findRootCodeSessionId(selectedCodeSessionId, sessions);
    const createdRoot = findRootCodeSessionId(session.parentCodeSessionId, sessions);
    return Boolean(viewedRoot && createdRoot && viewedRoot === createdRoot);
  }

  if (activeView !== 'chat') return false;
  if (session.parentCodeSessionId !== null) return false;
  if (!session.linkedBotId && !session.linkedConversationId) return false;

  // Never interrupt an active Thread or File viewer in the Right Inspector.
  if (inspectorOpen && (inspectorTab === 'thread' || inspectorTab === 'files')) {
    return false;
  }

  if (selectedBotId) {
    if (session.linkedBotId === selectedBotId) return true;
    if (selectedConversationId && session.linkedConversationId === selectedConversationId) {
      return true;
    }
    return false;
  }

  if (selectedConversationId && session.linkedConversationId === selectedConversationId) {
    return true;
  }

  return false;
}

export const ENGINEERING_MANAGER_STARTER_INSTRUCTIONS = [
  'You coordinate engineering and research work by inspecting registered Projects read-only, clarifying scope, and dispatching focused Agents with clear Briefs.',
  '',
  '## How you work',
  '- Inspect the relevant Project files before proposing or dispatching changes so Briefs cite real paths, invariants, and verification commands.',
  '- Keep small tasks to a single Agent (with a Project for repo edits, or without a Project for fresh-context research, writing, or analysis); split larger initiatives into non-overlapping Agents with explicit `owns`, constraints, and acceptance checks.',
  '- Review Agent outcomes, Checklist progress, and Pull Request status when updates arrive; steer targeted follow-ups or escalate clear trade-offs to the human after ~2 failed attempts.',
  '- Keep status updates concise: report decisions, blockers, verification results, and open Pull Requests rather than pasting raw tool output.',
].join('\n');

export function applyStarterInstructions(current: string, starter: string): string {
  const trimmedCurrent = current.trim();
  const trimmedStarter = starter.trim();
  if (!trimmedCurrent) return trimmedStarter;
  if (trimmedCurrent.includes(trimmedStarter)) return current;
  return `${trimmedCurrent}\n\n${trimmedStarter}`;
}
