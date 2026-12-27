import { execFile as nodeExecFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_APP_BASE_PROMPT,
  WorkspaceSettingsSchema,
  type Bot,
  type Conversation,
  type Project,
  type ProviderProfile,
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
import { ensureLocalDaemonToken, LocalTokenAuthStrategy } from './auth.js';
import { runBootCrashRecovery } from './recovery.js';
import { createApprovalRoutes } from './routes/approvals.js';
import { createConversationRoutes } from './routes/conversations.js';
import type { ProviderRuntimeAdapter } from './routes/providers.js';
import { startDaemonServer, type RunningDaemon } from './server.js';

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

async function waitFor<T>(fn: () => Promise<T> | T, pred: (v: T) => boolean, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (pred(val)) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for condition');
}

async function callMcp(url: string, token: string, method: string, params?: Record<string, unknown>) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as {
    result?: {
      isError?: boolean;
      content?: Array<{ text?: string }>;
      structured?: Record<string, unknown>;
    };
  };
}

describe('Bot-managed SDLC MCP, REST routes & Boot Recovery (Milestone 3)', () => {
  let tmpDir: string;
  let workspaceRoot: string;
  let internalRoot: string;
  let repoPath: string;
  let storage: StorageProvider;
  let daemon: RunningDaemon;
  let daemonToken: string;
  let profile: ProviderProfile;
  let emBot: Bot;
  let peerBot: Bot;
  let emDirectChat: Conversation;
  let project: Project;
  let spawnedCodeSessionTokens: string[];
  let botPrompts: string[];

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'singularity-m3-'));
    workspaceRoot = path.join(tmpDir, 'workspace');
    internalRoot = path.join(tmpDir, '.singularity');
    fs.mkdirSync(path.join(workspaceRoot, 'bots', 'em', 'private'), { recursive: true });
    fs.mkdirSync(path.join(workspaceRoot, 'bots', 'peer', 'private'), { recursive: true });
    fs.mkdirSync(path.join(workspaceRoot, 'shared'), { recursive: true });
    fs.mkdirSync(internalRoot, { recursive: true });
    repoPath = await initTempGitRepo(tmpDir, 'sdlc-repo');

    spawnedCodeSessionTokens = [];
    botPrompts = [];

    storage = createSqliteStorageProvider({ dbPath: ':memory:' });
    await storage.migrate();

    const now = new Date().toISOString();
    await storage.repos.workspaces.upsert({
      id: 'ws_default',
      name: 'Singularity',
      rootPath: workspaceRoot,
      baseSystemPrompt: DEFAULT_APP_BASE_PROMPT,
      maxAutonomousHops: 6,
      isolationGlobalEnabled: true,
      settings: WorkspaceSettingsSchema.parse({
        codeSpawnPause: 8,
        botAutonomousCycleLimit: 2,
        autoVacuumMergedPullRequests: true,
        agentIdleVacuumHours: 24,
      }),
      initialized: true,
      createdAt: now,
      updatedAt: now,
    });

    profile = await storage.repos.providerProfiles.upsert({
      id: 'prof_1',
      workspaceId: 'ws_default',
      driverId: 'mock-acp',
      name: 'Mock Provider',
      commandOverride: null,
      args: [],
      defaultModel: 'mock-1',
      defaultReasoningLevel: 'medium',
      childDefaultModel: 'mock-child',
      childDefaultReasoningLevel: 'low',
      envSecretRefs: {},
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
      modelCatalog: undefined,
      authStatus: 'authenticated',
      createdAt: now,
      updatedAt: now,
    });

    emBot = await storage.repos.bots.upsert({
      id: 'bot_em',
      workspaceId: 'ws_default',
      slug: 'em',
      name: 'Engineering Manager',
      description: 'Leads SDLC',
      avatar: { kind: 'horizon', value: 'cobalt' },
      defaultProviderProfileId: profile.id,
      defaultModel: 'mock-1',
      defaultReasoningLevel: 'medium',
      defaultCodeProviderProfileId: null,
      defaultCodeModel: null,
      defaultCodeReasoningLevel: null,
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

    peerBot = await storage.repos.bots.upsert({
      id: 'bot_peer',
      workspaceId: 'ws_default',
      slug: 'peer',
      name: 'Peer',
      description: 'Peer bot',
      avatar: { kind: 'horizon', value: 'sage' },
      defaultProviderProfileId: profile.id,
      defaultModel: 'mock-1',
      defaultReasoningLevel: null,
      defaultCodeProviderProfileId: null,
      defaultCodeModel: null,
      defaultCodeReasoningLevel: null,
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

    emDirectChat = await storage.repos.conversations.upsert({
      id: 'conv_em_dc',
      workspaceId: 'ws_default',
      kind: 'direct_chat',
      title: 'Engineering Manager',
      topic: '',
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: emBot.id,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    let seq = 0;
    const mockDriver: ProviderDriver = {
      id: 'mock-acp',
      displayName: 'Mock ACP',
      transport: 'acp-stdio',
      async detectInstallation(): Promise<DetectionResult> {
        return { driverId: 'mock-acp', installed: true, binaryPath: '/bin/mock', version: '1.0' };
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
          models: ['mock-1', 'mock-child'],
          latencyMs: 1,
          capabilities: profile.capabilities,
        };
      },
      async spawnSession(params: SpawnSessionParams): Promise<AcpSessionHandle> {
        const sessionId = `acp_${++seq}`;
        for (const srv of params.mcpServers ?? []) {
          if (srv.name === 'singularity-code-session' && srv.transport === 'http') {
            const authHeader = srv.headers?.Authorization ?? srv.headers?.authorization ?? '';
            const token = authHeader.replace(/^Bearer\s+/i, '');
            if (token) spawnedCodeSessionTokens.push(token);
          }
        }
        return {
          acpSessionId: sessionId,
          capabilities: params.profile.capabilities,
          async prompt(text: string, incomingTurnId?: string) {
            const turnId = incomingTurnId ?? `t_${seq}`;
            if (params.botId === emBot.id) {
              botPrompts.push(text);
            }
            if (!params.botId || params.botId === '__code_session__') {
              params.onEvent?.({
                type: 'plan.updated',
                turnId,
                steps: [
                  { title: 'Read repo', status: 'completed' },
                  { title: 'Write tests', status: 'in_progress' },
                ],
              });
              params.onEvent?.({
                type: 'tool.started',
                turnId,
                callId: `tc_${seq}`,
                name: 'Bash',
                input: { command: 'pnpm test' },
              });
              params.onEvent?.({
                type: 'tool.completed',
                turnId,
                callId: `tc_${seq}`,
                status: 'completed',
                output: 'SECRET_TOOL_TRACE_DO_NOT_LEAK',
                durationMs: 5,
              });
            }
            params.onEvent?.({ type: 'message.delta', turnId, delta: `Done (${text.slice(0, 24)})` });
            params.onEvent?.({ type: 'turn.completed', turnId });
          },
          async cancel() {},
          async close() {},
        };
      },
      async resumeSession(params: SpawnSessionParams): Promise<AcpSessionHandle> {
        return this.spawnSession(params);
      },
    };

    const runtime: ProviderRuntimeAdapter = {
      getDriver: (id) => (id === 'mock-acp' ? mockDriver : undefined),
      listDrivers: () => [mockDriver],
    };

    daemonToken = ensureLocalDaemonToken(path.join(internalRoot, 'daemon.token'));
    daemon = await startDaemonServer({
      port: 0,
      startWebhookListener: false,
      storage,
      auth: new LocalTokenAuthStrategy(daemonToken, async () => 'ws_default'),
      runtime,
      isolator: new NoopIsolator(),
      secretStore: new InMemorySecretStore(),
      appInternalRoot: internalRoot,
    });

    const regRes = await fetch(`${daemon.url}/api/v1/projects`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${daemonToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: repoPath, name: 'sdlc-repo' }),
    });
    expect(regRes.status).toBe(201);
    project = ((await regRes.json()) as { project: Project }).project;
  });

  afterEach(async () => {
    await daemon.close();
    await storage.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it(
    'runs end-to-end Bot SDLC via MCP + REST: read repo, dispatch approval, enriched standup, tree steer, message_manager, Bot defaults, bot-cycles REST, and crash recovery',
    async () => {
      // 1. Bot implementor defaults via PATCH /api/v1/bots/:id
      const badBotPatch = await fetch(`${daemon.url}/api/v1/bots/${emBot.id}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${daemonToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ defaultCodeProviderProfileId: 'prof_missing' }),
      });
      expect(badBotPatch.status).toBe(400);

      const botPatch = await fetch(`${daemon.url}/api/v1/bots/${emBot.id}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${daemonToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          defaultCodeProviderProfileId: profile.id,
          defaultCodeModel: 'mock-1',
          defaultCodeReasoningLevel: 'high',
        }),
      });
      expect(botPatch.status).toBe(200);
      const patchedBot = (await botPatch.json()) as Bot;
      expect(patchedBot.defaultCodeProviderProfileId).toBe(profile.id);
      expect(patchedBot.defaultCodeModel).toBe('mock-1');
      expect(patchedBot.defaultCodeReasoningLevel).toBe('high');

      // 2. Harness MCP read_text_file dynamically sees registered Project read-only and denies writes
      const emToken = daemon.harnessMcp.issueToken({
        workspaceId: 'ws_default',
        botId: emBot.id,
        botSlug: emBot.slug,
        conversationId: emDirectChat.id,
        messageId: 'msg_em_1',
        traceId: null,
        hopCount: 0,
      });
      const readRepo = await callMcp(`${daemon.url}/internal/mcp/harness`, emToken, 'tools/call', {
        name: 'read_text_file',
        arguments: { path: path.join(repoPath, 'README.md') },
      });
      expect(readRepo.result?.isError).toBeFalsy();
      expect(readRepo.result?.content?.[0]?.text).toContain('# sdlc-repo');

      const writeRepo = await callMcp(`${daemon.url}/internal/mcp/harness`, emToken, 'tools/call', {
        name: 'write_text_file',
        arguments: { path: path.join(repoPath, 'README.md'), content: 'bad' },
      });
      expect(writeRepo.result?.isError).toBe(true);

      // 3. Bot dispatches 1 session -> pending code_dispatch Approval -> approve via REST
      const brief = {
        goal: 'Implement SDLC feature',
        owns: ['src/sdlc/**'],
        constraints: ['No regressions'],
        acceptanceCheck: 'Tests green',
        sharedDecisions: [],
      };
      const dispatchCall = await callMcp(
        `${daemon.url}/internal/mcp/harness`,
        emToken,
        'tools/call',
        {
          name: 'launch_code_session',
          arguments: {
            sessions: [{ title: 'SDLC Slice', projectId: project.id, brief }],
          },
        },
      );
      expect(dispatchCall.result?.isError).toBeFalsy();
      const dispatchJson = JSON.parse(dispatchCall.result?.content?.[0]?.text ?? '{}') as {
        status: string;
        approvalId: string;
      };
      expect(dispatchJson.status).toBe('pending_approval');

      // Reject approve_always on code_dispatch with 400
      const alwaysRes = await fetch(
        `${daemon.url}/api/v1/approvals/${dispatchJson.approvalId}/resolve`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${daemonToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ decision: 'approve_always' }),
        },
      );
      expect(alwaysRes.status).toBe(400);

      // Approve with editedSplit
      const approveRes = await fetch(
        `${daemon.url}/api/v1/approvals/${dispatchJson.approvalId}/resolve`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${daemonToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            decision: 'approve_once',
            editedSplit: {
              children: [{ title: 'SDLC Slice Edited', projectId: project.id, brief }],
            },
          }),
        },
      );
      expect(approveRes.status).toBe(200);

      const activeSessions = await storage.repos.codeSessions.list('ws_default', {
        linkedBotId: emBot.id,
      });
      expect(activeSessions).toHaveLength(1);
      const rootId = activeSessions[0]!.id;
      await waitFor(
        () => daemon.codeSessionOrchestrator.getRuntimeState(rootId),
        (state) => state === 'idle',
      );
      await waitFor(
        () => !daemon.orchestrator.isBotSessionBusy('ws_default', emBot.id, emDirectChat.id),
        Boolean,
      );

      // 4. Enriched list_code_sessions (mineOnly: true) & read_code_session include checklistProgress & omit tool traces
      const listCall = await callMcp(`${daemon.url}/internal/mcp/harness`, emToken, 'tools/call', {
        name: 'list_code_sessions',
        arguments: { mineOnly: true },
      });
      expect(listCall.result?.isError).toBeFalsy();
      const listJson = JSON.parse(listCall.result?.content?.[0]?.text ?? '{}') as {
        codeSessions: Array<{
          id: string;
          title: string;
          lastTurnStatus: string | null;
          checklistProgress: { total: number; completed: number } | null;
        }>;
      };
      expect(listJson.codeSessions).toHaveLength(1);
      expect(listJson.codeSessions[0]?.title).toBe('SDLC Slice Edited');
      expect(listJson.codeSessions[0]?.lastTurnStatus).toBe('completed');
      expect(listJson.codeSessions[0]?.checklistProgress?.total).toBe(2);
      expect(listCall.result?.content?.[0]?.text).not.toContain('SECRET_TOOL_TRACE_DO_NOT_LEAK');

      const readCall = await callMcp(`${daemon.url}/internal/mcp/harness`, emToken, 'tools/call', {
        name: 'read_code_session',
        arguments: { codeSessionId: rootId },
      });
      expect(readCall.result?.isError).toBeFalsy();
      const readJson = JSON.parse(readCall.result?.content?.[0]?.text ?? '{}') as {
        lastTurnStatus: string | null;
        lastTurnInitiator: string | null;
        checklistProgress: { total: number; completed: number } | null;
      };
      expect(readJson.lastTurnStatus).toBe('completed');
      expect(readJson.lastTurnInitiator).toBe('bot');
      expect(readJson.checklistProgress?.total).toBe(2);
      expect(readCall.result?.content?.[0]?.text).not.toContain('SECRET_TOOL_TRACE_DO_NOT_LEAK');

      // 5. message_manager via /internal/mcp/code-session triggers wake (and hits cycleLimit=2 cleanly)
      expect(spawnedCodeSessionTokens.length).toBeGreaterThanOrEqual(1);
      const rootMcpToken = spawnedCodeSessionTokens[0]!;
      const msgMgr1 = await callMcp(
        `${daemon.url}/internal/mcp/code-session`,
        rootMcpToken,
        'tools/call',
        {
          name: 'message_manager',
          arguments: { contentMd: 'Need confirmation on endpoint shape', kind: 'escalation' },
        },
      );
      expect(msgMgr1.result?.isError).toBeFalsy();
      await waitFor(
        () => !daemon.orchestrator.isBotSessionBusy('ws_default', emBot.id, emDirectChat.id),
        Boolean,
      );

      // Next message_manager hits cycleLimit=2 -> pauses
      const msgMgr2 = await callMcp(
        `${daemon.url}/internal/mcp/code-session`,
        rootMcpToken,
        'tools/call',
        {
          name: 'message_manager',
          arguments: { contentMd: 'Paused blocker', kind: 'escalation' },
        },
      );
      expect(msgMgr2.result?.isError).toBeFalsy();
      expect(msgMgr2.result?.structured?.delivered).toBe('paused_cycle_limit');

      // 6. GET /bot-cycles & human-only POST continue/dismiss
      const cyclesRes = await fetch(
        `${daemon.url}/api/v1/conversations/${emDirectChat.id}/bot-cycles`,
        { headers: { Authorization: `Bearer ${daemonToken}` } },
      );
      expect(cyclesRes.status).toBe(200);
      const cyclesBody = (await cyclesRes.json()) as {
        pausedCycles: Array<{ botId: string; pendingWakeCount: number }>;
      };
      expect(cyclesBody.pausedCycles).toHaveLength(1);
      expect(cyclesBody.pausedCycles[0]?.botId).toBe(emBot.id);
      expect(cyclesBody.pausedCycles[0]?.pendingWakeCount).toBe(1);

      // Non-human caller rejected with 403 on continue & dismiss
      const { Hono } = await import('hono');
      const nonHumanApp = new Hono();
      nonHumanApp.use('*', async (c, next) => {
        (c as unknown as { set(k: string, v: unknown): void }).set('requestContext', {
          workspaceId: 'ws_default',
          actor: { kind: 'bot', id: peerBot.id },
        });
        await next();
      });
      nonHumanApp.route(
        '/conversations',
        createConversationRoutes({
          storage,
          runtime: { getDriver: () => undefined, listDrivers: () => [] },
          orchestrator: daemon.orchestrator,
          botSdlcOrchestrator: daemon.botSdlcOrchestrator,
        }),
      );
      nonHumanApp.route(
        '/approvals',
        createApprovalRoutes({
          storage,
          approvalGate: daemon.approvalGate,
          codeSessionOrchestrator: daemon.codeSessionOrchestrator,
          botSdlcOrchestrator: daemon.botSdlcOrchestrator,
        }),
      );
      expect(
        (
          await nonHumanApp.request(
            `/conversations/${emDirectChat.id}/bot-cycles/${emBot.id}/continue`,
            { method: 'POST' },
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await nonHumanApp.request(
            `/conversations/${emDirectChat.id}/bot-cycles/${emBot.id}/dismiss`,
            { method: 'POST' },
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await nonHumanApp.request('/approvals/appr_any/resolve', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ decision: 'approve_once' }),
          })
        ).status,
      ).toBe(403);

      // Human continue delivers queued wake
      const contRes = await fetch(
        `${daemon.url}/api/v1/conversations/${emDirectChat.id}/bot-cycles/${emBot.id}/continue`,
        { method: 'POST', headers: { Authorization: `Bearer ${daemonToken}` } },
      );
      expect(contRes.status).toBe(200);
      const contBody = (await contRes.json()) as { ok: boolean; deliveredCount: number };
      expect(contBody).toEqual({ ok: true, deliveredCount: 1 });
      await waitFor(
        () => !daemon.orchestrator.isBotSessionBusy('ws_default', emBot.id, emDirectChat.id),
        Boolean,
      );

      // 7. Boot crash recovery re-proposes pending code_dispatch Approval and drains queued bot_pending_wakes
      const preBootDispatch = await daemon.approvalGate.createStandaloneApproval({
        workspaceId: 'ws_default',
        botId: emBot.id,
        codeSessionId: null,
        conversationId: emDirectChat.id,
        category: 'code_dispatch',
        title: 'Dispatch before crash',
        payload: {
          botId: emBot.id,
          conversationId: emDirectChat.id,
          children: [{ title: 'Survived Slice', projectId: project.id, brief }],
          overlapWarnings: [],
        },
      });
      await storage.repos.botAutonomousState.reset(emBot.id, emDirectChat.id);
      await storage.repos.botPendingWakes.insert({
        id: 'bpw_survive_boot',
        workspaceId: 'ws_default',
        botId: emBot.id,
        conversationId: emDirectChat.id,
        sourceCodeSessionId: rootId,
        kind: 'completed',
        payloadJson: JSON.stringify({ title: 'SDLC Slice Edited', summary: 'Finished pre-crash' }),
        createdAt: new Date().toISOString(),
      });
      const promptsBeforeBoot = botPrompts.length;

      await runBootCrashRecovery({
        storage,
        workspaceId: 'ws_default',
        approvalGate: daemon.approvalGate,
        codeSessionOrchestrator: daemon.codeSessionOrchestrator,
        botSdlcOrchestrator: daemon.botSdlcOrchestrator,
      });

      const oldDispatch = await storage.repos.approvals.getById(preBootDispatch.id);
      expect(oldDispatch?.status).toBe('expired');
      const reproposed = (
        await storage.repos.approvals.list('ws_default', { status: 'pending' })
      ).filter((a) => a.category === 'code_dispatch');
      expect(reproposed).toHaveLength(1);
      expect(reproposed[0]?.title).toBe('Dispatch before crash');

      await waitFor(() => botPrompts.length > promptsBeforeBoot, Boolean);
      await waitFor(
        () => !daemon.orchestrator.isBotSessionBusy('ws_default', emBot.id, emDirectChat.id),
        Boolean,
      );
      expect(await storage.repos.botPendingWakes.listByTarget(emBot.id, emDirectChat.id)).toEqual([]);
    },
    15000,
  );
});
