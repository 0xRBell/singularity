import {
  summarizeChecklistProgress,
  type Approval,
  type ChecklistProgressSummary,
  type CodeSessionMountDetail,
  type CodeSessionSummary,
  type Conversation,
  type PullRequestBinding,
} from '@singularity/contracts';
import {
  childrenOf,
  descendantSignal,
  parentGlancePullRequest,
  treePullRequestBindings,
} from './code-session-tree';

export type ChatCodeSessionAttentionState =
  | 'waiting_approval'
  | 'running'
  | 'failed'
  | 'interrupted'
  | 'idle';

export type ChatCodeSessionsChipTone = 'warn' | 'accent' | 'err' | 'neutral';

export type BotAttributionMode = 'always' | 'mismatch_only';

export interface ChatCodeSessionChildViewModel {
  session: CodeSessionSummary;
  depth: number;
  attentionState: ChatCodeSessionAttentionState;
  pendingApprovalCount: number;
  primaryBranch: string | null;
  primaryProjectId: string | null;
  checklistProgress: ChecklistProgressSummary | null;
  statusLabel: string | null;
  primaryPullRequest: PullRequestBinding | null;
}

export interface ChatCodeSessionRowViewModel {
  session: CodeSessionSummary;
  attentionState: ChatCodeSessionAttentionState;
  pendingApprovalCount: number;
  primaryBranch: string | null;
  primaryProjectName: string | null;
  primaryProjectId: string | null;
  extraMountCount: number;
  canStop: boolean;
  showBotAttribution: boolean;
  statusLabel: string | null;
  descendantCount: number;
  descendantRunningCount: number;
  checklistProgress: ChecklistProgressSummary | null;
  primaryPullRequest: PullRequestBinding | null;
  totalPullRequestCount: number;
  childRows: ChatCodeSessionChildViewModel[];
  childrenExpandedByDefault: boolean;
}

export interface ChatCodeSessionsChipViewModel {
  visible: boolean;
  tone: ChatCodeSessionsChipTone;
  pulsing: boolean;
  label: string;
  threadCountLabel: string;
  ariaLabel: string;
  activeCount: number;
  archivedCount: number;
  waitingApprovalsTotal: number;
  runningCount: number;
  failedCount: number;
  interruptedCount: number;
  idleCount: number;
}

export interface ChatCodeSessionsProjection {
  activeRows: ChatCodeSessionRowViewModel[];
  thisChatRows: ChatCodeSessionRowViewModel[];
  fromChannelsRows: ChatCodeSessionRowViewModel[];
  hasOriginGroups: boolean;
  attentionGroup: ChatCodeSessionRowViewModel[];
  idleGroup: ChatCodeSessionRowViewModel[];
  archivedRows: ChatCodeSessionRowViewModel[];
  idleCollapsedByDefault: boolean;
  hasSplitGroups: boolean;
  chip: ChatCodeSessionsChipViewModel;
}

export interface ProjectChatCodeSessionsOptions {
  conversationId: string;
  conversationKind: Conversation['kind'];
  parentConversationKind?: Conversation['kind'] | null;
  directChatBotId?: string | null;
  sessions: readonly CodeSessionSummary[];
  approvals?: readonly Approval[];
  approvalsHydrated?: boolean;
}

export interface ProjectTreeChildCodeSessionsOptions {
  rootCodeSessionId: string;
  sessions: readonly CodeSessionSummary[];
  approvals?: readonly Approval[];
  approvalsHydrated?: boolean;
}

const ATTENTION_RANK: Record<ChatCodeSessionAttentionState, number> = {
  waiting_approval: 0,
  running: 1,
  failed: 2,
  interrupted: 3,
  idle: 4,
};

const ATTENTION_STATUS_LABELS: Record<ChatCodeSessionAttentionState, string | null> = {
  waiting_approval: 'Waiting Approval',
  running: 'Running',
  failed: 'Failed',
  interrupted: 'Interrupted',
  idle: null,
};

export function resolveBotAttributionMode(
  conversationKind: Conversation['kind'],
  parentConversationKind?: Conversation['kind'] | null,
): BotAttributionMode {
  if (conversationKind === 'direct_chat') return 'mismatch_only';
  if (conversationKind === 'thread' && parentConversationKind === 'direct_chat') {
    return 'mismatch_only';
  }
  return 'always';
}

