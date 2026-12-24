import { describe, expect, it } from 'vitest';
import {
  CodeSessionTurnFailedPayloadSchema,
  CodeSessionTurnInterruptedPayloadSchema,
  MessageBlockSchema,
  TurnFailedPayloadSchema,
  TurnInterruptedPayloadSchema,
  type MessageBlock,
} from './index.js';
import {
  appendTextBlock,
  extractFinalResponseMd,
  finalizeInFlightBlocks,
  stripTrailingErrorBlocks,
  upsertCompactionBlock,
} from './turn-blocks.js';

describe('turn-blocks contracts and helpers', () => {
  it('validates text, error, and cancelled tool_call blocks via MessageBlockSchema', () => {
    expect(MessageBlockSchema.parse({ kind: 'text', text: 'Hello' })).toEqual({
      kind: 'text',
      text: 'Hello',
    });
    expect(MessageBlockSchema.parse({ kind: 'error', message: 'Timed out' })).toEqual({
      kind: 'error',
      message: 'Timed out',
    });
    expect(
      MessageBlockSchema.parse({
        kind: 'tool_call',
        callId: 'c1',
        name: 'read_file',
        status: 'cancelled',
      }),
    ).toMatchObject({ kind: 'tool_call', status: 'cancelled' });
    expect(
      MessageBlockSchema.parse({
        kind: 'compaction',
        status: 'running',
      }),
    ).toEqual({ kind: 'compaction', status: 'running' });
    expect(
      MessageBlockSchema.parse({
        kind: 'delegation',
        delegationId: 'd1',
        targetBotId: 'b1',
        targetBotSlug: 'eng',
        task: 'check',
        status: 'failed',
        toolCalls: [{ callId: 'tc1', name: 'bash', status: 'cancelled' }],
      }),
    ).toMatchObject({ kind: 'delegation' });
  });

  it('accepts optional message snapshot on terminal interrupted/failed WS payloads', () => {
    expect(
      TurnInterruptedPayloadSchema.parse({
        conversationId: 'conv-1',
        messageId: 'm-1',
        turnId: 't-1',
        reason: 'cancelled',
      }),
    ).toMatchObject({ reason: 'cancelled' });
    expect(
      TurnFailedPayloadSchema.parse({
        conversationId: 'conv-1',
        messageId: 'm-1',
        turnId: 't-1',
        error: 'boom',
      }),
    ).toMatchObject({ error: 'boom' });
    expect(
      CodeSessionTurnInterruptedPayloadSchema.parse({
        codeSessionId: 'cs-1',
        messageId: 'cm-1',
        turnId: 't-1',
      }),
    ).toMatchObject({ codeSessionId: 'cs-1' });
    expect(
      CodeSessionTurnFailedPayloadSchema.parse({
        codeSessionId: 'cs-1',
        messageId: 'cm-1',
        turnId: 't-1',
        error: 'boom',
      }),
    ).toMatchObject({ error: 'boom' });
  });

  it('appendTextBlock merges consecutive deltas and splits around activity blocks', () => {
    let blocks: MessageBlock[] = [];
    blocks = appendTextBlock(blocks, '');
    expect(blocks).toEqual([]);

    blocks = appendTextBlock(blocks, 'Checking ');
    blocks = appendTextBlock(blocks, 'files...');
    expect(blocks).toEqual([{ kind: 'text', text: 'Checking files...' }]);

    blocks = [
      ...blocks,
      { kind: 'tool_call', callId: 'c1', name: 'read_file', status: 'completed' },
    ];
    blocks = appendTextBlock(blocks, 'Found the bug.');
    expect(blocks).toEqual([
      { kind: 'text', text: 'Checking files...' },
      { kind: 'tool_call', callId: 'c1', name: 'read_file', status: 'completed' },
      { kind: 'text', text: 'Found the bug.' },
    ]);
  });

  it('finalizeInFlightBlocks transitions running tools and delegations without altering finished ones', () => {
    const blocks: MessageBlock[] = [
      { kind: 'tool_call', callId: 'c1', name: 'read_file', status: 'completed' },
      { kind: 'tool_call', callId: 'c2', name: 'bash', status: 'running' },
      { kind: 'tool_call', callId: 'c3', name: 'write_file', status: 'denied' },
      {
        kind: 'delegation',
        delegationId: 'd1',
        targetBotId: 'b1',
        targetBotSlug: 'eng',
        task: 'test',
        status: 'running',
        toolCalls: [
          { callId: 'tc1', name: 'read', status: 'completed' },
          { callId: 'tc2', name: 'run', status: 'running' },
        ],
      },
    ];

    const cancelled = finalizeInFlightBlocks(blocks, 'cancelled');
    expect(cancelled[0]).toMatchObject({ callId: 'c1', status: 'completed' });
    expect(cancelled[1]).toMatchObject({ callId: 'c2', status: 'cancelled' });
    expect(cancelled[2]).toMatchObject({ callId: 'c3', status: 'denied' });
    expect(cancelled[3]).toMatchObject({
      delegationId: 'd1',
      status: 'failed',
      toolCalls: [
        { callId: 'tc1', status: 'completed' },
        { callId: 'tc2', status: 'cancelled' },
      ],
    });

    const failed = finalizeInFlightBlocks(blocks, 'failed');
    expect(failed[1]).toMatchObject({ callId: 'c2', status: 'failed' });
    expect(failed[3]).toMatchObject({
      status: 'failed',
      toolCalls: [
        { callId: 'tc1', status: 'completed' },
        { callId: 'tc2', status: 'failed' },
      ],
    });
  });

  it('finalizeInFlightBlocks transitions in_progress plan steps without mutating input', () => {
    const blocks: MessageBlock[] = [
      {
        kind: 'plan',
        steps: [
          { title: 'Step 1', status: 'completed' },
          { title: 'Step 2', status: 'in_progress' },
          { title: 'Step 3', status: 'skipped' },
          { title: 'Step 4', status: 'pending' },
          { title: 'Step 5', status: 'failed' },
        ],
      },
    ];

    const cancelled = finalizeInFlightBlocks(blocks, 'cancelled');
    expect(cancelled).toEqual([
      {
        kind: 'plan',
        steps: [
          { title: 'Step 1', status: 'completed' },
          { title: 'Step 2', status: 'pending' },
          { title: 'Step 3', status: 'skipped' },
          { title: 'Step 4', status: 'pending' },
          { title: 'Step 5', status: 'failed' },
        ],
      },
    ]);
    // Input must not be mutated
    expect(blocks[0]?.kind === 'plan' && blocks[0].steps[1]?.status).toBe('in_progress');

    const failed = finalizeInFlightBlocks(blocks, 'failed');
    expect(failed).toEqual([
      {
        kind: 'plan',
        steps: [
          { title: 'Step 1', status: 'completed' },
          { title: 'Step 2', status: 'failed' },
          { title: 'Step 3', status: 'skipped' },
          { title: 'Step 4', status: 'pending' },
          { title: 'Step 5', status: 'failed' },
        ],
      },
    ]);
    expect(blocks[0]?.kind === 'plan' && blocks[0].steps[1]?.status).toBe('in_progress');

    // No-op plan block returns shallow copy with identical contents
    const settled: MessageBlock[] = [
      {
        kind: 'plan',
        steps: [
          { title: 'Step 1', status: 'completed' },
          { title: 'Step 2', status: 'skipped' },
        ],
      },
    ];
    const unchanged = finalizeInFlightBlocks(settled, 'cancelled');
    expect(unchanged).toEqual(settled);
    expect(unchanged).not.toBe(settled);

    const compacting: MessageBlock[] = [{ kind: 'compaction', status: 'running' }];
    expect(finalizeInFlightBlocks(compacting, 'cancelled')).toEqual([
      { kind: 'compaction', status: 'cancelled' },
    ]);
  });

  it('upserts compaction blocks in place', () => {
    const blocks: MessageBlock[] = [];
    upsertCompactionBlock(blocks, { kind: 'compaction', status: 'running' });
    upsertCompactionBlock(blocks, {
      kind: 'compaction',
      status: 'completed',
      summary: 'Kept the plan',
    });
    expect(blocks).toEqual([
      { kind: 'compaction', status: 'completed', summary: 'Kept the plan' },
    ]);
  });

  it('stripTrailingErrorBlocks removes only trailing error blocks', () => {
    const blocks: MessageBlock[] = [
      { kind: 'text', text: 'Step 1' },
      { kind: 'error', message: 'First failure' },
      { kind: 'error', message: 'Second failure' },
    ];
    expect(stripTrailingErrorBlocks(blocks)).toEqual([{ kind: 'text', text: 'Step 1' }]);
  });

  it('extractFinalResponseMd returns trailing prose after last work block and falls back properly', () => {
    const multiStep: MessageBlock[] = [
      { kind: 'text', text: 'Let me inspect the router.' },
      { kind: 'tool_call', callId: 'c1', name: 'read_file', status: 'completed' },
      { kind: 'text', text: 'Fixed the router bug.' },
    ];
    expect(extractFinalResponseMd(multiStep, 'full fallback')).toBe('Fixed the router bug.');

    const textOnly: MessageBlock[] = [{ kind: 'text', text: 'Direct answer.' }];
    expect(extractFinalResponseMd(textOnly, 'Direct answer.')).toBe('Direct answer.');

    const legacy: MessageBlock[] = [
      { kind: 'tool_call', callId: 'c1', name: 'read_file', status: 'completed' },
    ];
    expect(extractFinalResponseMd(legacy, 'Legacy final prose.')).toBe('Legacy final prose.');
  });
});
