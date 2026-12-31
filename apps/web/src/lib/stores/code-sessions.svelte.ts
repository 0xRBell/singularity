import type {
  AddCodeSessionMountInput,
  AgentRun,
  BuildCodeSessionInput,
  BuildCodeSessionResponse,
  CodeMessage,
  CodeSessionPrStatusResponse,
  CodeSessionPullRequestsResponse,
  CodeSessionSummary,
  CreateCodeSessionInput,
  CreateCodeSessionResponse,
  ListProjectBranchesResponse,
  SpawnChildSpec,
  ProjectWithWorktrees,
  PullRequestIdentityInput,
  ReopenCodeSessionResponse,
  UpdateCodeSessionInput,
  Worktree,
  WsEventEnvelope,
} from '@singularity/contracts';
import { daemonClient } from '../api/client';
import { isHarnessManagedSession } from '../code-session-tree';
import {
  applyCodeSessionWsEvent,
  countActiveCodeSessionTurns,
  mergeCodeMessages,
  pruneDeletedProjectFromState,
  sortCodeSessions,
  upsertCodeMessageInMap,
  upsertCodeSessionInList,
  upsertProjectInList,
  type CodeSessionStreamingState,
} from './code-session-events';

class CodeSessionsStore {
  projects = $state<ProjectWithWorktrees[]>([]);
  sessions = $state<CodeSessionSummary[]>([]);
  messagesBySession = $state<Record<string, CodeMessage[]>>({});
  hasMoreBySession = $state<Record<string, boolean>>({});
  loadingMessagesBySession = $state<Record<string, boolean>>({});
  loadingOlderBySession = $state<Record<string, boolean>>({});
  streamingBySession = $state<Record<string, CodeSessionStreamingState | null>>({});
  prStatusBySession = $state<Record<string, CodeSessionPrStatusResponse>>({});
  runsBySession = $state<Record<string, AgentRun[]>>({});
  refreshingPrBySession = $state<Record<string, boolean>>({});
  reopenWarningsBySession = $state<Record<string, string[]>>({});
  branchesByProject = $state<Record<string, ListProjectBranchesResponse>>({});
  loadingBranchesByProject = $state<Record<string, boolean>>({});
  loading = $state(false);
  loadingHarnesses = $state(false);
  error = $state<string | null>(null);
  harnessesError = $state<string | null>(null);

  private openSessionSeq = new Map<string, number>();
  private inflightOpen = new Map<string, Promise<void>>();

  activeSessions = $derived(this.sessions.filter((s) => s.status === 'active'));
  archivedSessions = $derived(this.sessions.filter((s) => s.status === 'archived'));
  harnessSessions = $derived.by(() => {
    const byId = new Map(this.sessions.map((s) => [s.id, s]));
    return this.sessions.filter((s) => isHarnessManagedSession(s, byId));
  });
  activeHarnessSessions = $derived(this.harnessSessions.filter((s) => s.status === 'active'));
  archivedHarnessSessions = $derived(this.harnessSessions.filter((s) => s.status === 'archived'));
  activeTurnCount = $derived(countActiveCodeSessionTurns(this.sessions));

  getSession(id: string | null | undefined): CodeSessionSummary | null {
    if (!id) return null;
    return this.sessions.find((s) => s.id === id) ?? null;
  }

  sessionsForProject(projectId: string): CodeSessionSummary[] {
    return this.sessions.filter((s) => s.mounts.some((m) => m.worktree.projectId === projectId));
  }

  activeSessionsForProject(projectId: string): CodeSessionSummary[] {
    return this.activeSessions.filter((s) =>
      s.mounts.some((m) => m.worktree.projectId === projectId),
    );
  }

  archivedSessionsForProject(projectId: string): CodeSessionSummary[] {
    return this.archivedSessions.filter((s) =>
      s.mounts.some((m) => m.worktree.projectId === projectId),
    );
  }

