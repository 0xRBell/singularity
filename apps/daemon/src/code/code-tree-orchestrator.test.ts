import { execFile as nodeExecFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  CodeBrief,
  CreateCodeSessionResponse,
  ProviderProfile,
  RegisterProjectResponse,
} from '@singularity/contracts';
import {
  NoopIsolator,
  type AcpSessionHandle,
  type DetectionResult,
  type ProviderDriver,
  type SpawnSessionParams,
} from '@singularity/acp';
import { InMemorySecretStore } from '@singularity/plugins';
import { createSqliteStorageProvider, type StorageProvider } from '@singularity/storage';
import { evaluateCodeSessionPolicy } from '../approval-gate.js';
import { ensureLocalDaemonToken, LocalTokenAuthStrategy } from '../auth.js';
import type { ProviderRuntimeAdapter } from '../routes/providers.js';
import { startDaemonServer, type RunningDaemon } from '../server.js';
import { GitWorktreeService, type ExecFileRunner } from './git-worktree.js';

const execFileAsync = promisify(nodeExecFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const res = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return res.stdout.trim();
}

async function initTempGitRepo(baseDir: string, name: string): Promise<string> {
  const repoDir = path.join(baseDir, name);
  await fs.promises.mkdir(repoDir, { recursive: true });
  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'user.email', 'test@singularity.local']);
  await git(repoDir, ['config', 'user.name', 'Test User']);
  await fs.promises.writeFile(path.join(repoDir, 'README.md'), `# ${name}\n`, 'utf8');
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'initial commit']);
  return fs.promises.realpath(repoDir);
}

