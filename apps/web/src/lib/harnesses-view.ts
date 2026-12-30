import type { AgentRun, CodeAutonomyPolicy, CodeSessionSummary } from '@singularity/contracts';
import { isHarnessManagedSession } from './code-session-tree';

export type HarnessTab = 'active' | 'archived';

export type HarnessStatusFilter = 'all' | 'running' | 'waiting_approval' | 'idle' | 'error';

export type HarnessAgentEffectiveStatus =
  'waiting_approval' | 'running' | 'error' | 'interrupted' | 'completed' | 'idle' | 'archived';

export interface HarnessFilterState {
  tab: HarnessTab;
  query: string;
  harnessName: string;
  providerProfileId: string;
  status: HarnessStatusFilter;
}

export interface HarnessesRailBadge {
  totalActive: number;
  runningCount: number;
  waitingApprovalCount: number;
  pendingApprovalCount: number;
  tone: 'warn' | 'accent' | 'none';
}

export function getHarnessName(session: Pick<CodeSessionSummary, 'createdByActorId'>): string {
  const trimmed = session.createdByActorId?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : 'mcp';
}

export function getAgentWorkingDir(
  session: Pick<CodeSessionSummary, 'externalCwd' | 'mounts'>,
): string | null {
  const external = session.externalCwd?.trim();
  if (external && external.length > 0) {
    return external;
  }
  if (!session.mounts || session.mounts.length === 0) {
    return null;
  }
  const managed = session.mounts.find((m) => m.worktree.origin === 'managed');
  return managed?.worktree.path ?? session.mounts[0]?.worktree.path ?? null;
}

export function getAutonomyPolicyLabel(policy: CodeAutonomyPolicy): 'Supervised' | 'Auto' {
  return policy === 'code_loose' ? 'Auto' : 'Supervised';
}

export function resolveHarnessAgentStatus(
  session: Pick<
    CodeSessionSummary,
    'status' | 'runtimeState' | 'lastTurnStatus' | 'pendingApprovalCount'
  >,
  livePendingApprovalCount?: number,
  latestRun?: Pick<AgentRun, 'status'> | null,
): HarnessAgentEffectiveStatus {
  if (session.status === 'archived') {
    return 'archived';
  }
  const pending = livePendingApprovalCount ?? session.pendingApprovalCount ?? 0;
  if (session.runtimeState === 'waiting_approval' || pending > 0) {
    return 'waiting_approval';
  }
  if (session.runtimeState === 'running') {
    return 'running';
  }
  if (session.lastTurnStatus === 'failed' || latestRun?.status === 'failed') {
    return 'error';
  }
  if (
    session.lastTurnStatus === 'interrupted' ||
    latestRun?.status === 'interrupted' ||
    latestRun?.status === 'cancelled'
  ) {
    return 'interrupted';
  }
  if (session.lastTurnStatus === 'completed' || latestRun?.status === 'completed') {
    return 'completed';
  }
  return 'idle';
}

export function matchesStatusFilter(
  effectiveStatus: HarnessAgentEffectiveStatus,
  filter: HarnessStatusFilter,
): boolean {
  if (filter === 'all') return true;
  if (filter === 'running') return effectiveStatus === 'running';
  if (filter === 'waiting_approval') return effectiveStatus === 'waiting_approval';
  if (filter === 'error') return effectiveStatus === 'error';
  return (
    effectiveStatus === 'idle' ||
    effectiveStatus === 'completed' ||
    effectiveStatus === 'interrupted'
  );
}

const ACTIVE_STATUS_SORT_RANK: Record<HarnessAgentEffectiveStatus, number> = {
  waiting_approval: 0,
  running: 1,
  error: 2,
  interrupted: 3,
  completed: 4,
  idle: 5,
  archived: 6,
};

export function extractDistinctHarnesses(sessions: readonly CodeSessionSummary[]): string[] {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const names = new Set<string>();
  for (const session of sessions) {
    if (!isHarnessManagedSession(session, byId)) continue;
    names.add(getHarnessName(session));
  }
  return Array.from(names).sort((a, b) => a.localeCompare(b));
}

