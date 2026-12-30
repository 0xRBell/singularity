import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { checkSandboxRootSafety, resolveRealPathSafe } from '@singularity/acp';
import {
  isTerminalAgentRunStatus,
  type AgentRun,
  type AgentRunStatus,
  type Approval,
  type CodeAutonomyPolicy,
  type CodeMessage,
  type CodeSession,
  type McpAgentSummary,
  type McpCancelRunOutput,
  type McpCreateAgentInput,
  type McpListAgentsInput,
  type McpProviderSummary,
  type McpResumeAgentInput,
  type McpRunResult,
  type MessageBlock,
  type PendingApprovalSummary,
  type Project,
  type ProviderProfile,
  type Workspace,
  type WorkspaceSettings,
  type Worktree,
} from '@singularity/contracts';
import type { StorageProvider } from '@singularity/storage';
import type { ProviderRuntimeAdapter } from '../routes/providers.js';
import type { WsHub } from '../ws-hub.js';
import { CodeSessionError } from './code-session-error.js';
import type { CodeSessionOrchestrator } from './code-session-orchestrator.js';
import {
  expandTilde,
  GitWorktreeError,
  type GitWorktreeService,
  type ResolvedGitRepo,
} from './git-worktree.js';

const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';
const DEFAULT_DAEMON_BASE_URL = 'http://127.0.0.1:43010';
const DEFAULT_SYNC_TIMEOUT_SEC = 120;
const DEFAULT_APPROVAL_TIMEOUT_SEC = 300;
const DEFAULT_PROGRESS_INTERVAL_MS = 5_000;

export interface AgentRunEvent {
  run: AgentRun;
  pendingApproval: PendingApprovalSummary | null;
}

export type AgentRunEventListener = (event: AgentRunEvent) => void;

export type RunProgressCallback = (progress: {
  runId: string;
  elapsedSec: number;
}) => void | Promise<void>;

export interface AgentRunManagerOptions {
  storage: StorageProvider;
  wsHub: WsHub;
  gitWorktree: GitWorktreeService;
  codeSessionOrchestrator: CodeSessionOrchestrator;
  runtime: ProviderRuntimeAdapter;
  daemonBaseUrl?: string;
  progressIntervalMs?: number;
  resolveApprovalTimeoutMs?: (settings: WorkspaceSettings | undefined) => number;
}

export interface EnsureProjectAndWorktreeResult {
  project: Project;
  worktree: Worktree;
  createdProject: boolean;
}

export interface WaitForRunResult {
  run: AgentRun;
  pendingApproval: PendingApprovalSummary | null;
}

export interface HarnessRunExecutionResult {
  agent: CodeSession;
  run: AgentRun;
  worktreePath: string | null;
  pendingApproval: PendingApprovalSummary | null;
  result: McpRunResult;
}

function normalizePathForComparison(p: string): string {
  return CASE_INSENSITIVE_FS ? p.toLowerCase() : p;
}

