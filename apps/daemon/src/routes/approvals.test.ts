import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderProfile, Workspace } from '@singularity/contracts';
import { createSqliteStorageProvider, type StorageProvider } from '@singularity/storage';
import { ApprovalGate } from '../approval-gate.js';
import type { BotSdlcOrchestrator } from '../bot-sdlc-orchestrator.js';
import { CodeSessionError } from '../code/code-session-error.js';
import type { CodeSessionOrchestrator } from '../code/code-session-orchestrator.js';
import { WsHub } from '../ws-hub.js';
import { createApprovalRoutes } from './approvals.js';

describe('Approval resolve routes', () => {
  let storage: StorageProvider;
  let approvalGate: ApprovalGate;

  beforeEach(async () => {
    storage = createSqliteStorageProvider({ dbPath: ':memory:' });
    await storage.migrate();
    approvalGate = new ApprovalGate(storage, new WsHub());

    const now = new Date().toISOString();
    const workspace: Workspace = {
      id: 'ws_1',
      name: 'Test',
      rootPath: '/tmp/test-ws',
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
      },
      initialized: true,
      createdAt: now,
      updatedAt: now,
    };
    await storage.repos.workspaces.upsert(workspace);

    const profile: ProviderProfile = {
      id: 'prof_1',
      workspaceId: 'ws_1',
      driverId: 'mock-acp',
      name: 'Mock',
      commandOverride: null,
      args: [],
      defaultModel: null,
      childDefaultModel: null,
      envSecretRefs: {},
      capabilities: {
        supportsLoadSession: false,
        supportsSystemPrompt: 'none',
        supportsMcpStdio: true,
        supportsMcpHttp: false,
        supportsMultimodal: false,
        supportsModelSelection: false,
        supportsPermissionRequests: true,
      },
      authStatus: 'authenticated',
      createdAt: now,
      updatedAt: now,
    };
    await storage.repos.providerProfiles.upsert(profile);
    await storage.repos.codeSessions.upsert({
      id: 'cs_parent',
      workspaceId: 'ws_1',
      parentCodeSessionId: null,
      title: 'Parent',
      slug: 'parent',
      lifecycle: 'collaborative',
      providerProfileId: 'prof_1',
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
  });

  afterEach(async () => {
    await storage.close();
  });

  function humanApp(options: {
    botSdlcOrchestrator?: BotSdlcOrchestrator;
    codeSessionOrchestrator?: CodeSessionOrchestrator;
  }) {
    const app = new Hono();
    app.use('*', async (c, next) => {
      (c as unknown as { set(k: string, v: unknown): void }).set('requestContext', {
        workspaceId: 'ws_1',
        actor: { kind: 'human', id: 'local-owner' },
      });
      await next();
    });
    app.route(
      '/approvals',
      createApprovalRoutes({
        storage,
        approvalGate,
        botSdlcOrchestrator: options.botSdlcOrchestrator,
        codeSessionOrchestrator: options.codeSessionOrchestrator,
      }),
    );
    return app;
  }

  it('resolves a dispatch Approval before launching Agents', async () => {
    const approval = await approvalGate.createStandaloneApproval({
      workspaceId: 'ws_1',
      botId: 'bot_1',
      conversationId: 'conv_1',
      category: 'code_dispatch',
      title: 'Dispatch Code Session: Slice',
      payload: {
        botId: 'bot_1',
        conversationId: 'conv_1',
        children: [{ title: 'Slice' }],
      },
    });

    let statusAtLaunch: string | undefined;
    const botSdlcOrchestrator = {
      preflightCodeDispatch: vi.fn(async () => undefined),
      resolveCodeDispatch: vi.fn(async (_workspaceId: string, approvalId: string) => {
        statusAtLaunch = (await storage.repos.approvals.getById(approvalId))?.status;
        return { status: 'launched' as const, sessions: [], overlapWarnings: [] };
      }),
    } as unknown as BotSdlcOrchestrator;

    const res = await humanApp({ botSdlcOrchestrator }).request(
      `/approvals/${approval.id}/resolve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approve_once' }),
      },
    );

    expect(res.status).toBe(200);
    expect(statusAtLaunch).toBe('approved');
    expect((await storage.repos.approvals.getById(approval.id))?.status).toBe('approved');
    expect(botSdlcOrchestrator.resolveCodeDispatch).toHaveBeenCalledOnce();
  });

  it('keeps a dispatch Approval pending when preflight validation fails', async () => {
    const approval = await approvalGate.createStandaloneApproval({
      workspaceId: 'ws_1',
      botId: 'bot_1',
      conversationId: 'conv_1',
      category: 'code_dispatch',
      title: 'Dispatch Code Session: Slice',
      payload: {
        botId: 'bot_1',
        conversationId: 'conv_1',
        children: [{ title: 'Slice' }],
      },
    });

    const botSdlcOrchestrator = {
      preflightCodeDispatch: vi.fn(async () => {
        throw new CodeSessionError(400, 'INVALID_STATE', 'Dispatch payload is invalid');
      }),
      resolveCodeDispatch: vi.fn(async () => {
        throw new Error('launch should not run');
      }),
    } as unknown as BotSdlcOrchestrator;

    const res = await humanApp({ botSdlcOrchestrator }).request(
      `/approvals/${approval.id}/resolve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approve_once' }),
      },
    );

    expect(res.status).toBe(400);
    expect((await storage.repos.approvals.getById(approval.id))?.status).toBe('pending');
    expect(botSdlcOrchestrator.resolveCodeDispatch).not.toHaveBeenCalled();
  });

  it('resolves split and spawn-continue Approvals before launching Agents', async () => {
    const split = await approvalGate.createStandaloneApproval({
      workspaceId: 'ws_1',
      botId: null,
      codeSessionId: 'cs_parent',
      category: 'code_split',
      title: 'Split',
      payload: { parentCodeSessionId: 'cs_parent', children: [{ title: 'child' }] },
    });
    const spawnContinue = await approvalGate.createStandaloneApproval({
      workspaceId: 'ws_1',
      botId: null,
      codeSessionId: 'cs_parent',
      category: 'code_spawn_continue',
      title: 'Continue spawning',
      payload: { parentCodeSessionId: 'cs_parent', children: [{ title: 'paused-child' }] },
    });

    const statusesAtLaunch: string[] = [];
    const treeOrchestrator = {
      preflightCodeSplit: vi.fn(async () => undefined),
      resolveCodeSplit: vi.fn(async (_workspaceId: string, approvalId: string) => {
        statusesAtLaunch.push((await storage.repos.approvals.getById(approvalId))?.status ?? '');
        return { status: 'spawned' as const, children: [], overlapWarnings: [] };
      }),
      preflightSpawnContinue: vi.fn(async () => undefined),
      resolveSpawnContinue: vi.fn(async (_workspaceId: string, approvalId: string) => {
        statusesAtLaunch.push((await storage.repos.approvals.getById(approvalId))?.status ?? '');
        return { status: 'spawned' as const, children: [], overlapWarnings: [] };
      }),
    };
    const codeSessionOrchestrator = {
      treeOrchestrator,
    } as unknown as CodeSessionOrchestrator;

    const app = humanApp({ codeSessionOrchestrator });
    const splitRes = await app.request(`/approvals/${split.id}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'approve_once' }),
    });
    const continueRes = await app.request(`/approvals/${spawnContinue.id}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'approve_once' }),
    });

    expect(splitRes.status).toBe(200);
    expect(continueRes.status).toBe(200);
    expect(statusesAtLaunch).toEqual(['approved', 'approved']);
  });
});
