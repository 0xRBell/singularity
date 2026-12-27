import type { CodeSession } from '@singularity/contracts';
import type { StorageProvider } from '@singularity/storage';
import { CodeSessionError } from './code-session-error.js';
import type { CodeSessionOrchestrator } from './code-session-orchestrator.js';

export type AgentVacuumReason = 'pull_request_completed' | 'idle_ttl';

export interface AgentVacuumEntry {
  codeSessionId: string;
  reason: AgentVacuumReason;
  removedWorktreeIds: string[];
}

export interface AgentVacuumSweepResult {
  archived: AgentVacuumEntry[];
  skippedDirty: string[];
  skippedBusy: string[];
}

export interface AgentVacuumServiceOptions {
  storage: StorageProvider;
  codeSessionOrchestrator: CodeSessionOrchestrator;
  /** Interval between background vacuum sweeps in ms (default: 10 minutes). */
  intervalMs?: number;
  /** Optional clock override for deterministic tests. */
  now?: () => number;
}

const DEFAULT_VACUUM_INTERVAL_MS = 10 * 60 * 1000;
const MS_PER_HOUR = 60 * 60 * 1000;

/**
 * Automatically archives idle, clean Agents once their Pull Requests are
 * MERGED/CLOSED or after a configurable idle TTL (never archiving any subtree
 * that still has an OPEN Pull Request), reclaiming managed Worktrees and
 * keeping the active Agents list uncluttered while preserving transcripts and
 * Pull Request bindings (ADR-0005, ADR-0009).
 */
export class AgentVacuumService {
  private readonly intervalMs: number;
  private readonly now: () => number;
  private readonly activeSweeps = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private startedWorkspaceId: string | null = null;

