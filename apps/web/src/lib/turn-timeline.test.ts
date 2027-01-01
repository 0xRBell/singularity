import { describe, expect, it } from 'vitest';
import type { MessageBlock } from '@singularity/contracts';
import {
  buildTurnTimeline,
  buildTurnTimelineCached,
  computeVisibleWorkSteps,
  formatDurationMs,
  formatSessionRotationDivider,
} from './turn-timeline';

describe('buildTurnTimeline', () => {
  it('renders text-only turns with zero work steps and full finalResponseMd', () => {
    const model = buildTurnTimeline({
      blocks: [{ kind: 'text', text: 'Here is a clean direct reply.' }],
      contentMd: 'Here is a clean direct reply.',
      status: 'completed',
    });

    expect(model.workSteps).toEqual([]);
    expect('plan' in model).toBe(false);
    expect(model.finalResponseMd).toBe('Here is a clean direct reply.');
    expect(model.activeStatusLabel).toBeNull();
    expect(model.errorMessage).toBeNull();
  });

  it('ignores plan blocks so plan-only turns produce no work rail or inline plan section', () => {
    const model = buildTurnTimeline({
      blocks: [
        {
          kind: 'plan',
          steps: [
            { title: 'Draft response', status: 'completed' },
            { title: 'Verify formatting', status: 'skipped' },
          ],
        },
        { kind: 'text', text: 'Here is the final answer.' },
      ],
      contentMd: 'Here is the final answer.',
      status: 'completed',
    });

    expect(model.workSteps).toEqual([]);
    expect('plan' in model).toBe(false);
    expect(model.finalResponseMd).toBe('Here is the final answer.');
    expect(model.totalToolCalls).toBe(0);
    expect(model.totalDiffs).toBe(0);
  });

  it('projects interleaved multi-step narration, tool bursts, plan, and final response', () => {
    const blocks: MessageBlock[] = [
      {
        kind: 'plan',
        steps: [
          { title: 'Inspect reducer', status: 'completed' },
          { title: 'Patch & test', status: 'completed' },
        ],
      },
      { kind: 'text', text: 'Let me inspect the failing test first.' },
      {
        kind: 'tool_call',
        callId: 'c1',
        name: 'read_file',
        input: { path: 'apps/desktop/src/a.ts' },
        status: 'completed',
        durationMs: 120,
      },
      {
        kind: 'tool_call',
        callId: 'c2',
        name: 'read_file',
        input: { path: 'apps/desktop/src/b.ts' },
        status: 'completed',
        durationMs: 80,
      },
      {
        kind: 'tool_call',
        callId: 'c3',
        name: 'run_command',
        input: { command: 'pnpm test' },
        status: 'completed',
        durationMs: 1600,
      },
      { kind: 'text', text: 'Found the race condition; patching now.' },
      {
        kind: 'tool_call',
        callId: 'c4',
        name: 'edit_file',
        input: { path: 'apps/desktop/src/lib/stores/conversation-events.ts' },
        status: 'completed',
        durationMs: 400,
      },
      {
        kind: 'diff',
        path: 'conversation-events.ts',
        unifiedDiff: '@@ -1,1 +1,1 @@\n-old\n+new',
      },
      { kind: 'text', text: 'Fixed the reducer race and verified all tests pass.' },
    ];

    const model = buildTurnTimeline({
      blocks,
      contentMd: 'fallback',
      status: 'completed',
    });

    expect('plan' in model).toBe(false);
    expect(model.workSteps).toHaveLength(2);

    expect(model.workSteps[0]).toMatchObject({
      narrationMd: 'Let me inspect the failing test first.',
      summaryLabel: 'Read 2 files · Ran pnpm test',
      status: 'completed',
      durationMs: 1800,
    });
    expect(model.workSteps[1]).toMatchObject({
      narrationMd: 'Found the race condition; patching now.',
      summaryLabel: 'Edited conversation-events.ts · 1 file diff',
      status: 'completed',
      durationMs: 400,
    });
    expect(model.finalResponseMd).toBe('Fixed the reducer race and verified all tests pass.');
    expect(model.totalToolCalls).toBe(4);
    expect(model.totalDiffs).toBe(1);
    expect(model.activeStatusLabel).toBeNull();
  });

  it('groups silent tool bursts with deterministic smart summaries and keeps thoughts inside the step', () => {
    const blocks: MessageBlock[] = [
      { kind: 'thought', text: 'Let me search the codebase for the reducer.' },
      { kind: 'tool_call', callId: 's1', name: 'grep', status: 'completed' },
      { kind: 'tool_call', callId: 'e1', name: 'Edit', status: 'completed' },
      { kind: 'tool_call', callId: 'e2', name: 'Write', status: 'completed' },
      {
        kind: 'tool_call',
        callId: 'b1',
        name: 'Bash',
        input: { command: 'pnpm build' },
        status: 'completed',
      },
      {
        kind: 'tool_call',
        callId: 'b2',
        name: 'bash',
        input: { command: 'pnpm test' },
        status: 'completed',
      },
      { kind: 'tool_call', callId: 'x1', name: 'custom_mcp_tool', status: 'completed' },
      { kind: 'text', text: 'All checks pass.' },
    ];

    const model = buildTurnTimeline({
      blocks,
      contentMd: 'All checks pass.',
      status: 'completed',
    });

    expect(model.workSteps).toHaveLength(1);
    expect(model.workSteps[0]?.narrationMd).toBeUndefined();
    expect(model.workSteps[0]?.thoughts).toEqual([
      { kind: 'thought', text: 'Let me search the codebase for the reducer.' },
    ]);
    expect(model.workSteps[0]?.summaryLabel).toBe(
      'Searched codebase · Edited 2 files · Ran 2 commands · 1 tool call',
    );
    expect(model.finalResponseMd).toBe('All checks pass.');
  });

  it('summarizes thought-only steps cleanly as "Thought"', () => {
    const model = buildTurnTimeline({
      blocks: [
        { kind: 'thought', text: 'Internal reasoning...' },
        { kind: 'text', text: 'Final answer.' },
      ],
      contentMd: 'Final answer.',
      status: 'completed',
    });

    expect(model.workSteps).toHaveLength(1);
    expect(model.workSteps[0]?.summaryLabel).toBe('Thought');
    expect(model.workSteps[0]?.thoughts).toHaveLength(1);
    expect(model.finalResponseMd).toBe('Final answer.');
  });

  it('derives dynamic activeStatusLabel while streaming and clears it when non-streaming', () => {
    const reading = buildTurnTimeline({
      blocks: [
        {
          kind: 'tool_call',
          callId: 'c1',
          name: 'read_file',
          input: { path: 'apps/daemon/src/orchestrator.ts' },
          status: 'running',
        },
      ],
      contentMd: '',
      status: 'streaming',
    });
    expect(reading.activeStatusLabel).toBe('Reading orchestrator.ts…');

    const editing = buildTurnTimeline({
      blocks: [
        {
          kind: 'tool_call',
          callId: 'c2',
          name: 'edit_file',
          input: { filePath: 'src/Composer.svelte' },
          status: 'running',
        },
      ],
      contentMd: '',
      status: 'streaming',
    });
    expect(editing.activeStatusLabel).toBe('Editing Composer.svelte…');

    const runningCmd = buildTurnTimeline({
      blocks: [
        {
          kind: 'tool_call',
          callId: 'c3',
          name: 'run_command',
          input: { command: 'pnpm test' },
          status: 'running',
        },
      ],
      contentMd: '',
      status: 'streaming',
    });
    expect(runningCmd.activeStatusLabel).toBe('Running pnpm test…');

    const searching = buildTurnTimeline({
      blocks: [{ kind: 'tool_call', callId: 'c3b', name: 'grep', status: 'running' }],
      contentMd: '',
      status: 'streaming',
    });
    expect(searching.activeStatusLabel).toBe('Searching codebase…');

    const customTool = buildTurnTimeline({
      blocks: [{ kind: 'tool_call', callId: 'c4', name: 'linear_search', status: 'running' }],
      contentMd: '',
      status: 'streaming',
    });
    expect(customTool.activeStatusLabel).toBe('Running linear_search…');

    const thinking = buildTurnTimeline({
      blocks: [{ kind: 'thought', text: 'Planning next step' }],
      contentMd: '',
      status: 'streaming',
    });
    expect(thinking.activeStatusLabel).toBe('Thinking…');

    const compacting = buildTurnTimeline({
      blocks: [{ kind: 'compaction', status: 'running' }],
      contentMd: '',
      status: 'streaming',
    });
    expect(compacting.activeStatusLabel).toBe('Compacting conversation…');

    const fallback = buildTurnTimeline({
      blocks: [],
      contentMd: '',
      status: 'streaming',
    });
    expect(fallback.activeStatusLabel).toBe('Working…');

    const stopped = buildTurnTimeline({
      blocks: [{ kind: 'tool_call', callId: 'c5', name: 'run_command', status: 'cancelled' }],
      contentMd: '',
      status: 'interrupted',
    });
    expect(stopped.activeStatusLabel).toBeNull();
    expect(stopped.workSteps[0]?.status).toBe('cancelled');
  });

  it('handles legacy rows with zero text blocks by grouping work blocks above contentMd', () => {
    const model = buildTurnTimeline({
      blocks: [
        { kind: 'thought', text: 'Legacy thought' },
        {
          kind: 'tool_call',
          callId: 'c1',
          name: 'read_file',
          input: { path: 'a.ts' },
          status: 'completed',
        },
        { kind: 'diff', path: 'a.ts', unifiedDiff: '+line' },
      ],
      contentMd: 'Legacy final response markdown',
      status: 'completed',
    });

    expect(model.workSteps).toHaveLength(1);
    expect(model.workSteps[0]?.summaryLabel).toBe('Read a.ts · 1 file diff');
    expect(model.workSteps[0]?.thoughts).toHaveLength(1);
    expect(model.finalResponseMd).toBe('Legacy final response markdown');
  });

  it('extracts errorMessage from the last error block without mutating finalResponseMd', () => {
    const model = buildTurnTimeline({
      blocks: [
        { kind: 'text', text: 'Partial output' },
        { kind: 'tool_call', callId: 'c1', name: 'bash', status: 'failed' },
        { kind: 'error', message: 'ACP connection lost' },
      ],
      contentMd: 'Partial output',
      status: 'failed',
    });

    expect(model.errorMessage).toBe('ACP connection lost');
    expect(model.workSteps[0]?.status).toBe('failed');
    expect(model.workSteps[0]?.narrationMd).toBe('Partial output');
    expect(model.finalResponseMd).toBe('');
  });

  it('extracts legacy Error: suffix from contentMd on failed turns without error blocks', () => {
    const trailing = buildTurnTimeline({
      blocks: [
        {
          kind: 'tool_call',
          callId: 'c1',
          name: 'read_file',
          input: { path: 'a.ts' },
          status: 'completed',
        },
      ],
      contentMd: 'Partial progress before crash\n\nError: ACP subprocess exited (code 1)',
      status: 'failed',
    });
    expect(trailing.errorMessage).toBe('ACP subprocess exited (code 1)');
    expect(trailing.finalResponseMd).toBe('Partial progress before crash');

    const leadingOnly = buildTurnTimeline({
      blocks: [],
      contentMd: 'Error: Provider authentication expired',
      status: 'failed',
    });
    expect(leadingOnly.errorMessage).toBe('Provider authentication expired');
    expect(leadingOnly.finalResponseMd).toBe('');

    const completedWithErrorText = buildTurnTimeline({
      blocks: [],
      contentMd: 'Error: this is normal prose in a completed turn',
      status: 'completed',
    });
    expect(completedWithErrorText.errorMessage).toBeNull();
    expect(completedWithErrorText.finalResponseMd).toBe(
      'Error: this is normal prose in a completed turn',
    );
  });

  it('never renders a double ellipsis when truncating long running commands', () => {
    const model = buildTurnTimeline({
      blocks: [
        {
          kind: 'tool_call',
          callId: 'c1',
          name: 'run_command',
          input: {
            command:
              'pnpm --filter @singularity/desktop test -- --run src/renderer/src/lib/turn-timeline.test.ts',
          },
          status: 'running',
        },
      ],
      contentMd: '',
      status: 'streaming',
    });
    expect(model.activeStatusLabel).toMatch(/^Running pnpm --filter @singularity\/desktop/);
    expect(model.activeStatusLabel?.endsWith('…')).toBe(true);
    expect(model.activeStatusLabel?.includes('……')).toBe(false);
  });
});

