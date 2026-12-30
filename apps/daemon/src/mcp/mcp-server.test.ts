import { execFile as nodeExecFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  LoggingMessageNotificationSchema,
  ResourceUpdatedNotificationSchema,
  type Progress,
} from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  NoopIsolator,
  type AcpSessionHandle,
  type DetectionResult,
  type ProviderDriver,
  type SpawnSessionParams,
} from '@singularity/acp';
import {
  ProviderModelCatalogSchema,
  type McpRunResult,
  type ProviderProfile,
  type Workspace,
  type WorkspaceSettings,
} from '@singularity/contracts';
import { InMemorySecretStore } from '@singularity/plugins';
import { createSqliteStorageProvider, type StorageProvider } from '@singularity/storage';
import { ensureLocalDaemonToken, LocalTokenAuthStrategy } from '../auth.js';
import type { ProviderRuntimeAdapter } from '../routes/providers.js';
import { startDaemonServer, type RunningDaemon } from '../server.js';
import { ORCHESTRATE_SKILL_NAME, ORCHESTRATE_SKILL_RESOURCE_URI } from './orchestrate-skill.js';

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
    'src/index.ts': 'export const ok = true;\n',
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
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function createMockDriver(opts: {
  id: string;
  displayName?: string;
  installed?: boolean;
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
      defaultModelId: 'gpt-5-codex',
      defaultReasoningLevel: 'high',
      source: 'acp',
      fetchedAt: now,
    }),
    authStatus: 'authenticated',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

interface ParsedToolError {
  code?: string;
  message?: string;
  locking_agent_id?: string;
  matching_provider_ids?: string[];
  [key: string]: unknown;
}

function parseToolError(result: {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
}): ParsedToolError {
  expect(result.isError).toBe(true);
  const text = result.content?.[0]?.text ?? '';
  return JSON.parse(text) as ParsedToolError;
}

function parseRunResult(result: {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
}): McpRunResult {
  expect(result.isError).not.toBe(true);
  expect(result.structuredContent).toBeDefined();
  const fromText = JSON.parse(result.content?.[0]?.text ?? '{}') as McpRunResult;
  expect(result.structuredContent).toEqual(fromText);
  return fromText;
}

interface ConnectedMcpClient {
  client: Client;
  transport: StreamableHTTPClientTransport;
  resourceUpdates: string[];
  loggingMessages: Array<{ level: string; logger?: string; data: unknown }>;
  close: () => Promise<void>;
}

async function connectMcpClient(mcpUrl: string, token: string): Promise<ConnectedMcpClient> {
  const resourceUpdates: string[] = [];
  const loggingMessages: Array<{ level: string; logger?: string; data: unknown }> = [];

  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  });

  const client = new Client({ name: 'test-harness', version: '1.0.0' }, { capabilities: {} });

  client.setNotificationHandler(ResourceUpdatedNotificationSchema, (notification) => {
    resourceUpdates.push(notification.params.uri);
  });
  client.setNotificationHandler(LoggingMessageNotificationSchema, (notification) => {
    loggingMessages.push({
      level: notification.params.level,
      logger: notification.params.logger,
      data: notification.params.data,
    });
  });

  await client.connect(transport);

  return {
    client,
    transport,
    resourceUpdates,
    loggingMessages,
    async close() {
      await transport.terminateSession().catch(() => undefined);
      await client.close().catch(() => undefined);
    },
  };
}

