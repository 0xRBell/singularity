import { describe, expect, it } from 'vitest';
import type { Approval, MessageBlock, WsEventEnvelope } from '@singularity/contracts';
import {
  applyApprovalWsEvent,
  applyConversationWsEvent,
  mergeMessageBlock,
  type ConversationEventState,
} from './conversation-events';

function emptyState(): ConversationEventState {
  return {
    messagesByConversation: {},
    botStatuses: {},
    activeTurnByConversation: {},
  };
}

describe('mergeMessageBlock', () => {
  it('replaces trailing cumulative thought blocks instead of duplicating them', () => {
    let blocks: MessageBlock[] = [];
    blocks = mergeMessageBlock(blocks, { kind: 'thought', text: 'Step 1' });
    blocks = mergeMessageBlock(blocks, { kind: 'thought', text: 'Step 1 -> Step 2' });
    expect(blocks).toEqual([{ kind: 'thought', text: 'Step 1 -> Step 2' }]);
  });

  it('updates tool_call in place by callId and replaces plan', () => {
    let blocks: MessageBlock[] = [];
    blocks = mergeMessageBlock(blocks, {
      kind: 'tool_call',
      callId: 'c1',
      name: 'read_file',
      status: 'running',
    });
    blocks = mergeMessageBlock(blocks, {
      kind: 'tool_call',
      callId: 'c1',
      name: 'read_file',
      status: 'completed',
      output: 'ok',
    });
    blocks = mergeMessageBlock(blocks, {
      kind: 'plan',
      steps: [{ title: 'Inspect', status: 'in_progress' }],
    });
    blocks = mergeMessageBlock(blocks, {
      kind: 'plan',
      steps: [{ title: 'Inspect', status: 'completed' }],
    });

    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toMatchObject({ kind: 'tool_call', callId: 'c1', status: 'completed' });
    expect(blocks[1]).toEqual({
      kind: 'plan',
      steps: [{ title: 'Inspect', status: 'completed' }],
    });
  });
});

