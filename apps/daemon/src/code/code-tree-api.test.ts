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
import { ensureLocalDaemonToken, LocalTokenAuthStrategy } from '../auth.js';
import { runBootCrashRecovery } from '../recovery.js';
import type { ProviderRuntimeAdapter } from '../routes/providers.js';
import { startDaemonServer, type RunningDaemon } from '../server.js';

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
      const cancelSignal = {
        cancelled: false,
        onCancel: (_cb: () => void) => undefined,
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
        async setPermissionMode() {
          return true;
        },
        async prompt(text: string, turnId?: string) {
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
    constraints: [],
    acceptanceCheck: 'tests pass',
    sharedDecisions: [],
    ...overrides,
  };
}

async function callMcp(
  url: string,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as {
    result?: {
      tools?: Array<{ name: string }>;
      content?: Array<{ text: string }>;
      isError?: boolean;
      structured?: Record<string, unknown>;
    };
    error?: { message: string };
  };
}

describe('Code Session tree API (Phase 7 Milestone 3)', () => {
  let tmpDir: string;
  let workspaceRoot: string;
  let appInternalRoot: string;
  let dbPath: string;
  let storage: StorageProvider;
  let runningDaemon: RunningDaemon | null = null;
  let token: string;
  let headers: Record<string, string>;
  let capturedSpawns: SpawnSessionParams[];

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'singularity-tree-api-'));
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
    capturedSpawns = [];
  });

  afterEach(async () => {
    if (runningDaemon) {
      await runningDaemon.close();
      runningDaemon = null;
    }
    await storage.close();
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  async function bootDaemon(opts?: { initialize?: boolean; holdTurns?: boolean }) {
    const driver = createMockDriver({
      id: 'mock-tree',
      onSpawn: (params) => capturedSpawns.push(params),
      onPrompt: opts?.holdTurns
        ? async (_text, _params, _turnId, cancelSignal) => {
            await new Promise<void>((resolve) => {
              const timer = setInterval(() => {
                if (cancelSignal.cancelled) {
                  clearInterval(timer);
                  resolve();
                }
              }, 20);
            });
          }
        : undefined,
    });
    const runtime: ProviderRuntimeAdapter = {
      listDrivers: () => [driver],
      getDriver: (id) => (id === driver.id ? driver : undefined),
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
    });
    if (opts?.initialize !== false) {
      const initRes = await fetch(`${runningDaemon.url}/api/v1/system/initialize`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'Test Workspace', rootPath: workspaceRoot }),
      });
      expect(initRes.status).toBe(200);
    }
    return runningDaemon;
  }

  async function createProfile(daemon: RunningDaemon): Promise<ProviderProfile> {
    const res = await fetch(`${daemon.url}/api/v1/providers/profiles`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ driverId: 'mock-tree', name: 'Tree Driver' }),
    });
    expect(res.status).toBe(201);
    return (await res.json()) as ProviderProfile;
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
    autonomyPolicy: 'code_default' | 'code_loose' = 'code_loose',
  ) {
    const createRes = await fetch(`${daemon.url}/api/v1/code-sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId,
        providerProfileId: profileId,
        prompt: 'Coordinate the tree',
        autonomyPolicy,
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

  function sessionMcpToken(): string {
    const spawn = capturedSpawns.find((params) =>
      params.mcpServers.some((server) => server.name === 'singularity-code-session'),
    );
    const server = spawn?.mcpServers.find((item) => item.name === 'singularity-code-session');
    const headersJson =
      server && 'headers' in server
        ? server.headers
        : server && 'env' in server
          ? JSON.parse(String(server.env?.SINGULARITY_MCP_HTTP_HEADERS_JSON ?? '{}'))
          : {};
    const auth = String((headersJson as Record<string, string>).Authorization ?? '');
    return auth.replace(/^Bearer\s+/i, '');
  }

  it('injects session MCP tools, skips split for Auto parents, and raises one split for Supervised parents', async () => {
    const daemon = await bootDaemon();
    const profile = await createProfile(daemon);
    const repoPath = await initTempGitRepo(tmpDir, 'api-repo');
    const registered = await registerProject(daemon, repoPath);

    const autoParent = await createRoot(daemon, registered.project.id, profile.id, 'code_loose');
    await waitIdle(daemon, autoParent.codeSession.id);
    await waitFor(() => capturedSpawns, (spawns) => spawns.length > 0);
    const autoSpawn = capturedSpawns[0]!;
    expect(autoSpawn.mcpServers.some((server) => server.name === 'singularity-code-session')).toBe(
      true,
    );
    expect(autoSpawn.mcpServers.some((server) => server.name === 'singularity-harness')).toBe(false);

    const mcpToken = sessionMcpToken();
    const listed = await callMcp(`${daemon.url}/internal/mcp/code-session`, mcpToken, 'tools/list');
    const names = listed.result?.tools?.map((tool) => tool.name) ?? [];
    expect(names).toEqual([
      'spawn_code_session',
      'message_code_session',
      'message_manager',
      'archive_code_session',
    ]);

    const autoSpawnCall = await callMcp(
      `${daemon.url}/internal/mcp/code-session`,
      mcpToken,
      'tools/call',
      {
        name: 'spawn_code_session',
        arguments: { children: [{ title: 'auto-child', brief: brief() }] },
      },
    );
    expect(autoSpawnCall.result?.isError).toBeFalsy();
    expect(autoSpawnCall.result?.structured?.status).toBe('spawned');

    const supervised = await createRoot(
      daemon,
      registered.project.id,
      profile.id,
      'code_default',
    );
    await waitIdle(daemon, supervised.codeSession.id);
    const pending = await daemon.codeSessionOrchestrator.spawnChildren(
      'ws_default',
      supervised.codeSession.id,
      { children: [{ title: 'needs-approval', brief: brief({ owns: ['src/a'] }) }] },
      { caller: 'tool', autonomous: false },
    );
    expect(pending.status).toBe('pending_approval');
    expect(pending.approvalId).toBeTruthy();
    expect(await storage.repos.codeSessions.listChildren(supervised.codeSession.id)).toHaveLength(0);

    const approve = await fetch(`${daemon.url}/api/v1/approvals/${pending.approvalId}/resolve`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        decision: 'approve_once',
        editedSplit: {
          children: [{ title: 'edited-child', brief: brief({ owns: ['src/edited'] }) }],
        },
      }),
    });
    expect(approve.status).toBe(200);
    const children = await storage.repos.codeSessions.listChildren(supervised.codeSession.id);
    expect(children).toHaveLength(1);
    expect(children[0]?.title).toBe('edited-child');
    const parentMessages = await storage.repos.codeMessages.listByCodeSession(
      supervised.codeSession.id,
      { limit: 50 },
    );
    expect(
      parentMessages.messages.some((message) =>
        message.contentMd.includes('Human edited the split before launch: edited-child'),
      ),
    ).toBe(true);

    const deniedParent = await createRoot(
      daemon,
      registered.project.id,
      profile.id,
      'code_default',
    );
    await waitIdle(daemon, deniedParent.codeSession.id);
    const denied = await daemon.codeSessionOrchestrator.spawnChildren(
      'ws_default',
      deniedParent.codeSession.id,
      { children: [{ title: 'denied-child', brief: brief({ owns: ['src/denied'] }) }] },
      { caller: 'tool', autonomous: false },
    );
    expect(denied.status).toBe('pending_approval');
    const proposedMessages = await storage.repos.codeMessages.listByCodeSession(
      deniedParent.codeSession.id,
      { limit: 50 },
    );
    expect(
      proposedMessages.messages.some(
        (message) =>
          message.contentMd.includes('## Proposed split') &&
          message.contentMd.includes('denied-child'),
      ),
    ).toBe(true);
    const denyRes = await fetch(`${daemon.url}/api/v1/approvals/${denied.approvalId}/resolve`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ decision: 'deny' }),
    });
    expect(denyRes.status).toBe(200);
    expect(await storage.repos.codeSessions.listChildren(deniedParent.codeSession.id)).toHaveLength(
      0,
    );
    const deniedMessages = await storage.repos.codeMessages.listByCodeSession(
      deniedParent.codeSession.id,
      { limit: 50 },
    );
    expect(
      deniedMessages.messages.some((message) => message.contentMd.includes('## Proposed split')),
    ).toBe(true);
    expect(
      deniedMessages.messages.some((message) =>
        message.contentMd.includes('Denied the proposed split'),
      ),
    ).toBe(true);
  });

  it('supports human manual spawn, sibling 403, tree read, stop children, stop all, archive, and targeted reopen', async () => {
    const daemon = await bootDaemon();
    const profile = await createProfile(daemon);
    const repoPath = await initTempGitRepo(tmpDir, 'human-repo');
    const registered = await registerProject(daemon, repoPath);
    const parent = await createRoot(daemon, registered.project.id, profile.id);
    await waitIdle(daemon, parent.codeSession.id);

    const manual = await fetch(`${daemon.url}/api/v1/code-sessions/${parent.codeSession.id}/children`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'manual-child', brief: brief() }),
    });
    expect(manual.status).toBe(201);
    const manualBody = (await manual.json()) as {
      child: { id: string; autonomyPolicy: string; parentCodeSessionId: string | null };
      turnId: string;
    };
    expect(manualBody.child.autonomyPolicy).toBe('code_loose');
    expect(manualBody.child.parentCodeSessionId).toBe(parent.codeSession.id);
    expect(manualBody.turnId).toBeTruthy();
    await waitIdle(daemon, manualBody.child.id);

    const second = await daemon.codeSessionOrchestrator.spawnChildren(
      'ws_default',
      parent.codeSession.id,
      { children: [{ title: 'sibling', brief: brief({ owns: ['src/sib'] }) }] },
      { caller: 'human', autonomous: false },
    );
    await waitIdle(daemon, second.children[0]!.id);

    await waitFor(() => capturedSpawns, (spawns) =>
      spawns.some((params) =>
        params.mcpServers.some((server) => server.name === 'singularity-code-session'),
      ),
    );
    const childSpawn = capturedSpawns.find((params) => params.cwd !== parent.mounts[0]!.worktree.path);
    const childServer = childSpawn?.mcpServers.find(
      (server) => server.name === 'singularity-code-session',
    );
    const childHeaders =
      childServer && 'headers' in childServer
        ? childServer.headers
        : JSON.parse(
            String(
              childServer && 'env' in childServer
                ? childServer.env?.SINGULARITY_MCP_HTTP_HEADERS_JSON
                : '{}',
            ),
          );
    const childToken = String((childHeaders as Record<string, string>).Authorization ?? '').replace(
      /^Bearer\s+/i,
      '',
    );
    const sibling = await callMcp(
      `${daemon.url}/internal/mcp/code-session`,
      childToken,
      'tools/call',
      {
        name: 'message_code_session',
        arguments: {
          targetCodeSessionId: second.children[0]!.id,
          contentMd: 'hello sibling',
        },
      },
    );
    expect(sibling.result?.isError).toBe(true);
    expect(sibling.result?.content?.[0]?.text).toContain('direct child');

    const treeRes = await fetch(
      `${daemon.url}/api/v1/code-sessions/${parent.codeSession.id}/tree`,
      { headers },
    );
    expect(treeRes.status).toBe(200);
    const tree = (await treeRes.json()) as { root: { children: Array<{ id: string }> } };
    expect(tree.root.children.length).toBeGreaterThanOrEqual(2);

    const combine = await fetch(
      `${daemon.url}/api/v1/code-sessions/${parent.codeSession.id}/combine-pr`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ childSessionIds: [manualBody.child.id] }),
      },
    );
    expect(combine.status).toBe(202);
    await waitIdle(daemon, parent.codeSession.id);

    const { Hono } = await import('hono');
    const { createCodeSessionRoutes } = await import('../routes/code-sessions.js');
    const botApp = new Hono();
    botApp.use('*', async (c, next) => {
      (c as unknown as { set(k: string, v: unknown): void }).set('requestContext', {
        workspaceId: 'ws_default',
        actor: { kind: 'bot', id: 'bot_tree' },
      });
      await next();
    });
    botApp.route(
      '/code-sessions',
      createCodeSessionRoutes({ storage, orchestrator: daemon.codeSessionOrchestrator }),
    );
    const botCombine = await botApp.request(`/code-sessions/${parent.codeSession.id}/combine-pr`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ childSessionIds: [manualBody.child.id] }),
    });
    expect(botCombine.status).toBe(403);

    const childMounts = await daemon.codeSessionOrchestrator.getCodeSession(
      'ws_default',
      manualBody.child.id,
    );
    const childWorktree = childMounts?.mounts[0]?.worktree.path;
    expect(childWorktree).toBeTruthy();
    await fs.promises.writeFile(path.join(childWorktree!, 'dirty.txt'), 'uncommitted\n', 'utf8');
    const dirtyArchive = await fetch(
      `${daemon.url}/api/v1/code-sessions/${parent.codeSession.id}/archive`,
      { method: 'POST', headers, body: JSON.stringify({}) },
    );
    expect(dirtyArchive.status).toBe(409);
    expect(((await dirtyArchive.json()) as { code: string }).code).toBe('DIRTY_WORKTREES');

    const archived = await fetch(
      `${daemon.url}/api/v1/code-sessions/${parent.codeSession.id}/archive`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ forceDirty: true }),
      },
    );
    expect(archived.status).toBe(200);
    expect((await storage.repos.codeSessions.getById(manualBody.child.id))?.status).toBe('archived');

    const reopenChild = await fetch(
      `${daemon.url}/api/v1/code-sessions/${manualBody.child.id}/reopen`,
      { method: 'POST', headers },
    );
    expect(reopenChild.status).toBe(200);
    expect((await storage.repos.codeSessions.getById(manualBody.child.id))?.status).toBe('active');
    expect((await storage.repos.codeSessions.getById(parent.codeSession.id))?.status).toBe(
      'archived',
    );
  });

  it('lets a Bot read a launched child without tool streams and refuses Bot steer of that child', async () => {
    const daemon = await bootDaemon();
    const profile = await createProfile(daemon);
    const repoPath = await initTempGitRepo(tmpDir, 'bot-repo');
    const registered = await registerProject(daemon, repoPath);
    const now = new Date().toISOString();
    const bot = await storage.repos.bots.upsert({
      id: 'bot_tree',
      workspaceId: 'ws_default',
      slug: 'planner',
      name: 'Planner',
      avatar: { kind: 'emoji', value: '🤖' },
      description: 'Launches trees',
      instructions: 'Coordinate',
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
    const conversation = await storage.repos.conversations.upsert({
      id: 'conv_tree',
      workspaceId: 'ws_default',
      kind: 'direct_chat',
      title: 'Planner DM',
      topic: '',
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: bot.id,
      checklist: null,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    const created = await daemon.codeSessionOrchestrator.createCodeSession(
      'ws_default',
      {
        projectId: registered.project.id,
        providerProfileId: profile.id,
        prompt: 'Bot launched root',
        createWorktree: true,
      },
      { actorKind: 'bot', actorId: bot.id, linkedBotId: bot.id, linkedConversationId: conversation.id },
    );
    await waitIdle(daemon, created.codeSession.id);
    const spawned = await daemon.codeSessionOrchestrator.spawnChildren(
      'ws_default',
      created.codeSession.id,
      { children: [{ title: 'bot-child', brief: brief() }] },
      { caller: 'human', autonomous: false },
    );
    const childId = spawned.children[0]!.id;
    await waitIdle(daemon, childId);

    const botToken = daemon.harnessMcp.issueToken({
      workspaceId: 'ws_default',
      botId: bot.id,
      botSlug: bot.slug,
      conversationId: conversation.id,
      messageId: 'msg_tree',
      traceId: 'trace_tree',
      hopCount: 0,
    });
    const read = await callMcp(`${daemon.url}/internal/mcp/harness`, botToken, 'tools/call', {
      name: 'read_code_session',
      arguments: { codeSessionId: childId },
    });
    expect(read.result?.isError).toBeFalsy();
    const payload = JSON.parse(read.result?.content?.[0]?.text ?? '{}') as {
      parentCodeSessionId: string;
      brief: { goal: string };
      children: unknown[];
    };
    expect(payload.parentCodeSessionId).toBe(created.codeSession.id);
    expect(payload.brief.goal).toBe('Implement the assigned slice');
    expect(read.result?.content?.[0]?.text).not.toContain('"tool_call"');

    // Owning Bot may now steer any Code Session (including children) in a tree it manages
    const steer = await callMcp(`${daemon.url}/internal/mcp/harness`, botToken, 'tools/call', {
      name: 'steer_code_session',
      arguments: { codeSessionId: childId, message: 'follow-up on child' },
    });
    expect(steer.result?.isError).toBeFalsy();
    await waitIdle(daemon, childId);

    // Non-owning Bot is still refused
    const otherBotToken = daemon.harnessMcp.issueToken({
      workspaceId: 'ws_default',
      botId: 'bot_other',
      botSlug: 'other',
      conversationId: conversation.id,
      messageId: 'msg_other',
      traceId: 'trace_other',
      hopCount: 0,
    });
    const crossSteer = await callMcp(
      `${daemon.url}/internal/mcp/harness`,
      otherBotToken,
      'tools/call',
      {
        name: 'steer_code_session',
        arguments: { codeSessionId: childId, message: 'nope' },
      },
    );
    expect(crossSteer.result?.isError).toBe(true);
    expect(crossSteer.result?.content?.[0]?.text?.toLowerCase()).toContain('not authorized');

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
    const patch = await botApp.request(`/code-sessions/${childId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ autonomyPolicy: 'code_loose' }),
    });
    expect(patch.status).toBe(403);
  });

  it('stops descendant turns, includes children in Stop All, and recovers expired splits plus queued wakes', async () => {
    const daemon = await bootDaemon({ holdTurns: true });
    const profile = await createProfile(daemon);
    const repoPath = await initTempGitRepo(tmpDir, 'recover-repo');
    const registered = await registerProject(daemon, repoPath);
    const parent = await createRoot(daemon, registered.project.id, profile.id);
    await waitFor(
      () => daemon.codeSessionOrchestrator.getRuntimeState(parent.codeSession.id),
      (state) => state === 'running',
    );

    const spawned = await daemon.codeSessionOrchestrator.spawnChildren(
      'ws_default',
      parent.codeSession.id,
      { children: [{ title: 'held-child', brief: brief() }] },
      { caller: 'human', autonomous: false },
    );
    const childId = spawned.children[0]!.id;
    await waitFor(
      () => daemon.codeSessionOrchestrator.getRuntimeState(childId),
      (state) => state === 'running',
    );

    const stopChildren = await fetch(
      `${daemon.url}/api/v1/code-sessions/${parent.codeSession.id}/stop-children`,
      { method: 'POST', headers },
    );
    expect(stopChildren.status).toBe(200);
    const stopped = (await stopChildren.json()) as { stoppedSessionIds: string[] };
    expect(stopped.stoppedSessionIds).toContain(childId);
    expect(daemon.codeSessionOrchestrator.getRuntimeState(parent.codeSession.id)).toBe('running');

    const stopAll = await fetch(`${daemon.url}/api/v1/system/stop-all`, {
      method: 'POST',
      headers,
    });
    expect(stopAll.status).toBe(200);
    const stopAllBody = (await stopAll.json()) as { stoppedCodeSessionTurns: number };
    expect(stopAllBody.stoppedCodeSessionTurns).toBeGreaterThanOrEqual(1);

    await runningDaemon!.close();
    runningDaemon = null;

    const split = await storage.repos.approvals.upsert({
      id: 'appr_split_recover',
      workspaceId: 'ws_default',
      botId: null,
      codeSessionId: parent.codeSession.id,
      conversationId: null,
      messageId: null,
      routineRunId: null,
      category: 'code_split',
      title: 'Recover split',
      payload: {
        parentCodeSessionId: parent.codeSession.id,
        children: [{ title: 'recovered-child', brief: brief() }],
      },
      status: 'pending',
      resolvedByActorId: null,
      resolutionNote: null,
      createdAt: new Date().toISOString(),
      resolvedAt: null,
    });
    await storage.repos.codeSessionPendingWakes.insert({
      id: 'csw_recover',
      workspaceId: 'ws_default',
      targetCodeSessionId: parent.codeSession.id,
      sourceCodeSessionId: childId,
      kind: 'child_completed',
      codeMessageId: null,
      payloadJson: JSON.stringify({
        summary: 'child finished',
        branch: null,
        pullRequestUrl: null,
        remainingWork: '',
      }),
      createdAt: new Date().toISOString(),
    });

    const restarted = await bootDaemon({ initialize: false });
    await runBootCrashRecovery({
      storage,
      workspaceId: 'ws_default',
      approvalGate: restarted.approvalGate,
      codeSessionOrchestrator: restarted.codeSessionOrchestrator,
    });
    expect((await storage.repos.approvals.getById(split.id))?.status).toBe('expired');
    const pending = await storage.repos.approvals.list('ws_default', { status: 'pending' });
    expect(pending.some((approval) => approval.category === 'code_split')).toBe(true);
    await waitFor(
      () => storage.repos.codeSessionPendingWakes.listByTarget(parent.codeSession.id),
      (wakes) => wakes.length === 0,
    );
  });
});