  sessionsForConversation(conversationId: string): CodeSessionSummary[] {
    return this.sessions.filter(
      (s) => s.linkedConversationId === conversationId && s.parentCodeSessionId === null,
    );
  }

  async hydrate(): Promise<void> {
    this.loading = true;
    this.error = null;
    try {
      const [projects, sessions] = await Promise.all([
        daemonClient.listProjects(),
        daemonClient.listCodeSessions({ status: 'all' }),
      ]);
      this.projects = [...projects].sort((a, b) => a.name.localeCompare(b.name));
      this.sessions = sortCodeSessions(sessions);
      void this.refreshAllPullRequests(false);
    } catch (err) {
      this.error = err instanceof Error ? err.message : 'Failed to load Projects and Agents';
    } finally {
      this.loading = false;
    }
  }

  async refreshHarnessSessions(): Promise<void> {
    this.loadingHarnesses = true;
    this.harnessesError = null;
    try {
      const fresh = await daemonClient.listCodeSessions({ status: 'all', origin: 'harness' });
      const freshIds = new Set(fresh.map((s) => s.id));
      const kept = this.sessions.filter(
        (s) => s.createdByActorKind !== 'harness' && !freshIds.has(s.id),
      );
      this.sessions = sortCodeSessions([...kept, ...fresh]);
    } catch (err) {
      this.harnessesError = err instanceof Error ? err.message : 'Failed to load Harness Agents';
    } finally {
      this.loadingHarnesses = false;
    }
  }

  async loadRuns(codeSessionId: string, limit = 50): Promise<AgentRun[]> {
    const runs = await daemonClient.listCodeSessionRuns(codeSessionId, { limit });
    this.runsBySession = {
      ...this.runsBySession,
      [codeSessionId]: runs,
    };
    return runs;
  }

  async registerProject(path: string, name?: string): Promise<ProjectWithWorktrees> {
    const res = await daemonClient.registerProject({ path, ...(name ? { name } : {}) });
    const entry: ProjectWithWorktrees = {
      ...res.project,
      worktrees: [res.primaryWorktree],
    };
    this.projects = upsertProjectInList(this.projects, entry);
    return entry;
  }

  async deleteProject(id: string): Promise<string[]> {
    await daemonClient.deleteProject(id);
    const { state, prunedSessionIds } = pruneDeletedProjectFromState(
      {
        projects: this.projects,
        sessions: this.sessions,
        messagesBySession: this.messagesBySession,
        streamingBySession: this.streamingBySession,
        prStatusBySession: this.prStatusBySession,
        runsBySession: this.runsBySession,
      },
      id,
    );
    this.projects = state.projects;
    this.sessions = state.sessions;
    this.messagesBySession = state.messagesBySession;
    this.streamingBySession = state.streamingBySession;
    this.prStatusBySession = state.prStatusBySession;
    if (state.runsBySession) this.runsBySession = state.runsBySession;
    if (id in this.branchesByProject) {
      const nextBranches = { ...this.branchesByProject };
      delete nextBranches[id];
      this.branchesByProject = nextBranches;
    }
    for (const sessionId of prunedSessionIds) {
      this.openSessionSeq.set(sessionId, (this.openSessionSeq.get(sessionId) ?? 0) + 1);
      this.inflightOpen.delete(sessionId);
    }
    return prunedSessionIds;
  }

  async refreshProjectWorktrees(projectId: string): Promise<Worktree[]> {
    const worktrees = await daemonClient.listProjectWorktrees(projectId);
    this.projects = this.projects.map((p) => (p.id === projectId ? { ...p, worktrees } : p));
    return worktrees;
  }

  async loadProjectBranches(projectId: string): Promise<ListProjectBranchesResponse> {
    this.loadingBranchesByProject = {
      ...this.loadingBranchesByProject,
      [projectId]: true,
    };
    try {
      const res = await daemonClient.listProjectBranches(projectId);
      this.branchesByProject = {
        ...this.branchesByProject,
        [projectId]: res,
      };
      return res;
    } finally {
      this.loadingBranchesByProject = {
        ...this.loadingBranchesByProject,
        [projectId]: false,
      };
    }
  }

