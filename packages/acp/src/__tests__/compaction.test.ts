import { describe, expect, it } from 'vitest';
import {
  isCompactionToolName,
  isManualCompactPrompt,
  parseAutoContinueCompleted,
  parseCompactionSignal,
  parseCompactionSignalFromText,
} from '../compaction.js';

describe('compaction signal parsing', () => {
  it('parses Grok auto-compact notifications and ACP compaction updates', () => {
    expect(
      parseCompactionSignal({
        sessionId: 's1',
        update: { sessionUpdate: 'auto_compact_started', percentage: 85 },
      }),
    ).toEqual({ phase: 'started' });

    expect(
      parseCompactionSignal({
        update: {
          sessionUpdate: 'auto_compact_completed',
          summary_preview: 'Kept the plan',
        },
      }),
    ).toEqual({ phase: 'completed', summary: 'Kept the plan' });

    expect(
      parseCompactionSignal({
        update: { sessionUpdate: 'compaction_update', status: 'in_progress' },
      }),
    ).toEqual({ phase: 'started' });

    expect(
      parseCompactionSignal({
        update: { type: 'compaction_summary_chunk', text: 'Earlier work summarized' },
      }),
    ).toEqual({ phase: 'completed', summary: 'Earlier work summarized' });

    expect(
      parseCompactionSignal({
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-1',
          title: 'TodoWrite',
          status: 'in_progress',
        },
      }),
    ).toBeNull();
  });

  it('detects auto-continue completion, compact tools, and compacting status text', () => {
    expect(
      parseAutoContinueCompleted({
        update: { sessionUpdate: 'auto_continue_completed' },
      }),
    ).toBe(true);
    expect(isCompactionToolName('Compact conversation')).toBe(true);
    expect(isManualCompactPrompt('/compact')).toBe(true);
    expect(parseCompactionSignalFromText('Context 86% full. Compacting')).toEqual({
      phase: 'started',
    });
    expect(parseCompactionSignalFromText('Context compacted: 42k tokens')).toEqual({
      phase: 'completed',
      summary: 'Context compacted: 42k tokens',
    });
  });
});
