import { execFile as nodeExecFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ProviderModelCatalogSchema,
  type AgentRun,
  type CodeSessionSummary,
  type ListAgentRunsResponse,
  type McpConfigSnippetResponse,
  type ProviderProfile,
  type Workspace,
  type WorkspaceSettings,
} from '@singularity/contracts';
import {
  buildSeatbeltProfile,
  NoopIsolator,
  type AcpSessionHandle,
  type DetectionResult,
  type ProviderDriver,
  type SpawnSessionParams,
} from '@singularity/acp';
import { InMemorySecretStore } from '@singularity/plugins';
import { createSqliteStorageProvider, type StorageProvider } from '@singularity/storage';
import { ApprovalGate } from '../approval-gate.js';
import { ensureLocalDaemonToken, LocalTokenAuthStrategy } from '../auth.js';
import { runBootCrashRecovery } from '../recovery.js';
import type { DaemonAppEnv } from '../routes/helpers.js';
import type { ProviderRuntimeAdapter } from '../routes/providers.js';
import { createSystemRoutes } from '../routes/system.js';
import { startDaemonServer, type RunningDaemon } from '../server.js';
import { WsHub } from '../ws-hub.js';
import { AgentRunManager, type AgentRunEvent } from './agent-run-manager.js';
import { CodeSessionError } from './code-session-error.js';
import { CodeSessionOrchestrator } from './code-session-orchestrator.js';
import { GitWorktreeService } from './git-worktree.js';

const execFileAsync = promisify(nodeExecFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const res = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return res.stdout.trim();
}

async function initTempGitRepo(
  baseDir: string,
  name: string,
  files: Record<string, string> = {},
): Promise<string> {
  const repoDir = path.join(baseDir, name);
  await fs.promises.mkdir(repoDir, { recursive: true });
  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'user.email', 'test@singularity.local']);
  await git(repoDir, ['config', 'user.name', 'Test User']);

  const allFiles: Record<string, string> = {
    'README.md': `# ${name}\n`,
    'packages/core/index.ts': 'export const core = true;\n',
    ...files,
  };
  for (const [relPath, content] of Object.entries(allFiles)) {
    const full = path.join(repoDir, relPath);
    await fs.promises.mkdir(path.dirname(full), { recursive: true });
    await fs.promises.writeFile(full, content, 'utf8');
  }
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'initial commit']);
  return fs.promises.realpath(repoDir);
}

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMockDriver(opts: {
  id: string;
  displayName?: string;
  installed?: boolean;
  onSpawn?: (params: SpawnSessionParams) => void;
  onPrompt?: (
    text: string,
    params: SpawnSessionParams,
    turnId: string | undefined,
    cancelSignal: { cancelled: boolean; onCancel: (cb: () => void) => void },
  ) => Promise<void>;
}): ProviderDriver {
  let seq = 0;
  return {
    id: opts.id,
    displayName: opts.displayName ?? `Mock ${opts.id}`,
    transport: 'acp-stdio',
    async detectInstallation(): Promise<DetectionResult> {
      return {
        driverId: opts.id,
        installed: opts.installed ?? true,
        binaryPath: opts.installed === false ? undefined : `/usr/local/bin/${opts.id}`,
        version: '1.0.0',
      };
    },
    async checkAuth() {
      return 'authenticated';
    },
    buildAuthFlow() {
      return { kind: 'acp-authenticate' };
    },
    async spawnSession(params: SpawnSessionParams): Promise<AcpSessionHandle> {
      opts.onSpawn?.(params);
      let cancelCallbacks: Array<() => void> = [];
      const cancelSignal = {
        cancelled: false,
        onCancel: (cb: () => void) => {
          cancelCallbacks.push(cb);
        },
      };
      seq += 1;
      return {
        acpSessionId: `acp_${opts.id}_${seq}`,
        capabilities: {
          supportsLoadSession: false,
          supportsSystemPrompt: 'append',
          supportsMcpStdio: true,
          supportsMcpHttp: true,
          supportsMultimodal: false,
          supportsModelSelection: true,
          supportsCodeMode: false,
          supportsPermissionRequests: true,
        },
        async setModel() {
          return true;
        },
        async setReasoningLevel() {
          return true;
        },
        async setPermissionMode() {
          return true;
        },
        async prompt(text, turnId) {
          cancelSignal.cancelled = false;
          cancelCallbacks = [];
          const promptText =
            typeof text === 'string'
              ? text
              : text.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
          if (opts.onPrompt) {
            await opts.onPrompt(promptText, params, turnId, cancelSignal);
            return;
          }
          params.onEvent?.({
            type: 'message.delta',
            turnId: turnId ?? 't1',
            delta: `Reply: ${promptText}`,
          });
          params.onEvent?.({
            type: 'turn.completed',
            turnId: turnId ?? 't1',
          });
        },
        async cancel() {
          cancelSignal.cancelled = true;
          for (const cb of cancelCallbacks) cb();
        },
        async close() {},
      };
    },
    async resumeSession(params) {
      return this.spawnSession(params);
    },
  };
}

function makeWorkspace(
  workspaceRoot: string,
  settingsOverrides: Partial<WorkspaceSettings> = {},
): Workspace {
  const now = new Date().toISOString();
  return {
    id: 'ws_1',
    name: 'Test Workspace',
    rootPath: workspaceRoot,
    baseSystemPrompt: '',
    maxAutonomousHops: 6,
    isolationGlobalEnabled: true,
    settings: {
      keepDaemonOnQuit: true,
      launchAtLogin: false,
      webhookPort: 43020,
      tunnelProvider: 'none',
      tunnelConfig: {},
      userAgentsEnabled: true,
      codeSpawnPause: 8,
      botAutonomousCycleLimit: 6,
      autoVacuumMergedPullRequests: true,
      agentIdleVacuumHours: 24,
      mcpAllowedRoots: [],
      mcpDefaultAutonomyPolicy: 'code_default',
      mcpAllowAutoPolicy: false,
      mcpApprovalTimeoutSec: 300,
      mcpDefaultSyncTimeoutSec: 120,
      ...settingsOverrides,
    },
    initialized: true,
    createdAt: now,
    updatedAt: now,
  };
}