export function shouldShowBotAttribution(params: {
  linkedBotId: string | null;
  mode: BotAttributionMode;
  directChatBotId?: string | null;
}): boolean {
  if (!params.linkedBotId) return false;
  if (params.mode === 'always') return true;
  return params.linkedBotId !== (params.directChatBotId ?? null);
}

export function computePendingApprovalCount(
  session: CodeSessionSummary,
  approvals?: readonly Approval[],
  approvalsHydrated?: boolean,
): number {
  if (session.status === 'archived') return 0;
  if (!approvals) return session.pendingApprovalCount;
  const livePending = approvals.filter(
    (a) => a.codeSessionId === session.id && a.status === 'pending',
  ).length;
  return approvalsHydrated
    ? livePending
    : Math.max(livePending, session.pendingApprovalCount);
}

export function getChatCodeSessionAttentionState(
  session: CodeSessionSummary,
  pendingApprovalCount: number,
): ChatCodeSessionAttentionState {
  if (session.status === 'archived') return 'idle';
  if (pendingApprovalCount > 0 || session.runtimeState === 'waiting_approval') {
    return 'waiting_approval';
  }
  if (session.runtimeState === 'running') {
    return 'running';
  }
  if (session.lastTurnStatus === 'failed') {
    return 'failed';
  }
  if (session.lastTurnStatus === 'interrupted') {
    return 'interrupted';
  }
  return 'idle';
}

function getDefaultMount(
  mounts: readonly CodeSessionMountDetail[],
): CodeSessionMountDetail | null {
  if (mounts.length === 0) return null;
  return mounts.find((m) => m.worktree.origin === 'managed') ?? mounts[0] ?? null;
}

export function formatChecklistProgressLine(
  progress: ChecklistProgressSummary | null | undefined,
): string | null {
  if (!progress || progress.total <= 0) return null;
  const base = `${progress.completed}/${progress.total}`;
  if (progress.currentStepTitle) {
    return `${base} · ${progress.currentStepTitle}`;
  }
  if (progress.completed === progress.total) {
    return `${base} · Complete`;
  }
  return base;
}

export function formatChatCodeSessionsChipLabel(counts: {
  activeCount: number;
  waitingApprovalsTotal: number;
  runningCount: number;
  failedCount: number;
  interruptedCount: number;
  idleCount: number;
}): string {
  const {
    activeCount,
    waitingApprovalsTotal,
    runningCount,
    failedCount,
    interruptedCount,
    idleCount,
  } = counts;
  const errorCount = failedCount + interruptedCount;
  const segments: string[] = [];

  if (waitingApprovalsTotal > 0) {
    segments.push(
      `${waitingApprovalsTotal} approval${waitingApprovalsTotal === 1 ? '' : 's'}`,
    );
  }
  if (runningCount > 0) {
    segments.push(`${runningCount} running`);
  }
  if (errorCount > 0) {
    segments.push(failedCount > 0 ? `${errorCount} failed` : `${errorCount} interrupted`);
  }

  if (segments.length === 0) {
    return `${activeCount} Agent${activeCount === 1 ? '' : 's'}`;
  }

  const head = segments.slice(0, 2).join(' · ');
  if (idleCount > 0 && segments.length === 1) {
    return `${head} · ${activeCount} agents`;
  }
  if (idleCount > 0 && segments.length >= 2) {
    return `${head} (+${idleCount})`;
  }
  return head;
}

function buildChildRows(
  rootId: string,
  sessions: readonly CodeSessionSummary[],
  approvals?: readonly Approval[],
  approvalsHydrated?: boolean,
): ChatCodeSessionChildViewModel[] {
  const out: ChatCodeSessionChildViewModel[] = [];
  const walk = (parentId: string, depth: number) => {
    for (const child of childrenOf(sessions, parentId, 'active')) {
      const pendingApprovalCount = computePendingApprovalCount(
        child,
        approvals,
        approvalsHydrated,
      );
      const attentionState = getChatCodeSessionAttentionState(child, pendingApprovalCount);
      const defaultMount = getDefaultMount(child.mounts);
      out.push({
        session: child,
        depth,
        attentionState,
        pendingApprovalCount,
        primaryBranch: defaultMount?.worktree.branch ?? null,
        primaryProjectId: defaultMount?.worktree.projectId ?? null,
        checklistProgress: summarizeChecklistProgress(child.checklist),
        statusLabel: ATTENTION_STATUS_LABELS[attentionState],
        primaryPullRequest: child.primaryPullRequest ?? null,
      });
      walk(child.id, depth + 1);
    }
  };
  walk(rootId, 1);
  return out;
}

