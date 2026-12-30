import {
  execFile as nodeExecFile,
  spawn,
  type ChildProcessWithoutNullStreams,
} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import {
  NoopIsolator,
  type AcpSessionHandle,
  type DetectionResult,
  type ProviderDriver,
  type SpawnSessionParams,
} from '@singularity/acp';
import {
  ProviderModelCatalogSchema,
  type AgentRunStatus,
  type McpRunResult,
  type ProviderProfile,
  type Workspace,
  type WorkspaceSettings,
  type WsEventEnvelope,
} from '@singularity/contracts';
import { InMemorySecretStore } from '@singularity/plugins';
import { createSqliteStorageProvider, type StorageProvider } from '@singularity/storage';
import { ensureLocalDaemonToken, LocalTokenAuthStrategy } from '../auth.js';
import type { ProviderRuntimeAdapter } from '../routes/providers.js';
import { startDaemonServer, type RunningDaemon } from '../server.js';

const execFileAsync = promisify(nodeExecFile);

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_ENTRY_PATH = path.resolve(TEST_DIR, '../../../cli/dist/index.js');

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
  await fs.promises.mkdir(path.join(repoDir, 'src'), { recursive: true });
  await fs.promises.writeFile(
    path.join(repoDir, 'src/index.ts'),
    'export const ok = true;\n',
    'utf8',
  );
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'initial commit']);
  return fs.promises.realpath(repoDir);
}

function makeWorkspace(
  workspaceRoot: string,
  settingsOverrides: Partial<WorkspaceSettings> = {},
): Workspace {
  const now = new Date().toISOString();
  return {
    id: 'ws_1',
    name: 'E2E Workspace',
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

function makeProfile(): ProviderProfile {
  const now = new Date().toISOString();
  return {
    id: 'prof_codex',
    workspaceId: 'ws_1',
    driverId: 'codex',
    name: 'Codex Primary',
    commandOverride: null,
    args: [],
    defaultModel: 'gpt-5-codex',
    defaultReasoningLevel: 'high',
    childDefaultModel: null,
    childDefaultReasoningLevel: null,
    providerDirs: [],
    envSecretRefs: {},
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
      defaultModelId: 'gpt-5-codex',
      defaultReasoningLevel: 'high',
      source: 'acp',
      fetchedAt: now,
    }),
    authStatus: 'authenticated',
    createdAt: now,
    updatedAt: now,
  };
}

