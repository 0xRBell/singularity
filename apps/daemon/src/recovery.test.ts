import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProviderProfile, Workspace } from '@singularity/contracts';
import { createSqliteStorageProvider, type StorageProvider } from '@singularity/storage';
import { ApprovalGate } from './approval-gate.js';
import { runBootCrashRecovery } from './recovery.js';
import { WsHub } from './ws-hub.js';

describe('Boot recovery for launch Approvals', () => {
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

  it('does not recreate a dispatch Approval that was resolved before launch', async () => {
    const approval = await approvalGate.createStandaloneApproval({
      workspaceId: 'ws_1',
      botId: 'bot_1',
      conversationId: 'conv_1',
      category: 'code_dispatch',
      title: 'Dispatch before crash',
      payload: {
        botId: 'bot_1',
        conversationId: 'conv_1',
        children: [{ title: 'Slice' }],
      },
    });

    const resolved = await approvalGate.resolveApproval(
      approval.id,
      'approve_once',
      'local-owner',
      undefined,
      'ws_1',
    );
    expect(resolved.status).toBe('ok');

    await runBootCrashRecovery({
      storage,
      workspaceId: 'ws_1',
      approvalGate,
    });

    expect((await storage.repos.approvals.getById(approval.id))?.status).toBe('approved');
    const pending = await storage.repos.approvals.list('ws_1', { status: 'pending' });
    expect(pending.filter((row) => row.category === 'code_dispatch')).toHaveLength(0);
  });

  it('recreates pending code_spawn_continue Approvals for Bot dispatch and Agent spawn pauses', async () => {
    const botPause = await approvalGate.createStandaloneApproval({
      workspaceId: 'ws_1',
      botId: 'bot_1',
      conversationId: 'conv_1',
      category: 'code_spawn_continue',
      title: 'Unattended dispatch pause reached (8/8)',
      payload: {
        kind: 'bot_dispatch',
        botId: 'bot_1',
        conversationId: 'conv_1',
        children: [{ title: 'Paused Bot Slice' }],
        unattendedDispatchCount: 8,
        codeSpawnPause: 8,
      },
    });
    const treePause = await approvalGate.createStandaloneApproval({
      workspaceId: 'ws_1',
      botId: null,
      codeSessionId: 'cs_parent',
      category: 'code_spawn_continue',
      title: 'Unattended spawn pause reached (8/8)',
      payload: {
        parentCodeSessionId: 'cs_parent',
        children: [{ title: 'Paused Child' }],
        unattendedSpawnCount: 8,
        codeSpawnPause: 8,
      },
    });

    await runBootCrashRecovery({
      storage,
      workspaceId: 'ws_1',
      approvalGate,
    });

    expect((await storage.repos.approvals.getById(botPause.id))?.status).toBe('expired');
    expect((await storage.repos.approvals.getById(treePause.id))?.status).toBe('expired');

    const pending = await storage.repos.approvals.list('ws_1', { status: 'pending' });
    const restored = pending.filter((row) => row.category === 'code_spawn_continue');
    expect(restored).toHaveLength(2);

    const restoredBot = restored.find((row) => row.payload.kind === 'bot_dispatch');
    expect(restoredBot?.title).toBe('Unattended dispatch pause reached (8/8)');
    expect(restoredBot?.botId).toBe('bot_1');
    expect(restoredBot?.conversationId).toBe('conv_1');
    expect(restoredBot?.payload.children).toEqual([{ title: 'Paused Bot Slice' }]);

    const restoredTree = restored.find((row) => row.codeSessionId === 'cs_parent');
    expect(restoredTree?.title).toBe('Unattended spawn pause reached (8/8)');
    expect(restoredTree?.payload.parentCodeSessionId).toBe('cs_parent');
    expect(restoredTree?.payload.children).toEqual([{ title: 'Paused Child' }]);
  });
});