describe('computeVisibleWorkSteps', () => {
  function makeSteps(count: number) {
    return Array.from({ length: count }, (_, idx) => ({
      id: `step-${idx}`,
      toolCalls: [],
      thoughts: [],
      diffs: [],
      summaryLabel: `Step ${idx + 1}`,
      status: 'completed' as const,
    }));
  }

  it('folds steps 0..N-3 behind a toggle when completed with > 4 steps', () => {
    const steps = makeSteps(6);
    const folded = computeVisibleWorkSteps({
      workSteps: steps,
      status: 'completed',
      compact: false,
      showAllSteps: false,
      compactExpanded: false,
    });
    expect(folded.compactCollapsed).toBe(false);
    expect(folded.foldedCount).toBe(4);
    expect(folded.visibleSteps.map((s) => s.id)).toEqual(['step-4', 'step-5']);

    const expanded = computeVisibleWorkSteps({
      workSteps: steps,
      status: 'completed',
      compact: false,
      showAllSteps: true,
      compactExpanded: false,
    });
    expect(expanded.foldedCount).toBe(0);
    expect(expanded.visibleSteps).toHaveLength(6);
  });

  it('collapses all completed steps in compact Thread mode until expanded, but keeps streaming visible', () => {
    const steps = makeSteps(3);
    const compactClosed = computeVisibleWorkSteps({
      workSteps: steps,
      status: 'completed',
      compact: true,
      showAllSteps: false,
      compactExpanded: false,
    });
    expect(compactClosed.compactCollapsed).toBe(true);
    expect(compactClosed.visibleSteps).toEqual([]);

    const compactOpen = computeVisibleWorkSteps({
      workSteps: steps,
      status: 'completed',
      compact: true,
      showAllSteps: false,
      compactExpanded: true,
    });
    expect(compactOpen.compactCollapsed).toBe(false);
    expect(compactOpen.visibleSteps).toHaveLength(3);

    const compactStreaming = computeVisibleWorkSteps({
      workSteps: steps,
      status: 'streaming',
      compact: true,
      showAllSteps: false,
      compactExpanded: false,
    });
    expect(compactStreaming.compactCollapsed).toBe(false);
    expect(compactStreaming.visibleSteps).toHaveLength(3);
  });
});

