import crypto from 'node:crypto';
import { resolveModelAndEffortAgainstCatalog } from '@singularity/acp';
import {
  CodeBriefSchema,
  SpawnCodeSessionInputSchema,
  summarizeChecklistProgress,
  type Approval,
  type ChecklistProgressSummary,
  type CodeMessage,
  type CodeSession,
  type CodeSessionMountDetail,
  type CodeSessionTurnInitiator,
  type EditedSplitPayload,
  type Project,
  type ProviderProfile,
  type SpawnChildSpec,
  type Worktree,
} from '@singularity/contracts';
import type { CodeSessionPendingWake, StorageProvider } from '@singularity/storage';
import type { ApprovalGate } from '../approval-gate.js';
import type { WsHub } from '../ws-hub.js';
import { CodeSessionError } from './code-session-error.js';
import { deriveCodeSessionSlug, type GitWorktreeService } from './git-worktree.js';
import {
  detectOwnsOverlapWarnings,
  formatBriefOpeningContext,
  formatProposedSplitNote,
  parseStoredBrief,
} from './orchestration-protocol.js';
import { selectDefaultWorktree, toPullRequestBinding } from './pull-request-bindings.js';

export type SpawnCaller = 'tool' | 'human';

export interface SpawnChildrenResult {
  status: 'spawned' | 'pending_approval' | 'paused_spawn_limit';
  children: Array<{
    id: string;
    title: string;
    branch: string | null;
    worktreeId: string | null;
    turnId: string | null;
  }>;
  overlapWarnings: string[];
  warnings?: string[];
  approvalId?: string;
  unattendedSpawnCount?: number;
}

export interface MessageCodeSessionResult {
  messageId: string;
  delivered: 'queued' | 'triggered';
}

export interface CodeTreeHost {
  storage: StorageProvider;
  gitWorktree: GitWorktreeService;
  approvalGate: ApprovalGate;
  wsHub: WsHub;
  appInternalRoot: string;
  hasDriver?(driverId: string): boolean;
  getRuntimeState(codeSessionId: string): 'idle' | 'running' | 'waiting_approval';
  isTurnActive(codeSessionId: string): boolean;
  hydrateMounts(codeSessionId: string): Promise<CodeSessionMountDetail[]>;
  startTurnWithExistingMessage(
    workspaceId: string,
    codeSessionId: string,
    message: CodeMessage,
    opts?: { initiator?: CodeSessionTurnInitiator; preserveInitiator?: boolean },
  ): Promise<{ turnId: string }>;
  validateBriefSkills?(
    workspaceId: string,
    skillNames: readonly string[],
  ): Promise<Array<{ name: string; path: string }>>;
  stopTurn(workspaceId: string, codeSessionId: string): Promise<unknown>;
  archiveSingleSession(
    workspaceId: string,
    codeSession: CodeSession,
    opts?: { forceDirty?: boolean },
  ): Promise<{ codeSession: CodeSession; removedWorktreeIds: string[] }>;
  deleteSingleSession(
    workspaceId: string,
    codeSession: CodeSession,
    opts?: { forceDirty?: boolean },
  ): Promise<{ deleted: true; removedWorktreeIds: string[] }>;
  inspectRemovableManagedWorktrees(
    workspaceId: string,
    codeSessionId: string,
    forceDirty: boolean,
  ): Promise<Array<{ worktree: Worktree; project: Project }>>;
}

interface WakePullRequestSummary {
  number: number;
  title: string;
  url: string;
  state: string;
  glance: string;
  baseRefName?: string | null;
}

interface WakePayload {
  title?: string;
  summary: string;
  branch: string | null;
  commitSummary?: string | null;
  diffStat?: string | null;
  pullRequestUrl: string | null;
  pullRequestNumber?: number | null;
  pullRequests?: WakePullRequestSummary[];
  checklistProgress?: ChecklistProgressSummary | null;
  remainingWork: string;
}

function sanitizeWakeTitle(value: string | null | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim();
}

export class CodeTreeOrchestrator {
  private readonly delivering = new Set<string>();
  private readonly launchingParents = new Set<string>();

  constructor(private readonly host: CodeTreeHost) {}

  public async spawnChildren(
    workspaceId: string,
    parentCodeSessionId: string,
    rawInput: unknown,
    opts: { caller: SpawnCaller; autonomous: boolean },
  ): Promise<SpawnChildrenResult> {
    const parsed = SpawnCodeSessionInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new CodeSessionError(400, 'INVALID_STATE', 'spawn_code_session requires 1–12 children');
    }
    const parent = await this.requireActiveSession(workspaceId, parentCodeSessionId);
    const overlapWarnings = detectOwnsOverlapWarnings(parsed.data.children);
    const warnings = await this.validateSpawnSpecs(workspaceId, parent, parsed.data.children);

    if (opts.caller === 'tool' && parent.autonomyPolicy === 'code_default') {
      const approval = await this.host.approvalGate.createStandaloneApproval({
        workspaceId,
        botId: null,
        codeSessionId: parent.id,
        category: 'code_split',
        title: `Split ${parent.title} into ${parsed.data.children.length} child Code Sessions`,
        payload: {
          children: parsed.data.children,
          overlapWarnings,
          parentCodeSessionId: parent.id,
        },
      });
      await this.appendParentNote(
        workspaceId,
        parent.id,
        formatProposedSplitNote(parsed.data.children),
      );
      return {
        status: 'pending_approval',
        children: [],
        overlapWarnings,
        ...(warnings.length > 0 ? { warnings } : {}),
        approvalId: approval.id,
      };
    }