function buildRow(
  session: CodeSessionSummary,
  options: {
    approvals?: readonly Approval[];
    approvalsHydrated?: boolean;
    attributionMode: BotAttributionMode;
    directChatBotId?: string | null;
    sessions?: readonly CodeSessionSummary[];
  },
): ChatCodeSessionRowViewModel {
  const allSessions = options.sessions ?? [];
  const pendingApprovalCount = computePendingApprovalCount(
    session,
    options.approvals,
    options.approvalsHydrated,
  );
  const attentionState = getChatCodeSessionAttentionState(session, pendingApprovalCount);
  const defaultMount = getDefaultMount(session.mounts);
  const canStop =
    session.status === 'active' &&
    (attentionState === 'running' || attentionState === 'waiting_approval');
  const descendants = descendantSignal(allSessions, session.id);
  const childRows = buildChildRows(
    session.id,
    allSessions,
    options.approvals,
    options.approvalsHydrated,
  );
  const childrenExpandedByDefault = childRows.some(
    (child) =>
      child.attentionState === 'running' || child.attentionState === 'waiting_approval',
  );
  const primaryPullRequest =
    allSessions.length > 0
      ? parentGlancePullRequest(session, allSessions)
      : (session.primaryPullRequest ?? null);
  const totalPullRequestCount =
    allSessions.length > 0
      ? treePullRequestBindings(session, allSessions).length
      : (session.pullRequestBindings?.length ?? 0);

  return {
    session,
    attentionState,
    pendingApprovalCount,
    primaryBranch: defaultMount?.worktree.branch ?? null,
    primaryProjectName: defaultMount?.projectName ?? null,
    primaryProjectId: defaultMount?.worktree.projectId ?? null,
    extraMountCount: Math.max(0, session.mounts.length - 1),
    canStop,
    showBotAttribution: shouldShowBotAttribution({
      linkedBotId: session.linkedBotId,
      mode: options.attributionMode,
      directChatBotId: options.directChatBotId,
    }),
    statusLabel:
      session.status === 'archived'
        ? 'Archived'
        : ATTENTION_STATUS_LABELS[attentionState],
    descendantCount: descendants.count,
    descendantRunningCount: descendants.running,
    checklistProgress: summarizeChecklistProgress(session.checklist),
    primaryPullRequest,
    totalPullRequestCount,
    childRows,
    childrenExpandedByDefault,
  };
}

function matchesConversationScope(
  session: CodeSessionSummary,
  options: ProjectChatCodeSessionsOptions,
): boolean {
  if (session.parentCodeSessionId !== null) return false;
  if (options.conversationKind === 'direct_chat' && options.directChatBotId) {
    return (
      session.linkedBotId === options.directChatBotId ||
      (Boolean(options.conversationId) &&
        session.linkedConversationId === options.conversationId)
    );
  }
  return Boolean(options.conversationId) && session.linkedConversationId === options.conversationId;
}