function makeProfile(overrides: Partial<ProviderProfile> = {}): ProviderProfile {
  const now = new Date().toISOString();
  return {
    id: 'prof_codex',
    workspaceId: 'ws_1',
    driverId: 'codex',
    name: 'Codex Primary',
    commandOverride: '/opt/secret/bin/codex-custom',
    args: ['--api-key=sk-super-secret-arg'],
    defaultModel: 'gpt-5-codex',
    defaultReasoningLevel: 'high',
    childDefaultModel: null,
    childDefaultReasoningLevel: null,
    providerDirs: ['~/.codex'],
    envSecretRefs: { OPENAI_API_KEY: 'secret_openai_key' },
    capabilities: {
      supportsLoadSession: false,
      supportsSystemPrompt: 'append',
      supportsMcpStdio: true,
      supportsMcpHttp: true,
      supportsMultimodal: false,
      supportsModelSelection: true,
      supportsReasoningSelection: true,
      supportsCodeMode: false,
      supportsPermissionRequests: true,
    },
    modelCatalog: ProviderModelCatalogSchema.parse({
      models: [{ id: 'gpt-5-codex', name: 'GPT-5 Codex' }],
      reasoningLevels: [{ id: 'high', name: 'High' }],
    }),
    authStatus: 'authenticated',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

describe('AgentRunManager, Harness runtime & REST endpoints (M2)', () => {
  let tmpDir: string;
  let workspaceRoot: string;
  let appInternalRoot: string;
  let storage: StorageProvider;
  let wsHub: WsHub;
  let approvalGate: ApprovalGate;
  let gitWorktree: GitWorktreeService;
  let runningDaemon: RunningDaemon | null = null;
  let orchestratorsToClose: CodeSessionOrchestrator[] = [];

  beforeEach(async () => {
    tmpDir = await fs.promises.realpath(
      await fs.promises.mkdtemp(path.join(os.tmpdir(), 'singularity-arm-test-')),
    );
    workspaceRoot = path.join(tmpDir, 'workspace');
    appInternalRoot = path.join(tmpDir, 'internal');
    await fs.promises.mkdir(workspaceRoot, { recursive: true });
    await fs.promises.mkdir(appInternalRoot, { recursive: true });

    storage = createSqliteStorageProvider({ dbPath: path.join(appInternalRoot, 'test.db') });
    await storage.migrate();
    await storage.repos.workspaces.upsert(makeWorkspace(workspaceRoot));
    await storage.repos.providerProfiles.upsert(makeProfile());

    wsHub = new WsHub();
    approvalGate = new ApprovalGate(storage, wsHub);
    gitWorktree = new GitWorktreeService();
    orchestratorsToClose = [];
  });

  afterEach(async () => {
    for (const orch of orchestratorsToClose) {
      await orch.closeAllSessions();
    }
    if (runningDaemon) {
      await runningDaemon.close();
      runningDaemon = null;
    }
    await storage.close();
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  function createRuntime(drivers: ProviderDriver[]): ProviderRuntimeAdapter {
    const map = new Map(drivers.map((d) => [d.id, d]));
    return {
      listDrivers: () => drivers,
      getDriver: (id) => map.get(id),
    };
  }

  function buildManager(
    drivers: ProviderDriver[],
    managerOpts?: {
      progressIntervalMs?: number;
      resolveApprovalTimeoutMs?: (settings: WorkspaceSettings | undefined) => number;
    },
  ) {
    const runtime = createRuntime(drivers);
    const orchestrator = new CodeSessionOrchestrator({
      storage,
      wsHub,
      approvalGate,
      runtime,
      gitWorktree,
      isolator: new NoopIsolator(),
      appInternalRoot,
    });
    orchestratorsToClose.push(orchestrator);
    const manager = new AgentRunManager({
      storage,
      wsHub,
      gitWorktree,
      codeSessionOrchestrator: orchestrator,
      runtime,
      daemonBaseUrl: 'http://127.0.0.1:43010',
      progressIntervalMs: managerOpts?.progressIntervalMs,
      resolveApprovalTimeoutMs: managerOpts?.resolveApprovalTimeoutMs,
    });
    return { runtime, orchestrator, manager };
  }

  it('auto-registers exactly ONE Project across repo root, nested subdir, linked worktree, and parallel concurrent calls', async () => {
    const repoRoot = await initTempGitRepo(tmpDir, 'mono-repo');
    const subdir = path.join(repoRoot, 'packages', 'core');
    const linkedWtRaw = path.join(tmpDir, 'mono-linked-wt');
    await git(repoRoot, ['worktree', 'add', '-b', 'feat/linked', linkedWtRaw, 'main']);
    const linkedWt = await fs.promises.realpath(linkedWtRaw);

    const broadcastedEvents: Array<{ type: string; payload: unknown }> = [];
    const origBroadcast = wsHub.broadcast.bind(wsHub);
    wsHub.broadcast = ((wsId, type, payload) => {
      broadcastedEvents.push({ type, payload });
      return origBroadcast(wsId, type, payload);
    }) as typeof wsHub.broadcast;

    const capturedSpawns: SpawnSessionParams[] = [];
    const driver = createMockDriver({
      id: 'codex',
      onSpawn: (params) => capturedSpawns.push(params),
    });
    const { manager } = buildManager([driver]);

    // 1. Concurrent parallel ensureProjectAndWorktree calls from root, subdir, and linked worktree
    const [resRoot, resSubdir, resLinked] = await Promise.all([
      gitWorktree.resolveRepoAndWorktree(repoRoot),
      gitWorktree.resolveRepoAndWorktree(subdir),
      gitWorktree.resolveRepoAndWorktree(linkedWt),
    ]);
    expect(resRoot.kind).toBe('git');
    expect(resSubdir.kind).toBe('git');
    expect(resLinked.kind).toBe('git');
    if (resRoot.kind !== 'git' || resSubdir.kind !== 'git' || resLinked.kind !== 'git') return;

    const ensured = await Promise.all([
      manager.ensureProjectAndWorktree('ws_1', resRoot),
      manager.ensureProjectAndWorktree('ws_1', resSubdir),
      manager.ensureProjectAndWorktree('ws_1', resLinked),
    ]);

    const projects = await storage.repos.projects.list('ws_1');
    expect(projects).toHaveLength(1);
    expect(projects[0]!.rootPath).toBe(repoRoot);
    expect(ensured.every((e) => e.project.id === projects[0]!.id)).toBe(true);
    expect(ensured.filter((e) => e.createdProject)).toHaveLength(1);
    expect(broadcastedEvents.filter((e) => e.type === 'project.created')).toHaveLength(1);

    const worktrees = await storage.repos.worktrees.listByProject(projects[0]!.id);
    expect(worktrees.map((w) => w.path).sort()).toEqual([linkedWt, repoRoot].sort());

    // 2. Also verify UNIQUE constraint race fallback when transaction throws SQLITE_CONSTRAINT_UNIQUE
    const repo2 = await initTempGitRepo(tmpDir, 'race-repo');
    const resolved2 = await gitWorktree.resolveRepoAndWorktree(repo2);
    expect(resolved2.kind).toBe('git');
    if (resolved2.kind !== 'git') return;

    // Seed project out of band right as transaction runs to simulate an external race
    const origTx = storage.transaction.bind(storage);
    let simulatedOnce = false;
    storage.transaction = (async (fn) => {
      if (!simulatedOnce) {
        simulatedOnce = true;
        await origTx(fn);
        const err = new Error(
          'UNIQUE constraint failed: projects.workspace_id, projects.root_path',
        ) as Error & {
          code: string;
        };
        err.code = 'SQLITE_CONSTRAINT_UNIQUE';
        throw err;
      }
      return origTx(fn);
    }) as typeof storage.transaction;

    const raceRes = await manager.ensureProjectAndWorktree('ws_1', resolved2);
    storage.transaction = origTx;
    expect(raceRes.project.rootPath).toBe(repo2);
    expect(raceRes.createdProject).toBe(false);

    // 3. Launching a Harness Agent inside a subdirectory runs ACP in subdir while Seatbelt covers mounted Worktree
    const subRun = await manager.createHarnessAgent('ws_1', {
      provider: 'codex',
      prompt: 'Inspect core package',
      cwd: subdir,
      harness_name: 'claude-code',
    });
    expect(subRun.agent.createdByActorKind).toBe('harness');
    expect(subRun.agent.createdByActorId).toBe('claude-code');
    expect(subRun.agent.externalCwd).toBe(subdir);
    expect(subRun.run.status).toBe('completed');
    expect(subRun.result.output).toContain('Inspect core package');
    expect(capturedSpawns).toHaveLength(1);
    expect(capturedSpawns[0]!.cwd).toBe(subdir);
    expect(capturedSpawns[0]!.isolationPolicy?.writableWorktreePaths).toEqual([repoRoot]);
  });

  it('confines non-git cwd to externalCwd without creating a Project, runs omitted cwd in scratch dir, and enforces mcpAllowedRoots', async () => {
    const allowedRoot = path.join(tmpDir, 'allowed');
    const nonGitDir = path.join(allowedRoot, 'plain-folder');
    const outsideDir = path.join(tmpDir, 'allowed-evil');
    const symlinkEscape = path.join(allowedRoot, 'escape-link');
    const registeredRepo = await initTempGitRepo(tmpDir, 'existing-registered');
    await fs.promises.mkdir(nonGitDir, { recursive: true });
    await fs.promises.mkdir(outsideDir, { recursive: true });
    await fs.promises.symlink(outsideDir, symlinkEscape);

    // Register an existing Project to prove non-git externalCwd does NOT inherit read-only access to it
    await storage.repos.projects.upsert({
      id: 'proj_existing',
      workspaceId: 'ws_1',
      name: 'existing-registered',
      rootPath: registeredRepo,
      primaryWorktreeId: null,
      defaultBranch: 'main',
      createdAt: new Date().toISOString(),
    });

    await storage.repos.workspaces.upsert(
      makeWorkspace(workspaceRoot, { mcpAllowedRoots: [allowedRoot] }),
    );

    const capturedSpawns: SpawnSessionParams[] = [];
    const driver = createMockDriver({
      id: 'codex',
      onSpawn: (params) => capturedSpawns.push(params),
    });
    const { manager } = buildManager([driver]);

    // 1. Path outside mcpAllowedRoots (prefix trick + symlink escape + missing + file) -> INVALID_CWD
    await expect(
      manager.createHarnessAgent('ws_1', {
        provider: 'codex',
        prompt: 'Should fail',
        cwd: outsideDir,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_CWD', status: 400 });

    await expect(
      manager.createHarnessAgent('ws_1', {
        provider: 'codex',
        prompt: 'Symlink escape',
        cwd: symlinkEscape,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_CWD', status: 400 });

    await expect(
      manager.createHarnessAgent('ws_1', {
        provider: 'codex',
        prompt: 'Missing dir',
        cwd: path.join(allowedRoot, 'does-not-exist'),
      }),
    ).rejects.toMatchObject({ code: 'INVALID_CWD', status: 400 });

    // create_worktree: true on non-git or omitted cwd -> INVALID_CWD
    await expect(
      manager.createHarnessAgent('ws_1', {
        provider: 'codex',
        prompt: 'Bad worktree flag',
        cwd: nonGitDir,
        create_worktree: true,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_CWD', status: 400 });

    await expect(
      manager.createHarnessAgent('ws_1', {
        provider: 'codex',
        prompt: 'Bad worktree omitted',
        create_worktree: true,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_CWD', status: 400 });

    // Verify no Agent was created on failed validations
    expect(await storage.repos.codeSessions.list('ws_1', { status: 'all' })).toHaveLength(0);

    // 2. Valid non-git cwd -> confined strictly to [externalCwd], no new Project, no scratch dir
    const nonGitResult = await manager.createHarnessAgent('ws_1', {
      provider: 'codex',
      prompt: 'Work in plain folder',
      cwd: nonGitDir,
    });
    expect(nonGitResult.run.status).toBe('completed');
    expect(nonGitResult.agent.externalCwd).toBe(nonGitDir);
    expect(nonGitResult.worktreePath).toBeNull();
    expect(nonGitResult.result.worktree_path).toBeUndefined();
    expect(await storage.repos.projects.list('ws_1')).toHaveLength(1); // only pre-existing project
    expect(fs.existsSync(path.join(appInternalRoot, 'agent-scratch', nonGitResult.agent.id))).toBe(
      false,
    );
    expect(capturedSpawns[0]!.cwd).toBe(nonGitDir);
    expect(capturedSpawns[0]!.isolationPolicy?.writableWorktreePaths).toEqual([nonGitDir]);
    expect(capturedSpawns[0]!.isolationPolicy?.readOnlyWorktreePaths).toEqual([]);
    const nonGitSeatbelt = buildSeatbeltProfile(capturedSpawns[0]!.isolationPolicy!);
    expect(nonGitSeatbelt).toContain(`(allow file-read* file-write* (subpath "${nonGitDir}"))`);
    expect(nonGitSeatbelt).not.toContain(registeredRepo);
    expect(nonGitSeatbelt).not.toContain('agent-scratch');

    // 3. Omitted cwd -> runs in agent-scratch/<id>
    const scratchResult = await manager.createHarnessAgent('ws_1', {
      provider: 'codex',
      prompt: 'Research topic',
    });
    const expectedScratchDir = path.join(appInternalRoot, 'agent-scratch', scratchResult.agent.id);
    expect(scratchResult.run.status).toBe('completed');
    expect(scratchResult.agent.externalCwd).toBeNull();
    expect(fs.existsSync(expectedScratchDir)).toBe(true);
    expect(capturedSpawns[1]!.cwd).toBe(expectedScratchDir);
    expect(capturedSpawns[1]!.isolationPolicy?.writableWorktreePaths).toContain(expectedScratchDir);
  });

  it('fails fast with worktree_busy on concurrent writer, creates managed worktree with create_worktree: true, and allows concurrent role: reader', async () => {
    const repoRoot = await initTempGitRepo(tmpDir, 'busy-repo');
    const firstTurnStarted = createDeferred<void>();
    const releaseFirstTurn = createDeferred<void>();
    const capturedSpawns: SpawnSessionParams[] = [];

    const driver = createMockDriver({
      id: 'codex',
      onSpawn: (params) => capturedSpawns.push(params),
      onPrompt: async (text, params, turnId) => {
        if (text.includes('HOLD_WRITER')) {
          firstTurnStarted.resolve();
          await releaseFirstTurn.promise;
        }
        params.onEvent?.({
          type: 'tool.started',
          turnId: turnId ?? 't1',
          callId: 'call_1',
          name: 'read_file',
          input: { path: 'README.md' },
        });
        params.onEvent?.({
          type: 'tool.completed',
          turnId: turnId ?? 't1',
          callId: 'call_1',
          status: 'completed',
          output: 'ok',
        });
        params.onEvent?.({
          type: 'message.delta',
          turnId: turnId ?? 't1',
          delta: `Finished: ${text}`,
        });
        params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't1' });
      },
    });
    const { manager } = buildManager([driver]);

    // 1. Start active writer Agent holding repoRoot worktree
    const writerLaunch = await manager.createHarnessAgent('ws_1', {
      provider: 'codex',
      prompt: 'HOLD_WRITER',
      cwd: repoRoot,
      async: true,
    });
    await firstTurnStarted.promise;
    expect(writerLaunch.run.status).toBe('running');

    // 2. Concurrent writer on same worktree -> fails fast with 409 worktree_busy naming locking_agent_id
    let busyErr: unknown;
    try {
      await manager.createHarnessAgent('ws_1', {
        provider: 'codex',
        prompt: 'Conflicting writer',
        cwd: repoRoot,
      });
    } catch (err) {
      busyErr = err;
    }
    expect(busyErr).toBeInstanceOf(CodeSessionError);
    const codeErr = busyErr as CodeSessionError;
    expect(codeErr.status).toBe(409);
    expect(codeErr.code).toBe('worktree_busy');
    expect(codeErr.extra.locking_agent_id).toBe(writerLaunch.agent.id);
    expect(codeErr.message).toContain('create_worktree: true');
    expect(codeErr.message).toContain('role: "reader"');

    // No orphan session created for failed writer
    const sessionsAfterConflict = await storage.repos.codeSessions.list('ws_1', { status: 'all' });
    expect(sessionsAfterConflict).toHaveLength(1);

    // 3. Concurrent role: 'reader' mounts read-only without conflict!
    const readerResult = await manager.createHarnessAgent('ws_1', {
      provider: 'codex',
      prompt: 'Read-only review',
      cwd: repoRoot,
      role: 'reader',
    });
    expect(readerResult.run.status).toBe('completed');
    expect(readerResult.result.tool_call_count).toBe(1);
    const readerSpawn = capturedSpawns[1]!;
    expect(readerSpawn.isolationPolicy?.writableWorktreePaths).toEqual([]);
    expect(readerSpawn.isolationPolicy?.readOnlyWorktreePaths).toEqual([repoRoot]);

    // Resuming the reader Agent also stays read-only while writer still holds lock
    const readerResumed = await manager.resumeHarnessAgent('ws_1', {
      agent_id: readerResult.agent.id,
      prompt: 'Follow-up read-only check',
    });
    expect(readerResumed.run.status).toBe('completed');

    // 4. create_worktree: true creates a fresh managed Worktree concurrently and returns worktree_path
    const managedResult = await manager.createHarnessAgent('ws_1', {
      provider: 'codex',
      prompt: 'Isolated feature work',
      cwd: repoRoot,
      create_worktree: true,
    });
    expect(managedResult.run.status).toBe('completed');
    expect(managedResult.worktreePath).toBeTruthy();
    expect(managedResult.result.worktree_path).toBe(managedResult.worktreePath);
    expect(managedResult.worktreePath).not.toBe(repoRoot);
    expect(managedResult.worktreePath!.startsWith(path.join(appInternalRoot, 'worktrees'))).toBe(
      true,
    );

    // Release first writer and verify clean completion
    releaseFirstTurn.resolve();
    const waitedWriter = await manager.waitForRun('ws_1', writerLaunch.run.id, 5_000);
    expect(waitedWriter.run.status).toBe('completed');
    expect(waitedWriter.run.toolCallCount).toBe(1);
  });

  it('enforces mcpAllowAutoPolicy for autonomy_policy: "auto" on create and resume', async () => {
    const driver = createMockDriver({ id: 'codex' });
    const { manager } = buildManager([driver]);

    // Disabled by default -> AUTO_POLICY_DISABLED (403)
    await expect(
      manager.createHarnessAgent('ws_1', {
        provider: 'codex',
        prompt: 'Auto task',
        autonomy_policy: 'auto',
      }),
    ).rejects.toMatchObject({ code: 'AUTO_POLICY_DISABLED', status: 403 });

    // Create supervised agent, then attempt resume with auto while disabled -> AUTO_POLICY_DISABLED
    const created = await manager.createHarnessAgent('ws_1', {
      provider: 'codex',
      prompt: 'Supervised task',
    });
    expect(created.agent.autonomyPolicy).toBe('code_default');

    await expect(
      manager.resumeHarnessAgent('ws_1', {
        agent_id: created.agent.id,
        prompt: 'Escalate to auto',
        autonomy_policy: 'auto',
      }),
    ).rejects.toMatchObject({ code: 'AUTO_POLICY_DISABLED', status: 403 });

    // Enable mcpAllowAutoPolicy -> succeeds on both create and resume!
    await storage.repos.workspaces.upsert(
      makeWorkspace(workspaceRoot, { mcpAllowAutoPolicy: true }),
    );
    const autoCreated = await manager.createHarnessAgent('ws_1', {
      provider: 'codex',
      prompt: 'Auto enabled task',
      autonomy_policy: 'auto',
    });
    expect(autoCreated.agent.autonomyPolicy).toBe('code_loose');
    expect(autoCreated.run.status).toBe('completed');

    const autoResumed = await manager.resumeHarnessAgent('ws_1', {
      agent_id: created.agent.id,
      prompt: 'Now escalate',
      autonomy_policy: 'auto',
    });
    expect(autoResumed.agent.autonomyPolicy).toBe('code_loose');
    expect(autoResumed.run.status).toBe('completed');
  });

  it('transitions Run to waiting_approval, returns to running on resolution, auto-denies on timeout, and prevents double-resolution race', async () => {
    const repoRoot = await initTempGitRepo(tmpDir, 'approval-repo');
    const observedDecisions: string[] = [];

    const driver = createMockDriver({
      id: 'codex',
      onPrompt: async (text, params, turnId) => {
        const res = await params.onPermissionRequest?.({
          requestId: `req_${turnId ?? 't1'}`,
          turnId: turnId ?? 't1',
          acpSessionId: 'acp_codex_1',
          category: 'shell',
          title: `Run shell for ${text}`,
          payload: { command: 'npm test' },
          options: [
            { optionId: 'approve_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        });
        observedDecisions.push(res?.decision ?? 'none');
        params.onEvent?.({
          type: 'message.delta',
          turnId: turnId ?? 't1',
          delta: `Decision was: ${res?.decision}`,
        });
        params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't1' });
      },
    });

    // 1. Resolve before timeout -> waiting_approval -> running -> completed
    const { manager: fastResolveManager } = buildManager([driver], {
      resolveApprovalTimeoutMs: () => 5_000,
    });
    const runEvents: AgentRunEvent[] = [];
    const unsub = fastResolveManager.onRunEvent((ev) => runEvents.push(ev));

    const waitingResult = await fastResolveManager.createHarnessAgent('ws_1', {
      provider: 'codex',
      prompt: 'APPROVE_ME',
      cwd: repoRoot,
    });
    expect(waitingResult.run.status).toBe('waiting_approval');
    expect(waitingResult.pendingApproval).toBeTruthy();
    expect(waitingResult.result.pending_approval).toEqual(waitingResult.pendingApproval);
    expect(waitingResult.result.next_action).toContain('Waiting for human approval');

    // Approve via ApprovalGate
    const resolveRes = await approvalGate.resolveApproval(
      waitingResult.pendingApproval!.id,
      'approve_once',
      'human-1',
    );
    expect(resolveRes.status).toBe('ok');

    // Wait for Run to finish
    await waitForCondition(async () => {
      const r = await fastResolveManager.getRun('ws_1', waitingResult.run.id);
      return r?.status === 'completed';
    });
    const finalApprovedRun = await fastResolveManager.getRun('ws_1', waitingResult.run.id);
    expect(finalApprovedRun?.status).toBe('completed');
    expect(finalApprovedRun?.output).toContain('Decision was: approve_once');
    expect(observedDecisions[0]).toBe('approve_once');
    expect(runEvents.map((e) => e.run.status)).toEqual([
      'running',
      'waiting_approval',
      'running',
      'completed',
    ]);
    unsub();

    // 2. Unanswered approval times out -> auto-denies cleanly with 'Timed out waiting for approval'
    const { manager: timeoutManager } = buildManager([driver], {
      resolveApprovalTimeoutMs: () => 80,
    });
    const timeoutEvents: AgentRunEvent[] = [];
    timeoutManager.onRunEvent((ev) => timeoutEvents.push(ev));

    const timedOutLaunch = await timeoutManager.createHarnessAgent('ws_1', {
      provider: 'codex',
      prompt: 'TIMEOUT_ME',
      cwd: repoRoot,
      create_worktree: true,
    });
    expect(timedOutLaunch.run.status).toBe('waiting_approval');
    const pendingId = timedOutLaunch.pendingApproval!.id;

    await waitForCondition(async () => {
      const r = await timeoutManager.getRun('ws_1', timedOutLaunch.run.id);
      return r?.status === 'completed';
    });

    const expiredApproval = await storage.repos.approvals.getById(pendingId);
    expect(expiredApproval?.status).toBe('expired');
    expect(expiredApproval?.resolutionNote).toBe('Timed out waiting for approval');
    expect(observedDecisions[1]).toBe('deny');

    // Late human resolution after timeout returns already_resolved (no double transition!)
    const lateResolve = await approvalGate.resolveApproval(pendingId, 'approve_once', 'human-1');
    expect(lateResolve.status).toBe('already_resolved');
    expect(timeoutEvents.map((e) => e.run.status)).toEqual([
      'running',
      'waiting_approval',
      'running',
      'completed',
    ]);

    // 3. Concurrent resolveApproval vs timeout expiration resolves atomically once
    const waitStateTransitions: string[] = [];
    const raceDecisionPromise = approvalGate.requestCodeSessionPermission({
      workspaceId: 'ws_1',
      codeSessionId: timedOutLaunch.agent.id,
      title: 'Race check',
      autonomyPolicy: 'code_default',
      category: 'shell',
      payload: { command: 'npm test' },
      cwd: repoRoot,
      defaultBranchesByWorktree: new Map([[repoRoot, 'main']]),
      currentBranchesByWorktree: new Map([[repoRoot, 'main']]),
      writableWorktreePaths: [repoRoot],
      readOnlyWorktreePaths: [],
      approvalTimeoutMs: 40,
      onWaitStateChange: (state) => {
        waitStateTransitions.push(state);
      },
    });
    await waitForCondition(async () => {
      const list = await storage.repos.approvals.list('ws_1', {
        status: 'pending',
        codeSessionId: timedOutLaunch.agent.id,
      });
      return list.length > 0;
    });
    const pendingList = await storage.repos.approvals.list('ws_1', {
      status: 'pending',
      codeSessionId: timedOutLaunch.agent.id,
    });
    const raceApprovalId = pendingList[0]!.id;

    // Trigger two simultaneous resolveApproval calls alongside the 40ms timer
    const [r1, r2] = await Promise.all([
      approvalGate.resolveApproval(raceApprovalId, 'approve_once', 'human-1'),
      approvalGate.resolveApproval(raceApprovalId, 'deny', 'human-2'),
    ]);
    const decision = await raceDecisionPromise;
    await new Promise((r) => setTimeout(r, 70));

    const okCount = [r1, r2].filter((r) => r.status === 'ok').length;
    expect(okCount).toBe(1);
    expect(decision).toBe('approve_once');
    // Exactly one waiting_approval and one running transition (timer never double-fired!)
    expect(waitStateTransitions).toEqual(['waiting_approval', 'running']);
  });

  it('supports sync timeout fallback, waitForRun progress & AbortSignal cleanup, agent_busy, AGENT_ARCHIVED, cancelRun, and UI Stop/Archive cancellation', async () => {
    const turnDeferreds: Array<Deferred<void>> = [];
    const driver = createMockDriver({
      id: 'codex',
      onPrompt: async (text, params, turnId, cancelSignal) => {
        if (text.includes('HOLD')) {
          const def = createDeferred<void>();
          turnDeferreds.push(def);
          cancelSignal.onCancel(() => def.resolve());
          await def.promise;
          if (cancelSignal.cancelled) {
            params.onEvent?.({
              type: 'turn.interrupted',
              turnId: turnId ?? 't1',
              reason: 'cancelled',
            });
            return;
          }
        }
        params.onEvent?.({
          type: 'message.delta',
          turnId: turnId ?? 't1',
          delta: `Done: ${text}`,
        });
        params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't1' });
      },
    });
    const { manager, orchestrator } = buildManager([driver], { progressIntervalMs: 30 });

    // 1. Sync timeout fallback does NOT cancel the Run
    const timedOutWait = await manager.createHarnessAgent('ws_1', {
      provider: 'codex',
      prompt: 'HOLD_SYNC_FALLBACK',
      timeout_seconds: 1,
    });
    expect(timedOutWait.run.status).toBe('running');
    expect(timedOutWait.result.resource_uri).toBe(`singularity://runs/${timedOutWait.run.id}`);
    expect(timedOutWait.result.next_action).toContain('get_run');

    // Overlapping resume_agent while active -> agent_busy (409)
    await expect(
      manager.resumeHarnessAgent('ws_1', {
        agent_id: timedOutWait.agent.id,
        prompt: 'Overlap',
      }),
    ).rejects.toMatchObject({ code: 'agent_busy', status: 409 });

    // waitForRun with onProgress + AbortSignal cleans up listener without cancelling Run
    const progressTicks: number[] = [];
    const abortCtrl = new AbortController();
    const waitPromise = manager.waitForRun(
      'ws_1',
      timedOutWait.run.id,
      5_000,
      abortCtrl.signal,
      ({ elapsedSec }) => {
        progressTicks.push(elapsedSec);
      },
      { progressIntervalMs: 25 },
    );
    await new Promise((r) => setTimeout(r, 80));
    expect(progressTicks.length).toBeGreaterThanOrEqual(1);
    abortCtrl.abort();
    const abortedRes = await waitPromise;
    expect(abortedRes.run.status).toBe('running');
    expect(manager.activeListenerCount).toBe(0);

    // Run is still alive and settles when released
    turnDeferreds[0]!.resolve();
    const settled = await manager.waitForRun('ws_1', timedOutWait.run.id, 5_000);
    expect(settled.run.status).toBe('completed');
    expect(settled.run.output).toBe('Done: HOLD_SYNC_FALLBACK');

    // 2. cancelRun cancels active Run and is idempotent on terminal Run
    const toCancel = await manager.resumeHarnessAgent('ws_1', {
      agent_id: timedOutWait.agent.id,
      prompt: 'HOLD_CANCEL_ME',
      async: true,
    });
    await waitForCondition(() => turnDeferreds.length >= 2);
    const cancelOut = await manager.cancelRun('ws_1', toCancel.run.id);
    expect(cancelOut).toEqual({ run_id: toCancel.run.id, status: 'cancelled' });
    const cancelAgain = await manager.cancelRun('ws_1', toCancel.run.id);
    expect(cancelAgain).toEqual({ run_id: toCancel.run.id, status: 'cancelled' });

    // 3. Human UI Stop cancels active Harness Run and notifies subscribers
    const events: AgentRunEvent[] = [];
    const unsub = manager.subscribe((e) => events.push(e));
    const uiStopRun = await manager.resumeHarnessAgent('ws_1', {
      agent_id: timedOutWait.agent.id,
      prompt: 'HOLD_UI_STOP',
      async: true,
    });
    await waitForCondition(() => turnDeferreds.length >= 3);
    await orchestrator.stopTurn('ws_1', timedOutWait.agent.id);
    const stoppedRun = await manager.getRun('ws_1', uiStopRun.run.id);
    expect(stoppedRun?.status).toBe('cancelled');
    expect(events.some((e) => e.run.id === uiStopRun.run.id && e.run.status === 'cancelled')).toBe(
      true,
    );

    // 4. Human UI Archive cancels active Harness Run, and resuming archived Agent rejects with AGENT_ARCHIVED
    const uiArchiveRun = await manager.resumeHarnessAgent('ws_1', {
      agent_id: timedOutWait.agent.id,
      prompt: 'HOLD_UI_ARCHIVE',
      async: true,
    });
    await waitForCondition(() => turnDeferreds.length >= 4);
    await orchestrator.archiveCodeSession('ws_1', timedOutWait.agent.id);
    const archivedRun = await manager.getRun('ws_1', uiArchiveRun.run.id);
    expect(archivedRun?.status).toBe('cancelled');
    unsub();

    await expect(
      manager.resumeHarnessAgent('ws_1', {
        agent_id: timedOutWait.agent.id,
        prompt: 'Resume archived',
      }),
    ).rejects.toMatchObject({ code: 'AGENT_ARCHIVED', status: 409 });
  });

  it('listProviders strictly redacts commandOverride/args/envSecretRefs/secrets and resolveProviderProfile handles ID, name, unique driver, ambiguous, and not found', async () => {
    await storage.repos.providerProfiles.upsert(
      makeProfile({
        id: 'prof_claude_1',
        driverId: 'claude',
        name: 'Claude Work',
        commandOverride: '/private/claude-bin',
        args: ['--token=secret-claude-token'],
        envSecretRefs: { ANTHROPIC_API_KEY: 'sec_anthropic' },
      }),
    );
    await storage.repos.providerProfiles.upsert(
      makeProfile({
        id: 'prof_claude_2',
        driverId: 'claude',
        name: 'Claude Personal',
      }),
    );

    const { manager } = buildManager([
      createMockDriver({ id: 'codex', installed: true }),
      createMockDriver({ id: 'claude', installed: false }),
    ]);

    const providers = await manager.listProviders('ws_1');
    expect(providers).toHaveLength(3);
    const serialized = JSON.stringify(providers);
    expect(serialized).not.toContain('commandOverride');
    expect(serialized).not.toContain('envSecretRefs');
    expect(serialized).not.toContain('sk-super-secret-arg');
    expect(serialized).not.toContain('secret-claude-token');
    expect(serialized).not.toContain('secret_openai_key');
    expect(serialized).not.toContain('sec_anthropic');
    expect(serialized).not.toContain('/opt/secret/bin');
    expect(serialized).not.toContain('/private/claude-bin');

    const codexSummary = providers.find((p) => p.id === 'prof_codex')!;
    expect(codexSummary).toMatchObject({
      id: 'prof_codex',
      name: 'Codex Primary',
      driver_id: 'codex',
      available: true,
      auth_status: 'authenticated',
      default_model: 'gpt-5-codex',
      default_effort: 'high',
    });
    expect(Object.keys(codexSummary).sort()).toEqual([
      'auth_status',
      'available',
      'catalog',
      'default_effort',
      'default_model',
      'driver_id',
      'id',
      'name',
    ]);

    // Resolution order: exact ID -> case-insensitive name -> unique driverId
    expect((await manager.resolveProviderProfile('ws_1', 'prof_claude_2')).id).toBe(
      'prof_claude_2',
    );
    expect((await manager.resolveProviderProfile('ws_1', 'claude work')).id).toBe('prof_claude_1');
    expect((await manager.resolveProviderProfile('ws_1', 'codex')).id).toBe('prof_codex');

    // Ambiguous driverId -> PROVIDER_AMBIGUOUS with matching_provider_ids
    let ambigErr: unknown;
    try {
      await manager.resolveProviderProfile('ws_1', 'claude');
    } catch (err) {
      ambigErr = err;
    }
    expect(ambigErr).toBeInstanceOf(CodeSessionError);
    expect((ambigErr as CodeSessionError).code).toBe('PROVIDER_AMBIGUOUS');
    expect((ambigErr as CodeSessionError).extra.matching_provider_ids).toEqual([
      'prof_claude_1',
      'prof_claude_2',
    ]);

    // Unknown -> PROVIDER_NOT_FOUND
    await expect(manager.resolveProviderProfile('ws_1', 'nonexistent')).rejects.toMatchObject({
      code: 'PROVIDER_NOT_FOUND',
      status: 404,
    });
  });

  it('runBootCrashRecovery marks running and waiting_approval agent_runs as interrupted (daemon_restarted)', async () => {
    const now = new Date().toISOString();
    await storage.repos.codeSessions.upsert({
      id: 'cs_boot',
      workspaceId: 'ws_1',
      parentCodeSessionId: null,
      title: 'Boot Agent',
      slug: 'boot-agent',
      lifecycle: 'collaborative',
      providerProfileId: 'prof_codex',
      model: null,
      effort: null,
      autonomyPolicy: 'code_default',
      codeMode: 'unsupported',
      status: 'active',
      briefJson: null,
      linkedConversationId: null,
      linkedBotId: null,
      createdByActorKind: 'harness',
      createdByActorId: 'claude-code',
      externalCwd: null,
      createdAt: now,
      updatedAt: now,
    });

    const mkRun = (id: string, status: AgentRun['status']): AgentRun => ({
      id,
      workspaceId: 'ws_1',
      codeSessionId: 'cs_boot',
      turnId: `turn_${id}`,
      initiatorKind: 'harness',
      initiatorId: 'claude-code',
      status,
      output: null,
      stopReason: null,
      error: null,
      durationMs: 0,
      toolCallCount: 0,
      startedAt: now,
      completedAt: status === 'completed' ? now : null,
      updatedAt: now,
    });

    await storage.repos.agentRuns.create(mkRun('run_running', 'running'));
    await storage.repos.agentRuns.create(mkRun('run_waiting', 'waiting_approval'));
    await storage.repos.agentRuns.create(mkRun('run_done', 'completed'));

    const summary = await runBootCrashRecovery({ storage, workspaceId: 'ws_1' });
    expect(summary.interruptedAgentRuns).toBe(2);

    const r1 = await storage.repos.agentRuns.getById('run_running');
    const r2 = await storage.repos.agentRuns.getById('run_waiting');
    const r3 = await storage.repos.agentRuns.getById('run_done');
    expect(r1?.status).toBe('interrupted');
    expect(r1?.error).toBe('daemon_restarted');
    expect(r1?.completedAt).toBeTruthy();
    expect(r2?.status).toBe('interrupted');
    expect(r2?.error).toBe('daemon_restarted');
    expect(r2?.completedAt).toBeTruthy();
    expect(r3?.status).toBe('completed');

    const audits = await storage.repos.auditLogs.listRecent('ws_1');
    expect(audits[0]?.action).toBe('daemon.boot_recovery');
    expect(audits[0]?.detail.interruptedAgentRuns).toBe(2);
  });

  it('serves REST endpoints: ?origin= filter, GET /code-sessions/:id/runs, GET /system/mcp-config (redacted), and bearer-only POST /auth/bootstrap-code', async () => {
    const repoRoot = await initTempGitRepo(tmpDir, 'rest-repo');
    const tokenPath = path.join(appInternalRoot, 'daemon.token');
    const token = ensureLocalDaemonToken(tokenPath);
    const runtime = createRuntime([createMockDriver({ id: 'codex' })]);

    runningDaemon = await startDaemonServer({
      host: '127.0.0.1',
      port: 0,
      startWebhookListener: false,
      startMemoryGardener: false,
      storage,
      auth: new LocalTokenAuthStrategy(token, 'ws_1'),
      runtime,
      isolator: new NoopIsolator(),
      secretStore: new InMemorySecretStore(),
      appInternalRoot,
      webDir: null,
    });

    const bearerHeaders = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    // 1. Seed a human Agent and a Harness Agent (with 2 runs)
    const humanRes = await fetch(`${runningDaemon.url}/api/v1/code-sessions`, {
      method: 'POST',
      headers: bearerHeaders,
      body: JSON.stringify({ prompt: 'Human task', providerProfileId: 'prof_codex' }),
    });
    expect(humanRes.status).toBe(201);
    const humanCreated = (await humanRes.json()) as { codeSession: { id: string } };

    const harness1 = await runningDaemon.agentRunManager.createHarnessAgent('ws_1', {
      provider: 'codex',
      prompt: 'Harness run 1',
      cwd: repoRoot,
      harness_name: 'cursor',
    });
    const harness2 = await runningDaemon.agentRunManager.resumeHarnessAgent('ws_1', {
      agent_id: harness1.agent.id,
      prompt: 'Harness run 2',
    });
    expect(harness1.run.status).toBe('completed');
    expect(harness2.run.status).toBe('completed');

    // listHarnessAgents filter check
    const listedAgents = await runningDaemon.agentRunManager.listHarnessAgents('ws_1', {
      harness_name: 'cursor',
      cwd: repoRoot,
      provider: 'codex',
    });
    expect(listedAgents).toHaveLength(1);
    expect(listedAgents[0]!.id).toBe(harness1.agent.id);
    expect(listedAgents[0]!.harness_name).toBe('cursor');
    expect(listedAgents[0]!.dashboard_url).toBe(
      `${runningDaemon.url}/?agent=${encodeURIComponent(harness1.agent.id)}`,
    );

    // 2. GET /api/v1/code-sessions?origin=all|human|harness
    const allRes = await fetch(`${runningDaemon.url}/api/v1/code-sessions?origin=all`, {
      headers: bearerHeaders,
    });
    expect(allRes.status).toBe(200);
    const allBody = (await allRes.json()) as { codeSessions: CodeSessionSummary[] };
    expect(allBody.codeSessions).toHaveLength(2);

    const harnessOnlyRes = await fetch(`${runningDaemon.url}/api/v1/code-sessions?origin=harness`, {
      headers: bearerHeaders,
    });
    expect(harnessOnlyRes.status).toBe(200);
    const harnessOnlyBody = (await harnessOnlyRes.json()) as {
      codeSessions: CodeSessionSummary[];
    };
    expect(harnessOnlyBody.codeSessions.map((s) => s.id)).toEqual([harness1.agent.id]);
    expect(harnessOnlyBody.codeSessions[0]!.createdByActorKind).toBe('harness');
    expect(harnessOnlyBody.codeSessions[0]!.createdByActorId).toBe('cursor');

    const humanOnlyRes = await fetch(`${runningDaemon.url}/api/v1/code-sessions?origin=human`, {
      headers: bearerHeaders,
    });
    expect(humanOnlyRes.status).toBe(200);
    const humanOnlyBody = (await humanOnlyRes.json()) as { codeSessions: CodeSessionSummary[] };
    expect(humanOnlyBody.codeSessions.map((s) => s.id)).toEqual([humanCreated.codeSession.id]);

    // Seed a bot-created session directly to verify ?origin=bot filtering
    const nowIso = new Date().toISOString();
    await storage.repos.codeSessions.upsert({
      id: 'cs_bot_origin',
      workspaceId: 'ws_1',
      parentCodeSessionId: null,
      title: 'Bot Origin Agent',
      slug: 'bot-origin-agent',
      lifecycle: 'collaborative',
      providerProfileId: 'prof_codex',
      model: null,
      effort: null,
      autonomyPolicy: 'code_default',
      codeMode: 'unsupported',
      status: 'active',
      briefJson: null,
      linkedConversationId: null,
      linkedBotId: null,
      createdByActorKind: 'bot',
      createdByActorId: 'bot_1',
      externalCwd: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    const botOnlyRes = await fetch(`${runningDaemon.url}/api/v1/code-sessions?origin=bot`, {
      headers: bearerHeaders,
    });
    expect(botOnlyRes.status).toBe(200);
    const botOnlyBody = (await botOnlyRes.json()) as { codeSessions: CodeSessionSummary[] };
    expect(botOnlyBody.codeSessions.map((s) => s.id)).toEqual(['cs_bot_origin']);

    // 3. GET /api/v1/code-sessions/:id/runs (newest-first, 404 on unknown)
    const runsRes = await fetch(
      `${runningDaemon.url}/api/v1/code-sessions/${harness1.agent.id}/runs`,
      { headers: bearerHeaders },
    );
    expect(runsRes.status).toBe(200);
    const runsBody = (await runsRes.json()) as ListAgentRunsResponse;
    expect(runsBody.runs.map((r) => r.id)).toEqual([harness2.run.id, harness1.run.id]);

    const missingRunsRes = await fetch(
      `${runningDaemon.url}/api/v1/code-sessions/cs_missing/runs`,
      { headers: bearerHeaders },
    );
    expect(missingRunsRes.status).toBe(404);

    // 4. GET /api/v1/system/mcp-config — NEVER returns raw daemon.token
    const mcpCfgRes = await fetch(`${runningDaemon.url}/api/v1/system/mcp-config`, {
      headers: bearerHeaders,
    });
    expect(mcpCfgRes.status).toBe(200);
    const mcpCfgText = await mcpCfgRes.text();
    expect(mcpCfgText).not.toContain(token);
    const mcpCfg = JSON.parse(mcpCfgText) as McpConfigSnippetResponse;
    expect(mcpCfg.daemonUrl).toBe(runningDaemon.url);
    expect(mcpCfg.mcpUrl).toBe(`${runningDaemon.url}/mcp`);
    expect(mcpCfg.stdioCommand).toBe('singularity stdio');
    expect(mcpCfg.snippets.claudeDesktop).toContain('"stdio"');
    expect(mcpCfg.snippets.cursor).toContain('"stdio"');
    expect(mcpCfg.snippets.codex).toContain('[mcp_servers.singularity]');
    expect(mcpCfg.snippets.streamableHttp).toContain(mcpCfg.mcpUrl);
    expect(mcpCfg.snippets.streamableHttp).toContain('<token from ~/.singularity/daemon.token>');

    // Non-human actor rejected on /system/mcp-config with 403
    const nonHumanApp = new Hono<DaemonAppEnv>();
    nonHumanApp.use('*', async (c, next) => {
      c.set('requestContext', {
        actor: { kind: 'bot' as unknown as 'human', id: 'bot_1' },
        workspaceId: 'ws_1',
        scopes: ['*'],
        authMode: 'bearer',
      });
      await next();
    });
    nonHumanApp.route(
      '/system',
      createSystemRoutes({
        storage,
        version: '0.1.0',
        startedAt: Date.now(),
        daemonUrl: runningDaemon.url,
      }),
    );
    const forbiddenMcpCfg = await nonHumanApp.request('/system/mcp-config');
    expect(forbiddenMcpCfg.status).toBe(403);

    // 5. POST /api/v1/auth/bootstrap-code — bearer-only, mints single-use code exchangeable for session cookie
    const unauthBootstrap = await fetch(`${runningDaemon.url}/api/v1/auth/bootstrap-code`, {
      method: 'POST',
    });
    expect(unauthBootstrap.status).toBe(401);

    const bootstrapRes = await fetch(`${runningDaemon.url}/api/v1/auth/bootstrap-code`, {
      method: 'POST',
      headers: bearerHeaders,
    });
    expect(bootstrapRes.status).toBe(200);
    const bootstrapBody = (await bootstrapRes.json()) as { code: string; expiresInMs: number };
    expect(bootstrapBody.code).toMatch(/^bstrap_/);
    expect(bootstrapBody.expiresInMs).toBe(300_000);

    // Exchange single-use code for a browser session cookie
    const exchangeRes = await fetch(`${runningDaemon.url}/api/v1/auth/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: bootstrapBody.code }),
    });
    expect(exchangeRes.status).toBe(200);
    const setCookie = exchangeRes.headers.get('set-cookie');
    expect(setCookie).toContain('singularity_session=');
    const cookiePair = setCookie!.split(';')[0]!;

    // Reusing the same bootstrap code fails with 401
    const replayRes = await fetch(`${runningDaemon.url}/api/v1/auth/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: bootstrapBody.code }),
    });
    expect(replayRes.status).toBe(401);

    // Calling POST /api/v1/auth/bootstrap-code with cookie auth is rejected with 403 (bearer-only!)
    const cookieBootstrapRes = await fetch(`${runningDaemon.url}/api/v1/auth/bootstrap-code`, {
      method: 'POST',
      headers: {
        Cookie: cookiePair,
        Origin: runningDaemon.url,
        'Sec-Fetch-Site': 'same-origin',
      },
    });
    expect(cookieBootstrapRes.status).toBe(403);
  });

  it('hard-denies dangerous/internal/sensitive/ancestor cwds even when mcpAllowedRoots is empty or broad (BLOCKER-1)', async () => {
    const home = os.homedir();
    const internalSubdir = path.join(appInternalRoot, 'sub');
    const workspaceBotsDir = path.join(workspaceRoot, 'bots', 'alpha');
    const allowedDir = path.join(tmpDir, 'allowed-dir');
    const escapeSymlink = path.join(allowedDir, 'link-internal');
    await fs.promises.mkdir(internalSubdir, { recursive: true });
    await fs.promises.mkdir(workspaceBotsDir, { recursive: true });
    await fs.promises.mkdir(allowedDir, { recursive: true });
    await fs.promises.symlink(appInternalRoot, escapeSymlink);

    const driver = createMockDriver({ id: 'codex' });
    const { manager } = buildManager([driver]);

    const dangerousCwds = [
      '/',
      '~',
      home,
      path.join(home, '.singularity'),
      path.join(home, '.ssh'),
      path.join(home, '.aws'),
      path.join(home, '.gnupg'),
      path.join(home, '.docker'),
      appInternalRoot,
      internalSubdir,
      workspaceRoot,
      workspaceBotsDir,
      tmpDir, // ancestor of both appInternalRoot and workspaceRoot
      escapeSymlink,
    ];

    // With mcpAllowedRoots: [] (default), every dangerous root MUST reject with INVALID_CWD
    for (const badCwd of dangerousCwds) {
      await expect(
        manager.createHarnessAgent('ws_1', {
          provider: 'codex',
          prompt: 'Should reject dangerous cwd',
          cwd: badCwd,
        }),
        `empty mcpAllowedRoots: ${badCwd}`,
      ).rejects.toMatchObject({ code: 'INVALID_CWD', status: 400 });
    }

    // Even if mcpAllowedRoots is misconfigured to ['/'] or [home], dangerous roots STILL reject
    await storage.repos.workspaces.upsert(
      makeWorkspace(workspaceRoot, { mcpAllowedRoots: ['/', home, allowedDir] }),
    );
    for (const badCwd of ['/', '~', path.join(home, '.ssh'), appInternalRoot, escapeSymlink]) {
      await expect(
        manager.createHarnessAgent('ws_1', {
          provider: 'codex',
          prompt: 'Should reject despite broad mcpAllowedRoots',
          cwd: badCwd,
        }),
        `broad mcpAllowedRoots: ${badCwd}`,
      ).rejects.toMatchObject({ code: 'INVALID_CWD', status: 400 });
    }

    expect(await storage.repos.codeSessions.list('ws_1', { status: 'all' })).toHaveLength(0);
  });

  it('preserves unspecified settings and nested sessionRotation on partial PATCH /api/v1/system/settings and clamps code_loose default when mcpAllowAutoPolicy is false (BLOCKER-2, BLOCKER-4)', async () => {
    const tokenPath = path.join(appInternalRoot, 'daemon.token');
    const token = ensureLocalDaemonToken(tokenPath);
    const runtime = createRuntime([createMockDriver({ id: 'codex' })]);

    runningDaemon = await startDaemonServer({
      host: '127.0.0.1',
      port: 0,
      startWebhookListener: false,
      startMemoryGardener: false,
      storage,
      auth: new LocalTokenAuthStrategy(token, 'ws_1'),
      runtime,
      isolator: new NoopIsolator(),
      secretStore: new InMemorySecretStore(),
      appInternalRoot,
      webDir: null,
    });

    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    // 1. Save full custom settings including MCP and nested sessionRotation
    const initialPatchRes = await fetch(`${runningDaemon.url}/api/v1/system/settings`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        settings: {
          mcpAllowedRoots: ['/allowed'],
          mcpAllowAutoPolicy: true,
          mcpDefaultAutonomyPolicy: 'code_loose',
          tunnelProvider: 'cloudflare',
          webhookPort: 43025,
          sessionRotation: {
            idleRotateHours: 12,
            maxTurnsPerSession: 80,
            distillMinTurns: 6,
            handoffTailMessages: 8,
          },
        },
      }),
    });
    expect(initialPatchRes.status).toBe(200);
    const initialWs = (await initialPatchRes.json()) as Workspace;
    expect(initialWs.settings.mcpAllowedRoots).toEqual(['/allowed']);
    expect(initialWs.settings.mcpAllowAutoPolicy).toBe(true);
    expect(initialWs.settings.mcpDefaultAutonomyPolicy).toBe('code_loose');
    expect(initialWs.settings.tunnelProvider).toBe('cloudflare');
    expect(initialWs.settings.webhookPort).toBe(43025);
    expect(initialWs.settings.sessionRotation).toEqual({
      idleRotateHours: 12,
      maxTurnsPerSession: 80,
      distillMinTurns: 6,
      handoffTailMessages: 8,
    });

    // 2. Partial PATCH updating ONLY codeSpawnPause preserves all unspecified fields
    const partialRes = await fetch(`${runningDaemon.url}/api/v1/system/settings`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        settings: {
          codeSpawnPause: 15,
        },
      }),
    });
    expect(partialRes.status).toBe(200);
    const partialWs = (await partialRes.json()) as Workspace;
    expect(partialWs.settings.codeSpawnPause).toBe(15);
    expect(partialWs.settings.mcpAllowedRoots).toEqual(['/allowed']);
    expect(partialWs.settings.mcpAllowAutoPolicy).toBe(true);
    expect(partialWs.settings.mcpDefaultAutonomyPolicy).toBe('code_loose');
    expect(partialWs.settings.tunnelProvider).toBe('cloudflare');
    expect(partialWs.settings.webhookPort).toBe(43025);
    expect(partialWs.settings.sessionRotation).toEqual({
      idleRotateHours: 12,
      maxTurnsPerSession: 80,
      distillMinTurns: 6,
      handoffTailMessages: 8,
    });

    // 3. Partial nested PATCH on sessionRotation preserves sibling rotation keys and top-level settings
    const partialRotRes = await fetch(`${runningDaemon.url}/api/v1/system/settings`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        settings: {
          sessionRotation: {
            idleRotateHours: 48,
          },
        },
      }),
    });
    expect(partialRotRes.status).toBe(200);
    const partialRotWs = (await partialRotRes.json()) as Workspace;
    expect(partialRotWs.settings.sessionRotation).toEqual({
      idleRotateHours: 48,
      maxTurnsPerSession: 80,
      distillMinTurns: 6,
      handoffTailMessages: 8,
    });
    expect(partialRotWs.settings.mcpAllowedRoots).toEqual(['/allowed']);
    expect(partialRotWs.settings.tunnelProvider).toBe('cloudflare');

    // 4. Disabling mcpAllowAutoPolicy clamps mcpDefaultAutonomyPolicy back to code_default
    const disableAutoRes = await fetch(`${runningDaemon.url}/api/v1/system/settings`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        settings: {
          mcpAllowAutoPolicy: false,
        },
      }),
    });
    expect(disableAutoRes.status).toBe(200);
    const disabledAutoWs = (await disableAutoRes.json()) as Workspace;
    expect(disabledAutoWs.settings.mcpAllowAutoPolicy).toBe(false);
    expect(disabledAutoWs.settings.mcpDefaultAutonomyPolicy).toBe('code_default');

    // 5. Directly requesting mcpDefaultAutonomyPolicy: 'code_loose' while mcpAllowAutoPolicy is false is clamped
    const tryLooseRes = await fetch(`${runningDaemon.url}/api/v1/system/settings`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        settings: {
          mcpAllowAutoPolicy: false,
          mcpDefaultAutonomyPolicy: 'code_loose',
        },
      }),
    });
    expect(tryLooseRes.status).toBe(200);
    const clampedWs = (await tryLooseRes.json()) as Workspace;
    expect(clampedWs.settings.mcpAllowAutoPolicy).toBe(false);
    expect(clampedWs.settings.mcpDefaultAutonomyPolicy).toBe('code_default');
  });

  it('never spawns code_loose when mcpAllowAutoPolicy is false and blocks resuming existing code_loose Agents unless downgrading to supervised (BLOCKER-4)', async () => {
    const driver = createMockDriver({ id: 'codex' });
    const { manager } = buildManager([driver]);

    // Seed an inconsistent workspace row directly (mcpAllowAutoPolicy: false, mcpDefaultAutonomyPolicy: 'code_loose')
    await storage.repos.workspaces.upsert(
      makeWorkspace(workspaceRoot, {
        mcpAllowAutoPolicy: false,
        mcpDefaultAutonomyPolicy: 'code_loose',
      }),
    );

    // Omitting autonomy_policy MUST clamp to code_default, NEVER code_loose
    const createdDefault = await manager.createHarnessAgent('ws_1', {
      provider: 'codex',
      prompt: 'Default policy check',
    });
    expect(createdDefault.agent.autonomyPolicy).toBe('code_default');

    // Create a code_loose Agent while mcpAllowAutoPolicy is enabled
    await storage.repos.workspaces.upsert(
      makeWorkspace(workspaceRoot, {
        mcpAllowAutoPolicy: true,
        mcpDefaultAutonomyPolicy: 'code_loose',
      }),
    );
    const autoAgent = await manager.createHarnessAgent('ws_1', {
      provider: 'codex',
      prompt: 'Spawn while auto enabled',
    });
    expect(autoAgent.agent.autonomyPolicy).toBe('code_loose');

    // Now disable mcpAllowAutoPolicy
    await storage.repos.workspaces.upsert(
      makeWorkspace(workspaceRoot, {
        mcpAllowAutoPolicy: false,
        mcpDefaultAutonomyPolicy: 'code_default',
      }),
    );

    // Resuming the existing code_loose Agent with omitted OR 'auto' policy rejects with 403 AUTO_POLICY_DISABLED
    await expect(
      manager.resumeHarnessAgent('ws_1', {
        agent_id: autoAgent.agent.id,
        prompt: 'Resume without policy override',
      }),
    ).rejects.toMatchObject({ code: 'AUTO_POLICY_DISABLED', status: 403 });

    await expect(
      manager.resumeHarnessAgent('ws_1', {
        agent_id: autoAgent.agent.id,
        prompt: 'Resume with auto',
        autonomy_policy: 'auto',
      }),
    ).rejects.toMatchObject({ code: 'AUTO_POLICY_DISABLED', status: 403 });

    // Explicitly passing autonomy_policy: 'supervised' succeeds and downgrades the Agent to code_default
    const downgraded = await manager.resumeHarnessAgent('ws_1', {
      agent_id: autoAgent.agent.id,
      prompt: 'Downgrade to supervised',
      autonomy_policy: 'supervised',
    });
    expect(downgraded.run.status).toBe('completed');
    expect(downgraded.agent.autonomyPolicy).toBe('code_default');
    const persisted = await storage.repos.codeSessions.getById(autoAgent.agent.id);
    expect(persisted?.autonomyPolicy).toBe('code_default');
  });

  it('persists readOnly across simulated daemon restarts and isolates non-git role: reader externalCwd as read-only (MAJOR-1)', async () => {
    const repoRoot = await initTempGitRepo(tmpDir, 'readonly-restart-repo');
    const nonGitDir = path.join(tmpDir, 'non-git-ro-dir');
    await fs.promises.mkdir(nonGitDir, { recursive: true });
    await fs.promises.writeFile(path.join(nonGitDir, 'notes.txt'), 'hello\n', 'utf8');

    const capturedSpawns: SpawnSessionParams[] = [];
    const observedWriteDecisions: string[] = [];
    const driver = createMockDriver({
      id: 'codex',
      onSpawn: (params) => capturedSpawns.push(params),
      onPrompt: async (text, params, turnId) => {
        if (text.includes('TRY_WRITE')) {
          const decision = await params.onPermissionRequest?.({
            requestId: `req_${turnId ?? 't1'}`,
            turnId: turnId ?? 't1',
            acpSessionId: 'acp_codex_1',
            category: 'file_write',
            title: 'Write inside read-only non-git dir',
            payload: { path: path.join(nonGitDir, 'notes.txt') },
            options: [
              { optionId: 'approve_once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
            ],
          });
          observedWriteDecisions.push(decision?.decision ?? 'none');
        }
        params.onEvent?.({
          type: 'message.delta',
          turnId: turnId ?? 't1',
          delta: `Done: ${text}`,
        });
        params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't1' });
      },
    });

    const { manager: firstManager } = buildManager([driver]);

    // 1. Git repo reader Agent persists readOnly: true
    const gitReader = await firstManager.createHarnessAgent('ws_1', {
      provider: 'codex',
      prompt: 'Initial git read',
      cwd: repoRoot,
      role: 'reader',
    });
    expect(gitReader.agent.readOnly).toBe(true);
    expect((await storage.repos.codeSessions.getById(gitReader.agent.id))?.readOnly).toBe(true);
    expect(capturedSpawns[0]!.isolationPolicy?.writableWorktreePaths).toEqual([]);
    expect(capturedSpawns[0]!.isolationPolicy?.readOnlyWorktreePaths).toEqual([repoRoot]);

    // 2. Non-git reader Agent isolates externalCwd strictly as read-only in Seatbelt & ApprovalGate
    const nonGitReader = await firstManager.createHarnessAgent('ws_1', {
      provider: 'codex',
      prompt: 'TRY_WRITE in non-git reader',
      cwd: nonGitDir,
      role: 'reader',
      async: true,
    });
    expect(nonGitReader.agent.readOnly).toBe(true);

    // Because externalCwd is read-only, file_write is NOT auto-allowed -> waits for human approval!
    await waitForCondition(async () => {
      const r = await firstManager.getRun('ws_1', nonGitReader.run.id);
      return r?.status === 'waiting_approval';
    });
    const nonGitSpawn = capturedSpawns[1]!;
    expect(nonGitSpawn.cwd).toBe(nonGitDir);
    expect(nonGitSpawn.isolationPolicy?.writableWorktreePaths).toEqual([]);
    expect(nonGitSpawn.isolationPolicy?.readOnlyWorktreePaths).toEqual([nonGitDir]);
    const nonGitSeatbelt = buildSeatbeltProfile(nonGitSpawn.isolationPolicy!);
    expect(nonGitSeatbelt).toContain(`(deny file-write* (subpath "${nonGitDir}"))`);
    expect(nonGitSeatbelt).toContain(`(allow file-read* (subpath "${nonGitDir}"))`);
    expect(nonGitSeatbelt).not.toContain(`(allow file-read* file-write* (subpath "${nonGitDir}"))`);

    // Deny the write approval so the run completes cleanly
    const pendingNonGit = await storage.repos.approvals.list('ws_1', {
      status: 'pending',
      codeSessionId: nonGitReader.agent.id,
    });
    expect(pendingNonGit).toHaveLength(1);
    await approvalGate.resolveApproval(pendingNonGit[0]!.id, 'deny', 'human-1');
    await firstManager.waitForRun('ws_1', nonGitReader.run.id, 5_000);
    expect(observedWriteDecisions).toEqual(['deny']);

    // 3. Simulate daemon restart: build a brand new AgentRunManager & CodeSessionOrchestrator!
    const holdWriterStarted = createDeferred<void>();
    const releaseWriter = createDeferred<void>();
    const restartSpawns: SpawnSessionParams[] = [];
    const restartDriver = createMockDriver({
      id: 'codex',
      onSpawn: (params) => restartSpawns.push(params),
      onPrompt: async (text, params, turnId) => {
        if (text.includes('HOLD_WRITER')) {
          holdWriterStarted.resolve();
          await releaseWriter.promise;
        }
        params.onEvent?.({ type: 'message.delta', turnId: turnId ?? 't1', delta: `OK: ${text}` });
        params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't1' });
      },
    });
    const { manager: restartedManager } = buildManager([restartDriver]);

    // Hold the writer lock on repoRoot with another Agent
    const activeWriter = await restartedManager.createHarnessAgent('ws_1', {
      provider: 'codex',
      prompt: 'HOLD_WRITER after restart',
      cwd: repoRoot,
      async: true,
    });
    await holdWriterStarted.promise;

    // Resuming the previously created git reader Agent across the restart MUST NOT escalate to writer!
    const resumedGitReader = await restartedManager.resumeHarnessAgent('ws_1', {
      agent_id: gitReader.agent.id,
      prompt: 'Post-restart read-only turn',
    });
    expect(resumedGitReader.run.status).toBe('completed');
    const gitResumeSpawn = restartSpawns[1]!;
    expect(gitResumeSpawn.isolationPolicy?.writableWorktreePaths).toEqual([]);
    expect(gitResumeSpawn.isolationPolicy?.readOnlyWorktreePaths).toEqual([repoRoot]);

    // Resuming the non-git reader Agent across restart also stays read-only
    const resumedNonGitReader = await restartedManager.resumeHarnessAgent('ws_1', {
      agent_id: nonGitReader.agent.id,
      prompt: 'Post-restart non-git read-only turn',
    });
    expect(resumedNonGitReader.run.status).toBe('completed');
    const nonGitResumeSpawn = restartSpawns[2]!;
    expect(nonGitResumeSpawn.isolationPolicy?.writableWorktreePaths).toEqual([]);
    expect(nonGitResumeSpawn.isolationPolicy?.readOnlyWorktreePaths).toEqual([nonGitDir]);

    releaseWriter.resolve();
    await restartedManager.waitForRun('ws_1', activeWriter.run.id, 5_000);
  });

  it('maps SQLITE_CONSTRAINT_UNIQUE on uq_code_session_mounts_single_writer to 409 worktree_busy with locking_agent_id (MAJOR-2)', async () => {
    const repoRoot = await initTempGitRepo(tmpDir, 'writer-constraint-repo');
    const holdStarted = createDeferred<void>();
    const releaseHold = createDeferred<void>();
    const driver = createMockDriver({
      id: 'codex',
      onPrompt: async (text, params, turnId) => {
        if (text.includes('HOLD')) {
          holdStarted.resolve();
          await releaseHold.promise;
        }
        params.onEvent?.({ type: 'message.delta', turnId: turnId ?? 't1', delta: 'ok' });
        params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't1' });
      },
    });
    const { manager } = buildManager([driver]);

    const firstWriter = await manager.createHarnessAgent('ws_1', {
      provider: 'codex',
      prompt: 'HOLD lock',
      cwd: repoRoot,
      async: true,
    });
    await holdStarted.promise;

    // Simulate a raw SQLITE_CONSTRAINT_UNIQUE on uq_code_session_mounts_single_writer inside transaction
    const origTx = storage.transaction.bind(storage);
    let injected = false;
    storage.transaction = (async (fn) => {
      if (!injected) {
        injected = true;
        const err = new Error(
          'UNIQUE constraint failed: code_session_mounts.worktree_id (uq_code_session_mounts_single_writer)',
        ) as Error & { code: string };
        err.code = 'SQLITE_CONSTRAINT_UNIQUE';
        throw err;
      }
      return origTx(fn);
    }) as typeof storage.transaction;

    let caught: unknown;
    try {
      await manager.createHarnessAgent('ws_1', {
        provider: 'codex',
        prompt: 'Racing writer',
        cwd: repoRoot,
      });
    } catch (err) {
      caught = err;
    } finally {
      storage.transaction = origTx;
    }

    expect(caught).toBeInstanceOf(CodeSessionError);
    expect(caught).toMatchObject({
      status: 409,
      code: 'worktree_busy',
      extra: { locking_agent_id: firstWriter.agent.id },
    });

    releaseHold.resolve();
    await manager.waitForRun('ws_1', firstWriter.run.id, 5_000);
  });

  it('prevents concurrent resumeHarnessAgent calls from overwriting model/effort of a running Agent (MAJOR-3)', async () => {
    const resumeStarted = createDeferred<void>();
    const releaseResume = createDeferred<void>();
    const seenSpawnModels: Array<{ model?: string; reasoningLevel?: string }> = [];

    const driver = createMockDriver({
      id: 'codex',
      onSpawn: (params) => {
        seenSpawnModels.push({ model: params.model, reasoningLevel: params.reasoningLevel });
      },
      onPrompt: async (text, params, turnId) => {
        if (text.includes('CONCURRENT_RESUME')) {
          resumeStarted.resolve();
          await releaseResume.promise;
        }
        params.onEvent?.({
          type: 'message.delta',
          turnId: turnId ?? 't1',
          delta: `Reply: ${text}`,
        });
        params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't1' });
      },
    });
    const { manager, orchestrator } = buildManager([driver]);

    const created = await manager.createHarnessAgent('ws_1', {
      provider: 'codex',
      prompt: 'Initial turn',
      model: 'model-initial',
      effort: 'medium',
    });
    expect(created.run.status).toBe('completed');

    // Launch two concurrent resumeHarnessAgent calls with distinct model/effort values
    const pWinner = manager.resumeHarnessAgent('ws_1', {
      agent_id: created.agent.id,
      prompt: 'CONCURRENT_RESUME winner',
      model: 'model-winner',
      effort: 'high',
      async: true,
    });
    const pLoser = manager.resumeHarnessAgent('ws_1', {
      agent_id: created.agent.id,
      prompt: 'CONCURRENT_RESUME loser',
      model: 'model-loser',
      effort: 'low',
      async: true,
    });

    const [r1, r2] = await Promise.allSettled([pWinner, pLoser]);
    expect(r1.status).toBe('fulfilled');
    expect(r2.status).toBe('rejected');
    if (r2.status === 'rejected') {
      expect(r2.reason).toBeInstanceOf(CodeSessionError);
      expect(r2.reason).toMatchObject({ status: 409, code: 'agent_busy' });
    }

    await resumeStarted.promise;

    // Persisted model/effort MUST reflect ONLY the winner, NEVER the rejected loser
    const midRunSession = await storage.repos.codeSessions.getById(created.agent.id);
    expect(midRunSession?.model).toBe('model-winner');
    expect(midRunSession?.effort).toBe('high');

    // Another resume attempt while turn is active also gets agent_busy without mutating
    await expect(
      manager.resumeHarnessAgent('ws_1', {
        agent_id: created.agent.id,
        prompt: 'Third attempt',
        model: 'model-third',
        effort: 'low',
      }),
    ).rejects.toMatchObject({ status: 409, code: 'agent_busy' });
    expect((await storage.repos.codeSessions.getById(created.agent.id))?.model).toBe(
      'model-winner',
    );

    releaseResume.resolve();
    if (r1.status === 'fulfilled') {
      await manager.waitForRun('ws_1', r1.value.run.id, 5_000);
    }

    // Concurrent human sendMessage + resumeHarnessAgent: loser gets agent_busy and does not mutate
    const humanTurnGate = createDeferred<void>();
    const origSend = orchestrator.sendMessage.bind(orchestrator);
    const humanPromise = origSend('ws_1', created.agent.id, {
      contentMd: 'Human message turn',
    });
    const racingResume = manager.resumeHarnessAgent('ws_1', {
      agent_id: created.agent.id,
      prompt: 'Racing harness resume',
      model: 'model-hijack',
      effort: 'low',
    });
    await expect(racingResume).rejects.toMatchObject({ status: 409, code: 'agent_busy' });
    await humanPromise;
    await waitForCondition(() => !orchestrator.isTurnActive(created.agent.id));
    humanTurnGate.resolve();

    const afterHuman = await storage.repos.codeSessions.getById(created.agent.id);
    expect(afterHuman?.model).toBe('model-winner');
    expect(afterHuman?.effort).toBe('high');
  });
});