    if (opts.autonomous) {
      const pause = await this.maybePauseAutonomousSpawn(
        workspaceId,
        parent,
        parsed.data.children,
        overlapWarnings,
      );
      if (pause) {
        return warnings.length > 0 ? { ...pause, warnings } : pause;
      }
    }

    const spawned = await this.launchChildren(workspaceId, parent, parsed.data.children);
    if (opts.autonomous) {
      const root = await this.host.storage.repos.codeSessions.getRoot(parent.id);
      if (root) {
        await this.host.storage.repos.codeSessions.incrementUnattendedSpawnCount(
          root.id,
          spawned.length,
        );
      }
    } else if (opts.caller === 'human') {
      await this.resetUnattendedCount(parent.id);
    }

    return {
      status: 'spawned',
      children: spawned,
      overlapWarnings,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  public async preflightCodeSplit(
    workspaceId: string,
    approvalId: string,
    decision: 'approve_once' | 'deny',
    editedSplit?: EditedSplitPayload,
  ): Promise<void> {
    const { approval, parentId } = await this.requireSplitApproval(workspaceId, approvalId);
    if (decision === 'deny') return;
    const original = SpawnCodeSessionInputSchema.parse({
      children: approval.payload.children,
    });
    const children = editedSplit?.children ?? original.children;
    const parent = await this.requireActiveSession(workspaceId, parentId);
    await this.validateSpawnSpecs(workspaceId, parent, children);
  }

  public async resolveCodeSplit(
    workspaceId: string,
    approvalId: string,
    decision: 'approve_once' | 'deny',
    editedSplit?: EditedSplitPayload,
  ): Promise<SpawnChildrenResult> {
    const { approval, parentId } = await this.requireSplitApproval(workspaceId, approvalId);
    await this.resetUnattendedCount(parentId);
    if (decision === 'deny') {
      await this.appendParentNote(
        workspaceId,
        parentId,
        'Denied the proposed split. No child Code Sessions were launched.',
      );
      return { status: 'spawned', children: [], overlapWarnings: [] };
    }
    const original = SpawnCodeSessionInputSchema.parse({
      children: approval.payload.children,
    });
    const children = editedSplit?.children ?? original.children;
    const parent = await this.requireActiveSession(workspaceId, parentId);
    const overlapWarnings = detectOwnsOverlapWarnings(children);
    await this.validateSpawnSpecs(workspaceId, parent, children);
    const spawned = await this.launchChildren(workspaceId, parent, children);
    const launched = spawned.map((child) => child.title).join(', ');
    await this.appendParentNote(
      workspaceId,
      parent.id,
      editedSplit
        ? `Human edited the split before launch: ${launched}`
        : `Launched child Code Sessions: ${launched}`,
    );
    return { status: 'spawned', children: spawned, overlapWarnings };
  }

  public async preflightSpawnContinue(
    workspaceId: string,
    approvalId: string,
    decision: 'approve_once' | 'deny',
  ): Promise<void> {
    const { approval, parentId } = await this.requireSpawnContinueApproval(workspaceId, approvalId);
    if (decision === 'deny') return;
    const parsed = SpawnCodeSessionInputSchema.parse({ children: approval.payload.children });
    const parent = await this.requireActiveSession(workspaceId, parentId);
    await this.validateSpawnSpecs(workspaceId, parent, parsed.children);
  }

  public async resolveSpawnContinue(
    workspaceId: string,
    approvalId: string,
    decision: 'approve_once' | 'deny',
  ): Promise<SpawnChildrenResult> {
    const { approval, parentId } = await this.requireSpawnContinueApproval(workspaceId, approvalId);
    if (decision === 'deny') {
      return { status: 'spawned', children: [], overlapWarnings: [] };
    }
    await this.resetUnattendedCount(parentId);
    const parsed = SpawnCodeSessionInputSchema.parse({ children: approval.payload.children });
    const parent = await this.requireActiveSession(workspaceId, parentId);
    const overlapWarnings = detectOwnsOverlapWarnings(parsed.children);
    await this.validateSpawnSpecs(workspaceId, parent, parsed.children);
    const spawned = await this.launchChildren(workspaceId, parent, parsed.children);
    const root = await this.host.storage.repos.codeSessions.getRoot(parent.id);
    if (root) {
      await this.host.storage.repos.codeSessions.incrementUnattendedSpawnCount(
        root.id,
        spawned.length,
      );
    }
    return { status: 'spawned', children: spawned, overlapWarnings };
  }

  private async requireSplitApproval(
    workspaceId: string,
    approvalId: string,
  ): Promise<{
    approval: Approval;
    parentId: string;
  }> {
    const approval = await this.host.storage.repos.approvals.getById(approvalId);
    if (!approval || approval.workspaceId !== workspaceId || approval.category !== 'code_split') {
      throw new CodeSessionError(404, 'NOT_FOUND', `Split Approval not found: ${approvalId}`);
    }
    const parentId =
      typeof approval.payload.parentCodeSessionId === 'string'
        ? approval.payload.parentCodeSessionId
        : approval.codeSessionId;
    if (!parentId) {
      throw new CodeSessionError(
        400,
        'INVALID_STATE',
        'Split Approval is missing a parent Code Session',
      );
    }
    return { approval, parentId };
  }

  private async requireSpawnContinueApproval(
    workspaceId: string,
    approvalId: string,
  ): Promise<{
    approval: Approval;
    parentId: string;
  }> {
    const approval = await this.host.storage.repos.approvals.getById(approvalId);
    if (
      !approval ||
      approval.workspaceId !== workspaceId ||
      approval.category !== 'code_spawn_continue'
    ) {
      throw new CodeSessionError(
        404,
        'NOT_FOUND',
        `Spawn continue Approval not found: ${approvalId}`,
      );
    }
    const parentId =
      typeof approval.payload.parentCodeSessionId === 'string'
        ? approval.payload.parentCodeSessionId
        : approval.codeSessionId;
    if (!parentId) {
      throw new CodeSessionError(
        400,
        'INVALID_STATE',
        'Spawn pause is missing a parent Code Session',
      );
    }
    return { approval, parentId };
  }

  public async messageCodeSession(
    workspaceId: string,
    fromCodeSessionId: string,
    targetCodeSessionId: string,
    contentMd: string,
  ): Promise<MessageCodeSessionResult> {
    const from = await this.requireActiveSession(workspaceId, fromCodeSessionId);
    const target = await this.requireActiveSession(workspaceId, targetCodeSessionId);
    const isParentToChild = target.parentCodeSessionId === from.id;
    const isChildToParent = from.parentCodeSessionId === target.id;
    if (!isParentToChild && !isChildToParent) {
      throw new CodeSessionError(
        403,
        'FORBIDDEN',
        'message_code_session is limited to a parent and its direct child',
      );
    }

    const now = new Date().toISOString();
    const message: CodeMessage = {
      id: `cmsg_${crypto.randomUUID()}`,
      workspaceId,
      codeSessionId: from.id,
      counterpartCodeSessionId: target.id,
      authorKind: 'provider',
      authorId: from.id,
      turnId: null,
      status: 'completed',
      contentMd,
      blocks: [],
      createdAt: now,
    };
    await this.host.storage.repos.codeMessages.upsert(message);
    this.host.wsHub.broadcast(workspaceId, 'code_session.counterpart_message', {
      fromCodeSessionId: from.id,
      toCodeSessionId: target.id,
      message,
    });
    this.host.wsHub.broadcast(workspaceId, 'code_session.message_created', {
      codeSessionId: from.id,
      message,
    });
    this.host.wsHub.broadcast(workspaceId, 'code_session.message_created', {
      codeSessionId: target.id,
      message,
    });

    if (this.host.isTurnActive(target.id) || this.host.getRuntimeState(target.id) !== 'idle') {
      await this.host.storage.repos.codeSessionPendingWakes.insert({
        id: `csw_${crypto.randomUUID()}`,
        workspaceId,
        targetCodeSessionId: target.id,
        sourceCodeSessionId: from.id,
        kind: 'message',
        codeMessageId: message.id,
        payloadJson: '{}',
        createdAt: now,
      });
      return { messageId: message.id, delivered: 'queued' };
    }

    await this.host.startTurnWithExistingMessage(
      workspaceId,
      target.id,
      message,
      isParentToChild ? { initiator: 'parent' } : { preserveInitiator: true },
    );
    return { messageId: message.id, delivered: 'triggered' };
  }

  public async recordTurnSettledWake(
    workspaceId: string,
    codeSessionId: string,
    outcome: 'completed' | 'failed' | 'interrupted',
    summary: string,
  ): Promise<{ parentCodeSessionId: string | null }> {
    const session = await this.host.storage.repos.codeSessions.getById(codeSessionId);
    if (!session || session.workspaceId !== workspaceId) {
      return { parentCodeSessionId: null };
    }

    if (session.parentCodeSessionId && (outcome === 'completed' || outcome === 'failed')) {
      const [mounts, prRecords] = await Promise.all([
        this.host.hydrateMounts(session.id),
        this.host.storage.repos.pullRequestBindings.listByCodeSession(session.id),
      ]);
      const defaultWt = selectDefaultWorktree(mounts);
      const pullRequests: WakePullRequestSummary[] = prRecords.map((record) => {
        const binding = toPullRequestBinding(record);
        return {
          number: binding.number,
          title: binding.title,
          url: binding.url,
          state: binding.state,
          glance: binding.glance,
          baseRefName: binding.baseRefName ?? null,
        };
      });
      const primaryPr = pullRequests.find((pr) => pr.state === 'OPEN') ?? pullRequests[0] ?? null;

      let commitSummary: string | null = null;
      let diffStat: string | null = null;
      if (defaultWt) {
        const brief = parseStoredBrief(session.briefJson);
        const project = await this.host.storage.repos.projects.getById(defaultWt.projectId);
        const baseRef = brief?.baseBranch ?? project?.defaultBranch ?? 'main';
        try {
          const commits = await this.host.gitWorktree.getBranchCommitSummary(
            defaultWt.path,
            baseRef,
          );
          if (commits) {
            if (commits.commitsAhead > 0) {
              const pushNote = commits.pushed ? 'pushed' : `${commits.unpushedCommits} unpushed`;
              commitSummary = `${commits.commitsAhead} commit${commits.commitsAhead === 1 ? '' : 's'} ahead of ${commits.baseRef} (${commits.filesChanged} file${commits.filesChanged === 1 ? '' : 's'}, +${commits.insertions}/-${commits.deletions}, ${pushNote})`;
            } else {
              commitSummary = `0 commits ahead of ${commits.baseRef}`;
            }
          }
        } catch {
          commitSummary = null;
        }
        try {
          const diff = await this.host.gitWorktree.getWorktreeDiffSummary(defaultWt.path);
          if (diff.summary.filesChanged > 0) {
            diffStat = `${diff.summary.filesChanged} uncommitted file${diff.summary.filesChanged === 1 ? '' : 's'} (+${diff.summary.insertions}/-${diff.summary.deletions})`;
          }
        } catch {
          diffStat = null;
        }
      }

      const payload: WakePayload = {
        title: session.title,
        summary,
        branch: defaultWt?.branch ?? null,
        commitSummary,
        diffStat,
        pullRequestUrl: primaryPr?.url ?? null,
        pullRequestNumber: primaryPr?.number ?? null,
        pullRequests,
        checklistProgress: summarizeChecklistProgress(session.checklist),
        remainingWork: outcome === 'failed' ? summary : '',
      };
      await this.host.storage.repos.codeSessionPendingWakes.insert({
        id: `csw_${crypto.randomUUID()}`,
        workspaceId,
        targetCodeSessionId: session.parentCodeSessionId,
        sourceCodeSessionId: session.id,
        kind: outcome === 'failed' ? 'child_failed' : 'child_completed',
        codeMessageId: null,
        payloadJson: JSON.stringify(payload),
        createdAt: new Date().toISOString(),
      });
    }

    return { parentCodeSessionId: session.parentCodeSessionId };
  }

  public async onTurnSettled(
    workspaceId: string,
    codeSessionId: string,
    outcome: 'completed' | 'failed' | 'interrupted',
    summary: string,
  ): Promise<void> {
    const { parentCodeSessionId } = await this.recordTurnSettledWake(
      workspaceId,
      codeSessionId,
      outcome,
      summary,
    );
    await this.deliverQueuedWakes(workspaceId, codeSessionId);
    if (parentCodeSessionId) {
      await this.deliverQueuedWakes(workspaceId, parentCodeSessionId);
    }
  }

  public async deliverQueuedWakes(workspaceId: string, targetCodeSessionId: string): Promise<void> {
    if (this.delivering.has(targetCodeSessionId)) return;
    if (this.launchingParents.has(targetCodeSessionId)) return;
    if (this.host.isTurnActive(targetCodeSessionId)) return;
    if (this.host.getRuntimeState(targetCodeSessionId) !== 'idle') return;

    const wakes =
      await this.host.storage.repos.codeSessionPendingWakes.listByTarget(targetCodeSessionId);
    if (wakes.length === 0) return;

    // Wave-coalesced wakes: hold `child_completed` wakes while sibling children
    // are still running so parallel waves settle in one batched parent turn.
    // Explicit messages and child failures always wake immediately.
    const allCompletedOnly = wakes.every((w) => w.kind === 'child_completed');
    if (allCompletedOnly) {
      const activeChildren =
        await this.host.storage.repos.codeSessions.listChildren(targetCodeSessionId);
      const anySiblingStillRunning = activeChildren.some(
        (child) =>
          child.status === 'active' &&
          (this.host.isTurnActive(child.id) || this.host.getRuntimeState(child.id) !== 'idle'),
      );
      if (anySiblingStillRunning) {
        return;
      }
    }

    this.delivering.add(targetCodeSessionId);
    try {
      const target = await this.host.storage.repos.codeSessions.getById(targetCodeSessionId);
      if (!target || target.status !== 'active') return;

      const prompt = await this.formatWakePrompt(target, wakes);
      const now = new Date().toISOString();
      const message: CodeMessage = {
        id: `cmsg_${crypto.randomUUID()}`,
        workspaceId,
        codeSessionId: target.id,
        counterpartCodeSessionId: null,
        authorKind: 'system',
        authorId: null,
        turnId: null,
        status: 'completed',
        contentMd: prompt,
        blocks: [],
        createdAt: now,
      };
      await this.host.storage.repos.codeMessages.upsert(message);
      const fromParent =
        target.parentCodeSessionId !== null &&
        wakes.some((w) => w.sourceCodeSessionId === target.parentCodeSessionId);
      await this.host.startTurnWithExistingMessage(
        workspaceId,
        target.id,
        message,
        fromParent ? { initiator: 'parent' } : { preserveInitiator: true },
      );
      await this.host.storage.repos.codeSessionPendingWakes.deleteByIds(wakes.map((w) => w.id));
    } finally {
      this.delivering.delete(targetCodeSessionId);
    }
  }

  public async resetUnattendedCount(codeSessionId: string): Promise<void> {
    const root = await this.host.storage.repos.codeSessions.getRoot(codeSessionId);
    if (root) {
      await this.host.storage.repos.codeSessions.resetUnattendedSpawnCount(root.id);
    }
  }

  public async stopChildren(
    workspaceId: string,
    codeSessionId: string,
  ): Promise<{ stoppedSessionIds: string[] }> {
    const session = await this.requireSession(workspaceId, codeSessionId);
    const subtree = await this.host.storage.repos.codeSessions.listSubtree(session.id, {
      includeArchived: true,
    });
    const stoppedSessionIds: string[] = [];
    for (const descendant of subtree) {
      if (descendant.id === session.id) continue;
      if (!this.host.isTurnActive(descendant.id)) continue;
      await this.host.stopTurn(workspaceId, descendant.id);
      stoppedSessionIds.push(descendant.id);
    }
    this.host.wsHub.broadcast(workspaceId, 'code_session.children_stopped', {
      codeSessionId: session.id,
      stoppedSessionIds,
    });
    return { stoppedSessionIds };
  }

  public async archiveSubtree(
    workspaceId: string,
    codeSessionId: string,
    opts?: { forceDirty?: boolean },
  ): Promise<{ codeSession: CodeSession; removedWorktreeIds: string[] }> {
    const session = await this.requireSession(workspaceId, codeSessionId);
    const subtree = await this.host.storage.repos.codeSessions.listSubtree(session.id, {
      includeArchived: true,
    });
    await this.assertSubtreeClean(workspaceId, subtree, Boolean(opts?.forceDirty));
    const descendants = subtree.filter((s) => s.id !== session.id).reverse();
    const removedWorktreeIds: string[] = [];
    for (const descendant of descendants) {
      if (descendant.status === 'archived') continue;
      const archived = await this.host.archiveSingleSession(workspaceId, descendant, {
        forceDirty: true,
      });
      removedWorktreeIds.push(...archived.removedWorktreeIds);
    }
    const archived = await this.host.archiveSingleSession(workspaceId, session, {
      forceDirty: true,
    });
    return {
      codeSession: archived.codeSession,
      removedWorktreeIds: [...removedWorktreeIds, ...archived.removedWorktreeIds],
    };
  }

  public async deleteSubtree(
    workspaceId: string,
    codeSessionId: string,
    opts?: { forceDirty?: boolean },
  ): Promise<{ deleted: true; removedWorktreeIds: string[] }> {
    const session = await this.requireSession(workspaceId, codeSessionId);
    const subtree = await this.host.storage.repos.codeSessions.listSubtree(session.id, {
      includeArchived: true,
    });
    await this.assertSubtreeClean(workspaceId, subtree, Boolean(opts?.forceDirty));
    const descendants = subtree.filter((s) => s.id !== session.id).reverse();
    const removedWorktreeIds: string[] = [];
    for (const descendant of descendants) {
      const deleted = await this.host.deleteSingleSession(workspaceId, descendant, {
        forceDirty: true,
      });
      removedWorktreeIds.push(...deleted.removedWorktreeIds);
    }
    const deleted = await this.host.deleteSingleSession(workspaceId, session, { forceDirty: true });
    return {
      deleted: true,
      removedWorktreeIds: [...removedWorktreeIds, ...deleted.removedWorktreeIds],
    };
  }

  private async maybePauseAutonomousSpawn(
    workspaceId: string,
    parent: CodeSession,
    children: SpawnChildSpec[],
    overlapWarnings: string[],
  ): Promise<SpawnChildrenResult | null> {
    const workspace = await this.host.storage.repos.workspaces.getById(workspaceId);
    const pauseAt = workspace?.settings.codeSpawnPause ?? 8;
    const root = await this.host.storage.repos.codeSessions.getRoot(parent.id);
    const current = root?.unattendedSpawnCount ?? 0;
    if (current + children.length <= pauseAt) return null;

    const approval = await this.host.approvalGate.createStandaloneApproval({
      workspaceId,
      botId: null,
      codeSessionId: parent.id,
      category: 'code_spawn_continue',
      title: `Unattended spawn pause reached (${current}/${pauseAt})`,
      payload: {
        children,
        overlapWarnings,
        parentCodeSessionId: parent.id,
        unattendedSpawnCount: current,
        codeSpawnPause: pauseAt,
      },
    });
    this.host.wsHub.broadcast(workspaceId, 'code_session.spawn_paused', {
      rootCodeSessionId: root?.id ?? parent.id,
      approvalId: approval.id,
      unattendedSpawnCount: current,
    });
    return {
      status: 'paused_spawn_limit',
      children: [],
      overlapWarnings,
      approvalId: approval.id,
      unattendedSpawnCount: current,
    };
  }

  private async validateSpawnSpecs(
    workspaceId: string,
    parent: CodeSession,
    children: SpawnChildSpec[],
  ): Promise<string[]> {
    const parentProject = await this.resolveParentProject(parent);
    const worktreesByProject = new Map<
      string,
      Awaited<ReturnType<GitWorktreeService['listGitWorktrees']>>
    >();
    const seenExplicitBranches = new Set<string>();
    const warnings: string[] = [];

    for (const child of children) {
      const brief = CodeBriefSchema.parse(child.brief);
      const projectId = child.projectId ?? brief.projectId ?? parentProject?.id;
      if (child.projectId && brief.projectId && child.projectId !== brief.projectId) {
        throw new CodeSessionError(
          400,
          'INVALID_STATE',
          'SpawnChildSpec.projectId must match brief.projectId',
        );
      }
      const explicitBase = child.baseBranch ?? brief.baseBranch;
      if (!projectId && (explicitBase || child.branch)) {
        throw new CodeSessionError(
          400,
          'INVALID_STATE',
          'baseBranch and branch require a projectId',
        );
      }

      const profile = await this.resolveChildProfile(workspaceId, parent, child.providerProfileId);
      if (this.host.hasDriver && !this.host.hasDriver(profile.driverId)) {
        throw new CodeSessionError(400, 'INVALID_STATE', `Driver not found: ${profile.driverId}`);
      }

      const modelCheck = resolveModelAndEffortAgainstCatalog({
        profileName: profile.name,
        catalog: profile.modelCatalog,
        requestedModel: child.model,
        requestedEffort: child.effort,
        fallbackModel: profile.childDefaultModel ?? profile.defaultModel ?? null,
      });
      if (!modelCheck.ok) {
        throw new CodeSessionError(400, 'INVALID_MODEL', modelCheck.error, {
          field: modelCheck.field,
          requested: modelCheck.requested,
          validOptions: modelCheck.validOptions,
        });
      }
      warnings.push(...modelCheck.warnings);

      if (this.host.validateBriefSkills && brief.skills && brief.skills.length > 0) {
        await this.host.validateBriefSkills(workspaceId, brief.skills);
      }

      if (!projectId) {
        continue;
      }

      const project = await this.host.storage.repos.projects.getById(projectId);
      if (!project || project.workspaceId !== workspaceId) {
        throw new CodeSessionError(400, 'INVALID_STATE', `Project is not registered: ${projectId}`);
      }

      if (explicitBase) {
        const exists = await this.host.gitWorktree.refExists(project.rootPath, explicitBase);
        if (!exists) {
          throw new CodeSessionError(
            400,
            'INVALID_STATE',
            `Base branch or ref not found in Project "${project.name}": ${explicitBase}`,
          );
        }
      }

      if (child.branch?.trim()) {
        const branchName = child.branch.trim();
        const branchKey = `${project.id}:${branchName}`;
        if (seenExplicitBranches.has(branchKey)) {
          throw new CodeSessionError(
            409,
            'BRANCH_CHECKED_OUT',
            `Duplicate branch "${branchName}" in spawn batch`,
          );
        }
        seenExplicitBranches.add(branchKey);

        let existingWorktrees = worktreesByProject.get(project.id);
        if (!existingWorktrees) {
          existingWorktrees = await this.host.gitWorktree.listGitWorktrees(project.rootPath);
          worktreesByProject.set(project.id, existingWorktrees);
        }
        if (existingWorktrees.some((wt) => wt.branch === branchName)) {
          throw new CodeSessionError(
            409,
            'BRANCH_CHECKED_OUT',
            `Branch ${branchName} is already checked out in another Worktree`,
          );
        }
      }
    }

    return warnings;
  }

  private async launchChildren(
    workspaceId: string,
    parent: CodeSession,
    children: SpawnChildSpec[],
  ): Promise<
    Array<{
      id: string;
      title: string;
      branch: string | null;
      worktreeId: string | null;
      turnId: string | null;
    }>
  > {
    const spawned: Array<{
      id: string;
      title: string;
      branch: string | null;
      worktreeId: string | null;
      turnId: string | null;
    }> = [];
    this.launchingParents.add(parent.id);
    try {
      for (const spec of children) {
        spawned.push(await this.launchOneChild(workspaceId, parent, spec));
      }
    } finally {
      this.launchingParents.delete(parent.id);
    }
    void this.deliverQueuedWakes(workspaceId, parent.id).catch(() => undefined);
    return spawned;
  }

  private async launchOneChild(
    workspaceId: string,
    parent: CodeSession,
    spec: SpawnChildSpec,
  ): Promise<{
    id: string;
    title: string;
    branch: string | null;
    worktreeId: string | null;
    turnId: string | null;
  }> {
    const brief = CodeBriefSchema.parse(spec.brief);
    const parentProject = await this.resolveParentProject(parent);
    const projectId = spec.projectId ?? brief.projectId ?? parentProject?.id;
    const project = projectId ? await this.host.storage.repos.projects.getById(projectId) : null;
    if (projectId && (!project || project.workspaceId !== workspaceId)) {
      throw new CodeSessionError(400, 'INVALID_STATE', `Project is not registered: ${projectId}`);
    }

    const profile = await this.resolveChildProfile(workspaceId, parent, spec.providerProfileId);
    const driverSupportsCodeMode = Boolean(profile.capabilities.supportsCodeMode);
    const normalizedOptions = resolveModelAndEffortAgainstCatalog({
      profileName: profile.name,
      catalog: profile.modelCatalog,
      requestedModel: spec.model,
      requestedEffort: spec.effort,
      fallbackModel: profile.childDefaultModel ?? profile.defaultModel ?? null,
    });
    if (!normalizedOptions.ok) {
      throw new CodeSessionError(400, 'INVALID_MODEL', normalizedOptions.error, {
        field: normalizedOptions.field,
        requested: normalizedOptions.requested,
        validOptions: normalizedOptions.validOptions,
      });
    }
    const model =
      normalizedOptions.model ?? profile.childDefaultModel ?? profile.defaultModel ?? null;
    const effort =
      normalizedOptions.effort ??
      profile.childDefaultReasoningLevel ??
      profile.defaultReasoningLevel ??
      null;

    const slug = deriveCodeSessionSlug(spec.title);
    const now = new Date().toISOString();
    const childId = `cs_${crypto.randomUUID()}`;
    let createdWorktree: { path: string; branch: string | null } | null = null;

    if (project) {
      const explicitBase = spec.baseBranch ?? brief.baseBranch;
      const resolvedBase = explicitBase ?? project.defaultBranch;

      const intendedBranch = spec.branch?.trim() || `singularity/${slug}`;
      const existingWorktrees = await this.host.gitWorktree.listGitWorktrees(project.rootPath);
      const checkedOut = existingWorktrees.find((wt) => wt.branch === intendedBranch);
      if (checkedOut) {
        throw new CodeSessionError(
          409,
          'BRANCH_CHECKED_OUT',
          `Branch ${intendedBranch} is already checked out in another Worktree`,
        );
      }

      const created = await this.host.gitWorktree.createManagedWorktree({
        project,
        appInternalRoot: this.host.appInternalRoot,
        slug,
        ...(explicitBase ? { baseBranch: explicitBase } : { baseBranch: undefined }),
        ...(spec.branch?.trim() ? { explicitBranch: spec.branch.trim() } : {}),
      });
      void resolvedBase;
      if (created.reusedExisting) {
        throw new CodeSessionError(
          409,
          'BRANCH_CHECKED_OUT',
          `Branch ${created.branch} is already checked out in another Worktree`,
        );
      }
      const reusedCheckout = existingWorktrees.find(
        (wt) => wt.branch === created.branch || wt.path === created.path,
      );
      if (reusedCheckout) {
        throw new CodeSessionError(
          409,
          'BRANCH_CHECKED_OUT',
          `Branch ${created.branch} is already checked out in another Worktree`,
        );
      }
      createdWorktree = { path: created.path, branch: created.branch };
    }

    const child: CodeSession = {
      id: childId,
      workspaceId,
      parentCodeSessionId: parent.id,
      title: spec.title,
      slug,
      lifecycle: 'collaborative',
      providerProfileId: profile.id,
      model,
      effort,
      autonomyPolicy: 'code_loose',
      codeMode: driverSupportsCodeMode ? 'off' : 'unsupported',
      status: 'active',
      briefJson: JSON.stringify(brief),
      linkedConversationId: null,
      linkedBotId: parent.linkedBotId,
      approvalRules: [],
      lastTurnInitiator: 'parent',
      unattendedSpawnCount: 0,
      childCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    await this.host.storage.repos.codeSessions.upsert(child);

    let worktree: Worktree | null = null;
    if (project && createdWorktree) {
      worktree = await this.host.storage.repos.worktrees.upsert({
        id: `wt_${crypto.randomUUID()}`,
        workspaceId,
        projectId: project.id,
        origin: 'managed',
        path: createdWorktree.path,
        branch: createdWorktree.branch,
        createdByCodeSessionId: child.id,
        createdAt: now,
      });
      await this.host.storage.repos.codeSessions.upsertMount({
        workspaceId,
        codeSessionId: child.id,
        worktreeId: worktree.id,
        role: 'reader',
        mountedAt: now,
      });
    }

    const mounts = await this.host.hydrateMounts(child.id);
    this.host.wsHub.broadcast(workspaceId, 'code_session.created', {
      codeSession: child,
      mounts,
    });
    this.host.wsHub.broadcast(workspaceId, 'code_session.child_spawned', {
      parentCodeSessionId: parent.id,
      child,
      mounts,
    });

    const resolvedSkills =
      this.host.validateBriefSkills && brief.skills && brief.skills.length > 0
        ? await this.host.validateBriefSkills(workspaceId, brief.skills)
        : [];
    const opening: CodeMessage = {
      id: `cmsg_${crypto.randomUUID()}`,
      workspaceId,
      codeSessionId: parent.id,
      counterpartCodeSessionId: child.id,
      authorKind: 'provider',
      authorId: parent.id,
      turnId: null,
      status: 'completed',
      contentMd: formatBriefOpeningContext(brief, resolvedSkills),
      blocks: [],
      createdAt: now,
    };
    await this.host.storage.repos.codeMessages.upsert(opening);
    const started = await this.host.startTurnWithExistingMessage(workspaceId, child.id, opening, {
      initiator: 'parent',
    });

    return {
      id: child.id,
      title: child.title,
      branch: worktree?.branch ?? null,
      worktreeId: worktree?.id ?? null,
      turnId: started.turnId,
    };
  }

  private async resolveChildProfile(
    workspaceId: string,
    parent: CodeSession,
    providerProfileId?: string,
  ): Promise<ProviderProfile> {
    const profileId = providerProfileId ?? parent.providerProfileId;
    const profile = await this.host.storage.repos.providerProfiles.getById(profileId);
    if (!profile || profile.workspaceId !== workspaceId) {
      throw new CodeSessionError(404, 'NOT_FOUND', `Provider profile not found: ${profileId}`);
    }
    return profile;
  }

  private async resolveParentProject(parent: CodeSession): Promise<Project | null> {
    const mounts = await this.host.hydrateMounts(parent.id);
    const defaultWt = selectDefaultWorktree(mounts);
    if (!defaultWt) {
      return null;
    }
    const project = await this.host.storage.repos.projects.getById(defaultWt.projectId);
    return project ?? null;
  }

  private async requireSession(workspaceId: string, codeSessionId: string): Promise<CodeSession> {
    const session = await this.host.storage.repos.codeSessions.getById(codeSessionId);
    if (!session || session.workspaceId !== workspaceId) {
      throw new CodeSessionError(404, 'NOT_FOUND', `Code Session not found: ${codeSessionId}`);
    }
    return session;
  }

  private async requireActiveSession(
    workspaceId: string,
    codeSessionId: string,
  ): Promise<CodeSession> {
    const session = await this.requireSession(workspaceId, codeSessionId);
    if (session.status === 'archived') {
      throw new CodeSessionError(409, 'ARCHIVED', 'Code Session is archived');
    }
    return session;
  }

  private async assertSubtreeClean(
    workspaceId: string,
    subtree: CodeSession[],
    forceDirty: boolean,
  ): Promise<void> {
    if (forceDirty) return;
    const dirtyWorktrees = [];
    for (const session of subtree) {
      const removable = await this.host.inspectRemovableManagedWorktrees(
        workspaceId,
        session.id,
        true,
      );
      for (const entry of removable) {
        const dirty = await this.host.gitWorktree.inspectDirtyWorktree(
          entry.worktree,
          entry.project.name,
        );
        if (dirty) dirtyWorktrees.push(dirty);
      }
    }
    if (dirtyWorktrees.length > 0) {
      throw new CodeSessionError(
        409,
        'DIRTY_WORKTREES',
        'One or more managed worktrees have uncommitted changes',
        { dirtyWorktrees },
      );
    }
  }

  private async formatWakePrompt(
    target: CodeSession,
    wakes: CodeSessionPendingWake[],
  ): Promise<string> {
    const sections: string[] = ['## Queued Agent Wakes'];
    const sessionCache = new Map<string, CodeSession | null>();

    const resolveSourceTitle = async (
      sourceCodeSessionId: string,
      payloadTitle?: string,
    ): Promise<string> => {
      const fromPayload = sanitizeWakeTitle(payloadTitle);
      if (fromPayload) return fromPayload;
      if (!sessionCache.has(sourceCodeSessionId)) {
        const session = await this.host.storage.repos.codeSessions.getById(sourceCodeSessionId);
        sessionCache.set(sourceCodeSessionId, session ?? null);
      }
      const fromRepo = sanitizeWakeTitle(sessionCache.get(sourceCodeSessionId)?.title);
      return fromRepo || sourceCodeSessionId;
    };

    for (const wake of wakes) {
      if (wake.kind === 'message') {
        const title = await resolveSourceTitle(wake.sourceCodeSessionId);
        const message = wake.codeMessageId
          ? await this.host.storage.repos.codeMessages.getById(wake.codeMessageId)
          : null;
        const body = message?.contentMd?.trim() || '(missing message)';
        sections.push(
          [`### ${title} — Message (Agent ID: \`${wake.sourceCodeSessionId}\`)`, '', body].join(
            '\n',
          ),
        );
        continue;
      }

      let payload: WakePayload = {
        summary: '',
        branch: null,
        pullRequestUrl: null,
        pullRequestNumber: null,
        remainingWork: '',
      };
      try {
        payload = { ...payload, ...(JSON.parse(wake.payloadJson) as Partial<WakePayload>) };
      } catch {
        // keep defaults
      }

      const title = await resolveSourceTitle(wake.sourceCodeSessionId, payload.title);
      const kindLabel = wake.kind === 'child_failed' ? 'Failed' : 'Completed';
      const entryLines: string[] = [
        `### ${title} — ${kindLabel} (Agent ID: \`${wake.sourceCodeSessionId}\`)`,
      ];
      if (payload.branch) {
        entryLines.push(`- Branch: \`${payload.branch}\``);
      }
      if (payload.commitSummary) {
        entryLines.push(`- Commits: ${payload.commitSummary}`);
      }
      if (payload.diffStat) {
        entryLines.push(`- Working tree: ${payload.diffStat}`);
      }
      if (payload.checklistProgress) {
        const cp = payload.checklistProgress;
        entryLines.push(
          `- Checklist: ${cp.completed}/${cp.total}${cp.currentStepTitle ? ` (${cp.currentStepTitle})` : ''}`,
        );
      }
      if (payload.pullRequests && payload.pullRequests.length > 0) {
        for (const pr of payload.pullRequests) {
          const basePart = pr.baseRefName ? ` -> ${pr.baseRefName}` : '';
          entryLines.push(`- Pull Request: #${pr.number} (${pr.glance}${basePart}) — ${pr.url}`);
        }
      } else if (payload.pullRequestUrl) {
        const prLabel =
          typeof payload.pullRequestNumber === 'number' && payload.pullRequestNumber > 0
            ? `#${payload.pullRequestNumber} (${payload.pullRequestUrl})`
            : payload.pullRequestUrl;
        entryLines.push(`- Pull Request: ${prLabel}`);
      }
      const summaryText = payload.summary.trim() || '(no summary)';
      entryLines.push('', summaryText);
      if (
        wake.kind === 'child_failed' &&
        payload.remainingWork &&
        payload.remainingWork.trim() !== summaryText
      ) {
        entryLines.push('', `Remaining/Error: ${payload.remainingWork.trim()}`);
      }
      sections.push(entryLines.join('\n'));
    }

    const children = await this.host.storage.repos.codeSessions.listChildren(target.id);
    const stillRunning = children.filter(
      (child) => this.host.isTurnActive(child.id) || this.host.getRuntimeState(child.id) !== 'idle',
    );
    if (stillRunning.length > 0) {
      sections.push(
        [
          'Still running:',
          ...stillRunning.map((child) => {
            const childTitle = sanitizeWakeTitle(child.title) || child.id;
            return `- ${childTitle} (Agent ID: \`${child.id}\`)`;
          }),
        ].join('\n'),
      );
    } else {
      sections.push('Still running: none');
    }
    return sections.join('\n\n');
  }

  private async appendParentNote(
    workspaceId: string,
    parentId: string,
    contentMd: string,
  ): Promise<void> {
    const message: CodeMessage = {
      id: `cmsg_${crypto.randomUUID()}`,
      workspaceId,
      codeSessionId: parentId,
      counterpartCodeSessionId: null,
      authorKind: 'human',
      authorId: 'local-owner',
      turnId: null,
      status: 'completed',
      contentMd,
      blocks: [],
      createdAt: new Date().toISOString(),
    };
    await this.host.storage.repos.codeMessages.upsert(message);
    this.host.wsHub.broadcast(workspaceId, 'code_session.message_created', {
      codeSessionId: parentId,
      message,
    });
  }
}