  async createSession(input: CreateCodeSessionInput): Promise<CreateCodeSessionResponse> {
    const res = await daemonClient.createCodeSession(input);
    const summary: CodeSessionSummary = {
      ...res.codeSession,
      mounts: res.mounts,
      runtimeState: 'running',
      lastTurnStatus: null,
      pendingApprovalCount: 0,
      pullRequestBindings: [],
      pinnedPullRequest: null,
      primaryPullRequest: null,
    };
    this.sessions = upsertCodeSessionInList(this.sessions, summary);
    let nextMessages = upsertCodeMessageInMap(
      this.messagesBySession,
      res.codeSession.id,
      res.userMessage,
    );
    if (res.botReplyMessages && res.botReplyMessages.length > 0) {
      for (const replyMsg of res.botReplyMessages) {
        nextMessages = upsertCodeMessageInMap(nextMessages, res.codeSession.id, replyMsg);
      }
    }
    this.messagesBySession = nextMessages;
    this.hasMoreBySession = {
      ...this.hasMoreBySession,
      [res.codeSession.id]: false,
    };
    // Ensure project worktrees list includes any newly created managed worktree
    if (input.projectId) {
      void this.refreshProjectWorktrees(input.projectId).catch(() => {});
    }
    return res;
  }

  openSession(id: string): Promise<void> {
    const existing = this.inflightOpen.get(id);
    if (existing) return existing;

    const seq = (this.openSessionSeq.get(id) ?? 0) + 1;
    this.openSessionSeq.set(id, seq);
    this.loadingMessagesBySession = {
      ...this.loadingMessagesBySession,
      [id]: true,
    };

    const promise = (async () => {
      try {
        const [detail, messagesRes] = await Promise.all([
          daemonClient.getCodeSession(id),
          daemonClient.listCodeMessages(id, { limit: 50 }),
        ]);
        if (this.openSessionSeq.get(id) !== seq) return;
        const existingSession = this.getSession(id);
        const summary: CodeSessionSummary = {
          ...detail.codeSession,
          checklist: detail.codeSession.checklist ?? null,
          mounts: detail.mounts,
          runtimeState: detail.runtimeState,
          lastTurnStatus:
            detail.lastTurnStatus !== undefined
              ? detail.lastTurnStatus
              : (existingSession?.lastTurnStatus ?? null),
          pendingApprovalCount: detail.pendingApprovals.length,
          pullRequestBindings:
            detail.pullRequestBindings ?? existingSession?.pullRequestBindings ?? [],
          pinnedPullRequest:
            detail.pinnedPullRequest !== undefined
              ? detail.pinnedPullRequest
              : (existingSession?.pinnedPullRequest ?? null),
          primaryPullRequest:
            detail.primaryPullRequest !== undefined
              ? detail.primaryPullRequest
              : (existingSession?.primaryPullRequest ?? null),
        };
        this.sessions = upsertCodeSessionInList(this.sessions, summary);
        this.messagesBySession = {
          ...this.messagesBySession,
          [id]: mergeCodeMessages(this.messagesBySession[id] ?? [], messagesRes.messages),
        };
        this.hasMoreBySession = {
          ...this.hasMoreBySession,
          [id]: messagesRes.hasMore,
        };
        if (detail.codeSession.createdByActorKind === 'harness') {
          void this.loadRuns(id).catch(() => {});
        }
        void this.refreshPrStatus(id, false).catch(() => {});
      } finally {
        if (this.openSessionSeq.get(id) === seq) {
          this.inflightOpen.delete(id);
          this.loadingMessagesBySession = {
            ...this.loadingMessagesBySession,
            [id]: false,
          };
        }
      }
    })();

    this.inflightOpen.set(id, promise);
    return promise;
  }