describe('applyConversationWsEvent', () => {
  it('handles full turn lifecycle: started -> delta -> block -> completed', () => {
    let state = emptyState();

    const started: WsEventEnvelope = {
      seq: 1,
      ts: '2026-01-01T00:00:00.000Z',
      workspaceId: 'ws_1',
      type: 'turn.started',
      payload: {
        conversationId: 'conv_1',
        messageId: 'msg_1',
        turnId: 'turn_1',
        botId: 'bot_1',
        providerProfileId: 'prof_1',
      },
    };
    state = applyConversationWsEvent(state, started);
    expect(state.activeTurnByConversation.conv_1?.turnId).toBe('turn_1');
    expect(state.messagesByConversation.conv_1).toHaveLength(1);

    state = applyConversationWsEvent(state, {
      seq: 2,
      ts: '2026-01-01T00:00:01.000Z',
      workspaceId: 'ws_1',
      type: 'turn.delta',
      payload: {
        conversationId: 'conv_1',
        messageId: 'msg_1',
        turnId: 'turn_1',
        delta: 'Hello ',
      },
    });
    state = applyConversationWsEvent(state, {
      seq: 3,
      ts: '2026-01-01T00:00:02.000Z',
      workspaceId: 'ws_1',
      type: 'turn.delta',
      payload: {
        conversationId: 'conv_1',
        messageId: 'msg_1',
        turnId: 'turn_1',
        delta: 'world!',
      },
    });
    state = applyConversationWsEvent(state, {
      seq: 4,
      ts: '2026-01-01T00:00:03.000Z',
      workspaceId: 'ws_1',
      type: 'turn.completed',
      payload: {
        conversationId: 'conv_1',
        messageId: 'msg_1',
        turnId: 'turn_1',
      },
    });

    const msg = state.messagesByConversation.conv_1?.[0];
    expect(msg?.contentMd).toBe('Hello world!');
    expect(msg?.status).toBe('completed');
    expect(state.activeTurnByConversation.conv_1).toBeUndefined();
  });

  it('preserves partial output and appends error on turn.failed', () => {
    let state = emptyState();
    state = applyConversationWsEvent(state, {
      seq: 1,
      ts: '2026-01-01T00:00:00.000Z',
      workspaceId: 'ws_1',
      type: 'turn.started',
      payload: {
        conversationId: 'conv_1',
        messageId: 'msg_1',
        turnId: 'turn_1',
        botId: 'bot_1',
        providerProfileId: 'prof_1',
      },
    });
    state = applyConversationWsEvent(state, {
      seq: 2,
      ts: '2026-01-01T00:00:01.000Z',
      workspaceId: 'ws_1',
      type: 'turn.delta',
      payload: {
        conversationId: 'conv_1',
        messageId: 'msg_1',
        turnId: 'turn_1',
        delta: 'Partial text',
      },
    });
    state = applyConversationWsEvent(state, {
      seq: 3,
      ts: '2026-01-01T00:00:02.000Z',
      workspaceId: 'ws_1',
      type: 'turn.failed',
      payload: {
        conversationId: 'conv_1',
        messageId: 'msg_1',
        turnId: 'turn_1',
        error: 'Process exited',
      },
    });

    const msg = state.messagesByConversation.conv_1?.[0];
    expect(msg?.status).toBe('failed');
    expect(msg?.contentMd).toBe('Partial text\n\nError: Process exited');
    expect(state.activeTurnByConversation.conv_1).toBeUndefined();
  });

  it('deduplicates handoff blocks when both turn.block and session.handoff arrive', () => {
    let state = emptyState();
    state = applyConversationWsEvent(state, {
      seq: 1,
      ts: '2026-01-01T00:00:00.000Z',
      workspaceId: 'ws_1',
      type: 'turn.started',
      payload: {
        conversationId: 'conv_1',
        messageId: 'msg_1',
        turnId: 'turn_1',
        botId: 'bot_1',
        providerProfileId: 'prof_2',
      },
    });
    state = applyConversationWsEvent(state, {
      seq: 2,
      ts: '2026-01-01T00:00:01.000Z',
      workspaceId: 'ws_1',
      type: 'turn.block',
      payload: {
        conversationId: 'conv_1',
        messageId: 'msg_1',
        turnId: 'turn_1',
        block: {
          kind: 'handoff',
          fromProviderProfileId: 'prof_1',
          toProviderProfileId: 'prof_2',
          toProviderProfileName: 'Claude Work',
        },
      },
    });
    state = applyConversationWsEvent(state, {
      seq: 3,
      ts: '2026-01-01T00:00:01.000Z',
      workspaceId: 'ws_1',
      type: 'session.handoff',
      payload: {
        conversationId: 'conv_1',
        botId: 'bot_1',
        fromProviderProfileId: 'prof_1',
        toProviderProfileId: 'prof_2',
        toProviderProfileName: 'Claude Work',
      },
    });

    const msg = state.messagesByConversation.conv_1?.[0];
    const handoffs = msg?.blocks.filter((b) => b.kind === 'handoff') ?? [];
    expect(handoffs).toHaveLength(1);
    expect(handoffs[0]).toEqual({
      kind: 'handoff',
      fromProviderProfileId: 'prof_1',
      toProviderProfileId: 'prof_2',
      toProviderProfileName: 'Claude Work',
    });
  });
});

describe('applyApprovalWsEvent', () => {
  it('upserts created and resolved approvals', () => {
    const pending: Approval = {
      id: 'appr_1',
      workspaceId: 'ws_1',
      botId: 'bot_1',
      conversationId: 'conv_1',
      messageId: 'msg_1',
      routineRunId: null,
      category: 'file_write',
      title: 'Write shared/out.md',
      payload: { path: 'shared/out.md' },
      status: 'pending',
      resolvedByActorId: null,
      resolutionNote: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      resolvedAt: null,
    };

    let list = applyApprovalWsEvent([], {
      seq: 1,
      ts: '2026-01-01T00:00:00.000Z',
      workspaceId: 'ws_1',
      type: 'approval.created',
      payload: { approval: pending },
    });
    expect(list).toHaveLength(1);
    expect(list[0]?.status).toBe('pending');

    list = applyApprovalWsEvent(list, {
      seq: 2,
      ts: '2026-01-01T00:00:05.000Z',
      workspaceId: 'ws_1',
      type: 'approval.resolved',
      payload: {
        approval: {
          ...pending,
          status: 'approved',
          resolvedAt: '2026-01-01T00:00:05.000Z',
        },
      },
    });
    expect(list).toHaveLength(1);
    expect(list[0]?.status).toBe('approved');
  });
});
