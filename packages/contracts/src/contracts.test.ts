import { describe, expect, it } from 'vitest';
import {
  ActorRefSchema,
  ApprovalSchema,
  AutonomyPolicySchema,
  BotAvatarSchema,
  BotSchema,
  BotSlugSchema,
  CapabilityReviewSchema,
  ConversationSchema,
  CreateBotInputSchema,
  CreateConversationInputSchema,
  CreateMcpServerInputSchema,
  CreateProviderProfileInputSchema,
  CreateRoutineInputSchema,
  CreateServiceInputSchema,
  DaemonConfigSchema,
  DEFAULT_APP_BASE_PROMPT,
  DiscoveredSkillSchema,
  GenerateBotAvatarInputSchema,
  GenerateBotAvatarResponseSchema,
  MASCOT_BODY_IDS,
  MASCOT_COLOR_IDS,
  MASCOT_FACE_IDS,
  randomMascotHorizonAvatar,
  HookDecisionSchema,
  ImportMcpJsonInputSchema,
  InitializeWorkspaceInputSchema,
  InstallPluginInputSchema,
  MAX_IMAGE_AVATAR_DATA_URL_LENGTH,
  McpHealthResultSchema,
  MessageBlockSchema,
  MessageSchema,
  PluginCatalogSchema,
  PluginFormatSchema,
  PluginPreviewInputSchema,
  PluginSourceKindSchema,
  ProviderProfileSchema,
  PutSecretInputSchema,
  ResolveApprovalInputSchema,
  RoutinePreCheckOutputSchema,
  RoutineRunSchema,
  RoutineRunUpdatedPayloadSchema,
  RoutineSchema,
  RulesDocumentSchema,
  SecretMetadataSchema,
  SendMessageInputSchema,
  ServiceDetailResponseSchema,
  ServiceLogChunkPayloadSchema,
  ServiceLogEntrySchema,
  ServiceLogsResponseSchema,
  ServiceManifestSchema,
  ServiceRecordSchema,
  ServiceStatusChangedPayloadSchema,
  TriggerRoutineInputSchema,
  TurnEventSchema,
  UpdateMcpServerInputSchema,
  UpdatePluginInputSchema,
  UpdateRoutineInputSchema,
  UpdateRulesDocumentInputSchema,
  UpdateServiceInputSchema,
  WebhookIngressStatusSchema,
  WorkspaceSchema,
  WsClientFrameSchema,
  WsEventEnvelopeSchema,
  WsServerControlFrameSchema,
} from './index.js';

