import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_APP_BASE_PROMPT } from '@singularity/contracts';
import type { StorageProvider } from '../repositories.js';
import { SQLITE_MIGRATIONS, configureSqlitePragmas, runSqliteMigrations } from './migrations.js';
import { createSqliteStorageProvider } from './provider.js';

describe('SqliteStorageProvider', () => {
  let storage: StorageProvider;
  const now = '2026-12-13T12:00:00.000Z';

  beforeEach(async () => {
    storage = createSqliteStorageProvider({ dbPath: ':memory:' });
    await storage.migrate();
  });

  afterEach(async () => {
    await storage.close();
  });

  it('persists workspaces, provider profiles, bots, conversations, and searches messages via FTS5', async () => {
    await storage.repos.workspaces.upsert({
      id: 'ws_1',
      name: 'Default Workspace',
      rootPath: '/tmp/singularity',
      baseSystemPrompt: DEFAULT_APP_BASE_PROMPT,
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
    });

    const ws = await storage.repos.workspaces.getDefault();
    expect(ws?.id).toBe('ws_1');

    await storage.repos.providerProfiles.upsert({
      id: 'prof_1',
      workspaceId: 'ws_1',
      driverId: 'agy',
      name: 'Antigravity Personal',
      commandOverride: null,
      args: ['acp', '--stdio'],
      defaultModel: null,
      envSecretRefs: {},
      capabilities: {
        supportsLoadSession: true,
        supportsSystemPrompt: 'append',
        supportsMcpStdio: true,
        supportsMcpHttp: false,
        supportsMultimodal: true,
        supportsModelSelection: true,
        supportsPermissionRequests: true,
      },
      authStatus: 'authenticated',
      createdAt: now,
      updatedAt: now,
    });

    await storage.repos.bots.upsert({
      id: 'bot_1',
      workspaceId: 'ws_1',
      slug: 'researcher',
      name: 'Researcher',
      description: 'Deep market and technical research',
      avatar: { kind: 'icon', value: 'search' },
      defaultProviderProfileId: 'prof_1',
      defaultModel: null,
      instructions: 'Cite primary sources.',
      overrideBasePrompt: false,
      autonomyPolicy: { mode: 'workspace_auto', rules: [] },
      isolationEnabled: true,
      mcpOverrides: {},
      skillOverrides: {},
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    const bot = await storage.repos.bots.getBySlug('ws_1', 'researcher');
    expect(bot?.name).toBe('Researcher');

    await storage.repos.conversations.upsert({
      id: 'conv_1',
      workspaceId: 'ws_1',
      kind: 'channel',
      title: 'launch',
      topic: 'Product launch coordination',
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: null,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    await storage.repos.messages.upsert({
      id: 'msg_1',
      workspaceId: 'ws_1',
      conversationId: 'conv_1',
      actor: { kind: 'bot', id: 'bot_1', displayName: 'Researcher' },
      turnId: 'turn_1',
      providerProfileId: 'prof_1',
      status: 'streaming',
      contentMd: 'Completed competitive pricing matrix for Singularity launch.',
      blocks: [],
      traceId: 'trace_1',
      hopCount: 0,
      parentDelegationId: null,
      createdAt: now,
      updatedAt: now,
    });

    const hits = await storage.repos.messages.search('ws_1', 'pricing');
    expect(hits).toHaveLength(1);
    expect(hits[0]?.messageId).toBe('msg_1');

    const interrupted = await storage.repos.messages.markInFlightInterrupted('ws_1');
    expect(interrupted).toBe(1);
    const updated = await storage.repos.messages.getById('msg_1');
    expect(updated?.status).toBe('interrupted');
  });

  it('supports direct chat lookup, chronological pagination, sessions, approvals, and audit logs', async () => {
    await storage.repos.workspaces.upsert({
      id: 'ws_1',
      name: 'Default Workspace',
      rootPath: '/tmp/singularity',
      baseSystemPrompt: DEFAULT_APP_BASE_PROMPT,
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
    });

    await storage.repos.providerProfiles.upsert({
      id: 'prof_1',
      workspaceId: 'ws_1',
      driverId: 'agy',
      name: 'Antigravity',
      commandOverride: null,
      args: ['acp', '--stdio'],
      defaultModel: null,
      envSecretRefs: {},
      capabilities: {
        supportsLoadSession: true,
        supportsSystemPrompt: 'append',
        supportsMcpStdio: true,
        supportsMcpHttp: false,
        supportsMultimodal: false,
        supportsModelSelection: false,
        supportsPermissionRequests: true,
      },
      authStatus: 'authenticated',
      createdAt: now,
      updatedAt: now,
    });

    await storage.repos.bots.upsert({
      id: 'bot_1',
      workspaceId: 'ws_1',
      slug: 'generalist',
      name: 'Generalist',
      description: 'Helpful teammate',
      avatar: { kind: 'icon', value: 'bot' },
      defaultProviderProfileId: 'prof_1',
      defaultModel: null,
      instructions: 'Be helpful.',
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
      id: 'dc_1',
      workspaceId: 'ws_1',
      kind: 'direct_chat',
      title: 'Generalist',
      topic: '',
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: 'bot_1',
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    const foundDc = await storage.repos.conversations.findDirectChat('ws_1', 'bot_1');
    expect(foundDc?.id).toBe('dc_1');

    // Insert 3 messages and verify limit returns latest 2 in chronological order
    for (let i = 1; i <= 3; i++) {
      const ts = `2026-12-13T12:00:0${i}.000Z`;
      await storage.repos.messages.upsert({
        id: `m_${i}`,
        workspaceId: 'ws_1',
        conversationId: 'dc_1',
        actor: { kind: 'human', id: 'local-owner' },
        turnId: null,
        providerProfileId: null,
        status: 'completed',
        contentMd: `Message ${i}`,
        blocks: [],
        traceId: null,
        hopCount: 0,
        parentDelegationId: null,
        createdAt: ts,
        updatedAt: ts,
      });
    }

    const latestTwo = await storage.repos.messages.listByConversation('dc_1', { limit: 2 });
    expect(latestTwo.map((m) => m.id)).toEqual(['m_2', 'm_3']);

    const older = await storage.repos.messages.listByConversation('dc_1', {
      limit: 2,
      beforeCreatedAt: '2026-12-13T12:00:02.000Z',
    });
    expect(older.map((m) => m.id)).toEqual(['m_1']);

    await storage.repos.sessions.upsert({
      id: 'sess_1',
      workspaceId: 'ws_1',
      botId: 'bot_1',
      contextType: 'direct_chat',
      contextId: 'dc_1',
      providerProfileId: 'prof_1',
      acpSessionId: 'acp_123',
      state: 'warm',
      lastActiveAt: now,
      createdAt: now,
    });
    const session = await storage.repos.sessions.getByKey('ws_1', 'bot_1', 'direct_chat', 'dc_1');
    expect(session?.acpSessionId).toBe('acp_123');

    await storage.repos.approvals.upsert({
      id: 'appr_1',
      workspaceId: 'ws_1',
      botId: 'bot_1',
      codeSessionId: null,
      conversationId: 'dc_1',
      messageId: 'm_3',
      routineRunId: null,
      category: 'shell',
      title: 'Run npm test',
      payload: { command: 'npm test' },
      status: 'pending',
      resolvedByActorId: null,
      resolutionNote: null,
      createdAt: now,
      resolvedAt: null,
    });

    const pending = await storage.repos.approvals.list('ws_1', { status: 'pending' });
    expect(pending).toHaveLength(1);

    await storage.repos.approvals.upsert({
      ...pending[0]!,
      status: 'approved',
      resolvedByActorId: 'local-owner',
      resolvedAt: now,
    });
    expect(await storage.repos.approvals.list('ws_1', { status: 'pending' })).toHaveLength(0);

    await storage.repos.auditLogs.append({
      id: 'aud_1',
      workspaceId: 'ws_1',
      actor: { kind: 'human', id: 'local-owner' },
      action: 'approval.approved',
      targetType: 'approval',
      targetId: 'appr_1',
      detail: { decision: 'approve_once' },
      createdAt: now,
    });
    const logs = await storage.repos.auditLogs.listRecent('ws_1');
    expect(logs).toHaveLength(1);
    expect(logs[0]?.action).toBe('approval.approved');
  });

  it('handles idempotent migrations, same-ms beforeId pagination, getByTurnId, and safe FTS5 search', async () => {
    // Calling migrate() again must be a safe no-op
    await storage.migrate();

    await storage.repos.workspaces.upsert({
      id: 'ws_1',
      name: 'WS',
      rootPath: '/tmp/ws',
      baseSystemPrompt: DEFAULT_APP_BASE_PROMPT,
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
    });

    await storage.repos.conversations.upsert({
      id: 'c_1',
      workspaceId: 'ws_1',
      kind: 'direct_chat',
      title: 'Bot',
      topic: '',
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: 'bot_1',
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    // Insert 4 messages with the EXACT same createdAt timestamp
    for (let i = 1; i <= 4; i++) {
      await storage.repos.messages.upsert({
        id: `same_ms_${i}`,
        workspaceId: 'ws_1',
        conversationId: 'c_1',
        actor: i % 2 === 1 ? { kind: 'human', id: 'u1' } : { kind: 'bot', id: 'bot_1' },
        turnId: i === 2 ? 'turn_alpha' : i === 4 ? 'turn_beta' : null,
        providerProfileId: null,
        status: 'completed',
        contentMd: i === 2 ? 'Initial hello-world draft' : `Msg ${i}`,
        blocks: [],
        traceId: null,
        hopCount: 0,
        parentDelegationId: null,
        createdAt: now,
        updatedAt: now,
      });
    }

    // Latest 2 preserve exact insertion order
    const page1 = await storage.repos.messages.listByConversation('c_1', { limit: 2 });
    expect(page1.map((m) => m.id)).toEqual(['same_ms_3', 'same_ms_4']);

    // beforeId paginates cleanly across identical timestamps without skipping
    const page2 = await storage.repos.messages.listByConversation('c_1', {
      limit: 2,
      beforeId: 'same_ms_3',
    });
    expect(page2.map((m) => m.id)).toEqual(['same_ms_1', 'same_ms_2']);

    // Unknown beforeId returns empty list
    expect(
      await storage.repos.messages.listByConversation('c_1', { beforeId: 'nonexistent' }),
    ).toEqual([]);

    // getByTurnId retrieves exact turn message
    const byTurn = await storage.repos.messages.getByTurnId('c_1', 'turn_alpha');
    expect(byTurn?.id).toBe('same_ms_2');
    expect(await storage.repos.messages.getByTurnId('c_1', 'missing')).toBeNull();

    // FTS5 search handles punctuation, quotes, operators, and blank input safely
    expect(await storage.repos.messages.search('ws_1', 'hello-world')).toHaveLength(1);
    expect(await storage.repos.messages.search('ws_1', '   ')).toEqual([]);
    expect(await storage.repos.messages.search('ws_1', 'foo:bar (baz) "qux" AND')).toEqual([]);

    // Updating contentMd refreshes FTS5 index via trigger
    await storage.repos.messages.upsert({
      ...byTurn!,
      contentMd: 'Updated singularity-protocol summary',
      updatedAt: '2026-12-13T12:01:00.000Z',
    });
    expect(await storage.repos.messages.search('ws_1', 'hello-world')).toEqual([]);
    expect(await storage.repos.messages.search('ws_1', 'singularity-protocol')).toHaveLength(1);
  });

  it('handles session handoff upsert by context key, approval filters, and concurrent/nested transactions', async () => {
    await storage.repos.workspaces.upsert({
      id: 'ws_1',
      name: 'WS',
      rootPath: '/tmp/ws',
      baseSystemPrompt: DEFAULT_APP_BASE_PROMPT,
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
    });

    await storage.repos.bots.upsert({
      id: 'bot_1',
      workspaceId: 'ws_1',
      slug: 'builder',
      name: 'Builder',
      description: '',
      avatar: { kind: 'icon', value: 'hammer' },
      defaultProviderProfileId: 'prof_1',
      defaultModel: null,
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

    // Initial session on prof_1
    const s1 = await storage.repos.sessions.upsert({
      id: 'sess_original',
      workspaceId: 'ws_1',
      botId: 'bot_1',
      contextType: 'direct_chat',
      contextId: 'dc_1',
      providerProfileId: 'prof_1',
      acpSessionId: 'acp_old',
      state: 'warm',
      lastActiveAt: now,
      createdAt: now,
    });
    expect(s1.id).toBe('sess_original');

    // Session handoff with a NEW id for the SAME context key must update cleanly
    const s2 = await storage.repos.sessions.upsert({
      id: 'sess_new_id',
      workspaceId: 'ws_1',
      botId: 'bot_1',
      contextType: 'direct_chat',
      contextId: 'dc_1',
      providerProfileId: 'prof_2',
      acpSessionId: 'acp_new',
      state: 'warm',
      lastActiveAt: '2026-12-13T12:05:00.000Z',
      createdAt: '2026-12-13T12:05:00.000Z',
    });
    expect(s2.id).toBe('sess_original');
    expect(s2.providerProfileId).toBe('prof_2');
    expect(s2.acpSessionId).toBe('acp_new');

    // Approval filtering by conversationId and botId
    await storage.repos.approvals.upsert({
      id: 'ap_1',
      workspaceId: 'ws_1',
      botId: 'bot_1',
      codeSessionId: null,
      conversationId: 'dc_1',
      messageId: null,
      routineRunId: null,
      category: 'shell',
      title: 'Cmd 1',
      payload: {},
      status: 'pending',
      resolvedByActorId: null,
      resolutionNote: null,
      createdAt: now,
      resolvedAt: null,
    });
    await storage.repos.approvals.upsert({
      id: 'ap_2',
      workspaceId: 'ws_1',
      botId: 'bot_2',
      codeSessionId: null,
      conversationId: 'dc_2',
      messageId: null,
      routineRunId: null,
      category: 'file_write',
      title: 'Cmd 2',
      payload: {},
      status: 'pending',
      resolvedByActorId: null,
      resolutionNote: null,
      createdAt: now,
      resolvedAt: null,
    });
    expect(
      await storage.repos.approvals.list('ws_1', { status: 'pending', conversationId: 'dc_1' }),
    ).toHaveLength(1);
    expect(await storage.repos.approvals.list('ws_1', { botId: 'bot_2' })).toHaveLength(1);

    // Direct chat lookup fallback via conversation_members
    await storage.repos.conversations.upsert({
      id: 'dc_member_only',
      workspaceId: 'ws_1',
      kind: 'direct_chat',
      title: 'Builder DC',
      topic: '',
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: null,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    await storage.repos.conversations.addMember({
      conversationId: 'dc_member_only',
      actorKind: 'bot',
      actorId: 'bot_1',
      role: 'member',
      joinedAt: now,
    });
    expect((await storage.repos.conversations.findDirectChat('ws_1', 'bot_1'))?.id).toBe(
      'dc_member_only',
    );

    // Nested transaction SAVEPOINT rollback preserves outer transaction
    await storage.transaction(async (repos) => {
      await repos.auditLogs.append({
        id: 'aud_outer',
        workspaceId: 'ws_1',
        actor: { kind: 'human', id: 'u1' },
        action: 'outer.ok',
        targetType: 'workspace',
        targetId: 'ws_1',
        detail: {},
        createdAt: now,
      });

      await expect(
        storage.transaction(async (innerRepos) => {
          await innerRepos.auditLogs.append({
            id: 'aud_inner_fail',
            workspaceId: 'ws_1',
            actor: { kind: 'human', id: 'u1' },
            action: 'inner.fail',
            targetType: 'workspace',
            targetId: 'ws_1',
            detail: {},
            createdAt: now,
          });
          throw new Error('inner boom');
        }),
      ).rejects.toThrow('inner boom');
    });

    const afterNested = await storage.repos.auditLogs.listRecent('ws_1');
    expect(afterNested.map((a) => a.id)).toEqual(['aud_outer']);

    // Concurrent async transactions serialize cleanly without SQLite transaction collision
    await Promise.all([
      storage.transaction(async (repos) => {
        await new Promise((r) => setTimeout(r, 10));
        await repos.auditLogs.append({
          id: 'aud_conc_1',
          workspaceId: 'ws_1',
          actor: { kind: 'human', id: 'u1' },
          action: 'conc.1',
          targetType: 'workspace',
          targetId: 'ws_1',
          detail: {},
          createdAt: now,
        });
      }),
      storage.transaction(async (repos) => {
        await new Promise((r) => setTimeout(r, 5));
        await repos.auditLogs.append({
          id: 'aud_conc_2',
          workspaceId: 'ws_1',
          actor: { kind: 'human', id: 'u1' },
          action: 'conc.2',
          targetType: 'workspace',
          targetId: 'ws_1',
          detail: {},
          createdAt: now,
        });
      }),
    ]);

    const afterConc = await storage.repos.auditLogs.listRecent('ws_1');
    expect(afterConc.map((a) => a.id).sort()).toEqual(['aud_conc_1', 'aud_conc_2', 'aud_outer']);
  });

  it('supports plugin and MCP server repository lookup and bulk plugin cleanup helpers', async () => {
    await storage.repos.workspaces.upsert({
      id: 'ws_1',
      name: 'WS',
      rootPath: '/tmp/ws',
      baseSystemPrompt: DEFAULT_APP_BASE_PROMPT,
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
    });

    const plugin = await storage.repos.plugins.upsertPlugin({
      id: 'plg_1',
      workspaceId: 'ws_1',
      pluginId: 'acme.github',
      sourceKind: 'local',
      sourceUri: '/tmp/github',
      version: '1.0.0',
      enabled: true,
      manifest: {
        id: 'acme.github',
        name: 'GitHub',
        version: '1.0.0',
        description: 'GitHub plugin',
        secrets: [],
        contributes: { mcpServers: [], skills: [], hooks: [], drivers: [], connectors: [] },
      },
      installPath: '/tmp/github',
      installedAt: now,
    });

    expect((await storage.repos.plugins.getPluginById('plg_1'))?.pluginId).toBe('acme.github');
    expect((await storage.repos.plugins.getPluginByPluginId('ws_1', 'acme.github'))?.id).toBe(
      plugin.id,
    );

    await storage.repos.plugins.upsertMcpServer({
      id: 'mcp_plugin_1',
      workspaceId: 'ws_1',
      pluginId: 'acme.github',
      name: 'GitHub MCP',
      config: {
        id: 'github',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@mcp/github'],
        env: {},
      },
      enabled: true,
      lastHealth: null,
      createdAt: now,
      updatedAt: now,
    });
    await storage.repos.plugins.upsertMcpServer({
      id: 'mcp_standalone_1',
      workspaceId: 'ws_1',
      pluginId: null,
      name: 'Standalone MCP',
      config: {
        id: 'standalone',
        transport: 'http',
        url: 'http://127.0.0.1:9999/mcp',
        headers: {},
      },
      enabled: true,
      lastHealth: { ok: true, checkedAt: now, latencyMs: 12, toolCount: 3 },
      createdAt: now,
      updatedAt: now,
    });

    expect(
      (await storage.repos.plugins.getMcpServerById('mcp_standalone_1'))?.lastHealth?.toolCount,
    ).toBe(3);

    await storage.repos.plugins.deleteMcpServersByPluginId('ws_1', 'acme.github');
    const remaining = await storage.repos.plugins.listMcpServers('ws_1');
    expect(remaining.map((s) => s.id)).toEqual(['mcp_standalone_1']);
  });

  it('persists Routines, RoutineRuns, Services, and boot recovery helpers', async () => {
    await storage.repos.workspaces.upsert({
      id: 'ws_1',
      name: 'Default',
      rootPath: '/tmp/ws',
      baseSystemPrompt: DEFAULT_APP_BASE_PROMPT,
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
    });

    const routine = await storage.repos.routines.upsert({
      id: 'rtn_1',
      workspaceId: 'ws_1',
      name: 'RSS Digest',
      enabled: true,
      trigger: {
        kind: 'cron',
        expression: '*/5 * * * *',
        timezone: 'UTC',
        overlapPolicy: 'cancel_previous',
      },
      preCheck: {
        runtime: 'node',
        scriptPath: 'shared/check.mjs',
        timeoutMs: 10_000,
      },
      target: {
        kind: 'bot',
        botId: 'bot_1',
        destination: { kind: 'channel', id: 'conv_1' },
        promptTemplate: 'Summarize {{payload}}',
      },
      overlapPolicy: 'cancel_previous',
      retryPolicy: { maxRetries: 2, backoffBaseMs: 500, maxBackoffMs: 5_000 },
      unattendedApprovalMode: 'scoped_allowlist',
      approvalTimeoutMs: 30_000,
      scopedAllowlist: [
        {
          id: 'rule_1',
          effect: 'allow',
          category: 'path_glob',
          pattern: 'shared/digests/*',
        },
      ],
      lastRunAt: null,
      nextRunAt: '2026-12-13T12:05:00.000Z',
      createdAt: now,
      updatedAt: now,
    });

    const loadedRoutine = await storage.repos.routines.getById(routine.id);
    expect(loadedRoutine?.overlapPolicy).toBe('cancel_previous');
    expect(loadedRoutine?.retryPolicy.maxRetries).toBe(2);
    expect(loadedRoutine?.scopedAllowlist).toHaveLength(1);

    await storage.repos.routines.upsertRun({
      id: 'run_1',
      workspaceId: 'ws_1',
      routineId: routine.id,
      status: 'skipped',
      triggerPayload: { source: 'cron' },
      preCheckOutput: {
        wake: false,
        exitCode: 0,
        stdout: '{"wake":false}',
        stderr: '',
        durationMs: 15,
        timedOut: false,
      },
      resultConversationId: null,
      resultMessageId: null,
      error: null,
      attempt: 1,
      durationMs: 15,
      startedAt: now,
      finishedAt: now,
    });

    await storage.repos.routines.upsertRun({
      id: 'run_2',
      workspaceId: 'ws_1',
      routineId: routine.id,
      status: 'running',
      resultConversationId: null,
      resultMessageId: null,
      error: null,
      attempt: 1,
      durationMs: null,
      startedAt: now,
      finishedAt: null,
    });

    const runs = await storage.repos.routines.listRuns(routine.id);
    expect(runs.map((r) => r.id)).toEqual(['run_2', 'run_1']);
    expect((await storage.repos.routines.getRunById('run_1'))?.preCheckOutput?.wake).toBe(false);

    const interrupted = await storage.repos.routines.markRunningRunsInterrupted('ws_1');
    expect(interrupted).toBe(1);
    expect((await storage.repos.routines.getRunById('run_2'))?.status).toBe('interrupted');

    await storage.repos.routines.delete(routine.id);
    expect(await storage.repos.routines.getById(routine.id)).toBeNull();
    expect(await storage.repos.routines.listRuns(routine.id)).toEqual([]);

    const svc = await storage.repos.services.upsert({
      id: 'svc_1',
      workspaceId: 'ws_1',
      slug: 'rss-watcher',
      name: 'RSS Watcher',
      description: 'Polls feeds',
      runtime: 'python',
      manifestPath: 'services/rss-watcher/service.json',
      autostart: true,
      assignedPort: 43100,
      desiredState: 'running',
      runtimeStatus: 'running',
      pid: 12345,
      lastHealthAt: now,
      restartCount: 2,
      lastError: null,
      createdBy: { kind: 'human', id: 'user_1' },
      createdAt: now,
      updatedAt: now,
    });

    const bySlug = await storage.repos.services.getBySlug('ws_1', 'rss-watcher');
    expect(bySlug?.id).toBe(svc.id);
    expect(bySlug?.runtime).toBe('python');
    expect(bySlug?.restartCount).toBe(2);

    const resetCount = await storage.repos.services.resetRuntimeStatusesOnBoot('ws_1');
    expect(resetCount).toBe(1);
    const afterBoot = await storage.repos.services.getById(svc.id);
    expect(afterBoot?.runtimeStatus).toBe('stopped');
    expect(afterBoot?.pid).toBeNull();
  });

  it('supports FTS5 prefix search, enriched snippets, archived exclusion, punctuation safety, and turnId conflict updates', async () => {
    await storage.repos.workspaces.upsert({
      id: 'ws_1',
      name: 'Search WS',
      rootPath: '/tmp/ws',
      baseSystemPrompt: DEFAULT_APP_BASE_PROMPT,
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
    });

    await storage.repos.conversations.upsert({
      id: 'conv_active',
      workspaceId: 'ws_1',
      kind: 'channel',
      title: 'launch',
      topic: 'Launch prep',
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: null,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    await storage.repos.conversations.upsert({
      id: 'conv_archived',
      workspaceId: 'ws_1',
      kind: 'channel',
      title: 'old-launch',
      topic: '',
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: null,
      archivedAt: now,
      createdAt: now,
      updatedAt: now,
    });

    await storage.repos.messages.upsert({
      id: 'msg_active',
      workspaceId: 'ws_1',
      conversationId: 'conv_active',
      actor: { kind: 'bot', id: 'bot_1', displayName: 'Researcher' },
      turnId: 'turn_initial',
      providerProfileId: 'prof_1',
      status: 'interrupted',
      contentMd: 'Reviewed competitor pricing tiers and Enterprise discounts.',
      blocks: [],
      traceId: null,
      hopCount: 0,
      parentDelegationId: null,
      createdAt: now,
      updatedAt: now,
    });

    await storage.repos.messages.upsert({
      id: 'msg_archived',
      workspaceId: 'ws_1',
      conversationId: 'conv_archived',
      actor: { kind: 'human', id: 'local-owner' },
      turnId: null,
      providerProfileId: null,
      status: 'completed',
      contentMd: 'Archived competitor pricing sheet.',
      blocks: [],
      traceId: null,
      hopCount: 0,
      parentDelegationId: null,
      createdAt: now,
      updatedAt: now,
    });

    // Prefix search matches 'pricing' with enriched conversation/actor metadata & [[...]] snippet
    const hits = await storage.repos.messages.search('ws_1', 'pricin');
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      messageId: 'msg_active',
      conversationId: 'conv_active',
      conversationTitle: 'launch',
      conversationKind: 'channel',
      actor: { kind: 'bot', id: 'bot_1', displayName: 'Researcher' },
    });
    expect(hits[0]!.snippet).toContain('[[pricing]]');

    // Punctuation-only queries return [] cleanly without FTS5 syntax errors
    expect(await storage.repos.messages.search('ws_1', '""')).toEqual([]);
    expect(await storage.repos.messages.search('ws_1', '--- *** ()')).toEqual([]);

    // Upserting an existing message with a new turnId updates turnId in SQLite (resume/retry flow)
    await storage.repos.messages.upsert({
      id: 'msg_active',
      workspaceId: 'ws_1',
      conversationId: 'conv_active',
      actor: { kind: 'bot', id: 'bot_1', displayName: 'Researcher' },
      turnId: 'turn_resumed_2',
      providerProfileId: 'prof_2',
      status: 'completed',
      contentMd: 'Reviewed competitor pricing tiers and Enterprise discounts. Done.',
      blocks: [],
      traceId: null,
      hopCount: 0,
      parentDelegationId: null,
      createdAt: now,
      updatedAt: '2026-12-13T12:05:00.000Z',
    });

    const reloaded = await storage.repos.messages.getByTurnId('conv_active', 'turn_resumed_2');
    expect(reloaded?.id).toBe('msg_active');
    expect(reloaded?.providerProfileId).toBe('prof_2');
    expect(await storage.repos.messages.getByTurnId('conv_active', 'turn_initial')).toBeNull();
  });

  it('persists conversation model and effort selection across reloads', async () => {
    await storage.repos.workspaces.upsert({
      id: 'ws_model',
      name: 'Model Workspace',
      rootPath: '/tmp/singularity-model',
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
    });

    await storage.repos.conversations.upsert({
      id: 'conv_model',
      workspaceId: 'ws_model',
      kind: 'direct_chat',
      title: 'Builder',
      topic: '',
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: null,
      selectedProviderProfileId: 'prof_1',
      selectedModelId: 'grok-4',
      selectedReasoningLevel: 'high',
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    const loaded = await storage.repos.conversations.getById('conv_model');
    expect(loaded?.selectedProviderProfileId).toBe('prof_1');
    expect(loaded?.selectedModelId).toBe('grok-4');
    expect(loaded?.selectedReasoningLevel).toBe('high');

    await storage.repos.conversations.upsert({
      ...loaded!,
      title: 'Builder renamed',
      updatedAt: now,
    });
    const renamed = await storage.repos.conversations.getById('conv_model');
    expect(renamed?.title).toBe('Builder renamed');
    expect(renamed?.selectedModelId).toBe('grok-4');
    expect(renamed?.selectedReasoningLevel).toBe('high');
  });

  it('upgrades a v5 database to v6 without losing workspaces, bots, sessions, or approvals', () => {
    const rawDb = new Database(':memory:');
    configureSqlitePragmas(rawDb);
    try {
      // Apply only migrations v1..v5
      rawDb.exec(`
        CREATE TABLE _singularity_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TEXT NOT NULL
        );
      `);
      for (const m of SQLITE_MIGRATIONS.filter((x) => x.version <= 5)) {
        rawDb.exec(m.sql);
        rawDb
          .prepare(
            'INSERT INTO _singularity_migrations (version, name, applied_at) VALUES (?, ?, ?)',
          )
          .run(m.version, m.name, now);
      }

      // Seed pre-existing v5 rows
      rawDb
        .prepare(
          `INSERT INTO workspaces (id, name, root_path, base_system_prompt, max_autonomous_hops, isolation_global_enabled, settings_json, initialized, created_at, updated_at)
           VALUES ('ws_v5', 'V5 WS', '/tmp/v5', '', 6, 1, '{}', 1, ?, ?)`,
        )
        .run(now, now);
      rawDb
        .prepare(
          `INSERT INTO provider_profiles (id, workspace_id, driver_id, name, command_override, args_json, default_model, env_secret_refs_json, capabilities_json, auth_status, created_at, updated_at)
           VALUES ('prof_v5', 'ws_v5', 'claude', 'Claude', NULL, '[]', NULL, '{}', '{}', 'authenticated', ?, ?)`,
        )
        .run(now, now);
      rawDb
        .prepare(
          `INSERT INTO bots (id, workspace_id, slug, name, description, avatar_json, default_provider_profile_id, default_model, instructions, override_base_prompt, autonomy_policy_json, isolation_enabled, mcp_overrides_json, skill_overrides_json, archived_at, created_at, updated_at)
           VALUES ('bot_v5', 'ws_v5', 'helper', 'Helper', '', '{"kind":"icon","value":"bot"}', 'prof_v5', NULL, '', 0, '{}', 1, '{}', '{}', NULL, ?, ?)`,
        )
        .run(now, now);
      rawDb
        .prepare(
          `INSERT INTO sessions (id, workspace_id, bot_id, context_type, context_id, provider_profile_id, acp_session_id, state, last_active_at, created_at)
           VALUES ('sess_v5', 'ws_v5', 'bot_v5', 'direct_chat', 'dc_v5', 'prof_v5', 'acp_v5', 'warm', ?, ?)`,
        )
        .run(now, now);
      rawDb
        .prepare(
          `INSERT INTO approvals (id, workspace_id, bot_id, conversation_id, message_id, routine_run_id, category, title, payload_json, status, resolved_by_actor_id, resolution_note, created_at, resolved_at)
           VALUES ('appr_v5', 'ws_v5', 'bot_v5', 'dc_v5', NULL, NULL, 'shell', 'Old approval', '{}', 'pending', NULL, NULL, ?, NULL)`,
        )
        .run(now);

      // Run v6 migration
      runSqliteMigrations(rawDb);

      // Verify migration recorded and all v5 rows preserved
      const versions = rawDb
        .prepare('SELECT version FROM _singularity_migrations ORDER BY version')
        .all() as { version: number }[];
      expect(versions.map((v) => v.version)).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19,
      ]);

      const sess = rawDb
        .prepare('SELECT id, bot_id, acp_session_id FROM sessions WHERE id = ?')
        .get('sess_v5') as { id: string; bot_id: string; acp_session_id: string };
      expect(sess).toEqual({ id: 'sess_v5', bot_id: 'bot_v5', acp_session_id: 'acp_v5' });

      const appr = rawDb
        .prepare('SELECT id, bot_id, code_session_id, title FROM approvals WHERE id = ?')
        .get('appr_v5') as {
        id: string;
        bot_id: string;
        code_session_id: string | null;
        title: string;
      };
      expect(appr).toEqual({
        id: 'appr_v5',
        bot_id: 'bot_v5',
        code_session_id: null,
        title: 'Old approval',
      });

      // Verify partial unique indexes exist
      const idxNames = (
        rawDb
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('uq_sessions_code_session', 'uq_code_session_mounts_single_writer', 'idx_approvals_code_session', 'idx_approvals_conversation', 'idx_code_messages_session_created', 'idx_code_sessions_workspace_status')",
          )
          .all() as { name: string }[]
      ).map((r) => r.name);
      expect(idxNames.sort()).toEqual([
        'idx_approvals_code_session',
        'idx_approvals_conversation',
        'idx_code_messages_session_created',
        'idx_code_sessions_workspace_status',
        'uq_code_session_mounts_single_writer',
        'uq_sessions_code_session',
      ]);

      // Verify sessions accepts NULL bot_id and enforces uq_sessions_code_session
      rawDb
        .prepare(
          `INSERT INTO sessions (id, workspace_id, bot_id, context_type, context_id, provider_profile_id, acp_session_id, state, last_active_at, created_at)
           VALUES ('sess_cs_1', 'ws_v5', NULL, 'code_session', 'cs_1', 'prof_v5', NULL, 'warm', ?, ?)`,
        )
        .run(now, now);
      expect(() =>
        rawDb
          .prepare(
            `INSERT INTO sessions (id, workspace_id, bot_id, context_type, context_id, provider_profile_id, acp_session_id, state, last_active_at, created_at)
             VALUES ('sess_cs_dup', 'ws_v5', NULL, 'code_session', 'cs_1', 'prof_v5', NULL, 'warm', ?, ?)`,
          )
          .run(now, now),
      ).toThrow();
    } finally {
      rawDb.close();
    }
  });

  it('supports Phase 6 projects, worktrees, code sessions, single-writer locks, nullable botId sessions/approvals, and code message pagination', async () => {
    await storage.repos.workspaces.upsert({
      id: 'ws_1',
      name: 'Code WS',
      rootPath: '/tmp/singularity',
      baseSystemPrompt: DEFAULT_APP_BASE_PROMPT,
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
    });

    await storage.repos.providerProfiles.upsert({
      id: 'prof_1',
      workspaceId: 'ws_1',
      driverId: 'claude',
      name: 'Claude',
      commandOverride: null,
      args: [],
      defaultModel: null,
      envSecretRefs: {},
      capabilities: {
        supportsLoadSession: true,
        supportsSystemPrompt: 'append',
        supportsMcpStdio: true,
        supportsMcpHttp: false,
        supportsMultimodal: false,
        supportsModelSelection: true,
        supportsCodeMode: true,
        supportsPermissionRequests: true,
      },
      authStatus: 'authenticated',
      createdAt: now,
      updatedAt: now,
    });

    await storage.repos.bots.upsert({
      id: 'bot_1',
      workspaceId: 'ws_1',
      slug: 'coder',
      name: 'Coder',
      description: '',
      avatar: { kind: 'icon', value: 'code' },
      defaultProviderProfileId: 'prof_1',
      defaultModel: null,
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

    // Project + Worktrees
    const proj = await storage.repos.projects.upsert({
      id: 'proj_1',
      workspaceId: 'ws_1',
      name: 'singularity',
      rootPath: '/repos/singularity',
      primaryWorktreeId: null,
      defaultBranch: 'main',
      createdAt: now,
    });
    const wt1 = await storage.repos.worktrees.upsert({
      id: 'wt_1',
      workspaceId: 'ws_1',
      projectId: proj.id,
      origin: 'mounted',
      path: '/repos/singularity',
      branch: 'main',
      createdByCodeSessionId: null,
      createdAt: now,
    });
    await storage.repos.projects.upsert({ ...proj, primaryWorktreeId: wt1.id });
    expect(
      (await storage.repos.projects.getByRootPath('ws_1', '/repos/singularity'))?.primaryWorktreeId,
    ).toBe('wt_1');
    expect((await storage.repos.worktrees.getByPath('ws_1', '/repos/singularity'))?.id).toBe(
      'wt_1',
    );
    expect(await storage.repos.worktrees.listByProject('proj_1')).toHaveLength(1);
    expect(await storage.repos.worktrees.listByWorkspace('ws_1')).toHaveLength(1);

    // Code Sessions with Phase 7 seams
    const cs1 = await storage.repos.codeSessions.upsert({
      id: 'cs_1',
      workspaceId: 'ws_1',
      parentCodeSessionId: null,
      title: 'Fix auth',
      slug: 'fix-auth',
      lifecycle: 'collaborative',
      providerProfileId: 'prof_1',
      model: 'claude-sonnet-4',
      effort: 'high',
      autonomyPolicy: 'code_default',
      codeMode: 'off',
      status: 'active',
      briefJson: null,
      linkedConversationId: null,
      linkedBotId: 'bot_1',
      implementationStartedAt: '2026-12-13T12:03:00.000Z',
      implementationCodeSessionId: 'cs_1',
      createdAt: now,
      updatedAt: '2026-12-13T12:01:00.000Z',
    });
    const cs2 = await storage.repos.codeSessions.upsert({
      id: 'cs_2',
      workspaceId: 'ws_1',
      parentCodeSessionId: null,
      title: 'Add tests',
      slug: 'add-tests',
      lifecycle: 'collaborative',
      providerProfileId: 'prof_1',
      model: null,
      effort: null,
      autonomyPolicy: 'code_default',
      codeMode: 'unsupported',
      status: 'archived',
      briefJson: null,
      linkedConversationId: null,
      linkedBotId: null,
      createdAt: now,
      updatedAt: '2026-12-13T12:02:00.000Z',
    });

    const loadedCs1 = await storage.repos.codeSessions.getById('cs_1');
    expect(loadedCs1).toMatchObject({
      parentCodeSessionId: null,
      lifecycle: 'collaborative',
      briefJson: null,
      linkedBotId: 'bot_1',
      model: 'claude-sonnet-4',
      effort: 'high',
      approvalRules: [],
      implementationStartedAt: '2026-12-13T12:03:00.000Z',
      implementationCodeSessionId: 'cs_1',
    });

    await storage.repos.codeSessions.setApprovalRules('cs_1', [
      {
        id: 'rule_cs_1',
        effect: 'allow',
        category: 'shell_prefix',
        pattern: 'pnpm',
      },
    ]);
    expect((await storage.repos.codeSessions.getById('cs_1'))?.approvalRules).toEqual([
      {
        id: 'rule_cs_1',
        effect: 'allow',
        category: 'shell_prefix',
        pattern: 'pnpm',
      },
    ]);
    await storage.repos.codeSessions.upsert({
      ...loadedCs1!,
      approvalRules: [],
      title: 'Fix auth',
      updatedAt: '2026-12-13T12:03:00.000Z',
    });
    expect((await storage.repos.codeSessions.getById('cs_1'))?.approvalRules).toEqual([
      {
        id: 'rule_cs_1',
        effect: 'allow',
        category: 'shell_prefix',
        pattern: 'pnpm',
      },
    ]);

    // Multiple reader mounts on the same worktree are allowed
    await storage.repos.codeSessions.upsertMount({
      workspaceId: 'ws_1',
      codeSessionId: cs1.id,
      worktreeId: wt1.id,
      role: 'reader',
      mountedAt: now,
    });
    await storage.repos.codeSessions.upsertMount({
      workspaceId: 'ws_1',
      codeSessionId: cs2.id,
      worktreeId: wt1.id,
      role: 'reader',
      mountedAt: now,
    });
    expect(await storage.repos.codeSessions.listMountsByWorktree(wt1.id)).toHaveLength(2);
    expect(await storage.repos.codeSessions.listMountsByWorkspace('ws_1')).toHaveLength(2);

    // Filter list by status, projectId, and linkedBotId
    expect(await storage.repos.codeSessions.list('ws_1', { status: 'active' })).toHaveLength(1);
    expect(await storage.repos.codeSessions.list('ws_1', { status: 'archived' })).toHaveLength(1);
    expect(
      await storage.repos.codeSessions.list('ws_1', { status: 'all', projectId: 'proj_1' }),
    ).toHaveLength(2);
    expect(await storage.repos.codeSessions.list('ws_1', { linkedBotId: 'bot_1' })).toHaveLength(1);

    // claimWriterLocks acquires atomically and blocks a second writer with structured conflict
    const claim1 = await storage.repos.codeSessions.claimWriterLocks(cs1.id, [wt1.id]);
    expect(claim1).toEqual({ ok: true });
    // Re-claiming own lock succeeds
    expect(await storage.repos.codeSessions.claimWriterLocks(cs1.id, [wt1.id])).toEqual({
      ok: true,
    });

    const claim2 = await storage.repos.codeSessions.claimWriterLocks(cs2.id, [wt1.id]);
    expect(claim2).toEqual({
      ok: false,
      conflict: {
        worktreeId: wt1.id,
        lockedByCodeSessionId: cs1.id,
        lockedByTitle: 'Fix auth',
      },
    });

    // Direct upsertMount with second writer hits SQLite partial unique index constraint
    await expect(
      storage.repos.codeSessions.upsertMount({
        workspaceId: 'ws_1',
        codeSessionId: cs2.id,
        worktreeId: wt1.id,
        role: 'writer',
        mountedAt: now,
      }),
    ).rejects.toThrow(/UNIQUE constraint failed/);

    // releaseWriterLocks releases cs1 back to reader so cs2 can acquire
    expect(await storage.repos.codeSessions.releaseWriterLocks(cs1.id)).toBe(1);
    expect(await storage.repos.codeSessions.claimWriterLocks(cs2.id, [wt1.id])).toEqual({
      ok: true,
    });

    // releaseAllWriterLocks resets workspace writers (crash recovery)
    expect(await storage.repos.codeSessions.releaseAllWriterLocks('ws_1')).toBe(1);
    expect(
      (await storage.repos.codeSessions.listMounts(cs2.id)).every((m) => m.role === 'reader'),
    ).toBe(true);

    // Sessions with botId: null round-trip and upsert by key
    const s1 = await storage.repos.sessions.upsert({
      id: 'sess_code_1',
      workspaceId: 'ws_1',
      botId: null,
      contextType: 'code_session',
      contextId: cs1.id,
      providerProfileId: 'prof_1',
      acpSessionId: 'acp_code_1',
      state: 'warm',
      lastActiveAt: now,
      createdAt: now,
    });
    expect(s1.botId).toBeNull();
    const sFound = await storage.repos.sessions.getByKey('ws_1', null, 'code_session', cs1.id);
    expect(sFound?.acpSessionId).toBe('acp_code_1');

    // Handoff upsert with different id for same null-botId key updates in place
    const sUpdated = await storage.repos.sessions.upsert({
      id: 'sess_code_new_id',
      workspaceId: 'ws_1',
      botId: null,
      contextType: 'code_session',
      contextId: cs1.id,
      providerProfileId: 'prof_2',
      acpSessionId: 'acp_code_2',
      state: 'warm',
      lastActiveAt: '2026-12-13T12:05:00.000Z',
      createdAt: '2026-12-13T12:05:00.000Z',
    });
    expect(sUpdated.id).toBe('sess_code_1');
    expect(sUpdated.providerProfileId).toBe('prof_2');

    // markCodeSessionsParked parks only code_session warm rows
    await storage.repos.sessions.upsert({
      id: 'sess_bot_warm',
      workspaceId: 'ws_1',
      botId: 'bot_1',
      contextType: 'direct_chat',
      contextId: 'dc_1',
      providerProfileId: 'prof_1',
      acpSessionId: 'acp_bot',
      state: 'warm',
      lastActiveAt: now,
      createdAt: now,
    });
    expect(await storage.repos.sessions.markCodeSessionsParked('ws_1')).toBe(1);
    expect(
      (await storage.repos.sessions.getByKey('ws_1', null, 'code_session', cs1.id))?.state,
    ).toBe('parked');
    expect(
      (await storage.repos.sessions.getByKey('ws_1', 'bot_1', 'direct_chat', 'dc_1'))?.state,
    ).toBe('warm');

    // Code messages: Phase 7 seam, pagination with hasMore, getByTurnId, markInFlightInterrupted
    for (let i = 1; i <= 4; i++) {
      await storage.repos.codeMessages.upsert({
        id: `cmsg_${i}`,
        workspaceId: 'ws_1',
        codeSessionId: cs1.id,
        counterpartCodeSessionId: null,
        authorKind: i % 2 === 1 ? 'human' : 'provider',
        authorId: i % 2 === 1 ? 'local-owner' : null,
        turnId: i === 4 ? 'turn_live' : `turn_${i}`,
        status: i === 4 ? 'streaming' : 'completed',
        contentMd: `Msg ${i}`,
        blocks: i === 2 ? [{ kind: 'thought', text: 'thinking' }] : [],
        createdAt: now,
      });
    }

    const page1 = await storage.repos.codeMessages.listByCodeSession(cs1.id, { limit: 2 });
    expect(page1.hasMore).toBe(true);
    expect(page1.messages.map((m) => m.id)).toEqual(['cmsg_3', 'cmsg_4']);
    expect(page1.messages[0]?.counterpartCodeSessionId).toBeNull();

    const page2 = await storage.repos.codeMessages.listByCodeSession(cs1.id, {
      limit: 2,
      beforeId: 'cmsg_3',
    });
    expect(page2.hasMore).toBe(false);
    expect(page2.messages.map((m) => m.id)).toEqual(['cmsg_1', 'cmsg_2']);
    expect(page2.messages[1]?.blocks).toEqual([{ kind: 'thought', text: 'thinking' }]);

    expect((await storage.repos.codeMessages.getByTurnId(cs1.id, 'turn_live'))?.id).toBe('cmsg_4');
    expect(await storage.repos.codeMessages.markInFlightInterrupted('ws_1')).toBe(1);
    expect((await storage.repos.codeMessages.getById('cmsg_4'))?.status).toBe('interrupted');
    await storage.repos.codeMessages.updateStatus('cmsg_4', 'completed');
    expect((await storage.repos.codeMessages.getById('cmsg_4'))?.status).toBe('completed');

    // Approvals: nullable botId, codeSessionId filtering, expirePendingByCodeSessions, cascade delete
    await storage.repos.approvals.upsert({
      id: 'appr_cs_pending',
      workspaceId: 'ws_1',
      botId: null,
      codeSessionId: cs1.id,
      conversationId: null,
      messageId: null,
      routineRunId: null,
      category: 'shell',
      title: 'Run pnpm test',
      payload: { command: 'pnpm test' },
      status: 'pending',
      resolvedByActorId: null,
      resolutionNote: null,
      createdAt: now,
      resolvedAt: null,
    });
    await storage.repos.approvals.upsert({
      id: 'appr_bot_pending',
      workspaceId: 'ws_1',
      botId: 'bot_1',
      codeSessionId: null,
      conversationId: 'dc_1',
      messageId: null,
      routineRunId: null,
      category: 'shell',
      title: 'Bot cmd',
      payload: {},
      status: 'pending',
      resolvedByActorId: null,
      resolutionNote: null,
      createdAt: now,
      resolvedAt: null,
    });

    expect(
      await storage.repos.approvals.list('ws_1', { status: 'pending', codeSessionId: cs1.id }),
    ).toHaveLength(1);
    expect(await storage.repos.approvals.expirePendingByCodeSessions('ws_1')).toBe(1);
    expect((await storage.repos.approvals.getById('appr_cs_pending'))?.status).toBe('expired');
    expect((await storage.repos.approvals.getById('appr_bot_pending'))?.status).toBe('pending');

    // Deleting code session cascades to its approvals, mounts, and messages
    await storage.repos.codeSessions.delete(cs1.id);
    expect(await storage.repos.approvals.getById('appr_cs_pending')).toBeNull();
    expect(await storage.repos.codeSessions.listMounts(cs1.id)).toEqual([]);
    expect((await storage.repos.codeMessages.listByCodeSession(cs1.id)).messages).toEqual([]);
  });

  it('persists user_layer_items with unique (workspace_id, item_key) and zero secret columns', async () => {
    await storage.repos.workspaces.upsert({
      id: 'ws_ul',
      name: 'User Layer WS',
      rootPath: '/tmp/ws_ul',
      baseSystemPrompt: DEFAULT_APP_BASE_PROMPT,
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
    });

    const digest1 = '1'.repeat(64);
    const digest2 = '2'.repeat(64);

    await storage.repos.plugins.upsertUserLayerItem({
      id: 'uli_1',
      workspaceId: 'ws_ul',
      itemKey: 'mcp:github',
      kind: 'mcp',
      enabled: true,
      approvedDigest: digest1,
      approvedAt: now,
      updatedAt: now,
    });

    // Upsert with same (workspaceId, itemKey) updates in place rather than duplicating
    await storage.repos.plugins.upsertUserLayerItem({
      id: 'uli_2',
      workspaceId: 'ws_ul',
      itemKey: 'mcp:github',
      kind: 'mcp',
      enabled: false,
      approvedDigest: digest2,
      approvedAt: now,
      updatedAt: now,
    });

    const list = await storage.repos.plugins.listUserLayerItems('ws_ul');
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      workspaceId: 'ws_ul',
      itemKey: 'mcp:github',
      kind: 'mcp',
      enabled: false,
      approvedDigest: digest2,
    });
    expect(Object.keys(list[0]!).sort()).toEqual([
      'approvedAt',
      'approvedDigest',
      'enabled',
      'id',
      'itemKey',
      'kind',
      'updatedAt',
      'workspaceId',
    ]);

    const fetched = await storage.repos.plugins.getUserLayerItem('ws_ul', 'mcp:github');
    expect(fetched?.approvedDigest).toBe(digest2);

    await storage.repos.plugins.deleteUserLayerItem('ws_ul', 'mcp:github');
    expect(await storage.repos.plugins.getUserLayerItem('ws_ul', 'mcp:github')).toBeNull();
  });

  it('upgrades v7 database to v8 without data loss and enforces PR binding uniqueness, pins, sticky unbinds, and cascade delete', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'singularity-v7-v8-'));
    const dbPath = path.join(tmpDir, 'test.db');
    try {
      const raw = new Database(dbPath);
      configureSqlitePragmas(raw);
      raw.exec(`
        CREATE TABLE _singularity_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TEXT NOT NULL
        );
      `);
      for (const m of SQLITE_MIGRATIONS.filter((x) => x.version <= 7)) {
        raw.exec(m.sql);
        raw
          .prepare(
            'INSERT INTO _singularity_migrations (version, name, applied_at) VALUES (?, ?, ?)',
          )
          .run(m.version, m.name, now);
      }

      raw
        .prepare(
          `INSERT INTO workspaces (id, name, root_path, base_system_prompt, settings_json, created_at, updated_at)
           VALUES ('ws_v7', 'V7 WS', '/tmp/v7', 'base', '{}', ?, ?)`,
        )
        .run(now, now);
      raw
        .prepare(
          `INSERT INTO provider_profiles (id, workspace_id, driver_id, name, args_json, env_secret_refs_json, capabilities_json, auth_status, created_at, updated_at)
           VALUES ('prof_v7', 'ws_v7', 'fake', 'Fake', '[]', '{}', '{}', 'ok', ?, ?)`,
        )
        .run(now, now);
      raw
        .prepare(
          `INSERT INTO code_sessions (id, workspace_id, title, slug, provider_profile_id, created_at, updated_at)
           VALUES ('cs_v7', 'ws_v7', 'Existing V7 Session', 'existing-v7', 'prof_v7', ?, ?)`,
        )
        .run(now, now);

      runSqliteMigrations(raw);
      const versions = (
        raw.prepare('SELECT version FROM _singularity_migrations ORDER BY version').all() as {
          version: number;
        }[]
      ).map((r) => r.version);
      expect(versions).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
      raw.close();

      const upgraded = createSqliteStorageProvider({ dbPath });
      try {
        await upgraded.migrate();
        const existingSession = await upgraded.repos.codeSessions.getById('cs_v7');
        expect(existingSession?.title).toBe('Existing V7 Session');
        expect(await upgraded.repos.pullRequestBindings.getPin('cs_v7')).toBeNull();

        const first = await upgraded.repos.pullRequestBindings.insertIfAbsent({
          id: 'cspr_1',
          workspaceId: 'ws_v7',
          codeSessionId: 'cs_v7',
          host: 'GITHUB.COM',
          owner: '0xRBell',
          repo: 'Singularity',
          number: 42,
          url: 'https://github.com/0xRBell/Singularity/pull/42',
          title: 'Initial PR',
          state: 'OPEN',
          isDraft: false,
          reviewDecision: 'APPROVED',
          checksStatus: 'passing',
          mergeable: 'MERGEABLE',
          mergeStateStatus: 'CLEAN',
          headRefName: 'feat/auth',
          baseRefName: 'main',
          githubUpdatedAt: '2026-12-20T10:00:00.000Z',
          origin: 'lookup',
          fetchedAt: now,
          createdAt: now,
        });
        expect(first.inserted).toBe(true);
        expect(first.record.host).toBe('github.com');
        expect(first.record.owner).toBe('0xrbell');
        expect(first.record.repo).toBe('singularity');

        // Duplicate insert with different casing is a no-op and preserves existing origin
        const duplicate = await upgraded.repos.pullRequestBindings.insertIfAbsent({
          ...first.record,
          id: 'cspr_2',
          owner: '0xRBELL',
          origin: 'manual',
        });
        expect(duplicate.inserted).toBe(false);
        expect(duplicate.record.id).toBe('cspr_1');
        expect(duplicate.record.origin).toBe('lookup');

        // Snapshot update overwrites display fields
        const updated = await upgraded.repos.pullRequestBindings.updateSnapshot(
          'cs_v7',
          { host: 'github.com', owner: '0xrbell', repo: 'singularity', number: 42 },
          {
            url: 'https://github.com/0xRBell/singularity/pull/42',
            title: 'Renamed PR',
            state: 'OPEN',
            isDraft: false,
            reviewDecision: 'CHANGES_REQUESTED',
            checksStatus: 'failing',
            mergeable: 'CONFLICTING',
            mergeStateStatus: 'DIRTY',
            headRefName: 'feat/auth-v2',
            baseRefName: 'main',
            githubUpdatedAt: '2026-12-21T10:00:00.000Z',
            fetchedAt: now,
          },
        );
        expect(updated?.title).toBe('Renamed PR');
        expect(updated?.mergeable).toBe('CONFLICTING');
        expect(updated?.headRefName).toBe('feat/auth-v2');

        // Pin round-trip and preservation across codeSessions.upsert
        await upgraded.repos.pullRequestBindings.setPin('cs_v7', {
          host: 'GITHUB.COM',
          owner: '0xRBell',
          repo: 'Singularity',
          number: 42,
        });
        expect(await upgraded.repos.pullRequestBindings.getPin('cs_v7')).toEqual({
          host: 'github.com',
          owner: '0xrbell',
          repo: 'singularity',
          number: 42,
        });
        await upgraded.repos.codeSessions.upsert({ ...existingSession!, title: 'Updated Title' });
        expect((await upgraded.repos.pullRequestBindings.getPin('cs_v7'))?.number).toBe(42);
        expect(await upgraded.repos.pullRequestBindings.listPinsByWorkspace('ws_v7')).toEqual({
          cs_v7: {
            host: 'github.com',
            owner: '0xrbell',
            repo: 'singularity',
            number: 42,
          },
        });

        // Sticky unbind
        await upgraded.repos.pullRequestBindings.upsertUnbind({
          workspaceId: 'ws_v7',
          codeSessionId: 'cs_v7',
          host: 'GITHUB.COM',
          owner: '0xRBell',
          repo: 'Singularity',
          number: 99,
          unboundAt: now,
        });
        expect(
          await upgraded.repos.pullRequestBindings.isUnbound('cs_v7', {
            host: 'github.com',
            owner: '0xrbell',
            repo: 'singularity',
            number: 99,
          }),
        ).toBe(true);

        // Cascade delete removes bindings and sticky unbinds
        await upgraded.repos.codeSessions.delete('cs_v7');
        expect(await upgraded.repos.pullRequestBindings.listByCodeSession('cs_v7')).toEqual([]);
        expect(await upgraded.repos.pullRequestBindings.listUnbindsByCodeSession('cs_v7')).toEqual(
          [],
        );
      } finally {
        await upgraded.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('markInFlightInterrupted flips streaming rows to interrupted and cancels running tool blocks for both messages and code_messages', async () => {
    await storage.repos.workspaces.upsert({
      id: 'ws_crash',
      name: 'Crash Recovery WS',
      rootPath: '/tmp/ws_crash',
      baseSystemPrompt: DEFAULT_APP_BASE_PROMPT,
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
    });
    await storage.repos.providerProfiles.upsert({
      id: 'pp_crash',
      workspaceId: 'ws_crash',
      driverId: 'mock-acp',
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
        supportsReasoningSelection: false,
        supportsCodeMode: false,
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
    await storage.repos.conversations.upsert({
      id: 'conv_crash',
      workspaceId: 'ws_crash',
      kind: 'direct_chat',
      title: 'Crash Chat',
      topic: '',
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: null,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    // Streaming message with completed + running tool_call and running delegation
    await storage.repos.messages.upsert({
      id: 'msg_crash_streaming',
      workspaceId: 'ws_crash',
      conversationId: 'conv_crash',
      actor: { kind: 'bot', id: 'bot_1' },
      turnId: 'turn_crash_1',
      providerProfileId: 'pp_crash',
      status: 'streaming',
      contentMd: 'Inspecting files...',
      blocks: [
        { kind: 'text', text: 'Inspecting files...' },
        {
          kind: 'plan',
          steps: [
            { title: 'Read config', status: 'completed' },
            { title: 'Run shell check', status: 'in_progress' },
            { title: 'Skip lint', status: 'skipped' },
            { title: 'Report results', status: 'pending' },
          ],
        },
        {
          kind: 'tool_call',
          callId: 'tc_done',
          name: 'read_file',
          status: 'completed',
          output: 'ok',
        },
        { kind: 'tool_call', callId: 'tc_run', name: 'run_shell', status: 'running' },
        {
          kind: 'delegation',
          delegationId: 'del_1',
          targetBotId: 'bot_2',
          targetBotSlug: 'reviewer',
          task: 'Review diff',
          status: 'running',
          toolCalls: [
            { callId: 'dtc_1', name: 'git_diff', status: 'completed' },
            { callId: 'dtc_2', name: 'lint', status: 'running' },
          ],
        },
      ],
      traceId: null,
      hopCount: 0,
      parentDelegationId: null,
      createdAt: now,
      updatedAt: now,
    });

    // Completed message with a tool_call should NOT be touched
    await storage.repos.messages.upsert({
      id: 'msg_crash_completed',
      workspaceId: 'ws_crash',
      conversationId: 'conv_crash',
      actor: { kind: 'bot', id: 'bot_1' },
      turnId: 'turn_crash_0',
      providerProfileId: 'pp_crash',
      status: 'completed',
      contentMd: 'All done',
      blocks: [{ kind: 'text', text: 'All done' }],
      traceId: null,
      hopCount: 0,
      parentDelegationId: null,
      createdAt: now,
      updatedAt: now,
    });

    // Code Session with streaming code_message containing a running tool_call
    await storage.repos.codeSessions.upsert({
      id: 'cs_crash',
      workspaceId: 'ws_crash',
      parentCodeSessionId: null,
      title: 'Crash Code Session',
      slug: 'crash-code-session',
      lifecycle: 'collaborative',
      providerProfileId: 'pp_crash',
      model: null,
      effort: null,
      autonomyPolicy: 'code_default',
      codeMode: 'off',
      status: 'active',
      briefJson: null,
      linkedConversationId: null,
      linkedBotId: null,
      createdAt: now,
      updatedAt: now,
    });
    await storage.repos.codeMessages.upsert({
      id: 'cmsg_crash_streaming',
      workspaceId: 'ws_crash',
      codeSessionId: 'cs_crash',
      counterpartCodeSessionId: null,
      authorKind: 'provider',
      authorId: 'pp_crash',
      turnId: 'cturn_crash_1',
      status: 'streaming',
      contentMd: 'Running tests...',
      blocks: [
        { kind: 'text', text: 'Running tests...' },
        {
          kind: 'plan',
          steps: [
            { title: 'Build workspace', status: 'completed' },
            { title: 'Execute unit tests', status: 'in_progress' },
            { title: 'Old step', status: 'failed' },
          ],
        },
        { kind: 'tool_call', callId: 'ctc_done', name: 'read_file', status: 'completed' },
        { kind: 'tool_call', callId: 'ctc_run', name: 'shell', status: 'running' },
      ],
      createdAt: now,
    });

    expect(await storage.repos.messages.markInFlightInterrupted('ws_crash')).toBe(1);
    expect(await storage.repos.codeMessages.markInFlightInterrupted('ws_crash')).toBe(1);

    const recoveredMsg = await storage.repos.messages.getById('msg_crash_streaming');
    expect(recoveredMsg?.status).toBe('interrupted');
    expect(recoveredMsg?.blocks).toEqual([
      { kind: 'text', text: 'Inspecting files...' },
      {
        kind: 'plan',
        steps: [
          { title: 'Read config', status: 'completed' },
          { title: 'Run shell check', status: 'pending' },
          { title: 'Skip lint', status: 'skipped' },
          { title: 'Report results', status: 'pending' },
        ],
      },
      {
        kind: 'tool_call',
        callId: 'tc_done',
        name: 'read_file',
        status: 'completed',
        output: 'ok',
      },
      { kind: 'tool_call', callId: 'tc_run', name: 'run_shell', status: 'cancelled' },
      {
        kind: 'delegation',
        delegationId: 'del_1',
        targetBotId: 'bot_2',
        targetBotSlug: 'reviewer',
        task: 'Review diff',
        status: 'failed',
        toolCalls: [
          { callId: 'dtc_1', name: 'git_diff', status: 'completed' },
          { callId: 'dtc_2', name: 'lint', status: 'cancelled' },
        ],
      },
    ]);

    const untouchedMsg = await storage.repos.messages.getById('msg_crash_completed');
    expect(untouchedMsg?.status).toBe('completed');

    const recoveredCodeMsg = await storage.repos.codeMessages.getById('cmsg_crash_streaming');
    expect(recoveredCodeMsg?.status).toBe('interrupted');
    expect(recoveredCodeMsg?.blocks).toEqual([
      { kind: 'text', text: 'Running tests...' },
      {
        kind: 'plan',
        steps: [
          { title: 'Build workspace', status: 'completed' },
          { title: 'Execute unit tests', status: 'pending' },
          { title: 'Old step', status: 'failed' },
        ],
      },
      { kind: 'tool_call', callId: 'ctc_done', name: 'read_file', status: 'completed' },
      { kind: 'tool_call', callId: 'ctc_run', name: 'shell', status: 'cancelled' },
    ]);
  });

  it('projects latest provider turn status per Code Session and ignores non-provider or streaming rows', async () => {
    const t0 = '2026-04-01T10:00:00.000Z';
    const t1 = '2026-04-01T10:01:00.000Z';
    const t2 = '2026-04-01T10:02:00.000Z';
    const t3 = '2026-04-01T10:03:00.000Z';

    for (const [wsId, wsName, rootPath] of [
      ['ws_turn', 'Turn Status Workspace', '/tmp/ws-turn'],
      ['ws_other', 'Other Workspace', '/tmp/ws-other'],
    ] as const) {
      await storage.repos.workspaces.upsert({
        id: wsId,
        name: wsName,
        rootPath,
        baseSystemPrompt: DEFAULT_APP_BASE_PROMPT,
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
        createdAt: t0,
        updatedAt: t0,
      });
      await storage.repos.providerProfiles.upsert({
        id: `pp_${wsId}`,
        workspaceId: wsId,
        driverId: 'mock-acp',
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
          supportsReasoningSelection: false,
          supportsCodeMode: false,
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
        createdAt: t0,
        updatedAt: t0,
      });
    }

    const makeSession = async (id: string, workspaceId = 'ws_turn') => {
      await storage.repos.codeSessions.upsert({
        id,
        workspaceId,
        parentCodeSessionId: null,
        title: id,
        slug: id,
        lifecycle: 'collaborative',
        providerProfileId: `pp_${workspaceId}`,
        model: null,
        effort: null,
        autonomyPolicy: 'code_default',
        codeMode: 'off',
        status: 'active',
        briefJson: null,
        linkedConversationId: null,
        linkedBotId: null,
        createdAt: t0,
        updatedAt: t0,
      });
    };

    await makeSession('cs_empty');
    await makeSession('cs_human_only');
    await makeSession('cs_failed_then_streaming');
    await makeSession('cs_failed');
    await makeSession('cs_interrupted');
    await makeSession('cs_completed');
    await makeSession('cs_tie');
    await makeSession('cs_other_ws', 'ws_other');

    // Non-provider messages must be ignored
    await storage.repos.codeMessages.upsert({
      id: 'm_human',
      workspaceId: 'ws_turn',
      codeSessionId: 'cs_human_only',
      counterpartCodeSessionId: null,
      authorKind: 'human',
      authorId: 'human_1',
      turnId: null,
      status: 'completed',
      contentMd: 'hi',
      blocks: [],
      createdAt: t1,
    });
    await storage.repos.codeMessages.upsert({
      id: 'm_bot_reply',
      workspaceId: 'ws_turn',
      codeSessionId: 'cs_human_only',
      counterpartCodeSessionId: null,
      authorKind: 'bot_reply',
      authorId: 'bot_1',
      turnId: 't_bot',
      status: 'failed',
      contentMd: 'err',
      blocks: [],
      createdAt: t2,
    });

    // Failed earlier turn followed by a newer streaming turn -> null
    await storage.repos.codeMessages.upsert({
      id: 'm_fail_1',
      workspaceId: 'ws_turn',
      codeSessionId: 'cs_failed_then_streaming',
      counterpartCodeSessionId: null,
      authorKind: 'provider',
      authorId: null,
      turnId: 't_1',
      status: 'failed',
      contentMd: 'boom',
      blocks: [],
      createdAt: t1,
    });
    await storage.repos.codeMessages.upsert({
      id: 'm_stream_2',
      workspaceId: 'ws_turn',
      codeSessionId: 'cs_failed_then_streaming',
      counterpartCodeSessionId: null,
      authorKind: 'provider',
      authorId: null,
      turnId: 't_2',
      status: 'streaming',
      contentMd: 'retrying...',
      blocks: [],
      createdAt: t2,
    });

    // Completed then failed -> failed (even if human sends a follow-up prompt)
    await storage.repos.codeMessages.upsert({
      id: 'm_comp_1',
      workspaceId: 'ws_turn',
      codeSessionId: 'cs_failed',
      counterpartCodeSessionId: null,
      authorKind: 'provider',
      authorId: null,
      turnId: 't_1',
      status: 'completed',
      contentMd: 'ok',
      blocks: [],
      createdAt: t1,
    });
    await storage.repos.codeMessages.upsert({
      id: 'm_fail_2',
      workspaceId: 'ws_turn',
      codeSessionId: 'cs_failed',
      counterpartCodeSessionId: null,
      authorKind: 'provider',
      authorId: null,
      turnId: 't_2',
      status: 'failed',
      contentMd: 'err',
      blocks: [],
      createdAt: t2,
    });
    await storage.repos.codeMessages.upsert({
      id: 'm_human_after_fail',
      workspaceId: 'ws_turn',
      codeSessionId: 'cs_failed',
      counterpartCodeSessionId: null,
      authorKind: 'human',
      authorId: 'human_1',
      turnId: null,
      status: 'completed',
      contentMd: 'what happened?',
      blocks: [],
      createdAt: t3,
    });

    // Interrupted
    await storage.repos.codeMessages.upsert({
      id: 'm_int_1',
      workspaceId: 'ws_turn',
      codeSessionId: 'cs_interrupted',
      counterpartCodeSessionId: null,
      authorKind: 'provider',
      authorId: null,
      turnId: 't_1',
      status: 'interrupted',
      contentMd: 'stopped',
      blocks: [],
      createdAt: t1,
    });

    // Failed then completed -> completed
    await storage.repos.codeMessages.upsert({
      id: 'm_f_old',
      workspaceId: 'ws_turn',
      codeSessionId: 'cs_completed',
      counterpartCodeSessionId: null,
      authorKind: 'provider',
      authorId: null,
      turnId: 't_1',
      status: 'failed',
      contentMd: 'err',
      blocks: [],
      createdAt: t1,
    });
    await storage.repos.codeMessages.upsert({
      id: 'm_c_new',
      workspaceId: 'ws_turn',
      codeSessionId: 'cs_completed',
      counterpartCodeSessionId: null,
      authorKind: 'provider',
      authorId: null,
      turnId: 't_2',
      status: 'completed',
      contentMd: 'done',
      blocks: [],
      createdAt: t2,
    });

    // Same createdAt tie-break -> id DESC wins ('m_tie_b' > 'm_tie_a')
    await storage.repos.codeMessages.upsert({
      id: 'm_tie_a',
      workspaceId: 'ws_turn',
      codeSessionId: 'cs_tie',
      counterpartCodeSessionId: null,
      authorKind: 'provider',
      authorId: null,
      turnId: 't_1',
      status: 'failed',
      contentMd: 'err',
      blocks: [],
      createdAt: t2,
    });
    await storage.repos.codeMessages.upsert({
      id: 'm_tie_b',
      workspaceId: 'ws_turn',
      codeSessionId: 'cs_tie',
      counterpartCodeSessionId: null,
      authorKind: 'provider',
      authorId: null,
      turnId: 't_2',
      status: 'completed',
      contentMd: 'done',
      blocks: [],
      createdAt: t2,
    });

    // Other workspace must not bleed into ws_turn
    await storage.repos.codeMessages.upsert({
      id: 'm_other_ws',
      workspaceId: 'ws_other',
      codeSessionId: 'cs_other_ws',
      counterpartCodeSessionId: null,
      authorKind: 'provider',
      authorId: null,
      turnId: 't_1',
      status: 'failed',
      contentMd: 'other',
      blocks: [],
      createdAt: t1,
    });

    expect(await storage.repos.codeMessages.getLatestProviderStatus('cs_empty')).toBeNull();
    expect(await storage.repos.codeMessages.getLatestProviderStatus('cs_human_only')).toBeNull();
    expect(
      await storage.repos.codeMessages.getLatestProviderStatus('cs_failed_then_streaming'),
    ).toBeNull();
    expect(await storage.repos.codeMessages.getLatestProviderStatus('cs_failed')).toBe('failed');
    expect(await storage.repos.codeMessages.getLatestProviderStatus('cs_interrupted')).toBe(
      'interrupted',
    );
    expect(await storage.repos.codeMessages.getLatestProviderStatus('cs_completed')).toBe(
      'completed',
    );
    expect(await storage.repos.codeMessages.getLatestProviderStatus('cs_tie')).toBe('completed');

    expect(
      await storage.repos.codeMessages.getLatestProviderStatusesByWorkspace('ws_turn'),
    ).toEqual({
      cs_failed: 'failed',
      cs_interrupted: 'interrupted',
      cs_completed: 'completed',
      cs_tie: 'completed',
    });
  });

  it('upgrades v8 database to v9 cleanly, persists checklists without upsert clobber, handles corrupt JSON, and scopes finalizeInFlightChecklists by workspace', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'singularity-v8-v9-'));
    const dbPath = path.join(tmpDir, 'test.db');
    const recoveredAt = '2026-12-22T18:00:00.000Z';

    try {
      const raw = new Database(dbPath);
      configureSqlitePragmas(raw);
      raw.exec(`
        CREATE TABLE _singularity_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TEXT NOT NULL
        );
      `);
      for (const m of SQLITE_MIGRATIONS.filter((x) => x.version <= 8)) {
        raw.exec(m.sql);
        raw
          .prepare(
            'INSERT INTO _singularity_migrations (version, name, applied_at) VALUES (?, ?, ?)',
          )
          .run(m.version, m.name, now);
      }

      // Seed existing v8 rows across two workspaces
      for (const wsId of ['ws_a', 'ws_b']) {
        raw
          .prepare(
            `INSERT INTO workspaces (id, name, root_path, base_system_prompt, settings_json, created_at, updated_at)
             VALUES (?, ?, ?, 'base', '{}', ?, ?)`,
          )
          .run(wsId, `Workspace ${wsId}`, `/tmp/${wsId}`, now, now);
        raw
          .prepare(
            `INSERT INTO provider_profiles (id, workspace_id, driver_id, name, args_json, env_secret_refs_json, capabilities_json, auth_status, created_at, updated_at)
             VALUES (?, ?, 'fake', 'Fake', '[]', '{}', '{}', 'authenticated', ?, ?)`,
          )
          .run(`prof_${wsId}`, wsId, now, now);
        raw
          .prepare(
            `INSERT INTO conversations (id, workspace_id, kind, title, topic, created_at, updated_at)
             VALUES (?, ?, 'channel', ?, '', ?, ?)`,
          )
          .run(`conv_${wsId}`, wsId, `Channel ${wsId}`, now, now);
        raw
          .prepare(
            `INSERT INTO code_sessions (id, workspace_id, title, slug, provider_profile_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(`cs_${wsId}`, wsId, `Session ${wsId}`, `session-${wsId}`, `prof_${wsId}`, now, now);
      }

      runSqliteMigrations(raw);
      const versions = (
        raw.prepare('SELECT version FROM _singularity_migrations ORDER BY version').all() as {
          version: number;
        }[]
      ).map((r) => r.version);
      expect(versions).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
      raw.close();

      const upgraded = createSqliteStorageProvider({ dbPath });
      try {
        await upgraded.migrate();

        // Upgraded rows start with null checklist
        const convA0 = await upgraded.repos.conversations.getById('conv_ws_a');
        const csA0 = await upgraded.repos.codeSessions.getById('cs_ws_a');
        expect(convA0?.checklist).toBeNull();
        expect(csA0?.checklist).toBeNull();

        const checklistConvA = {
          items: [
            { title: 'Done step', status: 'completed' as const },
            { title: 'Active step', status: 'in_progress' as const },
          ],
          actorBotId: 'bot_1',
          actorBotSlug: 'builder',
          turnId: 'turn_conv_a',
          updatedAt: now,
        };
        const checklistCsA = {
          items: [
            { title: 'Skipped step', status: 'skipped' as const },
            { title: 'Working step', status: 'in_progress' as const },
          ],
          actorBotId: null,
          actorBotSlug: null,
          turnId: 'turn_cs_a',
          updatedAt: now,
        };
        const checklistWsB = {
          items: [{ title: 'Other workspace active', status: 'in_progress' as const }],
          actorBotId: null,
          actorBotSlug: null,
          turnId: 'turn_b',
          updatedAt: now,
        };

        // setChecklist persists on conversations and code_sessions
        await upgraded.repos.conversations.setChecklist('conv_ws_a', checklistConvA);
        await upgraded.repos.conversations.setChecklist('conv_ws_b', checklistWsB);
        await upgraded.repos.codeSessions.setChecklist('cs_ws_a', checklistCsA);
        await upgraded.repos.codeSessions.setChecklist('cs_ws_b', checklistWsB);

        expect((await upgraded.repos.conversations.getById('conv_ws_a'))?.checklist).toEqual(
          checklistConvA,
        );
        expect((await upgraded.repos.codeSessions.getById('cs_ws_a'))?.checklist).toEqual(
          checklistCsA,
        );

        // Subsequent upsert() MUST NOT clobber checklist_json and MUST return the preserved persisted checklist
        const upsertedConvA = await upgraded.repos.conversations.upsert({
          ...convA0!,
          title: 'Renamed Channel A',
          checklist: null,
          updatedAt: recoveredAt,
        });
        expect(upsertedConvA.checklist).toEqual(checklistConvA);
        expect((await upgraded.repos.conversations.getById('conv_ws_a'))?.title).toBe(
          'Renamed Channel A',
        );
        expect((await upgraded.repos.conversations.getById('conv_ws_a'))?.checklist).toEqual(
          checklistConvA,
        );

        const upsertedCsA = await upgraded.repos.codeSessions.upsert({
          ...csA0!,
          title: 'Renamed Session A',
          checklist: null,
          updatedAt: recoveredAt,
        });
        expect(upsertedCsA.checklist).toEqual(checklistCsA);
        expect((await upgraded.repos.codeSessions.getById('cs_ws_a'))?.title).toBe(
          'Renamed Session A',
        );
        expect((await upgraded.repos.codeSessions.getById('cs_ws_a'))?.checklist).toEqual(
          checklistCsA,
        );

        // finalizeInFlightChecklists updates only ws_a and leaves ws_b untouched
        expect(
          await upgraded.repos.conversations.finalizeInFlightChecklists('ws_a', recoveredAt),
        ).toBe(1);
        expect(
          await upgraded.repos.codeSessions.finalizeInFlightChecklists('ws_a', recoveredAt),
        ).toBe(1);

        expect((await upgraded.repos.conversations.getById('conv_ws_a'))?.checklist).toEqual({
          ...checklistConvA,
          items: [
            { title: 'Done step', status: 'completed' },
            { title: 'Active step', status: 'pending' },
          ],
          updatedAt: recoveredAt,
        });
        expect((await upgraded.repos.codeSessions.getById('cs_ws_a'))?.checklist).toEqual({
          ...checklistCsA,
          items: [
            { title: 'Skipped step', status: 'skipped' },
            { title: 'Working step', status: 'pending' },
          ],
          updatedAt: recoveredAt,
        });

        // Running finalizeInFlightChecklists again on ws_a is a no-op (returns 0)
        expect(
          await upgraded.repos.conversations.finalizeInFlightChecklists('ws_a', recoveredAt),
        ).toBe(0);
        expect(
          await upgraded.repos.codeSessions.finalizeInFlightChecklists('ws_a', recoveredAt),
        ).toBe(0);

        // ws_b checklists still have in_progress
        expect(
          (await upgraded.repos.conversations.getById('conv_ws_b'))?.checklist?.items[0]?.status,
        ).toBe('in_progress');
        expect(
          (await upgraded.repos.codeSessions.getById('cs_ws_b'))?.checklist?.items[0]?.status,
        ).toBe('in_progress');

        // setChecklist with empty items defensively stores null (enforces non-empty invariant)
        await upgraded.repos.conversations.setChecklist('conv_ws_a', {
          ...checklistConvA,
          items: [],
        });
        await upgraded.repos.codeSessions.setChecklist('cs_ws_a', {
          ...checklistCsA,
          items: [],
        });
        expect((await upgraded.repos.conversations.getById('conv_ws_a'))?.checklist).toBeNull();
        expect((await upgraded.repos.codeSessions.getById('cs_ws_a'))?.checklist).toBeNull();

        // Re-populate and verify setChecklist(id, null) clears checklist_json
        await upgraded.repos.conversations.setChecklist('conv_ws_a', checklistConvA);
        await upgraded.repos.codeSessions.setChecklist('cs_ws_a', checklistCsA);
        await upgraded.repos.conversations.setChecklist('conv_ws_a', null);
        await upgraded.repos.codeSessions.setChecklist('cs_ws_a', null);
        expect((await upgraded.repos.conversations.getById('conv_ws_a'))?.checklist).toBeNull();
        expect((await upgraded.repos.codeSessions.getById('cs_ws_a'))?.checklist).toBeNull();
      } finally {
        await upgraded.close();
      }

      // Corrupt checklist_json in SQLite deserializes safely to null without throwing
      const corruptDb = new Database(dbPath);
      corruptDb
        .prepare('UPDATE conversations SET checklist_json = ? WHERE id = ?')
        .run('{not-valid-json', 'conv_ws_a');
      corruptDb
        .prepare('UPDATE code_sessions SET checklist_json = ? WHERE id = ?')
        .run(JSON.stringify({ items: [], updatedAt: now }), 'cs_ws_a');
      corruptDb.close();

      const reopened = createSqliteStorageProvider({ dbPath });
      try {
        expect((await reopened.repos.conversations.getById('conv_ws_a'))?.checklist).toBeNull();
        expect((await reopened.repos.codeSessions.getById('cs_ws_a'))?.checklist).toBeNull();
        expect(
          await reopened.repos.conversations.finalizeInFlightChecklists('ws_a', recoveredAt),
        ).toBe(0);
        expect(
          await reopened.repos.codeSessions.finalizeInFlightChecklists('ws_a', recoveredAt),
        ).toBe(0);
      } finally {
        await reopened.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('upgrades a v9 database to v10, lists subtrees, retrieves counterpart messages from one row, and persists spawn counts and pending wakes', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'singularity-v9-v10-'));
    const dbPath = path.join(tmpDir, 'test.db');

    try {
      const raw = new Database(dbPath);
      configureSqlitePragmas(raw);
      raw.exec(`
        CREATE TABLE _singularity_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TEXT NOT NULL
        );
      `);
      for (const m of SQLITE_MIGRATIONS.filter((x) => x.version <= 9)) {
        raw.exec(m.sql);
        raw
          .prepare(
            'INSERT INTO _singularity_migrations (version, name, applied_at) VALUES (?, ?, ?)',
          )
          .run(m.version, m.name, now);
      }
      raw
        .prepare(
          `INSERT INTO workspaces (id, name, root_path, base_system_prompt, settings_json, created_at, updated_at)
           VALUES ('ws_v9', 'V9 WS', '/tmp/v9', 'base', '{}', ?, ?)`,
        )
        .run(now, now);
      raw
        .prepare(
          `INSERT INTO provider_profiles (id, workspace_id, driver_id, name, args_json, env_secret_refs_json, capabilities_json, auth_status, created_at, updated_at)
           VALUES ('prof_v9', 'ws_v9', 'fake', 'Fake', '[]', '{}', '{}', 'authenticated', ?, ?)`,
        )
        .run(now, now);
      raw
        .prepare(
          `INSERT INTO code_sessions (id, workspace_id, title, slug, provider_profile_id, created_at, updated_at)
           VALUES ('cs_v9', 'ws_v9', 'Existing V9 Session', 'existing-v9', 'prof_v9', ?, ?)`,
        )
        .run(now, now);

      runSqliteMigrations(raw);
      const versions = (
        raw.prepare('SELECT version FROM _singularity_migrations ORDER BY version').all() as {
          version: number;
        }[]
      ).map((r) => r.version);
      expect(versions).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
      raw.close();

      const upgraded = createSqliteStorageProvider({ dbPath });
      try {
        await upgraded.migrate();
        const existing = await upgraded.repos.codeSessions.getById('cs_v9');
        expect(existing?.unattendedSpawnCount).toBe(0);
        expect(existing?.childCount).toBe(0);

        const profile = await upgraded.repos.providerProfiles.getById('prof_v9');
        expect(profile?.childDefaultModel).toBeNull();
        expect(profile?.providerDirs).toBeNull();
        await upgraded.repos.providerProfiles.upsert({
          ...profile!,
          childDefaultModel: 'child-model',
          childDefaultReasoningLevel: 'high',
          providerDirs: ['~/.custom-provider', '/opt/provider-state'],
          updatedAt: now,
        });
        const updatedProfile = await upgraded.repos.providerProfiles.getById('prof_v9');
        expect(updatedProfile?.childDefaultModel).toBe('child-model');
        expect(updatedProfile?.providerDirs).toEqual(['~/.custom-provider', '/opt/provider-state']);
        await upgraded.repos.providerProfiles.upsert({
          ...updatedProfile!,
          providerDirs: null,
          updatedAt: now,
        });
        expect((await upgraded.repos.providerProfiles.getById('prof_v9'))?.providerDirs).toBeNull();

        const child = await upgraded.repos.codeSessions.upsert({
          id: 'cs_v9_child',
          workspaceId: 'ws_v9',
          parentCodeSessionId: 'cs_v9',
          title: 'Child',
          slug: 'child',
          lifecycle: 'collaborative',
          providerProfileId: 'prof_v9',
          model: null,
          effort: null,
          autonomyPolicy: 'code_loose',
          codeMode: 'off',
          status: 'active',
          briefJson: '{"goal":"child"}',
          linkedConversationId: null,
          linkedBotId: null,
          unattendedSpawnCount: 0,
          childCount: 0,
          createdAt: now,
          updatedAt: now,
        });
        const grandchild = await upgraded.repos.codeSessions.upsert({
          id: 'cs_v9_grandchild',
          workspaceId: 'ws_v9',
          parentCodeSessionId: child.id,
          title: 'Grandchild',
          slug: 'grandchild',
          lifecycle: 'collaborative',
          providerProfileId: 'prof_v9',
          model: null,
          effort: null,
          autonomyPolicy: 'code_loose',
          codeMode: 'off',
          status: 'archived',
          briefJson: '{"goal":"grandchild"}',
          linkedConversationId: null,
          linkedBotId: null,
          createdAt: now,
          updatedAt: now,
        });

        expect((await upgraded.repos.codeSessions.getById('cs_v9'))?.childCount).toBe(1);
        expect((await upgraded.repos.codeSessions.listChildren('cs_v9')).map((s) => s.id)).toEqual([
          'cs_v9_child',
        ]);
        expect((await upgraded.repos.codeSessions.listSubtree('cs_v9')).map((s) => s.id)).toEqual([
          'cs_v9',
          'cs_v9_child',
        ]);
        expect(
          (await upgraded.repos.codeSessions.listSubtree('cs_v9', { includeArchived: true })).map(
            (s) => s.id,
          ),
        ).toEqual(['cs_v9', 'cs_v9_child', 'cs_v9_grandchild']);
        expect((await upgraded.repos.codeSessions.getRoot(grandchild.id))?.id).toBe('cs_v9');

        await upgraded.repos.codeMessages.upsert({
          id: 'cmsg_counterpart',
          workspaceId: 'ws_v9',
          codeSessionId: 'cs_v9',
          counterpartCodeSessionId: 'cs_v9_child',
          authorKind: 'provider',
          authorId: null,
          turnId: 'turn_parent',
          status: 'completed',
          contentMd: 'Please implement storage',
          blocks: [],
          createdAt: now,
        });
        const parentTranscript = await upgraded.repos.codeMessages.listByCodeSession('cs_v9');
        const childTranscript = await upgraded.repos.codeMessages.listByCodeSession('cs_v9_child');
        expect(parentTranscript.messages.map((m) => m.id)).toEqual(['cmsg_counterpart']);
        expect(childTranscript.messages.map((m) => m.id)).toEqual(['cmsg_counterpart']);

        expect(await upgraded.repos.codeSessions.incrementUnattendedSpawnCount('cs_v9', 3)).toBe(3);
        expect((await upgraded.repos.codeSessions.getById('cs_v9'))?.unattendedSpawnCount).toBe(3);
        await upgraded.repos.codeSessions.resetUnattendedSpawnCount('cs_v9');
        expect((await upgraded.repos.codeSessions.getById('cs_v9'))?.unattendedSpawnCount).toBe(0);

        await upgraded.repos.codeSessionPendingWakes.insert({
          id: 'csw_1',
          workspaceId: 'ws_v9',
          targetCodeSessionId: 'cs_v9',
          sourceCodeSessionId: 'cs_v9_child',
          kind: 'child_completed',
          codeMessageId: null,
          payloadJson: JSON.stringify({
            summary: 'done',
            branch: 'singularity/child',
            pullRequestUrl: null,
            remainingWork: '',
          }),
          createdAt: now,
        });
        expect(
          (await upgraded.repos.codeSessionPendingWakes.listByTarget('cs_v9')).map((w) => w.id),
        ).toEqual(['csw_1']);
        expect(await upgraded.repos.codeSessionPendingWakes.deleteByIds(['csw_1'])).toBe(1);
        expect(await upgraded.repos.codeSessionPendingWakes.listByTarget('cs_v9')).toEqual([]);
      } finally {
        await upgraded.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('applies Migration v11 (0011_bot_managed_sdlc) on v10 DB and persists Bot SDLC state', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'singularity-v11-'));
    const dbPath = path.join(tmpDir, 'test.db');
    const now = new Date().toISOString();

    try {
      const raw = new Database(dbPath);
      raw.exec(`
        CREATE TABLE _singularity_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TEXT NOT NULL
        );
      `);
      for (const migration of SQLITE_MIGRATIONS.filter((m) => m.version <= 10)) {
        raw.exec(migration.sql);
        raw
          .prepare(
            'INSERT INTO _singularity_migrations (version, name, applied_at) VALUES (?, ?, ?)',
          )
          .run(migration.version, migration.name, now);
      }
      raw
        .prepare(
          `INSERT INTO workspaces (id, name, root_path, base_system_prompt, max_autonomous_hops, isolation_global_enabled, settings_json, initialized, created_at, updated_at)
           VALUES ('ws_v10', 'WS', '/tmp/ws', 'base', 6, 1, '{}', 1, ?, ?)`,
        )
        .run(now, now);
      raw
        .prepare(
          `INSERT INTO provider_profiles (id, workspace_id, driver_id, name, args_json, env_secret_refs_json, capabilities_json, auth_status, created_at, updated_at)
           VALUES ('prof_v10', 'ws_v10', 'agy', 'Agy', '[]', '{}', '{}', 'authenticated', ?, ?)`,
        )
        .run(now, now);
      raw
        .prepare(
          `INSERT INTO bots (id, workspace_id, slug, name, description, avatar_json, default_provider_profile_id, instructions, override_base_prompt, autonomy_policy_json, isolation_enabled, mcp_overrides_json, skill_overrides_json, created_at, updated_at)
           VALUES ('bot_v10', 'ws_v10', 'em', 'EM', '', '{"kind":"horizon","value":"cobalt"}', 'prof_v10', '', 0, '{"mode":"workspace_auto","rules":[]}', 1, '{}', '{}', ?, ?)`,
        )
        .run(now, now);
      raw
        .prepare(
          `INSERT INTO conversations (id, workspace_id, kind, title, topic, created_at, updated_at)
           VALUES ('conv_v10', 'ws_v10', 'direct_chat', 'EM', '', ?, ?)`,
        )
        .run(now, now);
      raw
        .prepare(
          `INSERT INTO code_sessions (id, workspace_id, title, slug, provider_profile_id, linked_bot_id, linked_conversation_id, created_at, updated_at)
           VALUES ('cs_v10', 'ws_v10', 'Root', 'root', 'prof_v10', 'bot_v10', 'conv_v10', ?, ?)`,
        )
        .run(now, now);

      runSqliteMigrations(raw);
      const versions = (
        raw.prepare('SELECT version FROM _singularity_migrations ORDER BY version').all() as {
          version: number;
        }[]
      ).map((r) => r.version);
      expect(versions).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
      raw.close();

      const upgraded = createSqliteStorageProvider({ dbPath });
      try {
        await upgraded.migrate();

        const bot0 = await upgraded.repos.bots.getById('bot_v10');
        expect(bot0?.defaultCodeProviderProfileId).toBeNull();
        expect(bot0?.defaultCodeModel).toBeNull();
        expect(bot0?.defaultCodeReasoningLevel).toBeNull();

        await upgraded.repos.bots.upsert({
          ...bot0!,
          defaultCodeProviderProfileId: 'prof_v10',
          defaultCodeModel: 'claude-sonnet',
          defaultCodeReasoningLevel: 'high',
          updatedAt: now,
        });
        const bot1 = await upgraded.repos.bots.getById('bot_v10');
        expect(bot1?.defaultCodeProviderProfileId).toBe('prof_v10');
        expect(bot1?.defaultCodeModel).toBe('claude-sonnet');
        expect(bot1?.defaultCodeReasoningLevel).toBe('high');

        const cs0 = await upgraded.repos.codeSessions.getById('cs_v10');
        expect(cs0?.lastTurnInitiator).toBeNull();
        await upgraded.repos.codeSessions.setLastTurnInitiator('cs_v10', 'bot');
        expect((await upgraded.repos.codeSessions.getById('cs_v10'))?.lastTurnInitiator).toBe(
          'bot',
        );

        // Upsert without lastTurnInitiator preserves persisted value
        const { lastTurnInitiator: _ignored, ...csWithoutInitiator } = cs0!;
        const csAfterUpsert = await upgraded.repos.codeSessions.upsert({
          ...csWithoutInitiator,
          title: 'Root Renamed',
          updatedAt: now,
        });
        expect(csAfterUpsert.lastTurnInitiator).toBe('bot');
        expect((await upgraded.repos.codeSessions.getById('cs_v10'))?.lastTurnInitiator).toBe(
          'bot',
        );

        // FIFO ordering on bot_pending_wakes
        await upgraded.repos.botPendingWakes.insert({
          id: 'bpw_2',
          workspaceId: 'ws_v10',
          botId: 'bot_v10',
          conversationId: 'conv_v10',
          sourceCodeSessionId: 'cs_v10',
          kind: 'escalation',
          payloadJson: JSON.stringify({ title: 'Root', message: 'Need decision' }),
          createdAt: '2026-12-26T10:02:00.000Z',
        });
        await upgraded.repos.botPendingWakes.insert({
          id: 'bpw_1',
          workspaceId: 'ws_v10',
          botId: 'bot_v10',
          conversationId: 'conv_v10',
          sourceCodeSessionId: 'cs_v10',
          kind: 'completed',
          payloadJson: JSON.stringify({ title: 'Root', summary: 'Done' }),
          createdAt: '2026-12-26T10:01:00.000Z',
        });
        expect(
          (await upgraded.repos.botPendingWakes.listByTarget('bot_v10', 'conv_v10')).map(
            (w) => w.id,
          ),
        ).toEqual(['bpw_1', 'bpw_2']);
        expect(await upgraded.repos.botPendingWakes.deleteByIds(['bpw_1'])).toBe(1);
        expect(
          (await upgraded.repos.botPendingWakes.listByWorkspace('ws_v10')).map((w) => w.id),
        ).toEqual(['bpw_2']);
        expect(await upgraded.repos.botPendingWakes.deleteByTarget('bot_v10', 'conv_v10')).toBe(1);
        expect(await upgraded.repos.botPendingWakes.listByTarget('bot_v10', 'conv_v10')).toEqual(
          [],
        );

        // bot_autonomous_state atomic increments, pause flag, and resets
        expect(await upgraded.repos.botAutonomousState.get('bot_v10', 'conv_v10')).toBeNull();
        const s1 = await upgraded.repos.botAutonomousState.incrementCycleCount(
          'ws_v10',
          'bot_v10',
          'conv_v10',
        );
        expect(s1.cycleCount).toBe(1);
        expect(s1.cyclePaused).toBe(false);
        const s2 = await upgraded.repos.botAutonomousState.incrementUnattendedDispatchCount(
          'ws_v10',
          'bot_v10',
          'conv_v10',
          3,
        );
        expect(s2.cycleCount).toBe(1);
        expect(s2.unattendedDispatchCount).toBe(3);

        const sPaused = await upgraded.repos.botAutonomousState.setCyclePaused(
          'ws_v10',
          'bot_v10',
          'conv_v10',
          true,
        );
        expect(sPaused.cyclePaused).toBe(true);
        expect(
          await upgraded.repos.botAutonomousState.listPausedByConversation('ws_v10', 'conv_v10'),
        ).toHaveLength(1);
        expect(
          await upgraded.repos.botAutonomousState.listPausedByWorkspace('ws_v10'),
        ).toHaveLength(1);

        await upgraded.repos.botAutonomousState.reset('bot_v10', 'conv_v10');
        const sReset = await upgraded.repos.botAutonomousState.get('bot_v10', 'conv_v10');
        expect(sReset?.cycleCount).toBe(0);
        expect(sReset?.cyclePaused).toBe(false);
        expect(sReset?.unattendedDispatchCount).toBe(0);

        await upgraded.repos.botAutonomousState.incrementCycleCount(
          'ws_v10',
          'bot_v10',
          'conv_v10',
        );
        expect(
          await upgraded.repos.botAutonomousState.resetForConversation('ws_v10', 'conv_v10'),
        ).toBe(1);
        expect(
          (await upgraded.repos.botAutonomousState.get('bot_v10', 'conv_v10'))?.cycleCount,
        ).toBe(0);
      } finally {
        await upgraded.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('binds staged Attachments atomically and indexes filenames for search', async () => {
    await storage.repos.workspaces.upsert({
      id: 'ws_att',
      name: 'Default Workspace',
      rootPath: '/tmp/singularity-att',
      baseSystemPrompt: DEFAULT_APP_BASE_PROMPT,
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
    });
    await storage.repos.conversations.upsert({
      id: 'conv_att',
      workspaceId: 'ws_att',
      kind: 'direct_chat',
      title: 'files',
      topic: '',
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: null,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    await storage.repos.conversations.upsert({
      id: 'conv_other',
      workspaceId: 'ws_att',
      kind: 'direct_chat',
      title: 'other',
      topic: '',
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: null,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    await storage.repos.attachments.insertStaged({
      id: 'att_1',
      workspaceId: 'ws_att',
      conversationId: 'conv_att',
      messageId: null,
      filename: 'notes.md',
      mimeType: 'text/markdown',
      kind: 'text',
      byteSize: 12,
      relativePath: 'conversations/conv_att/attachments/att_1/notes.md',
      createdAt: now,
      expiresAt: '2026-12-14T12:00:00.000Z',
    });
    await storage.repos.attachments.insertStaged({
      id: 'att_other',
      workspaceId: 'ws_att',
      conversationId: 'conv_other',
      messageId: null,
      filename: 'other.md',
      mimeType: 'text/markdown',
      kind: 'text',
      byteSize: 8,
      relativePath: 'conversations/conv_other/attachments/att_other/other.md',
      createdAt: now,
      expiresAt: '2026-12-14T12:00:00.000Z',
    });

    const cross = await storage.repos.attachments.bindToMessage({
      workspaceId: 'ws_att',
      conversationId: 'conv_att',
      messageId: 'msg_missing',
      attachmentIds: ['att_other'],
      nowIso: now,
    });
    expect(cross.ok).toBe(false);
    if (!cross.ok) expect(cross.status).toBe(400);

    await storage.repos.messages.upsert({
      id: 'msg_att',
      workspaceId: 'ws_att',
      conversationId: 'conv_att',
      actor: { kind: 'human', id: 'human_1' },
      turnId: null,
      providerProfileId: null,
      status: 'completed',
      contentMd: '',
      blocks: [],
      attachments: [],
      traceId: null,
      hopCount: 0,
      parentDelegationId: null,
      createdAt: now,
      updatedAt: now,
    });

    const bound = await storage.transaction(async (repos) =>
      repos.attachments.bindToMessage({
        workspaceId: 'ws_att',
        conversationId: 'conv_att',
        messageId: 'msg_att',
        attachmentIds: ['att_1'],
        nowIso: now,
      }),
    );
    expect(bound.ok).toBe(true);

    const hydrated = await storage.repos.messages.getById('msg_att');
    expect((hydrated?.attachments ?? []).map((attachment) => attachment.filename)).toEqual([
      'notes.md',
    ]);

    const hits = await storage.repos.messages.search('ws_att', 'notes.md');
    expect(hits.map((hit) => hit.messageId)).toContain('msg_att');

    const rebound = await storage.repos.attachments.bindToMessage({
      workspaceId: 'ws_att',
      conversationId: 'conv_att',
      messageId: 'msg_att',
      attachmentIds: ['att_1'],
      nowIso: now,
    });
    expect(rebound.ok).toBe(false);
    if (!rebound.ok) expect(rebound.status).toBe(409);
  });

  it('removes conversation Attachment directories when a Channel is deleted', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'singularity-att-del-'));
    try {
      await storage.repos.workspaces.upsert({
        id: 'ws_del',
        name: 'Default Workspace',
        rootPath: tmpRoot,
        baseSystemPrompt: DEFAULT_APP_BASE_PROMPT,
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
      });
      await storage.repos.conversations.upsert({
        id: 'chan_del',
        workspaceId: 'ws_del',
        kind: 'channel',
        title: 'launch',
        topic: '',
        parentConversationId: null,
        parentMessageId: null,
        defaultResponderBotId: null,
        archivedAt: null,
        createdAt: now,
        updatedAt: now,
      });
      const attachDir = path.join(tmpRoot, 'conversations', 'chan_del', 'attachments', 'att_x');
      fs.mkdirSync(attachDir, { recursive: true });
      fs.writeFileSync(path.join(attachDir, 'notes.md'), 'hello');

      const result = await storage.repos.conversations.deleteChannel('ws_del', 'chan_del');
      expect(result.status).toBe('deleted');
      expect(fs.existsSync(path.join(tmpRoot, 'conversations', 'chan_del'))).toBe(false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('applies Migration v14 (0014_bot_memory_and_session_rotation), filters FTS5 search by conversationIds, and persists memory garden runs', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'singularity-v14-'));
    const dbPath = path.join(tmpDir, 'test.db');
    const t0 = '2026-12-27T01:00:00.000Z';
    const t1 = '2026-12-27T02:00:00.000Z';
    const t2 = '2026-12-27T03:00:00.000Z';

    try {
      const raw = new Database(dbPath);
      configureSqlitePragmas(raw);
      raw.exec(`
        CREATE TABLE _singularity_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TEXT NOT NULL
        );
      `);
      for (const migration of SQLITE_MIGRATIONS.filter((m) => m.version <= 13)) {
        raw.exec(migration.sql);
        raw
          .prepare(
            'INSERT INTO _singularity_migrations (version, name, applied_at) VALUES (?, ?, ?)',
          )
          .run(migration.version, migration.name, t0);
      }
      for (const wsId of ['ws_v11', 'ws_other']) {
        raw
          .prepare(
            `INSERT INTO workspaces (id, name, root_path, base_system_prompt, max_autonomous_hops, isolation_global_enabled, settings_json, initialized, created_at, updated_at)
             VALUES (?, 'WS', '/tmp/ws', 'base', 6, 1, '{}', 1, ?, ?)`,
          )
          .run(wsId, t0, t0);
        raw
          .prepare(
            `INSERT INTO provider_profiles (id, workspace_id, driver_id, name, args_json, env_secret_refs_json, capabilities_json, auth_status, created_at, updated_at)
             VALUES (?, ?, 'agy', 'Agy', '[]', '{}', '{}', 'authenticated', ?, ?)`,
          )
          .run(`prof_${wsId}`, wsId, t0, t0);
        raw
          .prepare(
            `INSERT INTO bots (id, workspace_id, slug, name, description, avatar_json, default_provider_profile_id, instructions, override_base_prompt, autonomy_policy_json, isolation_enabled, mcp_overrides_json, skill_overrides_json, created_at, updated_at)
             VALUES (?, ?, 'alpha', 'Alpha', '', '{"kind":"horizon","value":"cobalt"}', ?, '', 0, '{"mode":"workspace_auto","rules":[]}', 1, '{}', '{}', ?, ?)`,
          )
          .run(`bot_${wsId}`, wsId, `prof_${wsId}`, t0, t0);
      }
      raw
        .prepare(
          `INSERT INTO bots (id, workspace_id, slug, name, description, avatar_json, default_provider_profile_id, instructions, override_base_prompt, autonomy_policy_json, isolation_enabled, mcp_overrides_json, skill_overrides_json, created_at, updated_at)
           VALUES ('bot_beta', 'ws_v11', 'beta', 'Beta', '', '{"kind":"horizon","value":"sage"}', 'prof_ws_v11', '', 0, '{"mode":"workspace_auto","rules":[]}', 1, '{}', '{}', ?, ?)`,
        )
        .run(t0, t0);
      raw
        .prepare(
          `INSERT INTO conversations (id, workspace_id, kind, title, topic, created_at, updated_at)
           VALUES ('ch_1', 'ws_v11', 'channel', 'General', '', ?, ?)`,
        )
        .run(t0, t0);
      raw
        .prepare(
          `INSERT INTO sessions (id, workspace_id, bot_id, context_type, context_id, provider_profile_id, acp_session_id, state, last_active_at, created_at)
           VALUES ('sess_v11', 'ws_v11', 'bot_ws_v11', 'channel', 'ch_1', 'prof_ws_v11', 'acp_1', 'parked', ?, ?)`,
        )
        .run(t0, t0);
      raw
        .prepare(
          `INSERT INTO routines (id, workspace_id, name, enabled, trigger_json, precheck_json, target_json, unattended_approval_mode, created_at, updated_at)
           VALUES ('rtn_v11', 'ws_v11', 'Legacy Routine', 1, '{"kind":"cron","expression":"0 9 * * *"}', NULL, '{"kind":"bot","botId":"bot_ws_v11","destination":{"kind":"direct_chat"},"promptTemplate":"Check status"}', 'pause_and_notify', ?, ?)`,
        )
        .run(t0, t0);

      runSqliteMigrations(raw);
      const versions = (
        raw.prepare('SELECT version FROM _singularity_migrations ORDER BY version').all() as {
          version: number;
        }[]
      ).map((r) => r.version);
      expect(versions).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
      raw.close();

      const upgraded = createSqliteStorageProvider({ dbPath });
      try {
        await upgraded.migrate();

        // Legacy routine without sessionMode deserializes to 'fresh'
        const legacyRoutine = await upgraded.repos.routines.getById('rtn_v11');
        expect(legacyRoutine?.target.kind).toBe('bot');
        if (legacyRoutine?.target.kind === 'bot') {
          expect(legacyRoutine.target.sessionMode).toBe('fresh');
        }

        // Upgraded Bot has default memorySettings and null garden metadata
        const bot0 = await upgraded.repos.bots.getById('bot_ws_v11');
        expect(bot0?.memorySettings).toEqual({
          rotationOverride: null,
          gardening: {
            enabled: true,
            cron: '0 3 * * 0',
            notifyOnContradictions: true,
          },
        });
        expect(bot0?.lastGardenedAt).toBeNull();
        expect(bot0?.lastGardenSummary).toBeNull();

        await upgraded.repos.bots.upsert({
          ...bot0!,
          memorySettings: {
            rotationOverride: { idleRotateHours: 12, maxTurnsPerSession: 20 },
            gardening: { enabled: true, cron: '0 4 * * 0', notifyOnContradictions: false },
          },
          lastGardenedAt: t1,
          lastGardenSummary: 'Consolidated 3 topic notes',
          updatedAt: t1,
        });
        const bot1 = await upgraded.repos.bots.getById('bot_ws_v11');
        expect(bot1?.memorySettings?.rotationOverride).toEqual({
          idleRotateHours: 12,
          maxTurnsPerSession: 20,
        });
        expect(bot1?.memorySettings?.gardening).toEqual({
          enabled: true,
          cron: '0 4 * * 0',
          notifyOnContradictions: false,
        });
        expect(bot1?.lastGardenedAt).toBe(t1);
        expect(bot1?.lastGardenSummary).toBe('Consolidated 3 topic notes');

        // Legacy caller omitting memorySettings/lastGardenedAt/lastGardenSummary preserves persisted fields
        const {
          memorySettings: _ms,
          lastGardenedAt: _lga,
          lastGardenSummary: _lgs,
          ...legacyBotShape
        } = bot1!;
        const botAfterLegacyUpsert = await upgraded.repos.bots.upsert({
          ...legacyBotShape,
          name: 'Alpha Renamed',
          updatedAt: t2,
        });
        expect(botAfterLegacyUpsert.lastGardenedAt).toBe(t1);
        expect(botAfterLegacyUpsert.lastGardenSummary).toBe('Consolidated 3 topic notes');
        expect(botAfterLegacyUpsert.memorySettings?.rotationOverride).toEqual({
          idleRotateHours: 12,
          maxTurnsPerSession: 20,
        });

        // Upgraded session has turnCount=0, rotatedAt=null, lastRotatedMessageId=null
        const sess0 = await upgraded.repos.sessions.getByKey(
          'ws_v11',
          'bot_ws_v11',
          'channel',
          'ch_1',
        );
        expect(sess0?.turnCount).toBe(0);
        expect(sess0?.rotatedAt).toBeNull();
        expect(sess0?.lastRotatedMessageId).toBeNull();

        await upgraded.repos.sessions.upsert({
          ...sess0!,
          turnCount: 7,
          rotatedAt: t1,
          lastRotatedMessageId: 'msg_rot_1',
          lastActiveAt: t1,
        });
        const sess1 = await upgraded.repos.sessions.getByKey(
          'ws_v11',
          'bot_ws_v11',
          'channel',
          'ch_1',
        );
        expect(sess1?.turnCount).toBe(7);
        expect(sess1?.rotatedAt).toBe(t1);
        expect(sess1?.lastRotatedMessageId).toBe('msg_rot_1');

        // Legacy session upsert omitting rotation fields preserves persisted turnCount/rotatedAt/lastRotatedMessageId
        const {
          turnCount: _tc,
          rotatedAt: _ra,
          lastRotatedMessageId: _lrm,
          ...legacySessionShape
        } = sess1!;
        const sessAfterPark = await upgraded.repos.sessions.upsert({
          ...legacySessionShape,
          state: 'warm',
          lastActiveAt: t2,
        });
        expect(sessAfterPark.turnCount).toBe(7);
        expect(sessAfterPark.rotatedAt).toBe(t1);
        expect(sessAfterPark.lastRotatedMessageId).toBe('msg_rot_1');

        // Multi-bot channel session listing
        await upgraded.repos.sessions.upsert({
          id: 'sess_beta_ch1',
          workspaceId: 'ws_v11',
          botId: 'bot_beta',
          contextType: 'channel',
          contextId: 'ch_1',
          providerProfileId: 'prof_ws_v11',
          acpSessionId: 'acp_beta',
          state: 'parked',
          turnCount: 2,
          rotatedAt: null,
          lastRotatedMessageId: null,
          lastActiveAt: t1,
          createdAt: t1,
        });
        await upgraded.repos.sessions.upsert({
          id: 'sess_other_code',
          workspaceId: 'ws_v11',
          botId: null,
          contextType: 'code_session',
          contextId: 'ch_1',
          providerProfileId: 'prof_ws_v11',
          acpSessionId: null,
          state: 'parked',
          lastActiveAt: t2,
          createdAt: t2,
        });
        const channelSessions = await upgraded.repos.sessions.listByConversation('ws_v11', 'ch_1');
        expect(channelSessions.map((s) => s.botId)).toEqual(['bot_ws_v11', 'bot_beta']);

        // MessageRepository.search conversationIds ACL filtering
        await upgraded.repos.conversations.upsert({
          id: 'dc_alpha',
          workspaceId: 'ws_v11',
          kind: 'direct_chat',
          title: 'Alpha',
          topic: '',
          parentConversationId: null,
          parentMessageId: null,
          defaultResponderBotId: 'bot_ws_v11',
          archivedAt: null,
          createdAt: t0,
          updatedAt: t0,
        });
        await upgraded.repos.conversations.upsert({
          id: 'dc_beta',
          workspaceId: 'ws_v11',
          kind: 'direct_chat',
          title: 'Beta',
          topic: '',
          parentConversationId: null,
          parentMessageId: null,
          defaultResponderBotId: 'bot_beta',
          archivedAt: null,
          createdAt: t0,
          updatedAt: t0,
        });
        await upgraded.repos.messages.upsert({
          id: 'm_ch1',
          workspaceId: 'ws_v11',
          conversationId: 'ch_1',
          actor: { kind: 'human', id: 'owner' },
          turnId: null,
          providerProfileId: null,
          status: 'completed',
          contentMd: 'Quarterly budget roadmap in channel',
          blocks: [],
          traceId: null,
          hopCount: 0,
          parentDelegationId: null,
          createdAt: t0,
          updatedAt: t0,
        });
        await upgraded.repos.messages.upsert({
          id: 'm_alpha',
          workspaceId: 'ws_v11',
          conversationId: 'dc_alpha',
          actor: { kind: 'bot', id: 'bot_ws_v11' },
          turnId: null,
          providerProfileId: null,
          status: 'completed',
          contentMd: 'Private alpha budget draft',
          blocks: [],
          traceId: null,
          hopCount: 0,
          parentDelegationId: null,
          createdAt: t1,
          updatedAt: t1,
        });
        await upgraded.repos.messages.upsert({
          id: 'm_beta',
          workspaceId: 'ws_v11',
          conversationId: 'dc_beta',
          actor: { kind: 'bot', id: 'bot_beta' },
          turnId: null,
          providerProfileId: null,
          status: 'completed',
          contentMd: 'Secret beta budget notes',
          blocks: [],
          traceId: null,
          hopCount: 0,
          parentDelegationId: null,
          createdAt: t2,
          updatedAt: t2,
        });

        expect(
          (await upgraded.repos.messages.search('ws_v11', 'budget')).map((h) => h.messageId).sort(),
        ).toEqual(['m_alpha', 'm_beta', 'm_ch1']);
        expect(
          (
            await upgraded.repos.messages.search('ws_v11', 'budget', 25, {
              conversationIds: ['ch_1', 'dc_alpha'],
            })
          )
            .map((h) => h.messageId)
            .sort(),
        ).toEqual(['m_alpha', 'm_ch1']);
        expect(
          await upgraded.repos.messages.search('ws_v11', 'budget', 25, { conversationIds: [] }),
        ).toEqual([]);

        // MemoryGardenRunRepository CRUD + markRunningFailedOnBoot
        await upgraded.repos.memoryGardenRuns.upsert({
          id: 'mg_done',
          workspaceId: 'ws_v11',
          botId: 'bot_ws_v11',
          trigger: 'scheduled',
          status: 'completed',
          summary: 'Archived 1 stale note',
          filesUpdated: 2,
          filesArchived: 1,
          contradictionsFlagged: 0,
          error: null,
          startedAt: t0,
          finishedAt: t0,
        });
        await upgraded.repos.memoryGardenRuns.upsert({
          id: 'mg_running',
          workspaceId: 'ws_v11',
          botId: 'bot_ws_v11',
          trigger: 'manual',
          status: 'running',
          summary: '',
          filesUpdated: 0,
          filesArchived: 0,
          contradictionsFlagged: 0,
          error: null,
          startedAt: t1,
          finishedAt: null,
        });
        await upgraded.repos.memoryGardenRuns.upsert({
          id: 'mg_other_ws',
          workspaceId: 'ws_other',
          botId: 'bot_ws_other',
          trigger: 'scheduled',
          status: 'running',
          summary: '',
          filesUpdated: 0,
          filesArchived: 0,
          contradictionsFlagged: 0,
          error: null,
          startedAt: t1,
          finishedAt: null,
        });

        expect((await upgraded.repos.memoryGardenRuns.getById('mg_done'))?.filesArchived).toBe(1);
        expect(
          (await upgraded.repos.memoryGardenRuns.getRunningByBot('ws_v11', 'bot_ws_v11'))?.id,
        ).toBe('mg_running');
        expect(
          (await upgraded.repos.memoryGardenRuns.listByBot('ws_v11', 'bot_ws_v11')).map(
            (r) => r.id,
          ),
        ).toEqual(['mg_running', 'mg_done']);
        expect(
          (await upgraded.repos.memoryGardenRuns.listByBot('ws_v11', 'bot_ws_v11', 1)).map(
            (r) => r.id,
          ),
        ).toEqual(['mg_running']);

        expect(await upgraded.repos.memoryGardenRuns.markRunningFailedOnBoot('ws_v11')).toBe(1);
        const recoveredRun = await upgraded.repos.memoryGardenRuns.getById('mg_running');
        expect(recoveredRun?.status).toBe('failed');
        expect(recoveredRun?.error).toBe('Interrupted by daemon restart');
        expect(recoveredRun?.finishedAt).not.toBeNull();
        expect(
          await upgraded.repos.memoryGardenRuns.getRunningByBot('ws_v11', 'bot_ws_v11'),
        ).toBeNull();
        // Completed run and other workspace's running run remain untouched
        expect((await upgraded.repos.memoryGardenRuns.getById('mg_done'))?.status).toBe(
          'completed',
        );
        expect((await upgraded.repos.memoryGardenRuns.getById('mg_other_ws'))?.status).toBe(
          'running',
        );
      } finally {
        await upgraded.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('persists reported turn usage and latest session context without inventing quota', async () => {
    await storage.repos.workspaces.upsert({
      id: 'ws_usage',
      name: 'Usage Workspace',
      rootPath: '/tmp/singularity-usage',
      baseSystemPrompt: DEFAULT_APP_BASE_PROMPT,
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
    });
    await storage.repos.providerProfiles.upsert({
      id: 'prof_usage',
      workspaceId: 'ws_usage',
      driverId: 'agy',
      name: 'Antigravity Personal',
      commandOverride: null,
      args: ['acp', '--stdio'],
      defaultModel: null,
      envSecretRefs: {},
      capabilities: {
        supportsLoadSession: true,
        supportsSystemPrompt: 'append',
        supportsMcpStdio: true,
        supportsMcpHttp: false,
        supportsMultimodal: true,
        supportsModelSelection: true,
        supportsPermissionRequests: true,
      },
      authStatus: 'authenticated',
      createdAt: now,
      updatedAt: now,
    });
    await storage.repos.conversations.upsert({
      id: 'conv_usage',
      workspaceId: 'ws_usage',
      kind: 'direct_chat',
      title: 'Usage chat',
      topic: '',
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: null,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    await storage.repos.messages.upsert({
      id: 'msg_usage',
      workspaceId: 'ws_usage',
      conversationId: 'conv_usage',
      actor: { kind: 'bot', id: 'bot_usage', displayName: 'Usage Bot' },
      turnId: 'turn_usage',
      providerProfileId: 'prof_usage',
      status: 'completed',
      contentMd: 'Done',
      blocks: [],
      traceId: null,
      hopCount: 0,
      parentDelegationId: null,
      usage: { inputTokens: 11, outputTokens: 4, totalTokens: 15 },
      createdAt: now,
      updatedAt: now,
    });
    await storage.repos.messages.upsert({
      id: 'msg_usage',
      workspaceId: 'ws_usage',
      conversationId: 'conv_usage',
      actor: { kind: 'bot', id: 'bot_usage', displayName: 'Usage Bot' },
      turnId: 'turn_usage',
      providerProfileId: 'prof_usage',
      status: 'completed',
      contentMd: 'Done again',
      blocks: [],
      traceId: null,
      hopCount: 0,
      parentDelegationId: null,
      createdAt: now,
      updatedAt: now,
    });

    const saved = await storage.repos.messages.getById('msg_usage');
    expect(saved?.usage).toEqual({ inputTokens: 11, outputTokens: 4, totalTokens: 15 });

    await storage.repos.providerUsage.upsertContext({
      providerProfileId: 'prof_usage',
      workspaceId: 'ws_usage',
      used: 1500,
      size: 8000,
      cost: null,
      updatedAt: now,
    });

    const series = await storage.repos.providerUsage.listTurnUsage('ws_usage');
    expect(series).toEqual([
      {
        messageId: 'msg_usage',
        providerProfileId: 'prof_usage',
        source: 'conversation',
        recordedAt: now,
        usage: { inputTokens: 11, outputTokens: 4, totalTokens: 15 },
      },
    ]);
    expect(await storage.repos.providerUsage.listContext('ws_usage')).toEqual([
      {
        providerProfileId: 'prof_usage',
        workspaceId: 'ws_usage',
        used: 1500,
        size: 8000,
        cost: null,
        updatedAt: now,
      },
    ]);

    await storage.repos.messages.upsert({
      id: 'msg_no_usage',
      workspaceId: 'ws_usage',
      conversationId: 'conv_usage',
      actor: { kind: 'bot', id: 'bot_usage', displayName: 'Usage Bot' },
      turnId: 'turn_no_usage',
      providerProfileId: 'prof_usage',
      status: 'completed',
      contentMd: 'No usage reported',
      blocks: [],
      traceId: null,
      hopCount: 0,
      parentDelegationId: null,
      createdAt: now,
      updatedAt: now,
    });
    expect(await storage.repos.messages.getById('msg_no_usage')).toMatchObject({
      id: 'msg_no_usage',
    });
    expect((await storage.repos.messages.getById('msg_no_usage'))?.usage ?? null).toBeNull();
    expect(await storage.repos.providerUsage.listTurnUsage('ws_usage')).toEqual([
      {
        messageId: 'msg_usage',
        providerProfileId: 'prof_usage',
        source: 'conversation',
        recordedAt: now,
        usage: { inputTokens: 11, outputTokens: 4, totalTokens: 15 },
      },
    ]);
  });

  it('lists turn usage with SQL ORDER BY/LIMIT and batches Agent child counts', async () => {
    const workspaceId = 'ws_perf';
    const t0 = '2026-12-20T10:00:00.000Z';
    const t1 = '2026-12-20T10:01:00.000Z';
    const t2 = '2026-12-20T10:02:00.000Z';
    await storage.repos.workspaces.upsert({
      id: workspaceId,
      name: 'Perf Workspace',
      rootPath: '/tmp/singularity-perf',
      baseSystemPrompt: DEFAULT_APP_BASE_PROMPT,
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
      createdAt: t0,
      updatedAt: t0,
    });
    await storage.repos.providerProfiles.upsert({
      id: 'prof_perf',
      workspaceId,
      driverId: 'agy',
      name: 'Perf Profile',
      commandOverride: null,
      args: ['acp', '--stdio'],
      defaultModel: null,
      envSecretRefs: {},
      capabilities: {
        supportsLoadSession: true,
        supportsSystemPrompt: 'append',
        supportsMcpStdio: true,
        supportsMcpHttp: false,
        supportsMultimodal: true,
        supportsModelSelection: true,
        supportsPermissionRequests: true,
      },
      authStatus: 'authenticated',
      createdAt: t0,
      updatedAt: t0,
    });
    await storage.repos.conversations.upsert({
      id: 'conv_perf',
      workspaceId,
      kind: 'direct_chat',
      title: 'Perf chat',
      topic: '',
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: null,
      archivedAt: null,
      createdAt: t0,
      updatedAt: t0,
    });
    for (const [id, createdAt, total] of [
      ['msg_old', t0, 1],
      ['msg_mid', t1, 2],
      ['msg_new', t2, 3],
    ] as const) {
      await storage.repos.messages.upsert({
        id,
        workspaceId,
        conversationId: 'conv_perf',
        actor: { kind: 'bot', id: 'bot_perf', displayName: 'Perf Bot' },
        turnId: `turn_${id}`,
        providerProfileId: 'prof_perf',
        status: 'completed',
        contentMd: id,
        blocks: [],
        traceId: null,
        hopCount: 0,
        parentDelegationId: null,
        usage: { inputTokens: total, outputTokens: 1, totalTokens: total + 1 },
        createdAt,
        updatedAt: createdAt,
      });
    }

    const limited = await storage.repos.providerUsage.listTurnUsage(workspaceId, { limit: 2 });
    expect(limited.map((point) => point.messageId)).toEqual(['msg_mid', 'msg_new']);

    const parent = await storage.repos.codeSessions.upsert({
      id: 'cs_parent',
      workspaceId,
      parentCodeSessionId: null,
      title: 'Parent',
      slug: 'parent',
      lifecycle: 'collaborative',
      providerProfileId: 'prof_perf',
      model: null,
      effort: null,
      autonomyPolicy: 'code_default',
      codeMode: 'off',
      status: 'active',
      briefJson: null,
      linkedConversationId: null,
      linkedBotId: null,
      createdAt: t0,
      updatedAt: t0,
    });
    await storage.repos.codeSessions.upsert({
      ...parent,
      id: 'cs_child_a',
      parentCodeSessionId: parent.id,
      title: 'Child A',
      slug: 'child-a',
      createdAt: t1,
      updatedAt: t1,
    });
    await storage.repos.codeSessions.upsert({
      ...parent,
      id: 'cs_child_b',
      parentCodeSessionId: parent.id,
      title: 'Child B',
      slug: 'child-b',
      createdAt: t2,
      updatedAt: t2,
    });

    const listed = await storage.repos.codeSessions.list(workspaceId);
    expect(listed.find((session) => session.id === 'cs_parent')?.childCount).toBe(2);
    expect(listed.find((session) => session.id === 'cs_child_a')?.childCount).toBe(0);
  });

  it('migrates v16 databases idempotently to 0017, round-trips codeSessions actor/cwd, and supports agentRuns CRUD & boot recovery', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'singularity-m1-v16-'));
    const dbPath = path.join(tmpDir, 'v16.db');
    const t0 = '2026-12-20T10:00:00.000Z';
    const t1 = '2026-12-20T10:01:00.000Z';
    const t2 = '2026-12-20T10:02:00.000Z';
    const t3 = '2026-12-20T10:03:00.000Z';

    try {
      const raw = new Database(dbPath);
      configureSqlitePragmas(raw);
      raw.exec(`
        CREATE TABLE _singularity_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TEXT NOT NULL
        );
      `);
      for (const migration of SQLITE_MIGRATIONS.filter((m) => m.version <= 16)) {
        raw.exec(migration.sql);
        raw
          .prepare(
            'INSERT INTO _singularity_migrations (version, name, applied_at) VALUES (?, ?, ?)',
          )
          .run(migration.version, migration.name, t0);
      }

      raw
        .prepare(
          `INSERT INTO workspaces (id, name, root_path, base_system_prompt, max_autonomous_hops, isolation_global_enabled, settings_json, initialized, created_at, updated_at)
           VALUES ('ws_v16', 'V16 Workspace', '/tmp/ws-v16', ?, 6, 1, '{}', 1, ?, ?)`,
        )
        .run(DEFAULT_APP_BASE_PROMPT, t0, t0);
      raw
        .prepare(
          `INSERT INTO workspaces (id, name, root_path, base_system_prompt, max_autonomous_hops, isolation_global_enabled, settings_json, initialized, created_at, updated_at)
           VALUES ('ws_other16', 'Other Workspace', '/tmp/ws-other16', ?, 6, 1, '{}', 1, ?, ?)`,
        )
        .run(DEFAULT_APP_BASE_PROMPT, t0, t0);
      raw
        .prepare(
          `INSERT INTO provider_profiles (id, workspace_id, driver_id, name, command_override, args_json, default_model, env_secret_refs_json, capabilities_json, auth_status, created_at, updated_at)
           VALUES ('prof_v16', 'ws_v16', 'codex', 'Codex', NULL, '[]', NULL, '{}', '{}', 'authenticated', ?, ?)`,
        )
        .run(t0, t0);
      raw
        .prepare(
          `INSERT INTO provider_profiles (id, workspace_id, driver_id, name, command_override, args_json, default_model, env_secret_refs_json, capabilities_json, auth_status, created_at, updated_at)
           VALUES ('prof_other16', 'ws_other16', 'codex', 'Codex Other', NULL, '[]', NULL, '{}', '{}', 'authenticated', ?, ?)`,
        )
        .run(t0, t0);
      raw
        .prepare(
          `INSERT INTO code_sessions (id, workspace_id, title, slug, provider_profile_id, created_at, updated_at)
           VALUES ('cs_legacy_v16', 'ws_v16', 'Legacy Human Agent', 'legacy-human', 'prof_v16', ?, ?)`,
        )
        .run(t0, t0);
      raw
        .prepare(
          `INSERT INTO code_messages (id, workspace_id, code_session_id, author_kind, content_md, created_at)
           VALUES ('cmsg_legacy_v16', 'ws_v16', 'cs_legacy_v16', 'human', 'Existing message survives rebuild', ?)`,
        )
        .run(t0);

      // Run migration 17 twice to verify idempotency
      runSqliteMigrations(raw);
      runSqliteMigrations(raw);
      const versions = (
        raw.prepare('SELECT version FROM _singularity_migrations ORDER BY version').all() as {
          version: number;
        }[]
      ).map((r) => r.version);
      expect(versions).toEqual(SQLITE_MIGRATIONS.map((m) => m.version));
      raw.close();

      const upgraded = createSqliteStorageProvider({ dbPath });
      try {
        await upgraded.migrate();

        // Legacy code_session gets backfilled defaults and preserves referencing child rows
        const legacy = await upgraded.repos.codeSessions.getById('cs_legacy_v16');
        expect(legacy?.createdByActorKind).toBe('human');
        expect(legacy?.createdByActorId).toBeNull();
        expect(legacy?.externalCwd).toBeNull();
        expect(legacy?.readOnly).toBe(false);
        expect(legacy?.approvalRules).toEqual([]);
        expect(legacy?.implementationStartedAt).toBeNull();
        expect(legacy?.implementationCodeSessionId).toBeNull();
        const legacyMsgs = await upgraded.repos.codeMessages.listByCodeSession('cs_legacy_v16');
        expect(legacyMsgs.messages.map((m) => m.id)).toEqual(['cmsg_legacy_v16']);

        // Backwards-compatible upsert without actor/cwd fields preserves defaults & updates cleanly
        await upgraded.repos.codeSessions.upsert({
          ...legacy!,
          title: 'Legacy Renamed',
          updatedAt: t1,
        });
        expect((await upgraded.repos.codeSessions.getById('cs_legacy_v16'))?.title).toBe(
          'Legacy Renamed',
        );

        // Harness-created codeSession round-trips actor, externalCwd, and readOnly
        const harnessCs = await upgraded.repos.codeSessions.upsert({
          id: 'cs_harness_1',
          workspaceId: 'ws_v16',
          parentCodeSessionId: null,
          title: 'Review PR #58',
          slug: 'review-pr-58',
          lifecycle: 'collaborative',
          providerProfileId: 'prof_v16',
          model: 'gpt-5',
          effort: 'high',
          autonomyPolicy: 'code_default',
          codeMode: 'off',
          status: 'active',
          briefJson: null,
          linkedConversationId: null,
          linkedBotId: null,
          createdByActorKind: 'harness',
          createdByActorId: 'claude-code',
          externalCwd: '/tmp/repo/packages/core',
          readOnly: true,
          createdAt: t1,
          updatedAt: t1,
        });
        expect(harnessCs.createdByActorKind).toBe('harness');
        expect(harnessCs.createdByActorId).toBe('claude-code');
        expect(harnessCs.externalCwd).toBe('/tmp/repo/packages/core');
        expect(harnessCs.readOnly).toBe(true);
        expect((await upgraded.repos.codeSessions.getById('cs_harness_1'))?.readOnly).toBe(true);

        // last_turn_initiator accepts 'harness' after migration 17 CHECK expansion
        await upgraded.repos.codeSessions.setLastTurnInitiator('cs_harness_1', 'harness');
        expect((await upgraded.repos.codeSessions.getById('cs_harness_1'))?.lastTurnInitiator).toBe(
          'harness',
        );

        // Upsert omitting optional actor/cwd/readOnly fields preserves existing values
        const reupsertedHarness = await upgraded.repos.codeSessions.upsert({
          id: 'cs_harness_1',
          workspaceId: 'ws_v16',
          parentCodeSessionId: null,
          title: 'Review PR #58 (updated)',
          slug: 'review-pr-58',
          lifecycle: 'collaborative',
          providerProfileId: 'prof_v16',
          model: 'gpt-5',
          effort: 'high',
          autonomyPolicy: 'code_default',
          codeMode: 'off',
          status: 'active',
          briefJson: null,
          linkedConversationId: null,
          linkedBotId: null,
          createdAt: t1,
          updatedAt: t2,
        });
        expect(reupsertedHarness.createdByActorKind).toBe('harness');
        expect(reupsertedHarness.createdByActorId).toBe('claude-code');
        expect(reupsertedHarness.externalCwd).toBe('/tmp/repo/packages/core');
        expect(reupsertedHarness.readOnly).toBe(true);
        expect((await upgraded.repos.codeSessions.getById('cs_harness_1'))?.readOnly).toBe(true);

        // Explicitly setting readOnly: false updates read_only cleanly
        const writableHarness = await upgraded.repos.codeSessions.upsert({
          ...reupsertedHarness,
          readOnly: false,
          updatedAt: t2,
        });
        expect(writableHarness.readOnly).toBe(false);
        expect((await upgraded.repos.codeSessions.getById('cs_harness_1'))?.readOnly).toBe(false);

        // list({ createdByActorKind }) filter
        const harnessList = await upgraded.repos.codeSessions.list('ws_v16', {
          createdByActorKind: 'harness',
        });
        expect(harnessList.map((cs) => cs.id)).toEqual(['cs_harness_1']);
        const humanList = await upgraded.repos.codeSessions.list('ws_v16', {
          createdByActorKind: 'human',
        });
        expect(humanList.map((cs) => cs.id)).toEqual(['cs_legacy_v16']);

        // Other workspace code_session for boot recovery isolation check
        await upgraded.repos.codeSessions.upsert({
          id: 'cs_other_1',
          workspaceId: 'ws_other16',
          parentCodeSessionId: null,
          title: 'Other WS Harness',
          slug: 'other-ws-harness',
          lifecycle: 'collaborative',
          providerProfileId: 'prof_other16',
          model: null,
          effort: null,
          autonomyPolicy: 'code_default',
          codeMode: 'off',
          status: 'active',
          briefJson: null,
          linkedConversationId: null,
          linkedBotId: null,
          createdByActorKind: 'harness',
          createdByActorId: 'cursor',
          externalCwd: null,
          createdAt: t0,
          updatedAt: t0,
        });

        // AgentRunRepository CRUD
        const runDone = await upgraded.repos.agentRuns.create({
          id: 'run_done',
          workspaceId: 'ws_v16',
          codeSessionId: 'cs_harness_1',
          turnId: 'turn_1',
          initiatorKind: 'harness',
          initiatorId: 'claude-code',
          status: 'completed',
          output: 'All good',
          stopReason: 'end_turn',
          error: null,
          durationMs: 1200,
          toolCallCount: 3,
          startedAt: t0,
          completedAt: t0,
          updatedAt: t0,
        });
        expect(runDone.id).toBe('run_done');
        expect((await upgraded.repos.agentRuns.getById('run_done'))?.output).toBe('All good');
        expect(await upgraded.repos.agentRuns.getById('run_missing')).toBeNull();
        expect((await upgraded.repos.agentRuns.getByTurnId('cs_harness_1', 'turn_1'))?.id).toBe(
          'run_done',
        );
        expect(await upgraded.repos.agentRuns.getActiveByCodeSession('cs_harness_1')).toBeNull();

        await upgraded.repos.agentRuns.create({
          id: 'run_running',
          workspaceId: 'ws_v16',
          codeSessionId: 'cs_harness_1',
          turnId: 'turn_2',
          initiatorKind: 'harness',
          initiatorId: 'claude-code',
          status: 'running',
          output: null,
          stopReason: null,
          error: null,
          durationMs: 0,
          toolCallCount: 0,
          startedAt: t1,
          completedAt: null,
          updatedAt: t1,
        });
        // Same startedAt timestamp as run_running -> rowid DESC breaks tie so run_wait is newest
        await upgraded.repos.agentRuns.create({
          id: 'run_wait',
          workspaceId: 'ws_v16',
          codeSessionId: 'cs_harness_1',
          turnId: 'turn_3',
          initiatorKind: 'harness',
          initiatorId: 'claude-code',
          status: 'running',
          output: null,
          stopReason: null,
          error: null,
          durationMs: 0,
          toolCallCount: 0,
          startedAt: t1,
          completedAt: null,
          updatedAt: t1,
        });
        const updatedWait = await upgraded.repos.agentRuns.update('run_wait', {
          status: 'waiting_approval',
          toolCallCount: 1,
          updatedAt: t2,
        });
        expect(updatedWait?.status).toBe('waiting_approval');
        expect(updatedWait?.toolCallCount).toBe(1);
        expect(
          await upgraded.repos.agentRuns.update('run_missing', { status: 'failed' }),
        ).toBeNull();

        expect((await upgraded.repos.agentRuns.getActiveByCodeSession('cs_harness_1'))?.id).toBe(
          'run_wait',
        );
        expect(
          (await upgraded.repos.agentRuns.listByCodeSession('cs_harness_1')).map((r) => r.id),
        ).toEqual(['run_wait', 'run_running', 'run_done']);
        expect(
          (await upgraded.repos.agentRuns.listByCodeSession('cs_harness_1', 2)).map((r) => r.id),
        ).toEqual(['run_wait', 'run_running']);
        expect(
          (
            await upgraded.repos.agentRuns.listByWorkspace('ws_v16', { status: 'waiting_approval' })
          ).map((r) => r.id),
        ).toEqual(['run_wait']);

        // Other workspace active run must remain untouched by ws_v16 boot recovery
        await upgraded.repos.agentRuns.create({
          id: 'run_other_ws',
          workspaceId: 'ws_other16',
          codeSessionId: 'cs_other_1',
          turnId: 'turn_other',
          initiatorKind: 'harness',
          initiatorId: 'cursor',
          status: 'running',
          output: null,
          stopReason: null,
          error: null,
          durationMs: 0,
          toolCallCount: 0,
          startedAt: t1,
          completedAt: null,
          updatedAt: t1,
        });

        // markActiveInterruptedOnBoot transitions running + waiting_approval -> interrupted
        expect(await upgraded.repos.agentRuns.markActiveInterruptedOnBoot('ws_v16', t3)).toBe(2);
        const recoveredRunning = await upgraded.repos.agentRuns.getById('run_running');
        expect(recoveredRunning?.status).toBe('interrupted');
        expect(recoveredRunning?.error).toBe('daemon_restarted');
        expect(recoveredRunning?.completedAt).toBe(t3);
        expect(recoveredRunning?.updatedAt).toBe(t3);

        const recoveredWait = await upgraded.repos.agentRuns.getById('run_wait');
        expect(recoveredWait?.status).toBe('interrupted');
        expect(recoveredWait?.error).toBe('daemon_restarted');
        expect(recoveredWait?.completedAt).toBe(t3);

        // Terminal run and other workspace's active run remain untouched
        expect((await upgraded.repos.agentRuns.getById('run_done'))?.status).toBe('completed');
        expect((await upgraded.repos.agentRuns.getById('run_other_ws'))?.status).toBe('running');
        expect(await upgraded.repos.agentRuns.getActiveByCodeSession('cs_harness_1')).toBeNull();

        // Cascade delete on parent code_sessions removes agent_runs rows
        await upgraded.repos.codeSessions.delete('cs_harness_1');
        expect(await upgraded.repos.agentRuns.getById('run_done')).toBeNull();
        expect(await upgraded.repos.agentRuns.getById('run_running')).toBeNull();
        expect(await upgraded.repos.agentRuns.getById('run_wait')).toBeNull();
      } finally {
        await upgraded.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('serializes top-level claimWriterLocks against concurrent storage.transaction rollbacks without deadlocking in-transaction calls (MAJOR-2)', async () => {
    await storage.repos.workspaces.upsert({
      id: 'ws_race',
      name: 'Race WS',
      rootPath: '/tmp/singularity-race',
      baseSystemPrompt: DEFAULT_APP_BASE_PROMPT,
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
    });
    await storage.repos.providerProfiles.upsert({
      id: 'prof_race',
      workspaceId: 'ws_race',
      driverId: 'codex',
      name: 'Codex',
      commandOverride: null,
      args: [],
      defaultModel: null,
      envSecretRefs: {},
      capabilities: {
        supportsLoadSession: true,
        supportsSystemPrompt: 'append',
        supportsMcpStdio: true,
        supportsMcpHttp: false,
        supportsMultimodal: false,
        supportsModelSelection: true,
        supportsPermissionRequests: true,
      },
      authStatus: 'authenticated',
      createdAt: now,
      updatedAt: now,
    });
    await storage.repos.projects.upsert({
      id: 'proj_race',
      workspaceId: 'ws_race',
      name: 'race-repo',
      rootPath: '/tmp/race-repo',
      primaryWorktreeId: null,
      defaultBranch: 'main',
      createdAt: now,
    });
    await storage.repos.worktrees.upsert({
      id: 'wt_race',
      workspaceId: 'ws_race',
      projectId: 'proj_race',
      origin: 'mounted',
      path: '/tmp/race-repo',
      branch: 'main',
      createdByCodeSessionId: null,
      createdAt: now,
    });

    for (const [id, title] of [
      ['cs_race_a', 'Session A'],
      ['cs_race_b', 'Session B'],
    ] as const) {
      await storage.repos.codeSessions.upsert({
        id,
        workspaceId: 'ws_race',
        parentCodeSessionId: null,
        title,
        slug: id,
        lifecycle: 'collaborative',
        providerProfileId: 'prof_race',
        model: null,
        effort: null,
        autonomyPolicy: 'code_default',
        codeMode: 'off',
        status: 'active',
        briefJson: null,
        linkedConversationId: null,
        linkedBotId: null,
        createdAt: now,
        updatedAt: now,
      });
      await storage.repos.codeSessions.upsertMount({
        workspaceId: 'ws_race',
        codeSessionId: id,
        worktreeId: 'wt_race',
        role: 'reader',
        mountedAt: now,
      });
    }

    // Part 1: Exact MAJOR-2 reproduction — Coroutine A holds storage.transaction across an await
    // doing unrelated work and then throws (rolling back), while Coroutine B concurrently calls
    // top-level storage.repos.codeSessions.claimWriterLocks(...). Without txQueue serialization,
    // B's sqlite.transaction().immediate() would silently demote to a SAVEPOINT inside A and get
    // wiped out when A rolls back.
    let signalTx1Entered!: () => void;
    const tx1Entered = new Promise<void>((resolve) => {
      signalTx1Entered = resolve;
    });
    let releaseTx1!: () => void;
    const tx1Gate = new Promise<void>((resolve) => {
      releaseTx1 = resolve;
    });

    const tx1 = storage.transaction(async (repos) => {
      await repos.auditLogs.append({
        id: 'aud_race_rollback_1',
        workspaceId: 'ws_race',
        actor: { kind: 'human', id: 'u1' },
        action: 'race.tx_1',
        targetType: 'code_session',
        targetId: 'cs_race_a',
        detail: {},
        createdAt: now,
      });
      signalTx1Entered();
      await tx1Gate;
      throw new Error('rollback coroutine A1');
    });

    await tx1Entered;

    let claimB1Settled = false;
    const claimB1Promise = storage.repos.codeSessions
      .claimWriterLocks('cs_race_b', ['wt_race'])
      .then((res) => {
        claimB1Settled = true;
        return res;
      });

    // Give microtasks & timers a turn: claimB1 must wait on txQueue instead of running inside tx1
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(claimB1Settled).toBe(false);

    releaseTx1();
    await expect(tx1).rejects.toThrow('rollback coroutine A1');

    // B's writer lock commits cleanly after A's rollback and survives intact
    expect(await claimB1Promise).toEqual({ ok: true });
    expect(await storage.repos.auditLogs.listRecent('ws_race')).toEqual([]);
    expect((await storage.repos.codeSessions.listMounts('cs_race_b'))[0]?.role).toBe('writer');

    // Release B's lock before Part 2
    expect(await storage.repos.codeSessions.releaseWriterLocks('cs_race_b')).toBe(1);

    // Part 2: Calling claimWriterLocks from INSIDE storage.transaction must NOT deadlock,
    // rolls back with its own transaction on failure, and never causes a phantom conflict for a
    // concurrent top-level caller waiting on txQueue.
    let signalTx2Entered!: () => void;
    const tx2Entered = new Promise<void>((resolve) => {
      signalTx2Entered = resolve;
    });
    let releaseTx2!: () => void;
    const tx2Gate = new Promise<void>((resolve) => {
      releaseTx2 = resolve;
    });

    const tx2 = storage.transaction(async (repos) => {
      const claimInsideA = await repos.codeSessions.claimWriterLocks('cs_race_a', ['wt_race']);
      expect(claimInsideA).toEqual({ ok: true });
      signalTx2Entered();
      await tx2Gate;
      throw new Error('rollback coroutine A2');
    });

    await tx2Entered;

    let claimB2Settled = false;
    const claimB2Promise = storage.repos.codeSessions
      .claimWriterLocks('cs_race_b', ['wt_race'])
      .then((res) => {
        claimB2Settled = true;
        return res;
      });

    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(claimB2Settled).toBe(false);

    releaseTx2();
    await expect(tx2).rejects.toThrow('rollback coroutine A2');

    expect(await claimB2Promise).toEqual({ ok: true });
    const mountsA = await storage.repos.codeSessions.listMounts('cs_race_a');
    const mountsB = await storage.repos.codeSessions.listMounts('cs_race_b');
    expect(mountsA[0]?.role).toBe('reader');
    expect(mountsB[0]?.role).toBe('writer');
  });

  it('rolls back disableForeignKeys migrations atomically when PRAGMA foreign_key_check detects a violation (MINOR-1)', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'singularity-fk-rollback-'));
    const dbPath = path.join(tmpDir, 'fk-broken.db');

    try {
      const raw = new Database(dbPath);
      configureSqlitePragmas(raw);
      raw.exec(`
        CREATE TABLE _singularity_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TEXT NOT NULL
        );
      `);
      for (const migration of SQLITE_MIGRATIONS.filter((m) => m.version <= 16)) {
        raw.exec(migration.sql);
        raw
          .prepare(
            'INSERT INTO _singularity_migrations (version, name, applied_at) VALUES (?, ?, ?)',
          )
          .run(migration.version, migration.name, now);
      }

      raw
        .prepare(
          `INSERT INTO workspaces (id, name, root_path, base_system_prompt, max_autonomous_hops, isolation_global_enabled, settings_json, initialized, created_at, updated_at)
           VALUES ('ws_fk', 'FK Workspace', '/tmp/ws-fk', ?, 6, 1, '{}', 1, ?, ?)`,
        )
        .run(DEFAULT_APP_BASE_PROMPT, now, now);

      // Inject an orphaned foreign key row (code_messages -> missing code_session_id) before v17 runs
      raw.pragma('foreign_keys = OFF');
      raw
        .prepare(
          `INSERT INTO code_messages (id, workspace_id, code_session_id, author_kind, content_md, created_at)
           VALUES ('cmsg_orphan', 'ws_fk', 'cs_nonexistent', 'human', 'orphan', ?)`,
        )
        .run(now);
      raw.pragma('foreign_keys = ON');

      expect(() => runSqliteMigrations(raw)).toThrow(
        /Foreign key check failed during migration 0017_harness_agents_and_runs/,
      );

      // Verify full atomic rollback: version 17 was NOT recorded, agent_runs was NOT created,
      // code_sessions was NOT rebuilt, and PRAGMA foreign_keys was restored to ON (1).
      const versions = (
        raw.prepare('SELECT version FROM _singularity_migrations ORDER BY version').all() as {
          version: number;
        }[]
      ).map((r) => r.version);
      expect(versions).toEqual(
        SQLITE_MIGRATIONS.filter((m) => m.version <= 16).map((m) => m.version),
      );

      const agentRunsTable = raw
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_runs'")
        .get();
      expect(agentRunsTable).toBeUndefined();

      const codeSessionCols = (
        raw.prepare('PRAGMA table_info(code_sessions)').all() as { name: string }[]
      ).map((c) => c.name);
      expect(codeSessionCols).not.toContain('read_only');
      expect(codeSessionCols).not.toContain('external_cwd');
      expect(raw.pragma('foreign_keys', { simple: true })).toBe(1);

      raw.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
