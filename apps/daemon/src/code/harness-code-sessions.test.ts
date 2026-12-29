import { execFile as nodeExecFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type {
  CodeSession,
  GetCodeSessionResponse,
  Project,
  ProviderProfile,
  WsEventEnvelope,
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
import { ensureLocalDaemonToken, LocalTokenAuthStrategy } from '../auth.js';
import type { ProviderRuntimeAdapter } from '../routes/providers.js';
import { startDaemonServer, type RunningDaemon } from '../server.js';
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

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function createDeferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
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
        models: ['mock-model-1'],
        latencyMs: 5,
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
          supportsCodeMode: false,
          supportsPermissionRequests: true,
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
  url: string,
  token: string,
): Promise<{ ws: WebSocket; events: WsEventEnvelope[]; close: () => Promise<void> }> {
  const wsUrl = url.replace(/^http/, 'ws') + '/api/v1/ws';
  const ws = new WebSocket(wsUrl, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const events: WsEventEnvelope[] = [];
  ws.on('message', (data) => {
    try {
      const parsed = JSON.parse(String(data)) as WsEventEnvelope | { type?: string };
      if (parsed && 'seq' in parsed) {
        events.push(parsed as WsEventEnvelope);
      }
    } catch {
      // ignore non-json frames
    }
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', (err) => reject(err));
  });
  return {
    ws,
    events,
    async close() {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
        await new Promise<void>((resolve) => ws.once('close', () => resolve()));
      }
    },
  };
}

async function waitFor<T>(
  fn: () => T | Promise<T>,
  predicate: (val: T) => boolean,
  timeoutMs = 5_000,
  intervalMs = 25,
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (predicate(val)) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

interface McpCallResponse {
  isError: boolean;
  text: string;
  json: Record<string, unknown> | null;
}

async function callHarnessMcp(
  daemonUrl: string,
  harnessToken: string,
  toolName: string,
  args: Record<string, unknown> = {},
): Promise<McpCallResponse> {
  const res = await fetch(`${daemonUrl}/internal/mcp/harness`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${harnessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: toolName,
        arguments: args,
      },
    }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    result?: { content?: Array<{ type: string; text: string }>; isError?: boolean };
    error?: { message: string };
  };
  expect(body.error).toBeUndefined();
  const text = body.result?.content?.[0]?.text ?? '';
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = null;
  }
  return {
    isError: Boolean(body.result?.isError),
    text,
    json,
  };
}