function isPathInsideOrEqual(candidate: string, root: string): boolean {
  const normCandidate = normalizePathForComparison(candidate);
  const normRoot = normalizePathForComparison(root);
  if (normCandidate === normRoot) return true;
  const prefix = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`;
  return normCandidate.startsWith(prefix);
}

function isUniqueConstraintError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { code?: unknown; message?: unknown };
  if (typeof rec.code === 'string' && rec.code.startsWith('SQLITE_CONSTRAINT_UNIQUE')) {
    return true;
  }
  const msg = typeof rec.message === 'string' ? rec.message : String(err);
  return /UNIQUE constraint failed/i.test(msg);
}

function isWriterMountUniqueConstraintError(err: unknown): boolean {
  if (!isUniqueConstraintError(err)) return false;
  const msg =
    err && typeof err === 'object' && 'message' in err && typeof err.message === 'string'
      ? err.message
      : String(err);
  return /code_session_mounts/i.test(msg) || /uq_code_session_mounts_single_writer/i.test(msg);
}

function extractLockingAgentId(extra: Record<string, unknown>): string {
  if (typeof extra.lockedByCodeSessionId === 'string') {
    return extra.lockedByCodeSessionId;
  }
  if (typeof extra.lockingCodeSessionId === 'string') {
    return extra.lockingCodeSessionId;
  }
  return 'unknown';
}

function extractOutputText(message: CodeMessage): string | null {
  const trimmedMd = message.contentMd.trim();
  if (trimmedMd.length > 0) {
    return trimmedMd;
  }
  const textBlocks = message.blocks
    .filter((block): block is Extract<MessageBlock, { kind: 'text' }> => block.kind === 'text')
    .map((block) => block.text)
    .join('\n\n')
    .trim();
  return textBlocks.length > 0 ? textBlocks : null;
}

function countToolCallBlocks(message: CodeMessage): number {
  let count = 0;
  for (const block of message.blocks) {
    if (block.kind === 'tool_call') {
      count += 1;
    }
  }
  return count;
}

function toPendingApprovalSummary(approval: Approval): PendingApprovalSummary {
  return {
    id: approval.id,
    category: approval.category,
    title: approval.title,
  };
}

function mapHarnessAutonomyPolicy(
  requested: 'supervised' | 'auto' | undefined,
  settings: WorkspaceSettings | undefined,
  fallback: CodeAutonomyPolicy,
): CodeAutonomyPolicy {
  if (requested === undefined) {
    return fallback;
  }
  if (requested === 'auto') {
    if (settings?.mcpAllowAutoPolicy !== true) {
      throw new CodeSessionError(
        403,
        'AUTO_POLICY_DISABLED',
        'Harnesses are not permitted to request autonomy_policy "auto". Enable "Allow Harnesses to request Auto policy" in Settings -> MCP.',
      );
    }
    return 'code_loose';
  }
  return 'code_default';
}

export class AgentRunManager {
  private readonly listeners = new Set<AgentRunEventListener>();
  private readonly pendingApprovalByRunId = new Map<string, PendingApprovalSummary>();
  private readonly resumingAgents = new Set<string>();
  private daemonBaseUrl: string;
  private readonly defaultProgressIntervalMs: number;
  private readonly resolveApprovalTimeoutMsFn: (settings: WorkspaceSettings | undefined) => number;

  constructor(private readonly options: AgentRunManagerOptions) {
    this.daemonBaseUrl = (options.daemonBaseUrl ?? DEFAULT_DAEMON_BASE_URL).replace(/\/+$/, '');
    this.defaultProgressIntervalMs = options.progressIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS;
    this.resolveApprovalTimeoutMsFn =
      options.resolveApprovalTimeoutMs ??
      ((settings) => (settings?.mcpApprovalTimeoutSec ?? DEFAULT_APPROVAL_TIMEOUT_SEC) * 1000);

    this.options.codeSessionOrchestrator.setTurnLifecycleListener({
      onApprovalWaitStateChange: (event) => this.handleApprovalWaitStateChange(event),
      onTurnSettled: (event) => this.handleTurnSettled(event),
    });
  }

  public setDaemonBaseUrl(url: string): void {
    this.daemonBaseUrl = url.replace(/\/+$/, '');
  }

  public getDaemonBaseUrl(): string {
    return this.daemonBaseUrl;
  }

  public get activeListenerCount(): number {
    return this.listeners.size;
  }

  public subscribe(listener: AgentRunEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public onRunEvent(listener: AgentRunEventListener): () => void {
    return this.subscribe(listener);
  }

  private emitRunEvent(event: AgentRunEvent): void {
    this.options.wsHub.broadcast(event.run.workspaceId, 'agent_run.updated', {
      run: event.run,
      pendingApproval: event.pendingApproval,
    });
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors so run lifecycle and other subscribers are unaffected
      }
    }
  }

  public buildDashboardUrl(codeSessionId: string, dashboardBaseUrl?: string): string {
    const base = (dashboardBaseUrl ?? this.daemonBaseUrl).replace(/\/+$/, '');
    return `${base}/?agent=${encodeURIComponent(codeSessionId)}`;
  }

  public async listProviders(workspaceId: string): Promise<McpProviderSummary[]> {
    const profiles = await this.options.storage.repos.providerProfiles.list(workspaceId);
    return Promise.all(
      profiles.map(async (profile): Promise<McpProviderSummary> => {
        const driver = this.options.runtime.getDriver(profile.driverId);
        let available = false;
        if (driver) {
          try {
            const detection = await driver.detectInstallation();
            available = Boolean(detection.installed || profile.commandOverride);
          } catch {
            available = Boolean(profile.commandOverride);
          }
        }

        // Strict redaction: explicitly allowlist safe fields only.
        // Never expose commandOverride, args, envSecretRefs, providerDirs, or secret values.
        return {
          id: profile.id,
          name: profile.name,
          driver_id: profile.driverId,
          available,
          auth_status: profile.authStatus,
          ...(profile.defaultModel !== undefined ? { default_model: profile.defaultModel } : {}),
          ...(profile.defaultReasoningLevel !== undefined
            ? { default_effort: profile.defaultReasoningLevel }
            : {}),
          ...(profile.modelCatalog ? { catalog: profile.modelCatalog } : {}),
        };
      }),
    );
  }

  public async resolveProviderProfile(
    workspaceId: string,
    query: string,
  ): Promise<ProviderProfile> {
    const trimmed = query.trim();
    if (!trimmed) {
      throw new CodeSessionError(404, 'PROVIDER_NOT_FOUND', 'Provider query cannot be empty');
    }

    const profiles = await this.options.storage.repos.providerProfiles.list(workspaceId);

    // 1. Exact ID match
    const byId = profiles.find((profile) => profile.id === trimmed);
    if (byId) {
      return byId;
    }

    const lower = trimmed.toLowerCase();

    // 2. Case-insensitive exact name match
    const byName = profiles.filter((profile) => profile.name.trim().toLowerCase() === lower);
    if (byName.length === 1) {
      return byName[0]!;
    }
    if (byName.length > 1) {
      const ids = byName.map((p) => p.id);
      throw new CodeSessionError(
        400,
        'PROVIDER_AMBIGUOUS',
        `Multiple Provider Profiles match name "${trimmed}": ${ids.join(', ')}. Pass an explicit profile ID.`,
        { matching_provider_ids: ids },
      );
    }

    // 3. Unique driverId match
    const byDriver = profiles.filter((profile) => profile.driverId.toLowerCase() === lower);
    if (byDriver.length === 1) {
      return byDriver[0]!;
    }
    if (byDriver.length > 1) {
      const ids = byDriver.map((p) => p.id);
      throw new CodeSessionError(
        400,
        'PROVIDER_AMBIGUOUS',
        `Multiple Provider Profiles match driver "${trimmed}": ${ids.join(', ')}. Pass an explicit profile ID or name.`,
        { matching_provider_ids: ids },
      );
    }

    throw new CodeSessionError(
      404,
      'PROVIDER_NOT_FOUND',
      `Provider Profile not found for "${trimmed}". Call list_providers to inspect available profiles.`,
    );
  }

  public async ensureProjectAndWorktree(
    workspaceId: string,
    resolved: ResolvedGitRepo,
  ): Promise<EnsureProjectAndWorktreeResult> {
    let project = await this.options.storage.repos.projects.getByRootPath(
      workspaceId,
      resolved.projectRootPath,
    );
    let primaryWorktree: Worktree | null = null;
    let createdProject = false;

    if (!project) {
      try {
        const txResult = await this.options.storage.transaction(async (repos) => {
          const existing = await repos.projects.getByRootPath(
            workspaceId,
            resolved.projectRootPath,
          );
          if (existing) {
            const existingPrimary = existing.primaryWorktreeId
              ? await repos.worktrees.getById(existing.primaryWorktreeId)
              : await repos.worktrees.getByPath(workspaceId, existing.rootPath);
            return {
              project: existing,
              primaryWorktree: existingPrimary,
              inserted: false,
            };
          }

          const now = new Date().toISOString();
          const projectId = `proj_${crypto.randomUUID()}`;
          const primaryWorktreeId = `wt_${crypto.randomUUID()}`;
          const initialProject: Project = {
            id: projectId,
            workspaceId,
            name: resolved.projectName,
            rootPath: resolved.projectRootPath,
            primaryWorktreeId: null,
            defaultBranch: resolved.defaultBranch,
            createdAt: now,
          };
          await repos.projects.upsert(initialProject);

          const savedPrimary = await repos.worktrees.upsert({
            id: primaryWorktreeId,
            workspaceId,
            projectId,
            origin: 'mounted',
            path: resolved.projectRootPath,
            branch: resolved.projectBranch,
            createdByCodeSessionId: null,
            createdAt: now,
          });

          const savedProject = await repos.projects.upsert({
            ...initialProject,
            primaryWorktreeId: savedPrimary.id,
          });

          return {
            project: savedProject,
            primaryWorktree: savedPrimary,
            inserted: true,
          };
        });

        project = txResult.project;
        primaryWorktree = txResult.primaryWorktree;
        createdProject = txResult.inserted;
      } catch (err) {
        if (!isUniqueConstraintError(err)) {
          throw err;
        }
        const winner = await this.options.storage.repos.projects.getByRootPath(
          workspaceId,
          resolved.projectRootPath,
        );
        if (!winner) {
          throw err;
        }
        project = winner;
        createdProject = false;
      }
    }

    if (createdProject) {
      this.options.wsHub.broadcast(workspaceId, 'project.created', {
        project,
        ...(primaryWorktree ? { primaryWorktree } : {}),
      });
    }

    let worktree: Worktree | null =
      primaryWorktree && primaryWorktree.path === resolved.worktreePath
        ? primaryWorktree
        : await this.options.storage.repos.worktrees.getByPath(workspaceId, resolved.worktreePath);

    if (!worktree) {
      const now = new Date().toISOString();
      try {
        worktree = await this.options.storage.repos.worktrees.upsert({
          id: `wt_${crypto.randomUUID()}`,
          workspaceId,
          projectId: project.id,
          origin: 'mounted',
          path: resolved.worktreePath,
          branch: resolved.worktreeBranch,
          createdByCodeSessionId: null,
          createdAt: now,
        });
      } catch (err) {
        if (!isUniqueConstraintError(err)) {
          throw err;
        }
        worktree = await this.options.storage.repos.worktrees.getByPath(
          workspaceId,
          resolved.worktreePath,
        );
        if (!worktree) {
          throw err;
        }
      }
    } else if (worktree.branch !== resolved.worktreeBranch) {
      worktree = await this.options.storage.repos.worktrees.upsert({
        ...worktree,
        branch: resolved.worktreeBranch,
      });
    }

    return { project, worktree, createdProject };
  }

  private assertSafeSandboxRoot(candidatePath: string, workspaceRoot: string | undefined): void {
    const safety = checkSandboxRootSafety(candidatePath, {
      appInternalRoot: this.options.codeSessionOrchestrator.getAppInternalRoot(),
      workspaceRoot,
    });
    if (!safety.safe) {
      throw new CodeSessionError(400, 'INVALID_CWD', safety.reason);
    }
  }

  private async validateCwdAllowedRoots(
    canonicalPath: string,
    allowedRoots: readonly string[] | undefined,
    workspaceRoot: string | undefined,
  ): Promise<void> {
    this.assertSafeSandboxRoot(canonicalPath, workspaceRoot);

    if (!allowedRoots || allowedRoots.length === 0) {
      return;
    }

    for (const rawRoot of allowedRoots) {
      const expanded = path.resolve(expandTilde(rawRoot));
      let canonicalRoot: string;
      try {
        canonicalRoot = await fs.promises.realpath(expanded);
      } catch {
        try {
          canonicalRoot = resolveRealPathSafe(expanded);
        } catch {
          canonicalRoot = expanded;
        }
      }
      if (isPathInsideOrEqual(canonicalPath, canonicalRoot)) {
        return;
      }
    }

    throw new CodeSessionError(
      400,
      'INVALID_CWD',
      `Working directory "${canonicalPath}" is outside configured mcpAllowedRoots.`,
    );
  }

  private async resolveWorkspace(workspaceId: string): Promise<Workspace | null> {
    return (
      (await this.options.storage.repos.workspaces.getById(workspaceId)) ??
      (await this.options.storage.repos.workspaces.getDefault())
    );
  }

  private async resolveWorkspaceSettings(
    workspaceId: string,
  ): Promise<WorkspaceSettings | undefined> {
    const ws = await this.resolveWorkspace(workspaceId);
    return ws?.settings;
  }

  private async mapWriterConstraintToWorktreeBusy(worktreeId?: string): Promise<CodeSessionError> {
    let lockingAgentId = 'unknown';
    if (worktreeId) {
      const mounts = await this.options.storage.repos.codeSessions.listMountsByWorktree(worktreeId);
      const writer = mounts.find((m) => m.role === 'writer');
      if (writer) {
        lockingAgentId = writer.codeSessionId;
      }
    }
    return new CodeSessionError(
      409,
      'worktree_busy',
      `Worktree already has an active writer Agent (${lockingAgentId}); retry with create_worktree: true or role: "reader"`,
      {
        locking_agent_id: lockingAgentId,
        ...(worktreeId ? { worktree_id: worktreeId } : {}),
      },
    );
  }

  private async resolveDefaultWorktreePathForSession(
    codeSessionId: string,
  ): Promise<string | null> {
    const mounts = await this.options.storage.repos.codeSessions.listMounts(codeSessionId);
    if (mounts.length === 0) return null;
    const worktrees: Worktree[] = [];
    for (const mount of mounts) {
      const wt = await this.options.storage.repos.worktrees.getById(mount.worktreeId);
      if (wt) worktrees.push(wt);
    }
    const managed = worktrees.find((wt) => wt.origin === 'managed');
    return managed?.path ?? worktrees[0]?.path ?? null;
  }

  private async resolvePendingApprovalForRun(
    run: AgentRun,
  ): Promise<PendingApprovalSummary | null> {
    if (run.status !== 'waiting_approval') {
      return null;
    }
    const cached = this.pendingApprovalByRunId.get(run.id);
    if (cached) {
      return cached;
    }
    const pending = await this.options.storage.repos.approvals.list(run.workspaceId, {
      status: 'pending',
      codeSessionId: run.codeSessionId,
    });
    const latest = pending[pending.length - 1];
    return latest ? toPendingApprovalSummary(latest) : null;
  }

  public formatMcpRunResult(
    run: AgentRun,
    opts?: {
      worktreePath?: string | null;
      pendingApproval?: PendingApprovalSummary | null;
      dashboardBaseUrl?: string;
    },
  ): McpRunResult {
    const dashboardUrl = this.buildDashboardUrl(run.codeSessionId, opts?.dashboardBaseUrl);
    const resourceUri = `singularity://runs/${run.id}`;
    const liveDurationMs = isTerminalAgentRunStatus(run.status)
      ? run.durationMs
      : Math.max(run.durationMs, Math.max(0, Date.now() - Date.parse(run.startedAt)));

    let nextAction: string | undefined;
    if (run.status === 'running') {
      nextAction = `call get_run with wait_seconds or subscribe to ${resourceUri}`;
    } else if (run.status === 'waiting_approval') {
      nextAction = `Waiting for human approval in Singularity UI (${dashboardUrl}); call get_run with wait_seconds or subscribe to ${resourceUri}`;
    }

    const pendingApproval =
      run.status === 'waiting_approval' ? (opts?.pendingApproval ?? undefined) : undefined;

    return {
      agent_id: run.codeSessionId,
      run_id: run.id,
      status: run.status,
      ...(run.output !== null ? { output: run.output } : {}),
      ...(run.stopReason !== null ? { stop_reason: run.stopReason } : {}),
      ...(run.error !== null ? { error: run.error } : {}),
      duration_ms: liveDurationMs,
      tool_call_count: run.toolCallCount,
      ...(opts?.worktreePath ? { worktree_path: opts.worktreePath } : {}),
      dashboard_url: dashboardUrl,
      resource_uri: resourceUri,
      ...(nextAction ? { next_action: nextAction } : {}),
      ...(pendingApproval ? { pending_approval: pendingApproval } : {}),
    };
  }

  public async createHarnessAgent(
    workspaceId: string,
    input: McpCreateAgentInput,
    opts?: {
      dashboardBaseUrl?: string;
      signal?: AbortSignal;
      onProgress?: RunProgressCallback;
      progressIntervalMs?: number;
    },
  ): Promise<HarnessRunExecutionResult> {
    const ws = await this.resolveWorkspace(workspaceId);
    const settings = ws?.settings;
    const profile = await this.resolveProviderProfile(workspaceId, input.provider);
    const driver = this.options.runtime.getDriver(profile.driverId);
    if (!driver) {
      throw new CodeSessionError(
        404,
        'PROVIDER_NOT_FOUND',
        `Driver not available for Provider Profile "${profile.name}" (${profile.driverId}).`,
      );
    }

    const effectiveDefaultPolicy: CodeAutonomyPolicy =
      settings?.mcpAllowAutoPolicy === true
        ? (settings.mcpDefaultAutonomyPolicy ?? 'code_default')
        : 'code_default';
    const resolvedAutonomyPolicy = mapHarnessAutonomyPolicy(
      input.autonomy_policy,
      settings,
      effectiveDefaultPolicy,
    );

    const mountRole = input.role ?? 'writer';
    const harnessName = input.harness_name?.trim() || 'mcp';

    let projectId: string | undefined;
    let worktreeId: string | undefined;
    let createWorktree = false;
    let externalCwd: string | null = null;
    let externalCwdSubdir: string | null = null;

    if (input.cwd === undefined) {
      if (input.create_worktree === true) {
        throw new CodeSessionError(
          400,
          'INVALID_CWD',
          'create_worktree: true requires cwd inside a git repository.',
        );
      }
    } else {
      if (!input.cwd.trim() || input.cwd.includes('\0')) {
        throw new CodeSessionError(
          400,
          'INVALID_CWD',
          'Invalid cwd: path is empty or contains NUL bytes.',
        );
      }
      this.assertSafeSandboxRoot(path.resolve(expandTilde(input.cwd)), ws?.rootPath);

      let resolved;
      try {
        resolved = await this.options.gitWorktree.resolveRepoAndWorktree(input.cwd);
      } catch (err) {
        if (err instanceof GitWorktreeError) {
          throw new CodeSessionError(400, 'INVALID_CWD', err.message);
        }
        throw err;
      }

      await this.validateCwdAllowedRoots(
        resolved.canonicalPath,
        settings?.mcpAllowedRoots,
        ws?.rootPath,
      );

      if (resolved.kind === 'non_git') {
        if (input.create_worktree === true) {
          throw new CodeSessionError(
            400,
            'INVALID_CWD',
            'create_worktree: true requires cwd inside a git repository.',
          );
        }
        externalCwd = resolved.canonicalPath;
      } else {
        this.assertSafeSandboxRoot(resolved.projectRootPath, ws?.rootPath);
        this.assertSafeSandboxRoot(resolved.worktreePath, ws?.rootPath);

        const ensured = await this.ensureProjectAndWorktree(workspaceId, resolved);
        projectId = ensured.project.id;
        if (input.create_worktree === true) {
          createWorktree = true;
          const relSubdir = path.relative(resolved.worktreePath, resolved.canonicalPath);
          if (relSubdir && !relSubdir.startsWith('..') && !path.isAbsolute(relSubdir)) {
            externalCwdSubdir = relSubdir;
          }
        } else {
          createWorktree = false;
          worktreeId = ensured.worktree.id;
          if (resolved.canonicalPath !== resolved.worktreePath) {
            externalCwd = resolved.canonicalPath;
          }
        }
      }
    }

    const approvalTimeoutMs = this.resolveApprovalTimeoutMsFn(settings);
    let createdRun: AgentRun | null = null;

    let createdResponse;
    try {
      createdResponse = await this.options.codeSessionOrchestrator.createCodeSession(
        workspaceId,
        {
          ...(projectId ? { projectId } : {}),
          ...(worktreeId ? { worktreeId } : {}),
          createWorktree,
          prompt: input.prompt,
          ...(input.title ? { title: input.title } : {}),
          providerProfileId: profile.id,
          ...(input.model !== undefined ? { model: input.model } : {}),
          ...(input.effort !== undefined ? { effort: input.effort } : {}),
          autonomyPolicy: resolvedAutonomyPolicy,
        },
        {
          actorKind: 'harness',
          actorId: harnessName,
          externalCwd,
          externalCwdSubdir,
          mountRole,
          readOnly: mountRole === 'reader',
          allowCodeLooseForHarness: true,
          approvalTimeoutMs,
          failFastOnWriterLockConflict: true,
          beforeLaunchTurn: async ({ codeSessionId, turnId }) => {
            const nowIso = new Date().toISOString();
            const run: AgentRun = {
              id: `run_${crypto.randomUUID()}`,
              workspaceId,
              codeSessionId,
              turnId,
              initiatorKind: 'harness',
              initiatorId: harnessName,
              status: 'running',
              output: null,
              stopReason: null,
              error: null,
              durationMs: 0,
              toolCallCount: 0,
              startedAt: nowIso,
              completedAt: null,
              updatedAt: nowIso,
            };
            createdRun = await this.options.storage.repos.agentRuns.create(run);
            this.emitRunEvent({ run: createdRun, pendingApproval: null });
          },
        },
      );
    } catch (err) {
      if (err instanceof CodeSessionError && err.code === 'WORKTREE_LOCKED') {
        const lockingAgentId = extractLockingAgentId(err.extra);
        throw new CodeSessionError(
          409,
          'worktree_busy',
          `Worktree already has an active writer Agent (${lockingAgentId}); retry with create_worktree: true or role: "reader"`,
          {
            locking_agent_id: lockingAgentId,
            ...(err.extra.worktreeId ? { worktree_id: err.extra.worktreeId } : {}),
          },
        );
      }
      if (isWriterMountUniqueConstraintError(err)) {
        throw await this.mapWriterConstraintToWorktreeBusy(worktreeId);
      }
      throw err;
    }

    const initialRun = createdRun as AgentRun | null;
    if (!initialRun) {
      throw new CodeSessionError(500, 'INVALID_STATE', 'Agent Run record was not initialized');
    }

    const managedMount = createdResponse.mounts.find((m) => m.worktree.origin === 'managed');
    const worktreePath =
      managedMount?.worktree.path ?? createdResponse.mounts[0]?.worktree.path ?? null;

    if (input.async === true) {
      const latestRun =
        (await this.options.storage.repos.agentRuns.getById(initialRun.id)) ?? initialRun;
      const pendingApproval = await this.resolvePendingApprovalForRun(latestRun);
      return {
        agent: createdResponse.codeSession,
        run: latestRun,
        worktreePath,
        pendingApproval,
        result: this.formatMcpRunResult(latestRun, {
          worktreePath,
          pendingApproval,
          dashboardBaseUrl: opts?.dashboardBaseUrl,
        }),
      };
    }

    const timeoutMs =
      (input.timeout_seconds ?? settings?.mcpDefaultSyncTimeoutSec ?? DEFAULT_SYNC_TIMEOUT_SEC) *
      1000;
    const waited = await this.waitForRun(
      workspaceId,
      initialRun.id,
      timeoutMs,
      opts?.signal,
      opts?.onProgress,
      { progressIntervalMs: opts?.progressIntervalMs },
    );

    return {
      agent: createdResponse.codeSession,
      run: waited.run,
      worktreePath,
      pendingApproval: waited.pendingApproval,
      result: this.formatMcpRunResult(waited.run, {
        worktreePath,
        pendingApproval: waited.pendingApproval,
        dashboardBaseUrl: opts?.dashboardBaseUrl,
      }),
    };
  }

  public async resumeHarnessAgent(
    workspaceId: string,
    input: McpResumeAgentInput,
    opts?: {
      dashboardBaseUrl?: string;
      signal?: AbortSignal;
      onProgress?: RunProgressCallback;
      progressIntervalMs?: number;
    },
  ): Promise<HarnessRunExecutionResult> {
    if (
      this.resumingAgents.has(input.agent_id) ||
      this.options.codeSessionOrchestrator.isTurnActive(input.agent_id)
    ) {
      const activeRun = await this.options.storage.repos.agentRuns.getActiveByCodeSession(
        input.agent_id,
      );
      throw new CodeSessionError(
        409,
        'agent_busy',
        `Agent "${input.agent_id}" already has an active Run.`,
        {
          ...(activeRun ? { active_run_id: activeRun.id } : {}),
        },
      );
    }

    // Acquire atomic in-memory lock synchronously BEFORE any await so concurrent
    // resume_agent calls can never mutate model/effort/autonomyPolicy before rejection.
    this.resumingAgents.add(input.agent_id);

    let agent: CodeSession;
    let settings: WorkspaceSettings | undefined;
    let createdRun: AgentRun | null = null;
    try {
      const existing = await this.options.storage.repos.codeSessions.getById(input.agent_id);
      if (!existing || existing.workspaceId !== workspaceId) {
        throw new CodeSessionError(404, 'NOT_FOUND', `Agent not found: ${input.agent_id}`);
      }
      if (existing.status === 'archived') {
        throw new CodeSessionError(
          409,
          'AGENT_ARCHIVED',
          `Agent "${existing.id}" is archived and cannot be resumed.`,
        );
      }

      const activeRun = await this.options.storage.repos.agentRuns.getActiveByCodeSession(
        existing.id,
      );
      if (activeRun || this.options.codeSessionOrchestrator.isTurnActive(existing.id)) {
        throw new CodeSessionError(
          409,
          'agent_busy',
          `Agent "${existing.id}" already has an active Run.`,
          {
            ...(activeRun ? { active_run_id: activeRun.id } : {}),
          },
        );
      }

      settings = await this.resolveWorkspaceSettings(workspaceId);
      let nextAutonomyPolicy: CodeAutonomyPolicy | undefined;
      if (input.autonomy_policy !== undefined) {
        nextAutonomyPolicy = mapHarnessAutonomyPolicy(
          input.autonomy_policy,
          settings,
          existing.autonomyPolicy,
        );
      } else if (
        existing.autonomyPolicy === 'code_loose' &&
        settings?.mcpAllowAutoPolicy !== true
      ) {
        throw new CodeSessionError(
          403,
          'AUTO_POLICY_DISABLED',
          'Agent uses autonomy_policy "auto" (code_loose), which is currently disabled. Pass autonomy_policy: "supervised" to downgrade, or enable "Allow Harnesses to request Auto policy" in Settings -> MCP.',
        );
      }

      const sessionPatch =
        input.model !== undefined ||
        input.effort !== undefined ||
        (nextAutonomyPolicy !== undefined && nextAutonomyPolicy !== existing.autonomyPolicy)
          ? {
              ...(input.model !== undefined ? { model: input.model } : {}),
              ...(input.effort !== undefined ? { effort: input.effort } : {}),
              ...(nextAutonomyPolicy !== undefined ? { autonomyPolicy: nextAutonomyPolicy } : {}),
            }
          : undefined;

      const approvalTimeoutMs = this.resolveApprovalTimeoutMsFn(settings);
      const harnessName =
        existing.createdByActorKind === 'harness' && existing.createdByActorId
          ? existing.createdByActorId
          : 'mcp';
      const isReadOnly = Boolean(existing.readOnly);

      try {
        await this.options.codeSessionOrchestrator.sendMessage(
          workspaceId,
          existing.id,
          {
            contentMd: input.prompt,
            ...(isReadOnly ? { writeWorktreeIds: [] } : {}),
          },
          {
            authorKind: 'human',
            authorId: harnessName,
            initiator: 'harness',
            approvalTimeoutMs,
            ...(sessionPatch ? { sessionPatch } : {}),
            beforeLaunchTurn: async ({ codeSessionId, turnId }) => {
              const nowIso = new Date().toISOString();
              const run: AgentRun = {
                id: `run_${crypto.randomUUID()}`,
                workspaceId,
                codeSessionId,
                turnId,
                initiatorKind: 'harness',
                initiatorId: harnessName,
                status: 'running',
                output: null,
                stopReason: null,
                error: null,
                durationMs: 0,
                toolCallCount: 0,
                startedAt: nowIso,
                completedAt: null,
                updatedAt: nowIso,
              };
              createdRun = await this.options.storage.repos.agentRuns.create(run);
              this.emitRunEvent({ run: createdRun, pendingApproval: null });
            },
          },
        );
      } catch (err) {
        if (err instanceof CodeSessionError) {
          if (err.code === 'TURN_RUNNING') {
            throw new CodeSessionError(
              409,
              'agent_busy',
              `Agent "${existing.id}" already has an active Run.`,
            );
          }
          if (err.code === 'ARCHIVED') {
            throw new CodeSessionError(
              409,
              'AGENT_ARCHIVED',
              `Agent "${existing.id}" is archived and cannot be resumed.`,
            );
          }
          if (err.code === 'WORKTREE_LOCKED') {
            const lockingAgentId = extractLockingAgentId(err.extra);
            throw new CodeSessionError(
              409,
              'worktree_busy',
              `Worktree already has an active writer Agent (${lockingAgentId}); retry with create_worktree: true or role: "reader"`,
              {
                locking_agent_id: lockingAgentId,
                ...(err.extra.worktreeId ? { worktree_id: err.extra.worktreeId } : {}),
              },
            );
          }
        }
        if (isWriterMountUniqueConstraintError(err)) {
          const mounts = await this.options.storage.repos.codeSessions.listMounts(existing.id);
          throw await this.mapWriterConstraintToWorktreeBusy(mounts[0]?.worktreeId);
        }
        throw err;
      }

      agent = (await this.options.storage.repos.codeSessions.getById(existing.id)) ?? existing;
    } finally {
      this.resumingAgents.delete(input.agent_id);
    }

    const initialRun = createdRun as AgentRun | null;
    if (!initialRun) {
      throw new CodeSessionError(500, 'INVALID_STATE', 'Agent Run record was not initialized');
    }

    const worktreePath = await this.resolveDefaultWorktreePathForSession(agent.id);

    if (input.async === true) {
      const latestRun =
        (await this.options.storage.repos.agentRuns.getById(initialRun.id)) ?? initialRun;
      const pendingApproval = await this.resolvePendingApprovalForRun(latestRun);
      return {
        agent,
        run: latestRun,
        worktreePath,
        pendingApproval,
        result: this.formatMcpRunResult(latestRun, {
          worktreePath,
          pendingApproval,
          dashboardBaseUrl: opts?.dashboardBaseUrl,
        }),
      };
    }

    const timeoutMs =
      (input.timeout_seconds ?? settings?.mcpDefaultSyncTimeoutSec ?? DEFAULT_SYNC_TIMEOUT_SEC) *
      1000;
    const waited = await this.waitForRun(
      workspaceId,
      initialRun.id,
      timeoutMs,
      opts?.signal,
      opts?.onProgress,
      { progressIntervalMs: opts?.progressIntervalMs },
    );

    return {
      agent,
      run: waited.run,
      worktreePath,
      pendingApproval: waited.pendingApproval,
      result: this.formatMcpRunResult(waited.run, {
        worktreePath,
        pendingApproval: waited.pendingApproval,
        dashboardBaseUrl: opts?.dashboardBaseUrl,
      }),
    };
  }

  public async getRun(workspaceId: string, runId: string): Promise<AgentRun | null> {
    const run = await this.options.storage.repos.agentRuns.getById(runId);
    if (!run || run.workspaceId !== workspaceId) {
      return null;
    }
    return run;
  }

  public async getRunResult(
    workspaceId: string,
    runId: string,
    opts?: { dashboardBaseUrl?: string },
  ): Promise<McpRunResult | null> {
    const run = await this.getRun(workspaceId, runId);
    if (!run) return null;
    const [worktreePath, pendingApproval] = await Promise.all([
      this.resolveDefaultWorktreePathForSession(run.codeSessionId),
      this.resolvePendingApprovalForRun(run),
    ]);
    return this.formatMcpRunResult(run, {
      worktreePath,
      pendingApproval,
      dashboardBaseUrl: opts?.dashboardBaseUrl,
    });
  }

  public async waitForRun(
    workspaceId: string,
    runId: string,
    timeoutMs: number,
    signal?: AbortSignal,
    onProgress?: RunProgressCallback,
    opts?: { progressIntervalMs?: number },
  ): Promise<WaitForRunResult> {
    const initial = await this.options.storage.repos.agentRuns.getById(runId);
    if (!initial || initial.workspaceId !== workspaceId) {
      throw new CodeSessionError(404, 'NOT_FOUND', `Run not found: ${runId}`);
    }

    if (
      isTerminalAgentRunStatus(initial.status) ||
      initial.status === 'waiting_approval' ||
      timeoutMs <= 0 ||
      signal?.aborted
    ) {
      return {
        run: initial,
        pendingApproval: await this.resolvePendingApprovalForRun(initial),
      };
    }

    const startedWaitMs = Date.now();
    const progressIntervalMs = opts?.progressIntervalMs ?? this.defaultProgressIntervalMs;

    return new Promise<WaitForRunResult>((resolve) => {
      let settled = false;
      let latestRun = initial;
      let latestPendingApproval: PendingApprovalSummary | null = null;
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      let progressHandle: ReturnType<typeof setInterval> | null = null;
      let unsubscribe: (() => void) | null = null;

      const cleanup = () => {
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }
        if (progressHandle) {
          clearInterval(progressHandle);
          progressHandle = null;
        }
        if (unsubscribe) {
          unsubscribe();
          unsubscribe = null;
        }
        signal?.removeEventListener('abort', handleAbort);
      };

      const finish = (run: AgentRun, pendingApproval: PendingApprovalSummary | null) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ run, pendingApproval });
      };

      const finishFromStorage = () => {
        if (settled) return;
        settled = true;
        cleanup();
        void this.options.storage.repos.agentRuns
          .getById(runId)
          .then(async (fresh) => {
            const target = fresh ?? latestRun;
            const pending = await this.resolvePendingApprovalForRun(target);
            resolve({ run: target, pendingApproval: pending });
          })
          .catch(() => {
            resolve({ run: latestRun, pendingApproval: latestPendingApproval });
          });
      };

      const handleAbort = () => {
        // Never cancel the Run on client disconnect / AbortSignal
        finishFromStorage();
      };

      unsubscribe = this.subscribe((event) => {
        if (event.run.id !== runId) return;
        latestRun = event.run;
        latestPendingApproval = event.pendingApproval;
        if (isTerminalAgentRunStatus(event.run.status) || event.run.status === 'waiting_approval') {
          finish(event.run, event.pendingApproval);
        }
      });

      if (signal) {
        if (signal.aborted) {
          handleAbort();
          return;
        }
        signal.addEventListener('abort', handleAbort, { once: true });
      }

      timeoutHandle = setTimeout(() => {
        // Sync timeout fallback never cancels the Run
        finishFromStorage();
      }, timeoutMs);
      timeoutHandle.unref?.();

      if (onProgress && progressIntervalMs > 0) {
        progressHandle = setInterval(() => {
          if (settled) return;
          const elapsedSec = Math.max(1, Math.floor((Date.now() - startedWaitMs) / 1000));
          void Promise.resolve(onProgress({ runId, elapsedSec })).catch(() => undefined);
        }, progressIntervalMs);
        progressHandle.unref?.();
      }

      // Re-check storage after subscribing to avoid missing transitions between initial read and subscribe
      void this.options.storage.repos.agentRuns
        .getById(runId)
        .then(async (fresh) => {
          if (settled || !fresh) return;
          latestRun = fresh;
          if (isTerminalAgentRunStatus(fresh.status) || fresh.status === 'waiting_approval') {
            const pending = await this.resolvePendingApprovalForRun(fresh);
            finish(fresh, pending);
          }
        })
        .catch(() => undefined);
    });
  }

  public async cancelRun(workspaceId: string, runId: string): Promise<McpCancelRunOutput> {
    const run = await this.options.storage.repos.agentRuns.getById(runId);
    if (!run || run.workspaceId !== workspaceId) {
      throw new CodeSessionError(404, 'NOT_FOUND', `Run not found: ${runId}`);
    }
    if (isTerminalAgentRunStatus(run.status)) {
      return { run_id: run.id, status: run.status };
    }

    await this.options.codeSessionOrchestrator.stopTurn(workspaceId, run.codeSessionId);

    const afterStop = await this.options.storage.repos.agentRuns.getById(runId);
    if (afterStop && isTerminalAgentRunStatus(afterStop.status)) {
      return { run_id: afterStop.id, status: afterStop.status };
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const durationMs = Math.max(0, nowMs - Date.parse(run.startedAt));
    this.pendingApprovalByRunId.delete(run.id);
    const updated = await this.options.storage.repos.agentRuns.update(run.id, {
      status: 'cancelled',
      stopReason: 'cancelled',
      durationMs,
      completedAt: nowIso,
      updatedAt: nowIso,
    });
    if (updated) {
      this.emitRunEvent({ run: updated, pendingApproval: null });
    }
    return { run_id: run.id, status: updated?.status ?? 'cancelled' };
  }

  public async listHarnessAgents(
    workspaceId: string,
    filter: McpListAgentsInput = {},
    opts?: { dashboardBaseUrl?: string },
  ): Promise<McpAgentSummary[]> {
    const limit = Math.min(Math.max(filter.limit ?? 20, 1), 100);
    const [sessions, profiles] = await Promise.all([
      this.options.codeSessionOrchestrator.listCodeSessions(workspaceId, {
        status: filter.status ?? 'all',
      }),
      filter.provider
        ? this.options.storage.repos.providerProfiles.list(workspaceId)
        : Promise.resolve([] as ProviderProfile[]),
    ]);

    let matchingProfileIds: Set<string> | null = null;
    if (filter.provider) {
      const q = filter.provider.trim();
      const qLower = q.toLowerCase();
      matchingProfileIds = new Set(
        profiles
          .filter(
            (p) =>
              p.id === q ||
              p.name.trim().toLowerCase() === qLower ||
              p.driverId.toLowerCase() === qLower,
          )
          .map((p) => p.id),
      );
    }

    let canonicalFilterCwd: string | null = null;
    if (filter.cwd) {
      const expanded = path.resolve(expandTilde(filter.cwd));
      try {
        canonicalFilterCwd = await fs.promises.realpath(expanded);
      } catch {
        try {
          canonicalFilterCwd = resolveRealPathSafe(expanded);
        } catch {
          canonicalFilterCwd = expanded;
        }
      }
    }

    const filterHarnessLower = filter.harness_name?.trim().toLowerCase() || null;

    const results: McpAgentSummary[] = [];
    for (const session of sessions) {
      if (matchingProfileIds && !matchingProfileIds.has(session.providerProfileId)) {
        continue;
      }

      const harnessName =
        session.createdByActorKind === 'harness' ? (session.createdByActorId ?? null) : null;
      if (filterHarnessLower !== null) {
        if (session.createdByActorKind !== 'harness') continue;
        if ((harnessName ?? '').toLowerCase() !== filterHarnessLower) continue;
      }

      const managedMount = session.mounts.find((m) => m.worktree.origin === 'managed');
      const defaultMountPath =
        managedMount?.worktree.path ?? session.mounts[0]?.worktree.path ?? null;
      const effectiveCwd = session.externalCwd ?? defaultMountPath;

      if (canonicalFilterCwd) {
        const matchesCwd =
          (effectiveCwd !== null && isPathInsideOrEqual(effectiveCwd, canonicalFilterCwd)) ||
          session.mounts.some((m) => isPathInsideOrEqual(m.worktree.path, canonicalFilterCwd));
        if (!matchesCwd) continue;
      }

      results.push({
        id: session.id,
        provider_profile_id: session.providerProfileId,
        title: session.title,
        harness_name: harnessName,
        cwd: effectiveCwd,
        status: session.status,
        runtime_state: session.runtimeState,
        autonomy_policy: session.autonomyPolicy,
        updated_at: session.updatedAt,
        dashboard_url: this.buildDashboardUrl(session.id, opts?.dashboardBaseUrl),
      });

      if (results.length >= limit) {
        break;
      }
    }

    return results;
  }

  private async handleApprovalWaitStateChange(event: {
    workspaceId: string;
    codeSessionId: string;
    turnId: string;
    state: 'waiting_approval' | 'running';
    approval?: Approval;
  }): Promise<void> {
    const run = await this.options.storage.repos.agentRuns.getByTurnId(
      event.codeSessionId,
      event.turnId,
    );
    if (!run || isTerminalAgentRunStatus(run.status)) {
      return;
    }

    let pendingApproval: PendingApprovalSummary | null = null;
    if (event.state === 'waiting_approval') {
      if (event.approval) {
        pendingApproval = toPendingApprovalSummary(event.approval);
      } else {
        const pending = await this.options.storage.repos.approvals.list(event.workspaceId, {
          status: 'pending',
          codeSessionId: event.codeSessionId,
        });
        const latest = pending[pending.length - 1];
        if (latest) {
          pendingApproval = toPendingApprovalSummary(latest);
        }
      }
      if (pendingApproval) {
        this.pendingApprovalByRunId.set(run.id, pendingApproval);
      }
    } else {
      this.pendingApprovalByRunId.delete(run.id);
    }

    const nowMs = Date.now();
    const durationMs = Math.max(0, nowMs - Date.parse(run.startedAt));
    const updated = await this.options.storage.repos.agentRuns.update(run.id, {
      status: event.state,
      durationMs,
      updatedAt: new Date(nowMs).toISOString(),
    });
    if (updated) {
      this.emitRunEvent({ run: updated, pendingApproval });
    }
  }

  private async handleTurnSettled(event: {
    workspaceId: string;
    codeSessionId: string;
    turnId: string;
    outcome: 'completed' | 'failed' | 'interrupted';
    cancelled: boolean;
    reason?: string;
    error?: string | null;
    message: CodeMessage;
  }): Promise<void> {
    const run = await this.options.storage.repos.agentRuns.getByTurnId(
      event.codeSessionId,
      event.turnId,
    );
    if (!run || isTerminalAgentRunStatus(run.status)) {
      return;
    }

    let status: AgentRunStatus;
    let stopReason: string | null;
    let runError: string | null = null;

    if (event.cancelled) {
      status = 'cancelled';
      stopReason = 'cancelled';
    } else if (event.outcome === 'completed') {
      status = 'completed';
      stopReason = 'end_turn';
    } else if (event.outcome === 'failed') {
      status = 'failed';
      stopReason = 'error';
      runError = event.error ?? 'Turn failed';
    } else {
      status = 'interrupted';
      stopReason = event.reason ?? 'interrupted';
      runError = event.reason ?? null;
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const durationMs = Math.max(0, nowMs - Date.parse(run.startedAt));
    const output = extractOutputText(event.message);
    const toolCallCount = countToolCallBlocks(event.message);

    this.pendingApprovalByRunId.delete(run.id);

    const updated = await this.options.storage.repos.agentRuns.update(run.id, {
      status,
      output,
      stopReason,
      error: runError,
      durationMs,
      toolCallCount,
      completedAt: nowIso,
      updatedAt: nowIso,
    });
    if (updated) {
      this.emitRunEvent({ run: updated, pendingApproval: null });
    }
  }
}