  constructor(private readonly options: AgentVacuumServiceOptions) {
    this.intervalMs = options.intervalMs ?? DEFAULT_VACUUM_INTERVAL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  public start(workspaceId: string): void {
    this.close();
    this.startedWorkspaceId = workspaceId;
    this.timer = setInterval(() => {
      if (!this.startedWorkspaceId) return;
      void this.sweepWorkspace(this.startedWorkspaceId, {
        refreshPullRequests: true,
      }).catch(() => undefined);
    }, this.intervalMs);
    this.timer.unref?.();
  }

  public close(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.startedWorkspaceId = null;
  }

  /**
   * Evaluates a single Agent (and its root tree if applicable) right after its
   * Pull Request bindings are refreshed, archiving it if all bound PRs are
   * MERGED/CLOSED and the subtree is idle and clean.
   */
  public async vacuumSessionOnPullRequestUpdate(
    workspaceId: string,
    codeSessionId: string,
  ): Promise<AgentVacuumEntry | null> {
    const workspace = await this.options.storage.repos.workspaces.getById(workspaceId);
    if (!workspace || !(workspace.settings.autoVacuumMergedPullRequests ?? true)) {
      return null;
    }

    const session = await this.options.storage.repos.codeSessions.getById(codeSessionId);
    if (!session || session.workspaceId !== workspaceId || session.status !== 'active') {
      return null;
    }

    // If this is a child session, check whether the whole root tree is now ready to vacuum first.
    if (session.parentCodeSessionId !== null) {
      const root = await this.options.storage.repos.codeSessions.getRoot(session.id);
      if (root && root.status === 'active') {
        const rootArchived = await this.tryVacuumSubtreeForPr(workspaceId, root);
        if (rootArchived) {
          return rootArchived;
        }
      }
    }

    return this.tryVacuumSubtreeForPr(workspaceId, session);
  }

  /**
   * Sweeps all active Agents in a Workspace, archiving any that are idle,
   * clean, and either have all bound PRs MERGED/CLOSED or exceed the idle TTL.
   */
  public async sweepWorkspace(
    workspaceId: string,
    opts?: { refreshPullRequests?: boolean },
  ): Promise<AgentVacuumSweepResult> {
    if (this.activeSweeps.has(workspaceId)) {
      return { archived: [], skippedDirty: [], skippedBusy: [] };
    }
    this.activeSweeps.add(workspaceId);
    try {
      const workspace = await this.options.storage.repos.workspaces.getById(workspaceId);
      if (!workspace) {
        return { archived: [], skippedDirty: [], skippedBusy: [] };
      }

      const autoVacuumPr = workspace.settings.autoVacuumMergedPullRequests ?? true;
      const idleHours = workspace.settings.agentIdleVacuumHours ?? 24;
      if (!autoVacuumPr && idleHours <= 0) {
        return { archived: [], skippedDirty: [], skippedBusy: [] };
      }

      if (opts?.refreshPullRequests) {
        try {
          await this.options.codeSessionOrchestrator.refreshPullRequestsForAllSessions(
            workspaceId,
            { refresh: true, status: 'active', skipVacuumHook: true },
          );
        } catch {
          // Best-effort PR refresh; still proceed with cached PR bindings & idle TTL.
        }
      }

      const activeSessions = await this.options.storage.repos.codeSessions.list(workspaceId, {
        status: 'active',
      });
      if (activeSessions.length === 0) {
        return { archived: [], skippedDirty: [], skippedBusy: [] };
      }

      const archived: AgentVacuumEntry[] = [];
      const skippedDirty: string[] = [];
      const skippedBusy: string[] = [];
      const archivedIds = new Set<string>();
      const cutoffMs = idleHours > 0 ? this.now() - idleHours * MS_PER_HOUR : null;

      // Pass 1: Evaluate active root Agents.
      const roots = activeSessions.filter((s) => s.parentCodeSessionId === null);
      for (const root of roots) {
        if (archivedIds.has(root.id)) continue;
        const subtree = await this.options.storage.repos.codeSessions.listSubtree(root.id, {
          includeArchived: true,
        });

        const idle = await this.isSubtreeIdle(workspaceId, subtree);
        if (!idle) {
          skippedBusy.push(root.id);
          continue;
        }

        const prState = await this.inspectSubtreePullRequests(subtree);
        let reason: AgentVacuumReason | null = null;
        if (autoVacuumPr && prState.allTerminal) {
          reason = 'pull_request_completed';
        } else if (
          cutoffMs !== null &&
          !prState.hasOpen &&
          this.isSubtreePastIdleTtl(subtree, cutoffMs)
        ) {
          reason = 'idle_ttl';
        }

        if (!reason) continue;

        const outcome = await this.tryArchiveClean(workspaceId, root.id, reason);
        if (outcome.kind === 'archived') {
          archived.push(outcome.entry);
          for (const member of subtree) {
            archivedIds.add(member.id);
          }
        } else if (outcome.kind === 'dirty') {
          skippedDirty.push(root.id);
        }
      }

      // Pass 2: Evaluate remaining active child Agents whose own bound PRs are all terminal.
      if (autoVacuumPr) {
        const remainingChildren = activeSessions.filter(
          (s) => s.parentCodeSessionId !== null && !archivedIds.has(s.id),
        );
        for (const child of remainingChildren) {
          if (archivedIds.has(child.id)) continue;
          const subtree = await this.options.storage.repos.codeSessions.listSubtree(child.id, {
            includeArchived: true,
          });
          if (!(await this.isSubtreeIdle(workspaceId, subtree))) {
            skippedBusy.push(child.id);
            continue;
          }
          const prState = await this.inspectSubtreePullRequests(subtree);
          if (!prState.allTerminal) {
            continue;
          }
          const outcome = await this.tryArchiveClean(
            workspaceId,
            child.id,
            'pull_request_completed',
          );
          if (outcome.kind === 'archived') {
            archived.push(outcome.entry);
            for (const member of subtree) {
              archivedIds.add(member.id);
            }
          } else if (outcome.kind === 'dirty') {
            skippedDirty.push(child.id);
          }
        }
      }

      return { archived, skippedDirty, skippedBusy };
    } finally {
      this.activeSweeps.delete(workspaceId);
    }
  }

  private async tryVacuumSubtreeForPr(
    workspaceId: string,
    session: CodeSession,
  ): Promise<AgentVacuumEntry | null> {
    const subtree = await this.options.storage.repos.codeSessions.listSubtree(session.id, {
      includeArchived: true,
    });
    if (!(await this.isSubtreeIdle(workspaceId, subtree))) {
      return null;
    }
    const prState = await this.inspectSubtreePullRequests(subtree);
    if (!prState.allTerminal) {
      return null;
    }
    const outcome = await this.tryArchiveClean(
      workspaceId,
      session.id,
      'pull_request_completed',
    );
    return outcome.kind === 'archived' ? outcome.entry : null;
  }

  private async isSubtreeIdle(
    workspaceId: string,
    subtree: readonly CodeSession[],
  ): Promise<boolean> {
    for (const member of subtree) {
      if (member.status !== 'active') continue;
      if (this.options.codeSessionOrchestrator.getRuntimeState(member.id) !== 'idle') {
        return false;
      }
      const pendingApprovals = await this.options.storage.repos.approvals.list(workspaceId, {
        status: 'pending',
        codeSessionId: member.id,
      });
      if (pendingApprovals.length > 0) {
        return false;
      }
    }
    return true;
  }

  private async inspectSubtreePullRequests(
    subtree: readonly CodeSession[],
  ): Promise<{ hasOpen: boolean; allTerminal: boolean }> {
    let activeMemberCount = 0;
    let hasOpen = false;
    let allHaveTerminalBindings = true;

    for (const member of subtree) {
      if (member.status !== 'active') continue;
      activeMemberCount += 1;
      const bindings = await this.options.storage.repos.pullRequestBindings.listByCodeSession(
        member.id,
      );
      if (bindings.length === 0) {
        allHaveTerminalBindings = false;
        continue;
      }
      for (const binding of bindings) {
        if (binding.state !== 'MERGED' && binding.state !== 'CLOSED') {
          hasOpen = true;
          allHaveTerminalBindings = false;
        }
      }
    }

    return {
      hasOpen,
      allTerminal: activeMemberCount > 0 && allHaveTerminalBindings && !hasOpen,
    };
  }

  private isSubtreePastIdleTtl(subtree: readonly CodeSession[], cutoffMs: number): boolean {
    let latestMs = Number.NEGATIVE_INFINITY;
    for (const member of subtree) {
      const parsed = Date.parse(member.updatedAt);
      if (!Number.isNaN(parsed) && parsed > latestMs) {
        latestMs = parsed;
      }
    }
    if (!Number.isFinite(latestMs)) return false;
    return latestMs <= cutoffMs;
  }

  private async tryArchiveClean(
    workspaceId: string,
    codeSessionId: string,
    reason: AgentVacuumReason,
  ): Promise<
    | { kind: 'archived'; entry: AgentVacuumEntry }
    | { kind: 'dirty' }
    | { kind: 'skipped' }
  > {
    try {
      const res = await this.options.codeSessionOrchestrator.archiveCodeSession(
        workspaceId,
        codeSessionId,
        { forceDirty: false },
      );
      return {
        kind: 'archived',
        entry: {
          codeSessionId,
          reason,
          removedWorktreeIds: res.removedWorktreeIds,
        },
      };
    } catch (err) {
      if (err instanceof CodeSessionError && err.code === 'DIRTY_WORKTREES') {
        return { kind: 'dirty' };
      }
      return { kind: 'skipped' };
    }
  }
}