describe('@singularity/contracts Phase 1 schemas', () => {
  const now = '2026-12-13T12:00:00.000Z';

  it('validates Workspace defaults and InitializeWorkspaceInput path safety', () => {
    const ws = WorkspaceSchema.parse({
      id: 'ws_default',
      name: 'Singularity',
      rootPath: '/Users/dev/Singularity',
      createdAt: now,
      updatedAt: now,
    });

    expect(ws.baseSystemPrompt).toBe(DEFAULT_APP_BASE_PROMPT);
    expect(ws.maxAutonomousHops).toBe(6);
    expect(ws.isolationGlobalEnabled).toBe(true);
    expect(ws.initialized).toBe(false);
    expect(ws.settings.webhookPort).toBe(43020);
    expect(ws.settings.keepDaemonOnQuit).toBe(true);

    expect(
      InitializeWorkspaceInputSchema.parse({
        name: '  My Workbench  ',
        rootPath: '  ~/Singularity  ',
      }),
    ).toEqual({
      name: 'My Workbench',
      rootPath: '~/Singularity',
    });

    expect(InitializeWorkspaceInputSchema.safeParse({ rootPath: '   ' }).success).toBe(false);
    expect(
      InitializeWorkspaceInputSchema.safeParse({ rootPath: '/tmp/bad\0path' }).success,
    ).toBe(false);
  });

  it('validates DaemonConfig defaults matching ~/.singularity/config.json', () => {
    const cfg = DaemonConfigSchema.parse({});
    expect(cfg.host).toBe('127.0.0.1');
    expect(cfg.port).toBe(43010);
    expect(cfg.storage.adapter).toBe('sqlite');
    expect(cfg.storage.sqlite.path).toBe('~/.singularity/singularity.db');
  });

  it('enforces safe Bot slugs and rejects traversal/uppercase/empty slugs', () => {
    expect(BotSlugSchema.safeParse('generalist').success).toBe(true);
    expect(BotSlugSchema.safeParse('code_reviewer-1').success).toBe(true);
    expect(BotSlugSchema.safeParse('../escape').success).toBe(false);
    expect(BotSlugSchema.safeParse('bad/slug').success).toBe(false);
    expect(BotSlugSchema.safeParse('UpperCase').success).toBe(false);
    expect(BotSlugSchema.safeParse('-leading-dash').success).toBe(false);
    expect(BotSlugSchema.safeParse('').success).toBe(false);

    const input = CreateBotInputSchema.parse({
      slug: 'builder',
      name: '  Builder  ',
      avatar: { kind: 'icon', value: 'hammer' },
      defaultProviderProfileId: 'prof_1',
    });
    expect(input.name).toBe('Builder');

    const bot = BotSchema.parse({
      id: 'bot_1',
      workspaceId: 'ws_1',
      slug: 'builder',
      name: 'Builder',
      avatar: { kind: 'icon', value: 'hammer' },
      defaultProviderProfileId: 'prof_1',
      createdAt: now,
      updatedAt: now,
    });
    expect(bot.autonomyPolicy).toEqual(AutonomyPolicySchema.parse({}));
    expect(bot.isolationEnabled).toBe(true);
  });

  it('validates Horizon, safe image data URLs, and avatar generation contracts', () => {
    expect(BotAvatarSchema.safeParse({ kind: 'horizon', value: 'cobalt' }).success).toBe(true);
    const rolls = [0, 0.99, 0.5];
    let roll = 0;
    const randomLook = randomMascotHorizonAvatar(() => rolls[roll++] ?? 0);
    expect(randomLook).toEqual({ kind: 'horizon', value: 'classic:thinking:violet' });
    expect(MASCOT_BODY_IDS).toContain('halo');
    expect(MASCOT_FACE_IDS).toContain('wink');
    expect(MASCOT_COLOR_IDS).toContain('rose');
    expect(BotAvatarSchema.safeParse(randomLook).success).toBe(true);
    expect(
      BotAvatarSchema.safeParse({
        kind: 'image',
        value: 'data:image/png;base64,iVBORw0KGgo=',
      }).success,
    ).toBe(true);
    expect(
      BotAvatarSchema.safeParse({
        kind: 'image',
        value: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
      }).success,
    ).toBe(true);
    expect(
      BotAvatarSchema.safeParse({
        kind: 'image',
        value: 'javascript:alert(1)',
      }).success,
    ).toBe(false);
    expect(
      BotAvatarSchema.safeParse({
        kind: 'image',
        value: 'https://example.com/avatar.png',
      }).success,
    ).toBe(false);
    expect(
      BotAvatarSchema.safeParse({
        kind: 'image',
        value: `data:image/png;base64,${'A'.repeat(MAX_IMAGE_AVATAR_DATA_URL_LENGTH + 10)}`,
      }).success,
    ).toBe(false);

    const genInput = GenerateBotAvatarInputSchema.parse({
      prompt: '  minimalist cobalt owl  ',
    });
    expect(genInput.prompt).toBe('minimalist cobalt owl');
    expect(genInput.style).toBe('illustrated');

    const genRes = GenerateBotAvatarResponseSchema.parse({
      avatar: { kind: 'image', value: 'data:image/webp;base64,UklGRg==' },
      engine: 'OpenAI Images',
    });
    expect(genRes.engine).toBe('OpenAI Images');
  });

  it('validates ProviderProfile and CreateProviderProfileInput', () => {
    const input = CreateProviderProfileInputSchema.parse({
      driverId: ' agy ',
      name: ' Antigravity Personal ',
    });
    expect(input.driverId).toBe('agy');
    expect(input.name).toBe('Antigravity Personal');

    const profile = ProviderProfileSchema.parse({
      id: 'prof_1',
      workspaceId: 'ws_1',
      driverId: 'agy',
      name: 'Antigravity Personal',
      createdAt: now,
      updatedAt: now,
    });
    expect(profile.authStatus).toBe('unknown');
    expect(profile.capabilities.supportsPermissionRequests).toBe(true);
    expect(profile.capabilities.supportsSystemPrompt).toBe('none');
  });

  it('validates Conversation, Message, MessageBlock union, and rejects blank messages', () => {
    expect(
      CreateConversationInputSchema.parse({ kind: 'direct_chat', botId: 'bot_1' }),
    ).toEqual({ kind: 'direct_chat', botId: 'bot_1' });

    expect(SendMessageInputSchema.safeParse({ contentMd: '   \n\t  ' }).success).toBe(false);
    expect(SendMessageInputSchema.parse({ contentMd: 'Hello!' })).toEqual({
      contentMd: 'Hello!',
      mode: 'queue',
    });

    const conv = ConversationSchema.parse({
      id: 'conv_1',
      workspaceId: 'ws_1',
      kind: 'direct_chat',
      title: 'Builder',
      createdAt: now,
      updatedAt: now,
    });
    expect(conv.topic).toBe('');

    const blocks = [
      MessageBlockSchema.parse({ kind: 'thought', text: 'Inspecting workspace...' }),
      MessageBlockSchema.parse({
        kind: 'tool_call',
        callId: 'c1',
        name: 'read_file',
        status: 'completed',
      }),
      MessageBlockSchema.parse({
        kind: 'diff',
        path: 'src/index.ts',
        unifiedDiff: '--- a\n+++ b',
      }),
      MessageBlockSchema.parse({
        kind: 'delegation',
        delegationId: 'del_1',
        targetBotId: 'bot_2',
        targetBotSlug: 'steve',
        task: 'Fetch crypto snapshot',
        status: 'completed',
        summary: 'BTC $46,321',
        targetConversationId: 'conv_steve',
        targetMessageId: 'msg_steve_reply',
      }),
    ];

    const msg = MessageSchema.parse({
      id: 'msg_1',
      workspaceId: 'ws_1',
      conversationId: 'conv_1',
      actor: ActorRefSchema.parse({ kind: 'bot', id: 'bot_1', displayName: 'Builder' }),
      blocks,
      createdAt: now,
      updatedAt: now,
    });
    expect(msg.status).toBe('completed');
    expect(msg.blocks).toHaveLength(4);
  });

  it('validates Approvals, TurnEvents, and WS frames', () => {
    const approval = ApprovalSchema.parse({
      id: 'appr_1',
      workspaceId: 'ws_1',
      botId: 'bot_1',
      category: 'shell',
      title: 'Run tests',
      createdAt: now,
    });
    expect(approval.status).toBe('pending');
    expect(ResolveApprovalInputSchema.parse({ decision: 'approve_once' })).toEqual({
      decision: 'approve_once',
    });

    expect(
      TurnEventSchema.parse({
        type: 'approval.requested',
        requestId: 'req_1',
        category: 'file_write',
        title: 'Write README.md',
      }),
    ).toMatchObject({ type: 'approval.requested', payload: {} });

    expect(
      WsEventEnvelopeSchema.parse({
        seq: 1,
        ts: now,
        workspaceId: 'ws_1',
        type: 'turn.delta',
        payload: { conversationId: 'conv_1', messageId: 'm1', turnId: 't1', delta: 'Hi' },
      }).seq,
    ).toBe(1);

    expect(WsClientFrameSchema.parse({ type: 'ping' })).toEqual({ type: 'ping' });
    expect(
      WsServerControlFrameSchema.parse({
        type: 'resync_required',
        reason: 'replay_buffer_overflow',
        latestSeq: 2050,
      }).type,
    ).toBe('resync_required');
  });

  it('validates Phase 3 Plugin, MCP, Skill, Rules, Secret, and Hook schemas', () => {
    expect(PluginSourceKindSchema.parse('git')).toBe('git');
    expect(PluginFormatSchema.parse('claude-compat')).toBe('claude-compat');

    const previewInput = PluginPreviewInputSchema.parse({
      sourceKind: 'local',
      sourceUri: '  /tmp/my-plugin  ',
    });
    expect(previewInput.sourceUri).toBe('/tmp/my-plugin');

    const review = CapabilityReviewSchema.parse({
      pluginId: 'acme.github',
      name: 'GitHub Workbench',
      version: '1.0.0',
      description: 'GitHub tools',
      sourceKind: 'local',
      sourceUri: '/tmp/my-plugin',
      format: 'native',
      requiresReview: true,
      executables: {
        mcpCommands: [
          {
            id: 'github',
            transport: 'stdio',
            command: 'npx',
            args: ['-y', '@modelcontextprotocol/server-github'],
          },
        ],
        hooks: [{ event: 'before_tool', command: './hook.mjs' }],
        connectors: [{ id: 'gh', entry: './conn.mjs' }],
        drivers: [],
      },
      requestedSecrets: [
        {
          key: 'GITHUB_TOKEN',
          label: 'GitHub Token',
          required: true,
          hasValue: false,
        },
      ],
      skills: ['./skills/pr-review'],
      hasAgentsRules: true,
      manifest: {
        id: 'acme.github',
        name: 'GitHub Workbench',
        version: '1.0.0',
      },
    });
    expect(review.requiresReview).toBe(true);
    expect(review.executables.hooks[0]?.timeoutMs).toBe(5_000);

    expect(
      InstallPluginInputSchema.parse({
        sourceKind: 'git',
        sourceUri: 'https://github.com/acme/plugin.git',
        approvedCapabilities: true,
      }).approvedCapabilities,
    ).toBe(true);
    expect(UpdatePluginInputSchema.parse({ enabled: false }).enabled).toBe(false);

    const catalog = PluginCatalogSchema.parse({
      name: 'Official',
      plugins: [
        {
          id: 'acme.github',
          name: 'GitHub',
          version: '1.0.0',
          sourceKind: 'git',
          sourceUri: 'https://github.com/acme/github-plugin.git',
        },
      ],
    });
    expect(catalog.plugins).toHaveLength(1);

    const mcpCreate = CreateMcpServerInputSchema.parse({
      name: '  Linear  ',
      config: {
        id: 'linear',
        transport: 'http',
        url: 'https://mcp.linear.app/mcp',
      },
    });
    expect(mcpCreate.name).toBe('Linear');
    expect(UpdateMcpServerInputSchema.parse({ enabled: true }).enabled).toBe(true);
    expect(
      ImportMcpJsonInputSchema.parse({
        mcpServers: {
          fs: { command: 'npx', args: ['-y', '@mcp/fs'] },
        },
      }).mcpServers.fs?.command,
    ).toBe('npx');

    expect(
      McpHealthResultSchema.parse({
        ok: true,
        checkedAt: now,
        latencyMs: 42,
        toolCount: 5,
      }).toolCount,
    ).toBe(5);

    const skill = DiscoveredSkillSchema.parse({
      name: 'pr-review',
      description: 'Review PRs thoroughly',
      path: '/ws/shared/skills/pr-review/SKILL.md',
      sourceLayer: 'workspace',
      enabled: true,
      shadowedBy: 'bot',
    });
    expect(skill.shadowedBy).toBe('bot');

    const rulesDoc = RulesDocumentSchema.parse({
      scope: 'workspace',
      path: '/ws/AGENTS.md',
      exists: true,
      content: '# Rules',
      updatedAt: now,
    });
    expect(rulesDoc.scope).toBe('workspace');
    expect(
      UpdateRulesDocumentInputSchema.parse({
        scope: 'bot',
        botId: 'bot_1',
        content: '# Bot rules',
      }).botId,
    ).toBe('bot_1');

    const secretMeta = SecretMetadataSchema.parse({
      ref: 'GITHUB_TOKEN',
      hasValue: true,
      updatedAt: now,
      usedBy: [{ kind: 'mcp', id: 'mcp_1', name: 'GitHub' }],
    });
    expect(secretMeta.usedBy).toHaveLength(1);
    expect(PutSecretInputSchema.parse({ value: 'ghp_xxx' }).value).toBe('ghp_xxx');
    expect(PutSecretInputSchema.safeParse({ value: '' }).success).toBe(false);

    expect(
      HookDecisionSchema.parse({
        action: 'modify',
        reason: 'inject note',
        patch: { note: 'Be careful' },
      }).action,
    ).toBe('modify');
  });

  it('validates Phase 4 Routine, RoutineRun, ServiceManifest, ServiceRecord, and WS automation payloads', () => {
    const createRoutine = CreateRoutineInputSchema.parse({
      name: '  Daily Digest  ',
      trigger: { kind: 'cron', expression: '0 9 * * *', overlapPolicy: 'cancel_previous' },
      preCheck: { runtime: 'node', scriptPath: 'shared/check.mjs' },
      target: {
        kind: 'bot',
        botId: 'bot_1',
        destination: { kind: 'channel', id: 'conv_1' },
        promptTemplate: 'Summarize {{payload}}',
      },
      retryPolicy: { maxRetries: 2, backoffBaseMs: 500, maxBackoffMs: 5000 },
    });
    expect(createRoutine.name).toBe('Daily Digest');
    expect(createRoutine.preCheck?.timeoutMs).toBe(15_000);
    expect(createRoutine.trigger.kind).toBe('cron');

    const intervalRoutine = CreateRoutineInputSchema.parse({
      name: 'Interval Poller',
      trigger: { kind: 'interval', intervalMs: 30_000, overlapPolicy: 'queue' },
      target: { kind: 'service', serviceId: 'svc_1', endpoint: '/sync', method: 'POST' },
    });
    expect(intervalRoutine.trigger.kind).toBe('interval');

    const routine = RoutineSchema.parse({
      id: 'rtn_1',
      workspaceId: 'ws_1',
      name: 'Daily Digest',
      trigger: createRoutine.trigger,
      target: createRoutine.target,
      createdAt: now,
      updatedAt: now,
    });
    expect(routine.overlapPolicy).toBe('skip');
    expect(routine.retryPolicy.maxRetries).toBe(0);
    expect(routine.scopedAllowlist).toEqual([]);

    const preCheckOut = RoutinePreCheckOutputSchema.parse({
      wake: false,
      exitCode: 0,
      stdout: '{"wake":false}',
      stderr: '',
      durationMs: 24,
    });
    expect(preCheckOut.timedOut).toBe(false);

    const run = RoutineRunSchema.parse({
      id: 'run_1',
      workspaceId: 'ws_1',
      routineId: 'rtn_1',
      status: 'skipped',
      preCheckOutput: preCheckOut,
      startedAt: now,
      finishedAt: now,
      durationMs: 25,
    });
    expect(run.attempt).toBe(1);
    expect(RoutineRunUpdatedPayloadSchema.parse({ routineId: 'rtn_1', run }).run.status).toBe(
      'skipped',
    );
    expect(TriggerRoutineInputSchema.parse({ payload: { manual: true } }).payload).toEqual({
      manual: true,
    });
    expect(UpdateRoutineInputSchema.parse({ enabled: false }).enabled).toBe(false);

    const manifest = ServiceManifestSchema.parse({
      id: 'rss-watcher',
      name: 'RSS Feed Watcher',
      runtime: 'node',
      command: 'node',
      args: ['index.js'],
      autostart: true,
    });
    expect(manifest.portMode).toBe('auto');
    expect(manifest.restartPolicy.maxRestarts).toBe(5);

    expect(CreateServiceInputSchema.safeParse({}).success).toBe(false);
    expect(CreateServiceInputSchema.parse({ manifest }).manifest?.id).toBe('rss-watcher');
    expect(UpdateServiceInputSchema.parse({ autostart: false }).autostart).toBe(false);

    const service = ServiceRecordSchema.parse({
      id: 'svc_1',
      workspaceId: 'ws_1',
      slug: 'rss-watcher',
      name: 'RSS Feed Watcher',
      runtime: 'node',
      manifestPath: 'services/rss-watcher/service.json',
      createdBy: { kind: 'human', id: 'user_1' },
      createdAt: now,
      updatedAt: now,
    });
    expect(service.runtimeStatus).toBe('stopped');
    expect(service.restartCount).toBe(0);
    expect(ServiceDetailResponseSchema.parse({ service, manifest }).manifest?.id).toBe(
      'rss-watcher',
    );

    const logEntry = ServiceLogEntrySchema.parse({
      seq: 1,
      ts: now,
      stream: 'stdout',
      line: 'listening on 43100',
    });
    expect(
      ServiceLogsResponseSchema.parse({
        serviceId: 'svc_1',
        entries: [logEntry],
        totalBuffered: 1,
      }).entries,
    ).toHaveLength(1);
    expect(
      ServiceStatusChangedPayloadSchema.parse({ serviceId: 'svc_1', service }).service.slug,
    ).toBe('rss-watcher');
    expect(
      ServiceLogChunkPayloadSchema.parse({ serviceId: 'svc_1', entry: logEntry }).entry.seq,
    ).toBe(1);
    expect(
      WebhookIngressStatusSchema.parse({
        port: 43020,
        listening: true,
        localBaseUrl: 'http://127.0.0.1:43020',
        tunnelProvider: 'none',
        tunnelStatus: 'stopped',
        publicBaseUrl: null,
        lastError: null,
      }).listening,
    ).toBe(true);
  });
});
