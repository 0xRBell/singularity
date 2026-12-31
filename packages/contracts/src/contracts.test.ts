import { describe, expect, it } from 'vitest';
import {
  ActorKindSchema,
  ActorRefSchema,
  AddCodeSessionMountInputSchema,
  AGENT_RUN_TERMINAL_STATUSES,
  AgentRunSchema,
  AgentRunStatusSchema,
  AgentRunUpdatedPayloadSchema,
  ApprovalCategorySchema,
  ApprovalSchema,
  ArchiveCodeSessionInputSchema,
  AuthSessionResultSchema,
  AuthStatusResponseSchema,
  AutonomyPolicySchema,
  BotAvatarSchema,
  BotCycleLimitReachedPayloadSchema,
  BotCyclePausedStateSchema,
  BotDispatchInputSchema,
  BuildCodeSessionInputSchema,
  BotMemoryFileResponseSchema,
  BotMemoryGardenedPayloadSchema,
  BotMemoryOverviewSchema,
  BotMemorySettingsSchema,
  BotSchema,
  BotSlugSchema,
  CapabilityReviewSchema,
  ChecklistProgressSummarySchema,
  CodeAutonomyPolicySchema,
  CodeBriefSchema,
  CodeMessageAuthorKindSchema,
  CodeMessageSchema,
  CodeModeSchema,
  CodeSessionLastTurnStatusSchema,
  CodeSessionLifecycleSchema,
  CodeSessionMountDetailSchema,
  CodeSessionMountRoleSchema,
  CodeSessionPrStatusResponseSchema,
  CodeSessionRuntimeStateSchema,
  CodeSessionSchema,
  CodeSessionStatusSchema,
  CodeSessionSummarySchema,
  CodeSessionTurnInitiatorSchema,
  CodeSessionUpdatedPayloadSchema,
  summarizeChecklistProgress,
  UpdateBotInputSchema,
  ConversationSchema,
  CreateBotInputSchema,
  CreateAuthSessionInputSchema,
  CreateCodeSessionInputSchema,
  CreateConversationInputSchema,
  CreateMcpServerInputSchema,
  CreateProviderProfileInputSchema,
  CreateRoutineInputSchema,
  CreateServiceInputSchema,
  DaemonConfigSchema,
  DEFAULT_APP_BASE_PROMPT,
  DeleteBotMemoryFileResponseSchema,
  DeleteCodeSessionInputSchema,
  DirtyWorktreeInfoSchema,
  DiscoveredSkillSchema,
  DriverCapabilitiesSchema,
  ExchangeBootstrapCodeInputSchema,
  GenerateBotAvatarInputSchema,
  GenerateBotAvatarResponseSchema,
  GetCodeSessionResponseSchema,
  GlobalSearchResponseSchema,
  MASCOT_BODY_IDS,
  MASCOT_COLOR_IDS,
  MASCOT_FACE_IDS,
  randomMascotHorizonAvatar,
  HookDecisionSchema,
  ImportMcpJsonInputSchema,
  InitializeWorkspaceInputSchema,
  InstallPluginInputSchema,
  ListAgentRunsResponseSchema,
  ListCodeMessagesResponseSchema,
  ListCodeSessionsResponseSchema,
  ListProjectBranchesResponseSchema,
  ListProjectsResponseSchema,
  ListWorktreesResponseSchema,
  MAX_IMAGE_AVATAR_DATA_URL_LENGTH,
  McpAgentSummarySchema,
  McpCancelRunInputSchema,
  McpCancelRunOutputSchema,
  McpConfigSnippetResponseSchema,
  McpCreateAgentInputSchema,
  McpGetRunInputSchema,
  McpHealthResultSchema,
  McpListAgentsInputSchema,
  McpListAgentsOutputSchema,
  McpListProvidersOutputSchema,
  McpProviderSummarySchema,
  McpResumeAgentInputSchema,
  McpRunResultSchema,
  MemoryGardenRunSchema,
  MemoryGardenRunStatusSchema,
  MemoryGardenRunTriggerSchema,
  MemoryGardeningPolicySchema,
  MessageBlockSchema,
  MessageSchema,
  OpenPullRequestInputSchema,
  PendingApprovalSummarySchema,
  PluginCatalogSchema,
  PluginFormatSchema,
  PluginPreviewInputSchema,
  PluginSourceKindSchema,
  ProjectSchema,
  ProjectWithWorktreesSchema,
  ProviderProfileSchema,
  PullRequestStatusSchema,
  PushWorktreeBranchInputSchema,
  PushWorktreeBranchResponseSchema,
  PutBotMemoryFileInputSchema,
  PutBotMemoryFileResponseSchema,
  PutSecretInputSchema,
  RegisterProjectInputSchema,
  ResolveApprovalInputSchema,
  RotateConversationSessionInputSchema,
  RotateConversationSessionResponseSchema,
  RoutinePreCheckOutputSchema,
  RoutineRunSchema,
  RoutineRunUpdatedPayloadSchema,
  RoutineSchema,
  RoutineTargetSchema,
  RulesDocumentSchema,
  SecretMetadataSchema,
  SendCodeMessageInputSchema,
  SendCodeMessageResponseSchema,
  SendMessageInputSchema,
  ServiceDetailResponseSchema,
  ServiceLogChunkPayloadSchema,
  ServiceLogEntrySchema,
  ServiceLogsResponseSchema,
  ServiceManifestSchema,
  ServiceRecordSchema,
  ServiceStatusChangedPayloadSchema,
  SessionContextTypeSchema,
  SessionPointerSchema,
  SessionRotatedPayloadSchema,
  SessionRotationPolicySchema,
  StopAllResponseSchema,
  TriggerMemoryGardenResponseSchema,
  TriggerRoutineInputSchema,
  TurnEventSchema,
  UpdateCodeSessionInputSchema,
  UpdateMcpServerInputSchema,
  UpdatePluginInputSchema,
  UpdateRoutineInputSchema,
  UpdateRulesDocumentInputSchema,
  UpdateServiceInputSchema,
  UpdateWorkspaceSettingsInputSchema,
  WebhookIngressStatusSchema,
  WorkspaceSchema,
  WorkspaceSettingsPatchSchema,
  WorkspaceSettingsSchema,
  WorkspaceSettingsUpdatedPayloadSchema,
  WorktreeDiffResponseSchema,
  WorktreeFileEntrySchema,
  WorktreeOriginSchema,
  WorktreeSchema,
  WsClientFrameSchema,
  WsEventEnvelopeSchema,
  WsEventTypeSchema,
  WsServerControlFrameSchema,
  isTerminalAgentRunStatus,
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
    expect(InitializeWorkspaceInputSchema.safeParse({ rootPath: '/tmp/bad\0path' }).success).toBe(
      false,
    );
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
    expect(CreateConversationInputSchema.parse({ kind: 'direct_chat', botId: 'bot_1' })).toEqual({
      kind: 'direct_chat',
      botId: 'bot_1',
    });

    expect(SendMessageInputSchema.safeParse({ contentMd: '   \n\t  ' }).success).toBe(false);
    expect(SendMessageInputSchema.parse({ contentMd: 'Hello!' })).toEqual({
      contentMd: 'Hello!',
      attachmentIds: [],
      mode: 'queue',
    });
    expect(SendMessageInputSchema.parse({ contentMd: '', attachmentIds: ['att_1'] })).toEqual({
      contentMd: '',
      attachmentIds: ['att_1'],
      mode: 'queue',
    });
    expect(
      SendMessageInputSchema.parse({
        contentMd: 'Check this session',
        referencedCodeSessionIds: ['cs_1', 'cs_2'],
      }).referencedCodeSessionIds,
    ).toEqual(['cs_1', 'cs_2']);
    expect(
      SendMessageInputSchema.safeParse({
        contentMd: 'Too many refs',
        referencedCodeSessionIds: Array.from({ length: 11 }, (_, i) => `cs_${i}`),
      }).success,
    ).toBe(false);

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
      MessageBlockSchema.parse({
        kind: 'code_session_ref',
        codeSessionId: 'cs_1',
        title: 'Fix auth bug',
        projectName: 'singularity',
        branch: 'feat/auth',
      }),
      MessageBlockSchema.parse({
        kind: 'compaction',
        status: 'completed',
        summary: 'Kept the plan',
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
    expect(msg.blocks).toHaveLength(6);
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

  it('validates Phase 6 Code Session contracts, invariants, search hits, and 16 WS event types', () => {
    // Hard invariant: ActorKindSchema must NOT contain 'code_session'
    expect(ActorKindSchema.options).not.toContain('code_session');
    expect(ActorKindSchema.safeParse('code_session').success).toBe(false);

    // StopAllResponseSchema remains backwards-compatible with optional breakdown fields
    expect(StopAllResponseSchema.parse({ ok: true, cancelledCount: 3 })).toEqual({
      ok: true,
      cancelledCount: 3,
    });
    expect(
      StopAllResponseSchema.parse({
        ok: true,
        cancelledCount: 5,
        stoppedBotTurns: 2,
        stoppedCodeSessionTurns: 3,
      }).stoppedCodeSessionTurns,
    ).toBe(3);

    // Provider capabilities, SessionContextType, and nullable botId
    expect(DriverCapabilitiesSchema.parse({ supportsCodeMode: true }).supportsCodeMode).toBe(true);
    expect(SessionContextTypeSchema.parse('code_session')).toBe('code_session');
    const codeSessionPtr = SessionPointerSchema.parse({
      id: 'sess_cs_1',
      workspaceId: 'ws_1',
      botId: null,
      contextType: 'code_session',
      contextId: 'cs_1',
      providerProfileId: 'prof_1',
      lastActiveAt: now,
      createdAt: now,
    });
    expect(codeSessionPtr.botId).toBeNull();

    // Approvals: project_register category, nullable botId, codeSessionId default null
    expect(ApprovalCategorySchema.parse('project_register')).toBe('project_register');
    expect(
      TurnEventSchema.parse({
        type: 'approval.requested',
        requestId: 'req_proj',
        category: 'project_register',
        title: 'Register repo',
      }).type,
    ).toBe('approval.requested');

    const codeApproval = ApprovalSchema.parse({
      id: 'appr_cs_1',
      workspaceId: 'ws_1',
      botId: null,
      codeSessionId: 'cs_1',
      category: 'shell',
      title: 'Run tests',
      createdAt: now,
    });
    expect(codeApproval.botId).toBeNull();
    expect(codeApproval.codeSessionId).toBe('cs_1');

    const botApproval = ApprovalSchema.parse({
      id: 'appr_bot_1',
      workspaceId: 'ws_1',
      botId: 'bot_1',
      category: 'file_write',
      title: 'Write file',
      createdAt: now,
    });
    expect(botApproval.codeSessionId).toBeNull();

    // Core Code Session entities and defaults
    expect(WorktreeOriginSchema.parse('managed')).toBe('managed');
    expect(CodeSessionLifecycleSchema.parse('collaborative')).toBe('collaborative');
    expect(CodeAutonomyPolicySchema.parse('code_default')).toBe('code_default');
    expect(CodeModeSchema.parse('off')).toBe('off');
    expect(CodeSessionStatusSchema.parse('active')).toBe('active');
    expect(CodeSessionRuntimeStateSchema.parse('idle')).toBe('idle');
    expect(CodeSessionMountRoleSchema.parse('writer')).toBe('writer');

    const project = ProjectSchema.parse({
      id: 'proj_1',
      workspaceId: 'ws_1',
      name: 'singularity',
      rootPath: '/repos/singularity',
      primaryWorktreeId: 'wt_1',
      defaultBranch: 'main',
      createdAt: now,
    });

    const worktree = WorktreeSchema.parse({
      id: 'wt_1',
      workspaceId: 'ws_1',
      projectId: 'proj_1',
      origin: 'mounted',
      path: '/repos/singularity',
      branch: 'main',
      createdAt: now,
    });
    expect(worktree.createdByCodeSessionId).toBeNull();

    const projectWithWts = ProjectWithWorktreesSchema.parse({
      ...project,
      worktrees: [worktree],
    });
    expect(ListProjectsResponseSchema.parse({ projects: [projectWithWts] }).projects).toHaveLength(
      1,
    );
    expect(ListWorktreesResponseSchema.parse({ worktrees: [worktree] }).worktrees).toHaveLength(1);

    expect(RegisterProjectInputSchema.parse({ path: '  /repos/app  ', name: '  app  ' })).toEqual({
      path: '/repos/app',
      name: 'app',
    });
    expect(RegisterProjectInputSchema.safeParse({ path: '/bad\0path' }).success).toBe(false);
    expect(RegisterProjectInputSchema.safeParse({ path: '   ' }).success).toBe(false);

    const cs = CodeSessionSchema.parse({
      id: 'cs_1',
      workspaceId: 'ws_1',
      title: 'Fix auth',
      slug: 'fix-auth',
      providerProfileId: 'prof_1',
      createdAt: now,
      updatedAt: now,
    });
    expect(cs.parentCodeSessionId).toBeNull();
    expect(cs.lifecycle).toBe('collaborative');
    expect(cs.autonomyPolicy).toBe('code_default');
    expect(cs.approvalRules).toEqual([]);
    expect(cs.codeMode).toBe('unsupported');
    expect(cs.status).toBe('active');
    expect(cs.briefJson).toBeNull();
    expect(cs.linkedConversationId).toBeNull();
    expect(cs.linkedBotId).toBeNull();
    expect(cs.implementationStartedAt).toBeNull();
    expect(cs.implementationCodeSessionId).toBeNull();
    expect(BuildCodeSessionInputSchema.parse({ mode: 'continue' }).delivery).toBe('open_pr');

    const mountDetail = CodeSessionMountDetailSchema.parse({
      workspaceId: 'ws_1',
      codeSessionId: 'cs_1',
      worktreeId: 'wt_1',
      role: 'writer',
      mountedAt: now,
      worktree,
      projectName: 'singularity',
    });

    const summary = CodeSessionSummarySchema.parse({
      ...cs,
      mounts: [mountDetail],
      runtimeState: 'running',
      pendingApprovalCount: 1,
    });
    expect(
      ListCodeSessionsResponseSchema.parse({ codeSessions: [summary] }).codeSessions,
    ).toHaveLength(1);

    const codeMsg = CodeMessageSchema.parse({
      id: 'cmsg_1',
      workspaceId: 'ws_1',
      codeSessionId: 'cs_1',
      authorKind: 'provider',
      turnId: 'turn_1',
      contentMd: 'Investigating...',
      blocks: [{ kind: 'thought', text: 'Checking auth middleware' }],
      createdAt: now,
    });
    expect(codeMsg.counterpartCodeSessionId).toBeNull();
    expect(codeMsg.authorId).toBeNull();
    expect(codeMsg.status).toBe('completed');
    expect(
      ListCodeMessagesResponseSchema.parse({ messages: [codeMsg], hasMore: true }).hasMore,
    ).toBe(true);
    expect(CodeMessageAuthorKindSchema.parse('bot_reply')).toBe('bot_reply');
    expect(CodeMessageAuthorKindSchema.parse('system')).toBe('system');
    const botReplyMsg = CodeMessageSchema.parse({
      id: 'cmsg_bot_1',
      workspaceId: 'ws_1',
      codeSessionId: 'cs_1',
      authorKind: 'bot_reply',
      authorId: 'bot_1',
      turnId: 'turn_consult_1',
      status: 'streaming',
      contentMd: '',
      blocks: [],
      createdAt: now,
    });
    expect(
      SendCodeMessageResponseSchema.parse({
        message: { ...codeMsg, id: 'cmsg_u1', authorKind: 'human', turnId: null },
        turnId: 'turn_consult_1',
        botReplyMessages: [botReplyMsg],
      }).botReplyMessages,
    ).toHaveLength(1);

    const createCs = CreateCodeSessionInputSchema.parse({
      projectId: 'proj_1',
      prompt: '  Fix auth bug  ',
    });
    expect(createCs.prompt).toBe('Fix auth bug');
    expect(createCs.createWorktree).toBe(true);
    expect(createCs.autonomyPolicy).toBeUndefined();
    expect(createCs.codeMode).toBeUndefined();

    const createCsLoose = CreateCodeSessionInputSchema.parse({
      projectId: 'proj_1',
      prompt: 'Run tests',
      autonomyPolicy: 'code_loose',
      codeMode: 'on',
    });
    expect(createCsLoose.autonomyPolicy).toBe('code_loose');
    expect(createCsLoose.codeMode).toBe('on');
    expect(
      CreateCodeSessionInputSchema.safeParse({
        projectId: 'proj_1',
        prompt: 'Bad code mode',
        codeMode: 'unsupported',
      }).success,
    ).toBe(false);
    expect(CreateCodeSessionInputSchema.safeParse({ projectId: 'p', prompt: '   ' }).success).toBe(
      false,
    );

    const branchList = ListProjectBranchesResponseSchema.parse({
      branches: ['main', 'feat/ui', 'fix/bug'],
      currentBranch: 'feat/ui',
      defaultBranch: 'main',
    });
    expect(branchList.branches).toEqual(['main', 'feat/ui', 'fix/bug']);
    expect(
      ListProjectBranchesResponseSchema.parse({
        branches: [],
        currentBranch: null,
        defaultBranch: 'main',
      }).currentBranch,
    ).toBeNull();

    expect(
      UpdateCodeSessionInputSchema.parse({ autonomyPolicy: 'code_loose', codeMode: 'on' })
        .autonomyPolicy,
    ).toBe('code_loose');
    expect(
      UpdateCodeSessionInputSchema.parse({ linkedConversationId: null }).linkedConversationId,
    ).toBeNull();
    expect(UpdateCodeSessionInputSchema.safeParse({ linkedConversationId: 'conv_1' }).success).toBe(
      false,
    );

    expect(summary.lastTurnStatus).toBeNull();
    for (const st of ['completed', 'interrupted', 'failed'] as const) {
      expect(CodeSessionLastTurnStatusSchema.parse(st)).toBe(st);
      expect(
        CodeSessionSummarySchema.parse({
          ...cs,
          mounts: [mountDetail],
          runtimeState: 'idle',
          lastTurnStatus: st,
          pendingApprovalCount: 0,
        }).lastTurnStatus,
      ).toBe(st);
      expect(
        GetCodeSessionResponseSchema.parse({
          codeSession: cs,
          mounts: [mountDetail],
          runtimeState: 'idle',
          lastTurnStatus: st,
          pendingApprovals: [],
        }).lastTurnStatus,
      ).toBe(st);
    }
    expect(CodeSessionLastTurnStatusSchema.safeParse('streaming').success).toBe(false);
    expect(
      GetCodeSessionResponseSchema.parse({
        codeSession: cs,
        mounts: [mountDetail],
        runtimeState: 'idle',
        pendingApprovals: [],
      }).lastTurnStatus,
    ).toBeNull();
    expect(
      CodeSessionUpdatedPayloadSchema.parse({
        codeSession: cs,
        lastTurnStatus: 'failed',
      }).lastTurnStatus,
    ).toBe('failed');
    expect(
      CodeSessionUpdatedPayloadSchema.parse({
        codeSession: cs,
        lastTurnStatus: null,
      }).lastTurnStatus,
    ).toBeNull();
    expect(
      SendCodeMessageInputSchema.parse({ contentMd: '  Continue  ', writeWorktreeIds: ['wt_1'] }),
    ).toEqual({ contentMd: 'Continue', writeWorktreeIds: ['wt_1'] });
    expect(SendCodeMessageInputSchema.safeParse({ contentMd: '   ' }).success).toBe(false);
    expect(SendCodeMessageInputSchema.parse({ contentMd: '', attachmentIds: ['att_1'] })).toEqual({
      contentMd: '',
      attachmentIds: ['att_1'],
    });
    expect(
      CreateCodeSessionInputSchema.parse({
        prompt: '',
        attachmentDraftId: 'draft_1',
        attachmentIds: ['att_1'],
      }).attachmentIds,
    ).toEqual(['att_1']);
    expect(
      AddCodeSessionMountInputSchema.parse({ projectId: 'proj_2', createWorktree: false })
        .createWorktree,
    ).toBe(false);
    expect(ArchiveCodeSessionInputSchema.parse({ forceDirty: true }).forceDirty).toBe(true);
    expect(DeleteCodeSessionInputSchema.parse({ forceDirty: false }).forceDirty).toBe(false);

    // Worktree inspection schemas
    const pr = PullRequestStatusSchema.parse({
      number: 42,
      title: 'Fix auth bug',
      url: 'https://github.com/acme/singularity/pull/42',
      state: 'OPEN',
    });
    expect(pr.isDraft).toBe(false);
    expect(
      CodeSessionPrStatusResponseSchema.parse({
        worktrees: { wt_1: pr, wt_2: null },
        ghAvailable: true,
      }).ghAvailable,
    ).toBe(true);

    expect(
      WorktreeFileEntrySchema.parse({
        name: 'index.ts',
        path: 'src/index.ts',
        kind: 'file',
        size: 128,
      }).kind,
    ).toBe('file');

    // Push & PR force-with-lease schemas
    expect(PushWorktreeBranchInputSchema.parse({})).toEqual({});
    expect(PushWorktreeBranchInputSchema.parse({ force: true })).toEqual({ force: true });
    expect(
      PushWorktreeBranchResponseSchema.parse({
        branch: 'singularity/feat-x',
        remote: 'origin',
        pushed: true,
        forced: true,
        output: 'ok',
      }).forced,
    ).toBe(true);
    expect(
      OpenPullRequestInputSchema.parse({
        title: 'Rebased PR',
        pushFirst: true,
        forcePush: true,
      }),
    ).toMatchObject({ title: 'Rebased PR', pushFirst: true, forcePush: true });
    expect(
      OpenPullRequestInputSchema.safeParse({
        title: 'Invalid force without pushFirst',
        forcePush: true,
      }).success,
    ).toBe(false);
    expect(
      WorktreeDiffResponseSchema.parse({
        branch: 'singularity/fix-auth',
        headSha: 'abc123',
        staged: '',
        unstaged: 'diff --git a/x b/x',
        untracked: ['new.ts'],
        summary: { filesChanged: 1, insertions: 3, deletions: 1 },
      }).summary.filesChanged,
    ).toBe(1);
    expect(
      DirtyWorktreeInfoSchema.parse({
        worktreeId: 'wt_1',
        projectId: 'proj_1',
        projectName: 'singularity',
        path: '/tmp/wt_1',
        branch: 'singularity/fix-auth',
        stagedCount: 0,
        unstagedCount: 1,
        untrackedCount: 1,
        summary: '1 unstaged, 1 untracked',
      }).untrackedCount,
    ).toBe(1);

    // GlobalSearchResponseSchema defaults projects and codeSessions to []
    const searchRes = GlobalSearchResponseSchema.parse({
      query: 'auth',
      messages: [],
      bots: [],
      conversations: [],
      routines: [],
      services: [],
      files: [],
    });
    expect(searchRes.projects).toEqual([]);
    expect(searchRes.codeSessions).toEqual([]);
    const searchWithCode = GlobalSearchResponseSchema.parse({
      query: 'auth',
      messages: [],
      bots: [],
      conversations: [],
      routines: [],
      services: [],
      files: [],
      projects: [
        {
          id: 'proj_1',
          name: 'singularity',
          rootPath: '/repos/singularity',
          defaultBranch: 'main',
        },
      ],
      codeSessions: [
        {
          id: 'cs_1',
          title: 'Fix auth',
          slug: 'fix-auth',
          status: 'active',
          projectIds: ['proj_1'],
        },
      ],
    });
    expect(searchWithCode.projects).toHaveLength(1);
    expect(searchWithCode.codeSessions).toHaveLength(1);

    // All 16 Phase 6 WebSocket event types exist in WsEventTypeSchema
    const expectedPhase6Events = [
      'project.created',
      'project.deleted',
      'code_session.created',
      'code_session.updated',
      'code_session.archived',
      'code_session.reopened',
      'code_session.deleted',
      'code_session.message_created',
      'code_session.turn_started',
      'code_session.turn_delta',
      'code_session.turn_block',
      'code_session.turn_completed',
      'code_session.turn_interrupted',
      'code_session.turn_failed',
      'code_session.handoff',
      'code_session.pr_updated',
    ] as const;
    for (const eventType of expectedPhase6Events) {
      expect(WsEventTypeSchema.safeParse(eventType).success).toBe(true);
      expect(
        WsEventEnvelopeSchema.parse({
          seq: 1,
          ts: now,
          workspaceId: 'ws_1',
          type: eventType,
          payload: {},
        }).type,
      ).toBe(eventType);
    }
  });

  it('validates User Layer contracts, defaults userAgentsEnabled to true, and enforces digest shape', async () => {
    const {
      ApproveUserLayerItemInputSchema,
      RulesDocumentSchema,
      RulesScopeSchema,
      SkillSourceLayerSchema,
      UpdateUserLayerItemInputSchema,
      UserLayerItemRecordSchema,
      UserLayerSummarySchema,
      WorkspaceSettingsSchema,
    } = await import('./index.js');

    expect(WorkspaceSettingsSchema.parse({}).userAgentsEnabled).toBe(true);
    expect(SkillSourceLayerSchema.parse('user')).toBe('user');
    expect(RulesScopeSchema.parse('user')).toBe('user');
    expect(
      DiscoveredSkillSchema.parse({
        name: 'shared-skill',
        description: 'From user layer',
        path: '/Users/dev/.agents/skills/shared-skill/SKILL.md',
        sourceLayer: 'plugin',
        enabled: false,
        shadowedBy: 'user',
      }).shadowedBy,
    ).toBe('user');

    const rules = RulesDocumentSchema.parse({
      scope: 'user',
      path: '/Users/dev/.agents/AGENTS.md',
      exists: true,
      content: '# User Rules',
      updatedAt: now,
      readOnly: true,
      truncated: false,
      sources: [{ path: '/Users/dev/.agents/AGENTS.md', label: 'AGENTS.md', byteSize: 12 }],
    });
    expect(rules.readOnly).toBe(true);

    const validDigest = 'a'.repeat(64);
    expect(ApproveUserLayerItemInputSchema.parse({ digest: validDigest }).digest).toBe(validDigest);
    expect(ApproveUserLayerItemInputSchema.safeParse({ digest: 'not-a-sha256' }).success).toBe(
      false,
    );
    expect(UpdateUserLayerItemInputSchema.parse({ enabled: false }).enabled).toBe(false);
    expect(
      UserLayerItemRecordSchema.parse({
        id: 'uli_1',
        workspaceId: 'ws_1',
        itemKey: 'mcp:github',
        kind: 'mcp',
        enabled: true,
        approvedDigest: validDigest,
        approvedAt: now,
        updatedAt: now,
      }).approvedDigest,
    ).toBe(validDigest);

    expect(
      UserLayerSummarySchema.parse({
        enabled: true,
        rootPath: '/Users/dev/.agents',
        exists: true,
        scannedAt: now,
        skillCount: 1,
        rules: { exists: false, fileCount: 0, byteSize: 0, truncated: false, sources: [] },
        executables: [],
        warnings: [],
      }).skillCount,
    ).toBe(1);

    expect(WsEventTypeSchema.safeParse('user_layer.updated').success).toBe(true);
  });

  it('validates SIN-3 Pull Request Binding contracts, computePullRequestGlance, and selectPrimaryPullRequest', async () => {
    const {
      BindPullRequestInputSchema,
      CodeSessionPullRequestsResponseSchema,
      CodeSessionSummarySchema,
      computePullRequestGlance,
      PullRequestBindingOriginSchema,
      PullRequestBindingSchema,
      PullRequestGlanceSchema,
      PullRequestIdentityInputSchema,
      PullRequestStatusSchema,
      RefreshCodeSessionPullRequestsInputSchema,
      selectPrimaryPullRequest,
      WsEventTypeSchema,
    } = await import('./index.js');

    expect(PullRequestGlanceSchema.options).toEqual([
      'merged',
      'closed',
      'draft',
      'conflicts',
      'checks_failing',
      'changes_requested',
      'checks_pending',
      'ready',
      'open',
    ]);
    expect(PullRequestBindingOriginSchema.options).toEqual(['lookup', 'session_action', 'manual']);
    expect(WsEventTypeSchema.safeParse('code_session.pull_requests_updated').success).toBe(true);

    expect(
      PullRequestStatusSchema.parse({
        number: 42,
        title: 'Fix auth',
        url: 'https://github.com/acme/repo/pull/42',
        state: 'OPEN',
        mergeable: 'CONFLICTING',
        mergeStateStatus: 'DIRTY',
      }),
    ).toMatchObject({ mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' });

    // Precedence rules for computePullRequestGlance (§3.2)
    expect(
      computePullRequestGlance({
        state: 'MERGED',
        isDraft: true,
        checksStatus: 'failing',
        mergeable: 'CONFLICTING',
      }),
    ).toBe('merged');
    expect(
      computePullRequestGlance({
        state: 'CLOSED',
        isDraft: true,
        checksStatus: 'failing',
      }),
    ).toBe('closed');
    expect(
      computePullRequestGlance({
        state: 'OPEN',
        isDraft: true,
        mergeable: 'CONFLICTING',
        checksStatus: 'failing',
      }),
    ).toBe('draft');
    expect(
      computePullRequestGlance({
        state: 'OPEN',
        isDraft: false,
        mergeable: 'CONFLICTING',
        checksStatus: 'failing',
      }),
    ).toBe('conflicts');
    expect(
      computePullRequestGlance({
        state: 'OPEN',
        isDraft: false,
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'DIRTY',
        checksStatus: 'passing',
      }),
    ).toBe('conflicts');
    expect(
      computePullRequestGlance({
        state: 'OPEN',
        isDraft: false,
        checksStatus: 'failing',
        reviewDecision: 'CHANGES_REQUESTED',
      }),
    ).toBe('checks_failing');
    expect(
      computePullRequestGlance({
        state: 'OPEN',
        isDraft: false,
        checksStatus: 'pending',
        reviewDecision: 'CHANGES_REQUESTED',
      }),
    ).toBe('changes_requested');
    expect(
      computePullRequestGlance({
        state: 'OPEN',
        isDraft: false,
        checksStatus: 'pending',
        reviewDecision: 'APPROVED',
      }),
    ).toBe('checks_pending');
    expect(
      computePullRequestGlance({
        state: 'OPEN',
        isDraft: false,
        checksStatus: 'unknown',
        reviewDecision: 'APPROVED',
      }),
    ).toBe('ready');
    expect(
      computePullRequestGlance({
        state: 'OPEN',
        isDraft: false,
        checksStatus: 'passing',
        reviewDecision: null,
      }),
    ).toBe('ready');
    expect(
      computePullRequestGlance({
        state: 'OPEN',
        isDraft: false,
        checksStatus: 'passing',
        reviewDecision: 'REVIEW_REQUIRED',
      }),
    ).toBe('open');

    const makeBinding = (overrides: Partial<import('./index.js').PullRequestBinding>) =>
      PullRequestBindingSchema.parse({
        host: 'github.com',
        owner: 'acme',
        repo: 'singularity',
        number: 1,
        url: 'https://github.com/acme/singularity/pull/1',
        title: 'PR #1',
        state: 'OPEN',
        isDraft: false,
        reviewDecision: null,
        checksStatus: 'passing',
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        headRefName: 'feat/a',
        baseRefName: 'main',
        githubUpdatedAt: '2026-12-20T10:00:00.000Z',
        origin: 'lookup',
        fetchedAt: now,
        glance: 'ready',
        ...overrides,
      });

    // selectPrimaryPullRequest rules (§3.2)
    expect(selectPrimaryPullRequest([], null, 'feat/a')).toBeNull();

    const oldMerged = makeBinding({
      number: 10,
      state: 'MERGED',
      glance: 'merged',
      headRefName: 'feat/old',
      githubUpdatedAt: '2026-12-19T10:00:00.000Z',
    });
    const headOpenOlder = makeBinding({
      number: 11,
      state: 'OPEN',
      headRefName: 'feat/current',
      githubUpdatedAt: '2026-12-20T10:00:00.000Z',
    });
    const headOpenNewer = makeBinding({
      number: 12,
      state: 'OPEN',
      headRefName: 'feat/current',
      githubUpdatedAt: '2026-12-20T12:00:00.000Z',
    });
    const otherOpenNewest = makeBinding({
      number: 13,
      state: 'OPEN',
      headRefName: 'feat/other',
      githubUpdatedAt: '2026-12-21T10:00:00.000Z',
    });

    // 1. Pin wins over everything (case-insensitive owner/repo/host)
    expect(
      selectPrimaryPullRequest(
        [oldMerged, headOpenOlder, headOpenNewer, otherOpenNewest],
        { host: 'GITHUB.COM', owner: 'ACME', repo: 'SINGULARITY', number: 10 },
        'feat/current',
      )?.number,
    ).toBe(10);

    // 2. Default Worktree HEAD match (latest githubUpdatedAt, tie higher number)
    expect(
      selectPrimaryPullRequest(
        [oldMerged, headOpenOlder, headOpenNewer, otherOpenNewest],
        null,
        'feat/current',
      )?.number,
    ).toBe(12);

    // Tie on githubUpdatedAt chooses higher number
    const tieA = makeBinding({
      number: 20,
      headRefName: 'feat/tie',
      githubUpdatedAt: '2026-12-21T12:00:00.000Z',
    });
    const tieB = makeBinding({
      number: 21,
      headRefName: 'feat/tie',
      githubUpdatedAt: '2026-12-21T12:00:00.000Z',
    });
    expect(selectPrimaryPullRequest([tieA, tieB], null, 'feat/tie')?.number).toBe(21);

    // 3. No head match -> latest OPEN
    expect(
      selectPrimaryPullRequest([oldMerged, headOpenOlder, otherOpenNewest], null, 'feat/none')
        ?.number,
    ).toBe(13);

    // 4. Only merged/closed -> latest binding
    const newerMerged = makeBinding({
      number: 15,
      state: 'MERGED',
      glance: 'merged',
      githubUpdatedAt: '2026-12-21T08:00:00.000Z',
    });
    expect(selectPrimaryPullRequest([oldMerged, newerMerged], null, 'feat/none')?.number).toBe(15);

    // Input & default summary shapes
    expect(BindPullRequestInputSchema.parse({ ref: ' acme/repo#42 ' }).ref).toBe('acme/repo#42');
    expect(
      PullRequestIdentityInputSchema.parse({ owner: 'acme', repo: 'repo', number: 42 }).host,
    ).toBeUndefined();
    expect(RefreshCodeSessionPullRequestsInputSchema.parse({}).refresh).toBe(false);
    expect(CodeSessionPullRequestsResponseSchema.parse({})).toEqual({
      pullRequestBindings: [],
      pinnedPullRequest: null,
      primaryPullRequest: null,
    });
    const summaryDefaults = CodeSessionSummarySchema.parse({
      id: 'cs_1',
      workspaceId: 'ws_1',
      title: 'Fix auth',
      slug: 'fix-auth',
      providerProfileId: 'prof_1',
      createdAt: now,
      updatedAt: now,
      mounts: [],
      runtimeState: 'idle',
      pendingApprovalCount: 0,
    });
    expect(summaryDefaults.pullRequestBindings).toEqual([]);
    expect(summaryDefaults.pinnedPullRequest).toBeNull();
    expect(summaryDefaults.primaryPullRequest).toBeNull();
  });

  it('validates Phase 7 orchestration contracts, spawn pause default, and parent Pull Request rollup', async () => {
    const {
      ApprovalCategorySchema,
      CodeBriefDeliverySchema,
      CodeBriefSchema,
      CodeSessionSchema,
      EditedSplitPayloadSchema,
      ProviderProfileSchema,
      ResolveApprovalInputSchema,
      SpawnChildSpecSchema,
      WorkspaceSettingsSchema,
      WsEventTypeSchema,
      selectParentPrimaryPullRequest,
    } = await import('./index.js');

    expect(WorkspaceSettingsSchema.parse({}).codeSpawnPause).toBe(8);
    expect(ApprovalCategorySchema.parse('code_split')).toBe('code_split');
    expect(ApprovalCategorySchema.parse('code_spawn_continue')).toBe('code_spawn_continue');
    expect(WsEventTypeSchema.parse('code_session.child_spawned')).toBe(
      'code_session.child_spawned',
    );
    expect(WsEventTypeSchema.parse('code_session.counterpart_message')).toBe(
      'code_session.counterpart_message',
    );
    expect(WsEventTypeSchema.parse('code_session.spawn_paused')).toBe('code_session.spawn_paused');
    expect(WsEventTypeSchema.parse('code_session.children_stopped')).toBe(
      'code_session.children_stopped',
    );

    const brief = CodeBriefSchema.parse({
      goal: 'Add tree storage',
      owns: ['packages/storage'],
      constraints: ['Do not change Phase 6 root launch'],
      acceptanceCheck: 'Migration v10 tests pass',
      sharedDecisions: ['One Code Session type'],
      delivery: 'open_pr',
    });
    expect(brief.projectId).toBeUndefined();
    expect(brief.delivery).toBe('open_pr');
    expect(CodeBriefDeliverySchema.parse('draft_pr')).toBe('draft_pr');
    expect(
      SpawnChildSpecSchema.parse({
        title: 'Storage',
        brief,
      }).title,
    ).toBe('Storage');
    expect(
      EditedSplitPayloadSchema.parse({
        children: [{ title: 'Storage', brief }],
      }).children,
    ).toHaveLength(1);
    expect(
      ResolveApprovalInputSchema.parse({
        decision: 'approve_once',
        editedSplit: { children: [{ title: 'Storage', brief }] },
      }).editedSplit?.children,
    ).toHaveLength(1);

    const session = CodeSessionSchema.parse({
      id: 'cs_1',
      workspaceId: 'ws_1',
      title: 'Fix auth',
      slug: 'fix-auth',
      providerProfileId: 'prof_1',
      createdAt: now,
      updatedAt: now,
    });
    expect(session.unattendedSpawnCount).toBe(0);
    expect(session.childCount).toBe(0);

    const profile = ProviderProfileSchema.parse({
      id: 'prof_1',
      workspaceId: 'ws_1',
      driverId: 'agy',
      name: 'Antigravity',
      createdAt: now,
      updatedAt: now,
    });
    expect(profile.childDefaultModel).toBeNull();
    expect(profile.childDefaultReasoningLevel).toBeUndefined();

    const parentOpen = {
      host: 'github.com',
      owner: 'acme',
      repo: 'app',
      number: 1,
      url: 'https://github.com/acme/app/pull/1',
      title: 'Parent',
      state: 'OPEN' as const,
      isDraft: false,
      origin: 'lookup' as const,
      fetchedAt: now,
      glance: 'open' as const,
      githubUpdatedAt: '2026-12-20T00:00:00.000Z',
    };
    const descendantConflict = {
      ...parentOpen,
      number: 2,
      title: 'Child conflict',
      glance: 'conflicts' as const,
      mergeable: 'CONFLICTING' as const,
      githubUpdatedAt: '2026-12-21T00:00:00.000Z',
    };
    const descendantFailing = {
      ...parentOpen,
      number: 3,
      title: 'Child failing',
      glance: 'checks_failing' as const,
      checksStatus: 'failing' as const,
      githubUpdatedAt: '2026-12-22T00:00:00.000Z',
    };

    expect(selectParentPrimaryPullRequest([], null, null, [])).toBeNull();
    expect(
      selectParentPrimaryPullRequest(
        [parentOpen],
        { host: 'github.com', owner: 'acme', repo: 'app', number: 1 },
        null,
        [descendantConflict],
      )?.number,
    ).toBe(1);
    expect(
      selectParentPrimaryPullRequest([parentOpen], null, null, [descendantConflict])?.number,
    ).toBe(1);
    expect(
      selectParentPrimaryPullRequest([], null, null, [descendantFailing, descendantConflict])
        ?.number,
    ).toBe(2);
  });

  it('validates unified workbench & Bot-managed autonomous SDLC contracts (M1)', () => {
    const now = new Date().toISOString();

    expect(WorkspaceSettingsSchema.parse({}).botAutonomousCycleLimit).toBe(6);
    expect(WorkspaceSettingsSchema.safeParse({ botAutonomousCycleLimit: 0 }).success).toBe(false);
    expect(WorkspaceSettingsSchema.safeParse({ botAutonomousCycleLimit: 51 }).success).toBe(false);
    expect(
      WorkspaceSettingsSchema.parse({ botAutonomousCycleLimit: 12 }).botAutonomousCycleLimit,
    ).toBe(12);
    expect(WorkspaceSettingsSchema.parse({}).autoVacuumMergedPullRequests).toBe(true);
    expect(WorkspaceSettingsSchema.parse({}).agentIdleVacuumHours).toBe(24);
    expect(WorkspaceSettingsSchema.safeParse({ agentIdleVacuumHours: -1 }).success).toBe(false);
    expect(WorkspaceSettingsSchema.safeParse({ agentIdleVacuumHours: 721 }).success).toBe(false);
    expect(WorkspaceSettingsSchema.parse({ agentIdleVacuumHours: 0 }).agentIdleVacuumHours).toBe(0);

    const parsedBot = BotSchema.parse({
      id: 'bot_em',
      workspaceId: 'ws_1',
      slug: 'em',
      name: 'Engineering Manager',
      avatar: { kind: 'horizon', value: 'cobalt' },
      defaultProviderProfileId: 'prof_1',
      defaultCodeProviderProfileId: 'prof_2',
      defaultCodeModel: 'claude-sonnet',
      defaultCodeReasoningLevel: 'high',
      createdAt: now,
      updatedAt: now,
    });
    expect(parsedBot.defaultCodeProviderProfileId).toBe('prof_2');
    expect(parsedBot.defaultCodeModel).toBe('claude-sonnet');
    expect(parsedBot.defaultCodeReasoningLevel).toBe('high');

    expect(
      CreateBotInputSchema.parse({
        slug: 'em',
        name: 'EM',
        avatar: { kind: 'horizon', value: 'cobalt' },
        defaultProviderProfileId: 'prof_1',
        defaultCodeProviderProfileId: null,
        defaultCodeModel: null,
        defaultCodeReasoningLevel: null,
      }).defaultCodeProviderProfileId,
    ).toBeNull();
    expect(
      UpdateBotInputSchema.parse({
        defaultCodeProviderProfileId: 'prof_3',
        defaultCodeModel: 'gpt-5',
        defaultCodeReasoningLevel: 'medium',
      }).defaultCodeModel,
    ).toBe('gpt-5');

    const brief = CodeBriefSchema.parse({
      goal: 'Implement auth redirect',
      owns: ['apps/api/**'],
      constraints: ['No breaking changes'],
      acceptanceCheck: 'pnpm test passes',
      sharedDecisions: ['Use OAuth2 PKCE'],
    });
    expect(brief.skills).toEqual([]);

    const briefWithSkills = CodeBriefSchema.parse({
      goal: 'Review auth redirect',
      owns: ['apps/api/**'],
      constraints: [],
      acceptanceCheck: 'Tests green',
      sharedDecisions: [],
      skills: ['code-review', 'write-spec'],
    });
    expect(briefWithSkills.skills).toEqual(['code-review', 'write-spec']);

    const validDispatch = BotDispatchInputSchema.parse({
      sessions: [
        {
          title: 'Auth API',
          projectId: 'proj_1',
          branch: 'singularity/auth-api',
          brief: briefWithSkills,
        },
      ],
    });
    expect(validDispatch.sessions).toHaveLength(1);
    expect(validDispatch.sessions[0]?.branch).toBe('singularity/auth-api');

    expect(BotDispatchInputSchema.safeParse({ sessions: [] }).success).toBe(false);
    // Repo-less Agents (no projectId) are allowed for research, analysis, writing, and MCP tasks
    const repoLessDispatch = BotDispatchInputSchema.parse({
      sessions: [{ title: 'Research competitor pricing', brief }],
    });
    expect(repoLessDispatch.sessions[0]?.projectId).toBeUndefined();
    const repoLessHumanCreate = CreateCodeSessionInputSchema.parse({
      prompt: 'Audit our onboarding spec',
      linkedConversationId: 'conv_1',
    });
    expect(repoLessHumanCreate.projectId).toBeUndefined();
    expect(repoLessHumanCreate.linkedConversationId).toBe('conv_1');
    expect(
      BotDispatchInputSchema.safeParse({
        sessions: Array.from({ length: 13 }, (_, idx) => ({
          title: `Task ${idx}`,
          projectId: 'proj_1',
          brief,
        })),
      }).success,
    ).toBe(false);

    expect(ApprovalCategorySchema.parse('code_dispatch')).toBe('code_dispatch');
    expect(CodeSessionTurnInitiatorSchema.parse('bot')).toBe('bot');
    expect(CodeSessionTurnInitiatorSchema.parse('human')).toBe('human');
    expect(CodeSessionTurnInitiatorSchema.parse('parent')).toBe('parent');

    const parsedCs = CodeSessionSchema.parse({
      id: 'cs_m1',
      workspaceId: 'ws_1',
      title: 'Auth API',
      slug: 'auth-api',
      providerProfileId: 'prof_1',
      createdAt: now,
      updatedAt: now,
    });
    expect(parsedCs.lastTurnInitiator).toBeNull();

    expect(summarizeChecklistProgress(null)).toBeNull();
    const progress = summarizeChecklistProgress({
      items: [
        { title: 'Step 1', status: 'completed' },
        { title: 'Step 2', status: 'in_progress' },
        { title: 'Step 3', status: 'pending' },
      ],
      actorBotId: null,
      actorBotSlug: null,
      turnId: 'turn_1',
      updatedAt: now,
    });
    expect(ChecklistProgressSummarySchema.parse(progress)).toEqual({
      total: 3,
      completed: 1,
      inProgress: 1,
      currentStepTitle: 'Step 2',
    });

    expect(WsEventTypeSchema.parse('bot.cycle_limit_reached')).toBe('bot.cycle_limit_reached');
    expect(WsEventTypeSchema.parse('bot.cycle_resumed')).toBe('bot.cycle_resumed');
    expect(WsEventTypeSchema.parse('bot.cycle_dismissed')).toBe('bot.cycle_dismissed');
    expect(
      BotCycleLimitReachedPayloadSchema.parse(
        BotCyclePausedStateSchema.parse({
          conversationId: 'conv_1',
          botId: 'bot_em',
          botSlug: 'em',
          cycleCount: 6,
          cycleLimit: 6,
          pendingWakeCount: 2,
          sessionTitles: ['Auth API', 'Auth Tests'],
        }),
      ).pendingWakeCount,
    ).toBe(2);
  });

  it('validates Bot memory lifecycle, session rotation, routine sessionMode, and WS schemas', () => {
    const now = '2026-12-27T02:30:00.000Z';

    const rotationDefaults = SessionRotationPolicySchema.parse({});
    expect(rotationDefaults).toEqual({
      idleRotateHours: 24,
      maxTurnsPerSession: 40,
      distillMinTurns: 4,
      handoffTailMessages: 6,
    });
    expect(
      SessionRotationPolicySchema.parse({
        idleRotateHours: null,
        maxTurnsPerSession: null,
        distillMinTurns: 1,
        handoffTailMessages: 0,
      }),
    ).toEqual({
      idleRotateHours: null,
      maxTurnsPerSession: null,
      distillMinTurns: 1,
      handoffTailMessages: 0,
    });
    expect(SessionRotationPolicySchema.safeParse({ idleRotateHours: 0 }).success).toBe(false);
    expect(SessionRotationPolicySchema.safeParse({ idleRotateHours: 721 }).success).toBe(false);
    expect(SessionRotationPolicySchema.safeParse({ maxTurnsPerSession: 4 }).success).toBe(false);
    expect(SessionRotationPolicySchema.safeParse({ maxTurnsPerSession: 501 }).success).toBe(false);
    expect(SessionRotationPolicySchema.safeParse({ distillMinTurns: 0 }).success).toBe(false);
    expect(SessionRotationPolicySchema.safeParse({ handoffTailMessages: 21 }).success).toBe(false);

    const wsSettings = WorkspaceSettingsSchema.parse({});
    expect(wsSettings.sessionRotation).toEqual(rotationDefaults);

    const gardeningDefaults = MemoryGardeningPolicySchema.parse({});
    expect(gardeningDefaults).toEqual({
      enabled: true,
      cron: '0 3 * * 0',
      notifyOnContradictions: true,
    });
    expect(MemoryGardeningPolicySchema.safeParse({ cron: '   ' }).success).toBe(false);

    const botMemorySettings = BotMemorySettingsSchema.parse({});
    expect(botMemorySettings).toEqual({
      rotationOverride: null,
      gardening: gardeningDefaults,
    });

    const botWithDefaults = BotSchema.parse({
      id: 'bot_mem',
      workspaceId: 'ws_1',
      slug: 'keeper',
      name: 'Keeper',
      avatar: { kind: 'horizon', value: 'cobalt' },
      defaultProviderProfileId: 'prof_1',
      createdAt: now,
      updatedAt: now,
    });
    expect(botWithDefaults.memorySettings).toEqual(botMemorySettings);
    expect(botWithDefaults.lastGardenedAt).toBeNull();
    expect(botWithDefaults.lastGardenSummary).toBeNull();

    const createBotInput = CreateBotInputSchema.parse({
      slug: 'keeper',
      name: 'Keeper',
      avatar: { kind: 'horizon', value: 'cobalt' },
      defaultProviderProfileId: 'prof_1',
      memorySettings: {
        rotationOverride: { maxTurnsPerSession: 25 },
        gardening: { enabled: false, cron: '0 4 * * 1', notifyOnContradictions: false },
      },
    });
    expect(createBotInput.memorySettings?.rotationOverride).toEqual({
      maxTurnsPerSession: 25,
    });
    expect(createBotInput.memorySettings?.rotationOverride?.idleRotateHours).toBeUndefined();
    expect(createBotInput.memorySettings?.rotationOverride?.distillMinTurns).toBeUndefined();
    expect(createBotInput.memorySettings?.rotationOverride?.handoffTailMessages).toBeUndefined();

    const updateBotInput = UpdateBotInputSchema.parse({
      memorySettings: {
        gardening: { enabled: false },
      },
    });
    expect(updateBotInput.memorySettings?.gardening?.enabled).toBe(false);

    expect(MemoryGardenRunStatusSchema.parse('completed')).toBe('completed');
    expect(MemoryGardenRunTriggerSchema.parse('scheduled')).toBe('scheduled');
    const gardenRun = MemoryGardenRunSchema.parse({
      id: 'mg_1',
      workspaceId: 'ws_1',
      botId: 'bot_mem',
      trigger: 'manual',
      status: 'completed',
      startedAt: now,
    });
    expect(gardenRun.summary).toBe('');
    expect(gardenRun.filesUpdated).toBe(0);
    expect(gardenRun.filesArchived).toBe(0);
    expect(gardenRun.contradictionsFlagged).toBe(0);
    expect(gardenRun.error).toBeNull();
    expect(gardenRun.finishedAt).toBeNull();

    expect(
      BotMemoryOverviewSchema.parse({
        indexPath: 'bots/keeper/memory/MEMORY.md',
        indexContent: '# Memory',
        indexChars: 8,
        indexMaxChars: 6000,
        activeFiles: ['MEMORY.md', 'projects.md'],
        activeFilesCap: 30,
        archiveFiles: ['archive/handoff-1.md'],
        budgetPressure: false,
        memorySettings: botMemorySettings,
        lastGardenedAt: now,
        lastGardenSummary: 'Consolidated 2 notes',
        recentRuns: [gardenRun],
      }).activeFilesCap,
    ).toBe(30);
    expect(
      BotMemoryFileResponseSchema.parse({
        path: 'MEMORY.md',
        content: '# Memory',
        byteSize: 8,
        updatedAt: now,
      }).path,
    ).toBe('MEMORY.md');
    expect(
      PutBotMemoryFileInputSchema.parse({ path: '  projects.md  ', content: '# Projects' }).path,
    ).toBe('projects.md');
    expect(
      PutBotMemoryFileResponseSchema.parse({ path: 'projects.md', byteSize: 10, updatedAt: now })
        .byteSize,
    ).toBe(10);
    expect(
      DeleteBotMemoryFileResponseSchema.parse({ ok: true, archivedPath: 'archive/projects.md' }).ok,
    ).toBe(true);
    expect(TriggerMemoryGardenResponseSchema.parse({ run: gardenRun }).run.id).toBe('mg_1');

    const pointer = SessionPointerSchema.parse({
      id: 'sess_1',
      workspaceId: 'ws_1',
      botId: 'bot_mem',
      contextType: 'direct_chat',
      contextId: 'dc_1',
      providerProfileId: 'prof_1',
      lastActiveAt: now,
      createdAt: now,
    });
    expect(pointer.turnCount).toBe(0);
    expect(pointer.rotatedAt).toBeNull();
    expect(pointer.lastRotatedMessageId).toBeNull();

    const legacyRoutineTarget = RoutineTargetSchema.parse({
      kind: 'bot',
      botId: 'bot_mem',
      destination: { kind: 'direct_chat' },
      promptTemplate: 'Daily check-in',
    });
    expect(legacyRoutineTarget.kind).toBe('bot');
    if (legacyRoutineTarget.kind === 'bot') {
      expect(legacyRoutineTarget.sessionMode).toBe('fresh');
      expect(legacyRoutineTarget.recentContextMessages).toBeUndefined();
    }

    const reuseRoutineTarget = RoutineTargetSchema.parse({
      kind: 'bot',
      botId: 'bot_mem',
      destination: { kind: 'channel', id: 'ch_1' },
      promptTemplate: 'Check channel',
      sessionMode: 'reuse',
      recentContextMessages: 5,
    });
    if (reuseRoutineTarget.kind === 'bot') {
      expect(reuseRoutineTarget.sessionMode).toBe('reuse');
      expect(reuseRoutineTarget.recentContextMessages).toBe(5);
    }
    expect(
      RoutineTargetSchema.safeParse({
        kind: 'bot',
        botId: 'bot_mem',
        destination: { kind: 'run_log' },
        promptTemplate: 'Too much context',
        recentContextMessages: 13,
      }).success,
    ).toBe(false);

    const rotationBlock = MessageBlockSchema.parse({
      kind: 'session_rotation',
      botId: 'bot_mem',
      botSlug: 'keeper',
      reason: 'turn_limit',
      distilled: false,
      distillationSkippedReason: 'timeout',
      archivePath: 'bots/keeper/memory/archive/handoff-dc_1.md',
    });
    expect(rotationBlock.kind).toBe('session_rotation');

    expect(
      RotateConversationSessionInputSchema.parse({ botId: 'bot_mem', skipDistillation: true }),
    ).toEqual({ botId: 'bot_mem', skipDistillation: true });
    expect(
      RotateConversationSessionResponseSchema.parse({
        rotated: [
          {
            botId: 'bot_mem',
            botSlug: 'keeper',
            distilled: false,
            skippedReason: 'below_min_turns',
          },
        ],
      }).rotated,
    ).toHaveLength(1);

    expect(WsEventTypeSchema.parse('session.rotated')).toBe('session.rotated');
    expect(WsEventTypeSchema.parse('bot.memory_gardened')).toBe('bot.memory_gardened');
    expect(
      SessionRotatedPayloadSchema.parse({
        conversationId: 'dc_1',
        botId: 'bot_mem',
        botSlug: 'keeper',
        reason: 'manual',
        distilled: true,
      }).distilled,
    ).toBe(true);
    expect(
      BotMemoryGardenedPayloadSchema.parse({
        botId: 'bot_mem',
        run: gardenRun,
      }).run.id,
    ).toBe('mg_1');
  });

  it('validates daemon-served UI auth contracts and workspace.settings_updated WS event', () => {
    expect(CreateAuthSessionInputSchema.parse({ token: '  abc123  ' })).toEqual({
      token: 'abc123',
    });
    expect(CreateAuthSessionInputSchema.safeParse({ token: '   ' }).success).toBe(false);

    expect(ExchangeBootstrapCodeInputSchema.parse({ code: '  bstrap_0123  ' })).toEqual({
      code: 'bstrap_0123',
    });
    expect(ExchangeBootstrapCodeInputSchema.safeParse({ code: '' }).success).toBe(false);

    expect(
      AuthSessionResultSchema.parse({
        ok: true,
        expiresAt: now,
      }),
    ).toEqual({
      ok: true,
      expiresAt: now,
    });
    expect(AuthSessionResultSchema.safeParse({ ok: false, expiresAt: now }).success).toBe(false);
    expect(AuthSessionResultSchema.safeParse({ ok: true, expiresAt: 'not-a-date' }).success).toBe(
      false,
    );

    const status = AuthStatusResponseSchema.parse({
      authenticated: true,
      mode: 'cookie',
      actor: { kind: 'human', id: 'local-owner' },
      workspaceId: 'ws_default',
    });
    expect(status.mode).toBe('cookie');
    expect(
      AuthStatusResponseSchema.parse({
        authenticated: true,
        mode: 'bearer',
        actor: { kind: 'human', id: 'local-owner' },
        workspaceId: 'ws_default',
      }).mode,
    ).toBe('bearer');
    expect(
      AuthStatusResponseSchema.safeParse({
        authenticated: false,
        mode: 'cookie',
        actor: { kind: 'human', id: 'local-owner' },
        workspaceId: 'ws_default',
      }).success,
    ).toBe(false);
    expect(
      AuthStatusResponseSchema.safeParse({
        authenticated: true,
        mode: 'query',
        actor: { kind: 'human', id: 'local-owner' },
        workspaceId: 'ws_default',
      }).success,
    ).toBe(false);

    expect(WsEventTypeSchema.parse('workspace.settings_updated')).toBe(
      'workspace.settings_updated',
    );
    const workspace = WorkspaceSchema.parse({
      id: 'ws_default',
      name: 'Singularity',
      rootPath: '/Users/dev/Singularity',
      createdAt: now,
      updatedAt: now,
    });
    expect(WorkspaceSettingsUpdatedPayloadSchema.parse({ workspace }).workspace.id).toBe(
      'ws_default',
    );
  });

  it('validates harness actor kind, WorkspaceSettings MCP defaults/bounds, AgentRun, MCP tool schemas, and agent_run.updated WS event', () => {
    expect(ActorKindSchema.parse('harness')).toBe('harness');
    expect(CodeSessionTurnInitiatorSchema.parse('harness')).toBe('harness');
    expect(CodeAutonomyPolicySchema.parse('code_default')).toBe('code_default');

    const defaultSettings = WorkspaceSettingsSchema.parse({});
    expect(defaultSettings.keepDaemonOnQuit).toBe(true);
    expect(defaultSettings.launchAtLogin).toBe(false);
    expect(defaultSettings.webhookPort).toBe(43020);
    expect(defaultSettings.tunnelProvider).toBe('none');
    expect(defaultSettings.tunnelConfig).toEqual({});
    expect(defaultSettings.userAgentsEnabled).toBe(true);
    expect(defaultSettings.codeSpawnPause).toBe(8);
    expect(defaultSettings.botAutonomousCycleLimit).toBe(6);
    expect(defaultSettings.autoVacuumMergedPullRequests).toBe(true);
    expect(defaultSettings.agentIdleVacuumHours).toBe(24);
    expect(defaultSettings.sessionRotation).toEqual({
      idleRotateHours: 24,
      maxTurnsPerSession: 40,
      distillMinTurns: 4,
      handoffTailMessages: 6,
    });
    expect(defaultSettings.mcpAllowedRoots).toEqual([]);
    expect(defaultSettings.mcpDefaultAutonomyPolicy).toBe('code_default');
    expect(defaultSettings.mcpAllowAutoPolicy).toBe(false);
    expect(defaultSettings.mcpApprovalTimeoutSec).toBe(300);
    expect(defaultSettings.mcpDefaultSyncTimeoutSec).toBe(120);

    // Partial workspace settings patch must NEVER inject defaults for omitted fields (BLOCKER-2)
    const partialUpdate = UpdateWorkspaceSettingsInputSchema.parse({
      settings: { codeSpawnPause: 12 },
    });
    expect(partialUpdate.settings).toEqual({ codeSpawnPause: 12 });
    expect(Object.keys(partialUpdate.settings ?? {})).toEqual(['codeSpawnPause']);

    const emptyPatch = UpdateWorkspaceSettingsInputSchema.parse({ settings: {} });
    expect(emptyPatch.settings).toEqual({});
    expect(Object.keys(emptyPatch.settings ?? {})).toEqual([]);

    const rotationOnlyPatch = WorkspaceSettingsPatchSchema.parse({
      sessionRotation: { idleRotateHours: 12 },
    });
    expect(rotationOnlyPatch).toEqual({ sessionRotation: { idleRotateHours: 12 } });
    expect(Object.keys(rotationOnlyPatch)).toEqual(['sessionRotation']);
    expect(Object.keys(rotationOnlyPatch.sessionRotation ?? {})).toEqual(['idleRotateHours']);

    const mcpRootsPatch = UpdateWorkspaceSettingsInputSchema.parse({
      settings: { mcpAllowedRoots: ['  /Users/dev/repos  '] },
    });
    expect(mcpRootsPatch.settings).toEqual({ mcpAllowedRoots: ['/Users/dev/repos'] });
    expect(Object.keys(mcpRootsPatch.settings ?? {})).toEqual(['mcpAllowedRoots']);

    expect(
      UpdateWorkspaceSettingsInputSchema.safeParse({ settings: { codeSpawnPause: 0 } }).success,
    ).toBe(false);
    expect(
      UpdateWorkspaceSettingsInputSchema.safeParse({ settings: { mcpApprovalTimeoutSec: 9 } })
        .success,
    ).toBe(false);
    expect(
      UpdateWorkspaceSettingsInputSchema.safeParse({
        settings: { mcpAllowedRoots: ['/tmp/bad\0root'] },
      }).success,
    ).toBe(false);

    // Merging partial patch onto persisted settings preserves untouched fields
    const persistedSettings = WorkspaceSettingsSchema.parse({
      webhookPort: 44444,
      tunnelProvider: 'tailscale',
      mcpAllowedRoots: ['/Users/dev/repos'],
      mcpDefaultAutonomyPolicy: 'code_loose',
      mcpAllowAutoPolicy: true,
      mcpApprovalTimeoutSec: 600,
      mcpDefaultSyncTimeoutSec: 180,
    });
    const mergedSettings = WorkspaceSettingsSchema.parse({
      ...persistedSettings,
      ...partialUpdate.settings,
    });
    expect(mergedSettings.codeSpawnPause).toBe(12);
    expect(mergedSettings.webhookPort).toBe(44444);
    expect(mergedSettings.tunnelProvider).toBe('tailscale');
    expect(mergedSettings.mcpAllowedRoots).toEqual(['/Users/dev/repos']);
    expect(mergedSettings.mcpDefaultAutonomyPolicy).toBe('code_loose');
    expect(mergedSettings.mcpAllowAutoPolicy).toBe(true);
    expect(mergedSettings.mcpApprovalTimeoutSec).toBe(600);
    expect(mergedSettings.mcpDefaultSyncTimeoutSec).toBe(180);

    const customSettings = WorkspaceSettingsSchema.parse({
      mcpAllowedRoots: ['  /Users/dev/repos  '],
      mcpDefaultAutonomyPolicy: 'code_loose',
      mcpAllowAutoPolicy: true,
      mcpApprovalTimeoutSec: 10,
      mcpDefaultSyncTimeoutSec: 300,
    });
    expect(customSettings.mcpAllowedRoots).toEqual(['/Users/dev/repos']);
    expect(customSettings.mcpDefaultAutonomyPolicy).toBe('code_loose');
    expect(customSettings.mcpAllowAutoPolicy).toBe(true);

    expect(WorkspaceSettingsSchema.safeParse({ mcpAllowedRoots: ['/tmp/bad\0root'] }).success).toBe(
      false,
    );
    expect(WorkspaceSettingsSchema.safeParse({ mcpAllowedRoots: ['   '] }).success).toBe(false);
    expect(WorkspaceSettingsSchema.safeParse({ mcpApprovalTimeoutSec: 9 }).success).toBe(false);
    expect(WorkspaceSettingsSchema.safeParse({ mcpApprovalTimeoutSec: 3601 }).success).toBe(false);
    expect(WorkspaceSettingsSchema.safeParse({ mcpDefaultSyncTimeoutSec: 4 }).success).toBe(false);
    expect(WorkspaceSettingsSchema.safeParse({ mcpDefaultSyncTimeoutSec: 301 }).success).toBe(
      false,
    );

    const defaultSession = CodeSessionSchema.parse({
      id: 'cs_default',
      workspaceId: 'ws_1',
      title: 'Human session',
      slug: 'human-session',
      providerProfileId: 'prof_1',
      createdAt: now,
      updatedAt: now,
    });
    expect(defaultSession.createdByActorKind).toBe('human');
    expect(defaultSession.createdByActorId).toBeNull();
    expect(defaultSession.externalCwd).toBeNull();
    expect(defaultSession.readOnly).toBe(false);

    const harnessSession = CodeSessionSchema.parse({
      id: 'cs_harness',
      workspaceId: 'ws_1',
      title: 'Harness session',
      slug: 'harness-session',
      providerProfileId: 'prof_1',
      createdByActorKind: 'harness',
      createdByActorId: 'claude-code',
      externalCwd: '/Users/dev/repo/packages/core',
      readOnly: true,
      lastTurnInitiator: 'harness',
      createdAt: now,
      updatedAt: now,
    });
    expect(harnessSession.createdByActorKind).toBe('harness');
    expect(harnessSession.createdByActorId).toBe('claude-code');
    expect(harnessSession.externalCwd).toBe('/Users/dev/repo/packages/core');
    expect(harnessSession.readOnly).toBe(true);

    expect(AGENT_RUN_TERMINAL_STATUSES).toEqual([
      'completed',
      'failed',
      'cancelled',
      'interrupted',
    ]);
    expect(isTerminalAgentRunStatus('running')).toBe(false);
    expect(isTerminalAgentRunStatus('waiting_approval')).toBe(false);
    for (const status of AGENT_RUN_TERMINAL_STATUSES) {
      expect(AgentRunStatusSchema.parse(status)).toBe(status);
      expect(isTerminalAgentRunStatus(status)).toBe(true);
    }

    const run = AgentRunSchema.parse({
      id: 'run_1',
      workspaceId: 'ws_1',
      codeSessionId: 'cs_harness',
      turnId: 'turn_1',
      initiatorKind: 'harness',
      initiatorId: 'claude-code',
      status: 'running',
      startedAt: now,
      updatedAt: now,
    });
    expect(run.output).toBeNull();
    expect(run.stopReason).toBeNull();
    expect(run.error).toBeNull();
    expect(run.durationMs).toBe(0);
    expect(run.toolCallCount).toBe(0);
    expect(run.completedAt).toBeNull();

    const pendingApproval = PendingApprovalSummarySchema.parse({
      id: 'appr_1',
      category: 'shell',
      title: 'Run pnpm test',
    });
    const runResult = McpRunResultSchema.parse({
      agent_id: 'cs_harness',
      run_id: 'run_1',
      status: 'waiting_approval',
      duration_ms: 1500,
      tool_call_count: 2,
      worktree_path: '/Users/dev/repo',
      dashboard_url: 'http://127.0.0.1:43010/?codeSessionId=cs_harness',
      resource_uri: 'singularity://runs/run_1',
      next_action: 'Approve in Singularity UI or poll get_run',
      pending_approval: pendingApproval,
    });
    expect(runResult.pending_approval?.category).toBe('shell');
    expect(ListAgentRunsResponseSchema.parse({ runs: [run] }).runs).toHaveLength(1);

    const createAgentInput = McpCreateAgentInputSchema.parse({
      provider: 'codex',
      prompt: 'Audit auth middleware',
      cwd: '  /Users/dev/repo  ',
      create_worktree: true,
      autonomy_policy: 'supervised',
      timeout_seconds: 60,
      harness_name: 'claude-code',
    });
    expect(createAgentInput.role).toBe('writer');
    expect(createAgentInput.cwd).toBe('/Users/dev/repo');
    expect(
      McpCreateAgentInputSchema.safeParse({
        provider: 'codex',
        prompt: 'Hi',
        cwd: '/tmp/\0evil',
      }).success,
    ).toBe(false);
    expect(
      McpCreateAgentInputSchema.safeParse({
        provider: 'codex',
        prompt: 'Hi',
        timeout_seconds: 0,
      }).success,
    ).toBe(false);
    expect(
      McpCreateAgentInputSchema.safeParse({
        provider: 'codex',
        prompt: 'Hi',
        timeout_seconds: 301,
      }).success,
    ).toBe(false);

    const resumeInput = McpResumeAgentInputSchema.parse({
      agent_id: 'cs_harness',
      prompt: 'Continue with tests',
      async: true,
    });
    expect(resumeInput.async).toBe(true);
    expect(
      McpResumeAgentInputSchema.safeParse({
        agent_id: 'cs_harness',
        prompt: '   ',
      }).success,
    ).toBe(false);

    expect(McpGetRunInputSchema.parse({ run_id: 'run_1', wait_seconds: 0 }).wait_seconds).toBe(0);
    expect(McpGetRunInputSchema.parse({ run_id: 'run_1', wait_seconds: 300 }).wait_seconds).toBe(
      300,
    );
    expect(McpGetRunInputSchema.safeParse({ run_id: 'run_1', wait_seconds: -1 }).success).toBe(
      false,
    );
    expect(McpGetRunInputSchema.safeParse({ run_id: 'run_1', wait_seconds: 301 }).success).toBe(
      false,
    );

    expect(McpListAgentsInputSchema.parse({}).limit).toBe(20);
    expect(McpListAgentsInputSchema.safeParse({ limit: 0 }).success).toBe(false);
    expect(McpListAgentsInputSchema.safeParse({ limit: 101 }).success).toBe(false);

    const agentSummary = McpAgentSummarySchema.parse({
      id: 'cs_harness',
      provider_profile_id: 'prof_1',
      title: 'Audit auth',
      harness_name: 'claude-code',
      cwd: '/Users/dev/repo',
      status: 'active',
      runtime_state: 'idle',
      autonomy_policy: 'code_default',
      updated_at: now,
      dashboard_url: 'http://127.0.0.1:43010/?codeSessionId=cs_harness',
    });
    expect(McpListAgentsOutputSchema.parse({ agents: [agentSummary] }).agents).toHaveLength(1);

    expect(McpCancelRunInputSchema.parse({ run_id: 'run_1' }).run_id).toBe('run_1');
    expect(McpCancelRunOutputSchema.parse({ run_id: 'run_1', status: 'cancelled' }).status).toBe(
      'cancelled',
    );

    expect('commandOverride' in McpProviderSummarySchema.shape).toBe(false);
    expect('args' in McpProviderSummarySchema.shape).toBe(false);
    expect('envSecretRefs' in McpProviderSummarySchema.shape).toBe(false);
    const providersOutput = McpListProvidersOutputSchema.parse({
      providers: [
        {
          id: 'prof_1',
          name: 'Codex',
          driver_id: 'codex',
          available: true,
          auth_status: 'authenticated',
          default_model: 'gpt-5',
          default_effort: 'high',
          commandOverride: '/usr/local/bin/secret-cmd',
          args: ['--api-key=secret'],
          envSecretRefs: { OPENAI_API_KEY: 'secret_ref_1' },
        },
      ],
    });
    expect(providersOutput.providers[0]).not.toHaveProperty('commandOverride');
    expect(providersOutput.providers[0]).not.toHaveProperty('args');
    expect(providersOutput.providers[0]).not.toHaveProperty('envSecretRefs');

    const snippets = McpConfigSnippetResponseSchema.parse({
      daemonUrl: 'http://127.0.0.1:43010',
      mcpUrl: 'http://127.0.0.1:43010/mcp',
      stdioCommand: 'singularity stdio',
      snippets: {
        claudeDesktop: '{"mcpServers":{}}',
        cursor: '{"mcpServers":{}}',
        codex: '[mcp_servers.singularity]',
        streamableHttp: '{"url":"http://127.0.0.1:43010/mcp"}',
      },
    });
    expect(snippets.mcpUrl).toBe('http://127.0.0.1:43010/mcp');

    expect(WsEventTypeSchema.parse('agent_run.updated')).toBe('agent_run.updated');
    const wsPayload = AgentRunUpdatedPayloadSchema.parse({
      run,
      pendingApproval,
    });
    expect(wsPayload.run.id).toBe('run_1');
    expect(
      WsEventEnvelopeSchema.parse({
        seq: 10,
        ts: now,
        workspaceId: 'ws_1',
        type: 'agent_run.updated',
        payload: wsPayload,
      }).type,
    ).toBe('agent_run.updated');
  });
});
