import { describe, expect, it } from 'vitest';
import type {
  Approval,
  Checklist,
  Conversation,
  Message,
  MessageBlock,
  WsEventEnvelope,
} from '@singularity/contracts';
import {
  applyApprovalWsEvent,
  applyConversationChecklistUpdate,
  applyConversationWsEvent,
  conversationMessagesHaveOlderThanFetched,
  filterPendingApprovalsForConversation,
  mergeConversationMessages,
  mergeInitialMessageInMap,
  mergeMessageBlock,
  mergeResumedMessageInMap,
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

  it('updates compaction blocks in place', () => {
    let blocks: MessageBlock[] = [];
    blocks = mergeMessageBlock(blocks, { kind: 'compaction', status: 'running' });
    blocks = mergeMessageBlock(blocks, {
      kind: 'compaction',
      status: 'completed',
      summary: 'Kept the plan',
    });
    expect(blocks).toEqual([{ kind: 'compaction', status: 'completed', summary: 'Kept the plan' }]);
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
    expect(state.activeTurnByConversation.conv_1?.startedAt).toBe('2026-01-01T00:00:00.000Z');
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
    expect(msg?.contentMd).toBe('Partial text');
    expect(msg?.blocks).toEqual([
      { kind: 'text', text: 'Partial text' },
      { kind: 'error', message: 'Process exited' },
    ]);
    expect(state.activeTurnByConversation.conv_1).toBeUndefined();
  });

  it('interleaves text blocks with tool_call blocks and separates contentMd with blank lines', () => {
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
        delta: 'Checking files.',
      },
    });
    state = applyConversationWsEvent(state, {
      seq: 3,
      ts: '2026-01-01T00:00:02.000Z',
      workspaceId: 'ws_1',
      type: 'turn.block',
      payload: {
        conversationId: 'conv_1',
        messageId: 'msg_1',
        turnId: 'turn_1',
        block: {
          kind: 'tool_call',
          callId: 'c1',
          name: 'read_file',
          status: 'completed',
        },
      },
    });
    state = applyConversationWsEvent(state, {
      seq: 4,
      ts: '2026-01-01T00:00:03.000Z',
      workspaceId: 'ws_1',
      type: 'turn.delta',
      payload: {
        conversationId: 'conv_1',
        messageId: 'msg_1',
        turnId: 'turn_1',
        delta: 'All done!',
      },
    });

    const msg = state.messagesByConversation.conv_1?.[0];
    expect(msg?.contentMd).toBe('Checking files.\n\nAll done!');
    expect(msg?.blocks).toEqual([
      { kind: 'text', text: 'Checking files.' },
      { kind: 'tool_call', callId: 'c1', name: 'read_file', status: 'completed' },
      { kind: 'text', text: 'All done!' },
    ]);
  });

  it('finalizes in-flight tool blocks on turn.interrupted / turn.failed and upserts terminal message snapshots when present', () => {
    let state = emptyState();
    state = applyConversationWsEvent(state, {
      seq: 1,
      ts: '2026-01-01T00:00:00.000Z',
      workspaceId: 'ws_1',
      type: 'turn.started',
      payload: {
        conversationId: 'conv_1',
        messageId: 'msg_int',
        turnId: 'turn_int',
        botId: 'bot_1',
        providerProfileId: 'prof_1',
      },
    });
    state = applyConversationWsEvent(state, {
      seq: 2,
      ts: '2026-01-01T00:00:01.000Z',
      workspaceId: 'ws_1',
      type: 'turn.block',
      payload: {
        conversationId: 'conv_1',
        messageId: 'msg_int',
        turnId: 'turn_int',
        block: {
          kind: 'tool_call',
          callId: 'tc_run',
          name: 'run_command',
          status: 'running',
        },
      },
    });
    // Fallback interruption (no message snapshot)
    state = applyConversationWsEvent(state, {
      seq: 3,
      ts: '2026-01-01T00:00:02.000Z',
      workspaceId: 'ws_1',
      type: 'turn.interrupted',
      payload: {
        conversationId: 'conv_1',
        messageId: 'msg_int',
        turnId: 'turn_int',
        reason: 'cancelled',
      },
    });
    const interrupted = state.messagesByConversation.conv_1?.find((m) => m.id === 'msg_int');
    expect(interrupted?.status).toBe('interrupted');
    expect(interrupted?.blocks).toEqual([
      { kind: 'tool_call', callId: 'tc_run', name: 'run_command', status: 'cancelled' },
    ]);

    // Terminal message snapshot replaces wholesale on turn.failed
    state = applyConversationWsEvent(state, {
      seq: 4,
      ts: '2026-01-01T00:00:03.000Z',
      workspaceId: 'ws_1',
      type: 'turn.started',
      payload: {
        conversationId: 'conv_1',
        messageId: 'msg_fail',
        turnId: 'turn_fail',
        botId: 'bot_1',
        providerProfileId: 'prof_1',
      },
    });
    state = applyConversationWsEvent(state, {
      seq: 5,
      ts: '2026-01-01T00:00:04.000Z',
      workspaceId: 'ws_1',
      type: 'turn.failed',
      payload: {
        conversationId: 'conv_1',
        messageId: 'msg_fail',
        turnId: 'turn_fail',
        error: 'Rate limited',
        message: {
          id: 'msg_fail',
          workspaceId: 'ws_1',
          conversationId: 'conv_1',
          actor: { kind: 'bot', id: 'bot_1' },
          turnId: 'turn_fail',
          providerProfileId: 'prof_1',
          status: 'failed',
          contentMd: 'Before failure',
          blocks: [
            { kind: 'text', text: 'Before failure' },
            { kind: 'tool_call', callId: 'tc_f', name: 'bash', status: 'failed' },
            { kind: 'error', message: 'Rate limited' },
          ],
          traceId: null,
          hopCount: 0,
          parentDelegationId: null,
          createdAt: '2026-01-01T00:00:03.000Z',
          updatedAt: '2026-01-01T00:00:04.000Z',
        },
      },
    });
    const failed = state.messagesByConversation.conv_1?.find((m) => m.id === 'msg_fail');
    expect(failed?.status).toBe('failed');
    expect(failed?.contentMd).toBe('Before failure');
    expect(failed?.blocks.some((b) => b.kind === 'tool_call' && b.status === 'running')).toBe(
      false,
    );
    expect(failed?.blocks[failed.blocks.length - 1]).toEqual({
      kind: 'error',
      message: 'Rate limited',
    });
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

  it('tracks parallel active turns, queued turns, delegation blocks, and loop-guard trace banners', () => {
    let state = emptyState();

    // Two bots start in parallel in #launch
    state = applyConversationWsEvent(state, {
      seq: 1,
      ts: '2026-01-01T00:00:00.000Z',
      workspaceId: 'ws_1',
      type: 'turn.started',
      payload: {
        conversationId: 'chan_1',
        messageId: 'm_a',
        turnId: 't_a',
        botId: 'bot_a',
        providerProfileId: 'p1',
      },
    });
    state = applyConversationWsEvent(state, {
      seq: 2,
      ts: '2026-01-01T00:00:00.100Z',
      workspaceId: 'ws_1',
      type: 'turn.started',
      payload: {
        conversationId: 'chan_1',
        messageId: 'm_b',
        turnId: 't_b',
        botId: 'bot_b',
        providerProfileId: 'p2',
      },
    });
    expect(state.activeTurnsByConversation?.chan_1).toHaveLength(2);

    // A third turn queues behind bot_a
    state = applyConversationWsEvent(state, {
      seq: 3,
      ts: '2026-01-01T00:00:00.200Z',
      workspaceId: 'ws_1',
      type: 'turn.queued',
      payload: {
        conversationId: 'chan_1',
        messageId: 'm_q',
        turnId: 't_q',
        botId: 'bot_a',
        promptPreview: 'Follow up',
        position: 1,
      },
    });
    expect(state.queuedTurnsByConversation?.chan_1).toHaveLength(1);

    // Delegation block streams into m_a and updates in place
    state = applyConversationWsEvent(state, {
      seq: 4,
      ts: '2026-01-01T00:00:00.300Z',
      workspaceId: 'ws_1',
      type: 'turn.block',
      payload: {
        conversationId: 'chan_1',
        messageId: 'm_a',
        turnId: 't_a',
        block: {
          kind: 'delegation',
          delegationId: 'del_1',
          targetBotId: 'bot_b',
          targetBotSlug: 'beta',
          task: 'Check numbers',
          status: 'running',
          targetConversationId: 'dm_beta',
          targetMessageId: 'm_beta_reply',
        },
      },
    });
    state = applyConversationWsEvent(state, {
      seq: 5,
      ts: '2026-01-01T00:00:00.400Z',
      workspaceId: 'ws_1',
      type: 'turn.block',
      payload: {
        conversationId: 'chan_1',
        messageId: 'm_a',
        turnId: 't_a',
        block: {
          kind: 'delegation',
          delegationId: 'del_1',
          targetBotId: 'bot_b',
          targetBotSlug: 'beta',
          task: 'Check numbers',
          status: 'completed',
          summary: 'Verified: 42',
          targetConversationId: 'dm_beta',
          targetMessageId: 'm_beta_reply',
        },
      },
    });
    const msgA = state.messagesByConversation.chan_1?.find((m) => m.id === 'm_a');
    expect(msgA?.blocks).toHaveLength(1);
    expect(msgA?.blocks[0]).toMatchObject({
      kind: 'delegation',
      status: 'completed',
      summary: 'Verified: 42',
      targetConversationId: 'dm_beta',
      targetMessageId: 'm_beta_reply',
    });

    // Delegated turn.started in target Bot's Direct Chat preserves parentDelegationId on streaming placeholder
    state = applyConversationWsEvent(state, {
      seq: 55,
      ts: '2026-01-01T00:00:00.350Z',
      workspaceId: 'ws_1',
      type: 'turn.started',
      payload: {
        conversationId: 'dm_beta',
        messageId: 'm_beta_reply',
        turnId: 't_beta_del',
        botId: 'bot_b',
        providerProfileId: 'p2',
        parentDelegationId: 'del_1',
      },
    });
    const betaReply = state.messagesByConversation.dm_beta?.find((m) => m.id === 'm_beta_reply');
    expect(betaReply?.parentDelegationId).toBe('del_1');
    expect(betaReply?.status).toBe('streaming');

    // Completing t_a leaves t_b active; starting t_q removes it from queue
    state = applyConversationWsEvent(state, {
      seq: 6,
      ts: '2026-01-01T00:00:00.500Z',
      workspaceId: 'ws_1',
      type: 'turn.completed',
      payload: { conversationId: 'chan_1', messageId: 'm_a', turnId: 't_a' },
    });
    expect(state.activeTurnsByConversation?.chan_1).toHaveLength(1);
    state = applyConversationWsEvent(state, {
      seq: 7,
      ts: '2026-01-01T00:00:00.600Z',
      workspaceId: 'ws_1',
      type: 'turn.started',
      payload: {
        conversationId: 'chan_1',
        messageId: 'm_q',
        turnId: 't_q',
        botId: 'bot_a',
        providerProfileId: 'p1',
      },
    });
    expect(state.queuedTurnsByConversation?.chan_1).toHaveLength(0);

    // Loop-guard pause and continue
    state = applyConversationWsEvent(state, {
      seq: 8,
      ts: '2026-01-01T00:00:01.000Z',
      workspaceId: 'ws_1',
      type: 'trace.hop_limit_reached',
      payload: {
        conversationId: 'chan_1',
        traceId: 'trace_1',
        hopCount: 6,
        maxHops: 6,
        fromBotId: 'bot_a',
        fromBotSlug: 'alpha',
        targetBotId: 'bot_b',
        targetBotSlug: 'beta',
        kind: 'mention',
      },
    });
    expect(state.pausedTracesByConversation?.chan_1).toHaveLength(1);

    state = applyConversationWsEvent(state, {
      seq: 9,
      ts: '2026-01-01T00:00:02.000Z',
      workspaceId: 'ws_1',
      type: 'trace.continued',
      payload: {
        conversationId: 'chan_1',
        traceId: 'trace_1',
        newMaxHops: 12,
      },
    });
    expect(state.pausedTracesByConversation?.chan_1).toHaveLength(0);
  });

  it('mergeInitialMessageInMap never wipes already-streamed WS tokens or blocks', () => {
    const streamed = {
      id: 'm_fast',
      workspaceId: 'ws_1',
      conversationId: 'c1',
      actor: { kind: 'bot' as const, id: 'bot_1' },
      turnId: 't1',
      providerProfileId: 'p1',
      status: 'completed' as const,
      contentMd: 'Fast streamed reply',
      blocks: [
        {
          kind: 'handoff' as const,
          fromProviderProfileId: 'p0',
          toProviderProfileId: 'p1',
          toProviderProfileName: 'Claude Work',
        },
      ],
      traceId: null,
      hopCount: 0,
      parentDelegationId: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:01.000Z',
    };
    const httpPlaceholder = {
      ...streamed,
      status: 'streaming' as const,
      contentMd: '',
      blocks: [],
    };
    const merged = mergeInitialMessageInMap({ c1: [streamed] }, 'c1', httpPlaceholder);
    expect(merged.c1?.[0]?.contentMd).toBe('Fast streamed reply');
    expect(merged.c1?.[0]?.status).toBe('completed');
    expect(merged.c1?.[0]?.blocks).toHaveLength(1);
  });

  it('tracks interruption reason on turn.interrupted and clears/replaces on resume or retry', () => {
    let state = emptyState();
    state = applyConversationWsEvent(state, {
      seq: 1,
      ts: '2026-01-01T00:00:00.000Z',
      workspaceId: 'ws_1',
      type: 'turn.started',
      payload: {
        conversationId: 'c1',
        messageId: 'm1',
        turnId: 't1',
        botId: 'bot_1',
        providerProfileId: 'p1',
      },
    });
    state = applyConversationWsEvent(state, {
      seq: 2,
      ts: '2026-01-01T00:00:01.000Z',
      workspaceId: 'ws_1',
      type: 'turn.delta',
      payload: {
        conversationId: 'c1',
        messageId: 'm1',
        turnId: 't1',
        delta: 'Partial analysis',
      },
    });
    state = applyConversationWsEvent(state, {
      seq: 3,
      ts: '2026-01-01T00:00:02.000Z',
      workspaceId: 'ws_1',
      type: 'turn.interrupted',
      payload: {
        conversationId: 'c1',
        messageId: 'm1',
        turnId: 't1',
        reason: 'ACP subprocess exited unexpectedly (code 137)',
      },
    });

    expect(state.messagesByConversation.c1?.[0]?.status).toBe('interrupted');
    expect(state.interruptionReasonByMessage?.m1).toBe(
      'ACP subprocess exited unexpectedly (code 137)',
    );

    // Resuming with a new turnId replaces state cleanly in mergeInitialMessageInMap
    const retryIncoming = {
      ...state.messagesByConversation.c1![0]!,
      turnId: 't2',
      providerProfileId: 'p2',
      status: 'streaming' as const,
      contentMd: '',
      blocks: [],
    };
    const mergedAfterRetry = mergeInitialMessageInMap(
      state.messagesByConversation,
      'c1',
      retryIncoming,
    );
    expect(mergedAfterRetry.c1?.[0]?.turnId).toBe('t2');
    expect(mergedAfterRetry.c1?.[0]?.status).toBe('streaming');
    expect(mergedAfterRetry.c1?.[0]?.contentMd).toBe('');

    // turn.started for the resumed message clears interruptionReasonByMessage and updates turnId
    state = applyConversationWsEvent(state, {
      seq: 4,
      ts: '2026-01-01T00:00:03.000Z',
      workspaceId: 'ws_1',
      type: 'turn.started',
      payload: {
        conversationId: 'c1',
        messageId: 'm1',
        turnId: 't2',
        botId: 'bot_1',
        providerProfileId: 'p2',
      },
    });
    expect(state.messagesByConversation.c1?.[0]?.turnId).toBe('t2');
    expect(state.messagesByConversation.c1?.[0]?.status).toBe('streaming');
    expect(state.interruptionReasonByMessage?.m1).toBeUndefined();
  });

  it('handles WS turn.started-before-HTTP race cleanly on Resume and Retry', () => {
    // Setup a failed message with partial output and a trailing error block
    let state = emptyState();
    state = applyConversationWsEvent(state, {
      seq: 1,
      ts: '2026-01-01T00:00:00.000Z',
      workspaceId: 'ws_1',
      type: 'turn.started',
      payload: {
        conversationId: 'c1',
        messageId: 'm1',
        turnId: 't1',
        botId: 'bot_1',
        providerProfileId: 'p1',
      },
    });
    state = applyConversationWsEvent(state, {
      seq: 2,
      ts: '2026-01-01T00:00:01.000Z',
      workspaceId: 'ws_1',
      type: 'turn.delta',
      payload: {
        conversationId: 'c1',
        messageId: 'm1',
        turnId: 't1',
        delta: 'Old failed output',
      },
    });
    state = applyConversationWsEvent(state, {
      seq: 3,
      ts: '2026-01-01T00:00:02.000Z',
      workspaceId: 'ws_1',
      type: 'turn.failed',
      payload: {
        conversationId: 'c1',
        messageId: 'm1',
        turnId: 't1',
        error: 'Rate limited',
      },
    });

    // --- Case 1: Resume when WS turn.started (and a delta) arrive BEFORE HTTP response ---
    let resumeState = applyConversationWsEvent(state, {
      seq: 4,
      ts: '2026-01-01T00:00:03.000Z',
      workspaceId: 'ws_1',
      type: 'turn.started',
      payload: {
        conversationId: 'c1',
        messageId: 'm1',
        turnId: 't2',
        botId: 'bot_1',
        providerProfileId: 'p1',
      },
    });
    // turn.started immediately strips trailing error blocks
    expect(resumeState.messagesByConversation.c1?.[0]?.blocks).toEqual([
      { kind: 'text', text: 'Old failed output' },
    ]);

    resumeState = applyConversationWsEvent(resumeState, {
      seq: 5,
      ts: '2026-01-01T00:00:04.000Z',
      workspaceId: 'ws_1',
      type: 'turn.delta',
      payload: {
        conversationId: 'c1',
        messageId: 'm1',
        turnId: 't2',
        delta: ' + resumed text',
      },
    });

    const httpResumeMsg = {
      ...state.messagesByConversation.c1![0]!,
      turnId: 't2',
      status: 'streaming' as const,
      contentMd: 'Old failed output',
      blocks: [{ kind: 'text' as const, text: 'Old failed output' }],
    };
    const afterResumeHttp = mergeResumedMessageInMap(
      resumeState.messagesByConversation,
      'c1',
      httpResumeMsg,
      'resume',
    );
    expect(afterResumeHttp.c1?.[0]?.turnId).toBe('t2');
    expect(afterResumeHttp.c1?.[0]?.status).toBe('streaming');
    expect(afterResumeHttp.c1?.[0]?.contentMd).toBe('Old failed output + resumed text');
    expect(afterResumeHttp.c1?.[0]?.blocks.some((b) => b.kind === 'error')).toBe(false);

    // --- Case 2: Retry when WS turn.started arrives BEFORE HTTP response ---
    const retryState = applyConversationWsEvent(state, {
      seq: 6,
      ts: '2026-01-01T00:00:05.000Z',
      workspaceId: 'ws_1',
      type: 'turn.started',
      payload: {
        conversationId: 'c1',
        messageId: 'm1',
        turnId: 't3',
        botId: 'bot_1',
        providerProfileId: 'p1',
      },
    });
    expect(retryState.messagesByConversation.c1?.[0]?.turnId).toBe('t3');
    expect(retryState.messagesByConversation.c1?.[0]?.blocks.some((b) => b.kind === 'error')).toBe(
      false,
    );

    const httpRetryMsg = {
      ...state.messagesByConversation.c1![0]!,
      turnId: 't3',
      status: 'streaming' as const,
      contentMd: '',
      blocks: [],
    };
    const afterRetryHttp = mergeResumedMessageInMap(
      retryState.messagesByConversation,
      'c1',
      httpRetryMsg,
      'retry',
    );
    expect(afterRetryHttp.c1?.[0]?.turnId).toBe('t3');
    expect(afterRetryHttp.c1?.[0]?.status).toBe('streaming');
    expect(afterRetryHttp.c1?.[0]?.contentMd).toBe('');
    expect(afterRetryHttp.c1?.[0]?.blocks).toEqual([]);
  });
});

