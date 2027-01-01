<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { Checklist, MessageBlock, MessageStatus } from '@singularity/contracts';
  import {
    AlertCircle,
    Ban,
    Brain,
    Check,
    ChevronDown,
    ChevronRight,
    FileDiff,
    Square,
  } from '@lucide/svelte';
  import {
    buildTurnTimelineCached,
    computeVisibleWorkSteps,
    formatDurationMs,
    type TurnTimelineCache,
    type TurnWorkStep,
  } from '$lib/turn-timeline';
  import {
    classifyWorkingPhaseFromTool,
    deriveTurnWorkingStatus,
    type WorkingPhase,
  } from '$lib/working-status';
  import { summarizeHarnessToolCall } from '$lib/harness-tool-display';
  import { codeSessionsStore } from '$lib/stores/code-sessions.svelte';
  import WorkingIndicator from '$lib/components/ui/WorkingIndicator.svelte';
  import MarkdownContent from './MarkdownContent.svelte';

  interface Props {
    blocks: readonly MessageBlock[];
    contentMd: string;
    status: MessageStatus;
    compact?: boolean;
    interruptionReason?: string | null;
    checklist?: Checklist | null;
    pendingApprovalCount?: number;
    startedAt?: string | null;
    announce?: boolean;
    resetKey?: string;
    errorActions?: Snippet;
    interruptedActions?: Snippet;
  }

  let {
    blocks,
    contentMd,
    status,
    compact = false,
    interruptionReason = null,
    checklist = null,
    pendingApprovalCount = 0,
    startedAt = null,
    announce = false,
    resetKey,
    errorActions,
    interruptedActions,
  }: Props = $props();

  let expandedSteps = $state<Record<string, boolean>>({});
  let expandedThoughts = $state<Record<string, boolean>>({});
  let showAllSteps = $state(false);
  let compactExpanded = $state(false);

  let lastResetKey: string | undefined = undefined;
  $effect(() => {
    const key = resetKey;
    if (lastResetKey !== undefined && key !== lastResetKey) {
      expandedSteps = {};
      expandedThoughts = {};
      showAllSteps = false;
      compactExpanded = false;
    }
    lastResetKey = key;
  });

  const timelineCache: { current: TurnTimelineCache | null } = { current: null };
  let timeline = $derived.by(() => {
    const next = buildTurnTimelineCached(timelineCache.current, { blocks, contentMd, status });
    timelineCache.current = next;
    return next.timeline;
  });
  let visibility = $derived(
    computeVisibleWorkSteps({
      workSteps: timeline.workSteps,
      status,
      compact,
      showAllSteps,
      compactExpanded,
    }),
  );

  let hasWorkRail = $derived(timeline.workSteps.length > 0);
  let compactionBlock = $derived(
    [...blocks]
      .reverse()
      .find(
        (block): block is Extract<MessageBlock, { kind: 'compaction' }> =>
          block.kind === 'compaction',
      ) ?? null,
  );
  let compactionBannerText = $derived.by(() => {
    if (!compactionBlock) return null;
    if (compactionBlock.status === 'running') return 'Compacting conversation…';
    if (compactionBlock.status === 'completed') return 'Conversation compacted';
    if (compactionBlock.status === 'failed') {
      return compactionBlock.error?.trim()
        ? `Compaction failed: ${compactionBlock.error.trim()}`
        : 'Compaction failed';
    }
    return 'Compaction cancelled';
  });
  let showLiveStatusRow = $derived(
    status === 'streaming' &&
      Boolean(timeline.activeStatusLabel) &&
      timeline.activeStatusLabel !== 'Compacting conversation…' &&
      (!timeline.finalResponseMd || timeline.activeStatusLabel !== 'Working…'),
  );

  let liveWorkingStatus = $derived(
    deriveTurnWorkingStatus({
      blocks,
      contentMd,
      status,
      checklist,
      pendingApprovalCount,
      startedAt,
    }),
  );

  function runningStepPhase(step: TurnWorkStep): WorkingPhase {
    const runningCall = [...step.toolCalls].reverse().find((c) => c.status === 'running');
    if (runningCall) {
      return classifyWorkingPhaseFromTool(runningCall.name, runningCall.input).phase;
    }
    if (step.thoughts.length > 0) return 'thinking';
    return 'working';
  }

  let compactSummaryText = $derived.by(() => {
    const stepCount = timeline.workSteps.length;
    const stepLabel = `${stepCount} ${stepCount === 1 ? 'step' : 'steps'}`;
    const prefix =
      status === 'failed'
        ? `Failed after ${stepLabel}`
        : status === 'interrupted'
          ? `Stopped after ${stepLabel}`
          : `Completed ${stepLabel}`;
    const parts: string[] = [prefix];
    if (timeline.totalToolCalls > 0) {
      parts.push(
        `${timeline.totalToolCalls} tool ${timeline.totalToolCalls === 1 ? 'call' : 'calls'}`,
      );
    }
    if (timeline.totalDiffs > 0) {
      parts.push(`${timeline.totalDiffs} ${timeline.totalDiffs === 1 ? 'diff' : 'diffs'}`);
    }
    return parts.join(' · ');
  });

  function toggleStep(stepId: string): void {
    expandedSteps = {
      ...expandedSteps,
      [stepId]: !expandedSteps[stepId],
    };
  }

  function toggleThought(stepId: string): void {
    expandedThoughts = {
      ...expandedThoughts,
      [stepId]: !expandedThoughts[stepId],
    };
  }

  function diffLineClass(line: string): string {
    if (line.startsWith('+') && !line.startsWith('+++')) return 'text-success';
    if (line.startsWith('-') && !line.startsWith('---')) return 'text-error';
    if (line.startsWith('@@')) return 'text-primary';
    return 'text-base-content/80';
  }

  function effectiveToolStatus(
    toolStatus: TurnWorkStep['toolCalls'][number]['status'],
  ): TurnWorkStep['toolCalls'][number]['status'] {
    if (toolStatus !== 'running' || status === 'streaming') return toolStatus;
    if (status === 'failed') return 'failed';
    if (status === 'interrupted') return 'cancelled';
    return 'completed';
  }

  function toolStatusClass(toolStatus: TurnWorkStep['toolCalls'][number]['status']): string {
    if (toolStatus === 'completed') return 'text-success';
    if (toolStatus === 'failed' || toolStatus === 'denied') return 'text-error';
    if (toolStatus === 'cancelled') return 'text-base-content/45';
    return 'text-primary';
  }