  async loadOlderMessages(id: string): Promise<void> {
    if (this.loadingOlderBySession[id]) return;
    const current = this.messagesBySession[id] ?? [];
    const oldest = current[0];
    if (!oldest) return;

    this.loadingOlderBySession = {
      ...this.loadingOlderBySession,
      [id]: true,
    };
    try {
      const res = await daemonClient.listCodeMessages(id, {
        limit: 50,
        beforeCreatedAt: oldest.createdAt,
        beforeId: oldest.id,
      });
      const existingIds = new Set(current.map((m) => m.id));
      const older = res.messages.filter((m) => !existingIds.has(m.id));
      this.messagesBySession = {
        ...this.messagesBySession,
        [id]: [...older, ...current],
      };
      this.hasMoreBySession = {
        ...this.hasMoreBySession,
        [id]: res.hasMore,
      };
    } finally {
      this.loadingOlderBySession = {
        ...this.loadingOlderBySession,
        [id]: false,
      };
    }
  }

  async buildFromPlan(id: string, input: BuildCodeSessionInput): Promise<BuildCodeSessionResponse> {
    const res = await daemonClient.buildCodeSession(id, input);
    const planSummary: CodeSessionSummary = {
      ...(this.getSession(res.planCodeSession.id) ?? {
        mounts: [],
        runtimeState: 'idle' as const,
        lastTurnStatus: 'completed' as const,
        pendingApprovalCount: 0,
        pullRequestBindings: [],
        pinnedPullRequest: null,
        primaryPullRequest: null,
      }),
      ...res.planCodeSession,
    };
    this.sessions = upsertCodeSessionInList(this.sessions, planSummary);
    const implementing: CodeSessionSummary = {
      ...res.codeSession,
      mounts: res.mounts,
      runtimeState: 'running',
      lastTurnStatus: null,
      pendingApprovalCount: 0,
      pullRequestBindings: [],
      pinnedPullRequest: null,
      primaryPullRequest: null,
    };
    this.sessions = upsertCodeSessionInList(this.sessions, implementing);
    return res;
  }

  async sendMessage(
    id: string,
    contentMd: string,
    opts?: string[] | { writeWorktreeIds?: string[]; attachmentIds?: string[] },
  ): Promise<void> {
    const writeWorktreeIds = Array.isArray(opts) ? opts : opts?.writeWorktreeIds;
    const attachmentIds = Array.isArray(opts) ? undefined : opts?.attachmentIds;
    const res = await daemonClient.sendCodeMessage(id, {
      contentMd,
      ...(attachmentIds && attachmentIds.length > 0 ? { attachmentIds } : {}),
      ...(writeWorktreeIds ? { writeWorktreeIds } : {}),
    });
    let nextMessages = upsertCodeMessageInMap(this.messagesBySession, id, res.message);
    if (res.botReplyMessages && res.botReplyMessages.length > 0) {
      for (const replyMsg of res.botReplyMessages) {
        nextMessages = upsertCodeMessageInMap(nextMessages, id, replyMsg);
      }
    }
    this.messagesBySession = nextMessages;
    const existing = this.getSession(id);
    if (existing) {
      this.sessions = upsertCodeSessionInList(this.sessions, {
        ...existing,
        runtimeState: 'running',
        lastTurnStatus: null,
        updatedAt: res.message.createdAt,
      });
    }
  }

  async dismissChecklist(codeSessionId: string): Promise<void> {
    await daemonClient.dismissCodeSessionChecklist(codeSessionId);
    const existing = this.getSession(codeSessionId);
    if (!existing) return;
    this.sessions = upsertCodeSessionInList(this.sessions, {
      ...existing,
      checklist: null,
    });
  }

  async stopSession(id: string): Promise<void> {
    const res = await daemonClient.stopCodeSession(id);
    const existing = this.getSession(id);
    if (existing) {
      this.sessions = upsertCodeSessionInList(this.sessions, {
        ...existing,
        runtimeState: 'idle',
        ...(res.stopped
          ? {
              lastTurnStatus: existing.lastTurnStatus ?? 'interrupted',
              pendingApprovalCount: 0,
            }
          : {}),
      });
    }
    this.streamingBySession = {
      ...this.streamingBySession,
      [id]: null,
    };
  }

