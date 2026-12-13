import { describe, expect, it } from 'vitest';
import {
  ActorRefSchema,
  ApprovalSchema,
  AutonomyPolicySchema,
  BotSchema,
  BotSlugSchema,
  ConversationSchema,
  CreateBotInputSchema,
  CreateConversationInputSchema,
  CreateProviderProfileInputSchema,
  DaemonConfigSchema,
  DEFAULT_APP_BASE_PROMPT,
  InitializeWorkspaceInputSchema,
  MessageBlockSchema,
  MessageSchema,
  ProviderProfileSchema,
  ResolveApprovalInputSchema,
  SendMessageInputSchema,
  TurnEventSchema,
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
    expect(msg.blocks).toHaveLength(3);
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
});