</script>

{#snippet workStepRow(step: TurnWorkStep)}
  {@const isExpanded = Boolean(expandedSteps[step.id])}
  {@const isThoughtOpen = Boolean(expandedThoughts[step.id])}
  <div class="space-y-1.5" data-testid="turn-work-step">
    {#if step.narrationMd}
      <div class="turn-narration text-[13.5px] leading-relaxed text-base-content/75">
        <MarkdownContent content={step.narrationMd} />
      </div>
    {/if}

    <div>
      <button
        type="button"
        aria-expanded={isExpanded}
        onclick={() => toggleStep(step.id)}
        class="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-base-content/8 bg-base-200/70 px-2.5 py-1 text-left text-[12px] text-base-content/70 transition-colors hover:border-base-content/15 hover:bg-base-200 hover:text-base-content"
      >
        {#if isExpanded}
          <ChevronDown class="h-3.5 w-3.5 shrink-0 text-base-content/45" />
        {:else}
          <ChevronRight class="h-3.5 w-3.5 shrink-0 text-base-content/45" />
        {/if}

        {#if step.status === 'running'}
          <WorkingIndicator phase={runningStepPhase(step)} variant="dot" size="xs" />
        {:else if step.status === 'completed'}
          <Check class="h-3 w-3 shrink-0 text-success/80" />
        {:else if step.status === 'cancelled'}
          <Ban class="h-3 w-3 shrink-0 text-base-content/45" />
        {:else}
          <AlertCircle class="h-3 w-3 shrink-0 text-error" />
        {/if}

        <span class="truncate">{step.summaryLabel}</span>

        {#if step.durationMs !== undefined}
          <span class="font-mono-tabular shrink-0 text-[11px] text-base-content/42">
            · {formatDurationMs(step.durationMs)}
          </span>
        {/if}
      </button>

      {#if isExpanded}
        <div
          class="mt-2 space-y-2 rounded-xl border border-base-content/8 bg-base-200/65 p-3 text-[12px]"
        >
          {#if step.thoughts.length > 0}
            <div class="rounded-lg bg-base-100/70 px-2.5 py-2 ring-1 ring-base-content/6">
              <button
                type="button"
                aria-expanded={isThoughtOpen}
                onclick={() => toggleThought(step.id)}
                class="flex w-full items-center gap-1.5 text-left text-[11.5px] font-medium text-base-content/60 transition-colors hover:text-base-content"
              >
                {#if isThoughtOpen}
                  <ChevronDown class="h-3 w-3 shrink-0" />
                {:else}
                  <ChevronRight class="h-3 w-3 shrink-0" />
                {/if}
                <Brain class="h-3 w-3 shrink-0 opacity-75" />
                <span>
                  {step.thoughts.length === 1 ? 'Thought' : `Thoughts (${step.thoughts.length})`}
                </span>
              </button>
              {#if isThoughtOpen}
                <div class="mt-2 space-y-2 border-t border-base-content/6 pt-2">
                  {#each step.thoughts as thought, thoughtIdx (thoughtIdx)}
                    <div
                      class="whitespace-pre-wrap text-[12px] leading-relaxed italic text-base-content/60"
                    >
                      {thought.text}
                    </div>
                  {/each}
                </div>
              {/if}
            </div>
          {/if}

          {#each step.toolCalls as call (call.callId)}
            {@const displayStatus = effectiveToolStatus(call.status)}
            {@const harnessSummary = summarizeHarnessToolCall({
              name: call.name,
              input: call.input,
              output: call.output,
              resolveTitle: (id) => codeSessionsStore.getSession(id)?.title,
            })}
            <div class="rounded-lg bg-base-100/75 p-2.5 ring-1 ring-base-content/6">
              <div class="flex items-center justify-between gap-2">
                <span class="font-mono-tabular truncate font-medium text-base-content">
                  {call.name}
                </span>
                <span
                  class="font-mono-tabular inline-flex shrink-0 items-center gap-1.5 text-[11px] {toolStatusClass(
                    displayStatus,
                  )}"
                >
                  {#if call.status === 'running' && status === 'streaming'}
                    <WorkingIndicator
                      phase={classifyWorkingPhaseFromTool(call.name, call.input).phase}
                      variant="dot"
                      size="xs"
                    />
                  {:else if call.status === 'running'}
                    <span
                      class="inline-block h-1.5 w-1.5 rounded-full {status === 'failed'
                        ? 'bg-error'
                        : 'bg-base-content/40'}"
                    ></span>
                  {/if}
                  {displayStatus}{call.durationMs !== undefined
                    ? ` · ${formatDurationMs(call.durationMs)}`
                    : ''}
                </span>
              </div>
              {#if harnessSummary}
                <p
                  class="mt-2 text-[12px] leading-snug text-base-content/80"
                  data-testid="harness-tool-summary"
                >
                  {harnessSummary}
                </p>
              {/if}
              {#if call.input !== undefined}
                <pre
                  class="font-mono-tabular mt-2 max-h-28 overflow-auto text-[11px] whitespace-pre-wrap break-all text-base-content/55">{typeof call.input ===
                  'string'
                    ? call.input
                    : JSON.stringify(call.input, null, 2)}</pre>
              {/if}
              {#if call.output}
                <pre
                  class="font-mono-tabular mt-2 max-h-36 overflow-auto border-t border-base-content/6 pt-2 text-[11px] whitespace-pre-wrap break-all text-base-content/85">{call.output}</pre>
              {/if}
            </div>
          {/each}

          {#each step.diffs as diff, diffIdx (`${diff.path}:${diffIdx}`)}
            <div class="rounded-lg bg-base-100/75 p-2.5 ring-1 ring-base-content/6">
              <div
                class="font-mono-tabular flex items-center gap-1.5 text-[11px] font-medium text-base-content"
              >
                <FileDiff class="h-3.5 w-3.5 shrink-0 text-primary" />
                <span class="truncate">{diff.path}</span>
              </div>
              <pre
                class="font-mono-tabular mt-2 max-h-52 overflow-auto text-[11px] leading-snug whitespace-pre">{#each diff.unifiedDiff.split('\n') as line, lineIdx (lineIdx)}<span
                    class="block {diffLineClass(line)}">{line}</span
                  >{/each}</pre>
            </div>
          {/each}
        </div>
      {/if}
    </div>
  </div>
{/snippet}

<div class="turn-timeline min-w-0">
  {#if compactionBlock && compactionBannerText}
    <div
      class="mb-2.5 flex items-center gap-2 rounded-xl border border-base-content/8 bg-base-200/70 px-3 py-2 text-[12px] text-base-content/70"
      data-testid="turn-compaction-banner"
    >
      {#if compactionBlock.status === 'running'}
        <WorkingIndicator phase="compacting" variant="dot" size="xs" />
      {:else if compactionBlock.status === 'failed'}
        <AlertCircle class="h-3.5 w-3.5 shrink-0 text-error" />
      {:else}
        <Check class="h-3.5 w-3.5 shrink-0 text-base-content/45" />
      {/if}
      <span class="min-w-0 truncate">{compactionBannerText}</span>
    </div>
  {/if}

  {#if hasWorkRail}
    <div
      class="border-l-2 border-[var(--work-rail-border)] {compact
        ? 'my-2 space-y-2 pl-2.5'
        : 'my-2.5 space-y-2.5 pl-3.5'}"
      data-testid="turn-work-rail"
    >
      {#if visibility.compactCollapsed}
        <button
          type="button"
          aria-expanded={false}
          onclick={() => (compactExpanded = true)}
          data-testid="turn-compact-toggle"
          class="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-base-content/8 bg-base-200/70 px-2.5 py-1 text-left text-[11.5px] text-base-content/65 transition-colors hover:border-base-content/15 hover:bg-base-200 hover:text-base-content"
        >
          <ChevronRight class="h-3.5 w-3.5 shrink-0 text-base-content/45" />
          {#if status === 'failed'}
            <AlertCircle class="h-3 w-3 shrink-0 text-error" />
          {:else if status === 'interrupted'}
            <Ban class="h-3 w-3 shrink-0 text-base-content/45" />
          {:else}
            <Check class="h-3 w-3 shrink-0 text-success/80" />
          {/if}
          <span class="truncate">{compactSummaryText}</span>
        </button>
      {:else}
        {#if compact && status !== 'streaming' && timeline.workSteps.length > 0 && compactExpanded}
          <button
            type="button"
            aria-expanded={true}
            onclick={() => (compactExpanded = false)}
            class="inline-flex items-center gap-1 text-[11px] font-medium text-base-content/50 transition-colors hover:text-base-content"
          >
            <ChevronDown class="h-3 w-3" />
            <span>Hide {timeline.workSteps.length} steps</span>
          </button>
        {/if}

        {#if visibility.foldedCount > 0}
          <button
            type="button"
            onclick={() => (showAllSteps = true)}
            data-testid="turn-fold-toggle"
            class="inline-flex items-center gap-1.5 rounded-lg px-2 py-0.5 text-[11.5px] font-medium text-base-content/55 transition-colors hover:bg-base-200/80 hover:text-base-content"
          >
            <ChevronRight class="h-3 w-3" />
            <span>
              Show {visibility.foldedCount} earlier {visibility.foldedCount === 1
                ? 'step'
                : 'steps'}
            </span>
          </button>
        {/if}

        {#each visibility.visibleSteps as step (step.id)}
          {@render workStepRow(step)}
        {/each}
      {/if}

      {#if showLiveStatusRow && timeline.activeStatusLabel}
        <div class="pt-0.5" data-testid="turn-live-status">
          <WorkingIndicator
            status={liveWorkingStatus}
            variant="banner"
            size={compact ? 'xs' : 'sm'}
            showElapsed={!compact}
            showChecklistProgress={false}
            {announce}
          />
        </div>
      {/if}
    </div>
  {:else if showLiveStatusRow && timeline.activeStatusLabel}
    <div class="mt-2" data-testid="turn-live-status">
      <WorkingIndicator
        status={liveWorkingStatus}
        variant="banner"
        size={compact ? 'xs' : 'sm'}
        showElapsed={!compact}
        showChecklistProgress={false}
        {announce}
      />
    </div>
  {/if}

  {#if timeline.finalResponseMd}
    <div class={hasWorkRail ? 'mt-3' : 'mt-2'} data-testid="turn-final-response">
      <MarkdownContent content={timeline.finalResponseMd} streaming={status === 'streaming'} />
    </div>
  {/if}

  {#if status === 'interrupted'}
    <div
      class="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-base-content/8 bg-base-200/55 px-3 py-2 text-[12px] text-base-content/60"
      data-testid="turn-interrupted-footer"
    >
      <div class="min-w-0 flex-1">
        <div class="flex items-center gap-1.5">
          <Square class="h-2.5 w-2.5 shrink-0 fill-current text-base-content/45" />
          <span class="font-medium text-base-content/70">Stopped</span>
        </div>
        {#if interruptionReason && interruptionReason !== 'cancelled'}
          <p class="font-mono-tabular mt-1 text-[11px] break-words text-base-content/55">
            {interruptionReason}
          </p>
        {/if}
      </div>
      {#if interruptedActions}
        <div class="flex shrink-0 items-center gap-1.5">
          {@render interruptedActions()}
        </div>
      {/if}
    </div>
  {:else if status === 'failed'}
    <div
      class="mt-2.5 flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-error/20 bg-error/8 px-3.5 py-2.5 text-[13px]"
      data-testid="turn-failed-footer"
    >
      <div class="flex min-w-0 flex-1 items-start gap-2 text-error">
        <AlertCircle class="mt-0.5 h-4 w-4 shrink-0" />
        <span class="min-w-0 break-words leading-snug">
          {timeline.errorMessage ?? 'Turn failed before completion.'}
        </span>
      </div>
      {#if errorActions}
        <div class="flex shrink-0 items-center gap-1.5">
          {@render errorActions()}
        </div>
      {/if}
    </div>
  {/if}
</div>