  async spawnManualChild(parentId: string, input: SpawnChildSpec): Promise<string> {
    const res = await daemonClient.spawnManualChild(parentId, input);
    const summary: CodeSessionSummary = {
      ...res.child,
      mounts: res.mounts,
      runtimeState: 'running',
      lastTurnStatus: null,
      pendingApprovalCount: 0,
      pullRequestBindings: [],
      pinnedPullRequest: null,
      primaryPullRequest: null,
    };
    this.sessions = upsertCodeSessionInList(this.sessions, summary);
    const parent = this.getSession(parentId);
    if (parent) {
      this.sessions = upsertCodeSessionInList(this.sessions, {
        ...parent,
        childCount: (parent.childCount ?? 0) + 1,
      });
    }
    return res.child.id;
  }

  async stopChildren(id: string): Promise<string[]> {
    const res = await daemonClient.stopCodeSessionChildren(id);
    for (const childId of res.stoppedSessionIds) {
      const existing = this.getSession(childId);
      if (!existing) continue;
      this.sessions = upsertCodeSessionInList(this.sessions, {
        ...existing,
        runtimeState: 'idle',
        lastTurnStatus: existing.lastTurnStatus ?? 'interrupted',
      });
      this.streamingBySession = {
        ...this.streamingBySession,
        [childId]: null,
      };
    }
    return res.stoppedSessionIds;
  }

  async updateSession(
    id: string,
    patch: UpdateCodeSessionInput,
  ): Promise<{ handoffTriggered: boolean }> {
    const res = await daemonClient.updateCodeSession(id, patch);
    const existing = this.getSession(id);
    this.sessions = upsertCodeSessionInList(this.sessions, {
      ...res.codeSession,
      checklist: existing ? (existing.checklist ?? null) : (res.codeSession.checklist ?? null),
      mounts: existing?.mounts ?? [],
      runtimeState: existing?.runtimeState ?? 'idle',
      lastTurnStatus: existing?.lastTurnStatus ?? null,
      pendingApprovalCount: existing?.pendingApprovalCount ?? 0,
      pullRequestBindings: existing?.pullRequestBindings ?? [],
      pinnedPullRequest: existing?.pinnedPullRequest ?? null,
      primaryPullRequest: existing?.primaryPullRequest ?? null,
    });
    return { handoffTriggered: res.handoffTriggered };
  }

  async unlinkFromConversation(id: string): Promise<void> {
    await this.updateSession(id, { linkedConversationId: null });
  }

  async addMount(id: string, input: AddCodeSessionMountInput): Promise<void> {
    const res = await daemonClient.addCodeSessionMount(id, input);
    const existing = this.getSession(id);
    if (existing) {
      const hasMount = existing.mounts.some((m) => m.worktreeId === res.mount.worktreeId);
      const nextMounts = hasMount
        ? existing.mounts.map((m) => (m.worktreeId === res.mount.worktreeId ? res.mount : m))
        : [...existing.mounts, res.mount];
      this.sessions = upsertCodeSessionInList(this.sessions, {
        ...existing,
        mounts: nextMounts,
      });
    }
    void this.refreshProjectWorktrees(input.projectId).catch(() => {});
    void this.refreshPrStatus(id, false).catch(() => {});
  }

  async removeMount(id: string, worktreeId: string): Promise<void> {
    await daemonClient.removeCodeSessionMount(id, worktreeId);
    const existing = this.getSession(id);
    if (existing) {
      this.sessions = upsertCodeSessionInList(this.sessions, {
        ...existing,
        mounts: existing.mounts.filter((m) => m.worktreeId !== worktreeId),
      });
    }
  }

