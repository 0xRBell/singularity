import { execFile as nodeExecFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  BuildCodeSessionResponse,
  CodeBrief,
  GetCodeSessionResponse,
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
import type { ProviderRuntimeAdapter } from '../routes/providers.js';
import { createCodeSessionRoutes } from '../routes/code-sessions.js';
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

function createMockDriver(opts?: {
  onPrompt?: (
    text: string,
    params: SpawnSessionParams,
    turnId: string | undefined,
  ) => Promise<void>;
}): ProviderDriver {
  let seq = 0;
  return {
    id: 'mock-plan-build',
    displayName: 'Mock Plan Build',
    transport: 'acp-stdio',
    async detectInstallation(): Promise<DetectionResult> {
      return {
        driverId: 'mock-plan-build',
        installed: true,
        binaryPath: '/usr/local/bin/mock-plan-build',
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
      seq += 1;
      return {
        acpSessionId: `acp_plan_${seq}`,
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
          if (opts?.onPrompt) {
            await opts.onPrompt(text, params, turnId);
            return;
          }
          params.onEvent?.({
            type: 'message.delta',
            turnId: turnId ?? 't1',
            delta: `Done: ${text.slice(0, 80)}`,
          });
          params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't1' });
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

async function waitForIdle(daemon: RunningDaemon, codeSessionId: string): Promise<void> {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const detail = await daemon.codeSessionOrchestrator.getCodeSession('ws_default', codeSessionId);
    if (detail?.runtimeState === 'idle' && detail.lastTurnStatus === 'completed') return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for idle Agent ${codeSessionId}`);
}

describe('Plan Build API', () => {
  let tmpDir: string;
  let workspaceRoot: string;
  let appInternalRoot: string;
  let storage: StorageProvider;
  let runningDaemon: RunningDaemon | null = null;
  let token: string;
  let headers: Record<string, string>;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'singularity-plan-build-'));
    workspaceRoot = path.join(tmpDir, 'workspace');
    appInternalRoot = path.join(tmpDir, 'internal');
    await fs.promises.mkdir(workspaceRoot, { recursive: true });
    await fs.promises.mkdir(appInternalRoot, { recursive: true });
    storage = createSqliteStorageProvider({ dbPath: path.join(appInternalRoot, 'test.db') });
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

  async function boot(driver: ProviderDriver): Promise<RunningDaemon> {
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

  async function seedPlanAgent(
    daemon: RunningDaemon,
    delivery: CodeBrief['delivery'] = 'none',
  ): Promise<{ planId: string; projectId: string; artifactPath: string }> {
    const profileRes = await fetch(`${daemon.url}/api/v1/providers/profiles`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ driverId: 'mock-plan-build', name: 'Plan Driver' }),
    });
    expect(profileRes.status).toBe(201);
    const profile = (await profileRes.json()) as ProviderProfile;
    const repoPath = await initTempGitRepo(tmpDir, `plan-repo-${crypto.randomUUID().slice(0, 8)}`);
    const projectRes = await fetch(`${daemon.url}/api/v1/projects`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: repoPath, name: 'Plan Repo' }),
    });
    expect(projectRes.status).toBe(201);
    const registered = (await projectRes.json()) as RegisterProjectResponse;

    const now = new Date().toISOString();
    await storage.repos.bots.upsert({
      id: 'bot_neal',
      workspaceId: 'ws_default',
      slug: 'neal',
      name: 'Neal',
      description: 'Manager',
      avatar: { kind: 'horizon', value: 'cobalt' },
      defaultProviderProfileId: profile.id,
      defaultModel: 'mock-model-1',
      defaultReasoningLevel: 'medium',
      defaultCodeProviderProfileId: profile.id,
      defaultCodeModel: 'mock-model-1',
      defaultCodeReasoningLevel: 'high',
      instructions: '',
      overrideBasePrompt: false,
      autonomyPolicy: { mode: 'workspace_auto', rules: [] },
      isolationEnabled: true,
      mcpOverrides: {},
      skillOverrides: {},
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    await storage.repos.conversations.upsert({
      id: 'conv_neal',
      workspaceId: 'ws_default',
      kind: 'direct_chat',
      title: 'Neal',
      topic: '',
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: 'bot_neal',
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    const artifactDir = path.join(workspaceRoot, 'bots', 'neal', 'artifacts');
    await fs.promises.mkdir(artifactDir, { recursive: true });
    const artifactPath = path.join(artifactDir, 'right-rail-side-chats-plan.md');
    await fs.promises.writeFile(
      artifactPath,
      '# Right rail plan\n\nThe finished plan recommends Option A.\n\n- apps/web/src/lib/workbench-state.ts\n',
      'utf8',
    );

    const launched = await daemon.codeSessionOrchestrator.createDispatchedRootSession(
      'ws_default',
      {
        title: 'Right rail side chats and tabs (plan)',
        projectId: registered.project.id,
        providerProfileId: profile.id,
        model: 'mock-model-1',
        effort: 'high',
        brief: {
          goal: 'Write the right-rail plan',
          owns: [artifactPath],
          constraints: ['plan artifact only', 'delivery none — no PR'],
          acceptanceCheck: 'Plan artifact exists',
          sharedDecisions: ['Human approves before implementation'],
          delivery,
          projectId: registered.project.id,
        },
        linkedBotId: 'bot_neal',
        linkedConversationId: 'conv_neal',
      },
    );
    await waitForIdle(daemon, launched.id);
    return { planId: launched.id, projectId: registered.project.id, artifactPath };
  }

  it('continues an idle plan Agent, rewrites delivery, and keeps Bot wake initiator', async () => {
    const daemon = await boot(createMockDriver());
    const { planId, artifactPath } = await seedPlanAgent(daemon);

    const res = await fetch(`${daemon.url}/api/v1/code-sessions/${planId}/build`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ mode: 'continue', delivery: 'open_pr', note: 'Ship Option A' }),
    });
    expect(res.status).toBe(202);
    const body = (await res.json()) as BuildCodeSessionResponse;
    expect(body.mode).toBe('continue');
    expect(body.codeSession.id).toBe(planId);
    expect(body.codeSession.title).toBe('Right rail side chats and tabs');
    expect(body.codeSession.implementationCodeSessionId).toBe(planId);
    const brief = JSON.parse(body.codeSession.briefJson ?? '{}') as CodeBrief;
    expect(brief.delivery).toBe('open_pr');
    expect(brief.owns).toContain('apps/web/src/lib/workbench-state.ts');

    await waitForIdle(daemon, planId);
    const stored = await storage.repos.codeSessions.getById(planId);
    expect(stored?.lastTurnInitiator).toBe('bot');
    expect(JSON.parse(stored?.briefJson ?? '{}').delivery).toBe('open_pr');

    const messages = await storage.repos.codeMessages.listByCodeSession(planId, { limit: 20 });
    const continueMessage = messages.messages.find((m) => m.contentMd.includes('delivery: none'));
    expect(continueMessage?.contentMd).toContain(artifactPath);
    expect(continueMessage?.authorKind).toBe('human');

    const again = await fetch(`${daemon.url}/api/v1/code-sessions/${planId}/build`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ mode: 'continue' }),
    });
    expect(again.status).toBe(409);
  });

  it('spawns a sibling Auto Agent and hides Build on the plan Agent', async () => {
    const daemon = await boot(createMockDriver());
    const { planId } = await seedPlanAgent(daemon);

    const res = await fetch(`${daemon.url}/api/v1/code-sessions/${planId}/build`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ mode: 'spawn', delivery: 'open_pr' }),
    });
    expect(res.status).toBe(202);
    const body = (await res.json()) as BuildCodeSessionResponse;
    expect(body.mode).toBe('spawn');
    expect(body.codeSession.id).not.toBe(planId);
    expect(body.codeSession.parentCodeSessionId).toBeNull();
    expect(body.codeSession.linkedBotId).toBe('bot_neal');
    expect(body.codeSession.linkedConversationId).toBe('conv_neal');
    expect(body.codeSession.autonomyPolicy).toBe('code_loose');
    expect(body.planCodeSession.implementationCodeSessionId).toBe(body.codeSession.id);
    expect(JSON.parse(body.planCodeSession.briefJson ?? '{}').delivery).toBe('none');

    const planDetail = (await (
      await fetch(`${daemon.url}/api/v1/code-sessions/${planId}`, { headers })
    ).json()) as GetCodeSessionResponse;
    expect(planDetail.codeSession.implementationStartedAt).toBeTruthy();
  });

  it('refuses non-human and non-plan Agents', async () => {
    const daemon = await boot(createMockDriver());
    const { planId } = await seedPlanAgent(daemon, 'open_pr');
    const openPr = await fetch(`${daemon.url}/api/v1/code-sessions/${planId}/build`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ mode: 'continue' }),
    });
    expect(openPr.status).toBe(409);

    const botApp = new Hono();
    botApp.use('*', async (c, next) => {
      (c as unknown as { set(k: string, v: unknown): void }).set('requestContext', {
        workspaceId: 'ws_default',
        actor: { kind: 'bot', id: 'bot_neal' },
      });
      await next();
    });
    botApp.route(
      '/code-sessions',
      createCodeSessionRoutes({ storage, orchestrator: daemon.codeSessionOrchestrator }),
    );
    const botRes = await botApp.request(`/code-sessions/${planId}/build`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'continue' }),
    });
    expect(botRes.status).toBe(403);
  });

  it('refuses Build while the plan Agent turn is running', async () => {
    let releaseTurn!: () => void;
    const turnGate = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    let holdTurns = false;
    const daemon = await boot(
      createMockDriver({
        onPrompt: async (_text, params, turnId) => {
          if (holdTurns) await turnGate;
          params.onEvent?.({
            type: 'message.delta',
            turnId: turnId ?? 't1',
            delta: 'working',
          });
          params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't1' });
        },
      }),
    );
    const plan = await seedPlanAgent(daemon);
    holdTurns = true;
    const started = await fetch(`${daemon.url}/api/v1/code-sessions/${plan.planId}/build`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ mode: 'continue' }),
    });
    expect(started.status).toBe(202);
    const running = await fetch(`${daemon.url}/api/v1/code-sessions/${plan.planId}/build`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ mode: 'continue' }),
    });
    expect(running.status).toBe(409);
    releaseTurn();
    await waitForIdle(daemon, plan.planId);
  });
});