export function filterAndSortHarnessSessions(params: {
  sessions: readonly CodeSessionSummary[];
  filters: HarnessFilterState;
  pendingApprovalCountBySession?: Readonly<Record<string, number>>;
  latestRunBySession?: Readonly<Record<string, AgentRun | undefined>>;
  providerNameById?: ReadonlyMap<string, string>;
}): CodeSessionSummary[] {
  const { sessions, filters, pendingApprovalCountBySession, latestRunBySession, providerNameById } =
    params;
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const targetStatus = filters.tab === 'archived' ? 'archived' : 'active';
  const query = filters.query.trim().toLowerCase();

  const matched = sessions.filter((session) => {
    if (!isHarnessManagedSession(session, byId)) return false;
    if (session.status !== targetStatus) return false;

    if (filters.harnessName !== 'all' && getHarnessName(session) !== filters.harnessName) {
      return false;
    }

    if (
      filters.providerProfileId !== 'all' &&
      session.providerProfileId !== filters.providerProfileId
    ) {
      return false;
    }

    if (filters.status !== 'all') {
      const effective = resolveHarnessAgentStatus(
        session,
        pendingApprovalCountBySession?.[session.id],
        latestRunBySession?.[session.id],
      );
      if (!matchesStatusFilter(effective, filters.status)) {
        return false;
      }
    }

    if (query.length > 0) {
      const workingDir = getAgentWorkingDir(session) ?? '';
      const harnessName = getHarnessName(session);
      const providerName = providerNameById?.get(session.providerProfileId) ?? '';
      const haystack =
        `${session.title}\n${workingDir}\n${harnessName}\n${providerName}`.toLowerCase();
      if (!haystack.includes(query)) {
        return false;
      }
    }

    return true;
  });

  if (filters.tab === 'archived') {
    return matched.sort(
      (a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id),
    );
  }

  return matched.sort((a, b) => {
    const statusA = resolveHarnessAgentStatus(
      a,
      pendingApprovalCountBySession?.[a.id],
      latestRunBySession?.[a.id],
    );
    const statusB = resolveHarnessAgentStatus(
      b,
      pendingApprovalCountBySession?.[b.id],
      latestRunBySession?.[b.id],
    );
    const rankDiff = ACTIVE_STATUS_SORT_RANK[statusA] - ACTIVE_STATUS_SORT_RANK[statusB];
    if (rankDiff !== 0) return rankDiff;
    return b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id);
  });
}

export function computeHarnessesRailBadge(
  sessions: readonly CodeSessionSummary[],
  pendingApprovalCountBySession?: Readonly<Record<string, number>>,
): HarnessesRailBadge {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  let totalActive = 0;
  let runningCount = 0;
  let waitingApprovalCount = 0;
  let pendingApprovalCount = 0;

  for (const session of sessions) {
    if (session.status !== 'active') continue;
    if (!isHarnessManagedSession(session, byId)) continue;

    totalActive += 1;
    const livePending = pendingApprovalCountBySession?.[session.id];
    const pending = livePending !== undefined ? livePending : (session.pendingApprovalCount ?? 0);
    if (session.runtimeState === 'waiting_approval' || pending > 0) {
      waitingApprovalCount += 1;
      pendingApprovalCount += Math.max(1, pending);
    } else if (session.runtimeState === 'running') {
      runningCount += 1;
    }
  }

  const tone: HarnessesRailBadge['tone'] =
    waitingApprovalCount > 0 ? 'warn' : runningCount > 0 ? 'accent' : 'none';

  return {
    totalActive,
    runningCount,
    waitingApprovalCount,
    pendingApprovalCount,
    tone,
  };
}

export function formatRelativeTimestamp(iso: string, nowMs = Date.now()): string {
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return '';
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSec < 5) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

export function formatRunDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return '0s';
  if (durationMs < 1000) return '<1s';
  const totalSec = Math.floor(durationMs / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

export function parseAllowedRootsText(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const rawLine of text.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function formatAllowedRootsText(roots: readonly string[] | undefined): string {
  if (!roots || roots.length === 0) return '';
  return roots.join('\n');
}

export function clampMcpApprovalTimeoutSec(value: number): number {
  if (!Number.isFinite(value)) return 300;
  return Math.min(3600, Math.max(10, Math.round(value)));
}

export function clampMcpDefaultSyncTimeoutSec(value: number): number {
  if (!Number.isFinite(value)) return 120;
  return Math.min(300, Math.max(5, Math.round(value)));
}
