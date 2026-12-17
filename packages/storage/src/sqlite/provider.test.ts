import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_APP_BASE_PROMPT } from '@singularity/contracts';
import type { StorageProvider } from '../repositories.js';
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

    expect((await storage.repos.plugins.getMcpServerById('mcp_standalone_1'))?.lastHealth?.toolCount).toBe(3);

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
});