  async archiveSession(id: string, forceDirty = false): Promise<void> {
    const res = await daemonClient.archiveCodeSession(
      id,
      forceDirty ? { forceDirty: true } : undefined,
    );
    const existing = this.getSession(id);
    const removed = new Set(res.removedWorktreeIds);
    this.sessions = upsertCodeSessionInList(this.sessions, {
      ...res.codeSession,
      checklist:
        res.codeSession.checklist !== undefined
          ? res.codeSession.checklist
          : (existing?.checklist ?? null),
      mounts: (existing?.mounts ?? []).filter((m) => !removed.has(m.worktreeId)),
      runtimeState: 'idle',
      lastTurnStatus: existing?.lastTurnStatus ?? null,
      pendingApprovalCount: existing?.pendingApprovalCount ?? 0,
      pullRequestBindings: existing?.pullRequestBindings ?? [],
      pinnedPullRequest: existing?.pinnedPullRequest ?? null,
      primaryPullRequest: existing?.primaryPullRequest ?? null,
    });
    this.streamingBySession = {
      ...this.streamingBySession,
      [id]: null,
    };
  }

  async reopenSession(id: string): Promise<ReopenCodeSessionResponse> {
    const res = await daemonClient.reopenCodeSession(id);
    const existing = this.getSession(id);
    this.sessions = upsertCodeSessionInList(this.sessions, {
      ...res.codeSession,
      checklist:
        res.codeSession.checklist !== undefined
          ? res.codeSession.checklist
          : (existing?.checklist ?? null),
      mounts: res.mounts,
      runtimeState: 'idle',
      lastTurnStatus: existing?.lastTurnStatus ?? null,
      pendingApprovalCount: existing?.pendingApprovalCount ?? 0,
      pullRequestBindings: existing?.pullRequestBindings ?? [],
      pinnedPullRequest: existing?.pinnedPullRequest ?? null,
      primaryPullRequest: existing?.primaryPullRequest ?? null,
    });
    if (res.warnings.length > 0) {
      this.reopenWarningsBySession = {
        ...this.reopenWarningsBySession,
        [id]: res.warnings,
      };
    } else {
      const next = { ...this.reopenWarningsBySession };
      delete next[id];
      this.reopenWarningsBySession = next;
    }
    void this.refreshPrStatus(id, false).catch(() => {});
    return res;
  }

  dismissReopenWarnings(id: string): void {
    if (!(id in this.reopenWarningsBySession)) return;
    const next = { ...this.reopenWarningsBySession };
    delete next[id];
    this.reopenWarningsBySession = next;
  }

  async deleteSession(id: string, forceDirty = false): Promise<void> {
    await daemonClient.deleteCodeSession(id, forceDirty ? { forceDirty: true } : undefined);
    this.openSessionSeq.set(id, (this.openSessionSeq.get(id) ?? 0) + 1);
    this.inflightOpen.delete(id);
    this.sessions = this.sessions.filter((s) => s.id !== id);
    const messagesBySession = { ...this.messagesBySession };
    delete messagesBySession[id];
    this.messagesBySession = messagesBySession;
    const streamingBySession = { ...this.streamingBySession };
    delete streamingBySession[id];
    this.streamingBySession = streamingBySession;
    const prStatusBySession = { ...this.prStatusBySession };
    delete prStatusBySession[id];
    this.prStatusBySession = prStatusBySession;
    const runsBySession = { ...this.runsBySession };
    delete runsBySession[id];
    this.runsBySession = runsBySession;
  }

  syncPendingApprovalCount(codeSessionId: string, count: number): void {
    const existing = this.getSession(codeSessionId);
    if (!existing) return;
    const nextCount = Math.max(0, count);
    const nextRuntimeState =
      nextCount > 0 && existing.status === 'active'
        ? 'waiting_approval'
        : nextCount === 0 && existing.runtimeState === 'waiting_approval'
          ? 'running'
          : existing.runtimeState;
    if (existing.pendingApprovalCount === nextCount && existing.runtimeState === nextRuntimeState) {
      return;
    }
    this.sessions = upsertCodeSessionInList(this.sessions, {
      ...existing,
      pendingApprovalCount: nextCount,
      runtimeState: nextRuntimeState,
    });
  }