describe('applyApprovalWsEvent', () => {
  it('upserts created and resolved approvals', () => {
    const pending: Approval = {
      id: 'appr_1',
      workspaceId: 'ws_1',
      botId: 'bot_1',
      codeSessionId: null,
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
    expect(filterPendingApprovalsForConversation(list, 'conv_1')).toHaveLength(1);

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
    expect(filterPendingApprovalsForConversation(list, 'conv_1')).toHaveLength(0);

    // Newly created approvals append to the bottom of the stack in chronological order
    const second: Approval = {
      ...pending,
      id: 'appr_2',
      title: 'Run pnpm test',
      createdAt: '2026-01-01T00:00:10.000Z',
    };
    list = applyApprovalWsEvent(list, {
      seq: 3,
      ts: '2026-01-01T00:00:10.000Z',
      workspaceId: 'ws_1',
      type: 'approval.created',
      payload: { approval: second },
    });
    expect(list.map((a) => a.id)).toEqual(['appr_1', 'appr_2']);
  });
});

describe('applyConversationChecklistUpdate', () => {
  function makeConversation(id: string, checklist: Checklist | null = null): Conversation {
    return {
      id,
      workspaceId: 'ws_1',
      kind: 'direct_chat',
      title: `Conv ${id}`,
      topic: '',
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: 'bot_1',
      checklist,
      archivedAt: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
  }

  it('updates and clears checklist on matching conversation and returns original array if missing', () => {
    const initial: Conversation[] = [makeConversation('conv_1'), makeConversation('conv_2')];

    const checklist: Checklist = {
      items: [
        { title: 'Read files', status: 'completed' },
        { title: 'Patch store', status: 'in_progress' },
      ],
      actorBotId: 'bot_1',
      actorBotSlug: 'builder',
      turnId: 'turn_1',
      updatedAt: '2026-01-01T00:05:00.000Z',
    };

    const untouched = applyConversationChecklistUpdate(initial, 'conv_missing', checklist);
    expect(untouched).toBe(initial);

    const updated = applyConversationChecklistUpdate(initial, 'conv_1', checklist);
    expect(updated).not.toBe(initial);
    expect(updated[0]?.checklist).toEqual(checklist);
    expect(updated[1]).toBe(initial[1]);

    const cleared = applyConversationChecklistUpdate(updated, 'conv_1', null);
    expect(cleared[0]?.checklist).toBeNull();
    expect(cleared[1]).toBe(initial[1]);
  });
});

describe('bot autonomous cycle WS events', () => {
  it('upserts bot.cycle_limit_reached by botId and clears on bot.cycle_resumed or bot.cycle_dismissed', () => {
    let state = emptyState();

    state = applyConversationWsEvent(state, {
      seq: 1,
      ts: '2026-12-26T10:00:00.000Z',
      workspaceId: 'ws_1',
      type: 'bot.cycle_limit_reached',
      payload: {
        conversationId: 'chan_eng',
        botId: 'bot_em',
        botSlug: 'em',
        cycleCount: 6,
        cycleLimit: 6,
        pendingWakeCount: 1,
        sessionTitles: ['Fix auth'],
      },
    });
    expect(state.pausedBotCyclesByConversation?.chan_eng).toHaveLength(1);
    expect(state.pausedBotCyclesByConversation?.chan_eng?.[0]?.pendingWakeCount).toBe(1);

    // Second wake for same bot updates in place rather than duplicating
    state = applyConversationWsEvent(state, {
      seq: 2,
      ts: '2026-12-26T10:01:00.000Z',
      workspaceId: 'ws_1',
      type: 'bot.cycle_limit_reached',
      payload: {
        conversationId: 'chan_eng',
        botId: 'bot_em',
        botSlug: 'em',
        cycleCount: 6,
        cycleLimit: 6,
        pendingWakeCount: 2,
        sessionTitles: ['Fix auth', 'Add tests'],
      },
    });
    expect(state.pausedBotCyclesByConversation?.chan_eng).toHaveLength(1);
    expect(state.pausedBotCyclesByConversation?.chan_eng?.[0]?.pendingWakeCount).toBe(2);

    // Another bot in the same channel is tracked independently
    state = applyConversationWsEvent(state, {
      seq: 3,
      ts: '2026-12-26T10:02:00.000Z',
      workspaceId: 'ws_1',
      type: 'bot.cycle_limit_reached',
      payload: {
        conversationId: 'chan_eng',
        botId: 'bot_qa',
        botSlug: 'qa',
        cycleCount: 6,
        cycleLimit: 6,
        pendingWakeCount: 1,
        sessionTitles: ['Verify login'],
      },
    });
    expect(state.pausedBotCyclesByConversation?.chan_eng?.map((c) => c.botId)).toEqual([
      'bot_em',
      'bot_qa',
    ]);

    state = applyConversationWsEvent(state, {
      seq: 4,
      ts: '2026-12-26T10:03:00.000Z',
      workspaceId: 'ws_1',
      type: 'bot.cycle_resumed',
      payload: {
        conversationId: 'chan_eng',
        botId: 'bot_em',
        deliveredCount: 2,
      },
    });
    expect(state.pausedBotCyclesByConversation?.chan_eng?.map((c) => c.botId)).toEqual(['bot_qa']);

    state = applyConversationWsEvent(state, {
      seq: 5,
      ts: '2026-12-26T10:04:00.000Z',
      workspaceId: 'ws_1',
      type: 'bot.cycle_dismissed',
      payload: {
        conversationId: 'chan_eng',
        botId: 'bot_qa',
        dismissedCount: 1,
      },
    });
    expect(state.pausedBotCyclesByConversation?.chan_eng).toEqual([]);
  });

  it('attaches session.rotated block to active Bot turn without duplicating it', () => {
    let state = emptyState();
    state = applyConversationWsEvent(state, {
      seq: 1,
      ts: '2026-12-27T01:00:00.000Z',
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

    const rotatedEvent: WsEventEnvelope = {
      seq: 2,
      ts: '2026-12-27T01:00:01.000Z',
      workspaceId: 'ws_1',
      type: 'session.rotated',
      payload: {
        conversationId: 'conv_1',
        botId: 'bot_1',
        botSlug: 'atlas',
        reason: 'turn_limit',
        distilled: true,
        archivePath: 'bots/atlas/memory/archive/handoff-conv_1.md',
      },
    };

    state = applyConversationWsEvent(state, rotatedEvent);
    state = applyConversationWsEvent(state, { ...rotatedEvent, seq: 3 });

    const msg = state.messagesByConversation.conv_1?.find((m) => m.id === 'msg_1');
    const rotationBlocks = (msg?.blocks ?? []).filter((b) => b.kind === 'session_rotation');
    expect(rotationBlocks).toHaveLength(1);
    expect(rotationBlocks[0]).toMatchObject({
      kind: 'session_rotation',
      botId: 'bot_1',
      botSlug: 'atlas',
      reason: 'turn_limit',
      distilled: true,
      archivePath: 'bots/atlas/memory/archive/handoff-conv_1.md',
    });
  });
});

describe('mergeConversationMessages', () => {
  function makeMsg(overrides: Partial<Message> & Pick<Message, 'id'>): Message {
    return {
      workspaceId: 'ws_1',
      conversationId: 'conv_1',
      actor: { kind: 'bot', id: 'bot_1', displayName: 'Builder' },
      turnId: 'turn_1',
      providerProfileId: 'prof_1',
      status: 'completed',
      contentMd: '',
      blocks: [],
      createdAt: '2026-12-30T12:00:00.000Z',
      updatedAt: '2026-12-30T12:00:00.000Z',
      traceId: null,
      hopCount: 0,
      parentDelegationId: null,
      ...overrides,
    };
  }

  it('keeps older cached pages and in-flight WS messages missing from the latest fetch', () => {
    const existing = [
      makeMsg({
        id: 'msg_old',
        actor: { kind: 'human', id: 'local-owner' },
        turnId: null,
        contentMd: 'older page',
        createdAt: '2026-12-30T11:00:00.000Z',
      }),
      makeMsg({
        id: 'msg_live',
        status: 'streaming',
        contentMd: 'partial ws delta that is longer',
        createdAt: '2026-12-30T12:01:00.000Z',
      }),
      makeMsg({
        id: 'msg_ws_new',
        status: 'streaming',
        contentMd: 'brand new WS message',
        createdAt: '2026-12-30T12:02:00.000Z',
      }),
    ];
    const fetched = [
      makeMsg({
        id: 'msg_live',
        status: 'streaming',
        contentMd: 'partial',
        createdAt: '2026-12-30T12:01:00.000Z',
      }),
    ];

    const merged = mergeConversationMessages(existing, fetched);
    expect(merged.map((m) => m.id)).toEqual(['msg_old', 'msg_live', 'msg_ws_new']);
    expect(merged[1]?.contentMd).toBe('partial ws delta that is longer');
    expect(conversationMessagesHaveOlderThanFetched(existing, fetched)).toBe(true);
  });

  it('does not treat newer WS messages as an older cached page', () => {
    const fetched = [
      makeMsg({
        id: 'msg_1',
        createdAt: '2026-12-30T12:00:00.000Z',
      }),
    ];
    const existing = [
      ...fetched,
      makeMsg({
        id: 'msg_ws_new',
        status: 'streaming',
        createdAt: '2026-12-30T12:02:00.000Z',
      }),
    ];
    expect(conversationMessagesHaveOlderThanFetched(existing, fetched)).toBe(false);
  });
});
