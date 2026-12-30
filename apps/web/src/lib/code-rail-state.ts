import type { CodeSessionSummary, PullRequestGlance } from '@singularity/contracts';
import {
  isConversationManagedSession,
  isHarnessManagedSession,
  parentGlancePullRequest,
} from './code-session-tree';
import type { StorageLike } from './workbench-state';

export const COLLAPSED_PROJECTS_STORAGE_KEY = 'singularity.leftRail.collapsedProjects';

export const POPOVER_OPEN_DELAY_MS = 180;
export const POPOVER_CLOSE_DELAY_MS = 150;
export const POPOVER_WIDTH_PX = 304;
export const POPOVER_VIEWPORT_MARGIN_PX = 8;
export const POPOVER_ANCHOR_GAP_PX = 8;

export function loadCollapsedProjects(storage?: StorageLike | null): Record<string, boolean> {
  if (!storage) return {};
  try {
    const raw = storage.getItem(COLLAPSED_PROJECTS_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    const out: Record<string, boolean> = {};
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (typeof item === 'string' && item.trim()) {
          out[item] = true;
        }
      }
      return out;
    }
    if (parsed && typeof parsed === 'object') {
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (key.trim() && value === true) {
          out[key] = true;
        }
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function saveCollapsedProjects(
  storage: StorageLike | null | undefined,
  collapsed: Readonly<Record<string, boolean>>,
): void {
  if (!storage) return;
  try {
    const ids = Object.entries(collapsed)
      .filter(([id, isCollapsed]) => Boolean(id.trim()) && isCollapsed)
      .map(([id]) => id)
      .sort();
    storage.setItem(COLLAPSED_PROJECTS_STORAGE_KEY, JSON.stringify(ids));
  } catch {
    // Ignore storage restrictions
  }
}

export function setProjectCollapsedInMap(
  collapsed: Readonly<Record<string, boolean>>,
  projectId: string,
  isCollapsed: boolean,
): Record<string, boolean> {
  if (!projectId) return { ...collapsed };
  const currentlyCollapsed = Boolean(collapsed[projectId]);
  if (currentlyCollapsed === isCollapsed) {
    return { ...collapsed };
  }
  const next = { ...collapsed };
  if (isCollapsed) {
    next[projectId] = true;
  } else {
    delete next[projectId];
  }
  return next;
}

export function pruneCollapsedProjects(
  collapsed: Readonly<Record<string, boolean>>,
  validProjectIds: ReadonlySet<string>,
): Record<string, boolean> {
  const next: Record<string, boolean> = {};
  for (const [id, isCollapsed] of Object.entries(collapsed)) {
    if (isCollapsed && validProjectIds.has(id)) {
      next[id] = true;
    }
  }
  return next;
}

const PR_URGENCY_RANK: Partial<Record<PullRequestGlance, number>> = {
  conflicts: 6,
  checks_failing: 5,
  changes_requested: 4,
  checks_pending: 3,
  ready: 2,
  open: 1,
};

export function isFailingPullRequestGlance(glance: PullRequestGlance | null | undefined): boolean {
  return glance === 'conflicts' || glance === 'checks_failing' || glance === 'changes_requested';
}

export function isOpenPullRequestGlance(glance: PullRequestGlance | null | undefined): boolean {
  return Boolean(glance && PR_URGENCY_RANK[glance] !== undefined);
}

export type CollapsedProjectUrgency = 'approval' | 'pr_failing' | 'running' | 'pr_open' | 'none';

export interface CollapsedProjectGlance {
  activeCount: number;
  archivedCount: number;
  runningCount: number;
  waitingApprovalCount: number;
  failingPrCount: number;
  openPrCount: number;
  primaryPrGlance: PullRequestGlance | null;
  urgency: CollapsedProjectUrgency;
  ariaSummary: string;
}

export function computeCollapsedProjectGlance(params: {
  projectId: string;
  sessions: readonly CodeSessionSummary[];
  pendingApprovalCountBySession?: Readonly<Record<string, number>>;
  excludeConversationManaged?: boolean;
  excludeHarnessManaged?: boolean;
}): CollapsedProjectGlance {
  const {
    projectId,
    sessions,
    pendingApprovalCountBySession,
    excludeConversationManaged = true,
    excludeHarnessManaged = true,
  } = params;
  const byId = new Map(sessions.map((session) => [session.id, session]));

  let activeCount = 0;
  let archivedCount = 0;
  let runningCount = 0;
  let waitingApprovalCount = 0;
  let failingPrCount = 0;
  let openPrCount = 0;
  let primaryPrGlance: PullRequestGlance | null = null;
  let bestPrRank = 0;

  for (const session of sessions) {
    const mounted = session.mounts.some((m) => m.worktree.projectId === projectId);
    if (!mounted) continue;
    if (excludeConversationManaged && isConversationManagedSession(session, byId)) continue;
    if (excludeHarnessManaged && isHarnessManagedSession(session, byId)) continue;

    if (session.status === 'archived') {
      archivedCount += 1;
      continue;
    }

    activeCount += 1;

    const pendingCount =
      pendingApprovalCountBySession?.[session.id] ?? session.pendingApprovalCount ?? 0;
    if (session.runtimeState === 'waiting_approval' || pendingCount > 0) {
      waitingApprovalCount += 1;
    } else if (session.runtimeState === 'running') {
      runningCount += 1;
    }

    const pr = parentGlancePullRequest(session, sessions);
    if (pr && isOpenPullRequestGlance(pr.glance)) {
      openPrCount += 1;
      if (isFailingPullRequestGlance(pr.glance)) {
        failingPrCount += 1;
      }
      const rank = PR_URGENCY_RANK[pr.glance] ?? 0;
      if (rank > bestPrRank) {
        bestPrRank = rank;
        primaryPrGlance = pr.glance;
      }
    }
  }

  let urgency: CollapsedProjectUrgency = 'none';
  if (waitingApprovalCount > 0) {
    urgency = 'approval';
  } else if (failingPrCount > 0) {
    urgency = 'pr_failing';
  } else if (runningCount > 0) {
    urgency = 'running';
  } else if (openPrCount > 0) {
    urgency = 'pr_open';
  }

  const parts: string[] = [];
  if (activeCount > 0) {
    parts.push(`${activeCount} active ${activeCount === 1 ? 'Agent' : 'Agents'}`);
  } else if (archivedCount > 0) {
    parts.push(`${archivedCount} archived ${archivedCount === 1 ? 'Agent' : 'Agents'}`);
  } else {
    parts.push('No Agents');
  }
  if (waitingApprovalCount > 0) {
    parts.push(`${waitingApprovalCount} waiting for Approval`);
  }
  if (runningCount > 0) {
    parts.push(`${runningCount} running`);
  }
  if (failingPrCount > 0) {
    parts.push(
      `${failingPrCount} Pull ${failingPrCount === 1 ? 'Request' : 'Requests'} needing attention`,
    );
  } else if (openPrCount > 0) {
    parts.push(`${openPrCount} open Pull ${openPrCount === 1 ? 'Request' : 'Requests'}`);
  }

  return {
    activeCount,
    archivedCount,
    runningCount,
    waitingApprovalCount,
    failingPrCount,
    openPrCount,
    primaryPrGlance,
    urgency,
    ariaSummary: parts.join(', '),
  };
}

export interface PopoverRectLike {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface PopoverPosition {
  left: number;
  top: number;
  placement: 'right' | 'left';
}

export function computePopoverPosition(params: {
  anchorRect: PopoverRectLike;
  panelWidth: number;
  panelHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  gap?: number;
  margin?: number;
}): PopoverPosition {
  const {
    anchorRect,
    panelWidth,
    panelHeight,
    viewportWidth,
    viewportHeight,
    gap = POPOVER_ANCHOR_GAP_PX,
    margin = POPOVER_VIEWPORT_MARGIN_PX,
  } = params;

  const maxLeft = Math.max(margin, viewportWidth - panelWidth - margin);
  const preferredRight = anchorRect.right + gap;
  const preferredLeft = anchorRect.left - panelWidth - gap;

  let placement: 'right' | 'left' = 'right';
  let left: number;

  if (preferredRight + panelWidth + margin > viewportWidth && preferredLeft >= margin) {
    placement = 'left';
    left = preferredLeft;
  } else {
    left = Math.min(Math.max(margin, preferredRight), maxLeft);
  }

  const maxTop = Math.max(margin, viewportHeight - panelHeight - margin);
  const top = Math.min(Math.max(margin, anchorRect.top - 6), maxTop);

  return {
    left: Math.round(left),
    top: Math.round(top),
    placement,
  };
}

export interface SessionBranchSummary {
  branch: string;
  extraMountCount: number;
}

export function getSessionBranchSummary(
  session: Pick<CodeSessionSummary, 'mounts'>,
): SessionBranchSummary | null {
  if (!session.mounts || session.mounts.length === 0) return null;
  const primaryMount =
    session.mounts.find((m) => m.worktree.origin === 'managed') ?? session.mounts[0]!;
  return {
    branch: primaryMount.worktree.branch ?? 'HEAD',
    extraMountCount: Math.max(0, session.mounts.length - 1),
  };
}

export interface SessionStatusDescriptor {
  label: string;
  tone: 'running' | 'approval' | 'archived' | 'idle';
}

export function getSessionStatusDescriptor(
  session: Pick<CodeSessionSummary, 'status' | 'runtimeState' | 'pendingApprovalCount'>,
  livePendingApprovalCount?: number,
): SessionStatusDescriptor {
  if (session.status === 'archived') {
    return { label: 'Archived', tone: 'archived' };
  }
  const pendingCount = livePendingApprovalCount ?? session.pendingApprovalCount ?? 0;
  if (session.runtimeState === 'waiting_approval' || pendingCount > 0) {
    return {
      label: pendingCount > 1 ? `${pendingCount} Approvals` : 'Approval',
      tone: 'approval',
    };
  }
  if (session.runtimeState === 'running') {
    return { label: 'Running', tone: 'running' };
  }
  return { label: 'Idle', tone: 'idle' };
}