describe('Harness MCP Code Session tools (Milestone 4)', () => {
  let tmpDir: string;
  let storage: StorageProvider;
  let daemon: RunningDaemon;
  let daemonToken: string;
  let workspaceId: string;
  let repoPath: string;
  let profile: ProviderProfile;
  let bot1Id: string;
  let bot2Id: string;
  let conv1Id: string;
  let conv2Id: string;
  let bot1Token: string;
  let bot2Token: string;
  let spawnedParams: SpawnSessionParams[];
  let turnGates: Deferred[];
  let promptCalls: Array<{ text: string; turnId: string | undefined }>;
  let promptStarted: Array<() => void>;
  let emitToolBlocksOnPrompt: boolean;
  let toolSecretOutput: string;
  let mockPrNumber: number | null;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'singularity-hmcp-cs-'));
    const appInternalRoot = path.join(tmpDir, '.singularity');
    const workspaceRoot = path.join(tmpDir, 'workspace');
    await fs.promises.mkdir(appInternalRoot, { recursive: true });
    await fs.promises.mkdir(workspaceRoot, { recursive: true });

    repoPath = await initTempGitRepo(tmpDir, 'demo-repo');
    storage = createSqliteStorageProvider({
      dbPath: path.join(appInternalRoot, 'singularity.db'),
    });
    await storage.migrate();

    daemonToken = ensureLocalDaemonToken(path.join(appInternalRoot, 'auth.token'));

    const now = new Date().toISOString();
    const ws = await storage.repos.workspaces.upsert({
      id: 'ws_default',
      name: 'Test Workspace',
      rootPath: workspaceRoot,
      baseSystemPrompt: '',
      maxAutonomousHops: 4,
      isolationGlobalEnabled: false,
      settings: {
        keepDaemonOnQuit: false,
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
    workspaceId = ws.id;

    profile = await storage.repos.providerProfiles.upsert({
      id: 'prof_mock',
      workspaceId,
      driverId: 'mock-code',
      name: 'Mock Code Provider',
      commandOverride: null,
      args: [],
      authStatus: 'authenticated',
      defaultModel: 'mock-model-1',
      defaultReasoningLevel: 'medium',
      envSecretRefs: {},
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
      createdAt: now,
      updatedAt: now,
    });

    const bot1 = await storage.repos.bots.upsert({
      id: 'bot_1',
      workspaceId,
      slug: 'planner',
      name: 'Planner Bot',
      avatar: { kind: 'emoji', value: '🤖' },
      description: 'Launches code sessions',
      instructions: 'Coordinate coding work.',
      defaultProviderProfileId: profile.id,
      defaultModel: null,
      defaultReasoningLevel: null,
      overrideBasePrompt: false,
      autonomyPolicy: { mode: 'ask', rules: [] },
      isolationEnabled: true,
      mcpOverrides: {},
      skillOverrides: {},
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    bot1Id = bot1.id;

    const bot2 = await storage.repos.bots.upsert({
      id: 'bot_2',
      workspaceId,
      slug: 'reviewer',
      name: 'Reviewer Bot',
      avatar: { kind: 'emoji', value: '🔍' },
      description: 'Another bot',
      instructions: 'Review stuff.',
      defaultProviderProfileId: profile.id,
      defaultModel: null,
      defaultReasoningLevel: null,
      overrideBasePrompt: false,
      autonomyPolicy: { mode: 'ask', rules: [] },
      isolationEnabled: true,
      mcpOverrides: {},
      skillOverrides: {},
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    bot2Id = bot2.id;

    const conv1 = await storage.repos.conversations.upsert({
      id: 'conv_bot1',
      workspaceId,
      kind: 'direct_chat',
      title: 'Planner DM',
      topic: '',
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: bot1.id,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    conv1Id = conv1.id;

    const conv2 = await storage.repos.conversations.upsert({
      id: 'conv_bot2',
      workspaceId,
      kind: 'direct_chat',
      title: 'Reviewer DM',
      topic: '',
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: bot2.id,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    conv2Id = conv2.id;

    spawnedParams = [];
    turnGates = [];
    promptCalls = [];
    promptStarted = [];
    emitToolBlocksOnPrompt = false;
    toolSecretOutput = 'INTERNAL_TOOL_STREAM_PAYLOAD_DO_NOT_LEAK';
    mockPrNumber = 42;

    const execFileMock: ExecFileRunner = async (file, args, options) => {
      if (file === 'gh' && args[0] === 'pr' && args[1] === 'view') {
        if (mockPrNumber === null) {
          throw new Error('no pull requests found for branch');
        }
        return {
          stdout: JSON.stringify({
            number: mockPrNumber,
            title: 'Mock PR',
            url: `https://github.com/org/repo/pull/${mockPrNumber}`,
            state: 'OPEN',
            isDraft: false,
            statusCheckRollup: [{ conclusion: 'SUCCESS', status: 'COMPLETED' }],
          }),
          stderr: '',
        };
      }
      const res = await execFileAsync(file, args, {
        cwd: options?.cwd,
        timeout: options?.timeout,
        maxBuffer: 20 * 1024 * 1024,
        encoding: 'utf8',
      });
      return {
        stdout: typeof res.stdout === 'string' ? res.stdout : String(res.stdout),
        stderr: typeof res.stderr === 'string' ? res.stderr : String(res.stderr),
      };
    };

    const driver = createMockDriver({
      id: 'mock-code',
      onSpawn: (params) => spawnedParams.push(params),
      onPrompt: async (text, params, turnId) => {
        promptCalls.push({ text, turnId });
        const notify = promptStarted.shift();
        notify?.();
        const gate = turnGates.shift();
        if (gate) {
          await gate.promise;
        }
        if (emitToolBlocksOnPrompt) {
          params.onEvent?.({
            type: 'tool.started',
            turnId: turnId ?? 't1',
            callId: 'tc_1',
            name: 'bash',
            input: { command: 'npm test' },
          });
          params.onEvent?.({
            type: 'tool.completed',
            turnId: turnId ?? 't1',
            callId: 'tc_1',
            status: 'completed',
            output: toolSecretOutput,
          });
        }
        params.onEvent?.({
          type: 'message.delta',
          turnId: turnId ?? 't1',
          delta: `Summary response for: ${text}`,
        });
        params.onEvent?.({
          type: 'turn.completed',
          turnId: turnId ?? 't1',
        });
      },
    });

    const runtime: ProviderRuntimeAdapter = {
      listDrivers: () => [driver],
      getDriver: (id) => (id === driver.id ? driver : undefined),
    };

    daemon = await startDaemonServer({
      port: 0,
      startWebhookListener: false,
      storage,
      auth: new LocalTokenAuthStrategy(daemonToken, workspaceId),
      runtime,
      isolator: new NoopIsolator(),
      secretStore: new InMemorySecretStore(),
      gitWorktree: new GitWorktreeService({ execFile: execFileMock }),
      appInternalRoot,
    });

    bot1Token = daemon.harnessMcp.issueToken({
      workspaceId,
      botId: bot1.id,
      botSlug: bot1.slug,
      conversationId: conv1.id,
      messageId: 'msg_1',
      traceId: 'trace_1',
      hopCount: 0,
    });
    bot2Token = daemon.harnessMcp.issueToken({
      workspaceId,
      botId: bot2.id,
      botSlug: bot2.slug,
      conversationId: conv2.id,
      messageId: 'msg_2',
      traceId: 'trace_2',
      hopCount: 0,
    });
  });

  afterEach(async () => {
    await daemon.close();
    await storage.close();
    await fs.promises.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  async function resolveApprovalViaRest(
    approvalId: string,
    decision: 'approve_once' | 'deny',
  ): Promise<Response> {
    return fetch(`${daemon.url}/api/v1/approvals/${approvalId}/resolve`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${daemonToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ decision }),
    });
  }

  it('lists the 6 Code Session tools and excludes spawn/message code session tools', async () => {
    const res = await fetch(`${daemon.url}/internal/mcp/harness`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bot1Token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: { tools: Array<{ name: string; inputSchema: { additionalProperties?: boolean; properties?: Record<string, unknown> } }> };
    };
    const names = body.result.tools.map((t) => t.name);
    expect(names).toContain('list_projects');
    expect(names).toContain('list_code_sessions');
    expect(names).toContain('register_project');
    expect(names).toContain('launch_code_session');
    expect(names).toContain('steer_code_session');
    expect(names).toContain('read_code_session');
    expect(names).not.toContain('spawn_code_session');
    expect(names).not.toContain('message_code_session');
    expect(names).not.toContain('bind_pr');
    expect(names).not.toContain('unbind_pr');
    expect(names).not.toContain('pin_pr');
    expect(names).not.toContain('unpin_pr');

    const launchTool = body.result.tools.find((t) => t.name === 'launch_code_session')!;
    expect(launchTool.inputSchema.additionalProperties).toBe(false);
    expect(Object.keys(launchTool.inputSchema.properties ?? {})).not.toContain('autonomyPolicy');

    const steerTool = body.result.tools.find((t) => t.name === 'steer_code_session')!;
    expect(steerTool.inputSchema.additionalProperties).toBe(false);
    expect(Object.keys(steerTool.inputSchema.properties ?? {})).toEqual(['codeSessionId', 'message']);
  });

  it('gates register_project behind human project_register Approval with deny/approve/idempotency', async () => {
    const wsClient = await connectWs(daemon.url, daemonToken);
    try {
      // Non-git directory fails with tool error
      const nonGitDir = path.join(tmpDir, 'not-a-repo');
      await fs.promises.mkdir(nonGitDir, { recursive: true });
      const badRes = await callHarnessMcp(daemon.url, bot1Token, 'register_project', {
        path: nonGitDir,
      });
      expect(badRes.isError).toBe(true);
      expect(badRes.text.toLowerCase()).toContain('not a git');

      // First proposal creates pending Approval and NO Project row
      const prop1 = await callHarnessMcp(daemon.url, bot1Token, 'register_project', {
        path: repoPath,
        name: 'Demo Repo',
      });
      expect(prop1.isError).toBe(false);
      expect(prop1.json?.status).toBe('pending_approval');
      expect(prop1.json?.normalizedPath).toBe(repoPath);
      const approval1Id = String(prop1.json?.approvalId);
      expect(approval1Id).toMatch(/^appr_/);

      expect(await storage.repos.projects.list(workspaceId)).toHaveLength(0);
      const storedApproval1 = await storage.repos.approvals.getById(approval1Id);
      expect(storedApproval1?.category).toBe('project_register');
      expect(storedApproval1?.status).toBe('pending');
      expect(storedApproval1?.botId).toBe(bot1Id);
      expect(storedApproval1?.conversationId).toBe(conv1Id);
      expect(storedApproval1?.codeSessionId).toBeNull();

      // Denying creates no Project or Worktree
      const denyRes = await resolveApprovalViaRest(approval1Id, 'deny');
      expect(denyRes.status).toBe(200);
      expect(await storage.repos.projects.list(workspaceId)).toHaveLength(0);
      expect(await storage.repos.worktrees.listByWorkspace(workspaceId)).toHaveLength(0);

      // Re-propose and approve -> creates Project + primary Worktree + broadcasts project.created
      const prop2 = await callHarnessMcp(daemon.url, bot1Token, 'register_project', {
        path: repoPath,
        name: 'Demo Repo',
      });
      expect(prop2.isError).toBe(false);
      expect(prop2.json?.status).toBe('pending_approval');
      const approval2Id = String(prop2.json?.approvalId);

      const approveRes = await resolveApprovalViaRest(approval2Id, 'approve_once');
      expect(approveRes.status).toBe(200);

      const projects = await storage.repos.projects.list(workspaceId);
      expect(projects).toHaveLength(1);
      const project = projects[0]!;
      expect(project.name).toBe('Demo Repo');
      expect(project.rootPath).toBe(repoPath);
      expect(project.primaryWorktreeId).toBeTruthy();

      const primaryWt = await storage.repos.worktrees.getById(project.primaryWorktreeId!);
      expect(primaryWt?.projectId).toBe(project.id);
      expect(primaryWt?.path).toBe(repoPath);
      expect(primaryWt?.origin).toBe('mounted');

      const createdEvent = await waitFor(
        () => wsClient.events.find((e) => e.type === 'project.created'),
        (e) => Boolean(e),
      );
      expect((createdEvent!.payload as { project: Project }).project.id).toBe(project.id);

      // Calling register_project again returns already_registered
      const prop3 = await callHarnessMcp(daemon.url, bot1Token, 'register_project', {
        path: repoPath,
      });
      expect(prop3.isError).toBe(false);
      expect(prop3.json).toEqual({
        status: 'already_registered',
        projectId: project.id,
      });
    } finally {
      await wsClient.close();
    }
  });

  it('refuses launch_code_session on unknown projectId or raw path and instructs Bot to call register_project', async () => {
    const sampleBrief = {
      goal: 'Fix tests',
      owns: ['src/**'],
      constraints: [],
      acceptanceCheck: 'pnpm test passes',
      sharedDecisions: [],
    };
    const unknownRes = await callHarnessMcp(daemon.url, bot1Token, 'launch_code_session', {
      sessions: [{ title: 'Fix tests', projectId: 'proj_does_not_exist', brief: sampleBrief }],
    });
    expect(unknownRes.isError).toBe(true);
    expect(unknownRes.text).toContain('register_project');

    const pathRes = await callHarnessMcp(daemon.url, bot1Token, 'launch_code_session', {
      sessions: [{ title: 'Fix tests', projectId: repoPath, brief: sampleBrief }],
    });
    expect(pathRes.isError).toBe(true);
    expect(pathRes.text).toContain('register_project');
  });

  it('launches via code_dispatch into code_loose, rejects disallowed params, enforces tree steer ownership, and omits tool blocks on read', async () => {
    // Register project via REST (human)
    const regRes = await fetch(`${daemon.url}/api/v1/projects`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${daemonToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ path: repoPath, name: 'Demo Repo' }),
    });
    expect(regRes.status).toBe(201);
    const { project } = (await regRes.json()) as { project: Project };

    const sampleBrief = {
      goal: 'Implement feature X',
      owns: ['src/**'],
      constraints: ['Keep API stable'],
      acceptanceCheck: 'Tests pass',
      sharedDecisions: [],
    };

    // Reject autonomyPolicy: 'code_loose' on launch_code_session entry
    const badLaunch = await callHarnessMcp(daemon.url, bot1Token, 'launch_code_session', {
      sessions: [
        {
          title: 'Attempt loose mode',
          projectId: project.id,
          brief: sampleBrief,
          autonomyPolicy: 'code_loose',
        },
      ],
    });
    expect(badLaunch.isError).toBe(true);
    expect(badLaunch.text).toContain('autonomyPolicy');

    // Launch via workspace_auto Bot -> raises editable code_dispatch Approval
    const launchRes = await callHarnessMcp(daemon.url, bot1Token, 'launch_code_session', {
      sessions: [
        {
          title: 'Feature X',
          projectId: project.id,
          brief: sampleBrief,
        },
      ],
    });
    expect(launchRes.isError).toBe(false);
    expect(launchRes.json?.status).toBe('pending_approval');
    const approvalId = String(launchRes.json?.approvalId);
    expect(approvalId).toBeTruthy();

    // Gate turn 1 and approve dispatch -> launches non-blocking in Auto (code_loose)
    const turn1Gate = createDeferred();
    turnGates.push(turn1Gate);
    const turn1Started = createDeferred();
    promptStarted.push(turn1Started.resolve);
    emitToolBlocksOnPrompt = true;

    const approveRes = await resolveApprovalViaRest(approvalId, 'approve_once');
    expect(approveRes.status).toBe(200);

    const sessionsAfterApprove = await storage.repos.codeSessions.list(workspaceId, {
      linkedBotId: bot1Id,
    });
    expect(sessionsAfterApprove).toHaveLength(1);
    const codeSessionId = sessionsAfterApprove[0]!.id;
    expect(codeSessionId).toMatch(/^cs_/);

    // Verify returned BEFORE turn 1 finished
    expect(daemon.codeSessionOrchestrator.getRuntimeState(codeSessionId)).toBe('running');
    const storedSession = await storage.repos.codeSessions.getById(codeSessionId);
    expect(storedSession?.linkedBotId).toBe(bot1Id);
    expect(storedSession?.linkedConversationId).toBe(conv1Id);
    expect(storedSession?.autonomyPolicy).toBe('code_loose');

    // Wait for mock ACP turn 1 to actually start, confirm no singularity-harness MCP server
    await turn1Started.promise;
    expect(spawnedParams).toHaveLength(1);
    expect(
      (spawnedParams[0]?.mcpServers ?? []).some((s) => s.name === 'singularity-harness'),
    ).toBe(false);

    // Resolve turn 1 and wait for idle
    turn1Gate.resolve();
    await waitFor(
      () => daemon.codeSessionOrchestrator.getRuntimeState(codeSessionId),
      (state) => state === 'idle',
    );

    // Reject disallowed params on steer_code_session
    const badSteerAutonomy = await callHarnessMcp(daemon.url, bot1Token, 'steer_code_session', {
      codeSessionId,
      message: 'Switch to loose',
      autonomyPolicy: 'code_loose',
    });
    expect(badSteerAutonomy.isError).toBe(true);
    expect(badSteerAutonomy.text).toContain('autonomyPolicy');

    const badSteerModel = await callHarnessMcp(daemon.url, bot1Token, 'steer_code_session', {
      codeSessionId,
      message: 'Switch model',
      model: 'other-model',
    });
    expect(badSteerModel.isError).toBe(true);
    expect(badSteerModel.text).toContain('model');

    // Cross-Bot steer MUST STILL be refused
    const crossSteer = await callHarnessMcp(daemon.url, bot2Token, 'steer_code_session', {
      codeSessionId,
      message: 'Hijack session',
    });
    expect(crossSteer.isError).toBe(true);
    expect(crossSteer.text.toLowerCase()).toContain('not authorized');

    // Cross-Bot read is refused; Bots may only read trees they launched
    const crossRead = await callHarnessMcp(daemon.url, bot2Token, 'read_code_session', {
      codeSessionId,
    });
    expect(crossRead.isError).toBe(true);
    expect(crossRead.text.toLowerCase()).toContain('not authorized');

    // list_projects and list_code_sessions work for any Bot in the Workspace
    const listProjectsRes = await callHarnessMcp(daemon.url, bot2Token, 'list_projects', {});
    expect(listProjectsRes.isError).toBe(false);
    const listedProjects = listProjectsRes.json?.projects as Array<{
      id: string;
      name: string;
      defaultBranch: string;
    }>;
    expect(listedProjects).toHaveLength(1);
    expect(listedProjects[0]?.id).toBe(project.id);
    expect(listedProjects[0]?.name).toBe('Demo Repo');

    const listSessionsRes = await callHarnessMcp(daemon.url, bot2Token, 'list_code_sessions', {
      projectId: project.id,
      status: 'active',
    });
    expect(listSessionsRes.isError).toBe(false);
    const listedSessions = listSessionsRes.json?.codeSessions as Array<{
      id: string;
      title: string;
      status: string;
      runtimeState: string;
    }>;
    expect(listedSessions).toHaveLength(1);
    expect(listedSessions[0]?.id).toBe(codeSessionId);

    const archivedOnly = await callHarnessMcp(daemon.url, bot2Token, 'list_code_sessions', {
      status: 'archived',
    });
    expect(archivedOnly.isError).toBe(false);
    expect(archivedOnly.json?.codeSessions).toEqual([]);

    // Steer by launching Bot returns non-blocking
    const turn2Gate = createDeferred();
    turnGates.push(turn2Gate);
    const turn2Started = createDeferred();
    promptStarted.push(turn2Started.resolve);

    const steerRes = await callHarnessMcp(daemon.url, bot1Token, 'steer_code_session', {
      codeSessionId,
      message: 'Also add unit tests',
    });
    expect(steerRes.isError).toBe(false);
    expect(steerRes.json?.codeSessionId).toBe(codeSessionId);
    expect(steerRes.json?.status).toBe('running');
    expect(steerRes.json?.turnId).toBeTruthy();

    await turn2Started.promise;
    expect(daemon.codeSessionOrchestrator.getRuntimeState(codeSessionId)).toBe('running');
    turn2Gate.resolve();
    await waitFor(
      () => daemon.codeSessionOrchestrator.getRuntimeState(codeSessionId),
      (state) => state === 'idle',
    );

    // Confirm underlying DB actually HAS tool_call blocks with toolSecretOutput
    const rawDetailRes = await fetch(`${daemon.url}/api/v1/code-sessions/${codeSessionId}`, {
      headers: { Authorization: `Bearer ${daemonToken}` },
    });
    expect(rawDetailRes.status).toBe(200);
    const rawDetail = (await rawDetailRes.json()) as GetCodeSessionResponse;
    expect(rawDetail.codeSession.id).toBe(codeSessionId);

    const storedMsgs = await storage.repos.codeMessages.listByCodeSession(codeSessionId, {
      limit: 10,
    });
    const hasToolBlockInDb = storedMsgs.messages.some((m) =>
      m.blocks.some((b) => b.kind === 'tool_call' && b.output === toolSecretOutput),
    );
    expect(hasToolBlockInDb).toBe(true);

    // read_code_session returns structured metadata + PR status + lastMessageSummary, OMITTING blocks/tool output
    const readRes = await callHarnessMcp(daemon.url, bot1Token, 'read_code_session', {
      codeSessionId,
    });
    expect(readRes.isError).toBe(false);
    expect(readRes.text).not.toContain(toolSecretOutput);
    expect(readRes.text).not.toContain('"blocks"');
    expect(readRes.text).not.toContain('"tool_call"');

    const payload = readRes.json as {
      codeSessionId: string;
      title: string;
      status: string;
      runtimeState: string;
      linkedConversationId: string | null;
      worktrees: Array<{
        id: string;
        branch: string | null;
        origin: string;
        role: string;
        prStatus: { number: number } | null;
      }>;
      pendingApprovalCount: number;
      lastMessageSummary: string | null;
    };
    expect(payload.codeSessionId).toBe(codeSessionId);
    expect(payload.title).toBe('Feature X');
    expect(payload.status).toBe('active');
    expect(payload.runtimeState).toBe('idle');
    expect(payload.linkedConversationId).toBe(conv1Id);
    expect(payload.pendingApprovalCount).toBe(0);
    expect(payload.lastMessageSummary).toContain('Summary response for: Also add unit tests');
    expect(payload.worktrees).toHaveLength(1);
    expect(payload.worktrees[0]?.prStatus?.number).toBe(42);
    expect(Object.keys(payload)).not.toContain('blocks');

    // Child Code Session in a tree the Bot manages is readable and steerable by the owning Bot,
    // while cross-Bot steer remains refused
    const childSession: CodeSession = {
      ...storedSession!,
      id: 'cs_child_test',
      parentCodeSessionId: codeSessionId,
      linkedBotId: bot1Id,
      title: 'Child Session',
    };
    await storage.repos.codeSessions.upsert(childSession);

    const crossChildSteer = await callHarnessMcp(daemon.url, bot2Token, 'steer_code_session', {
      codeSessionId: childSession.id,
      message: 'Should fail',
    });
    expect(crossChildSteer.isError).toBe(true);
    expect(crossChildSteer.text.toLowerCase()).toContain('not authorized');

    const childSteer = await callHarnessMcp(daemon.url, bot1Token, 'steer_code_session', {
      codeSessionId: childSession.id,
      message: 'Owning bot follow-up on child',
    });
    expect(childSteer.isError).toBe(false);
    await waitFor(
      () => daemon.codeSessionOrchestrator.getRuntimeState(childSession.id),
      (state) => state === 'idle',
    );

    const childRead = await callHarnessMcp(daemon.url, bot1Token, 'read_code_session', {
      codeSessionId: childSession.id,
    });
    expect(childRead.isError).toBe(false);
    expect(childRead.json?.codeSessionId).toBe(childSession.id);
  });

  it('returns error and keeps project_register approval pending when directory was deleted before approval', async () => {
    const tempRepo = await initTempGitRepo(tmpDir, 'ephemeral-repo');
    const prop = await callHarnessMcp(daemon.url, bot1Token, 'register_project', {
      path: tempRepo,
      name: 'Ephemeral Repo',
    });
    expect(prop.isError).toBe(false);
    expect(prop.json?.status).toBe('pending_approval');
    const approvalId = String(prop.json?.approvalId);

    // Delete the repo before the human approves
    await fs.promises.rm(tempRepo, { recursive: true, force: true });

    const approveRes = await resolveApprovalViaRest(approvalId, 'approve_once');
    expect(approveRes.status).toBe(400);
    const body = (await approveRes.json()) as { error?: string };
    expect(body.error).toBeTruthy();

    // Approval must NOT be marked approved and no Project should be created
    const approval = await storage.repos.approvals.getById(approvalId);
    expect(approval?.status).toBe('pending');
    expect(await storage.repos.projects.list(workspaceId)).toHaveLength(0);
  });

  it('allows read_text_file on granted readOnlyWorktreePaths while denying write_text_file', async () => {
    const consultToken = daemon.harnessMcp.issueToken({
      workspaceId,
      botId: bot1Id,
      botSlug: 'planner',
      conversationId: conv1Id,
      messageId: 'msg_consult',
      traceId: null,
      hopCount: 0,
      readOnlyWorktreePaths: [repoPath],
    });

    const readOk = await callHarnessMcp(daemon.url, consultToken, 'read_text_file', {
      path: path.join(repoPath, 'README.md'),
    });
    expect(readOk.isError).toBe(false);
    expect(readOk.json?.content).toContain('# demo-repo');

    const writeDenied = await callHarnessMcp(daemon.url, consultToken, 'write_text_file', {
      path: path.join(repoPath, 'README.md'),
      content: 'mutated',
    });
    expect(writeDenied.isError).toBe(true);
    expect(writeDenied.text.toLowerCase()).toContain('denied');
  });

  it('allows owning Bot to steer_code_session after human unlinks conversation and preserves linkedConversationId === null (SIN-9 M2)', async () => {
    const regRes = await fetch(`${daemon.url}/api/v1/projects`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${daemonToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ path: repoPath, name: 'Demo Repo' }),
    });
    expect(regRes.status).toBe(201);
    const { project } = (await regRes.json()) as { project: Project };

    const launchRes = await callHarnessMcp(daemon.url, bot1Token, 'launch_code_session', {
      sessions: [
        {
          title: 'Bot Linked Session',
          projectId: project.id,
          brief: {
            goal: 'Initial Bot-launched task',
            owns: ['src/**'],
            constraints: [],
            acceptanceCheck: 'Tests pass',
            sharedDecisions: [],
          },
        },
      ],
    });
    expect(launchRes.isError).toBe(false);
    expect(launchRes.json?.status).toBe('pending_approval');
    const approveRes = await resolveApprovalViaRest(String(launchRes.json?.approvalId), 'approve_once');
    expect(approveRes.status).toBe(200);
    const launchedSessions = await storage.repos.codeSessions.list(workspaceId, {
      linkedBotId: bot1Id,
    });
    expect(launchedSessions).toHaveLength(1);
    const codeSessionId = launchedSessions[0]!.id;

    await waitFor(
      () => daemon.codeSessionOrchestrator.getRuntimeState(codeSessionId),
      (state) => state === 'idle',
    );

    // Human unlinks the Code Session from conv1
    const unlinkRes = await fetch(`${daemon.url}/api/v1/code-sessions/${codeSessionId}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${daemonToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ linkedConversationId: null }),
    });
    expect(unlinkRes.status).toBe(200);
    const unlinkedStored = await storage.repos.codeSessions.getById(codeSessionId);
    expect(unlinkedStored?.linkedConversationId).toBeNull();
    expect(unlinkedStored?.linkedBotId).toBe(bot1Id);

    // Non-owning Bot is still rejected
    const nonOwnerSteer = await callHarnessMcp(daemon.url, bot2Token, 'steer_code_session', {
      codeSessionId,
      message: 'Unauthorized steer after unlink',
    });
    expect(nonOwnerSteer.isError).toBe(true);
    expect(nonOwnerSteer.text.toLowerCase()).toContain('not authorized');

    // Owning Bot steers successfully and does NOT re-populate linkedConversationId
    const steerRes = await callHarnessMcp(daemon.url, bot1Token, 'steer_code_session', {
      codeSessionId,
      message: 'Follow-up after unlink',
    });
    expect(steerRes.isError).toBe(false);
    expect(steerRes.json?.codeSessionId).toBe(codeSessionId);
    expect(steerRes.json?.status).toBe('running');
    expect(steerRes.json?.turnId).toBeTruthy();

    await waitFor(
      () => daemon.codeSessionOrchestrator.getRuntimeState(codeSessionId),
      (state) => state === 'idle',
    );

    const afterSteerStored = await storage.repos.codeSessions.getById(codeSessionId);
    expect(afterSteerStored?.linkedConversationId).toBeNull();
    expect(afterSteerStored?.linkedBotId).toBe(bot1Id);

    const readAfterSteer = await callHarnessMcp(daemon.url, bot1Token, 'read_code_session', {
      codeSessionId,
    });
    expect(readAfterSteer.isError).toBe(false);
    expect(readAfterSteer.json?.linkedConversationId).toBeNull();
    expect(readAfterSteer.json?.linkedBotId).toBe(bot1Id);
    expect(readAfterSteer.json?.lastMessageSummary).toContain(
      'Summary response for: Follow-up after unlink',
    );
  });
});