describe('External Streamable HTTP /mcp Server (M3)', () => {
  let tmpDir: string;
  let storage: StorageProvider;
  let secretStore: InMemorySecretStore;
  let token: string;
  let activeDaemons: RunningDaemon[] = [];
  let activeClients: ConnectedMcpClient[] = [];

  beforeEach(async () => {
    activeDaemons = [];
    activeClients = [];
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'singularity-mcp-m3-'));
    const dbPath = path.join(tmpDir, 'singularity.db');
    const wsRoot = path.join(tmpDir, 'workspace');
    await fs.promises.mkdir(wsRoot, { recursive: true });
    storage = createSqliteStorageProvider({ dbPath });
    await storage.migrate();
    await storage.repos.workspaces.upsert(makeWorkspace(wsRoot));
    await storage.repos.providerProfiles.upsert(makeProfile());

    secretStore = new InMemorySecretStore();
    await secretStore.set('secret_openai_key', 'sk-live-do-not-ever-leak');

    token = ensureLocalDaemonToken(path.join(tmpDir, 'daemon.token'));
  });

  afterEach(async () => {
    for (const conn of activeClients) {
      await conn.close().catch(() => undefined);
    }
    for (const daemon of activeDaemons) {
      await daemon.close().catch(() => undefined);
    }
    await storage.close();
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  async function bootDaemon(opts?: {
    drivers?: ProviderDriver[];
    startWebhookListener?: boolean;
    mcpProgressIntervalMs?: number;
  }): Promise<RunningDaemon> {
    const drivers = opts?.drivers ?? [createMockDriver({ id: 'codex' })];
    const runtime: ProviderRuntimeAdapter = {
      listDrivers: () => drivers,
      getDriver: (driverId) => drivers.find((d) => d.id === driverId),
    };
    const daemon = await startDaemonServer({
      port: 0,
      webhookPort: 0,
      startWebhookListener: opts?.startWebhookListener ?? true,
      startMemoryGardener: false,
      storage,
      auth: new LocalTokenAuthStrategy(token, async () => {
        const ws = await storage.repos.workspaces.getDefault();
        return ws?.id ?? 'ws_1';
      }),
      runtime,
      isolator: new NoopIsolator(),
      secretStore,
      appInternalRoot: path.join(tmpDir, 'internal'),
      webDir: null,
      mcpProgressIntervalMs: opts?.mcpProgressIntervalMs,
    });
    activeDaemons.push(daemon);
    return daemon;
  }

  async function openClient(daemon: RunningDaemon, suffix = '/mcp'): Promise<ConnectedMcpClient> {
    const conn = await connectMcpClient(`${daemon.url}${suffix}`, token);
    activeClients.push(conn);
    return conn;
  }

  it('enforces Bearer AuthStrategy on /mcp and /mcp/, isolates from webhook port, and cleans up sessions on DELETE', async () => {
    const daemon = await bootDaemon({ startWebhookListener: true });
    expect(daemon.webhookUrl).toBeTruthy();

    // Missing Authorization header rejected on POST, GET, DELETE, and trailing slash /mcp/
    for (const [method, route] of [
      ['POST', '/mcp'],
      ['GET', '/mcp'],
      ['DELETE', '/mcp'],
      ['POST', '/mcp/'],
      ['GET', '/mcp/'],
    ] as const) {
      const res = await fetch(`${daemon.url}${route}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        ...(method === 'POST'
          ? { body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }
          : {}),
      });
      expect(res.status, `${method} ${route} without auth`).toBe(401);
      expect(await res.json()).toEqual({ error: 'Unauthorized' });
    }

    // Invalid Bearer token rejected with 401
    const invalidRes = await fetch(`${daemon.url}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer wrong-token',
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(invalidRes.status).toBe(401);

    // Cookie-only auth (without Bearer token) is rejected on /mcp
    const issuedCookie = daemon.sessionCookies.issue();
    const cookieOnlyRes = await fetch(`${daemon.url}/mcp`, {
      method: 'POST',
      headers: {
        Cookie: `singularity_session=${issuedCookie.cookieValue}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(cookieOnlyRes.status).toBe(401);

    // Webhook port must NEVER mount /mcp
    for (const method of ['POST', 'GET', 'DELETE'] as const) {
      const whRes = await fetch(`${daemon.webhookUrl}/mcp`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        ...(method === 'POST'
          ? { body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }
          : {}),
      });
      expect(whRes.status, `webhook ${method} /mcp`).toBe(404);
    }

    // Trailing-slash /mcp/ works with valid Bearer token and DELETE closes the session
    const conn = await openClient(daemon, '/mcp/');
    const sessionId = conn.transport.sessionId;
    expect(sessionId).toBeTruthy();
    expect(daemon.externalMcp.activeSessionCount).toBe(1);

    await conn.transport.terminateSession();
    expect(daemon.externalMcp.activeSessionCount).toBe(0);

    // Subsequent call with terminated session ID returns 404
    const afterDeleteRes = await fetch(`${daemon.url}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'Mcp-Session-Id': sessionId!,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    expect(afterDeleteRes.status).toBe(404);
  });

  it('exposes the exact 6 Agent-vocabulary tools, capabilities, instructions, and redacts provider secrets/commands', async () => {
    const daemon = await bootDaemon();
    const { client } = await openClient(daemon);

    // Instructions & experimental capabilities
    const instructions = client.getInstructions() ?? '';
    expect(instructions).toContain('list_providers');
    expect(instructions).toContain('async: true');
    expect(instructions).toContain('worktree_busy');
    expect(instructions).toContain('waiting_approval');
    expect(instructions).toContain('dashboard_url');
    expect(instructions).toContain(ORCHESTRATE_SKILL_RESOURCE_URI);

    const caps = client.getServerCapabilities();
    expect(caps?.resources?.subscribe).toBe(true);
    expect(caps?.experimental?.['io.modelcontextprotocol/tasks']).toEqual({
      list: false,
      cancel: true,
      requests: { tools: { call: {} } },
    });
    expect(caps?.experimental?.['io.modelcontextprotocol/events']).toEqual({
      types: ['run.waiting_approval', 'run.completed', 'run.failed', 'run.cancelled'],
    });

    // Exact 6 tools, zero legacy session or Bot/Channel/Service CRUD tools
    const listed = await client.listTools();
    const toolNames = listed.tools.map((t) => t.name).sort();
    expect(toolNames).toEqual([
      'cancel_run',
      'create_agent',
      'get_run',
      'list_agents',
      'list_providers',
      'resume_agent',
    ]);
    for (const forbidden of [
      'create_session',
      'resume_session',
      'list_sessions',
      'list_bots',
      'create_bot',
      'list_services',
      'list_routines',
    ]) {
      expect(toolNames).not.toContain(forbidden);
    }

    // list_providers strictly omits commandOverride, args, envSecretRefs, providerDirs, and secrets
    const providersRes = await client.callTool({ name: 'list_providers', arguments: {} });
    expect(providersRes.isError).not.toBe(true);
    const serialized = JSON.stringify(providersRes);
    expect(serialized).not.toContain('commandOverride');
    expect(serialized).not.toContain('/opt/secret/bin/codex-custom');
    expect(serialized).not.toContain('sk-super-secret-arg');
    expect(serialized).not.toContain('envSecretRefs');
    expect(serialized).not.toContain('OPENAI_API_KEY');
    expect(serialized).not.toContain('secret_openai_key');
    expect(serialized).not.toContain('sk-live-do-not-ever-leak');
    expect(serialized).not.toContain('providerDirs');
    expect(serialized).not.toContain('~/.codex');

    const providersData = providersRes.structuredContent as {
      providers: Array<Record<string, unknown>>;
    };
    expect(providersData.providers).toHaveLength(1);
    expect(providersData.providers[0]).toMatchObject({
      id: 'prof_codex',
      name: 'Codex Primary',
      driver_id: 'codex',
      available: true,
      auth_status: 'authenticated',
      default_model: 'gpt-5-codex',
      default_effort: 'high',
    });
  });

  it('handles create_agent, resume_agent, async, sync timeout fallback, agent_busy, AGENT_ARCHIVED, worktree_busy, AUTO_POLICY_DISABLED, INVALID_CWD, and provider resolution', async () => {
    const gatedFirst = createDeferred<void>();
    const gatedSecond = createDeferred<void>();
    const gatedSlow = createDeferred<void>();

    const codexDriver = createMockDriver({
      id: 'codex',
      onPrompt: async (text, params, turnId, cancelSignal) => {
        if (text.includes('HOLD_FIRST')) {
          await Promise.race([
            gatedFirst.promise,
            new Promise<void>((resolve) => cancelSignal.onCancel(resolve)),
          ]);
        } else if (text.includes('HOLD_SECOND')) {
          await Promise.race([
            gatedSecond.promise,
            new Promise<void>((resolve) => cancelSignal.onCancel(resolve)),
          ]);
        } else if (text.includes('HOLD_SLOW')) {
          await Promise.race([
            gatedSlow.promise,
            new Promise<void>((resolve) => cancelSignal.onCancel(resolve)),
          ]);
        }
        if (cancelSignal.cancelled) {
          params.onEvent?.({ type: 'turn.failed', turnId: turnId ?? 't1', error: 'cancelled' });
          return;
        }
        // Emit a checklist item too — MCP output must NEVER include Checklist payloads (ADR-0015)
        params.onEvent?.({
          type: 'plan.updated',
          turnId: turnId ?? 't1',
          steps: [{ title: 'Secret internal checklist step', status: 'completed' }],
        });
        params.onEvent?.({
          type: 'message.delta',
          turnId: turnId ?? 't1',
          delta: `Done: ${text}`,
        });
        params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't1' });
      },
    });
    const claudeDriver = createMockDriver({ id: 'claude' });

    // Add second profile on claude + third profile sharing codex later for ambiguity test
    await storage.repos.providerProfiles.upsert(
      makeProfile({
        id: 'prof_claude',
        driverId: 'claude',
        name: 'Claude Reviewer',
      }),
    );

    const daemon = await bootDaemon({ drivers: [codexDriver, claudeDriver] });
    const { client } = await openClient(daemon);
    const repoPath = await initTempGitRepo(tmpDir, 'mcp-repo');

    // 1. Sync create_agent by exact ID, name, and unique driver ID; verify live dashboard_url & zero checklist payload
    const syncRes = parseRunResult(
      (await client.callTool({
        name: 'create_agent',
        arguments: {
          provider: 'prof_codex',
          prompt: 'Quick sync check',
          harness_name: 'claude-code',
        },
      })) as never,
    );
    expect(syncRes.status).toBe('completed');
    expect(syncRes.output).toBe('Done: Quick sync check');
    expect(syncRes.stop_reason).toBe('end_turn');
    expect(syncRes.dashboard_url).toBe(
      `${daemon.url}/?agent=${encodeURIComponent(syncRes.agent_id)}`,
    );
    expect(syncRes.resource_uri).toBe(`singularity://runs/${syncRes.run_id}`);
    expect(JSON.stringify(syncRes)).not.toContain('checklist');
    expect(JSON.stringify(syncRes)).not.toContain('Secret internal checklist step');

    // Case-insensitive name lookup
    const byNameRes = parseRunResult(
      (await client.callTool({
        name: 'create_agent',
        arguments: {
          provider: 'claude reviewer',
          prompt: 'Name lookup',
        },
      })) as never,
    );
    expect(byNameRes.status).toBe('completed');

    // Unique driverId lookup
    const byDriverRes = parseRunResult(
      (await client.callTool({
        name: 'create_agent',
        arguments: {
          provider: 'codex',
          prompt: 'Driver lookup',
        },
      })) as never,
    );
    expect(byDriverRes.status).toBe('completed');

    // Unknown provider -> PROVIDER_NOT_FOUND
    const notFoundErr = parseToolError(
      (await client.callTool({
        name: 'create_agent',
        arguments: { provider: 'nonexistent-driver', prompt: 'hello' },
      })) as never,
    );
    expect(notFoundErr.code).toBe('PROVIDER_NOT_FOUND');

    // Ambiguous driverId -> PROVIDER_AMBIGUOUS
    await storage.repos.providerProfiles.upsert(
      makeProfile({
        id: 'prof_codex_alt',
        driverId: 'codex',
        name: 'Codex Secondary',
      }),
    );
    const ambiguousErr = parseToolError(
      (await client.callTool({
        name: 'create_agent',
        arguments: { provider: 'codex', prompt: 'hello' },
      })) as never,
    );
    expect(ambiguousErr.code).toBe('PROVIDER_AMBIGUOUS');
    expect(ambiguousErr.matching_provider_ids).toEqual(
      expect.arrayContaining(['prof_codex', 'prof_codex_alt']),
    );

    // 2. AUTO_POLICY_DISABLED when mcpAllowAutoPolicy is false; succeeds when enabled
    const autoDenied = parseToolError(
      (await client.callTool({
        name: 'create_agent',
        arguments: {
          provider: 'prof_codex',
          prompt: 'auto test',
          autonomy_policy: 'auto',
        },
      })) as never,
    );
    expect(autoDenied.code).toBe('AUTO_POLICY_DISABLED');

    const currentWs = await storage.repos.workspaces.getById('ws_1');
    expect(currentWs).toBeTruthy();
    await storage.repos.workspaces.upsert({
      ...currentWs!,
      settings: { ...currentWs!.settings, mcpAllowAutoPolicy: true },
    });
    const autoAllowed = parseRunResult(
      (await client.callTool({
        name: 'create_agent',
        arguments: {
          provider: 'prof_codex',
          prompt: 'auto allowed test',
          autonomy_policy: 'auto',
        },
      })) as never,
    );
    expect(autoAllowed.status).toBe('completed');
    const autoAgentRecord = await storage.repos.codeSessions.getById(autoAllowed.agent_id);
    expect(autoAgentRecord?.autonomyPolicy).toBe('code_loose');

    // INVALID_CWD on nonexistent path
    const invalidCwd = parseToolError(
      (await client.callTool({
        name: 'create_agent',
        arguments: {
          provider: 'prof_codex',
          prompt: 'bad cwd',
          cwd: path.join(tmpDir, 'does-not-exist-xyz'),
        },
      })) as never,
    );
    expect(invalidCwd.code).toBe('INVALID_CWD');

    // 3. async: true on git repo acquires writer lock -> concurrent writer gets worktree_busy with locking_agent_id
    const writerAsync = parseRunResult(
      (await client.callTool({
        name: 'create_agent',
        arguments: {
          provider: 'prof_codex',
          prompt: 'HOLD_FIRST writer task',
          cwd: repoPath,
          async: true,
          harness_name: 'cursor',
        },
      })) as never,
    );
    expect(writerAsync.status).toBe('running');
    expect(writerAsync.next_action).toContain('get_run');

    // Overlapping resume_agent while Run is active -> agent_busy
    const busyAgentErr = parseToolError(
      (await client.callTool({
        name: 'resume_agent',
        arguments: {
          agent_id: writerAsync.agent_id,
          prompt: 'overlapping turn',
        },
      })) as never,
    );
    expect(busyAgentErr.code).toBe('agent_busy');

    // Concurrent writer on same Worktree -> worktree_busy with locking_agent_id
    const busyWorktreeErr = parseToolError(
      (await client.callTool({
        name: 'create_agent',
        arguments: {
          provider: 'prof_codex',
          prompt: 'second writer',
          cwd: repoPath,
        },
      })) as never,
    );
    expect(busyWorktreeErr.code).toBe('worktree_busy');
    expect(busyWorktreeErr.locking_agent_id).toBe(writerAsync.agent_id);

    // Concurrent role: "reader" succeeds without lock conflict
    const readerRes = parseRunResult(
      (await client.callTool({
        name: 'create_agent',
        arguments: {
          provider: 'prof_codex',
          prompt: 'Read-only audit',
          cwd: repoPath,
          role: 'reader',
        },
      })) as never,
    );
    expect(readerRes.status).toBe('completed');
    expect(readerRes.output).toBe('Done: Read-only audit');

    // create_worktree: true creates an isolated managed Worktree and returns worktree_path
    const isolatedRes = parseRunResult(
      (await client.callTool({
        name: 'create_agent',
        arguments: {
          provider: 'prof_codex',
          prompt: 'Isolated edit',
          cwd: repoPath,
          create_worktree: true,
        },
      })) as never,
    );
    expect(isolatedRes.status).toBe('completed');
    expect(isolatedRes.worktree_path).toBeTruthy();
    expect(isolatedRes.worktree_path).not.toBe(repoPath);

    // Release writerAsync and resume_agent cleanly
    gatedFirst.resolve();
    const writerSettled = parseRunResult(
      (await client.callTool({
        name: 'get_run',
        arguments: { run_id: writerAsync.run_id, wait_seconds: 5 },
      })) as never,
    );
    expect(writerSettled.status).toBe('completed');
    expect(writerSettled.output).toBe('Done: HOLD_FIRST writer task');

    const resumedRes = parseRunResult(
      (await client.callTool({
        name: 'resume_agent',
        arguments: {
          agent_id: writerAsync.agent_id,
          prompt: 'Follow-up turn',
        },
      })) as never,
    );
    expect(resumedRes.status).toBe('completed');
    expect(resumedRes.agent_id).toBe(writerAsync.agent_id);
    expect(resumedRes.output).toBe('Done: Follow-up turn');

    // 4. Sync timeout fallback (timeout_seconds: 1) does NOT cancel the Run; Run completes later
    const timedOut = parseRunResult(
      (await client.callTool({
        name: 'create_agent',
        arguments: {
          provider: 'prof_codex',
          prompt: 'HOLD_SLOW background fallback',
          timeout_seconds: 1,
        },
      })) as never,
    );
    expect(timedOut.status).toBe('running');
    expect(timedOut.next_action).toContain('get_run');

    gatedSlow.resolve();
    const afterSlow = parseRunResult(
      (await client.callTool({
        name: 'get_run',
        arguments: { run_id: timedOut.run_id, wait_seconds: 5 },
      })) as never,
    );
    expect(afterSlow.status).toBe('completed');
    expect(afterSlow.output).toBe('Done: HOLD_SLOW background fallback');

    // 5. list_agents filtering
    const listedAgents = (await client.callTool({
      name: 'list_agents',
      arguments: { harness_name: 'cursor', limit: 10 },
    })) as { isError?: boolean; structuredContent?: { agents: Array<Record<string, unknown>> } };
    expect(listedAgents.isError).not.toBe(true);
    expect(listedAgents.structuredContent?.agents).toHaveLength(1);
    expect(listedAgents.structuredContent?.agents[0]).toMatchObject({
      id: writerAsync.agent_id,
      harness_name: 'cursor',
      dashboard_url: `${daemon.url}/?agent=${encodeURIComponent(writerAsync.agent_id)}`,
    });

    // 6. cancel_run cancels active Run; nonexistent run -> NOT_FOUND
    const toCancel = parseRunResult(
      (await client.callTool({
        name: 'create_agent',
        arguments: {
          provider: 'prof_codex',
          prompt: 'HOLD_SECOND cancel me',
          async: true,
        },
      })) as never,
    );
    const cancelRes = (await client.callTool({
      name: 'cancel_run',
      arguments: { run_id: toCancel.run_id },
    })) as { isError?: boolean; structuredContent?: { run_id: string; status: string } };
    expect(cancelRes.isError).not.toBe(true);
    expect(cancelRes.structuredContent).toEqual({
      run_id: toCancel.run_id,
      status: 'cancelled',
    });

    const cancelMissing = parseToolError(
      (await client.callTool({
        name: 'cancel_run',
        arguments: { run_id: 'run_does_not_exist' },
      })) as never,
    );
    expect(cancelMissing.code).toBe('NOT_FOUND');

    // 7. Archive agent -> resume_agent rejects with AGENT_ARCHIVED
    const archiveRes = await fetch(
      `${daemon.url}/api/v1/code-sessions/${encodeURIComponent(syncRes.agent_id)}/archive`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      },
    );
    expect(archiveRes.status).toBe(200);

    const archivedErr = parseToolError(
      (await client.callTool({
        name: 'resume_agent',
        arguments: {
          agent_id: syncRes.agent_id,
          prompt: 'try after archive',
        },
      })) as never,
    );
    expect(archivedErr.code).toBe('AGENT_ARCHIVED');
  });

  it('supports get_run(wait_seconds) long-poll with progress notifications and cleans up on client abort without cancelling the Run', async () => {
    const gateProgress = createDeferred<void>();
    const gateAbort = createDeferred<void>();

    const driver = createMockDriver({
      id: 'codex',
      onPrompt: async (text, params, turnId, cancelSignal) => {
        const gate = text.includes('ABORT_TEST') ? gateAbort : gateProgress;
        await Promise.race([
          gate.promise,
          new Promise<void>((resolve) => cancelSignal.onCancel(resolve)),
        ]);
        if (cancelSignal.cancelled) {
          params.onEvent?.({ type: 'turn.failed', turnId: turnId ?? 't1', error: 'cancelled' });
          return;
        }
        params.onEvent?.({
          type: 'message.delta',
          turnId: turnId ?? 't1',
          delta: `Finished: ${text}`,
        });
        params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't1' });
      },
    });

    const daemon = await bootDaemon({ drivers: [driver], mcpProgressIntervalMs: 80 });
    const conn = await openClient(daemon);
    const { client, transport } = conn;

    // 1. Long-poll with _meta.progressToken receives progress notifications before completion
    const started = parseRunResult(
      (await client.callTool({
        name: 'create_agent',
        arguments: {
          provider: 'prof_codex',
          prompt: 'PROGRESS_TEST',
          async: true,
        },
      })) as never,
    );

    const progressUpdates: Progress[] = [];
    const waitPromise = client.callTool(
      {
        name: 'get_run',
        arguments: { run_id: started.run_id, wait_seconds: 10 },
      },
      undefined,
      {
        onprogress: (progress) => {
          progressUpdates.push(progress);
        },
      },
    );

    await waitForCondition(() => progressUpdates.length >= 2, 3_000);
    gateProgress.resolve();

    const completed = parseRunResult((await waitPromise) as never);
    expect(completed.status).toBe('completed');
    expect(completed.output).toBe('Finished: PROGRESS_TEST');
    expect(progressUpdates.length).toBeGreaterThanOrEqual(2);
    expect(progressUpdates[0]?.message).toContain(started.run_id);

    // 2. Client HTTP abort mid-get_run(wait_seconds) releases wait listener WITHOUT cancelling Run
    const abortStarted = parseRunResult(
      (await client.callTool({
        name: 'create_agent',
        arguments: {
          provider: 'prof_codex',
          prompt: 'ABORT_TEST',
          async: true,
        },
      })) as never,
    );

    const baselineListeners = daemon.agentRunManager.activeListenerCount;
    const abortController = new AbortController();

    const rawLongPoll = fetch(`${daemon.url}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'Mcp-Session-Id': transport.sessionId!,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'long-poll-abort-1',
        method: 'tools/call',
        params: {
          name: 'get_run',
          arguments: { run_id: abortStarted.run_id, wait_seconds: 60 },
        },
      }),
      signal: abortController.signal,
    }).catch(() => undefined);

    // Wait until waitForRun has attached its listener
    await waitForCondition(
      () => daemon.agentRunManager.activeListenerCount > baselineListeners,
      3_000,
    );

    // Abort client HTTP request
    abortController.abort();
    await rawLongPoll;

    // Wait listener MUST clean up immediately back to baseline
    await waitForCondition(
      () => daemon.agentRunManager.activeListenerCount === baselineListeners,
      3_000,
    );

    // Underlying Run MUST still be running (never cancelled by disconnect!)
    const stillRunning = parseRunResult(
      (await client.callTool({
        name: 'get_run',
        arguments: { run_id: abortStarted.run_id, wait_seconds: 0 },
      })) as never,
    );
    expect(stillRunning.status).toBe('running');

    // Now release the driver and verify the Run completes normally
    gateAbort.resolve();
    const afterRelease = parseRunResult(
      (await client.callTool({
        name: 'get_run',
        arguments: { run_id: abortStarted.run_id, wait_seconds: 5 },
      })) as never,
    );
    expect(afterRelease.status).toBe('completed');
    expect(afterRelease.output).toBe('Finished: ABORT_TEST');
  });

  it('supports singularity://runs/{run_id} read & subscription notifications on waiting_approval and terminal states, plus orchestrate skill resource & prompt', async () => {
    const triggerApproval = createDeferred<void>();
    const driver = createMockDriver({
      id: 'codex',
      onPrompt: async (text, params, turnId) => {
        if (text.includes('NEED_APPROVAL')) {
          await triggerApproval.promise;
          const res = await params.onPermissionRequest?.({
            requestId: `req_${turnId ?? 't1'}`,
            turnId: turnId ?? 't1',
            acpSessionId: 'acp_codex_1',
            category: 'shell',
            title: 'Run shell migration command',
            payload: { command: 'pnpm migrate' },
            options: [
              { optionId: 'approve_once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
            ],
          });
          params.onEvent?.({
            type: 'message.delta',
            turnId: turnId ?? 't1',
            delta: `Approved decision: ${res?.decision ?? 'none'}`,
          });
          params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't1' });
          return;
        }
        params.onEvent?.({ type: 'message.delta', turnId: turnId ?? 't1', delta: 'ok' });
        params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't1' });
      },
    });

    const daemon = await bootDaemon({ drivers: [driver] });
    const conn = await openClient(daemon);
    const { client, transport, resourceUpdates, loggingMessages } = conn;

    // 1. Static resource singularity://skills/orchestrate
    const resources = await client.listResources();
    const skillResMeta = resources.resources.find((r) => r.uri === ORCHESTRATE_SKILL_RESOURCE_URI);
    expect(skillResMeta).toBeDefined();
    expect(skillResMeta?.mimeType).toBe('text/markdown');

    const skillContent = await client.readResource({ uri: ORCHESTRATE_SKILL_RESOURCE_URI });
    const skillText =
      skillContent.contents[0] && 'text' in skillContent.contents[0]
        ? skillContent.contents[0].text
        : '';
    expect(skillText).toContain('name: singularity-orchestrate');
    expect(skillText).toContain('create_agent');
    expect(skillText).toContain('resume_agent');
    expect(skillText).toContain('list_agents');
    expect(skillText).toContain('create_worktree: true');
    expect(skillText).toContain('role: "reader"');
    expect(skillText).toContain('worktree_busy');
    expect(skillText).toContain('waiting_approval');

    // Resource templates include singularity://runs/{run_id}
    const templates = await client.listResourceTemplates();
    expect(
      templates.resourceTemplates.some((t) => t.uriTemplate === 'singularity://runs/{run_id}'),
    ).toBe(true);

    // 2. Prompt singularity-orchestrate (with and without goal)
    const prompts = await client.listPrompts();
    expect(prompts.prompts.some((p) => p.name === ORCHESTRATE_SKILL_NAME)).toBe(true);

    const promptNoGoal = await client.getPrompt({ name: ORCHESTRATE_SKILL_NAME });
    expect(promptNoGoal.messages).toHaveLength(1);
    expect(promptNoGoal.messages[0]?.content).toEqual({
      type: 'text',
      text: skillText,
    });

    const promptWithGoal = await client.getPrompt({
      name: ORCHESTRATE_SKILL_NAME,
      arguments: { goal: 'Audit auth middleware across packages' },
    });
    expect(promptWithGoal.messages).toHaveLength(2);
    expect(
      promptWithGoal.messages[1]?.content &&
        promptWithGoal.messages[1].content.type === 'text' &&
        promptWithGoal.messages[1].content.text,
    ).toContain('Audit auth middleware across packages');

    // 3. Subscribe to singularity://runs/{run_id} BEFORE waiting_approval fires
    await client.setLoggingLevel('info');

    const started = parseRunResult(
      (await client.callTool({
        name: 'create_agent',
        arguments: {
          provider: 'prof_codex',
          prompt: 'NEED_APPROVAL please run migration',
          async: true,
        },
      })) as never,
    );

    await client.subscribeResource({ uri: started.resource_uri });
    triggerApproval.resolve();

    // Wait for Run to enter waiting_approval & push BOTH resource update AND events/task notifications
    await waitForCondition(() => resourceUpdates.length >= 1, 3_000);
    expect(resourceUpdates[0]).toBe(started.resource_uri);

    await waitForCondition(
      () =>
        loggingMessages.some(
          (m) =>
            m.logger === 'io.modelcontextprotocol/events' &&
            (m.data as { event?: string })?.event === 'run.waiting_approval',
        ),
      3_000,
    );

    const waitingEvent = loggingMessages.find(
      (m) =>
        m.logger === 'io.modelcontextprotocol/events' &&
        (m.data as { event?: string })?.event === 'run.waiting_approval',
    );
    expect(waitingEvent?.data).toMatchObject({
      event: 'run.waiting_approval',
      data: {
        run_id: started.run_id,
        agent_id: started.agent_id,
        status: 'waiting_approval',
        task_status: 'input_required',
        dashboard_url: started.dashboard_url,
      },
    });

    // tasks/get maps waiting_approval -> input_required
    const waitingTaskRes = await fetch(`${daemon.url}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Mcp-Session-Id': transport.sessionId!,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 501,
        method: 'tasks/get',
        params: { taskId: started.run_id },
      }),
    });
    expect(waitingTaskRes.status).toBe(200);
    const waitingTaskBody = (await waitingTaskRes.json()) as { result: { status: string } };
    expect(waitingTaskBody.result.status).toBe('input_required');

    // Read resource while waiting_approval -> includes pending_approval & dashboard_url
    const waitingResource = await client.readResource({ uri: started.resource_uri });
    const waitingPayload = JSON.parse(
      waitingResource.contents[0] && 'text' in waitingResource.contents[0]
        ? waitingResource.contents[0].text
        : '{}',
    ) as McpRunResult;
    expect(waitingPayload.status).toBe('waiting_approval');
    expect(waitingPayload.pending_approval?.id).toBeTruthy();
    expect(waitingPayload.dashboard_url).toBe(started.dashboard_url);

    // Resolve the pending approval via REST API
    const resolveRes = await fetch(
      `${daemon.url}/api/v1/approvals/${encodeURIComponent(waitingPayload.pending_approval!.id)}/resolve`,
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

    // Subscribed client receives a 2nd notifications/resources/updated + run.completed + tasks/status completed
    await waitForCondition(() => resourceUpdates.length >= 2, 3_000);
    expect(resourceUpdates[1]).toBe(started.resource_uri);

    await waitForCondition(
      () =>
        loggingMessages.some(
          (m) =>
            m.logger === 'io.modelcontextprotocol/events' &&
            (m.data as { event?: string })?.event === 'run.completed',
        ),
      3_000,
    );
    await waitForCondition(
      () =>
        loggingMessages.some(
          (m) =>
            m.logger === 'io.modelcontextprotocol/tasks' &&
            (m.data as { method?: string; params?: { status?: string; taskId?: string } })
              ?.method === 'notifications/tasks/status' &&
            (m.data as { params?: { status?: string; taskId?: string } })?.params?.taskId ===
              started.run_id &&
            (m.data as { params?: { status?: string } })?.params?.status === 'completed',
        ),
      3_000,
    );

    // Read resource after completion returns final output
    const doneResource = await client.readResource({ uri: started.resource_uri });
    const donePayload = JSON.parse(
      doneResource.contents[0] && 'text' in doneResource.contents[0]
        ? doneResource.contents[0].text
        : '{}',
    ) as McpRunResult;
    expect(donePayload.status).toBe('completed');
    expect(donePayload.output).toContain('Approved decision: approve_once');

    // Unsubscribe cleanly (ref-counting: subscribe twice, unsubscribe once still retains subscription; second unsubscribe clears)
    await client.subscribeResource({ uri: started.resource_uri });
    await client.unsubscribeResource({ uri: started.resource_uri });
    await client.unsubscribeResource({ uri: started.resource_uri });

    // Unknown run resource URI returns an error
    await expect(
      client.readResource({ uri: 'singularity://runs/run_nonexistent_xyz' }),
    ).rejects.toThrow();

    // Unsupported subscribe URI is rejected
    await expect(
      client.subscribeResource({ uri: 'singularity://skills/orchestrate' }),
    ).rejects.toThrow();

    // daemon.close() closes active MCP sessions and unsubscribes from agentRunManager cleanly
    expect(daemon.externalMcp.activeSessionCount).toBe(1);
    expect(daemon.agentRunManager.activeListenerCount).toBeGreaterThanOrEqual(1);
    await daemon.close();
    expect(daemon.externalMcp.activeSessionCount).toBe(0);
    expect(daemon.agentRunManager.activeListenerCount).toBe(0);
  });

  it('supports MCP Tasks (task-augmented tools/call, tasks/get, tasks/result, tasks/cancel) and run.failed events', async () => {
    const gateCreate = createDeferred<void>();
    const gateCancel = createDeferred<void>();

    const driver = createMockDriver({
      id: 'codex',
      onPrompt: async (text, params, turnId, cancelSignal) => {
        if (text.includes('TASK_CREATE')) {
          await Promise.race([
            gateCreate.promise,
            new Promise<void>((resolve) => cancelSignal.onCancel(resolve)),
          ]);
          params.onEvent?.({
            type: 'message.delta',
            turnId: turnId ?? 't1',
            delta: 'task-create-complete',
          });
          params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't1' });
          return;
        }
        if (text.includes('TASK_CANCEL')) {
          await Promise.race([
            gateCancel.promise,
            new Promise<void>((resolve) => cancelSignal.onCancel(resolve)),
          ]);
          if (cancelSignal.cancelled) {
            params.onEvent?.({ type: 'turn.failed', turnId: turnId ?? 't1', error: 'cancelled' });
            return;
          }
        }
        if (text.includes('TASK_FAIL')) {
          params.onEvent?.({
            type: 'turn.failed',
            turnId: turnId ?? 't1',
            error: 'provider_crashed_boom',
          });
          return;
        }
        params.onEvent?.({ type: 'message.delta', turnId: turnId ?? 't1', delta: 'ok' });
        params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't1' });
      },
    });

    const daemon = await bootDaemon({ drivers: [driver] });
    const conn = await openClient(daemon);
    const { loggingMessages, transport } = conn;

    async function postRpc(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
      const res = await fetch(`${daemon.url}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Mcp-Session-Id': transport.sessionId!,
        },
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as Record<string, unknown>;
    }

    // 1. Task-augmented tools/call on create_agent returns task handle immediately
    const createdResp = await postRpc({
      jsonrpc: '2.0',
      id: 101,
      method: 'tools/call',
      params: {
        name: 'create_agent',
        arguments: { provider: 'prof_codex', prompt: 'TASK_CREATE' },
        task: { ttl: 60_000 },
      },
    });
    const createdTask = (createdResp.result as { task: { taskId: string; status: string } }).task;
    expect(createdTask.taskId).toMatch(/^run_/);
    expect(createdTask.status).toBe('working');

    // 2. tasks/get while running -> working
    const getWorking = await postRpc({
      jsonrpc: '2.0',
      id: 102,
      method: 'tasks/get',
      params: { taskId: createdTask.taskId },
    });
    expect((getWorking.result as { status: string }).status).toBe('working');

    // 3. tasks/result waits while working until completed
    const resultPromise = postRpc({
      jsonrpc: '2.0',
      id: 103,
      method: 'tasks/result',
      params: { taskId: createdTask.taskId },
    });
    gateCreate.resolve();
    const taskResultResp = await resultPromise;
    const taskResult = taskResultResp.result as {
      isError: boolean;
      structuredContent: McpRunResult;
      _meta?: Record<string, unknown>;
    };
    expect(taskResult.isError).toBe(false);
    expect(taskResult.structuredContent.status).toBe('completed');
    expect(taskResult.structuredContent.output).toBe('task-create-complete');
    expect(taskResult._meta?.['io.modelcontextprotocol/related-task']).toEqual({
      taskId: createdTask.taskId,
    });

    // 4. Task-augmented resume_agent + tasks/cancel
    const resumeTaskResp = await postRpc({
      jsonrpc: '2.0',
      id: 104,
      method: 'tools/call',
      params: {
        name: 'resume_agent',
        arguments: {
          agent_id: taskResult.structuredContent.agent_id,
          prompt: 'TASK_CANCEL',
        },
        task: { ttl: 60_000 },
      },
    });
    const cancelTaskId = (resumeTaskResp.result as { task: { taskId: string } }).task.taskId;

    const cancelledResp = await postRpc({
      jsonrpc: '2.0',
      id: 105,
      method: 'tasks/cancel',
      params: { taskId: cancelTaskId },
    });
    expect(cancelledResp.result as { taskId: string; status: string }).toMatchObject({
      taskId: cancelTaskId,
      status: 'cancelled',
    });

    // 5. Failed task emits run.failed event and tasks/result reports isError: true
    const failTaskResp = await postRpc({
      jsonrpc: '2.0',
      id: 106,
      method: 'tools/call',
      params: {
        name: 'create_agent',
        arguments: { provider: 'prof_codex', prompt: 'TASK_FAIL' },
        task: { ttl: 60_000 },
      },
    });
    const failTaskId = (failTaskResp.result as { task: { taskId: string } }).task.taskId;

    const failResultResp = await postRpc({
      jsonrpc: '2.0',
      id: 107,
      method: 'tasks/result',
      params: { taskId: failTaskId },
    });
    const failResult = failResultResp.result as {
      isError: boolean;
      structuredContent: McpRunResult;
    };
    expect(failResult.isError).toBe(true);
    expect(failResult.structuredContent.status).toBe('failed');
    expect(failResult.structuredContent.error).toContain('provider_crashed_boom');

    await waitForCondition(
      () =>
        loggingMessages.some(
          (m) =>
            m.logger === 'io.modelcontextprotocol/events' &&
            (m.data as { event?: string; data?: { run_id?: string } })?.event === 'run.failed' &&
            (m.data as { data?: { run_id?: string } })?.data?.run_id === failTaskId,
        ),
      3_000,
    );
  });

  it('cancels active Harness Runs and pushes MCP notifications when a human clicks Stop or Archive via REST', async () => {
    const driver = createMockDriver({
      id: 'codex',
      onPrompt: async (_text, params, turnId, cancelSignal) => {
        await new Promise<void>((resolve) => {
          cancelSignal.onCancel(resolve);
        });
        params.onEvent?.({
          type: 'turn.failed',
          turnId: turnId ?? 't1',
          error: 'stopped by human',
        });
      },
    });

    const daemon = await bootDaemon({ drivers: [driver] });
    const conn = await openClient(daemon);
    const { client, resourceUpdates, loggingMessages } = conn;

    // 1. Human Stop via POST /api/v1/code-sessions/:id/stop
    const runForStop = parseRunResult(
      (await client.callTool({
        name: 'create_agent',
        arguments: {
          provider: 'prof_codex',
          prompt: 'Long running task to be stopped',
          async: true,
        },
      })) as never,
    );
    await client.subscribeResource({ uri: runForStop.resource_uri });

    const stopRes = await fetch(
      `${daemon.url}/api/v1/code-sessions/${encodeURIComponent(runForStop.agent_id)}/stop`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      },
    );
    expect(stopRes.status).toBe(200);

    await waitForCondition(() => resourceUpdates.includes(runForStop.resource_uri), 3_000);
    await waitForCondition(
      () =>
        loggingMessages.some(
          (m) =>
            m.logger === 'io.modelcontextprotocol/events' &&
            (m.data as { event?: string; data?: { run_id?: string } })?.event === 'run.cancelled' &&
            (m.data as { data?: { run_id?: string } })?.data?.run_id === runForStop.run_id,
        ),
      3_000,
    );

    const stoppedRun = parseRunResult(
      (await client.callTool({
        name: 'get_run',
        arguments: { run_id: runForStop.run_id },
      })) as never,
    );
    expect(stoppedRun.status).toBe('cancelled');

    // 2. Human Archive via POST /api/v1/code-sessions/:id/archive while Run is active
    const runForArchive = parseRunResult(
      (await client.callTool({
        name: 'create_agent',
        arguments: {
          provider: 'prof_codex',
          prompt: 'Long running task to be archived',
          async: true,
        },
      })) as never,
    );
    await client.subscribeResource({ uri: runForArchive.resource_uri });

    const archiveRes = await fetch(
      `${daemon.url}/api/v1/code-sessions/${encodeURIComponent(runForArchive.agent_id)}/archive`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      },
    );
    expect(archiveRes.status).toBe(200);

    await waitForCondition(() => resourceUpdates.includes(runForArchive.resource_uri), 3_000);
    await waitForCondition(
      () =>
        loggingMessages.some(
          (m) =>
            m.logger === 'io.modelcontextprotocol/events' &&
            (m.data as { event?: string; data?: { run_id?: string } })?.event === 'run.cancelled' &&
            (m.data as { data?: { run_id?: string } })?.data?.run_id === runForArchive.run_id,
        ),
      3_000,
    );

    const archivedRun = parseRunResult(
      (await client.callTool({
        name: 'get_run',
        arguments: { run_id: runForArchive.run_id },
      })) as never,
    );
    expect(archivedRun.status).toBe('cancelled');

    // Resuming archived Agent rejects with AGENT_ARCHIVED
    const resumeAfterArchive = parseToolError(
      (await client.callTool({
        name: 'resume_agent',
        arguments: { agent_id: runForArchive.agent_id, prompt: 'ping' },
      })) as never,
    );
    expect(resumeAfterArchive.code).toBe('AGENT_ARCHIVED');
  });

  it('enforces Mcp-Session-Id before tasks/* interception and handles JSON-RPC task batches cleanly (MAJOR-5)', async () => {
    const daemon = await bootDaemon();
    const conn = await openClient(daemon);
    const { client, transport } = conn;

    // Seed two real Runs via a valid session so task IDs exist
    const run1 = parseRunResult(
      (await client.callTool({
        name: 'create_agent',
        arguments: { provider: 'prof_codex', prompt: 'Batch task 1' },
      })) as never,
    );
    const run2 = parseRunResult(
      (await client.callTool({
        name: 'create_agent',
        arguments: { provider: 'prof_codex', prompt: 'Batch task 2' },
      })) as never,
    );

    // 1. Missing Mcp-Session-Id header MUST reject ALL tasks/* methods and task-augmented tools/call with 400
    const unauthSessionPayloads: Array<{ label: string; body: unknown }> = [
      {
        label: 'tasks/get without session',
        body: { jsonrpc: '2.0', id: 1, method: 'tasks/get', params: { taskId: run1.run_id } },
      },
      {
        label: 'tasks/result without session',
        body: { jsonrpc: '2.0', id: 2, method: 'tasks/result', params: { taskId: run1.run_id } },
      },
      {
        label: 'tasks/cancel without session',
        body: { jsonrpc: '2.0', id: 3, method: 'tasks/cancel', params: { taskId: run1.run_id } },
      },
      {
        label: 'task-augmented tools/call without session',
        body: {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'create_agent',
            arguments: { provider: 'prof_codex', prompt: 'uninitialized' },
            task: { ttl: 60_000 },
          },
        },
      },
      {
        label: 'batch [tasks/get] without session',
        body: [{ jsonrpc: '2.0', id: 5, method: 'tasks/get', params: { taskId: run1.run_id } }],
      },
    ];

    for (const tc of unauthSessionPayloads) {
      const res = await fetch(`${daemon.url}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(tc.body),
      });
      expect(res.status, tc.label).toBe(400);
      const body = (await res.json()) as { error?: { code?: number; message?: string } };
      expect(body.error?.message, tc.label).toContain('Mcp-Session-Id');
    }

    // Batch mixing initialize + tasks/get without session MUST be rejected with 400 / -32600
    const initBatchRes = await fetch(`${daemon.url}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify([
        {
          jsonrpc: '2.0',
          id: 10,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'probe', version: '1.0' },
          },
        },
        { jsonrpc: '2.0', id: 11, method: 'tasks/get', params: { taskId: run1.run_id } },
      ]),
    });
    expect(initBatchRes.status).toBe(400);
    const initBatchBody = (await initBatchRes.json()) as { error?: { code?: number } };
    expect(initBatchBody.error?.code).toBe(-32600);

    // 2. Invalid/unknown Mcp-Session-Id on tasks/get MUST reject with 404
    const badSessionRes = await fetch(`${daemon.url}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Mcp-Session-Id': 'nonexistent-session-id',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 20,
        method: 'tasks/get',
        params: { taskId: run1.run_id },
      }),
    });
    expect(badSessionRes.status).toBe(404);

    // 3. Valid session + pure JSON-RPC batch of tasks/get processes every item cleanly
    const pureBatchRes = await fetch(`${daemon.url}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Mcp-Session-Id': transport.sessionId!,
      },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 30, method: 'tasks/get', params: { taskId: run1.run_id } },
        { jsonrpc: '2.0', id: 31, method: 'tasks/get', params: { taskId: run2.run_id } },
      ]),
    });
    expect(pureBatchRes.status).toBe(200);
    const pureBatchBody = (await pureBatchRes.json()) as Array<{
      id: number;
      result?: { taskId?: string; status?: string };
    }>;
    expect(Array.isArray(pureBatchBody)).toBe(true);
    expect(pureBatchBody).toHaveLength(2);
    expect(pureBatchBody[0]).toMatchObject({
      id: 30,
      result: { taskId: run1.run_id, status: 'completed' },
    });
    expect(pureBatchBody[1]).toMatchObject({
      id: 31,
      result: { taskId: run2.run_id, status: 'completed' },
    });

    // 4. Valid session + mixed JSON-RPC batch (tasks/get + tools/list) returns deterministic -32600 error
    const mixedBatchRes = await fetch(`${daemon.url}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Mcp-Session-Id': transport.sessionId!,
      },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 40, method: 'tasks/get', params: { taskId: run1.run_id } },
        { jsonrpc: '2.0', id: 41, method: 'tools/list', params: {} },
      ]),
    });
    expect(mixedBatchRes.status).toBe(400);
    const mixedBatchBody = (await mixedBatchRes.json()) as {
      jsonrpc?: string;
      id?: unknown;
      error?: { code?: number; message?: string };
    };
    expect(mixedBatchBody.jsonrpc).toBe('2.0');
    expect(mixedBatchBody.error?.code).toBe(-32600);
  });
});