  private applyPullRequestsResponse(
    codeSessionId: string,
    res: CodeSessionPullRequestsResponse,
  ): void {
    const existing = this.getSession(codeSessionId);
    if (!existing) return;
    this.sessions = upsertCodeSessionInList(this.sessions, {
      ...existing,
      pullRequestBindings: res.pullRequestBindings ?? [],
      pinnedPullRequest: res.pinnedPullRequest ?? null,
      primaryPullRequest: res.primaryPullRequest ?? null,
    });
  }

  async refreshAllPullRequests(forceRefresh = false): Promise<void> {
    try {
      await daemonClient.refreshCodeSessionPullRequests({ refresh: forceRefresh });
    } catch {
      // Quietly ignore background refresh failures; rail keeps last snapshots.
    }
  }

  async bindPullRequest(
    codeSessionId: string,
    ref: string,
  ): Promise<CodeSessionPullRequestsResponse> {
    const res = await daemonClient.bindCodeSessionPullRequest(codeSessionId, ref);
    this.applyPullRequestsResponse(codeSessionId, res);
    return res;
  }

  async unbindPullRequest(
    codeSessionId: string,
    identity: PullRequestIdentityInput,
  ): Promise<CodeSessionPullRequestsResponse> {
    const res = await daemonClient.unbindCodeSessionPullRequest(codeSessionId, identity);
    this.applyPullRequestsResponse(codeSessionId, res);
    return res;
  }

  async pinPullRequest(
    codeSessionId: string,
    identity: PullRequestIdentityInput,
  ): Promise<CodeSessionPullRequestsResponse> {
    const res = await daemonClient.pinCodeSessionPullRequest(codeSessionId, identity);
    this.applyPullRequestsResponse(codeSessionId, res);
    return res;
  }

  async unpinPullRequest(codeSessionId: string): Promise<CodeSessionPullRequestsResponse> {
    const res = await daemonClient.unpinCodeSessionPullRequest(codeSessionId);
    this.applyPullRequestsResponse(codeSessionId, res);
    return res;
  }

  async refreshPrStatus(
    id: string,
    forceRefresh = false,
  ): Promise<CodeSessionPrStatusResponse | null> {
    this.refreshingPrBySession = {
      ...this.refreshingPrBySession,
      [id]: true,
    };
    try {
      const status = await daemonClient.getCodeSessionPrStatus(id, { refresh: forceRefresh });
      this.prStatusBySession = {
        ...this.prStatusBySession,
        [id]: status,
      };
      return status;
    } catch {
      return null;
    } finally {
      this.refreshingPrBySession = {
        ...this.refreshingPrBySession,
        [id]: false,
      };
    }
  }

  applyWsEvent(event: WsEventEnvelope): void {
    const next = applyCodeSessionWsEvent(
      {
        projects: this.projects,
        sessions: this.sessions,
        messagesBySession: this.messagesBySession,
        streamingBySession: this.streamingBySession,
        prStatusBySession: this.prStatusBySession,
        runsBySession: this.runsBySession,
      },
      event,
    );
    if (next.projects !== this.projects) this.projects = next.projects;
    if (next.sessions !== this.sessions) this.sessions = next.sessions;
    if (next.messagesBySession !== this.messagesBySession) {
      this.messagesBySession = next.messagesBySession;
    }
    if (next.streamingBySession !== this.streamingBySession) {
      this.streamingBySession = next.streamingBySession;
    }
    if (next.prStatusBySession !== this.prStatusBySession) {
      this.prStatusBySession = next.prStatusBySession;
    }
    if (next.runsBySession && next.runsBySession !== this.runsBySession) {
      this.runsBySession = next.runsBySession;
    }
  }
}

export const codeSessionsStore = new CodeSessionsStore();
