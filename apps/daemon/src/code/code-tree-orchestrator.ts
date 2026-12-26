import crypto from 'node:crypto';
import {
  CodeBriefSchema,
  SpawnCodeSessionInputSchema,
  type CodeBrief,
  type CodeMessage,
  type CodeSession,
  type CodeSessionMountDetail,
  type CodeSessionTurnInitiator,
  type CombinePullRequestInput,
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
import { selectDefaultWorktree } from './pull-request-bindings.js';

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

interface WakePayload {
  summary: string;
  branch: string | null;
  pullRequestUrl: string | null;
  remainingWork: string;
}

export class CodeTreeOrchestrator {
  private readonly delivering = new Set<string>();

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
    await this.validateSpawnSpecs(workspaceId, parent, parsed.data.children);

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
      if (pause) return pause;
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

    return { status: 'spawned', children: spawned, overlapWarnings };
  }

  public async resolveCodeSplit(
    workspaceId: string,
    approvalId: string,
    decision: 'approve_once' | 'deny',
    editedSplit?: EditedSplitPayload,
  ): Promise<SpawnChildrenResult> {
    const approval = await this.host.storage.repos.approvals.getById(approvalId);
    if (!approval || approval.workspaceId !== workspaceId || approval.category !== 'code_split') {
      throw new CodeSessionError(404, 'NOT_FOUND', `Split Approval not found: ${approvalId}`);
    }
    const parentId =
      typeof approval.payload.parentCodeSessionId === 'string'
        ? approval.payload.parentCodeSessionId
        : approval.codeSessionId;
    if (!parentId) {
      throw new CodeSessionError(400, 'INVALID_STATE', 'Split Approval is missing a parent Code Session');
    }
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

  public async resolveSpawnContinue(
    workspaceId: string,
    approvalId: string,
    decision: 'approve_once' | 'deny',
  ): Promise<SpawnChildrenResult> {
    const approval = await this.host.storage.repos.approvals.getById(approvalId);
    if (
      !approval ||
      approval.workspaceId !== workspaceId ||
      approval.category !== 'code_spawn_continue'
    ) {
      throw new CodeSessionError(404, 'NOT_FOUND', `Spawn continue Approval not found: ${approvalId}`);
    }
    const parentId =
      typeof approval.payload.parentCodeSessionId === 'string'
        ? approval.payload.parentCodeSessionId
        : approval.codeSessionId;
    if (!parentId) {
      throw new CodeSessionError(400, 'INVALID_STATE', 'Spawn pause is missing a parent Code Session');
    }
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

  public async onTurnSettled(
    workspaceId: string,
    codeSessionId: string,
    outcome: 'completed' | 'failed' | 'interrupted',
    summary: string,
  ): Promise<void> {
    const session = await this.host.storage.repos.codeSessions.getById(codeSessionId);
    if (!session || session.workspaceId !== workspaceId) return;

    if (session.parentCodeSessionId && (outcome === 'completed' || outcome === 'failed')) {
      const mounts = await this.host.hydrateMounts(session.id);
      const defaultWt = selectDefaultWorktree(mounts);
      const payload: WakePayload = {
        summary,
        branch: defaultWt?.branch ?? null,
        pullRequestUrl: null,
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

    await this.deliverQueuedWakes(workspaceId, codeSessionId);
    if (session.parentCodeSessionId) {
      await this.deliverQueuedWakes(workspaceId, session.parentCodeSessionId);
    }
  }

  public async deliverQueuedWakes(workspaceId: string, targetCodeSessionId: string): Promise<void> {
    if (this.delivering.has(targetCodeSessionId)) return;
    if (this.host.isTurnActive(targetCodeSessionId)) return;
    if (this.host.getRuntimeState(targetCodeSessionId) !== 'idle') return;

    const wakes = await this.host.storage.repos.codeSessionPendingWakes.listByTarget(
      targetCodeSessionId,
    );
    if (wakes.length === 0) return;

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
        authorKind: 'provider',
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

  public async combinePullRequest(
    workspaceId: string,
    codeSessionId: string,
    input: CombinePullRequestInput,
  ): Promise<{ turnId: string; worktreeId: string }> {
    const parent = await this.requireActiveSession(workspaceId, codeSessionId);
    const children = await this.host.storage.repos.codeSessions.listChildren(parent.id, {
      includeArchived: true,
    });
    const childIds = new Set(children.map((c) => c.id));
    for (const childId of input.childSessionIds) {
      if (!childIds.has(childId)) {
        throw new CodeSessionError(
          400,
          'INVALID_STATE',
          `Code Session ${childId} is not a direct child of ${parent.id}`,
        );
      }
    }
    const mounts = await this.host.hydrateMounts(parent.id);
    const defaultWt = selectDefaultWorktree(mounts);
    if (!defaultWt) {
      throw new CodeSessionError(409, 'INVALID_STATE', 'Parent Code Session has no Default Worktree');
    }
    const branches: string[] = [];
    for (const childId of input.childSessionIds) {
      const childMounts = await this.host.hydrateMounts(childId);
      const childWt = selectDefaultWorktree(childMounts);
      if (childWt?.branch) branches.push(childWt.branch);
    }
    const prompt = [
      '## Combine Pull Request',
      'The human asked you to combine child branches into one Pull Request.',
      `Child branches: ${branches.join(', ') || '(none found)'}`,
      input.baseBranch ? `Base branch: ${input.baseBranch}` : null,
      input.branch ? `Target branch: ${input.branch}` : null,
      input.title ? `Title: ${input.title}` : null,
      'Use or create a managed Worktree, merge the named child branches, resolve conflicts, and open one combined Pull Request.',
      'Leave the child Pull Requests open.',
    ]
      .filter(Boolean)
      .join('\n');
    const message: CodeMessage = {
      id: `cmsg_${crypto.randomUUID()}`,
      workspaceId,
      codeSessionId: parent.id,
      counterpartCodeSessionId: null,
      authorKind: 'human',
      authorId: 'local-owner',
      turnId: null,
      status: 'completed',
      contentMd: prompt,
      blocks: [],
      createdAt: new Date().toISOString(),
    };
    await this.host.storage.repos.codeMessages.upsert(message);
    const sent = await this.host.startTurnWithExistingMessage(workspaceId, parent.id, message, {
      initiator: 'human',
    });
    return { turnId: sent.turnId, worktreeId: defaultWt.id };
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
  ): Promise<void> {
    const parentProject = await this.resolveParentProject(parent);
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
      if (!projectId && (child.baseBranch || brief.baseBranch || child.branch)) {
        throw new CodeSessionError(
          400,
          'INVALID_STATE',
          'baseBranch and branch require a projectId',
        );
      }
      if (projectId) {
        const project = await this.host.storage.repos.projects.getById(projectId);
        if (!project || project.workspaceId !== workspaceId) {
          throw new CodeSessionError(400, 'INVALID_STATE', `Project is not registered: ${projectId}`);
        }
      }
      if (this.host.validateBriefSkills && brief.skills && brief.skills.length > 0) {
        await this.host.validateBriefSkills(workspaceId, brief.skills);
      }
    }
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
    for (const spec of children) {
      spawned.push(await this.launchOneChild(workspaceId, parent, spec));
    }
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
    const project = projectId
      ? await this.host.storage.repos.projects.getById(projectId)
      : null;
    if (projectId && (!project || project.workspaceId !== workspaceId)) {
      throw new CodeSessionError(400, 'INVALID_STATE', `Project is not registered: ${projectId}`);
    }

    const profile = await this.resolveChildProfile(workspaceId, parent, spec.providerProfileId);
    const driverSupportsCodeMode = Boolean(profile.capabilities.supportsCodeMode);
    const model =
      spec.model != null && spec.model.trim() !== ''
        ? spec.model.trim()
        : (profile.childDefaultModel ?? profile.defaultModel ?? null);
    const effort =
      spec.effort != null && spec.effort.trim() !== ''
        ? spec.effort.trim()
        : (profile.childDefaultReasoningLevel ?? profile.defaultReasoningLevel ?? null);

    const slug = deriveCodeSessionSlug(spec.title);
    const now = new Date().toISOString();
    const childId = `cs_${crypto.randomUUID()}`;
    let createdWorktree: { path: string; branch: string | null } | null = null;

    if (project) {
      const parentMounts = await this.host.hydrateMounts(parent.id);
      const parentDefault = selectDefaultWorktree(parentMounts);
      const baseBranch = spec.baseBranch ?? brief.baseBranch;
      let resolvedBase = baseBranch;
      if (!resolvedBase) {
        if (parentDefault && parentDefault.projectId === project.id) {
          const head = await this.host.gitWorktree.getCurrentBranch(parentDefault.path);
          if (!head) {
            throw new CodeSessionError(
              409,
              'PARENT_HEAD_UNAVAILABLE',
              'Parent Default Worktree HEAD is missing or detached',
            );
          }
          resolvedBase = head;
        } else {
          resolvedBase = project.defaultBranch;
        }
      }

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
        baseBranch: resolvedBase,
        ...(spec.branch?.trim() ? { explicitBranch: spec.branch.trim() } : {}),
      });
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
    const lines = ['## Queued Code Session wakes'];
    for (const wake of wakes) {
      if (wake.kind === 'message' && wake.codeMessageId) {
        const message = await this.host.storage.repos.codeMessages.getById(wake.codeMessageId);
        lines.push(
          `- Message from ${wake.sourceCodeSessionId}: ${message?.contentMd ?? '(missing message)'}`,
        );
        continue;
      }
      let payload: WakePayload = {
        summary: '',
        branch: null,
        pullRequestUrl: null,
        remainingWork: '',
      };
      try {
        payload = { ...payload, ...(JSON.parse(wake.payloadJson) as Partial<WakePayload>) };
      } catch {
        // keep defaults
      }
      lines.push(
        `- ${wake.kind} from ${wake.sourceCodeSessionId}: ${payload.summary || '(no summary)'}`,
      );
      if (payload.branch) lines.push(`  Branch: ${payload.branch}`);
    }

    const children = await this.host.storage.repos.codeSessions.listChildren(target.id);
    const stillRunning = children.filter(
      (child) =>
        this.host.isTurnActive(child.id) || this.host.getRuntimeState(child.id) !== 'idle',
    );
    if (stillRunning.length > 0) {
      lines.push(
        `Still running: ${stillRunning.map((child) => `${child.title} (${child.id})`).join(', ')}`,
      );
    } else {
      lines.push('Still running: none');
    }
    return lines.join('\n');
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

export function briefFromSession(session: CodeSession): CodeBrief | null {
  return parseStoredBrief(session.briefJson);
}
