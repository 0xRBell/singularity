import { execFile as nodeExecFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type {
  ArchiveCodeSessionResponse,
  CodeMessage,
  CodeSessionPrStatusResponse,
  CodeSessionSummary,
  CreateCodeSessionResponse,
  DeleteCodeSessionResponse,
  DirtyWorktreeInfo,
  GetCodeSessionResponse,
  GlobalSearchResponse,
  ProviderProfile,
  RegisterProjectResponse,
  ReopenCodeSessionResponse,
  SendCodeMessageResponse,
  StopAllResponse,
  StopCodeSessionResponse,
  UpdateCodeSessionResponse,
  WorktreeDiffResponse,
  WorktreeFileEntry,
  WsEventEnvelope,
} from '@singularity/contracts';
import {
  checkPathAccess,
  NoopIsolator,
  type AcpSessionHandle,
  type DetectionResult,
  type ProviderDriver,
  type SpawnSessionParams,
} from '@singularity/acp';
import { InMemorySecretStore } from '@singularity/plugins';
import { createSqliteStorageProvider, type StorageProvider } from '@singularity/storage';
import { ensureLocalDaemonToken, LocalTokenAuthStrategy } from '../auth.js';
import { runBootCrashRecovery } from '../recovery.js';
import type { ProviderRuntimeAdapter } from '../routes/providers.js';
import { startDaemonServer, type RunningDaemon } from '../server.js';
import { PROVIDER_MEMORY_DENY_RULE } from '../system-prompt.js';
import { GitWorktreeService, type ExecFileRunner } from './git-worktree.js';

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

function createMockDriver(opts: {
  id: string;
  displayName?: string;
  supportsCodeMode?: boolean;
  onSpawn?: (params: SpawnSessionParams) => void;
  onSetPermissionMode?: (mode: 'supervised' | 'auto') => void;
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
        models: ['mock-model-1'],
        latencyMs: 5,
        capabilities: {
          supportsLoadSession: false,
          supportsSystemPrompt: 'append',
          supportsMcpStdio: true,
          supportsMcpHttp: true,
          supportsMultimodal: false,
          supportsModelSelection: true,
          supportsCodeMode: Boolean(opts.supportsCodeMode),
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
      const acpSessionId = `acp_${opts.id}_${seq}`;

      return {
        acpSessionId,
        capabilities: {
          supportsLoadSession: false,
          supportsSystemPrompt: 'append',
          supportsMcpStdio: true,
          supportsMcpHttp: true,
          supportsMultimodal: false,
          supportsModelSelection: true,
          supportsCodeMode: Boolean(opts.supportsCodeMode),
          supportsPermissionRequests: true,
        },
        async setPermissionMode(mode) {
          opts.onSetPermissionMode?.(mode);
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

async function connectWs(
  baseUrl: string,
  token: string,
): Promise<{ ws: WebSocket; events: WsEventEnvelope[] }> {
  const wsUrl = baseUrl.replace(/^http/, 'ws') + '/api/v1/ws';
  const events: WsEventEnvelope[] = [];
  const ws = new WebSocket(wsUrl, {
    headers: { Authorization: `Bearer ${token}` },
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  ws.on('message', (data) => {
    const parsed = JSON.parse(String(data)) as WsEventEnvelope | { type: string };
    if ('seq' in parsed) {
      events.push(parsed as WsEventEnvelope);
    }
  });
  return { ws, events };
}

async function waitForEvent(
  events: WsEventEnvelope[],
  predicate: (event: WsEventEnvelope) => boolean,
  timeoutMs = 5_000,
): Promise<WsEventEnvelope> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = events.find(predicate);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for WS event. Seen: ${events.map((e) => e.type).join(', ')}`);
}

describe('Code Sessions (Phase 6 Milestone 3)', () => {
  let tmpDir: string;
  let workspaceRoot: string;
  let appInternalRoot: string;
  let storage: StorageProvider;
  let runningDaemon: RunningDaemon | null = null;
  let token: string;
  let headers: Record<string, string>;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'singularity-cs-test-'));
    workspaceRoot = path.join(tmpDir, 'workspace');
    appInternalRoot = path.join(tmpDir, 'internal');
    await fs.promises.mkdir(workspaceRoot, { recursive: true });
    await fs.promises.mkdir(appInternalRoot, { recursive: true });

    const dbPath = path.join(appInternalRoot, 'test.db');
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
    userAgentsDir?: string;
  }) {
    const driverMap = new Map(opts.drivers.map((d) => [d.id, d]));
    const runtime: ProviderRuntimeAdapter = {
      listDrivers: () => opts.drivers,
      getDriver: (id) => driverMap.get(id),
    };
    const auth = new LocalTokenAuthStrategy(token, 'ws_default');
    runningDaemon = await startDaemonServer({
      port: 0,
      startWebhookListener: false,
      storage,
      auth,
      runtime,
      isolator: new NoopIsolator(),
      secretStore: new InMemorySecretStore(),
      appInternalRoot,
      gitWorktree: opts.gitWorktree,
      userAgentsDir: opts.userAgentsDir,
    });

    const initRes = await fetch(`${runningDaemon.url}/api/v1/system/initialize`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'Test Workspace',
        rootPath: workspaceRoot,
        baseSystemPrompt: 'UNIQUE_WORKSPACE_BASE_PROMPT_NEVER_LEAK',
      }),
    });
    expect(initRes.status).toBe(200);
    return runningDaemon;
  }

  async function createProfile(
    daemon: RunningDaemon,
    driverId: string,
    name: string,
    supportsCodeMode = false,
  ): Promise<ProviderProfile> {
    const res = await fetch(`${daemon.url}/api/v1/providers/profiles`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ driverId, name }),
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as ProviderProfile;
    if (supportsCodeMode) {
      return storage.repos.providerProfiles.upsert({
        ...created,
        capabilities: { ...created.capabilities, supportsCodeMode: true, supportsMcpHttp: true },
      });
    }
    return storage.repos.providerProfiles.upsert({
      ...created,
      capabilities: { ...created.capabilities, supportsMcpHttp: true },
    });
  }

  async function registerProject(
    daemon: RunningDaemon,
    repoPath: string,
    name?: string,
  ): Promise<RegisterProjectResponse> {
    const res = await fetch(`${daemon.url}/api/v1/projects`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: repoPath, ...(name ? { name } : {}) }),
    });
    expect(res.status).toBe(201);
    return (await res.json()) as RegisterProjectResponse;
  }

  it('runs a full root Code Session turn with WS streaming, persisted blocks, and turn-scoped writer lock release', async () => {
    let sawWriterDuringTurn = false;
    let releaseTurn!: () => void;
    const turnGate = new Promise<void>((r) => {
      releaseTurn = r;
    });

    const driver = createMockDriver({
      id: 'mock-a',
      onPrompt: async (_text, params, turnId) => {
        // Check lock is 'writer' while turn is running
        const wtList = await storage.repos.worktrees.listByWorkspace('ws_default');
        const managedWt = wtList.find((w) => w.origin === 'managed')!;
        const mounts = await storage.repos.codeSessions.listMountsByWorktree(managedWt.id);
        sawWriterDuringTurn = mounts.some((m) => m.role === 'writer');

        params.onEvent?.({
          type: 'tool.started',
          turnId: turnId ?? 't1',
          callId: 'call_1',
          name: 'read_file',
          input: { path: 'README.md' },
        });
        params.onEvent?.({
          type: 'message.delta',
          turnId: turnId ?? 't1',
          delta: 'Hello from Code Session!',
        });
        await turnGate;
        params.onEvent?.({
          type: 'tool.completed',
          turnId: turnId ?? 't1',
          callId: 'call_1',
          status: 'completed',
          output: 'ok',
        });
        params.onEvent?.({
          type: 'turn.completed',
          turnId: turnId ?? 't1',
        });
      },
    });

    const daemon = await bootDaemon({ drivers: [driver] });
    const profile = await createProfile(daemon, 'mock-a', 'Driver A');
    const repoPath = await initTempGitRepo(tmpDir, 'alpha-repo');
    const registered = await registerProject(daemon, repoPath, 'Alpha Repo');
    const { ws, events } = await connectWs(daemon.url, token);

    const createRes = await fetch(`${daemon.url}/api/v1/code-sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: registered.project.id,
        providerProfileId: profile.id,
        prompt: 'Inspect the README and summarize it',
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as CreateCodeSessionResponse;
    expect(created.codeSession.parentCodeSessionId).toBeNull();
    expect(created.codeSession.lifecycle).toBe('collaborative');
    expect(created.codeSession.autonomyPolicy).toBe('code_default');
    expect(created.codeSession.codeMode).toBe('unsupported');
    expect(created.mounts).toHaveLength(1);
    expect(created.mounts[0]!.worktree.origin).toBe('managed');
    expect(created.codeSession.title).toBe('Inspect the README and summarize it');
    expect(created.codeSession.slug).toBe('inspect-the-readme-and-summarize-it');
    expect(created.mounts[0]!.worktree.branch).toMatch(/^singularity\/[a-z]+-[a-z]+-[a-z]+-\d{2}$/);
    expect(created.mounts[0]!.worktree.branch).not.toContain('inspect-the-readme');
    expect(path.basename(created.mounts[0]!.worktree.path)).toBe(
      created.mounts[0]!.worktree.branch!.slice('singularity/'.length),
    );

    await waitForEvent(events, (e) => e.type === 'code_session.turn_delta');
    await waitForEvent(events, (e) => e.type === 'code_session.turn_block');
    expect(sawWriterDuringTurn).toBe(true);

    releaseTurn();
    await waitForEvent(events, (e) => e.type === 'code_session.turn_completed');

    // Give finally block a tick to release lock
    await waitForEvent(
      events,
      (e) =>
        e.type === 'code_session.updated' &&
        (e.payload as { runtimeState?: string }).runtimeState === 'idle',
    );

    const detailRes = await fetch(`${daemon.url}/api/v1/code-sessions/${created.codeSession.id}`, {
      headers,
    });
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as GetCodeSessionResponse;
    expect(detail.runtimeState).toBe('idle');
    expect(detail.mounts[0]!.role).toBe('reader');

    const msgsRes = await fetch(
      `${daemon.url}/api/v1/code-sessions/${created.codeSession.id}/messages`,
      { headers },
    );
    expect(msgsRes.status).toBe(200);
    const msgsBody = (await msgsRes.json()) as { messages: CodeMessage[]; hasMore: boolean };
    expect(msgsBody.messages).toHaveLength(2);
    expect(msgsBody.messages[0]!.authorKind).toBe('human');
    expect(msgsBody.messages[1]!.authorKind).toBe('provider');
    expect(msgsBody.messages[1]!.status).toBe('completed');
    expect(msgsBody.messages[1]!.contentMd).toBe('Hello from Code Session!');
    expect(msgsBody.messages[1]!.blocks.some((b) => b.kind === 'tool_call')).toBe(true);

    // Ensure session pointer was persisted with botId: null & contextType: 'code_session'
    const pointer = await storage.repos.sessions.getByKey(
      'ws_default',
      null,
      'code_session',
      created.codeSession.id,
    );
    expect(pointer).not.toBeNull();
    expect(pointer!.botId).toBeNull();
    expect(pointer!.contextType).toBe('code_session');

    ws.close();
  });

  it('returns 409 WORKTREE_LOCKED naming the lock holder and supports stop cancelling approval & releasing lock', async () => {
    let promptStartedResolve!: () => void;
    const promptStarted = new Promise<void>((r) => {
      promptStartedResolve = r;
    });

    const driver = createMockDriver({
      id: 'mock-lock',
      onPrompt: async (_text, params, turnId, cancelSignal) => {
        promptStartedResolve();
        // Trigger a pending approval so stop must cancel it
        const permPromise = params.onPermissionRequest?.({
          requestId: 'req_1',
          turnId: turnId ?? 't1',
          acpSessionId: 'acp_1',
          category: 'shell',
          title: 'Run dangerous command',
          payload: { command: 'rm -rf /tmp/nonexistent-singularity' },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        });

        await new Promise<void>((resolve) => {
          cancelSignal.onCancel(resolve);
          if (cancelSignal.cancelled) resolve();
        });
        await permPromise;
        params.onEvent?.({
          type: 'turn.interrupted',
          turnId: turnId ?? 't1',
          reason: 'cancelled',
        });
      },
    });

    const daemon = await bootDaemon({ drivers: [driver] });
    await createProfile(daemon, 'mock-lock', 'Lock Driver');
    const repoPath = await initTempGitRepo(tmpDir, 'lock-repo');
    const registered = await registerProject(daemon, repoPath, 'Lock Repo');
    const { ws, events } = await connectWs(daemon.url, token);

    // Session A mounts primary worktree (createWorktree: false)
    const resA = await fetch(`${daemon.url}/api/v1/code-sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: registered.project.id,
        title: 'Session Alpha',
        prompt: 'Hold lock',
        createWorktree: false,
      }),
    });
    expect(resA.status).toBe(201);
    const createdA = (await resA.json()) as CreateCodeSessionResponse;

    await promptStarted;
    await waitForEvent(events, (e) => e.type === 'approval.created');

    // Session B tries to start a turn writing to the same primary worktree -> 409 naming Session Alpha
    const resB = await fetch(`${daemon.url}/api/v1/code-sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: registered.project.id,
        title: 'Session Beta',
        prompt: 'Should conflict',
        worktreeId: registered.primaryWorktree.id,
      }),
    });
    expect(resB.status).toBe(409);
    const errB = (await resB.json()) as {
      code: string;
      lockedByCodeSessionId: string;
      lockedByTitle: string;
    };
    expect(errB.code).toBe('WORKTREE_LOCKED');
    expect(errB.lockedByCodeSessionId).toBe(createdA.codeSession.id);
    expect(errB.lockedByTitle).toBe('Session Alpha');

    // Stop Session A
    const stopRes = await fetch(
      `${daemon.url}/api/v1/code-sessions/${createdA.codeSession.id}/stop`,
      { method: 'POST', headers },
    );
    expect(stopRes.status).toBe(200);
    const stopBody = (await stopRes.json()) as StopCodeSessionResponse;
    expect(stopBody.stopped).toBe(true);
    expect(stopBody.turnId).toBe(createdA.turnId);

    // Pending approval expired, message interrupted, writer lock released
    const detailA = (await (
      await fetch(`${daemon.url}/api/v1/code-sessions/${createdA.codeSession.id}`, { headers })
    ).json()) as GetCodeSessionResponse;
    expect(detailA.runtimeState).toBe('idle');
    expect(detailA.mounts[0]!.role).toBe('reader');
    expect(detailA.pendingApprovals).toHaveLength(0);

    const msgsA = (await (
      await fetch(`${daemon.url}/api/v1/code-sessions/${createdA.codeSession.id}/messages`, {
        headers,
      })
    ).json()) as { messages: CodeMessage[] };
    expect(msgsA.messages[1]!.status).toBe('interrupted');

    ws.close();
  });

  it('recovers crashed Code Session messages, writer locks, session pointers, and approvals on boot', async () => {
    const repoPath = await initTempGitRepo(tmpDir, 'recovery-repo');
    const now = new Date().toISOString();
    await storage.repos.workspaces.upsert({
      id: 'ws_rec',
      name: 'Recovery WS',
      rootPath: workspaceRoot,
      baseSystemPrompt: 'prompt',
      maxAutonomousHops: 6,
      isolationGlobalEnabled: false,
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
      },
      initialized: true,
      createdAt: now,
      updatedAt: now,
    });
    await storage.repos.providerProfiles.upsert({
      id: 'prof_rec',
      workspaceId: 'ws_rec',
      driverId: 'mock',
      name: 'Mock',
      commandOverride: null,
      args: [],
      defaultModel: null,
      defaultReasoningLevel: null,
      envSecretRefs: {},
      capabilities: {
        supportsLoadSession: false,
        supportsSystemPrompt: 'append',
        supportsMcpStdio: true,
        supportsMcpHttp: false,
        supportsMultimodal: false,
        supportsModelSelection: false,
        supportsPermissionRequests: true,
      },
      modelCatalog: {
        modelConfigId: null,
        currentModelId: null,
        models: [],
        reasoningConfigId: null,
        reasoningLabel: null,
        currentReasoningLevel: null,
        reasoningLevels: [],
        probedAt: null,
      },
      authStatus: 'authenticated',
      createdAt: now,
      updatedAt: now,
    });
    await storage.repos.projects.upsert({
      id: 'proj_rec',
      workspaceId: 'ws_rec',
      name: 'Recovery',
      rootPath: repoPath,
      primaryWorktreeId: null,
      defaultBranch: 'main',
      createdAt: now,
    });
    await storage.repos.worktrees.upsert({
      id: 'wt_rec',
      workspaceId: 'ws_rec',
      projectId: 'proj_rec',
      origin: 'mounted',
      path: repoPath,
      branch: 'main',
      createdByCodeSessionId: null,
      createdAt: now,
    });
    await storage.repos.codeSessions.upsert({
      id: 'cs_rec',
      workspaceId: 'ws_rec',
      parentCodeSessionId: null,
      title: 'Crashed Session',
      slug: 'crashed-session',
      lifecycle: 'collaborative',
      providerProfileId: 'prof_rec',
      model: null,
      effort: null,
      autonomyPolicy: 'code_default',
      codeMode: 'unsupported',
      status: 'active',
      briefJson: null,
      linkedConversationId: null,
      linkedBotId: null,
      createdAt: now,
      updatedAt: now,
    });
    await storage.repos.codeSessions.upsertMount({
      workspaceId: 'ws_rec',
      codeSessionId: 'cs_rec',
      worktreeId: 'wt_rec',
      role: 'writer',
      mountedAt: now,
    });
    await storage.repos.codeMessages.upsert({
      id: 'cmsg_stream',
      workspaceId: 'ws_rec',
      codeSessionId: 'cs_rec',
      counterpartCodeSessionId: null,
      authorKind: 'provider',
      authorId: null,
      turnId: 'cturn_1',
      status: 'streaming',
      contentMd: 'partial output',
      blocks: [],
      createdAt: now,
    });
    await storage.repos.sessions.upsert({
      id: 'sess_cs_rec',
      workspaceId: 'ws_rec',
      botId: null,
      contextType: 'code_session',
      contextId: 'cs_rec',
      providerProfileId: 'prof_rec',
      acpSessionId: 'acp_warm_1',
      state: 'warm',
      lastActiveAt: now,
      createdAt: now,
    });
    await storage.repos.approvals.upsert({
      id: 'appr_cs_rec',
      workspaceId: 'ws_rec',
      botId: null,
      codeSessionId: 'cs_rec',
      conversationId: null,
      messageId: 'cmsg_stream',
      routineRunId: null,
      category: 'shell',
      title: 'Pending CS approval',
      payload: { command: 'git push' },
      status: 'pending',
      resolvedByActorId: null,
      resolutionNote: null,
      createdAt: now,
      resolvedAt: null,
    });

    const summary = await runBootCrashRecovery({ storage, workspaceId: 'ws_rec' });
    expect(summary.interruptedCodeMessages).toBe(1);
    expect(summary.releasedWriterLocks).toBe(1);
    expect(summary.parkedCodeSessions).toBe(1);
    expect(summary.parkedSessions).toBe(1);
    expect(summary.expiredApprovals).toBe(1);

    const msg = await storage.repos.codeMessages.getById('cmsg_stream');
    expect(msg?.status).toBe('interrupted');
    expect(msg?.contentMd).toBe('partial output');

    const mounts = await storage.repos.codeSessions.listMounts('cs_rec');
    expect(mounts[0]!.role).toBe('reader');

    const sess = await storage.repos.sessions.getByKey('ws_rec', null, 'code_session', 'cs_rec');
    expect(sess?.state).toBe('parked');

    const appr = await storage.repos.approvals.getById('appr_cs_rec');
    expect(appr?.status).toBe('expired');
  });

  it('enforces provider context hygiene: workspace MCP & skills + writable-first repo instructions, no workspace/bot rules, skipFallbackFile=true', async () => {
    const capturedSpawns: SpawnSessionParams[] = [];
    const driver = createMockDriver({
      id: 'mock-hygiene',
      onSpawn: (params) => capturedSpawns.push(params),
    });

    // Write workspace AGENTS.md (MUST NOT leak into Code Session)
    await fs.promises.writeFile(
      path.join(workspaceRoot, 'AGENTS.md'),
      'WORKSPACE_AGENTS_SENTINEL_MUST_NOT_LEAK',
      'utf8',
    );
    // Write a workspace Skill at <root>/shared/skills/ (MUST be included)
    const skillDir = path.join(workspaceRoot, 'shared', 'skills', 'code-review');
    await fs.promises.mkdir(skillDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: code-review\ndescription: Review diffs carefully\n---\nCheck edge cases.\n',
      'utf8',
    );
    // Write a Bot-local Skill (MUST NOT leak into Code Session)
    const botSkillDir = path.join(workspaceRoot, 'bots', 'helper-bot', 'skills', 'bot-only-skill');
    await fs.promises.mkdir(botSkillDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(botSkillDir, 'SKILL.md'),
      '---\nname: bot-only-skill\ndescription: Private bot skill\n---\nSecret.\n',
      'utf8',
    );

    const daemon = await bootDaemon({ drivers: [driver] });
    const prof = await createProfile(daemon, 'mock-hygiene', 'Hygiene Driver');

    // Add a Bot with unique instructions & MCP override disabling the workspace MCP server
    const botRes = await fetch(`${daemon.url}/api/v1/bots`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        slug: 'helper-bot',
        name: 'Helper Bot',
        avatar: { kind: 'emoji', value: '🤖' },
        defaultProviderProfileId: prof.id,
        instructions: 'BOT_INSTRUCTION_SENTINEL_MUST_NOT_LEAK',
      }),
    });
    expect(botRes.status).toBe(201);
    const bot = (await botRes.json()) as { id: string };

    // Add an enabled Workspace MCP server
    const mcpRes = await fetch(`${daemon.url}/api/v1/mcp-servers`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'workspace-tools',
        config: {
          id: 'workspace-tools',
          transport: 'stdio',
          command: 'node',
          args: ['-e', 'console.log("ok")'],
          env: {},
        },
        enabled: true,
      }),
    });
    expect(mcpRes.status).toBe(201);

    // Disable that MCP server on the Bot (Code Session must STILL receive it!)
    const createdMcp = (await mcpRes.json()) as { id: string };
    await fetch(`${daemon.url}/api/v1/bots/${bot.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ mcpOverrides: { [createdMcp.id]: false } }),
    });

    const repoWritable = await initTempGitRepo(tmpDir, 'writable-repo', {
      'AGENTS.md': 'WRITABLE_REPO_AGENTS_SENTINEL',
    });
    const repoReadOnly = await initTempGitRepo(tmpDir, 'readonly-repo', {
      'CLAUDE.md': 'READONLY_REPO_CLAUDE_SENTINEL',
    });
    const projWritable = await registerProject(daemon, repoWritable, 'Writable Repo');
    const projReadOnly = await registerProject(daemon, repoReadOnly, 'ReadOnly Repo');
    const { ws, events } = await connectWs(daemon.url, token);

    const createRes = await fetch(`${daemon.url}/api/v1/code-sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: projWritable.project.id,
        prompt: 'First turn',
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as CreateCodeSessionResponse;
    await waitForEvent(events, (e) => e.type === 'code_session.turn_completed');

    // Mount the read-only repo
    const mountRes = await fetch(
      `${daemon.url}/api/v1/code-sessions/${created.codeSession.id}/mounts`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          projectId: projReadOnly.project.id,
          worktreeId: projReadOnly.primaryWorktree.id,
        }),
      },
    );
    expect(mountRes.status).toBe(201);

    // Evict warm session so next turn re-spawns with updated mounts and fresh systemPrompt
    await daemon.codeSessionOrchestrator.updateCodeSession(
      'ws_default',
      created.codeSession.id,
      {},
    );
    await daemon.codeSessionOrchestrator.closeAllSessions();

    // Wait briefly then send turn writing ONLY to the writable repo worktree
    const writableWtId = created.mounts[0]!.worktree.id;
    const sendRes = await fetch(
      `${daemon.url}/api/v1/code-sessions/${created.codeSession.id}/messages`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          contentMd: 'Second turn checking hygiene',
          writeWorktreeIds: [writableWtId],
        }),
      },
    );
    expect(sendRes.status).toBe(202);
    await waitForEvent(
      events,
      (e) =>
        e.type === 'code_session.turn_completed' &&
        (e.payload as { turnId: string }).turnId !== created.turnId,
    );

    const spawn = capturedSpawns[capturedSpawns.length - 1]!;
    expect(spawn.systemPrompt?.skipFallbackFile).toBe(true);
    const promptText = spawn.systemPrompt?.text ?? '';
    expect(promptText).toContain('code-review');
    expect(promptText).toContain('WRITABLE_REPO_AGENTS_SENTINEL');
    expect(promptText).toContain('READONLY_REPO_CLAUDE_SENTINEL');
    // Writable mount MUST appear before read-only mount
    expect(promptText.indexOf('WRITABLE_REPO_AGENTS_SENTINEL')).toBeLessThan(
      promptText.indexOf('READONLY_REPO_CLAUDE_SENTINEL'),
    );
    // Forbidden sentinels MUST NOT appear
    expect(promptText).not.toContain('UNIQUE_WORKSPACE_BASE_PROMPT_NEVER_LEAK');
    expect(promptText).not.toContain('WORKSPACE_AGENTS_SENTINEL_MUST_NOT_LEAK');
    expect(promptText).not.toContain('BOT_INSTRUCTION_SENTINEL_MUST_NOT_LEAK');
    expect(promptText).not.toContain('bot-only-skill');
    expect(promptText).toContain(PROVIDER_MEMORY_DENY_RULE);
    expect(promptText).toContain(
      'Bot durable notes and preferences go in the Bot memory or private path, not in provider memory stores (~/.grok/, ~/.gemini/, ~/.claude/, ~/.codex/).',
    );
    expect(promptText).toContain(
      'Provider runtime directories remain available for provider-managed state, plans, and temporary files.',
    );

    // MCP servers include workspace-tools and NEVER include singularity-harness
    expect(spawn.mcpServers.some((s) => s.id === 'workspace-tools')).toBe(true);
    expect(spawn.mcpServers.some((s) => s.id === 'singularity-harness')).toBe(false);

    // No .singularity-instructions.md written into worktree
    expect(
      fs.existsSync(path.join(created.mounts[0]!.worktree.path, '.singularity-instructions.md')),
    ).toBe(false);

    ws.close();
  });

  it('handles provider handoff via PATCH without Approval and rejects unsupported codeMode=on with 400', async () => {
    const promptsSeen: Array<{ driverId: string; text: string }> = [];
    const driverA = createMockDriver({
      id: 'driver-a',
      displayName: 'Driver Alpha',
      supportsCodeMode: false,
      onPrompt: async (text, params, turnId) => {
        promptsSeen.push({ driverId: 'driver-a', text });
        params.onEvent?.({ type: 'message.delta', turnId: turnId ?? 't', delta: 'Reply from A' });
        params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't' });
      },
    });
    const driverB = createMockDriver({
      id: 'driver-b',
      displayName: 'Driver Beta',
      supportsCodeMode: true,
      onPrompt: async (text, params, turnId) => {
        promptsSeen.push({ driverId: 'driver-b', text });
        params.onEvent?.({ type: 'message.delta', turnId: turnId ?? 't', delta: 'Reply from B' });
        params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't' });
      },
    });

    const daemon = await bootDaemon({ drivers: [driverA, driverB] });
    const profA = await createProfile(daemon, 'driver-a', 'Driver Alpha', false);
    const profB = await createProfile(daemon, 'driver-b', 'Driver Beta', true);
    const repoPath = await initTempGitRepo(tmpDir, 'handoff-repo');
    const proj = await registerProject(daemon, repoPath, 'Handoff Repo');
    const { ws, events } = await connectWs(daemon.url, token);

    const created = (await (
      await fetch(`${daemon.url}/api/v1/code-sessions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          projectId: proj.project.id,
          providerProfileId: profA.id,
          prompt: 'Original question for Alpha',
        }),
      })
    ).json()) as CreateCodeSessionResponse;
    await waitForEvent(events, (e) => e.type === 'code_session.turn_completed');

    // Setting codeMode: 'on' on unsupported driver returns 400
    const badCodeMode = await fetch(
      `${daemon.url}/api/v1/code-sessions/${created.codeSession.id}`,
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ codeMode: 'on' }),
      },
    );
    expect(badCodeMode.status).toBe(400);

    // Switching providerProfileId triggers handoff with NO approval
    const patchRes = await fetch(`${daemon.url}/api/v1/code-sessions/${created.codeSession.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ providerProfileId: profB.id }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as UpdateCodeSessionResponse;
    expect(patched.handoffTriggered).toBe(true);
    expect(patched.codeSession.providerProfileId).toBe(profB.id);
    expect(patched.codeSession.codeMode).toBe('off');

    const handoffEvent = await waitForEvent(events, (e) => e.type === 'code_session.handoff');
    expect((handoffEvent.payload as { toProviderProfileName: string }).toProviderProfileName).toBe(
      'Driver Beta',
    );

    const approvalsBefore = await storage.repos.approvals.list('ws_default');
    expect(approvalsBefore).toHaveLength(0);

    // Next turn injects <session_handoff> containing prior conversation
    const sendRes = await fetch(
      `${daemon.url}/api/v1/code-sessions/${created.codeSession.id}/messages`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ contentMd: 'Follow up for Beta' }),
      },
    );
    expect(sendRes.status).toBe(202);
    const sent = (await sendRes.json()) as SendCodeMessageResponse;
    await waitForEvent(
      events,
      (e) =>
        e.type === 'code_session.turn_completed' &&
        (e.payload as { turnId: string }).turnId === sent.turnId,
    );

    const betaPrompt = promptsSeen.find((p) => p.driverId === 'driver-b');
    expect(betaPrompt?.text).toContain('<session_handoff');
    expect(betaPrompt?.text).toContain('Original question for Alpha');
    expect(betaPrompt?.text).toContain('Reply from A');
    expect(betaPrompt?.text).toContain('Follow up for Beta');

    ws.close();
  });

  it('POST /api/v1/system/stop-all stops both an active Bot turn and an active Code Session turn', async () => {
    let botStartedResolve!: () => void;
    const botStarted = new Promise<void>((r) => {
      botStartedResolve = r;
    });
    let csStartedResolve!: () => void;
    const csStarted = new Promise<void>((r) => {
      csStartedResolve = r;
    });

    const driver = createMockDriver({
      id: 'mock-stop-all',
      onPrompt: async (text, params, turnId, cancelSignal) => {
        if (text.includes('bot-turn')) botStartedResolve();
        if (text.includes('cs-turn')) csStartedResolve();
        await new Promise<void>((resolve) => {
          cancelSignal.onCancel(resolve);
          if (cancelSignal.cancelled) resolve();
        });
        params.onEvent?.({
          type: 'turn.interrupted',
          turnId: turnId ?? 't',
          reason: 'stop-all',
        });
      },
    });

    const daemon = await bootDaemon({ drivers: [driver] });
    const prof = await createProfile(daemon, 'mock-stop-all', 'StopAll Driver');

    // Create bot & direct chat
    const botRes = await fetch(`${daemon.url}/api/v1/bots`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        slug: 'runner',
        name: 'Runner',
        avatar: { kind: 'emoji', value: '🏃' },
        defaultProviderProfileId: prof.id,
      }),
    });
    expect(botRes.status).toBe(201);
    const bot = (await botRes.json()) as { id: string };

    const convRes = await fetch(`${daemon.url}/api/v1/conversations`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        kind: 'direct_chat',
        title: 'Runner DM',
        defaultResponderBotId: bot.id,
        memberBotIds: [bot.id],
      }),
    });
    expect(convRes.status).toBe(201);
    const conv = (await convRes.json()) as { id: string };

    const msgRes = await fetch(`${daemon.url}/api/v1/conversations/${conv.id}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ contentMd: 'long running bot-turn' }),
    });
    expect(msgRes.status).toBe(201);

    const repoPath = await initTempGitRepo(tmpDir, 'stopall-repo');
    const proj = await registerProject(daemon, repoPath, 'StopAll Repo');
    await fetch(`${daemon.url}/api/v1/code-sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: proj.project.id,
        providerProfileId: prof.id,
        prompt: 'long running cs-turn',
      }),
    });

    await Promise.all([botStarted, csStarted]);

    const stopAllRes = await fetch(`${daemon.url}/api/v1/system/stop-all`, {
      method: 'POST',
      headers,
    });
    expect(stopAllRes.status).toBe(200);
    const body = (await stopAllRes.json()) as StopAllResponse;
    expect(body).toEqual({
      ok: true,
      cancelledCount: 2,
      stoppedBotTurns: 1,
      stoppedCodeSessionTurns: 1,
    });
  });

  it('enforces multi-dirty 409 check, shared managed worktree protection, forceDirty archive/delete, and reopen with branch warning', async () => {
    const driver = createMockDriver({ id: 'mock-arch' });
    const daemon = await bootDaemon({ drivers: [driver] });
    await createProfile(daemon, 'mock-arch', 'Archive Driver');

    const repo1 = await initTempGitRepo(tmpDir, 'repo-one');
    const repo2 = await initTempGitRepo(tmpDir, 'repo-two');
    const proj1 = await registerProject(daemon, repo1, 'Repo One');
    const proj2 = await registerProject(daemon, repo2, 'Repo Two');
    const { ws, events } = await connectWs(daemon.url, token);

    const createdA = (await (
      await fetch(`${daemon.url}/api/v1/code-sessions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          projectId: proj1.project.id,
          title: 'Multi Worktree Session',
          prompt: 'Start',
        }),
      })
    ).json()) as CreateCodeSessionResponse;
    await waitForEvent(events, (e) => e.type === 'code_session.turn_completed');

    // Add a second managed worktree from repo-two
    const mount2Res = await fetch(
      `${daemon.url}/api/v1/code-sessions/${createdA.codeSession.id}/mounts`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          projectId: proj2.project.id,
          createWorktree: true,
        }),
      },
    );
    expect(mount2Res.status).toBe(201);
    const mount2 = (await mount2Res.json()) as {
      worktree: { id: string; path: string; branch: string | null };
    };

    const wt1 = createdA.mounts[0]!.worktree;
    const wt2 = mount2.worktree;

    // Dirty BOTH managed worktrees
    await fs.promises.writeFile(path.join(wt1.path, 'dirty1.txt'), 'uncommitted 1', 'utf8');
    await fs.promises.writeFile(path.join(wt2.path, 'dirty2.txt'), 'uncommitted 2', 'utf8');

    // Archive without forceDirty -> 409 DIRTY_WORKTREES listing BOTH dirty managed worktrees
    const archFail = await fetch(
      `${daemon.url}/api/v1/code-sessions/${createdA.codeSession.id}/archive`,
      { method: 'POST', headers },
    );
    expect(archFail.status).toBe(409);
    const dirtyBody = (await archFail.json()) as {
      code: string;
      dirtyWorktrees: DirtyWorktreeInfo[];
    };
    expect(dirtyBody.code).toBe('DIRTY_WORKTREES');
    expect(dirtyBody.dirtyWorktrees.map((d) => d.worktreeId).sort()).toEqual(
      [wt1.id, wt2.id].sort(),
    );

    // Mount wt1 onto a second active Session B -> wt1 is shared and MUST survive A's archive
    const createdB = (await (
      await fetch(`${daemon.url}/api/v1/code-sessions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          projectId: proj1.project.id,
          title: 'Sharing Session',
          prompt: 'Share wt1',
          worktreeId: wt1.id,
        }),
      })
    ).json()) as CreateCodeSessionResponse;
    await waitForEvent(
      events,
      (e) =>
        e.type === 'code_session.turn_completed' &&
        (e.payload as { turnId: string }).turnId === createdB.turnId,
    );

    // Archive Session A with forceDirty: true -> removes wt2 ONLY, keeps shared wt1 and local branches!
    const archOk = await fetch(
      `${daemon.url}/api/v1/code-sessions/${createdA.codeSession.id}/archive`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ forceDirty: true }),
      },
    );
    expect(archOk.status).toBe(200);
    const archivedA = (await archOk.json()) as ArchiveCodeSessionResponse;
    expect(archivedA.codeSession.status).toBe('archived');
    expect(archivedA.removedWorktreeIds).toEqual([wt2.id]);
    expect(fs.existsSync(wt1.path)).toBe(true);
    expect(fs.existsSync(wt2.path)).toBe(false);

    // Delete wt2's branch in repo2 to test reopen warning; keep wt1's branch intact
    // First confirm wt2 branch still exists before deleting it
    const branchesBefore = await git(repo2, ['branch', '--list', wt2.branch!]);
    expect(branchesBefore).toContain(wt2.branch!);
    await git(repo2, ['branch', '-D', wt2.branch!]);

    // Reopen Session A -> emits warning for deleted branch of wt2, restores wt1 & transcript
    const reopenRes = await fetch(
      `${daemon.url}/api/v1/code-sessions/${createdA.codeSession.id}/reopen`,
      { method: 'POST', headers },
    );
    expect(reopenRes.status).toBe(200);
    const reopenedA = (await reopenRes.json()) as ReopenCodeSessionResponse;
    expect(reopenedA.codeSession.status).toBe('active');
    expect(reopenedA.warnings.length).toBeGreaterThanOrEqual(1);
    expect(reopenedA.warnings[0]).toContain(wt2.branch!);
    expect(reopenedA.mounts.map((m) => m.worktreeId)).toEqual([wt1.id]);

    // Archive Session A again (wt1 still shared with B -> not removed), then delete Session B (last active -> removes wt1!)
    await fetch(`${daemon.url}/api/v1/code-sessions/${createdA.codeSession.id}/archive`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ forceDirty: true }),
    });
    expect(fs.existsSync(wt1.path)).toBe(true);

    const delB = await fetch(
      `${daemon.url}/api/v1/code-sessions/${createdB.codeSession.id}?forceDirty=true`,
      { method: 'DELETE', headers },
    );
    expect(delB.status).toBe(200);
    const deletedB = (await delB.json()) as DeleteCodeSessionResponse;
    expect(deletedB.deleted).toBe(true);
    expect(deletedB.removedWorktreeIds).toEqual([wt1.id]);
    expect(fs.existsSync(wt1.path)).toBe(false);

    // Reopen Session A now that wt1's directory is gone but its branch STILL exists -> recreates wt1!
    const reopenAgain = (await (
      await fetch(`${daemon.url}/api/v1/code-sessions/${createdA.codeSession.id}/reopen`, {
        method: 'POST',
        headers,
      })
    ).json()) as ReopenCodeSessionResponse;
    expect(reopenAgain.warnings).toHaveLength(0);
    expect(fs.existsSync(wt1.path)).toBe(true);

    ws.close();
  });

  it('serves global search hits for projects & codeSessions plus worktree files, diff, and pr-status endpoints', async () => {
    const baseRunner: ExecFileRunner = async (file, args, options) => {
      if (file === 'gh' && args[0] === 'pr' && args[1] === 'view') {
        return {
          stdout: JSON.stringify({
            number: 42,
            title: 'Add Singularity Code Sessions',
            url: 'https://github.com/org/repo/pull/42',
            state: 'OPEN',
            isDraft: false,
            reviewDecision: 'APPROVED',
            statusCheckRollup: [{ conclusion: 'SUCCESS', status: 'COMPLETED' }],
          }),
          stderr: '',
        };
      }
      const res = await execFileAsync(file, args, {
        cwd: options?.cwd,
        timeout: options?.timeout,
        encoding: 'utf8',
      });
      return { stdout: String(res.stdout), stderr: String(res.stderr) };
    };

    const driver = createMockDriver({ id: 'mock-inspect' });
    const daemon = await bootDaemon({
      drivers: [driver],
      gitWorktree: new GitWorktreeService({ execFile: baseRunner }),
    });
    await createProfile(daemon, 'mock-inspect', 'Inspect Driver');

    const repoPath = await initTempGitRepo(tmpDir, 'nebula-service', {
      'src/index.ts': 'export const answer = 42;\n',
    });
    const proj = await registerProject(daemon, repoPath, 'Nebula Service');
    const { ws, events } = await connectWs(daemon.url, token);

    const created = (await (
      await fetch(`${daemon.url}/api/v1/code-sessions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          projectId: proj.project.id,
          title: 'Nebula Refactor',
          prompt: 'Refactor nebula handler',
        }),
      })
    ).json()) as CreateCodeSessionResponse;
    await waitForEvent(events, (e) => e.type === 'code_session.turn_completed');

    // Global search returns both matching project & codeSession
    const searchRes = await fetch(`${daemon.url}/api/v1/search?q=nebula`, { headers });
    expect(searchRes.status).toBe(200);
    const search = (await searchRes.json()) as GlobalSearchResponse;
    expect(search.projects.map((p) => p.id)).toContain(proj.project.id);
    expect(search.codeSessions.map((s) => s.id)).toContain(created.codeSession.id);
    expect(search.codeSessions[0]!.projectIds).toContain(proj.project.id);

    const wt = created.mounts[0]!.worktree;
    await fs.promises.writeFile(
      path.join(wt.path, 'src', 'index.ts'),
      'export const answer = 99;\n',
      'utf8',
    );
    await fs.promises.writeFile(path.join(wt.path, 'new-note.md'), 'hello\n', 'utf8');

    // Files endpoint
    const filesRes = await fetch(
      `${daemon.url}/api/v1/code-sessions/${created.codeSession.id}/worktrees/${wt.id}/files?path=src`,
      { headers },
    );
    expect(filesRes.status).toBe(200);
    const filesBody = (await filesRes.json()) as { entries: WorktreeFileEntry[] };
    expect(filesBody.entries.map((e) => e.name)).toContain('index.ts');

    // Diff endpoint
    const diffRes = await fetch(
      `${daemon.url}/api/v1/code-sessions/${created.codeSession.id}/worktrees/${wt.id}/diff`,
      { headers },
    );
    expect(diffRes.status).toBe(200);
    const diff = (await diffRes.json()) as WorktreeDiffResponse;
    expect(diff.unstaged).toContain('export const answer = 99;');
    expect(diff.untracked).toContain('new-note.md');
    expect(diff.summary.filesChanged).toBe(2);

    // PR status endpoint
    const prRes = await fetch(
      `${daemon.url}/api/v1/code-sessions/${created.codeSession.id}/pr-status?refresh=1`,
      { headers },
    );
    expect(prRes.status).toBe(200);
    const prBody = (await prRes.json()) as CodeSessionPrStatusResponse;
    expect(prBody.ghAvailable).toBe(true);
    expect(prBody.worktrees[wt.id]?.number).toBe(42);
    expect(prBody.worktrees[wt.id]?.checksStatus).toBe('passing');

    // List endpoint returns summary with mounts, runtimeState, pendingApprovalCount
    const listRes = await fetch(
      `${daemon.url}/api/v1/code-sessions?status=active&projectId=${proj.project.id}`,
      { headers },
    );
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { codeSessions: CodeSessionSummary[] };
    expect(listBody.codeSessions).toHaveLength(1);
    expect(listBody.codeSessions[0]!.pendingApprovalCount).toBe(0);

    ws.close();
  });

  it('skips symlinked repo instruction files that escape the worktree root', async () => {
    const capturedSpawns: SpawnSessionParams[] = [];
    const driver = createMockDriver({
      id: 'mock-symlink',
      onSpawn: (params) => capturedSpawns.push(params),
    });

    const outsideSecretPath = path.join(tmpDir, 'outside-secret.txt');
    await fs.promises.writeFile(outsideSecretPath, 'TOP_SECRET_SYMLINK_ESCAPE_SENTINEL', 'utf8');

    const repoPath = await initTempGitRepo(tmpDir, 'symlink-repo');
    await fs.promises.symlink(outsideSecretPath, path.join(repoPath, 'AGENTS.md'));

    const daemon = await bootDaemon({ drivers: [driver] });
    await createProfile(daemon, 'mock-symlink', 'Symlink Driver');
    const proj = await registerProject(daemon, repoPath, 'Symlink Repo');
    const { ws, events } = await connectWs(daemon.url, token);

    const createRes = await fetch(`${daemon.url}/api/v1/code-sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: proj.project.id,
        prompt: 'Inspect repo',
        createWorktree: false,
      }),
    });
    expect(createRes.status).toBe(201);
    await waitForEvent(events, (e) => e.type === 'code_session.turn_completed');

    expect(capturedSpawns.length).toBeGreaterThan(0);
    const promptText = capturedSpawns[0]!.systemPrompt?.text ?? '';
    expect(promptText).not.toContain('TOP_SECRET_SYMLINK_ESCAPE_SENTINEL');

    ws.close();
  });

  it('respawns ACP session with updated isolationPolicy and instructions when mounts or writeWorktreeIds change', async () => {
    const capturedSpawns: SpawnSessionParams[] = [];
    const driver = createMockDriver({
      id: 'mock-respawn',
      onSpawn: (params) => capturedSpawns.push(params),
    });

    const repoA = await initTempGitRepo(tmpDir, 'respawn-repo-a', {
      'AGENTS.md': 'REPO_A_INSTRUCTIONS',
    });
    const repoB = await initTempGitRepo(tmpDir, 'respawn-repo-b', {
      'AGENTS.md': 'REPO_B_INSTRUCTIONS',
    });

    const daemon = await bootDaemon({ drivers: [driver] });
    await createProfile(daemon, 'mock-respawn', 'Respawn Driver');
    const projA = await registerProject(daemon, repoA, 'Repo A');
    const projB = await registerProject(daemon, repoB, 'Repo B');
    const { ws, events } = await connectWs(daemon.url, token);

    // Turn 1: only repoA (writable)
    const createRes = await fetch(`${daemon.url}/api/v1/code-sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: projA.project.id,
        prompt: 'Turn 1',
        createWorktree: false,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as CreateCodeSessionResponse;
    await waitForEvent(
      events,
      (e) =>
        e.type === 'code_session.updated' &&
        (e.payload as { runtimeState?: string }).runtimeState === 'idle',
    );
    expect(capturedSpawns).toHaveLength(1);
    expect(capturedSpawns[0]!.systemPrompt?.text ?? '').toContain('REPO_A_INSTRUCTIONS');
    expect(capturedSpawns[0]!.systemPrompt?.text ?? '').not.toContain('REPO_B_INSTRUCTIONS');

    // Add mount for repoB (without manually calling closeAllSessions)
    const mountRes = await fetch(
      `${daemon.url}/api/v1/code-sessions/${created.codeSession.id}/mounts`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          projectId: projB.project.id,
          worktreeId: projB.primaryWorktree.id,
        }),
      },
    );
    expect(mountRes.status).toBe(201);

    // Turn 2: repoA writable, repoB read-only -> MUST respawn!
    const beforeTurn2Idx = events.length;
    const send2 = await fetch(
      `${daemon.url}/api/v1/code-sessions/${created.codeSession.id}/messages`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          contentMd: 'Turn 2',
          writeWorktreeIds: [projA.primaryWorktree.id],
        }),
      },
    );
    expect(send2.status).toBe(202);
    const send2Body = (await send2.json()) as SendCodeMessageResponse;
    await waitForEvent(
      events,
      (e) =>
        e.type === 'code_session.turn_completed' &&
        (e.payload as { turnId: string }).turnId === send2Body.turnId,
    );
    await waitForEvent(events, (e) => {
      const idx = events.indexOf(e);
      return (
        idx >= beforeTurn2Idx &&
        e.type === 'code_session.updated' &&
        (e.payload as { runtimeState?: string }).runtimeState === 'idle'
      );
    });
    expect(capturedSpawns).toHaveLength(2);
    expect(capturedSpawns[1]!.systemPrompt?.text ?? '').toContain('REPO_B_INSTRUCTIONS');
    expect(capturedSpawns[1]!.isolationPolicy?.writableWorktreePaths).toContain(
      projA.primaryWorktree.path,
    );
    expect(capturedSpawns[1]!.isolationPolicy?.readOnlyWorktreePaths).toContain(
      projB.primaryWorktree.path,
    );

    // Turn 3: swap writeWorktreeIds to repoB -> MUST respawn again with updated policy!
    const beforeTurn3Idx = events.length;
    const send3 = await fetch(
      `${daemon.url}/api/v1/code-sessions/${created.codeSession.id}/messages`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          contentMd: 'Turn 3',
          writeWorktreeIds: [projB.primaryWorktree.id],
        }),
      },
    );
    expect(send3.status).toBe(202);
    const send3Body = (await send3.json()) as SendCodeMessageResponse;
    await waitForEvent(
      events,
      (e) =>
        e.type === 'code_session.turn_completed' &&
        (e.payload as { turnId: string }).turnId === send3Body.turnId,
    );
    await waitForEvent(events, (e) => {
      const idx = events.indexOf(e);
      return (
        idx >= beforeTurn3Idx &&
        e.type === 'code_session.updated' &&
        (e.payload as { runtimeState?: string }).runtimeState === 'idle'
      );
    });
    expect(capturedSpawns).toHaveLength(3);
    expect(capturedSpawns[2]!.isolationPolicy?.writableWorktreePaths).toContain(
      projB.primaryWorktree.path,
    );
    expect(capturedSpawns[2]!.isolationPolicy?.readOnlyWorktreePaths).toContain(
      projA.primaryWorktree.path,
    );
    const prompt3 = capturedSpawns[2]!.systemPrompt?.text ?? '';
    expect(prompt3.indexOf('REPO_B_INSTRUCTIONS')).toBeLessThan(
      prompt3.indexOf('REPO_A_INSTRUCTIONS'),
    );

    ws.close();
  });

  it('rejects concurrent sendMessage calls with 409 even when writeWorktreeIds is empty', async () => {
    let releaseSecondTurn!: () => void;
    let callCount = 0;
    const secondTurnGate = new Promise<void>((r) => {
      releaseSecondTurn = r;
    });

    const driver = createMockDriver({
      id: 'mock-concurrent',
      onPrompt: async (_text, params, turnId) => {
        callCount += 1;
        if (callCount > 1) {
          await secondTurnGate;
        }
        params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't1' });
      },
    });

    const daemon = await bootDaemon({ drivers: [driver] });
    await createProfile(daemon, 'mock-concurrent', 'Concurrent Driver');
    const repoPath = await initTempGitRepo(tmpDir, 'concurrent-repo');
    const proj = await registerProject(daemon, repoPath, 'Concurrent Repo');
    const { ws, events } = await connectWs(daemon.url, token);

    const createRes = await fetch(`${daemon.url}/api/v1/code-sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: proj.project.id,
        prompt: 'Opening turn',
        createWorktree: false,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as CreateCodeSessionResponse;
    await waitForEvent(events, (e) => e.type === 'code_session.turn_completed');
    await waitForEvent(
      events,
      (e) =>
        e.type === 'code_session.updated' &&
        (e.payload as { runtimeState?: string }).runtimeState === 'idle',
    );

    // Fire two concurrent sendMessage calls with writeWorktreeIds: []
    const [res1, res2] = await Promise.all([
      fetch(`${daemon.url}/api/v1/code-sessions/${created.codeSession.id}/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ contentMd: 'First', writeWorktreeIds: [] }),
      }),
      fetch(`${daemon.url}/api/v1/code-sessions/${created.codeSession.id}/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ contentMd: 'Second', writeWorktreeIds: [] }),
      }),
    ]);

    const statuses = [res1.status, res2.status].sort();
    expect(statuses).toEqual([202, 409]);
    releaseSecondTurn();

    ws.close();
  });

  it('supports human autonomyPolicy=code_loose and codeMode=on at creation, rejects unsupported codeMode=on before creating worktree, and forbids non-human code_loose', async () => {
    const driverNoCodeMode = createMockDriver({
      id: 'driver-no-cm',
      supportsCodeMode: false,
      onPrompt: async (_text, params, turnId) => {
        params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't1' });
      },
    });
    const driverWithCodeMode = createMockDriver({
      id: 'driver-with-cm',
      supportsCodeMode: true,
      onPrompt: async (_text, params, turnId) => {
        params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't2' });
      },
    });

    const daemon = await bootDaemon({ drivers: [driverNoCodeMode, driverWithCodeMode] });
    const profNo = await createProfile(daemon, 'driver-no-cm', 'No CM', false);
    const profYes = await createProfile(daemon, 'driver-with-cm', 'Yes CM', true);
    const repoPath = await initTempGitRepo(tmpDir, 'creation-opts-repo');
    const proj = await registerProject(daemon, repoPath, 'Creation Opts');
    const { ws, events } = await connectWs(daemon.url, token);

    // Unsupported codeMode=on returns 400 and does NOT create any session or managed worktree
    const badRes = await fetch(`${daemon.url}/api/v1/code-sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: proj.project.id,
        providerProfileId: profNo.id,
        prompt: 'Should fail cleanly',
        codeMode: 'on',
      }),
    });
    expect(badRes.status).toBe(400);
    const sessionsAfterBad = await storage.repos.codeSessions.list('ws_default');
    expect(sessionsAfterBad).toHaveLength(0);
    const worktreesAfterBad = await storage.repos.worktrees.listByProject(proj.project.id);
    expect(worktreesAfterBad).toHaveLength(1); // primary worktree only

    // Human creation with code_loose + codeMode=on on supported profile succeeds
    const okRes = await fetch(`${daemon.url}/api/v1/code-sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: proj.project.id,
        providerProfileId: profYes.id,
        prompt: 'Run tests loosely',
        autonomyPolicy: 'code_loose',
        codeMode: 'on',
      }),
    });
    expect(okRes.status).toBe(201);
    const created = (await okRes.json()) as CreateCodeSessionResponse;
    expect(created.codeSession.autonomyPolicy).toBe('code_loose');
    expect(created.codeSession.codeMode).toBe('on');
    await waitForEvent(events, (e) => e.type === 'code_session.turn_completed');

    // Orchestrator refuses code_loose from non-human actors
    await expect(
      daemon.codeSessionOrchestrator.createCodeSession(
        'ws_default',
        {
          projectId: proj.project.id,
          providerProfileId: profYes.id,
          prompt: 'Bot attempt',
          autonomyPolicy: 'code_loose',
          createWorktree: true,
        },
        { actorKind: 'bot', actorId: 'bot_1' },
      ),
    ).rejects.toMatchObject({ status: 403 });

    ws.close();
  });

  it('forwards permissionMode at spawn and syncs warm ACP handle on autonomyPolicy PATCH', async () => {
    const spawnedModes: Array<string | undefined> = [];
    const liveModeUpdates: Array<'supervised' | 'auto'> = [];

    const driver = createMockDriver({
      id: 'driver-perm-mode',
      onSpawn: (params) => {
        spawnedModes.push(params.permissionMode);
      },
      onSetPermissionMode: (mode) => {
        liveModeUpdates.push(mode);
      },
      onPrompt: async (_text, params, turnId) => {
        params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't1' });
      },
    });

    const daemon = await bootDaemon({ drivers: [driver] });
    const prof = await createProfile(daemon, 'driver-perm-mode', 'Perm Mode Driver');
    const repoPath = await initTempGitRepo(tmpDir, 'perm-mode-repo');
    const proj = await registerProject(daemon, repoPath, 'Perm Mode Repo');
    const { ws, events } = await connectWs(daemon.url, token);

    const createRes = await fetch(`${daemon.url}/api/v1/code-sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: proj.project.id,
        providerProfileId: prof.id,
        prompt: 'Start supervised',
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as CreateCodeSessionResponse;
    await waitForEvent(events, (e) => e.type === 'code_session.turn_completed');
    await waitForEvent(
      events,
      (e) =>
        e.type === 'code_session.updated' &&
        (e.payload as { runtimeState?: string }).runtimeState === 'idle',
    );
    expect(spawnedModes).toEqual(['supervised']);

    // PATCH to code_loose syncs live warm ACP handle to 'auto'
    const patchAuto = await fetch(`${daemon.url}/api/v1/code-sessions/${created.codeSession.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ autonomyPolicy: 'code_loose' }),
    });
    expect(patchAuto.status).toBe(200);
    expect(liveModeUpdates).toEqual(['auto']);

    // PATCH back to code_default syncs live warm ACP handle to 'supervised'
    const patchSup = await fetch(`${daemon.url}/api/v1/code-sessions/${created.codeSession.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ autonomyPolicy: 'code_default' }),
    });
    expect(patchSup.status).toBe(200);
    expect(liveModeUpdates).toEqual(['auto', 'supervised']);

    ws.close();
  });

  it('references Code Sessions from Bot chat with code_session_ref blocks and structured context', async () => {
    const promptsByCwd: Array<{ cwd: string; text: string }> = [];

    const driver = createMockDriver({
      id: 'driver-interop-ref',
      onPrompt: async (text, params, turnId) => {
        promptsByCwd.push({ cwd: params.cwd, text });
        params.onEvent?.({
          type: 'message.delta',
          turnId: turnId ?? 't1',
          delta: `Reply from ${path.basename(params.cwd)}`,
        });
        params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't1' });
      },
    });

    const daemon = await bootDaemon({ drivers: [driver] });
    const prof = await createProfile(daemon, 'driver-interop-ref', 'Interop Driver');
    const repoPath = await initTempGitRepo(tmpDir, 'interop-ref-repo');
    const proj = await registerProject(daemon, repoPath, 'Interop Ref Repo');
    const { ws, events } = await connectWs(daemon.url, token);

    // Create a Bot + Direct Chat
    const botRes = await fetch(`${daemon.url}/api/v1/bots`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        slug: 'advisor',
        name: 'Advisor',
        avatar: { kind: 'emoji', value: '🧭' },
        defaultProviderProfileId: prof.id,
      }),
    });
    expect(botRes.status).toBe(201);
    const bot = (await botRes.json()) as { id: string; slug: string };
    const dmRes = await fetch(`${daemon.url}/api/v1/conversations`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ kind: 'direct_chat', botId: bot.id }),
    });
    expect(dmRes.status).toBe(201);
    const directChat = (await dmRes.json()) as { id: string };

    // Create an active Code Session
    const csRes = await fetch(`${daemon.url}/api/v1/code-sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: proj.project.id,
        providerProfileId: prof.id,
        title: 'Refactor auth flow',
        prompt: 'Inspect auth middleware',
      }),
    });
    expect(csRes.status).toBe(201);
    const csCreated = (await csRes.json()) as CreateCodeSessionResponse;
    await waitForEvent(
      events,
      (e) =>
        e.type === 'code_session.updated' &&
        (e.payload as { runtimeState?: string }).runtimeState === 'idle',
    );

    // Dirty a file in the Code Session Worktree so diffSummary is populated
    const wtPath = csCreated.mounts[0]!.worktree.path;
    await fs.promises.writeFile(
      path.join(wtPath, 'README.md'),
      '# Updated README\nLine 2\n',
      'utf8',
    );

    // Send a Bot chat message referencing the Code Session
    const sendRes = await fetch(`${daemon.url}/api/v1/conversations/${directChat.id}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        contentMd: 'Please review the design direction here.',
        referencedCodeSessionIds: [csCreated.codeSession.id],
      }),
    });
    expect(sendRes.status).toBe(201);
    const sent = (await sendRes.json()) as {
      userMessage: { id: string; blocks: Array<Record<string, unknown>> };
    };
    const refBlock = sent.userMessage.blocks.find((b) => b.kind === 'code_session_ref');
    expect(refBlock).toMatchObject({
      kind: 'code_session_ref',
      codeSessionId: csCreated.codeSession.id,
      title: 'Refactor auth flow',
      projectName: 'Interop Ref Repo',
    });

    await waitForEvent(
      events,
      (e) =>
        e.type === 'turn.completed' &&
        (e.payload as { conversationId?: string }).conversationId === directChat.id,
    );

    const botPrompt = promptsByCwd.find((p) => p.cwd.includes(path.join('bots', bot.slug)));
    expect(botPrompt).toBeDefined();
    expect(botPrompt!.text).toContain('<referenced_code_sessions>');
    expect(botPrompt!.text).toContain('Refactor auth flow');
    expect(botPrompt!.text).toContain('README.md');
    expect(botPrompt!.text).toContain('Please review the design direction here.');

    ws.close();
  });

  it('runs parallel @bot consults inside a Code Session in Bot sandboxes and injects <bot_consult> into the next coding turn', async () => {
    const prompts: Array<{ cwd: string; text: string; readOnlyWorktreePaths?: string[] }> = [];

    const driver = createMockDriver({
      id: 'driver-interop-consult',
      onPrompt: async (text, params, turnId) => {
        prompts.push({
          cwd: params.cwd,
          text,
          readOnlyWorktreePaths: params.isolationPolicy?.readOnlyWorktreePaths,
        });
        const folder = path.basename(params.cwd);
        const reply =
          folder === 'architect'
            ? 'Split the middleware into two small modules.'
            : folder === 'reviewer'
              ? 'Keep the public interface backwards-compatible.'
              : 'Implemented the changes.';
        params.onEvent?.({
          type: 'message.delta',
          turnId: turnId ?? 't1',
          delta: reply,
        });
        params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't1' });
      },
    });

    const daemon = await bootDaemon({ drivers: [driver] });
    const prof = await createProfile(daemon, 'driver-interop-consult', 'Consult Driver');
    const repoPath = await initTempGitRepo(tmpDir, 'interop-consult-repo');
    const proj = await registerProject(daemon, repoPath, 'Interop Consult Repo');
    const { ws, events } = await connectWs(daemon.url, token);

    // Create two Bots
    const bot1Res = await fetch(`${daemon.url}/api/v1/bots`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        slug: 'architect',
        name: 'Architect',
        avatar: { kind: 'emoji', value: '📐' },
        defaultProviderProfileId: prof.id,
      }),
    });
    const bot2Res = await fetch(`${daemon.url}/api/v1/bots`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        slug: 'reviewer',
        name: 'Reviewer',
        avatar: { kind: 'emoji', value: '🔎' },
        defaultProviderProfileId: prof.id,
      }),
    });
    expect(bot1Res.status).toBe(201);
    expect(bot2Res.status).toBe(201);
    const architect = (await bot1Res.json()) as { id: string; slug: string };
    const reviewer = (await bot2Res.json()) as { id: string; slug: string };

    // Create a Code Session
    const csRes = await fetch(`${daemon.url}/api/v1/code-sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: proj.project.id,
        providerProfileId: prof.id,
        title: 'Middleware cleanup',
        prompt: 'Start inspecting middleware',
      }),
    });
    expect(csRes.status).toBe(201);
    const csCreated = (await csRes.json()) as CreateCodeSessionResponse;
    await waitForEvent(
      events,
      (e) =>
        e.type === 'code_session.updated' &&
        (e.payload as { runtimeState?: string }).runtimeState === 'idle',
    );
    const wtPath = csCreated.mounts[0]!.worktree.path;
    const initialProviderPromptCount = prompts.filter((p) => p.cwd === wtPath).length;
    expect(initialProviderPromptCount).toBe(1);

    // Ping both @architect and @reviewer from inside the Code Session
    const consultRes = await fetch(
      `${daemon.url}/api/v1/code-sessions/${csCreated.codeSession.id}/messages`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          contentMd: '@architect @reviewer should we split the middleware?',
        }),
      },
    );
    expect(consultRes.status).toBe(202);
    const consultBody = (await consultRes.json()) as SendCodeMessageResponse;
    expect(consultBody.message.authorKind).toBe('human');
    expect(consultBody.turnId).toBeTruthy();
    expect(consultBody.botReplyMessages).toHaveLength(2);
    expect(consultBody.botReplyMessages!.map((m) => m.authorKind)).toEqual([
      'bot_reply',
      'bot_reply',
    ]);
    expect(consultBody.botReplyMessages!.map((m) => m.authorId).sort()).toEqual(
      [architect.id, reviewer.id].sort(),
    );

    // Wait for both Bot consult turns to complete
    for (const botMsg of consultBody.botReplyMessages!) {
      await waitForEvent(
        events,
        (e) =>
          e.type === 'code_session.turn_completed' &&
          (e.payload as { messageId?: string }).messageId === botMsg.id,
      );
    }

    // Coding provider must NOT have been woken up
    expect(prompts.filter((p) => p.cwd === wtPath).length).toBe(1);
    // Both Bots ran inside their own Bot sandboxes with read-only Code Session context
    const archPrompt = prompts.find((p) => p.cwd.includes(path.join('bots', 'architect')));
    const revPrompt = prompts.find((p) => p.cwd.includes(path.join('bots', 'reviewer')));
    expect(archPrompt).toBeDefined();
    expect(revPrompt).toBeDefined();
    expect(archPrompt!.text).toContain('<code_session id=');
    expect(archPrompt!.text).toContain('Middleware cleanup');
    expect(archPrompt!.text).toContain(`path: ${wtPath}`);
    expect(archPrompt!.readOnlyWorktreePaths).toContain(wtPath);
    expect(archPrompt!.readOnlyWorktreePaths).toContain(repoPath);
    expect(revPrompt!.text).toContain('should we split the middleware?');
    expect(revPrompt!.readOnlyWorktreePaths).toContain(wtPath);

    // Follow-up coding prompt mentioning scoped npm package @types/node routes to coding provider
    // AND injects intervening <bot_consult> Q&A
    const codeFollowupRes = await fetch(
      `${daemon.url}/api/v1/code-sessions/${csCreated.codeSession.id}/messages`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          contentMd: 'Upgrade @types/node and apply the split plan.',
        }),
      },
    );
    expect(codeFollowupRes.status).toBe(202);
    const followupBody = (await codeFollowupRes.json()) as SendCodeMessageResponse;
    expect(followupBody.message.authorKind).toBe('human');
    expect(followupBody.turnId).toBeTruthy();
    expect(followupBody.botReplyMessages).toBeUndefined();

    await waitForEvent(
      events,
      (e) =>
        e.type === 'code_session.turn_completed' &&
        (e.payload as { turnId?: string }).turnId === followupBody.turnId,
    );

    const providerPrompts = prompts.filter((p) => p.cwd === wtPath);
    expect(providerPrompts).toHaveLength(2);
    const secondProviderPrompt = providerPrompts[1]!.text;
    expect(secondProviderPrompt).toContain('<bot_consult>');
    expect(secondProviderPrompt).toContain('Split the middleware into two small modules.');
    expect(secondProviderPrompt).toContain('Keep the public interface backwards-compatible.');
    expect(secondProviderPrompt).toContain('Upgrade @types/node and apply the split plan.');

    ws.close();
  });

  it('gives a single @bot mention write access to the Worktree and honors Code Session Auto mode without approval spam', async () => {
    const botSpawns: SpawnSessionParams[] = [];
    const permissionDecisions: string[] = [];

    const driver = createMockDriver({
      id: 'driver-bot-write-auto',
      onSpawn: (params) => {
        if (params.botId) {
          botSpawns.push(params);
        }
      },
      onPrompt: async (_text, params, turnId) => {
        if (params.botId && params.onPermissionRequest) {
          // Simulate agy calling harness MCP, writing a Worktree file, and running a test shell cmd
          const r1 = await params.onPermissionRequest({
            requestId: 'req_1',
            turnId: turnId ?? 't1',
            acpSessionId: 'acp_1',
            category: 'mcp_tool',
            title: 'MCP Tool search_workspace',
            payload: {
              isHarnessMcp: true,
              toolName: 'singularity-harness__search_workspace',
              readOnly: true,
              outsideWorkspace: false,
            },
            options: [],
          });
          const r2 = await params.onPermissionRequest({
            requestId: 'req_2',
            turnId: turnId ?? 't1',
            acpSessionId: 'acp_1',
            category: 'file_write',
            title: 'Edit README.md',
            payload: {
              path: path.join(params.cwd, 'README.md'),
              outsideWorkspace: false,
            },
            options: [],
          });
          const r3 = await params.onPermissionRequest({
            requestId: 'req_3',
            turnId: turnId ?? 't1',
            acpSessionId: 'acp_1',
            category: 'shell',
            title: 'Run pnpm test',
            payload: { command: 'pnpm test' },
            options: [],
          });
          permissionDecisions.push(r1.decision, r2.decision, r3.decision);
        }
        params.onEvent?.({
          type: 'message.delta',
          turnId: turnId ?? 't1',
          delta: 'Updated the UI and ran tests.',
        });
        params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't1' });
      },
    });

    const daemon = await bootDaemon({ drivers: [driver] });
    const prof = await createProfile(daemon, 'driver-bot-write-auto', 'Bot Write Auto Driver');
    const repoPath = await initTempGitRepo(tmpDir, 'bot-write-auto-repo');
    const proj = await registerProject(daemon, repoPath, 'Bot Write Auto Repo');
    const { ws, events } = await connectWs(daemon.url, token);

    const botRes = await fetch(`${daemon.url}/api/v1/bots`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        slug: 'ux-guru',
        name: 'UX Guru',
        avatar: { kind: 'emoji', value: '✨' },
        defaultProviderProfileId: prof.id,
      }),
    });
    expect(botRes.status).toBe(201);

    // Create a Code Session in Auto mode (`code_loose`)
    const csRes = await fetch(`${daemon.url}/api/v1/code-sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: proj.project.id,
        providerProfileId: prof.id,
        title: 'Polish sidebar',
        prompt: 'Inspect layout',
        autonomyPolicy: 'code_loose',
      }),
    });
    expect(csRes.status).toBe(201);
    const csCreated = (await csRes.json()) as CreateCodeSessionResponse;
    await waitForEvent(
      events,
      (e) =>
        e.type === 'code_session.updated' &&
        (e.payload as { runtimeState?: string }).runtimeState === 'idle',
    );
    const wtPath = csCreated.mounts[0]!.worktree.path;

    // Mention a single Bot (@ux-guru) -> gets write access + Auto mode + zero approval spam
    const consultRes = await fetch(
      `${daemon.url}/api/v1/code-sessions/${csCreated.codeSession.id}/messages`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          contentMd: '@ux-guru polish the sidebar spacing and run tests',
        }),
      },
    );
    expect(consultRes.status).toBe(202);
    const consultBody = (await consultRes.json()) as SendCodeMessageResponse;
    expect(consultBody.botReplyMessages).toHaveLength(1);

    await waitForEvent(
      events,
      (e) =>
        e.type === 'code_session.turn_completed' &&
        (e.payload as { messageId?: string }).messageId === consultBody.botReplyMessages![0]!.id,
    );

    expect(botSpawns).toHaveLength(1);
    expect(botSpawns[0]!.cwd).toBe(wtPath);
    expect(botSpawns[0]!.permissionMode).toBe('auto');
    expect(botSpawns[0]!.isolationPolicy?.writableWorktreePaths).toContain(wtPath);
    expect(permissionDecisions).toEqual(['approve_once', 'approve_once', 'approve_once']);

    // Zero pending approvals were created
    const pendingApprovals = await storage.repos.approvals.list('ws_default', {
      status: 'pending',
    });
    expect(pendingApprovals).toHaveLength(0);

    // Writer lock was released cleanly so the next coding turn succeeds immediately
    const nextCodeTurn = await fetch(
      `${daemon.url}/api/v1/code-sessions/${csCreated.codeSession.id}/messages`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ contentMd: 'Looks great, commit it' }),
      },
    );
    expect(nextCodeTurn.status).toBe(202);

    ws.close();
  });

  it('injects approved User Layer MCP servers, Skills, User Rules, and readOnlyExtraPaths into Code Sessions without leaking Workspace rules', async () => {
    const userAgentsDir = path.join(tmpDir, 'user-agents');
    await fs.promises.mkdir(path.join(userAgentsDir, 'skills', 'code-review'), { recursive: true });
    await fs.promises.writeFile(
      path.join(userAgentsDir, 'AGENTS.md'),
      'USER_LAYER_CODE_RULE: Prefer explicit error types.',
      'utf8',
    );
    await fs.promises.writeFile(
      path.join(userAgentsDir, 'skills', 'code-review', 'SKILL.md'),
      '---\nname: code-review\ndescription: Review diffs carefully\n---\n# Code Review',
      'utf8',
    );
    await fs.promises.writeFile(
      path.join(userAgentsDir, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          user_code_mcp: {
            command: 'node',
            args: ['server.js'],
            env: { CODE_MCP_TOKEN: 'secret_code_mcp_literal_123' },
          },
        },
      }),
      'utf8',
    );

    const spawns: SpawnSessionParams[] = [];
    const driver = createMockDriver({
      id: 'driver-user-layer-cs',
      onSpawn: (params) => {
        spawns.push(params);
      },
    });

    const daemon = await bootDaemon({ drivers: [driver], userAgentsDir });
    await fs.promises.writeFile(
      path.join(workspaceRoot, 'AGENTS.md'),
      'WORKSPACE_ONLY_RULE_NEVER_IN_CODE_SESSION',
      'utf8',
    );

    const prof = await createProfile(daemon, 'driver-user-layer-cs', 'User Layer CS Driver');
    const repoPath = await initTempGitRepo(tmpDir, 'user-layer-cs-repo', {
      'AGENTS.md': 'REPO_RULE_AFTER_USER_RULES',
    });
    const proj = await registerProject(daemon, repoPath, 'User Layer CS Repo');
    const { ws, events } = await connectWs(daemon.url, token);

    // Before approval: user_code_mcp is pending_review and excluded
    const ulRes = await fetch(`${daemon.url}/api/v1/user-layer`, { headers });
    expect(ulRes.status).toBe(200);
    const ulBody = (await ulRes.json()) as {
      userLayer: { executables: Array<{ itemKey: string; digest: string; status: string }> };
    };
    const mcpItem = ulBody.userLayer.executables.find((i) => i.itemKey === 'mcp:user_code_mcp');
    expect(mcpItem?.status).toBe('pending_review');

    // Approve it with matching digest
    const approveRes = await fetch(
      `${daemon.url}/api/v1/user-layer/items/${encodeURIComponent(mcpItem!.itemKey)}/approve`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ digest: mcpItem!.digest }),
      },
    );
    expect(approveRes.status).toBe(200);

    const csRes = await fetch(`${daemon.url}/api/v1/code-sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: proj.project.id,
        providerProfileId: prof.id,
        title: 'User Layer Code Session',
        prompt: 'Inspect repo',
      }),
    });
    expect(csRes.status).toBe(201);
    await waitForEvent(
      events,
      (e) =>
        e.type === 'code_session.updated' &&
        (e.payload as { runtimeState?: string }).runtimeState === 'idle',
    );

    expect(spawns).toHaveLength(1);
    const spawn = spawns[0]!;
    const sysText = spawn.systemPrompt?.text ?? '';
    expect(sysText).toContain('code-review');
    expect(sysText).toContain('## User Rules (AGENTS.md)');
    expect(sysText).toContain('USER_LAYER_CODE_RULE: Prefer explicit error types.');
    expect(sysText).toContain('REPO_RULE_AFTER_USER_RULES');
    expect(sysText.indexOf('## User Rules (AGENTS.md)')).toBeLessThan(
      sysText.indexOf('## Repository Instructions'),
    );
    expect(sysText).not.toContain('WORKSPACE_ONLY_RULE_NEVER_IN_CODE_SESSION');
    expect(sysText).not.toContain('UNIQUE_WORKSPACE_BASE_PROMPT_NEVER_LEAK');
    expect(sysText).toContain(PROVIDER_MEMORY_DENY_RULE);

    const userMcp = spawn.mcpServers.find((m) => m.id === 'user_code_mcp');
    expect(userMcp).toBeDefined();
    expect(userMcp?.transport).toBe('stdio');
    if (userMcp?.transport === 'stdio') {
      expect(userMcp.env.CODE_MCP_TOKEN).toBe('secret_code_mcp_literal_123');
    }

    const realUserAgentsDir = await fs.promises.realpath(userAgentsDir);
    expect(spawn.isolationPolicy?.readOnlyExtraPaths).toContain(realUserAgentsDir);

    ws.close();
  });

  it('supports SIN-3 PR bindings: lookup, merged fallback, sticky unbind, manual bind/rebind, pin/unpin, openOrEditPullRequest, refresh 404 retention, addMount lookup, and 403 for non-human', async () => {
    const prDb = new Map<
      string,
      {
        number: number;
        title: string;
        url: string;
        state: 'OPEN' | 'CLOSED' | 'MERGED';
        isDraft: boolean;
        reviewDecision: string | null;
        statusCheckRollup: Array<{ conclusion: string; status: string }>;
        headRefName: string;
        baseRefName: string;
        updatedAt: string;
        mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
        mergeStateStatus: string;
      }
    >();
    let ghOnline = true;
    const twoOpenOnBranch = true;
    let return404ForNumber: number | null = null;
    const openPrForCreate = {
      number: 77,
      title: 'Opened from session',
      url: 'https://github.com/org/repo/pull/77',
      state: 'OPEN' as const,
      isDraft: false,
      reviewDecision: null,
      statusCheckRollup: [{ conclusion: 'SUCCESS', status: 'COMPLETED' }],
      headRefName: 'feat/pr-bindings',
      baseRefName: 'main',
      updatedAt: '2026-12-21T12:00:00Z',
      mergeable: 'MERGEABLE' as const,
      mergeStateStatus: 'CLEAN',
    };

    const seedPr = (
      num: number,
      overrides: Partial<{
        state: 'OPEN' | 'CLOSED' | 'MERGED';
        title: string;
        headRefName: string;
        updatedAt: string;
        mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
        mergeStateStatus: string;
      }> = {},
    ) => {
      const pr = {
        number: num,
        title: overrides.title ?? `PR ${num}`,
        url: `https://github.com/org/repo/pull/${num}`,
        state: overrides.state ?? ('OPEN' as const),
        isDraft: false,
        reviewDecision: 'APPROVED',
        statusCheckRollup: [{ conclusion: 'SUCCESS', status: 'COMPLETED' }],
        headRefName: overrides.headRefName ?? 'feat/pr-bindings',
        baseRefName: 'main',
        updatedAt: overrides.updatedAt ?? `2026-12-21T10:0${num % 10}:00Z`,
        mergeable: overrides.mergeable ?? ('MERGEABLE' as const),
        mergeStateStatus: overrides.mergeStateStatus ?? 'CLEAN',
      };
      prDb.set(`github.com/org/repo#${num}`, pr);
      return pr;
    };

    const pr1 = seedPr(1, { updatedAt: '2026-12-21T10:01:00Z' });
    const pr2 = seedPr(2, { updatedAt: '2026-12-21T10:02:00Z' });
    const prMerged = seedPr(5, {
      state: 'MERGED',
      headRefName: 'feat/second',
      updatedAt: '2026-12-21T09:00:00Z',
    });
    seedPr(9, { title: 'Manual PR 9', headRefName: 'other/branch' });

    const { execFile: rawExecFile } = await import('node:child_process');
    const { promisify: rawPromisify } = await import('node:util');
    const execAsync = rawPromisify(rawExecFile);

    const gitWorktree = new GitWorktreeService({
      execFile: async (file, args, options) => {
        if (file !== 'gh') {
          const res = await execAsync(file, args, {
            cwd: options?.cwd,
            timeout: options?.timeout,
            encoding: 'utf8',
          });
          return { stdout: String(res.stdout), stderr: String(res.stderr) };
        }
        if (!ghOnline) {
          throw new Error('gh: not logged in');
        }
        if (args[0] === 'repo' && args[1] === 'view') {
          return {
            stdout: JSON.stringify({
              nameWithOwner: 'org/repo',
              url: 'https://github.com/org/repo',
            }),
            stderr: '',
          };
        }
        if (args[0] === 'pr' && args[1] === 'list') {
          const head = args[args.indexOf('--head') + 1];
          const state = args[args.indexOf('--state') + 1];
          if (head === 'feat/pr-bindings') {
            if (state === 'open') {
              return { stdout: JSON.stringify(twoOpenOnBranch ? [pr1, pr2] : [pr1]), stderr: '' };
            }
            return { stdout: '[]', stderr: '' };
          }
          if (head === 'feat/second') {
            if (state === 'open') return { stdout: '[]', stderr: '' };
            return { stdout: JSON.stringify([prMerged]), stderr: '' };
          }
          return { stdout: '[]', stderr: '' };
        }
        if (args[0] === 'pr' && args[1] === 'view' && args.includes('--repo')) {
          const num = Number(args[2]);
          if (return404ForNumber === num) {
            throw new Error(
              `GraphQL: Could not resolve to a PullRequest with the number of ${num}.`,
            );
          }
          const repoSlug = (args[args.indexOf('--repo') + 1] ?? '').toLowerCase();
          const hit = prDb.get(`${repoSlug}#${num}`);
          if (!hit) {
            throw new Error(
              `GraphQL: Could not resolve to a PullRequest with the number of ${num}.`,
            );
          }
          return { stdout: JSON.stringify(hit), stderr: '' };
        }
        if (args[0] === 'pr' && args[1] === 'view') {
          return { stdout: JSON.stringify(openPrForCreate), stderr: '' };
        }
        if (args[0] === 'pr' && (args[1] === 'create' || args[1] === 'edit')) {
          prDb.set(`github.com/org/repo#${openPrForCreate.number}`, openPrForCreate);
          return { stdout: openPrForCreate.url, stderr: '' };
        }
        throw new Error(`Unexpected gh call: ${args.join(' ')}`);
      },
    });

    const driver = createMockDriver({ id: 'driver-pr-bindings' });
    const daemon = await bootDaemon({ drivers: [driver], gitWorktree });
    const prof = await createProfile(daemon, 'driver-pr-bindings', 'PR Driver');
    const repoPath = await initTempGitRepo(tmpDir, 'pr-bindings-repo');
    await execAsync('git', ['-C', repoPath, 'checkout', '-b', 'feat/pr-bindings']);
    const proj = await registerProject(daemon, repoPath, 'PR Repo');
    const { ws, events } = await connectWs(daemon.url, token);

    const createRes = await fetch(`${daemon.url}/api/v1/code-sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: proj.project.id,
        providerProfileId: prof.id,
        title: 'PR Bindings Session',
        prompt: 'Hi',
        createWorktree: false,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      codeSession: { id: string };
      mounts: Array<{ worktreeId: string }>;
    };
    const csId = created.codeSession.id;
    const wtId = created.mounts[0]!.worktreeId;

    await waitForEvent(
      events,
      (e) =>
        e.type === 'code_session.updated' &&
        (e.payload as { runtimeState?: string }).runtimeState === 'idle',
    );

    // 1. Refresh discovers both open PRs on the branch (origin: 'lookup')
    const refreshRes = await fetch(`${daemon.url}/api/v1/code-sessions/pull-requests/refresh`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ refresh: true }),
    });
    expect(refreshRes.status).toBe(200);
    expect(await refreshRes.json()).toEqual({ ok: true });

    await waitForEvent(
      events,
      (e) =>
        e.type === 'code_session.pull_requests_updated' &&
        (e.payload as { pullRequestBindings: unknown[] }).pullRequestBindings.length === 2,
    );

    let detailRes = await fetch(`${daemon.url}/api/v1/code-sessions/${csId}`, { headers });
    let detail = (await detailRes.json()) as {
      pullRequestBindings: Array<{ number: number; origin: string; title: string; glance: string }>;
      pinnedPullRequest: { number: number } | null;
      primaryPullRequest: { number: number } | null;
    };
    expect(detail.pullRequestBindings.map((b) => b.number).sort()).toEqual([1, 2]);
    expect(detail.pullRequestBindings.every((b) => b.origin === 'lookup')).toBe(true);
    expect(detail.primaryPullRequest?.number).toBe(2);

    // 2. Invalid ref -> 400
    const badRef = await fetch(`${daemon.url}/api/v1/code-sessions/${csId}/pull-requests/bind`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ref: 'https://github.com/org/repo/issues/99' }),
    });
    expect(badRef.status).toBe(400);

    // 3. gh unavailable on manual bind -> 502 with no row inserted
    ghOnline = false;
    const ghFail = await fetch(`${daemon.url}/api/v1/code-sessions/${csId}/pull-requests/bind`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ref: 'org/repo#9' }),
    });
    expect(ghFail.status).toBe(502);

    // GET /code-sessions and GET /code-sessions/:id return SQLite snapshots even while gh is offline
    const listOffline = await fetch(`${daemon.url}/api/v1/code-sessions`, { headers });
    expect(listOffline.status).toBe(200);
    const listBody = (await listOffline.json()) as {
      codeSessions: Array<{ id: string; pullRequestBindings: Array<{ number: number }> }>;
    };
    expect(listBody.codeSessions.find((s) => s.id === csId)?.pullRequestBindings).toHaveLength(2);
    ghOnline = true;

    // 4. Manual bind PR #9 succeeds (origin: 'manual'); duplicate bind is 200 no-op preserving origin
    const bind9 = await fetch(`${daemon.url}/api/v1/code-sessions/${csId}/pull-requests/bind`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ref: 'https://github.com/org/repo/pull/9/files' }),
    });
    expect(bind9.status).toBe(200);
    const bind9Body = (await bind9.json()) as {
      pullRequestBindings: Array<{ number: number; origin: string }>;
    };
    expect(bind9Body.pullRequestBindings.find((b) => b.number === 9)?.origin).toBe('manual');

    const dupBind1 = await fetch(`${daemon.url}/api/v1/code-sessions/${csId}/pull-requests/bind`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ref: 'org/repo#1' }),
    });
    expect(dupBind1.status).toBe(200);
    const dupBind1Body = (await dupBind1.json()) as {
      pullRequestBindings: Array<{ number: number; origin: string }>;
    };
    expect(dupBind1Body.pullRequestBindings.find((b) => b.number === 1)?.origin).toBe('lookup');

    // 5. Pin PR #9 makes it primary, then unbind PR #1 creates sticky unbind so refresh skips it
    const pin9 = await fetch(`${daemon.url}/api/v1/code-sessions/${csId}/pull-requests/pin`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ owner: 'org', repo: 'repo', number: 9 }),
    });
    expect(pin9.status).toBe(200);
    expect(
      ((await pin9.json()) as { primaryPullRequest: { number: number } }).primaryPullRequest.number,
    ).toBe(9);

    const unbind1 = await fetch(`${daemon.url}/api/v1/code-sessions/${csId}/pull-requests/unbind`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ owner: 'org', repo: 'repo', number: 1 }),
    });
    expect(unbind1.status).toBe(200);

    // Refresh must NOT recreate unbound PR #1, and 404 on PR #9 must keep PR #9 snapshot
    return404ForNumber = 9;
    await daemon.codeSessionOrchestrator.refreshPullRequestsForAllSessions('ws_default', {
      refresh: true,
    });
    return404ForNumber = null;

    detailRes = await fetch(`${daemon.url}/api/v1/code-sessions/${csId}`, { headers });
    detail = (await detailRes.json()) as typeof detail;
    expect(detail.pullRequestBindings.some((b) => b.number === 1)).toBe(false);
    expect(detail.pullRequestBindings.some((b) => b.number === 9)).toBe(true);

    // Manual rebind clears sticky unbind and binds PR #1 with origin: 'manual'
    const rebind1 = await fetch(`${daemon.url}/api/v1/code-sessions/${csId}/pull-requests/bind`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ref: 'org/repo#1' }),
    });
    expect(rebind1.status).toBe(200);
    const rebind1Body = (await rebind1.json()) as {
      pullRequestBindings: Array<{ number: number; origin: string }>;
    };
    expect(rebind1Body.pullRequestBindings.find((b) => b.number === 1)?.origin).toBe('manual');

    // 6. openOrEditPullRequest clears sticky unbind and inserts with origin: 'session_action'
    await storage.repos.pullRequestBindings.upsertUnbind({
      workspaceId: 'ws_default',
      codeSessionId: csId,
      host: 'github.com',
      owner: 'org',
      repo: 'repo',
      number: 77,
      unboundAt: new Date().toISOString(),
    });
    const openPrRes = await fetch(
      `${daemon.url}/api/v1/code-sessions/${csId}/worktrees/${wtId}/pr`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ title: 'Opened from session' }),
      },
    );
    expect(openPrRes.status).toBe(200);
    detailRes = await fetch(`${daemon.url}/api/v1/code-sessions/${csId}`, { headers });
    detail = (await detailRes.json()) as typeof detail;
    expect(detail.pullRequestBindings.find((b) => b.number === 77)?.origin).toBe('session_action');
    expect(
      await storage.repos.pullRequestBindings.isUnbound(csId, {
        host: 'github.com',
        owner: 'org',
        repo: 'repo',
        number: 77,
      }),
    ).toBe(false);

    // 7. addMount triggers lookup for merged fallback PR #5
    const secondRepo = await initTempGitRepo(tmpDir, 'pr-bindings-repo-2');
    await execAsync('git', ['-C', secondRepo, 'checkout', '-b', 'feat/second']);
    const proj2 = await registerProject(daemon, secondRepo, 'PR Repo 2');
    const mountRes = await fetch(`${daemon.url}/api/v1/code-sessions/${csId}/mounts`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ projectId: proj2.project.id }),
    });
    expect(mountRes.status).toBe(201);
    await waitForEvent(
      events,
      (e) =>
        e.type === 'code_session.pull_requests_updated' &&
        (e.payload as { pullRequestBindings: Array<{ number: number }> }).pullRequestBindings.some(
          (b) => b.number === 5,
        ),
    );

    // 8. Unpin works and clears pin
    const unpinRes = await fetch(`${daemon.url}/api/v1/code-sessions/${csId}/pull-requests/unpin`, {
      method: 'POST',
      headers,
    });
    expect(unpinRes.status).toBe(200);
    expect(
      ((await unpinRes.json()) as { pinnedPullRequest: unknown }).pinnedPullRequest,
    ).toBeNull();

    // 9. Non-human actor receives 403 on bind/unbind/pin/unpin
    const { Hono } = await import('hono');
    const { createCodeSessionRoutes } = await import('../routes/code-sessions.js');
    const botApp = new Hono();
    botApp.use('*', async (c, next) => {
      (c as unknown as { set(k: string, v: unknown): void }).set('requestContext', {
        workspaceId: 'ws_default',
        actor: { kind: 'bot', id: 'bot_1' },
      });
      await next();
    });
    botApp.route(
      '/code-sessions',
      createCodeSessionRoutes({ storage, orchestrator: daemon.codeSessionOrchestrator }),
    );
    for (const [ep, body] of [
      ['bind', { ref: 'org/repo#1' }],
      ['unbind', { owner: 'org', repo: 'repo', number: 1 }],
      ['pin', { owner: 'org', repo: 'repo', number: 1 }],
      ['unpin', {}],
    ] as const) {
      const res = await botApp.request(`/code-sessions/${csId}/pull-requests/${ep}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(403);
    }

    ws.close();
  });

  it('supports human-only persisted unlink (active, running with approval, archived, idempotent) and rejects non-human 403 / non-null 400 (SIN-9 M2)', async () => {
    let turnStartedResolve!: () => void;
    const turnStarted = new Promise<void>((r) => {
      turnStartedResolve = r;
    });
    let releaseTurn!: () => void;
    const turnGate = new Promise<void>((r) => {
      releaseTurn = r;
    });
    let promptCount = 0;

    const driver = createMockDriver({
      id: 'driver-unlink',
      onPrompt: async (_text, params, turnId) => {
        promptCount += 1;
        if (promptCount === 1) {
          turnStartedResolve();
          const permPromise = params.onPermissionRequest?.({
            requestId: 'req_unlink_1',
            turnId: turnId ?? 't1',
            acpSessionId: 'acp_unlink_1',
            category: 'shell',
            title: 'Run tests',
            payload: { command: 'pnpm test' },
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
          });
          await turnGate;
          await permPromise;
        }
        params.onEvent?.({
          type: 'message.delta',
          turnId: turnId ?? 't1',
          delta: 'Unlink test complete',
        });
        params.onEvent?.({
          type: 'turn.completed',
          turnId: turnId ?? 't1',
        });
      },
    });

    const daemon = await bootDaemon({ drivers: [driver] });
    const prof = await createProfile(daemon, 'driver-unlink', 'Unlink Driver');
    const repoPath = await initTempGitRepo(tmpDir, 'unlink-repo');
    const proj = await registerProject(daemon, repoPath, 'Unlink Repo');

    // Seed a Bot and Conversation so we can link the Code Session to both
    const botRes = await fetch(`${daemon.url}/api/v1/bots`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        slug: 'unlink-bot',
        name: 'Unlink Bot',
        avatar: { kind: 'emoji', value: '🤖' },
        defaultProviderProfileId: prof.id,
      }),
    });
    expect(botRes.status).toBe(201);
    const bot = (await botRes.json()) as { id: string };

    const now = new Date().toISOString();
    const conv = await storage.repos.conversations.upsert({
      id: 'conv_unlink_test',
      workspaceId: 'ws_default',
      kind: 'direct_chat',
      title: 'Unlink Chat',
      topic: '',
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: bot.id,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    const { ws, events } = await connectWs(daemon.url, token);

    // Launch linked session via orchestrator (turn 1 pauses on approval + turnGate)
    const created = await daemon.codeSessionOrchestrator.createCodeSession(
      'ws_default',
      {
        projectId: proj.project.id,
        providerProfileId: prof.id,
        title: 'Linked Running Session',
        prompt: 'Start work',
        createWorktree: true,
      },
      {
        actorKind: 'bot',
        actorId: bot.id,
        linkedBotId: bot.id,
        linkedConversationId: conv.id,
      },
    );
    const csId = created.codeSession.id;
    await turnStarted;
    const approvalCreatedEvent = await waitForEvent(events, (e) => e.type === 'approval.created');
    const approvalId = (approvalCreatedEvent.payload as { approval: { id: string } }).approval.id;

    // Non-null linkedConversationId rejected with 400
    const badPatchRes = await fetch(`${daemon.url}/api/v1/code-sessions/${csId}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ linkedConversationId: 'conv_other' }),
    });
    expect(badPatchRes.status).toBe(400);

    // Non-human actor unlink rejected with 403
    const { Hono } = await import('hono');
    const { createCodeSessionRoutes } = await import('../routes/code-sessions.js');
    const botApp = new Hono();
    botApp.use('*', async (c, next) => {
      (c as unknown as { set(k: string, v: unknown): void }).set('requestContext', {
        workspaceId: 'ws_default',
        actor: { kind: 'bot', id: bot.id },
      });
      await next();
    });
    botApp.route(
      '/code-sessions',
      createCodeSessionRoutes({ storage, orchestrator: daemon.codeSessionOrchestrator }),
    );
    const botUnlinkRes = await botApp.request(`/code-sessions/${csId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ linkedConversationId: null }),
    });
    expect(botUnlinkRes.status).toBe(403);
    expect(await botUnlinkRes.json()).toEqual({
      error: 'Only human actors may unlink a Code Session from a conversation',
    });

    // Still linked in SQLite
    expect((await storage.repos.codeSessions.getById(csId))?.linkedConversationId).toBe(conv.id);

    // Human unlink while waiting_approval / turn running succeeds without stopping turn or clearing approval
    const updatedAtBeforeUnlink = (await storage.repos.codeSessions.getById(csId))?.updatedAt;
    const seqBeforeUnlink = events[events.length - 1]?.seq ?? 0;
    const unlinkRes = await fetch(`${daemon.url}/api/v1/code-sessions/${csId}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ linkedConversationId: null }),
    });
    expect(unlinkRes.status).toBe(200);
    const unlinkBody = (await unlinkRes.json()) as UpdateCodeSessionResponse;
    expect(unlinkBody.handoffTriggered).toBe(false);
    expect(unlinkBody.codeSession.linkedConversationId).toBeNull();
    expect(unlinkBody.codeSession.linkedBotId).toBe(bot.id);
    expect(unlinkBody.codeSession.updatedAt).toBe(updatedAtBeforeUnlink);

    // Persisted in SQLite, turn still active, approval still pending, writer lock intact
    const storedAfterUnlink = await storage.repos.codeSessions.getById(csId);
    expect(storedAfterUnlink?.linkedConversationId).toBeNull();
    expect(storedAfterUnlink?.linkedBotId).toBe(bot.id);
    expect(daemon.codeSessionOrchestrator.getRuntimeState(csId)).toBe('waiting_approval');
    expect((await storage.repos.approvals.getById(approvalId))?.status).toBe('pending');
    const mountsDuringTurn = await storage.repos.codeSessions.listMounts(csId);
    expect(mountsDuringTurn.some((m) => m.role === 'writer')).toBe(true);

    // Broadcast code_session.updated with linkedConversationId: null and lastTurnStatus: null (streaming)
    const unlinkEvent = await waitForEvent(
      events,
      (e) =>
        e.seq > seqBeforeUnlink &&
        e.type === 'code_session.updated' &&
        (e.payload as { codeSession?: { id: string; linkedConversationId: string | null } })
          .codeSession?.id === csId,
    );
    const unlinkPayload = unlinkEvent.payload as {
      codeSession: { linkedConversationId: string | null; linkedBotId: string | null };
      lastTurnStatus: string | null;
      runtimeState: string;
    };
    expect(unlinkPayload.codeSession.linkedConversationId).toBeNull();
    expect(unlinkPayload.codeSession.linkedBotId).toBe(bot.id);
    expect(unlinkPayload.lastTurnStatus).toBeNull();
    expect(unlinkPayload.runtimeState).toBe('waiting_approval');

    // Approve and verify the resulting running broadcast does NOT resurface stale linkedConversationId
    const seqBeforeResolve = events[events.length - 1]?.seq ?? 0;
    const resolveRes = await fetch(`${daemon.url}/api/v1/approvals/${approvalId}/resolve`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ decision: 'approve_once' }),
    });
    expect(resolveRes.status).toBe(200);
    const resumedRunningEvent = await waitForEvent(
      events,
      (e) =>
        e.seq > seqBeforeResolve &&
        e.type === 'code_session.updated' &&
        (e.payload as { codeSession?: { id: string }; runtimeState?: string }).codeSession?.id ===
          csId &&
        (e.payload as { runtimeState?: string }).runtimeState === 'running',
    );
    expect(
      (resumedRunningEvent.payload as { codeSession: { linkedConversationId: string | null } })
        .codeSession.linkedConversationId,
    ).toBeNull();

    releaseTurn();
    await waitForEvent(
      events,
      (e) =>
        e.seq > seqBeforeResolve &&
        e.type === 'code_session.updated' &&
        (e.payload as { codeSession?: { id: string }; runtimeState?: string }).codeSession?.id ===
          csId &&
        (e.payload as { runtimeState?: string }).runtimeState === 'idle',
    );

    // Idempotent unlink when already null returns 200 without bumping updatedAt and broadcasts lastTurnStatus: 'completed'
    const updatedAtBeforeIdem = (await storage.repos.codeSessions.getById(csId))?.updatedAt;
    const seqBeforeIdem = events[events.length - 1]?.seq ?? 0;
    const idemRes = await fetch(`${daemon.url}/api/v1/code-sessions/${csId}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ linkedConversationId: null }),
    });
    expect(idemRes.status).toBe(200);
    const idemBody = (await idemRes.json()) as UpdateCodeSessionResponse;
    expect(idemBody.codeSession.updatedAt).toBe(updatedAtBeforeIdem);
    expect(idemBody.handoffTriggered).toBe(false);
    expect(idemBody.codeSession.linkedConversationId).toBeNull();
    expect(idemBody.codeSession.linkedBotId).toBe(bot.id);

    const idemEvent = await waitForEvent(
      events,
      (e) =>
        e.seq > seqBeforeIdem &&
        e.type === 'code_session.updated' &&
        (e.payload as { codeSession?: { id: string } }).codeSession?.id === csId,
    );
    expect((idemEvent.payload as { lastTurnStatus: string | null }).lastTurnStatus).toBe(
      'completed',
    );

    // Unlink also works on archived sessions
    const archivedSession = await daemon.codeSessionOrchestrator.createCodeSession(
      'ws_default',
      {
        projectId: proj.project.id,
        providerProfileId: prof.id,
        title: 'Linked Archived Session',
        prompt: 'Quick task',
        createWorktree: true,
      },
      {
        actorKind: 'bot',
        actorId: bot.id,
        linkedBotId: bot.id,
        linkedConversationId: conv.id,
      },
    );
    const archivedCsId = archivedSession.codeSession.id;
    await waitForEvent(
      events,
      (e) =>
        e.type === 'code_session.updated' &&
        (e.payload as { codeSession?: { id: string }; runtimeState?: string }).codeSession?.id ===
          archivedCsId &&
        (e.payload as { runtimeState?: string }).runtimeState === 'idle',
    );

    const archiveRes = await fetch(`${daemon.url}/api/v1/code-sessions/${archivedCsId}/archive`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    expect(archiveRes.status).toBe(200);

    const archivedUnlinkRes = await fetch(`${daemon.url}/api/v1/code-sessions/${archivedCsId}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ linkedConversationId: null }),
    });
    expect(archivedUnlinkRes.status).toBe(200);
    const archivedUnlinkBody = (await archivedUnlinkRes.json()) as UpdateCodeSessionResponse;
    expect(archivedUnlinkBody.codeSession.status).toBe('archived');
    expect(archivedUnlinkBody.codeSession.linkedConversationId).toBeNull();
    expect(archivedUnlinkBody.codeSession.linkedBotId).toBe(bot.id);
    const storedArchived = await storage.repos.codeSessions.getById(archivedCsId);
    expect(storedArchived?.status).toBe('archived');
    expect(storedArchived?.linkedConversationId).toBeNull();
    expect(storedArchived?.linkedBotId).toBe(bot.id);

    ws.close();
  });

  it('hydrates lastTurnStatus on GET /code-sessions, GET /code-sessions/:id, and WS code_session.updated across completed, failed, streaming, interrupted, and crash recovery (SIN-9 M2)', async () => {
    let mode: 'complete' | 'fail' | 'stream_then_stop' = 'complete';
    let streamStartedResolve: (() => void) | null = null;

    const driver = createMockDriver({
      id: 'driver-last-turn',
      onPrompt: async (_text, params, turnId, cancelSignal) => {
        if (mode === 'complete') {
          params.onEvent?.({
            type: 'message.delta',
            turnId: turnId ?? 't1',
            delta: 'Completed turn output',
          });
          params.onEvent?.({
            type: 'turn.completed',
            turnId: turnId ?? 't1',
          });
          return;
        }
        if (mode === 'fail') {
          params.onEvent?.({
            type: 'turn.failed',
            turnId: turnId ?? 't1',
            error: 'Simulated provider failure',
          });
          return;
        }
        streamStartedResolve?.();
        streamStartedResolve = null;
        await new Promise<void>((resolve) => {
          cancelSignal.onCancel(resolve);
          if (cancelSignal.cancelled) resolve();
        });
        params.onEvent?.({
          type: 'turn.interrupted',
          turnId: turnId ?? 't1',
          reason: 'cancelled',
        });
      },
    });

    const daemon = await bootDaemon({ drivers: [driver] });
    const prof = await createProfile(daemon, 'driver-last-turn', 'Last Turn Driver');
    const repoPath = await initTempGitRepo(tmpDir, 'last-turn-repo');
    const proj = await registerProject(daemon, repoPath, 'Last Turn Repo');
    const { ws, events } = await connectWs(daemon.url, token);

    const fetchStatus = async (id: string) => {
      const [listRes, getRes] = await Promise.all([
        fetch(`${daemon.url}/api/v1/code-sessions`, { headers }),
        fetch(`${daemon.url}/api/v1/code-sessions/${id}`, { headers }),
      ]);
      expect(listRes.status).toBe(200);
      expect(getRes.status).toBe(200);
      const listBody = (await listRes.json()) as { codeSessions: CodeSessionSummary[] };
      const getBody = (await getRes.json()) as GetCodeSessionResponse;
      return {
        listStatus: listBody.codeSessions.find((s) => s.id === id)?.lastTurnStatus,
        getStatus: getBody.lastTurnStatus,
      };
    };

    // 1. Completed turn
    mode = 'complete';
    const createRes = await fetch(`${daemon.url}/api/v1/code-sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: proj.project.id,
        providerProfileId: prof.id,
        title: 'Status Session',
        prompt: 'Turn 1',
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as CreateCodeSessionResponse;
    const csId = created.codeSession.id;

    const completedUpdate = await waitForEvent(
      events,
      (e) =>
        e.type === 'code_session.updated' &&
        (e.payload as { codeSession?: { id: string }; runtimeState?: string }).codeSession?.id ===
          csId &&
        (e.payload as { runtimeState?: string }).runtimeState === 'idle',
    );
    expect((completedUpdate.payload as { lastTurnStatus?: string | null }).lastTurnStatus).toBe(
      'completed',
    );
    expect(await fetchStatus(csId)).toEqual({ listStatus: 'completed', getStatus: 'completed' });

    // 2. Failed turn
    mode = 'fail';
    const seqBeforeFail = events[events.length - 1]?.seq ?? 0;
    const failSend = await fetch(`${daemon.url}/api/v1/code-sessions/${csId}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ contentMd: 'Turn 2 fails' }),
    });
    expect(failSend.status).toBe(202);
    const failedUpdate = await waitForEvent(
      events,
      (e) =>
        e.seq > seqBeforeFail &&
        e.type === 'code_session.updated' &&
        (e.payload as { codeSession?: { id: string }; runtimeState?: string }).codeSession?.id ===
          csId &&
        (e.payload as { runtimeState?: string }).runtimeState === 'idle',
    );
    expect((failedUpdate.payload as { lastTurnStatus?: string | null }).lastTurnStatus).toBe(
      'failed',
    );
    expect(await fetchStatus(csId)).toEqual({ listStatus: 'failed', getStatus: 'failed' });

    // 3. New streaming turn after failure resets lastTurnStatus to null while running, then stop -> 'interrupted'
    mode = 'stream_then_stop';
    const streamStarted = new Promise<void>((resolve) => {
      streamStartedResolve = resolve;
    });
    const seqBeforeStream = events[events.length - 1]?.seq ?? 0;
    const streamSend = await fetch(`${daemon.url}/api/v1/code-sessions/${csId}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ contentMd: 'Turn 3 streaming' }),
    });
    expect(streamSend.status).toBe(202);
    await streamStarted;

    expect(await fetchStatus(csId)).toEqual({ listStatus: null, getStatus: null });

    const stopRes = await fetch(`${daemon.url}/api/v1/code-sessions/${csId}/stop`, {
      method: 'POST',
      headers,
    });
    expect(stopRes.status).toBe(200);
    const interruptedUpdate = await waitForEvent(
      events,
      (e) =>
        e.seq > seqBeforeStream &&
        e.type === 'code_session.updated' &&
        (e.payload as { codeSession?: { id: string }; runtimeState?: string }).codeSession?.id ===
          csId &&
        (e.payload as { runtimeState?: string }).runtimeState === 'idle',
    );
    expect((interruptedUpdate.payload as { lastTurnStatus?: string | null }).lastTurnStatus).toBe(
      'interrupted',
    );
    expect(await fetchStatus(csId)).toEqual({
      listStatus: 'interrupted',
      getStatus: 'interrupted',
    });

    // 4. Crash recovery marks in-flight streaming message as 'interrupted' -> hydrated as 'interrupted'
    const now = new Date(Date.now() + 10_000).toISOString();
    await storage.repos.codeMessages.upsert({
      id: 'cmsg_crash_in_flight',
      workspaceId: 'ws_default',
      codeSessionId: csId,
      counterpartCodeSessionId: null,
      authorKind: 'provider',
      authorId: null,
      turnId: 'cturn_crash',
      status: 'streaming',
      contentMd: 'in flight before crash',
      blocks: [],
      createdAt: now,
    });
    expect(await fetchStatus(csId)).toEqual({ listStatus: null, getStatus: null });

    const recovery = await runBootCrashRecovery({ storage, workspaceId: 'ws_default' });
    expect(recovery.interruptedCodeMessages).toBe(1);
    expect(await fetchStatus(csId)).toEqual({
      listStatus: 'interrupted',
      getStatus: 'interrupted',
    });

    ws.close();
  });

  it('supports SIN-10 force-push approvals under Auto (code_loose) and Workspace Skill reads under shared/skills/', async () => {
    const capturedSpawns: SpawnSessionParams[] = [];
    const permissionDecisions: Array<{ label: string; decision: string }> = [];

    // Create an enabled Workspace Skill under <workspaceRoot>/shared/skills/create-task/
    const skillDir = path.join(workspaceRoot, 'shared', 'skills', 'create-task');
    const skillFile = path.join(skillDir, 'SKILL.md');
    const sharedPlan = path.join(workspaceRoot, 'shared', 'plan.md');
    await fs.promises.mkdir(skillDir, { recursive: true });
    await fs.promises.writeFile(
      skillFile,
      '---\nname: create-task\ndescription: File Linear issues\n---\nRead this skill first.\n',
      'utf8',
    );
    await fs.promises.writeFile(sharedPlan, 'PRIVATE_SHARED_PLAN\n', 'utf8');

    const gitPushCalls: string[][] = [];
    let mockCurrentBranch: string | null = 'singularity/rebased-branch';
    const customRunner: ExecFileRunner = async (file, args, options) => {
      if (file === 'git' && args[0] === 'push') {
        gitPushCalls.push(args);
        return { stdout: '', stderr: 'To origin\n + abc..def forced update' };
      }
      if (file === 'git' && args.includes('symbolic-ref') && args.includes('HEAD')) {
        if (mockCurrentBranch === null) {
          throw new Error('detached HEAD');
        }
        return { stdout: `${mockCurrentBranch}\n`, stderr: '' };
      }
      if (file === 'gh' && args[0] === 'pr' && (args[1] === 'create' || args[1] === 'edit')) {
        return { stdout: 'https://github.com/acme/repo/pull/99\n', stderr: '' };
      }
      if (file === 'gh' && args[0] === 'pr' && args[1] === 'view') {
        return {
          stdout: JSON.stringify({
            number: 99,
            title: 'Rebased PR',
            url: 'https://github.com/acme/repo/pull/99',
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

    const driver = createMockDriver({
      id: 'mock-sin10',
      onSpawn: (params) => capturedSpawns.push(params),
      onPrompt: async (_text, params, turnId) => {
        // Verify enabled Workspace Skill read auto-allows in Auto (code_loose)
        const readRes = await params.onPermissionRequest?.({
          requestId: 'req_skill_read',
          turnId: turnId ?? 't1',
          acpSessionId: 'acp_sin10',
          category: 'mcp_tool',
          title: `Read ${skillFile}`,
          payload: { path: skillFile, readOnly: true, outsideWorkspace: false },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        });
        permissionDecisions.push({ label: 'skill-read', decision: readRes?.decision ?? 'none' });

        // Verify shell cat on enabled Workspace Skill auto-allows in Auto (code_loose)
        const catRes = await params.onPermissionRequest?.({
          requestId: 'req_skill_cat',
          turnId: turnId ?? 't1',
          acpSessionId: 'acp_sin10',
          category: 'shell',
          title: `cat ${skillFile}`,
          payload: { command: `cat "${skillFile}"` },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        });
        permissionDecisions.push({ label: 'skill-cat', decision: catRes?.decision ?? 'none' });
      },
    });

    const daemon = await bootDaemon({
      drivers: [driver],
      gitWorktree: new GitWorktreeService({ execFile: customRunner }),
    });
    await createProfile(daemon, 'mock-sin10', 'SIN-10 Driver');
    const repoDir = await initTempGitRepo(tmpDir, 'sin10-repo');
    const proj = await registerProject(daemon, repoDir, 'SIN-10 Repo');
    const { ws, events } = await connectWs(daemon.url, token);

    const createRes = await fetch(`${daemon.url}/api/v1/code-sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: proj.project.id,
        prompt: 'Rebase and update PR',
        autonomyPolicy: 'code_loose',
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as CreateCodeSessionResponse;
    await waitForEvent(events, (e) => e.type === 'code_session.turn_completed');

    const csId = created.codeSession.id;
    const wtId = created.mounts[0]!.worktree.id;
    expect(await storage.repos.codeSessions.claimWriterLocks(csId, [wtId])).toEqual({ ok: true });

    // 1. System prompt includes fetch, pull, force-push guidance and Workspace Skill path
    const spawn = capturedSpawns[0]!;
    const promptText = spawn.systemPrompt?.text ?? '';
    expect(promptText).toContain('fetch_worktree');
    expect(promptText).toContain('pull_worktree_branch');
    expect(promptText).toContain('force: true');
    expect(promptText).toContain('forcePush: true');
    expect(promptText).toContain('--force-with-lease');
    expect(promptText).toContain('create-task');

    // 2. Spawn isolation policy includes enabled Workspace Skill dir in readOnlyExtraPaths
    expect(spawn.isolationPolicy?.readOnlyExtraPaths).toContain(path.resolve(skillDir));
    expect(permissionDecisions).toEqual([
      { label: 'skill-read', decision: 'approve_once' },
      { label: 'skill-cat', decision: 'approve_once' },
    ]);

    // 3. Non-force provider push in code_loose runs without raising Approval
    const normalPush = await daemon.codeSessionOrchestrator.pushWorktreeBranch(
      'ws_default',
      csId,
      wtId,
      { actorKind: 'provider' },
    );
    expect(normalPush.pushed).toBe(true);
    expect(normalPush.forced).toBeUndefined();
    expect(gitPushCalls.at(-1)).toEqual([
      'push',
      '-u',
      '--',
      'origin',
      'singularity/rebased-branch',
    ]);

    // 4. Force-push provider call in code_loose ALWAYS raises a forceAsk Approval; approving executes --force-with-lease
    const forcePushPromise = daemon.codeSessionOrchestrator.pushWorktreeBranch(
      'ws_default',
      csId,
      wtId,
      { actorKind: 'provider', force: true },
    );
    const forceApprEvt = await waitForEvent(
      events,
      (e) =>
        e.type === 'approval.created' &&
        (e.payload as { approval: { codeSessionId: string; payload: Record<string, unknown> } })
          .approval.codeSessionId === csId &&
        (e.payload as { approval: { payload: Record<string, unknown> } }).approval.payload
          .action === 'push_worktree_branch',
    );
    const forceAppr = (
      forceApprEvt.payload as { approval: { id: string; payload: Record<string, unknown> } }
    ).approval;
    expect(forceAppr.payload.forceAsk).toBe(true);
    expect(forceAppr.payload.force).toBe(true);
    expect(String(forceAppr.payload.command)).toContain('--force-with-lease');

    const approveForceRes = await fetch(`${daemon.url}/api/v1/approvals/${forceAppr.id}/resolve`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ decision: 'approve_once' }),
    });
    expect(approveForceRes.status).toBe(200);

    const forcePushRes = await forcePushPromise;
    expect(forcePushRes.pushed).toBe(true);
    expect(forcePushRes.forced).toBe(true);
    expect(gitPushCalls.at(-1)).toEqual([
      'push',
      '--force-with-lease',
      '-u',
      '--',
      'origin',
      'singularity/rebased-branch',
    ]);

    // 5. Denying a force-push Approval rejects with 403 and does NOT run git push
    const pushCountBeforeDeny = gitPushCalls.length;
    const deniedPushResult = daemon.codeSessionOrchestrator
      .pushWorktreeBranch('ws_default', csId, wtId, { actorKind: 'provider', force: true })
      .then(
        () => null,
        (err: unknown) => err,
      );
    const denyApprEvt = await waitForEvent(
      events,
      (e) =>
        e.type === 'approval.created' &&
        (e.payload as { approval: { id: string } }).approval.id !== forceAppr.id,
    );
    const denyApprId = (denyApprEvt.payload as { approval: { id: string } }).approval.id;
    await fetch(`${daemon.url}/api/v1/approvals/${denyApprId}/resolve`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ decision: 'deny' }),
    });
    const deniedErr = await deniedPushResult;
    expect(deniedErr).toBeInstanceOf(Error);
    expect((deniedErr as Error).message).toMatch(/denied by human approval/i);
    expect(gitPushCalls.length).toBe(pushCountBeforeDeny);

    // 6. open_pull_request with pushFirst + forcePush in code_loose ALSO raises a forceAsk Approval
    const forcePrPromise = daemon.codeSessionOrchestrator.openOrEditPullRequest(
      'ws_default',
      csId,
      wtId,
      { title: 'Rebased PR', pushFirst: true, forcePush: true },
      { actorKind: 'provider' },
    );
    const prApprEvt = await waitForEvent(
      events,
      (e) =>
        e.type === 'approval.created' &&
        (e.payload as { approval: { payload: Record<string, unknown> } }).approval.payload
          .action === 'open_pull_request',
    );
    const prAppr = (
      prApprEvt.payload as { approval: { id: string; payload: Record<string, unknown> } }
    ).approval;
    expect(prAppr.payload.forceAsk).toBe(true);
    expect(prAppr.payload.forcePush).toBe(true);
    expect(String(prAppr.payload.command)).toContain('--force-with-lease');

    await fetch(`${daemon.url}/api/v1/approvals/${prAppr.id}/resolve`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ decision: 'approve_once' }),
    });
    const forcePrRes = await forcePrPromise;
    expect(forcePrRes.pushed).toBe(true);
    expect(forcePrRes.prStatus.number).toBe(99);
    expect(gitPushCalls.at(-1)).toEqual([
      'push',
      '--force-with-lease',
      '-u',
      '--',
      'origin',
      'singularity/rebased-branch',
    ]);

    // 7. Default branch and detached HEAD stay refused immediately WITHOUT raising an Approval
    const approvalCountBeforeRefusal = (await storage.repos.approvals.list('ws_default')).length;

    mockCurrentBranch = 'main';
    await expect(
      daemon.codeSessionOrchestrator.pushWorktreeBranch('ws_default', csId, wtId, {
        actorKind: 'provider',
        force: true,
      }),
    ).rejects.toThrow(/default branch/i);

    mockCurrentBranch = null;
    await expect(
      daemon.codeSessionOrchestrator.pushWorktreeBranch('ws_default', csId, wtId, {
        actorKind: 'provider',
        force: true,
      }),
    ).rejects.toThrow(/detached/i);

    expect((await storage.repos.approvals.list('ws_default')).length).toBe(
      approvalCountBeforeRefusal,
    );

    // 8. Human REST endpoint supports optional { force: true }
    mockCurrentBranch = 'singularity/rebased-branch';
    const humanForceRes = await fetch(
      `${daemon.url}/api/v1/code-sessions/${csId}/worktrees/${wtId}/push`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ force: true }),
      },
    );
    expect(humanForceRes.status).toBe(200);
    expect(((await humanForceRes.json()) as { forced?: boolean }).forced).toBe(true);

    // Unused variable check guard for sharedPlan created above
    expect(fs.existsSync(sharedPlan)).toBe(true);
    ws.close();
  });

  it('includes the shared provider-memory deny rule in repo-mounted and repo-less spawn prompts without leaking the workspace base prompt', async () => {
    const capturedSpawns: SpawnSessionParams[] = [];
    const driver = createMockDriver({
      id: 'mock-provider-memory',
      onSpawn: (params) => capturedSpawns.push(params),
    });

    const daemon = await bootDaemon({ drivers: [driver] });
    const prof = await createProfile(daemon, 'mock-provider-memory', 'Provider Memory Driver');
    const repoPath = await initTempGitRepo(tmpDir, 'provider-memory-repo');
    const proj = await registerProject(daemon, repoPath, 'Provider Memory Repo');
    const { ws, events } = await connectWs(daemon.url, token);

    const mountedRes = await fetch(`${daemon.url}/api/v1/code-sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: proj.project.id,
        providerProfileId: prof.id,
        prompt: 'Inspect the mounted worktree',
      }),
    });
    expect(mountedRes.status).toBe(201);
    await waitForEvent(events, (e) => e.type === 'code_session.turn_completed');

    const repoLessRes = await fetch(`${daemon.url}/api/v1/code-sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        providerProfileId: prof.id,
        prompt: 'Draft notes in scratch',
        createWorktree: false,
      }),
    });
    expect(repoLessRes.status).toBe(201);
    const repoLessCreated = (await repoLessRes.json()) as CreateCodeSessionResponse;
    await waitForEvent(
      events,
      (e) =>
        e.type === 'code_session.turn_completed' &&
        (e.payload as { turnId: string }).turnId === repoLessCreated.turnId,
    );

    expect(capturedSpawns.length).toBeGreaterThanOrEqual(2);
    const mountedPrompt = capturedSpawns[0]!.systemPrompt?.text ?? '';
    const repoLessPrompt = capturedSpawns[1]!.systemPrompt?.text ?? '';

    for (const promptText of [mountedPrompt, repoLessPrompt]) {
      expect(promptText).toContain(PROVIDER_MEMORY_DENY_RULE);
      expect(promptText).toContain(
        'Bot durable notes and preferences go in the Bot memory or private path, not in provider memory stores (~/.grok/, ~/.gemini/, ~/.claude/, ~/.codex/).',
      );
      expect(promptText).toContain(
        'Code Session durable notes go in the mounted worktree or workspace shared scratch already granted to that session.',
      );
      expect(promptText).toContain(
        'Provider runtime directories remain available for provider-managed state, plans, and temporary files.',
      );
      expect(promptText).not.toContain('UNIQUE_WORKSPACE_BASE_PROMPT_NEVER_LEAK');
      expect(promptText).not.toContain('## Singularity Harness');
      expect(promptText).not.toContain('## Workspace Base Instructions');
    }

    expect(repoLessPrompt).toContain('## Agent Environment');
    expect(repoLessPrompt).toContain('repo-less fresh-context Agent');

    ws.close();
  });

  it('inherits linked Bot filesystem access for repo-less Agents and keeps unlinked repo-less Agents denied', async () => {
    const capturedSpawns: SpawnSessionParams[] = [];
    const driver = createMockDriver({
      id: 'mock-linked-bot-isolation',
      onSpawn: (params) => capturedSpawns.push(params),
    });

    const daemon = await bootDaemon({ drivers: [driver] });
    const prof = await createProfile(
      daemon,
      'mock-linked-bot-isolation',
      'Linked Isolation Driver',
    );
    fs.mkdirSync(path.join(workspaceRoot, 'bots', 'neal', 'private'), { recursive: true });
    fs.mkdirSync(path.join(workspaceRoot, 'bots', 'neal', 'artifacts'), { recursive: true });
    fs.mkdirSync(path.join(workspaceRoot, 'bots', 'peer', 'private'), { recursive: true });
    fs.mkdirSync(path.join(workspaceRoot, 'shared'), { recursive: true });
    fs.mkdirSync(path.join(workspaceRoot, 'services'), { recursive: true });

    const botRes = await fetch(`${daemon.url}/api/v1/bots`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        slug: 'neal',
        name: 'Neal',
        avatar: { kind: 'emoji', value: '🤖' },
        defaultProviderProfileId: prof.id,
      }),
    });
    expect(botRes.status).toBe(201);
    const bot = (await botRes.json()) as { id: string };

    const peerRes = await fetch(`${daemon.url}/api/v1/bots`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        slug: 'peer',
        name: 'Peer',
        avatar: { kind: 'emoji', value: '🤖' },
        defaultProviderProfileId: prof.id,
      }),
    });
    expect(peerRes.status).toBe(201);

    const artifactsFile = path.join(
      workspaceRoot,
      'bots',
      'neal',
      'artifacts',
      'poteto-method-guide.html',
    );
    const ownPrivate = path.join(workspaceRoot, 'bots', 'neal', 'private', 'notes.md');
    const peerPrivate = path.join(workspaceRoot, 'bots', 'peer', 'private', 'secret.md');
    fs.writeFileSync(artifactsFile, '<html>old</html>\n', 'utf8');
    fs.writeFileSync(ownPrivate, 'own-private\n', 'utf8');
    fs.writeFileSync(peerPrivate, 'peer-private\n', 'utf8');

    const { ws, events } = await connectWs(daemon.url, token);

    const linked = await daemon.codeSessionOrchestrator.createCodeSession(
      'ws_default',
      {
        providerProfileId: prof.id,
        prompt: 'Rewrite the method guide',
        title: 'Rewrite guide',
        createWorktree: false,
      },
      { actorKind: 'bot', actorId: bot.id, linkedBotId: bot.id },
    );
    await waitForEvent(
      events,
      (e) =>
        e.type === 'code_session.turn_completed' &&
        (e.payload as { turnId: string }).turnId === linked.turnId,
    );

    const linkedSpawn = capturedSpawns.find((params) =>
      params.cwd.includes(path.join('agent-scratch', linked.codeSession.id)),
    );
    expect(linkedSpawn?.isolationPolicy?.botHomeDir).toBe(path.join(workspaceRoot, 'bots', 'neal'));
    expect(linkedSpawn?.isolationPolicy?.writableWorktreePaths).toContain(
      path.join(workspaceRoot, 'bots', 'neal'),
    );
    expect(checkPathAccess(artifactsFile, 'write', linkedSpawn!.isolationPolicy!).allowed).toBe(
      true,
    );
    expect(checkPathAccess(ownPrivate, 'read', linkedSpawn!.isolationPolicy!).allowed).toBe(true);
    expect(checkPathAccess(peerPrivate, 'read', linkedSpawn!.isolationPolicy!).allowed).toBe(false);

    const unlinkedRes = await fetch(`${daemon.url}/api/v1/code-sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        providerProfileId: prof.id,
        prompt: 'Draft notes in scratch',
        createWorktree: false,
      }),
    });
    expect(unlinkedRes.status).toBe(201);
    const unlinked = (await unlinkedRes.json()) as CreateCodeSessionResponse;
    await waitForEvent(
      events,
      (e) =>
        e.type === 'code_session.turn_completed' &&
        (e.payload as { turnId: string }).turnId === unlinked.turnId,
    );
    const unlinkedSpawn = capturedSpawns.find((params) =>
      params.cwd.includes(path.join('agent-scratch', unlinked.codeSession.id)),
    );
    expect(unlinkedSpawn?.isolationPolicy?.botHomeDir ?? '').toBe('');
    expect(checkPathAccess(artifactsFile, 'read', unlinkedSpawn!.isolationPolicy!).allowed).toBe(
      false,
    );
    expect(checkPathAccess(ownPrivate, 'read', unlinkedSpawn!.isolationPolicy!).allowed).toBe(
      false,
    );

    ws.close();
  });

  it('runs host-side fetch_worktree without noisy approvals and gates pull_worktree_branch by autonomyPolicy with dirty/detached/ref validation', async () => {
    const fetchCalls: string[][] = [];
    const pullCalls: string[][] = [];
    let mockCurrentBranch: string | null = 'singularity/fetch-pull-test';
    let mockPorcelainStatus = '';
    let mockHeadSha = '111aaaa';

    const customRunner: ExecFileRunner = async (file, args, options) => {
      if (file === 'git' && args[0] === 'fetch') {
        fetchCalls.push([...args]);
        return { stdout: '', stderr: 'From origin\n * branch main -> FETCH_HEAD' };
      }
      if (file === 'git' && args[0] === 'pull') {
        pullCalls.push([...args]);
        mockHeadSha = '222bbbb';
        return { stdout: 'Fast-forward\n', stderr: '' };
      }
      if (
        file === 'git' &&
        args.includes('symbolic-ref') &&
        args.includes('--short') &&
        args[args.length - 1] === 'HEAD' &&
        args[1]?.includes('worktrees')
      ) {
        if (!mockCurrentBranch) {
          throw new Error('not a symbolic ref');
        }
        return { stdout: `${mockCurrentBranch}\n`, stderr: '' };
      }
      if (
        file === 'git' &&
        args.includes('status') &&
        args.includes('--porcelain=v1') &&
        args[1]?.includes('worktrees')
      ) {
        return { stdout: mockPorcelainStatus, stderr: '' };
      }
      if (
        file === 'git' &&
        args.includes('rev-parse') &&
        args[args.length - 1] === 'HEAD' &&
        args[1]?.includes('worktrees')
      ) {
        return { stdout: `${mockHeadSha}\n`, stderr: '' };
      }
      const res = await execFileAsync(file, args, {
        cwd: options?.cwd,
        timeout: options?.timeout,
        encoding: 'utf8',
      });
      return { stdout: res.stdout, stderr: res.stderr };
    };

    const driver = createMockDriver({ id: 'mock-fetch-pull' });
    const daemon = await bootDaemon({
      drivers: [driver],
      gitWorktree: new GitWorktreeService({ execFile: customRunner }),
    });
    const prof = await createProfile(daemon, 'mock-fetch-pull', 'Fetch Pull Driver');
    const repoDir = await initTempGitRepo(tmpDir, 'fetch-pull-repo');
    const proj = await registerProject(daemon, repoDir, 'Fetch Pull Repo');
    const { ws, events } = await connectWs(daemon.url, token);

    // Create a code_default (Supervised) session and a code_loose (Auto) session
    const supervisedRes = await fetch(`${daemon.url}/api/v1/code-sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: proj.project.id,
        providerProfileId: prof.id,
        prompt: 'Sync refs in supervised mode',
        autonomyPolicy: 'code_default',
      }),
    });
    expect(supervisedRes.status).toBe(201);
    const supervised = (await supervisedRes.json()) as CreateCodeSessionResponse;
    await waitForEvent(
      events,
      (e) =>
        e.type === 'code_session.turn_completed' &&
        (e.payload as { turnId: string }).turnId === supervised.turnId,
    );

    const autoRes = await fetch(`${daemon.url}/api/v1/code-sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: proj.project.id,
        providerProfileId: prof.id,
        prompt: 'Sync refs in auto mode',
        autonomyPolicy: 'code_loose',
      }),
    });
    expect(autoRes.status).toBe(201);
    const auto = (await autoRes.json()) as CreateCodeSessionResponse;
    await waitForEvent(
      events,
      (e) =>
        e.type === 'code_session.turn_completed' &&
        (e.payload as { turnId: string }).turnId === auto.turnId,
    );

    const supCsId = supervised.codeSession.id;
    const supWtId = supervised.mounts[0]!.worktree.id;
    const autoCsId = auto.codeSession.id;
    const autoWtId = auto.mounts[0]!.worktree.id;
    expect(await storage.repos.codeSessions.claimWriterLocks(supCsId, [supWtId])).toEqual({
      ok: true,
    });
    expect(await storage.repos.codeSessions.claimWriterLocks(autoCsId, [autoWtId])).toEqual({
      ok: true,
    });

    // 1. fetch_worktree runs WITHOUT raising an Approval in BOTH code_default and code_loose
    const approvalsBeforeFetch = (await storage.repos.approvals.list('ws_default')).length;
    const supFetch = await daemon.codeSessionOrchestrator.fetchWorktree(
      'ws_default',
      supCsId,
      supWtId,
      { branch: 'main', prune: true },
      { actorKind: 'provider' },
    );
    expect(supFetch).toMatchObject({
      remote: 'origin',
      branch: 'main',
      pruned: true,
      fetched: true,
    });
    expect(fetchCalls.at(-1)).toEqual(['fetch', '--prune', '--', 'origin', 'main']);

    const autoFetch = await daemon.codeSessionOrchestrator.fetchWorktree(
      'ws_default',
      autoCsId,
      autoWtId,
      {},
      { actorKind: 'provider' },
    );
    expect(autoFetch).toMatchObject({ remote: 'origin', fetched: true });
    expect(fetchCalls.at(-1)).toEqual(['fetch', '--', 'origin']);
    expect((await storage.repos.approvals.list('ws_default')).length).toBe(approvalsBeforeFetch);

    // 2. pull_worktree_branch runs WITHOUT Approval in code_loose (default --ff-only and rebase: true)
    const autoPullFf = await daemon.codeSessionOrchestrator.pullWorktreeBranch(
      'ws_default',
      autoCsId,
      autoWtId,
      {},
      { actorKind: 'provider' },
    );
    expect(autoPullFf).toMatchObject({
      branch: 'singularity/fetch-pull-test',
      remoteBranch: 'singularity/fetch-pull-test',
      mode: 'ff-only',
      pulled: true,
    });
    expect(pullCalls.at(-1)).toEqual([
      'pull',
      '--ff-only',
      '--',
      'origin',
      'singularity/fetch-pull-test',
    ]);

    const autoPullRebase = await daemon.codeSessionOrchestrator.pullWorktreeBranch(
      'ws_default',
      autoCsId,
      autoWtId,
      { branch: 'main', rebase: true },
      { actorKind: 'provider' },
    );
    expect(autoPullRebase).toMatchObject({
      branch: 'singularity/fetch-pull-test',
      remoteBranch: 'main',
      mode: 'rebase',
      pulled: true,
    });
    expect(pullCalls.at(-1)).toEqual(['pull', '--rebase', '--', 'origin', 'main']);
    expect((await storage.repos.approvals.list('ws_default')).length).toBe(approvalsBeforeFetch);

    // 3. pull_worktree_branch in code_default raises an Approval; approving executes git pull
    const supPullPromise = daemon.codeSessionOrchestrator.pullWorktreeBranch(
      'ws_default',
      supCsId,
      supWtId,
      { branch: 'main' },
      { actorKind: 'provider' },
    );
    const pullApprEvt = await waitForEvent(
      events,
      (e) =>
        e.type === 'approval.created' &&
        (e.payload as { approval: { codeSessionId: string; payload: Record<string, unknown> } })
          .approval.codeSessionId === supCsId &&
        (e.payload as { approval: { payload: Record<string, unknown> } }).approval.payload
          .action === 'pull_worktree_branch',
    );
    const pullAppr = (
      pullApprEvt.payload as { approval: { id: string; payload: Record<string, unknown> } }
    ).approval;
    expect(pullAppr.payload.command).toBe('git pull --ff-only origin main');

    const approvePullRes = await fetch(`${daemon.url}/api/v1/approvals/${pullAppr.id}/resolve`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ decision: 'approve_once' }),
    });
    expect(approvePullRes.status).toBe(200);
    const supPullRes = await supPullPromise;
    expect(supPullRes).toMatchObject({
      branch: 'singularity/fetch-pull-test',
      remoteBranch: 'main',
      mode: 'ff-only',
      pulled: true,
    });
    expect(pullCalls.at(-1)).toEqual(['pull', '--ff-only', '--', 'origin', 'main']);

    // 4. Denying pull_worktree_branch Approval in code_default rejects with 403 and does NOT run git pull
    const pullCountBeforeDeny = pullCalls.length;
    const deniedPull = daemon.codeSessionOrchestrator
      .pullWorktreeBranch('ws_default', supCsId, supWtId, {}, { actorKind: 'provider' })
      .then(
        () => null,
        (err: unknown) => err,
      );
    const denyApprEvt = await waitForEvent(
      events,
      (e) =>
        e.type === 'approval.created' &&
        (e.payload as { approval: { id: string } }).approval.id !== pullAppr.id,
    );
    const denyApprId = (denyApprEvt.payload as { approval: { id: string } }).approval.id;
    await fetch(`${daemon.url}/api/v1/approvals/${denyApprId}/resolve`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ decision: 'deny' }),
    });
    const deniedErr = await deniedPull;
    expect(deniedErr).toBeInstanceOf(Error);
    expect((deniedErr as Error).message).toMatch(/denied by human approval/i);
    expect(pullCalls.length).toBe(pullCountBeforeDeny);

    // 5. Dirty worktree, detached HEAD, and invalid ref/branch fail fast WITHOUT raising Approval
    const approvalsBeforeGuards = (await storage.repos.approvals.list('ws_default')).length;

    mockPorcelainStatus = ' M README.md\n';
    await expect(
      daemon.codeSessionOrchestrator.pullWorktreeBranch(
        'ws_default',
        supCsId,
        supWtId,
        {},
        { actorKind: 'provider' },
      ),
    ).rejects.toThrow(/dirty worktree/i);
    mockPorcelainStatus = '';

    mockCurrentBranch = null;
    await expect(
      daemon.codeSessionOrchestrator.pullWorktreeBranch(
        'ws_default',
        supCsId,
        supWtId,
        {},
        { actorKind: 'provider' },
      ),
    ).rejects.toThrow(/detached/i);
    mockCurrentBranch = 'singularity/fetch-pull-test';

    for (const badRef of ['main:refs/heads/main', '--upload-pack=evil', '+main']) {
      await expect(
        daemon.codeSessionOrchestrator.fetchWorktree(
          'ws_default',
          supCsId,
          supWtId,
          { branch: badRef },
          { actorKind: 'provider' },
        ),
      ).rejects.toThrow(/invalid branch name/i);
      await expect(
        daemon.codeSessionOrchestrator.pullWorktreeBranch(
          'ws_default',
          supCsId,
          supWtId,
          { branch: badRef },
          { actorKind: 'provider' },
        ),
      ).rejects.toThrow(/invalid branch name/i);
    }

    expect((await storage.repos.approvals.list('ws_default')).length).toBe(approvalsBeforeGuards);

    ws.close();
  });

  it('keeps git MCP fetch, pull, and push writer-only after a turn ends', async () => {
    const gitCalls: string[][] = [];
    const customRunner: ExecFileRunner = async (file, args, options) => {
      if (file === 'git' && (args[0] === 'fetch' || args[0] === 'pull' || args[0] === 'push')) {
        gitCalls.push([...args]);
        return { stdout: 'ok\n', stderr: '' };
      }
      const res = await execFileAsync(file, args, {
        cwd: options?.cwd,
        timeout: options?.timeout,
        encoding: 'utf8',
      });
      return { stdout: res.stdout, stderr: res.stderr };
    };

    let releaseTurn!: () => void;
    const turnGate = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    let capturedSpawn: SpawnSessionParams | undefined;
    const driver = createMockDriver({
      id: 'mock-git-mcp-writer',
      onSpawn: (params) => {
        capturedSpawn = params;
      },
      onPrompt: async (_text, params, turnId) => {
        await turnGate;
        params.onEvent?.({
          type: 'turn.completed',
          turnId: turnId ?? 't1',
        });
      },
    });

    const daemon = await bootDaemon({
      drivers: [driver],
      gitWorktree: new GitWorktreeService({ execFile: customRunner }),
    });
    const prof = await createProfile(daemon, 'mock-git-mcp-writer', 'Git MCP Writer Driver');
    const repoDir = await initTempGitRepo(tmpDir, 'git-mcp-writer-repo');
    const proj = await registerProject(daemon, repoDir, 'Git MCP Writer Repo');
    const { ws, events } = await connectWs(daemon.url, token);

    const createRes = await fetch(`${daemon.url}/api/v1/code-sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: proj.project.id,
        providerProfileId: prof.id,
        prompt: 'Hold the turn for git MCP writer checks',
        autonomyPolicy: 'code_loose',
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as CreateCodeSessionResponse;
    const csId = created.codeSession.id;
    const wtId = created.mounts[0]!.worktree.id;

    const writerDeadline = Date.now() + 5_000;
    while (Date.now() < writerDeadline) {
      const mounts = await storage.repos.codeSessions.listMounts(csId);
      if (capturedSpawn && mounts.some((m) => m.worktreeId === wtId && m.role === 'writer')) {
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(capturedSpawn).toBeDefined();
    expect(
      (await storage.repos.codeSessions.listMounts(csId)).find((m) => m.worktreeId === wtId)?.role,
    ).toBe('writer');

    const gitMcp = capturedSpawn!.mcpServers.find(
      (server) => server.id === 'singularity-code-git' && server.transport === 'http',
    );
    expect(gitMcp?.transport).toBe('http');
    const gitMcpToken =
      gitMcp && gitMcp.transport === 'http'
        ? gitMcp.headers.Authorization?.replace(/^Bearer\s+/i, '')
        : undefined;
    expect(gitMcpToken).toBeTruthy();

    const callGitMcp = async (name: string) => {
      const res = await fetch(`${daemon.url}/internal/mcp/code-git`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${gitMcpToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: { worktreeId: wtId } },
        }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as {
        result?: { isError?: boolean; content?: Array<{ text?: string }> };
      };
    };

    const fetchDuringTurn = await daemon.codeSessionOrchestrator.fetchWorktree(
      'ws_default',
      csId,
      wtId,
      {},
      { actorKind: 'provider' },
    );
    expect(fetchDuringTurn.fetched).toBe(true);
    const pullDuringTurn = await daemon.codeSessionOrchestrator.pullWorktreeBranch(
      'ws_default',
      csId,
      wtId,
      {},
      { actorKind: 'provider' },
    );
    expect(pullDuringTurn.pulled).toBe(true);
    const pushDuringTurn = await daemon.codeSessionOrchestrator.pushWorktreeBranch(
      'ws_default',
      csId,
      wtId,
      { actorKind: 'provider' },
    );
    expect(pushDuringTurn.pushed).toBe(true);

    const mcpFetchDuringTurn = await callGitMcp('fetch_worktree');
    expect(mcpFetchDuringTurn.result?.isError).toBeUndefined();
    const mcpPullDuringTurn = await callGitMcp('pull_worktree_branch');
    expect(mcpPullDuringTurn.result?.isError).toBeUndefined();
    const mcpPushDuringTurn = await callGitMcp('push_worktree_branch');
    expect(mcpPushDuringTurn.result?.isError).toBeUndefined();

    releaseTurn();
    await waitForEvent(
      events,
      (e) =>
        e.type === 'code_session.turn_completed' &&
        (e.payload as { turnId: string }).turnId === created.turnId,
    );
    expect(
      (await storage.repos.codeSessions.listMounts(csId)).find((m) => m.worktreeId === wtId)?.role,
    ).toBe('reader');

    const gitCallsAfterTurn = gitCalls.length;
    await expect(
      daemon.codeSessionOrchestrator.fetchWorktree(
        'ws_default',
        csId,
        wtId,
        {},
        { actorKind: 'provider' },
      ),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    await expect(
      daemon.codeSessionOrchestrator.pullWorktreeBranch(
        'ws_default',
        csId,
        wtId,
        {},
        { actorKind: 'provider' },
      ),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    await expect(
      daemon.codeSessionOrchestrator.pushWorktreeBranch('ws_default', csId, wtId, {
        actorKind: 'provider',
      }),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

    const mcpFetchAfterTurn = await callGitMcp('fetch_worktree');
    expect(mcpFetchAfterTurn.result?.isError).toBe(true);
    expect(mcpFetchAfterTurn.result?.content?.[0]?.text ?? '').toMatch(/read-only|writable/i);
    const mcpPullAfterTurn = await callGitMcp('pull_worktree_branch');
    expect(mcpPullAfterTurn.result?.isError).toBe(true);
    expect(mcpPullAfterTurn.result?.content?.[0]?.text ?? '').toMatch(/read-only|writable/i);
    const mcpPushAfterTurn = await callGitMcp('push_worktree_branch');
    expect(mcpPushAfterTurn.result?.isError).toBe(true);
    expect(mcpPushAfterTurn.result?.content?.[0]?.text ?? '').toMatch(/read-only|writable/i);
    expect(gitCalls.length).toBe(gitCallsAfterTurn);

    const humanFetch = await daemon.codeSessionOrchestrator.fetchWorktree('ws_default', csId, wtId);
    expect(humanFetch.fetched).toBe(true);
    const humanPushRes = await fetch(
      `${daemon.url}/api/v1/code-sessions/${csId}/worktrees/${wtId}/push`,
      { method: 'POST', headers, body: JSON.stringify({}) },
    );
    expect(humanPushRes.status).toBe(200);

    expect(await storage.repos.codeSessions.claimWriterLocks(csId, [wtId])).toEqual({ ok: true });
    const fetchAsWriter = await daemon.codeSessionOrchestrator.fetchWorktree(
      'ws_default',
      csId,
      wtId,
      {},
      { actorKind: 'provider' },
    );
    expect(fetchAsWriter.fetched).toBe(true);
    const pullAsWriter = await daemon.codeSessionOrchestrator.pullWorktreeBranch(
      'ws_default',
      csId,
      wtId,
      {},
      { actorKind: 'provider' },
    );
    expect(pullAsWriter.pulled).toBe(true);
    const pushAsWriter = await daemon.codeSessionOrchestrator.pushWorktreeBranch(
      'ws_default',
      csId,
      wtId,
      { actorKind: 'provider' },
    );
    expect(pushAsWriter.pushed).toBe(true);

    const mcpFetchAsWriter = await callGitMcp('fetch_worktree');
    expect(mcpFetchAsWriter.result?.isError).toBeUndefined();
    const mcpPullAsWriter = await callGitMcp('pull_worktree_branch');
    expect(mcpPullAsWriter.result?.isError).toBeUndefined();
    const mcpPushAsWriter = await callGitMcp('push_worktree_branch');
    expect(mcpPushAsWriter.result?.isError).toBeUndefined();

    ws.close();
  }, 30_000);

  it('refuses human create and addMount reuse of the Default Worktree or another Agent checkout', async () => {
    const daemon = await bootDaemon({ drivers: [createMockDriver({ id: 'mock-reuse' })] });
    await createProfile(daemon, 'mock-reuse', 'Reuse Driver');
    const repoPath = await initTempGitRepo(tmpDir, 'reuse-repo');
    const registered = await registerProject(daemon, repoPath, 'Reuse Repo');
    const { ws, events } = await connectWs(daemon.url, token);

    const defaultCreate = await fetch(`${daemon.url}/api/v1/code-sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: registered.project.id,
        title: 'Remount Default',
        prompt: 'Should refuse Default Worktree',
        branch: 'main',
      }),
    });
    expect(defaultCreate.status).toBe(409);
    expect(((await defaultCreate.json()) as { code: string }).code).toBe('BRANCH_CHECKED_OUT');
    expect(await storage.repos.codeSessions.list('ws_default')).toHaveLength(0);

    const createdA = (await (
      await fetch(`${daemon.url}/api/v1/code-sessions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          projectId: registered.project.id,
          title: 'Owner Agent',
          prompt: 'Hold managed checkout',
        }),
      })
    ).json()) as CreateCodeSessionResponse;
    await waitForEvent(events, (e) => e.type === 'code_session.turn_completed');
    const ownerBranch = createdA.mounts[0]!.worktree.branch;
    expect(ownerBranch).toBeTruthy();

    const remountOwner = await fetch(`${daemon.url}/api/v1/code-sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: registered.project.id,
        title: 'Remount Owner',
        prompt: 'Should refuse another Agent checkout',
        branch: ownerBranch,
      }),
    });
    expect(remountOwner.status).toBe(409);
    expect(((await remountOwner.json()) as { code: string }).code).toBe('BRANCH_CHECKED_OUT');
    expect(await storage.repos.codeSessions.list('ws_default')).toHaveLength(1);

    const createdB = (await (
      await fetch(`${daemon.url}/api/v1/code-sessions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          projectId: registered.project.id,
          title: 'Mount Target',
          prompt: 'Ready for addMount',
        }),
      })
    ).json()) as CreateCodeSessionResponse;
    await waitForEvent(
      events,
      (e) =>
        e.type === 'code_session.turn_completed' &&
        (e.payload as { codeSessionId?: string }).codeSessionId === createdB.codeSession.id,
    );

    const addOwner = await fetch(
      `${daemon.url}/api/v1/code-sessions/${createdB.codeSession.id}/mounts`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          projectId: registered.project.id,
          createWorktree: true,
          branch: ownerBranch,
        }),
      },
    );
    expect(addOwner.status).toBe(409);
    expect(((await addOwner.json()) as { code: string }).code).toBe('BRANCH_CHECKED_OUT');

    const addDefault = await fetch(
      `${daemon.url}/api/v1/code-sessions/${createdB.codeSession.id}/mounts`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          projectId: registered.project.id,
          createWorktree: true,
          branch: 'main',
        }),
      },
    );
    expect(addDefault.status).toBe(409);
    expect(((await addDefault.json()) as { code: string }).code).toBe('BRANCH_CHECKED_OUT');

    const mountsB = await storage.repos.codeSessions.listMounts(createdB.codeSession.id);
    expect(mountsB).toHaveLength(1);

    const primaryMount = await fetch(`${daemon.url}/api/v1/code-sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: registered.project.id,
        title: 'Primary Mount',
        prompt: 'Intentional Default Worktree mount',
        createWorktree: false,
      }),
    });
    expect(primaryMount.status).toBe(201);

    ws.close();
  });
});