function createMockDriver(opts: {
  id: string;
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
    displayName: `Mock ${opts.id}`,
    transport: 'acp-stdio',
    async detectInstallation(): Promise<DetectionResult> {
      return {
        driverId: opts.id,
        installed: true,
        binaryPath: `/usr/local/bin/${opts.id}`,
        version: '1.0.0',
      };
    },
    async checkAuth() {
      return 'authenticated';
    },
    buildAuthFlow() {
      return { kind: 'acp-authenticate' };
    },
    async testConnection() {
      return {
        ok: true,
        authStatus: 'authenticated',
        authMethods: [],
        models: ['mock-model-1', 'child-model', 'override-model'],
        latencyMs: 5,
        capabilities: {
          supportsLoadSession: false,
          supportsSystemPrompt: 'append',
          supportsMcpStdio: true,
          supportsMcpHttp: true,
          supportsMultimodal: false,
          supportsModelSelection: true,
          supportsCodeMode: true,
          supportsPermissionRequests: true,
        },
      };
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
          supportsCodeMode: true,
          supportsPermissionRequests: true,
        },
        async setPermissionMode() {
          return true;
        },
        async prompt(text: string, turnId?: string) {
          cancelSignal.cancelled = false;
          cancelCallbacks = [];
          if (opts.onPrompt) {
            await opts.onPrompt(text, params, turnId, cancelSignal);
            return;
          }
          params.onEvent?.({
            type: 'message.delta',
            turnId: turnId ?? 't1',
            delta: `Done: ${text}`,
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

async function waitFor<T>(
  fn: () => T | Promise<T>,
  predicate: (val: T) => boolean,
  timeoutMs = 8_000,
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (predicate(val)) return val;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function brief(overrides: Partial<CodeBrief> = {}): CodeBrief {
  return {
    goal: 'Implement the assigned slice',
    owns: ['apps/daemon/src/code'],
    constraints: ['Stay in the child Worktree'],
    acceptanceCheck: 'daemon tests pass',
    sharedDecisions: ['Children start in Auto'],
    ...overrides,
  };
}

describe('Code Session tree runtime (Phase 7 Milestone 2)', () => {
  let tmpDir: string;
  let workspaceRoot: string;
  let appInternalRoot: string;
  let dbPath: string;
  let storage: StorageProvider;
  let runningDaemon: RunningDaemon | null = null;
  let token: string;
  let headers: Record<string, string>;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'singularity-tree-'));
    workspaceRoot = path.join(tmpDir, 'workspace');
    appInternalRoot = path.join(tmpDir, 'internal');
    dbPath = path.join(appInternalRoot, 'test.db');
    await fs.promises.mkdir(workspaceRoot, { recursive: true });
    await fs.promises.mkdir(appInternalRoot, { recursive: true });
    storage = createSqliteStorageProvider({ dbPath });
    await storage.migrate();
    token = ensureLocalDaemonToken(path.join(appInternalRoot, 'daemon.token'));
    headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };
  });

  afterEach(async () => {
    if (runningDaemon) {
      await runningDaemon.close();
      runningDaemon = null;
    }
    await storage.close();
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  async function bootDaemon(opts: {
    drivers: ProviderDriver[];
    gitWorktree?: GitWorktreeService;
    initialize?: boolean;
  }) {
    const driverMap = new Map(opts.drivers.map((d) => [d.id, d]));
    const runtime: ProviderRuntimeAdapter = {
      listDrivers: () => opts.drivers,
      getDriver: (id) => driverMap.get(id),
    };
    runningDaemon = await startDaemonServer({
      port: 0,
      startWebhookListener: false,
      storage,
      auth: new LocalTokenAuthStrategy(token, 'ws_default'),
      runtime,
      isolator: new NoopIsolator(),
      secretStore: new InMemorySecretStore(),
      appInternalRoot,
      gitWorktree: opts.gitWorktree,
    });
    if (opts.initialize !== false) {
      const initRes = await fetch(`${runningDaemon.url}/api/v1/system/initialize`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          name: 'Test Workspace',
          rootPath: workspaceRoot,
        }),
      });
      expect(initRes.status).toBe(200);
    }
    return runningDaemon;
  }

  async function createProfile(
    daemon: RunningDaemon,
    extras: Partial<ProviderProfile> = {},
  ): Promise<ProviderProfile> {
    const res = await fetch(`${daemon.url}/api/v1/providers/profiles`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ driverId: 'mock-tree', name: 'Tree Driver' }),
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as ProviderProfile;
    return storage.repos.providerProfiles.upsert({
      ...created,
      ...extras,
      capabilities: {
        ...created.capabilities,
        supportsCodeMode: true,
        supportsMcpHttp: true,
      },
    });
  }

  async function registerProject(daemon: RunningDaemon, repoPath: string) {
    const res = await fetch(`${daemon.url}/api/v1/projects`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: repoPath, name: 'Tree Repo' }),
    });
    expect(res.status).toBe(201);
    return (await res.json()) as RegisterProjectResponse;
  }

  async function createRoot(
    daemon: RunningDaemon,
    projectId: string,
    profileId: string,
    prompt = 'Coordinate the tree',
  ) {
    const createRes = await fetch(`${daemon.url}/api/v1/code-sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId,
        providerProfileId: profileId,
        prompt,
        autonomyPolicy: 'code_loose',
      }),
    });
    expect(createRes.status).toBe(201);
    return (await createRes.json()) as CreateCodeSessionResponse;
  }

  async function waitIdle(daemon: RunningDaemon, codeSessionId: string) {
    await waitFor(
      () => daemon.codeSessionOrchestrator.getRuntimeState(codeSessionId),
      (state) => state === 'idle',
    );
  }

  it('injects the Orchestration Protocol and spawns Auto children with their own Worktrees and Briefs', async () => {
    const captured: SpawnSessionParams[] = [];
    const daemon = await bootDaemon({
      drivers: [createMockDriver({ id: 'mock-tree', onSpawn: (params) => captured.push(params) })],
    });
    const profile = await createProfile(daemon, {
      childDefaultModel: 'child-model',
      childDefaultReasoningLevel: 'low',
    });
    const repoPath = await initTempGitRepo(tmpDir, 'tree-repo');
    const registered = await registerProject(daemon, repoPath);
    const parent = await createRoot(daemon, registered.project.id, profile.id);
    await waitIdle(daemon, parent.codeSession.id);

    expect(captured[0]?.systemPrompt?.text).toContain('Orchestration Protocol');

    const spawned = await daemon.codeSessionOrchestrator.spawnChildren(
      'ws_default',
      parent.codeSession.id,
      {
        children: [
          { title: 'api', brief: brief({ owns: ['apps/daemon'] }) },
          {
            title: 'override-child',
            model: 'override-model',
            effort: 'high',
            brief: brief({ owns: ['apps/desktop'] }),
          },
        ],
      },
      { caller: 'tool', autonomous: true },
    );
    expect(spawned.status).toBe('spawned');
    expect(spawned.children).toHaveLength(2);
    expect(spawned.overlapWarnings).toEqual([]);

    const child = await storage.repos.codeSessions.getById(spawned.children[0]!.id);
    expect(child?.lifecycle).toBe('collaborative');
    expect(child?.autonomyPolicy).toBe('code_loose');
    expect(child?.codeMode).toBe('off');
    expect(child?.parentCodeSessionId).toBe(parent.codeSession.id);
    expect(child?.linkedConversationId).toBeNull();
    expect(child?.model).toBe('child-model');
    expect(child?.effort).toBe('low');
    expect(child?.briefJson).toContain('Implement the assigned slice');

    const override = await storage.repos.codeSessions.getById(spawned.children[1]!.id);
    expect(override?.model).toBe('override-model');
    expect(override?.effort).toBe('high');

    const parentMounts = await storage.repos.codeSessions.listMounts(parent.codeSession.id);
    const childMounts = await storage.repos.codeSessions.listMounts(child!.id);
    const parentWt = await storage.repos.worktrees.getById(parentMounts[0]!.worktreeId);
    const childWt = await storage.repos.worktrees.getById(childMounts[0]!.worktreeId);
    expect(childWt?.path).not.toBe(parentWt?.path);
    expect(childWt?.branch).toMatch(/^singularity\//);
    expect(childWt?.origin).toBe('managed');
    const childHead = await git(childWt!.path, ['rev-parse', '--abbrev-ref', 'HEAD']);
    expect(childHead).toBe(childWt?.branch);
    const parentHead = await git(parentWt!.path, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const childBase = await git(childWt!.path, ['merge-base', 'HEAD', parentHead]);
    const parentSha = await git(parentWt!.path, ['rev-parse', parentHead]);
    expect(childBase).toBe(parentSha);

    await waitIdle(daemon, child!.id);
    const childSpawn = captured.find((params) => params.cwd === childWt?.path);
    expect(childSpawn?.systemPrompt?.text).toContain('Orchestration Protocol');
    expect(childSpawn?.systemPrompt?.text).toContain('Goal: Implement the assigned slice');
    expect(childSpawn?.permissionMode).toBe('auto');

    const childMessages = await storage.repos.codeMessages.listByCodeSession(child!.id);
    expect(childMessages.messages.some((m) => m.contentMd.includes('## Brief'))).toBe(true);

    await daemon.codeSessionOrchestrator.updateCodeSession('ws_default', parent.codeSession.id, {
      model: 'override-model',
      effort: 'high',
    });
    const childAfter = await storage.repos.codeSessions.getById(child!.id);
    expect(childAfter?.model).toBe('child-model');
    expect(childAfter?.effort).toBe('low');
  });

  it('refuses a checked-out child branch, warns on overlapping owns, and rejects an unregistered Project', async () => {
    const daemon = await bootDaemon({
      drivers: [createMockDriver({ id: 'mock-tree' })],
    });
    const profile = await createProfile(daemon);
    const repoPath = await initTempGitRepo(tmpDir, 'iso-repo');
    const registered = await registerProject(daemon, repoPath);
    const parent = await createRoot(daemon, registered.project.id, profile.id);
    await waitIdle(daemon, parent.codeSession.id);

    const first = await daemon.codeSessionOrchestrator.spawnChildren(
      'ws_default',
      parent.codeSession.id,
      { children: [{ title: 'api', brief: brief() }] },
      { caller: 'tool', autonomous: true },
    );
    expect(first.status).toBe('spawned');
    await waitIdle(daemon, first.children[0]!.id);

    await expect(
      daemon.codeSessionOrchestrator.spawnChildren(
        'ws_default',
        parent.codeSession.id,
        { children: [{ title: 'api', brief: brief() }] },
        { caller: 'tool', autonomous: true },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'BRANCH_CHECKED_OUT' });
    expect(await storage.repos.codeSessions.listChildren(parent.codeSession.id)).toHaveLength(1);

    const overlap = await daemon.codeSessionOrchestrator.spawnChildren(
      'ws_default',
      parent.codeSession.id,
      {
        children: [
          { title: 'contracts', brief: brief({ owns: ['packages/contracts'] }) },
          {
            title: 'contracts-tests',
            brief: brief({ owns: ['packages/contracts/src'] }),
          },
        ],
      },
      { caller: 'tool', autonomous: true },
    );
    expect(overlap.status).toBe('spawned');
    expect(overlap.overlapWarnings.length).toBeGreaterThan(0);
    expect(overlap.children).toHaveLength(2);

    await expect(
      daemon.codeSessionOrchestrator.spawnChildren(
        'ws_default',
        parent.codeSession.id,
        {
          children: [
            {
              title: 'missing-project',
              projectId: 'proj_missing',
              brief: brief({ projectId: 'proj_missing' }),
            },
          ],
        },
        { caller: 'tool', autonomous: true },
      ),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('lets an Auto child push and open a PR on its own branch while force-push and default_branch still ask', async () => {
    const gitPushCalls: string[][] = [];
    const customRunner: ExecFileRunner = async (file, args, options) => {
      if (file === 'git' && args[0] === 'push') {
        gitPushCalls.push(args);
        return { stdout: '', stderr: 'ok' };
      }
      if (file === 'gh' && args[0] === 'pr' && (args[1] === 'create' || args[1] === 'edit')) {
        return { stdout: 'https://github.com/acme/repo/pull/7\n', stderr: '' };
      }
      if (file === 'gh' && args[0] === 'pr' && args[1] === 'view') {
        return {
          stdout: JSON.stringify({
            number: 7,
            title: 'Child PR',
            url: 'https://github.com/acme/repo/pull/7',
            state: 'OPEN',
            isDraft: false,
          }),
          stderr: '',
        };
      }
      if (file === 'gh' && args[0] === 'repo' && args[1] === 'view') {
        return {
          stdout: JSON.stringify({
            nameWithOwner: 'acme/repo',
            url: 'https://github.com/acme/repo',
          }),
          stderr: '',
        };
      }
      const res = await execFileAsync(file, args, {
        cwd: options?.cwd,
        timeout: options?.timeout,
        encoding: 'utf8',
      });
      return { stdout: res.stdout, stderr: res.stderr };
    };

    const daemon = await bootDaemon({
      drivers: [createMockDriver({ id: 'mock-tree' })],
      gitWorktree: new GitWorktreeService({ execFile: customRunner }),
    });
    const profile = await createProfile(daemon);
    const repoPath = await initTempGitRepo(tmpDir, 'publish-repo');
    const registered = await registerProject(daemon, repoPath);
    const parent = await createRoot(daemon, registered.project.id, profile.id);
    await waitIdle(daemon, parent.codeSession.id);
    const spawned = await daemon.codeSessionOrchestrator.spawnChildren(
      'ws_default',
      parent.codeSession.id,
      { children: [{ title: 'publisher', brief: brief() }] },
      { caller: 'tool', autonomous: true },
    );
    const childId = spawned.children[0]!.id;
    await waitIdle(daemon, childId);
    const mounts = await storage.repos.codeSessions.listMounts(childId);
    const worktree = await storage.repos.worktrees.getById(mounts[0]!.worktreeId);
    expect(await storage.repos.codeSessions.claimWriterLocks(childId, [worktree!.id])).toEqual({
      ok: true,
    });

    const pendingBefore = await storage.repos.approvals.list('ws_default', { status: 'pending' });
    const pushed = await daemon.codeSessionOrchestrator.pushWorktreeBranch(
      'ws_default',
      childId,
      worktree!.id,
      { actorKind: 'provider' },
    );
    expect(pushed.pushed).toBe(true);
    expect(gitPushCalls.at(-1)?.includes('--force-with-lease')).toBe(false);
    const pendingAfterPush = await storage.repos.approvals.list('ws_default', {
      status: 'pending',
    });
    expect(pendingAfterPush).toHaveLength(pendingBefore.length);

    const opened = await daemon.codeSessionOrchestrator.openOrEditPullRequest(
      'ws_default',
      childId,
      worktree!.id,
      { title: 'Child PR' },
      { actorKind: 'provider' },
    );
    expect(opened.prStatus.url).toContain('/pull/7');

    const forcePromise = daemon.codeSessionOrchestrator.pushWorktreeBranch(
      'ws_default',
      childId,
      worktree!.id,
      { actorKind: 'provider', force: true },
    );
    const denied = expect(forcePromise).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    const forceApproval = await waitFor(
      async () => storage.repos.approvals.list('ws_default', { status: 'pending' }),
      (rows) => rows.some((row) => row.payload.force === true),
    );
    const approval = forceApproval.find((row) => row.payload.force === true)!;
    expect(approval.payload.forceAsk).toBe(true);
    await fetch(`${daemon.url}/api/v1/approvals/${approval.id}/resolve`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ decision: 'deny' }),
    });
    await denied;

    const defaultBranchAsk = evaluateCodeSessionPolicy({
      autonomyPolicy: 'code_loose',
      category: 'shell',
      payload: { command: 'git push origin main' },
      cwd: worktree!.path,
      defaultBranchesByWorktree: new Map([[worktree!.path, 'main']]),
      currentBranchesByWorktree: new Map([[worktree!.path, worktree!.branch]]),
      writableWorktreePaths: [worktree!.path],
      readOnlyWorktreePaths: [],
    });
    expect(defaultBranchAsk).toMatchObject({ outcome: 'ask', forceAsk: true });
  });

  it('batches parent wakes, queues a message to a running child, and refuses sibling messaging', async () => {
    const parentGate = { release: () => undefined as void };
    let heldParentCwd: string | null = null;
    const promptsByCwd = new Map<string, string[]>();
    let holdParent = false;
    let holdChildren: Promise<void> | null = null;

    const daemon = await bootDaemon({
      drivers: [
        createMockDriver({
          id: 'mock-tree',
          onPrompt: async (text, params, turnId, cancelSignal) => {
            const list = promptsByCwd.get(params.cwd) ?? [];
            list.push(text);
            promptsByCwd.set(params.cwd, list);
            if (holdParent && (heldParentCwd === null || params.cwd === heldParentCwd)) {
              heldParentCwd = params.cwd;
              await new Promise<void>((resolve) => {
                parentGate.release = resolve;
              });
            }
            if (holdChildren && params.cwd !== heldParentCwd) {
              await Promise.race([
                holdChildren,
                new Promise<void>((resolve) => cancelSignal.onCancel(() => resolve())),
              ]);
            }
            if (cancelSignal.cancelled) return;
            params.onEvent?.({
              type: 'message.delta',
              turnId: turnId ?? 't1',
              delta: `Done: ${text}`,
            });
            params.onEvent?.({
              type: 'turn.completed',
              turnId: turnId ?? 't1',
            });
          },
        }),
      ],
    });
    const profile = await createProfile(daemon);
    const repoPath = await initTempGitRepo(tmpDir, 'wake-repo');
    const registered = await registerProject(daemon, repoPath);

    holdParent = true;
    const parent = await createRoot(daemon, registered.project.id, profile.id, 'Hold the parent');
    heldParentCwd = parent.mounts[0]!.worktree.path;
    await waitFor(
      () => daemon.codeSessionOrchestrator.getRuntimeState(parent.codeSession.id),
      (state) => state === 'running',
    );

    const spawned = await daemon.codeSessionOrchestrator.spawnChildren(
      'ws_default',
      parent.codeSession.id,
      {
        children: [
          { title: 'one', brief: brief({ owns: ['src/one'] }) },
          { title: 'two', brief: brief({ owns: ['src/two'] }) },
          { title: 'three', brief: brief({ owns: ['src/three'] }) },
        ],
      },
      { caller: 'tool', autonomous: true },
    );
    expect(spawned.children).toHaveLength(3);
    for (const child of spawned.children) {
      await waitIdle(daemon, child.id);
    }
    const queued = await storage.repos.codeSessionPendingWakes.listByTarget(parent.codeSession.id);
    expect(queued).toHaveLength(3);

    holdParent = false;
    parentGate.release();
    await waitFor(
      () => promptsByCwd.get(heldParentCwd!) ?? [],
      (prompts) => prompts.some((text) => text.includes('## Queued Agent Wakes')),
    );
    const wake = (promptsByCwd.get(heldParentCwd!) ?? []).find((text) =>
      text.includes('## Queued Agent Wakes'),
    )!;
    for (const child of spawned.children) {
      expect(wake).toContain(`### ${child.title} — Completed (Agent ID: \`${child.id}\`)`);
      expect(wake).toContain(`- Branch: \`${child.branch}\``);
    }
    expect(wake).toContain('\n\nStill running: none');
    await waitIdle(daemon, parent.codeSession.id);
    const parentMessages = await storage.repos.codeMessages.listByCodeSession(
      parent.codeSession.id,
    );
    const persistedWake = parentMessages.messages.find((m) =>
      m.contentMd.startsWith('## Queued Agent Wakes'),
    );
    expect(persistedWake).toBeDefined();
    expect(persistedWake?.authorKind).toBe('system');
    expect(persistedWake?.authorId).toBeNull();
    expect(await storage.repos.codeSessionPendingWakes.listByTarget(parent.codeSession.id)).toEqual(
      [],
    );

    let releaseChild = () => undefined as void;
    holdChildren = new Promise<void>((resolve) => {
      releaseChild = resolve;
    });
    const gated = await daemon.codeSessionOrchestrator.spawnChildren(
      'ws_default',
      parent.codeSession.id,
      { children: [{ title: 'gated', brief: brief({ owns: ['src/gated'] }) }] },
      { caller: 'human', autonomous: false },
    );
    const gatedId = gated.children[0]!.id;
    const gatedMounts = await storage.repos.codeSessions.listMounts(gatedId);
    const gatedWt = await storage.repos.worktrees.getById(gatedMounts[0]!.worktreeId);
    await waitFor(
      () => daemon.codeSessionOrchestrator.getRuntimeState(gatedId),
      (state) => state === 'running',
    );

    const queuedMessage = await daemon.codeSessionOrchestrator.messageCodeSession(
      'ws_default',
      parent.codeSession.id,
      gatedId,
      'Please continue with the gated slice',
    );
    expect(queuedMessage.delivered).toBe('queued');

    holdChildren = null;
    releaseChild();
    await waitFor(
      () => promptsByCwd.get(gatedWt!.path) ?? [],
      (prompts) => prompts.some((text) => text.includes('Please continue with the gated slice')),
    );

    await expect(
      daemon.codeSessionOrchestrator.messageCodeSession(
        'ws_default',
        spawned.children[0]!.id,
        spawned.children[1]!.id,
        'sibling hello',
      ),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    const siblingMessages = await storage.repos.codeMessages.listByCodeSession(
      spawned.children[0]!.id,
    );
    expect(siblingMessages.messages.some((m) => m.contentMd === 'sibling hello')).toBe(false);
    await waitIdle(daemon, gatedId);
    await waitIdle(daemon, parent.codeSession.id);
  });

  it('pauses autonomous spawn at codeSpawnPause 8 across restart and resets on a human message', async () => {
    const daemon = await bootDaemon({
      drivers: [createMockDriver({ id: 'mock-tree' })],
    });
    const profile = await createProfile(daemon);
    const repoPath = await initTempGitRepo(tmpDir, 'pause-repo');
    const registered = await registerProject(daemon, repoPath);
    const parent = await createRoot(daemon, registered.project.id, profile.id);
    await waitIdle(daemon, parent.codeSession.id);

    const firstWave = await daemon.codeSessionOrchestrator.spawnChildren(
      'ws_default',
      parent.codeSession.id,
      {
        children: Array.from({ length: 8 }, (_, i) => ({
          title: `wave-${i + 1}`,
          brief: brief({ owns: [`src/wave-${i + 1}`] }),
        })),
      },
      { caller: 'tool', autonomous: true },
    );
    expect(firstWave.status).toBe('spawned');
    expect(firstWave.children).toHaveLength(8);
    const rootAfterWave = await storage.repos.codeSessions.getById(parent.codeSession.id);
    expect(rootAfterWave?.unattendedSpawnCount).toBe(8);

    const paused = await daemon.codeSessionOrchestrator.spawnChildren(
      'ws_default',
      parent.codeSession.id,
      { children: [{ title: 'wave-9', brief: brief({ owns: ['src/wave-9'] }) }] },
      { caller: 'tool', autonomous: true },
    );
    expect(paused.status).toBe('paused_spawn_limit');
    expect(paused.unattendedSpawnCount).toBe(8);
    expect(paused.approvalId).toBeTruthy();

    await runningDaemon!.close();
    runningDaemon = null;
    await storage.close();
    storage = createSqliteStorageProvider({ dbPath });
    await storage.migrate();
    const restarted = await bootDaemon({
      drivers: [createMockDriver({ id: 'mock-tree' })],
      initialize: false,
    });
    const persisted = await storage.repos.codeSessions.getById(parent.codeSession.id);
    expect(persisted?.unattendedSpawnCount).toBe(8);
    const pausedAfterRestart = await restarted.codeSessionOrchestrator.spawnChildren(
      'ws_default',
      parent.codeSession.id,
      { children: [{ title: 'wave-9b', brief: brief({ owns: ['src/wave-9b'] }) }] },
      { caller: 'tool', autonomous: true },
    );
    expect(pausedAfterRestart.status).toBe('paused_spawn_limit');

    await restarted.codeSessionOrchestrator.sendMessage('ws_default', parent.codeSession.id, {
      contentMd: 'Human is back',
    });
    const reset = await storage.repos.codeSessions.getById(parent.codeSession.id);
    expect(reset?.unattendedSpawnCount).toBe(0);
    await waitIdle(restarted, parent.codeSession.id);
  }, 30_000);

  it('stops descendant turns and archives the whole subtree', async () => {
    let holdChildren: Promise<void> | null = null;
    let parentCwd = '';
    const daemon = await bootDaemon({
      drivers: [
        createMockDriver({
          id: 'mock-tree',
          onPrompt: async (text, params, turnId, cancelSignal) => {
            if (holdChildren && params.cwd !== parentCwd) {
              await Promise.race([
                holdChildren,
                new Promise<void>((resolve) => cancelSignal.onCancel(() => resolve())),
              ]);
            }
            if (cancelSignal.cancelled) return;
            params.onEvent?.({
              type: 'message.delta',
              turnId: turnId ?? 't1',
              delta: `Done: ${text}`,
            });
            params.onEvent?.({
              type: 'turn.completed',
              turnId: turnId ?? 't1',
            });
          },
        }),
      ],
    });
    const profile = await createProfile(daemon);
    const repoPath = await initTempGitRepo(tmpDir, 'stop-repo');
    const registered = await registerProject(daemon, repoPath);
    const parent = await createRoot(daemon, registered.project.id, profile.id);
    parentCwd = parent.mounts[0]!.worktree.path;
    await waitIdle(daemon, parent.codeSession.id);

    holdChildren = new Promise<void>(() => undefined);
    const spawned = await daemon.codeSessionOrchestrator.spawnChildren(
      'ws_default',
      parent.codeSession.id,
      { children: [{ title: 'held', brief: brief() }] },
      { caller: 'human', autonomous: false },
    );
    const childId = spawned.children[0]!.id;
    await waitFor(
      () => daemon.codeSessionOrchestrator.getRuntimeState(childId),
      (state) => state === 'running',
    );

    const stopped = await daemon.codeSessionOrchestrator.stopChildren(
      'ws_default',
      parent.codeSession.id,
    );
    expect(stopped.stoppedSessionIds).toContain(childId);
    await waitIdle(daemon, childId);
    expect(daemon.codeSessionOrchestrator.getRuntimeState(parent.codeSession.id)).toBe('idle');

    const archived = await daemon.codeSessionOrchestrator.archiveCodeSession(
      'ws_default',
      parent.codeSession.id,
      { forceDirty: true },
    );
    expect(archived.codeSession.status).toBe('archived');
    expect((await storage.repos.codeSessions.getById(childId))?.status).toBe('archived');
  });

  it('formats completed, failed, and message wakes with human-readable Agent titles, PR links, and still-running children', async () => {
    const parentGate = { release: () => undefined as void };
    let releaseRunnerChild = () => undefined as void;
    const runnerChildHold = new Promise<void>((resolve) => {
      releaseRunnerChild = resolve;
    });
    let heldParentCwd: string | null = null;
    let runnerChildCwd: string | null = null;
    let failChildCwd: string | null = null;
    const promptsByCwd = new Map<string, string[]>();
    let holdParent = false;

    const daemon = await bootDaemon({
      drivers: [
        createMockDriver({
          id: 'mock-tree',
          onPrompt: async (text, params, turnId, cancelSignal) => {
            const list = promptsByCwd.get(params.cwd) ?? [];
            list.push(text);
            promptsByCwd.set(params.cwd, list);
            if (holdParent && (heldParentCwd === null || params.cwd === heldParentCwd)) {
              heldParentCwd = params.cwd;
              await new Promise<void>((resolve) => {
                parentGate.release = resolve;
              });
            }
            if (runnerChildCwd && params.cwd === runnerChildCwd) {
              await Promise.race([
                runnerChildHold,
                new Promise<void>((resolve) => cancelSignal.onCancel(() => resolve())),
              ]);
            }
            if (cancelSignal.cancelled) return;
            if (failChildCwd && params.cwd === failChildCwd) {
              params.onEvent?.({
                type: 'turn.failed',
                turnId: turnId ?? 't1',
                error: 'Typecheck failed on schema export',
              });
              return;
            }
            params.onEvent?.({
              type: 'message.delta',
              turnId: turnId ?? 't1',
              delta: 'Implemented slice cleanly.',
            });
            params.onEvent?.({
              type: 'turn.completed',
              turnId: turnId ?? 't1',
            });
          },
        }),
      ],
    });
    const profile = await createProfile(daemon);
    const repoPath = await initTempGitRepo(tmpDir, 'wake-rich-repo');
    const registered = await registerProject(daemon, repoPath);

    holdParent = true;
    const parent = await createRoot(daemon, registered.project.id, profile.id, 'Hold parent');
    heldParentCwd = parent.mounts[0]!.worktree.path;
    await waitFor(
      () => daemon.codeSessionOrchestrator.getRuntimeState(parent.codeSession.id),
      (state) => state === 'running',
    );

    const spawned = await daemon.codeSessionOrchestrator.spawnChildren(
      'ws_default',
      parent.codeSession.id,
      {
        children: [
          { title: 'Auth API Slice', brief: brief({ owns: ['src/auth'] }) },
          { title: 'Schema Migration', brief: brief({ owns: ['src/schema'] }) },
          { title: 'UI Polish', brief: brief({ owns: ['src/ui'] }) },
        ],
      },
      { caller: 'tool', autonomous: true },
    );
    const [completedChild, failedChild, runningChild] = spawned.children;
    const failedMounts = await storage.repos.codeSessions.listMounts(failedChild!.id);
    const failedWt = await storage.repos.worktrees.getById(failedMounts[0]!.worktreeId);
    failChildCwd = failedWt!.path;
    const runningMounts = await storage.repos.codeSessions.listMounts(runningChild!.id);
    const runningWt = await storage.repos.worktrees.getById(runningMounts[0]!.worktreeId);
    runnerChildCwd = runningWt!.path;

    // Wait for completedChild and failedChild to finish before inserting deterministic wakes
    await waitIdle(daemon, completedChild!.id);
    await waitIdle(daemon, failedChild!.id);
    await storage.repos.pullRequestBindings.insertIfAbsent({
      id: 'prb_42',
      workspaceId: 'ws_default',
      codeSessionId: completedChild!.id,
      host: 'github.com',
      owner: 'acme',
      repo: 'wake-rich-repo',
      number: 42,
      url: 'https://github.com/acme/wake-rich-repo/pull/42',
      title: 'Auth API Slice',
      state: 'OPEN',
      isDraft: false,
      reviewDecision: null,
      checksStatus: 'passing',
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN',
      headRefName: completedChild!.branch,
      baseRefName: 'main',
      githubUpdatedAt: new Date().toISOString(),
      origin: 'session_action',
      fetchedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    });

    // Clear auto-inserted wakes and insert deterministic completed (without payload title to verify repo lookup), failed, and message wakes
    const existingWakes = await storage.repos.codeSessionPendingWakes.listByTarget(
      parent.codeSession.id,
    );
    if (existingWakes.length > 0) {
      await storage.repos.codeSessionPendingWakes.deleteByIds(existingWakes.map((w) => w.id));
    }

    await daemon.codeSessionOrchestrator.messageCodeSession(
      'ws_default',
      completedChild!.id,
      parent.codeSession.id,
      'Ready for review on PR #42.',
    );

    const now = new Date().toISOString();
    await storage.repos.codeSessionPendingWakes.insert({
      id: 'csw_completed_repo_title',
      workspaceId: 'ws_default',
      targetCodeSessionId: parent.codeSession.id,
      sourceCodeSessionId: completedChild!.id,
      kind: 'child_completed',
      codeMessageId: null,
      payloadJson: JSON.stringify({
        summary: 'Implemented auth endpoints and tests.',
        branch: completedChild!.branch,
        pullRequestUrl: 'https://github.com/acme/wake-rich-repo/pull/42',
        pullRequestNumber: 42,
        remainingWork: '',
      }),
      createdAt: now,
    });
    await storage.repos.codeSessionPendingWakes.insert({
      id: 'csw_failed_repo_title',
      workspaceId: 'ws_default',
      targetCodeSessionId: parent.codeSession.id,
      sourceCodeSessionId: failedChild!.id,
      kind: 'child_failed',
      codeMessageId: null,
      payloadJson: JSON.stringify({
        summary: 'Typecheck failed on schema export',
        branch: failedChild!.branch,
        pullRequestUrl: null,
        remainingWork: 'Typecheck failed on schema export',
      }),
      createdAt: now,
    });

    // Ensure runningChild is still running when parent wakes (if it already finished before runnerChildCwd was set, start a new turn on it)
    if (daemon.codeSessionOrchestrator.getRuntimeState(runningChild!.id) === 'idle') {
      await daemon.codeSessionOrchestrator.sendMessage('ws_default', runningChild!.id, {
        contentMd: 'Keep working on UI polish',
      });
      await waitFor(
        () => daemon.codeSessionOrchestrator.getRuntimeState(runningChild!.id),
        (state) => state === 'running',
      );
    }

    holdParent = false;
    parentGate.release();

    await waitFor(
      () => promptsByCwd.get(heldParentCwd!) ?? [],
      (prompts) => prompts.some((text) => text.includes('## Queued Agent Wakes')),
    );
    const wakePrompt = (promptsByCwd.get(heldParentCwd!) ?? []).find((text) =>
      text.includes('## Queued Agent Wakes'),
    )!;

    expect(wakePrompt).toContain(
      `### Auth API Slice — Message (Agent ID: \`${completedChild!.id}\`)`,
    );
    expect(wakePrompt).toContain('Ready for review on PR #42.');
    expect(wakePrompt).toContain(
      `### Auth API Slice — Completed (Agent ID: \`${completedChild!.id}\`)`,
    );
    expect(wakePrompt).toContain(`- Branch: \`${completedChild!.branch}\``);
    expect(wakePrompt).toContain(
      '- Pull Request: #42 (https://github.com/acme/wake-rich-repo/pull/42)',
    );
    expect(wakePrompt).toContain(
      `### Schema Migration — Failed (Agent ID: \`${failedChild!.id}\`)`,
    );
    expect(wakePrompt).toContain('Typecheck failed on schema export');
    expect(wakePrompt).toContain(`Still running:\n- UI Polish (Agent ID: \`${runningChild!.id}\`)`);

    releaseRunnerChild();
    await waitIdle(daemon, runningChild!.id);
    await waitIdle(daemon, failedChild!.id);
    await waitIdle(daemon, parent.codeSession.id);
  });
});