function createScriptedApprovalDriver(): ProviderDriver {
  let seq = 0;
  return {
    id: 'codex',
    displayName: 'Scripted E2E Codex',
    transport: 'acp-stdio',
    async detectInstallation(): Promise<DetectionResult> {
      return {
        driverId: 'codex',
        installed: true,
        binaryPath: '/usr/local/bin/codex',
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
      seq += 1;
      const acpSessionId = `acp_e2e_${seq}`;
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
        async setModel() {
          return true;
        },
        async setReasoningLevel() {
          return true;
        },
        async setPermissionMode() {
          return true;
        },
        async prompt(_text, turnId) {
          const resolvedTurnId = turnId ?? 'turn_e2e_1';
          // Yield briefly so create_agent(async: true) returns status: 'running' first
          await new Promise((resolve) => setTimeout(resolve, 40));

          params.onEvent?.({
            type: 'tool.started',
            turnId: resolvedTurnId,
            callId: 'call_shell_1',
            name: 'bash',
            input: { command: 'pnpm migrate' },
          });

          const permission = await params.onPermissionRequest?.({
            requestId: `req_${resolvedTurnId}`,
            turnId: resolvedTurnId,
            acpSessionId,
            category: 'shell',
            title: 'Run shell migration command',
            payload: { command: 'pnpm migrate' },
            options: [
              { optionId: 'approve_once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
            ],
          });

          params.onEvent?.({
            type: 'tool.completed',
            turnId: resolvedTurnId,
            callId: 'call_shell_1',
            status: 'completed',
            output: 'migration ok',
          });

          params.onEvent?.({
            type: 'message.delta',
            turnId: resolvedTurnId,
            delta: `E2E complete (decision: ${permission?.decision ?? 'none'})`,
          });

          params.onEvent?.({
            type: 'turn.completed',
            turnId: resolvedTurnId,
          });
        },
        async cancel() {},
        async close() {},
      };
    },
    async resumeSession(params) {
      return this.spawnSession(params);
    },
  };
}

interface JsonRpcResponseMessage {
  jsonrpc: '2.0';
  id?: number | string | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
  method?: string;
  params?: unknown;
}

class StdioJsonRpcClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly rl: readline.Interface;
  private readonly pending = new Map<
    number,
    { resolve: (msg: JsonRpcResponseMessage) => void; reject: (err: Error) => void }
  >();
  private readonly stderrChunks: string[] = [];
  private nextId = 1;
  private closed = false;

  constructor(cliEntry: string, args: string[], env: NodeJS.ProcessEnv) {
    this.child = spawn(process.execPath, [cliEntry, ...args], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk: string) => {
      this.stderrChunks.push(chunk);
    });

    this.rl = readline.createInterface({
      input: this.child.stdout,
      crlfDelay: Infinity,
    });

    this.rl.on('line', (rawLine) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      let msg: JsonRpcResponseMessage;
      try {
        msg = JSON.parse(trimmed) as JsonRpcResponseMessage;
      } catch {
        return;
      }
      if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        entry.resolve(msg);
      }
    });

    this.child.on('exit', (code, signal) => {
      if (this.pending.size > 0) {
        const err = new Error(
          `CLI stdio process exited early (code=${code}, signal=${signal}): ${this.getStderr()}`,
        );
        for (const entry of this.pending.values()) {
          entry.reject(err);
        }
        this.pending.clear();
      }
    });
  }

  getStderr(): string {
    return this.stderrChunks.join('');
  }

  notify(method: string, params?: Record<string, unknown>): void {
    const payload =
      params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params };
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  async request<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 10_000,
  ): Promise<T> {
    const id = this.nextId;
    this.nextId += 1;
    const payload =
      params === undefined
        ? { jsonrpc: '2.0', id, method }
        : { jsonrpc: '2.0', id, method, params };

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for JSON-RPC response to ${method} (id=${id})`));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          if (msg.error) {
            reject(
              new Error(`JSON-RPC error on ${method}: [${msg.error.code}] ${msg.error.message}`),
            );
            return;
          }
          resolve(msg.result as T);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  async close(): Promise<{ code: number | null; stderr: string }> {
    if (this.closed) {
      return { code: this.child.exitCode, stderr: this.getStderr() };
    }
    this.closed = true;

    const exitPromise = new Promise<number | null>((resolve) => {
      if (this.child.exitCode !== null) {
        resolve(this.child.exitCode);
        return;
      }
      this.child.once('exit', (code) => resolve(code));
    });

    this.child.stdin.end();
    const timeout = setTimeout(() => {
      if (this.child.exitCode === null) {
        this.child.kill('SIGTERM');
      }
    }, 3_000);

    const code = await exitPromise;
    clearTimeout(timeout);
    this.rl.close();
    return { code, stderr: this.getStderr() };
  }
}

async function connectWs(
  baseUrl: string,
  token: string,
): Promise<{ events: WsEventEnvelope[]; close: () => Promise<void> }> {
  const wsUrl = `${baseUrl.replace(/^http/, 'ws')}/api/v1/ws`;
  const ws = new WebSocket(wsUrl, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const events: WsEventEnvelope[] = [];
  ws.on('message', (data) => {
    try {
      const parsed = JSON.parse(String(data)) as WsEventEnvelope;
      if (parsed && typeof parsed.seq === 'number') {
        events.push(parsed);
      }
    } catch {
      // Ignore malformed frames
    }
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', (err) => reject(err));
  });
  return {
    events,
    async close() {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
        await new Promise<void>((resolve) => ws.once('close', () => resolve()));
      }
    },
  };
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function parseRunToolResult(toolCallResult: {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
}): McpRunResult {
  expect(toolCallResult.isError).not.toBe(true);
  expect(toolCallResult.structuredContent).toBeDefined();
  const fromText = JSON.parse(toolCallResult.content?.[0]?.text ?? '{}') as McpRunResult;
  expect(toolCallResult.structuredContent).toEqual(fromText);
  return fromText;
}

describe('E2E: compiled singularity stdio CLI <-> live daemon /mcp + REST + WebSocket', () => {
  let tmpDir: string;
  let singularityHome: string;
  let storage: StorageProvider;
  let secretStore: InMemorySecretStore;
  let token: string;
  let activeDaemon: RunningDaemon | null = null;
  let activeWs: { close: () => Promise<void> } | null = null;
  let activeStdio: StdioJsonRpcClient | null = null;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'singularity-e2e-stdio-'));
    singularityHome = path.join(tmpDir, 'singularity-home');
    await fs.promises.mkdir(singularityHome, { recursive: true });

    const dbPath = path.join(tmpDir, 'singularity.db');
    const wsRoot = path.join(tmpDir, 'workspace');
    await fs.promises.mkdir(wsRoot, { recursive: true });

    storage = createSqliteStorageProvider({ dbPath });
    await storage.migrate();
    await storage.repos.workspaces.upsert(makeWorkspace(wsRoot));
    await storage.repos.providerProfiles.upsert(makeProfile());

    secretStore = new InMemorySecretStore();
    token = ensureLocalDaemonToken(path.join(singularityHome, 'daemon.token'));
  });

  afterEach(async () => {
    if (activeStdio) {
      await activeStdio.close().catch(() => undefined);
      activeStdio = null;
    }
    if (activeWs) {
      await activeWs.close().catch(() => undefined);
      activeWs = null;
    }
    if (activeDaemon) {
      await activeDaemon.close().catch(() => undefined);
      activeDaemon = null;
    }
    await storage.close();
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  async function bootLiveDaemon(): Promise<RunningDaemon> {
    const driver = createScriptedApprovalDriver();
    const runtime: ProviderRuntimeAdapter = {
      listDrivers: () => [driver],
      getDriver: (driverId) => (driverId === driver.id ? driver : undefined),
    };
    const daemon = await startDaemonServer({
      port: 0,
      webhookPort: 0,
      startWebhookListener: false,
      startMemoryGardener: false,
      storage,
      auth: new LocalTokenAuthStrategy(token, async () => {
        const ws = await storage.repos.workspaces.getDefault();
        return ws?.id ?? 'ws_1';
      }),
      runtime,
      isolator: new NoopIsolator(),
      secretStore,
      appInternalRoot: singularityHome,
      webDir: null,
    });
    activeDaemon = daemon;
    return daemon;
  }

  it('drives full stdio JSON-RPC -> /mcp -> auto-register -> Approval -> REST resolve -> completed + WS agent_run.updated', async () => {
    expect(
      fs.existsSync(CLI_ENTRY_PATH),
      `Missing compiled CLI binary at ${CLI_ENTRY_PATH}. Run "pnpm --filter @singularity/cli build" first.`,
    ).toBe(true);

    const repoPath = await initTempGitRepo(tmpDir, 'unregistered-e2e-repo');
    expect(await storage.repos.projects.list('ws_1')).toEqual([]);

    const daemon = await bootLiveDaemon();
    const wsConn = await connectWs(daemon.url, token);
    activeWs = wsConn;

    // Spawn compiled `singularity stdio` without passing any token in CLI args or env;
    // it must auto-read daemon.token from SINGULARITY_HOME and persist Mcp-Session-Id across calls.
    const stdio = new StdioJsonRpcClient(
      CLI_ENTRY_PATH,
      ['stdio', '--port', String(daemon.port), '--no-autostart'],
      {
        ...process.env,
        SINGULARITY_HOME: singularityHome,
      },
    );
    activeStdio = stdio;

    // 1. initialize -> notifications/initialized -> tools/list
    const initResult = await stdio.request<{
      protocolVersion: string;
      serverInfo: { name: string };
    }>('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'e2e-stdio-harness', version: '1.0.0' },
    });
    expect(initResult.serverInfo.name).toBe('singularity');
    expect(daemon.externalMcp.activeSessionCount).toBe(1);

    stdio.notify('notifications/initialized');

    const toolsList = await stdio.request<{ tools: Array<{ name: string }> }>('tools/list', {});
    const toolNames = toolsList.tools.map((t) => t.name).sort();
    expect(toolNames).toEqual([
      'cancel_run',
      'create_agent',
      'get_run',
      'list_agents',
      'list_providers',
      'resume_agent',
    ]);
    // Still the single persisted MCP session (requires Mcp-Session-Id on every non-initialize POST)
    expect(daemon.externalMcp.activeSessionCount).toBe(1);

    // 2. tools/call create_agent (async: true) on an unregistered git repo
    const createToolResult = await stdio.request<{
      isError?: boolean;
      content?: Array<{ type: string; text?: string }>;
      structuredContent?: Record<string, unknown>;
    }>('tools/call', {
      name: 'create_agent',
      arguments: {
        provider: 'prof_codex',
        prompt: 'Run migration in unregistered git repo',
        cwd: repoPath,
        async: true,
        harness_name: 'claude-code',
      },
    });
    const createdRun = parseRunToolResult(createToolResult);
    expect(createdRun.status).toBe('running');
    expect(createdRun.dashboard_url).toBe(
      `${daemon.url}/?agent=${encodeURIComponent(createdRun.agent_id)}`,
    );
    expect(daemon.externalMcp.activeSessionCount).toBe(1);

    // Verify git repo was auto-registered as a single Project and Agent attributed to Harness
    const registeredProjects = await storage.repos.projects.list('ws_1');
    expect(registeredProjects).toHaveLength(1);
    expect(registeredProjects[0]?.rootPath).toBe(repoPath);

    const agentRecord = await storage.repos.codeSessions.getById(createdRun.agent_id);
    expect(agentRecord).toMatchObject({
      createdByActorKind: 'harness',
      createdByActorId: 'claude-code',
      autonomyPolicy: 'code_default',
    });

    // 3. tools/call get_run (wait_seconds: 5) -> enters waiting_approval with pending shell Approval
    const waitingToolResult = await stdio.request<{
      isError?: boolean;
      content?: Array<{ type: string; text?: string }>;
      structuredContent?: Record<string, unknown>;
    }>('tools/call', {
      name: 'get_run',
      arguments: {
        run_id: createdRun.run_id,
        wait_seconds: 5,
      },
    });
    const waitingRun = parseRunToolResult(waitingToolResult);
    expect(waitingRun.status).toBe('waiting_approval');
    expect(waitingRun.pending_approval).toMatchObject({
      category: 'shell',
      title: 'Run shell migration command',
    });
    expect(waitingRun.pending_approval?.id).toBeTruthy();
    expect(waitingRun.dashboard_url).toBe(
      `${daemon.url}/?agent=${encodeURIComponent(createdRun.agent_id)}`,
    );
    expect(waitingRun.dashboard_url).toContain(`:${daemon.port}/`);
    expect(daemon.externalMcp.activeSessionCount).toBe(1);

    // 4. Resolve pending Approval via REST POST /api/v1/approvals/:id/resolve
    const resolveRes = await fetch(
      `${daemon.url}/api/v1/approvals/${encodeURIComponent(waitingRun.pending_approval!.id)}/resolve`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ decision: 'approve_once' }),
      },
    );
    expect(resolveRes.status).toBe(200);

    // 5. tools/call get_run (wait_seconds: 5) -> completes with expected output & tool_call_count
    const completedToolResult = await stdio.request<{
      isError?: boolean;
      content?: Array<{ type: string; text?: string }>;
      structuredContent?: Record<string, unknown>;
    }>('tools/call', {
      name: 'get_run',
      arguments: {
        run_id: createdRun.run_id,
        wait_seconds: 5,
      },
    });
    const completedRun = parseRunToolResult(completedToolResult);
    expect(completedRun.status).toBe('completed');
    expect(completedRun.output).toBe('E2E complete (decision: approve_once)');
    expect(completedRun.tool_call_count).toBe(1);
    expect(daemon.externalMcp.activeSessionCount).toBe(1);

    // 6. Assert agent_run.updated WebSocket events were broadcast for running, waiting_approval, and completed
    await waitForCondition(() => {
      const statuses = wsConn.events
        .filter(
          (e) =>
            e.type === 'agent_run.updated' &&
            (e.payload as { run?: { id?: string } })?.run?.id === createdRun.run_id,
        )
        .map((e) => (e.payload as { run: { status: AgentRunStatus } }).run.status);
      return (
        statuses.includes('running') &&
        statuses.includes('waiting_approval') &&
        statuses.includes('completed')
      );
    }, 5_000);

    const runStatuses = wsConn.events
      .filter(
        (e) =>
          e.type === 'agent_run.updated' &&
          (e.payload as { run?: { id?: string } })?.run?.id === createdRun.run_id,
      )
      .map((e) => (e.payload as { run: { status: AgentRunStatus } }).run.status);
    expect(runStatuses).toContain('running');
    expect(runStatuses).toContain('waiting_approval');
    expect(runStatuses).toContain('completed');
    expect(runStatuses.indexOf('running')).toBeLessThan(runStatuses.indexOf('waiting_approval'));
    expect(runStatuses.indexOf('waiting_approval')).toBeLessThan(runStatuses.indexOf('completed'));

    // 7. Close stdio bridge cleanly
    const exitInfo = await stdio.close();
    activeStdio = null;
    expect(exitInfo.code).toBe(0);
    expect(exitInfo.stderr).toBe('');
  });

  it('verifies singularity status --json --port <port> and singularity mcp-config --format claude --port <port> against live daemon', async () => {
    expect(
      fs.existsSync(CLI_ENTRY_PATH),
      `Missing compiled CLI binary at ${CLI_ENTRY_PATH}. Run "pnpm --filter @singularity/cli build" first.`,
    ).toBe(true);

    const daemon = await bootLiveDaemon();
    const cliEnv = {
      ...process.env,
      SINGULARITY_HOME: singularityHome,
    };

    const statusExec = await execFileAsync(
      process.execPath,
      [CLI_ENTRY_PATH, 'status', '--json', '--port', String(daemon.port)],
      { env: cliEnv, encoding: 'utf8' },
    );
    expect(statusExec.stderr).toBe('');
    const statusJson = JSON.parse(statusExec.stdout) as {
      online: boolean;
      ok: boolean;
      url: string;
      mcpUrl: string;
      workspaceId: string | null;
      storageAdapter: string;
      initialized: boolean;
    };
    expect(statusJson).toMatchObject({
      online: true,
      ok: true,
      url: daemon.url,
      mcpUrl: `${daemon.url}/mcp`,
      workspaceId: 'ws_1',
      storageAdapter: 'sqlite',
      initialized: true,
    });

    const claudeConfigExec = await execFileAsync(
      process.execPath,
      [CLI_ENTRY_PATH, 'mcp-config', '--format', 'claude', '--port', String(daemon.port)],
      { env: cliEnv, encoding: 'utf8' },
    );
    expect(claudeConfigExec.stderr).toBe('');
    const claudeConfig = JSON.parse(claudeConfigExec.stdout) as {
      mcpServers: {
        singularity: {
          command: string;
          args: string[];
        };
      };
    };
    expect(claudeConfig).toEqual({
      mcpServers: {
        singularity: {
          command: 'singularity',
          args: ['stdio'],
        },
      },
    });

    const httpConfigExec = await execFileAsync(
      process.execPath,
      [CLI_ENTRY_PATH, 'mcp-config', '--format', 'http', '--port', String(daemon.port)],
      { env: cliEnv, encoding: 'utf8' },
    );
    expect(httpConfigExec.stderr).toBe('');
    const httpConfig = JSON.parse(httpConfigExec.stdout) as {
      mcpServers: {
        singularity: {
          type: string;
          url: string;
          headers: { Authorization: string };
        };
      };
    };
    expect(httpConfig.mcpServers.singularity).toEqual({
      type: 'http',
      url: `${daemon.url}/mcp`,
      headers: {
        Authorization: 'Bearer <YOUR_SINGULARITY_DAEMON_TOKEN>',
      },
    });
  });
});