function buildProjectionFromRoots(params: {
  rootSessions: readonly CodeSessionSummary[];
  allSessions: readonly CodeSessionSummary[];
  approvals?: readonly Approval[];
  approvalsHydrated?: boolean;
  attributionMode: BotAttributionMode;
  directChatBotId?: string | null;
  conversationId?: string;
  splitByOrigin?: boolean;
}): ChatCodeSessionsProjection {
  const activeRows = params.rootSessions
    .filter((s) => s.status === 'active')
    .map((session) =>
      buildRow(session, {
        approvals: params.approvals,
        approvalsHydrated: params.approvalsHydrated,
        attributionMode: params.attributionMode,
        directChatBotId: params.directChatBotId,
        sessions: params.allSessions,
      }),
    )
    .sort((a, b) => {
      const rankDiff =
        ATTENTION_RANK[a.attentionState] - ATTENTION_RANK[b.attentionState];
      if (rankDiff !== 0) return rankDiff;
      const updatedDiff = b.session.updatedAt.localeCompare(a.session.updatedAt);
      if (updatedDiff !== 0) return updatedDiff;
      return a.session.id.localeCompare(b.session.id);
    });

  const archivedRows = params.rootSessions
    .filter((s) => s.status === 'archived')
    .map((session) =>
      buildRow(session, {
        approvals: params.approvals,
        approvalsHydrated: params.approvalsHydrated,
        attributionMode: params.attributionMode,
        directChatBotId: params.directChatBotId,
        sessions: params.allSessions,
      }),
    )
    .sort((a, b) => {
      const updatedDiff = b.session.updatedAt.localeCompare(a.session.updatedAt);
      if (updatedDiff !== 0) return updatedDiff;
      return a.session.id.localeCompare(b.session.id);
    });

  const thisChatRows = params.splitByOrigin
    ? activeRows.filter(
        (row) =>
          Boolean(params.conversationId) &&
          row.session.linkedConversationId === params.conversationId,
      )
    : activeRows;

  const fromChannelsRows = params.splitByOrigin
    ? activeRows.filter(
        (row) =>
          !params.conversationId ||
          row.session.linkedConversationId !== params.conversationId,
      )
    : [];

  const hasOriginGroups =
    Boolean(params.splitByOrigin) &&
    thisChatRows.length > 0 &&
    fromChannelsRows.length > 0;

  const attentionGroup = activeRows.filter((r) => r.attentionState !== 'idle');
  const idleGroup = activeRows.filter((r) => r.attentionState === 'idle');
  const idleCollapsedByDefault = attentionGroup.length > 0 && idleGroup.length > 3;

  let waitingApprovalsTotal = 0;
  let runningCount = 0;
  let failedCount = 0;
  let interruptedCount = 0;

  for (const row of activeRows) {
    if (row.attentionState === 'waiting_approval') {
      waitingApprovalsTotal += Math.max(1, row.pendingApprovalCount);
    } else if (row.attentionState === 'running') {
      runningCount += 1;
    } else if (row.attentionState === 'failed') {
      failedCount += 1;
    } else if (row.attentionState === 'interrupted') {
      interruptedCount += 1;
    }
  }

  const errorCount = failedCount + interruptedCount;
  const idleCount = idleGroup.length;
  const activeCount = activeRows.length;
  const archivedCount = archivedRows.length;

  const tone: ChatCodeSessionsChipTone =
    waitingApprovalsTotal > 0
      ? 'warn'
      : runningCount > 0
        ? 'accent'
        : errorCount > 0
          ? 'err'
          : 'neutral';

  const label = formatChatCodeSessionsChipLabel({
    activeCount,
    waitingApprovalsTotal,
    runningCount,
    failedCount,
    interruptedCount,
    idleCount,
  });

  const threadCountLabel =
    tone === 'warn'
      ? `${waitingApprovalsTotal}`
      : tone === 'accent'
        ? `${runningCount}`
        : tone === 'err'
          ? `${errorCount}`
          : `${activeCount}`;

  return {
    activeRows,
    thisChatRows,
    fromChannelsRows,
    hasOriginGroups,
    attentionGroup,
    idleGroup,
    archivedRows,
    idleCollapsedByDefault,
    hasSplitGroups: attentionGroup.length > 0 && idleGroup.length > 0,
    chip: {
      visible: activeCount > 0,
      tone,
      pulsing: tone === 'accent',
      label,
      threadCountLabel,
      ariaLabel: `Agents: ${label}`,
      activeCount,
      archivedCount,
      waitingApprovalsTotal,
      runningCount,
      failedCount,
      interruptedCount,
      idleCount,
    },
  };
}

export function projectChatCodeSessions(
  options: ProjectChatCodeSessionsOptions,
): ChatCodeSessionsProjection {
  const attributionMode = resolveBotAttributionMode(
    options.conversationKind,
    options.parentConversationKind,
  );
  const rootLinked = options.sessions.filter((s) => matchesConversationScope(s, options));
  return buildProjectionFromRoots({
    rootSessions: rootLinked,
    allSessions: options.sessions,
    approvals: options.approvals,
    approvalsHydrated: options.approvalsHydrated,
    attributionMode,
    directChatBotId: options.directChatBotId,
    conversationId: options.conversationId,
    splitByOrigin: options.conversationKind === 'direct_chat',
  });
}

export function projectTreeChildCodeSessions(
  options: ProjectTreeChildCodeSessionsOptions,
): ChatCodeSessionsProjection {
  const directChildren = options.sessions.filter(
    (s) => s.parentCodeSessionId === options.rootCodeSessionId,
  );
  return buildProjectionFromRoots({
    rootSessions: directChildren,
    allSessions: options.sessions,
    approvals: options.approvals,
    approvalsHydrated: options.approvalsHydrated,
    attributionMode: 'mismatch_only',
    directChatBotId: null,
    splitByOrigin: false,
  });
}