describe('formatDurationMs', () => {
  it('formats sub-second and multi-second durations cleanly', () => {
    expect(formatDurationMs(420)).toBe('420ms');
    expect(formatDurationMs(1840)).toBe('1.8s');
  });
});

describe('formatSessionRotationDivider & session_rotation timeline handling', () => {
  it('formats distilled manual rotation with archive tooltip', () => {
    const info = formatSessionRotationDivider({
      kind: 'session_rotation',
      botId: 'bot_1',
      botSlug: 'atlas',
      reason: 'manual',
      distilled: true,
      archivePath: 'bots/atlas/memory/archive/handoff-conv_1.md',
    });

    expect(info.label).toBe('Session rotated · distilled into memory');
    expect(info.caption).toBeNull();
    expect(info.title).toContain('@atlas');
    expect(info.title).toContain('Manual reset');
    expect(info.title).toContain('bots/atlas/memory/archive/handoff-conv_1.md');
  });

  it('formats fresh context rotation with reason caption and skip details', () => {
    const idleInfo = formatSessionRotationDivider({
      kind: 'session_rotation',
      botId: 'bot_1',
      botSlug: 'atlas',
      reason: 'idle_age',
      distilled: false,
      distillationSkippedReason: 'below_min_turns',
    });
    expect(idleInfo.label).toBe('Session rotated · fresh context');
    expect(idleInfo.caption).toBe('idle');
    expect(idleInfo.title).toContain('Idle timeout');
    expect(idleInfo.title).toContain('Distillation skipped (few turns)');

    const limitInfo = formatSessionRotationDivider({
      kind: 'session_rotation',
      botId: 'bot_1',
      botSlug: 'atlas',
      reason: 'turn_limit',
      distilled: false,
      distillationSkippedReason: 'timeout',
    });
    expect(limitInfo.label).toBe('Session rotated · fresh context');
    expect(limitInfo.caption).toBe('turn limit');
    expect(limitInfo.title).toContain('Turn limit');
    expect(limitInfo.title).toContain('Distillation timed out (fail-open)');
  });

  it('does not turn session_rotation blocks into work steps in buildTurnTimeline', () => {
    const model = buildTurnTimeline({
      blocks: [
        {
          kind: 'session_rotation',
          botId: 'bot_1',
          botSlug: 'atlas',
          reason: 'manual',
          distilled: true,
        },
        { kind: 'text', text: 'Continuing with a fresh context.' },
      ],
      contentMd: 'Continuing with a fresh context.',
      status: 'completed',
    });

    expect(model.workSteps).toEqual([]);
    expect(model.finalResponseMd).toBe('Continuing with a fresh context.');
  });
});

describe('buildTurnTimelineCached', () => {
  it('matches a full rebuild when streaming appends grow the final text block', () => {
    const first = buildTurnTimelineCached(null, {
      blocks: [
        {
          kind: 'tool_call',
          callId: 'c1',
          name: 'read_file',
          status: 'completed',
          input: { path: 'a.ts' },
        },
        { kind: 'text', text: 'Hel' },
      ],
      contentMd: 'Hel',
      status: 'streaming',
    });
    const second = buildTurnTimelineCached(first, {
      blocks: [
        {
          kind: 'tool_call',
          callId: 'c1',
          name: 'read_file',
          status: 'completed',
          input: { path: 'a.ts' },
        },
        { kind: 'text', text: 'Hello' },
      ],
      contentMd: 'Hello',
      status: 'streaming',
    });
    expect(second.timeline).toEqual(
      buildTurnTimeline({
        blocks: [
          {
            kind: 'tool_call',
            callId: 'c1',
            name: 'read_file',
            status: 'completed',
            input: { path: 'a.ts' },
          },
          { kind: 'text', text: 'Hello' },
        ],
        contentMd: 'Hello',
        status: 'streaming',
      }),
    );
    expect(second.timeline.workSteps).toBe(first.timeline.workSteps);
  });
});
