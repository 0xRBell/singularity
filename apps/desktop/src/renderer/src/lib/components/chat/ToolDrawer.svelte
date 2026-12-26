<script lang="ts">
  import type { MessageBlock } from '@singularity/contracts';
  import { ChevronDown, ChevronRight, FileDiff, ListChecks, Wrench } from '@lucide/svelte';
  import { classifyWorkingPhaseFromTool } from '$lib/working-status';
  import WorkingIndicator from '$lib/components/ui/WorkingIndicator.svelte';

  interface Props {
    blocks: MessageBlock[];
  }

  let { blocks }: Props = $props();
  let expanded = $state(false);

  let toolCalls = $derived(blocks.filter((b) => b.kind === 'tool_call'));
  let diffs = $derived(blocks.filter((b) => b.kind === 'diff'));
  let thoughts = $derived(blocks.filter((b) => b.kind === 'thought'));
  let plans = $derived(blocks.filter((b) => b.kind === 'plan'));

  let runningCount = $derived(toolCalls.filter((t) => t.status === 'running').length);

  let summaryText = $derived.by(() => {
    const parts: string[] = [];
    if (toolCalls.length > 0) {
      parts.push(`${toolCalls.length} tool ${toolCalls.length === 1 ? 'call' : 'calls'}`);
    }
    if (diffs.length > 0) {
      parts.push(`${diffs.length} ${diffs.length === 1 ? 'file diff' : 'file diffs'}`);
    }
    if (plans.length > 0) {
      parts.push('plan');
    }
    if (thoughts.length > 0 && parts.length === 0) {
      parts.push('reasoning');
    }
    if (runningCount > 0) {
      parts.push(`${runningCount} running`);
    }
    return parts.join(' · ');
  });

  function diffLineClass(line: string): string {
    if (line.startsWith('+') && !line.startsWith('+++')) return 'text-success';
    if (line.startsWith('-') && !line.startsWith('---')) return 'text-error';
    if (line.startsWith('@@')) return 'text-primary';
    return 'text-base-content/80';
  }
</script>

{#if summaryText}
  <div class="my-2.5">
    <button
      type="button"
      aria-expanded={expanded}
      onclick={() => (expanded = !expanded)}
      class="inline-flex max-w-full items-center gap-1.5 whitespace-nowrap rounded-full border border-base-content/8 bg-base-200/80 px-3 py-1 text-[12px] text-base-content/65 transition-colors hover:bg-base-300/70 hover:text-base-content"
    >
      {#if expanded}
        <ChevronDown class="h-3.5 w-3.5" />
      {:else}
        <ChevronRight class="h-3.5 w-3.5" />
      {/if}
      <Wrench class="h-3 w-3 opacity-80" />
      <span class="font-mono-tabular">{summaryText}</span>
      {#if runningCount > 0}
        <WorkingIndicator phase="working" variant="dot" size="xs" />
      {/if}
    </button>

    {#if expanded}
      <div class="mt-2.5 space-y-2.5 rounded-2xl border border-base-content/8 bg-base-200/75 p-3.5 text-[12px]">
        {#each thoughts as thought, thoughtIdx (thoughtIdx)}
          <div class="whitespace-pre-wrap text-[12px] leading-relaxed italic text-base-content/60">
            {thought.text}
          </div>
        {/each}

        {#each plans as plan, planIdx (planIdx)}
          <div class="space-y-1.5 rounded-xl bg-base-100/70 p-3">
            <div class="flex items-center gap-1.5 text-[11px] font-semibold tracking-wider text-base-content/50 uppercase">
              <ListChecks class="h-3.5 w-3.5" />
              Plan
            </div>
            {#each plan.steps as step, stepIdx (stepIdx)}
              <div class="font-mono-tabular flex items-center gap-2 text-[11px]">
                <span
                  class={step.status === 'completed'
                    ? 'text-success'
                    : step.status === 'failed'
                      ? 'text-error'
                      : step.status === 'in_progress'
                        ? 'text-primary'
                        : 'text-base-content/45'}
                >
                  [{step.status}]
                </span>
                <span class="text-base-content/85">{step.title}</span>
              </div>
            {/each}
          </div>
        {/each}

        {#each toolCalls as call (call.callId)}
          <div class="rounded-xl bg-base-100/75 p-3 ring-1 ring-base-content/6">
            <div class="flex items-center justify-between gap-2">
              <span class="font-mono-tabular font-medium text-base-content">{call.name}</span>
              <span
                class="font-mono-tabular inline-flex items-center gap-1.5 text-[11px] {call.status ===
                'completed'
                  ? 'text-success'
                  : call.status === 'failed' || call.status === 'denied'
                    ? 'text-error'
                    : 'text-warning'}"
              >
                {#if call.status === 'running'}
                  <WorkingIndicator
                    phase={classifyWorkingPhaseFromTool(call.name, call.input).phase}
                    variant="dot"
                    size="xs"
                  />
                {/if}
                {call.status}{call.durationMs !== undefined ? ` · ${call.durationMs}ms` : ''}
              </span>
            </div>
            {#if call.input !== undefined}
              <pre
                class="font-mono-tabular mt-2 max-h-28 overflow-auto text-[11px] whitespace-pre-wrap break-all text-base-content/55"
              >{typeof call.input === 'string'
                  ? call.input
                  : JSON.stringify(call.input, null, 2)}</pre>
            {/if}
            {#if call.output}
              <pre
                class="font-mono-tabular mt-2 max-h-36 overflow-auto border-t border-base-content/6 pt-2 text-[11px] whitespace-pre-wrap break-all text-base-content/85"
              >{call.output}</pre>
            {/if}
          </div>
        {/each}

        {#each diffs as diff, diffIdx (`${diff.path}:${diffIdx}`)}
          <div class="rounded-xl bg-base-100/75 p-3 ring-1 ring-base-content/6">
            <div class="font-mono-tabular flex items-center gap-1.5 text-[11px] font-medium text-base-content">
              <FileDiff class="h-3.5 w-3.5 text-primary" />
              {diff.path}
            </div>
            <pre class="font-mono-tabular mt-2 max-h-52 overflow-auto text-[11px] leading-snug whitespace-pre">{#each diff.unifiedDiff.split('\n') as line, lineIdx (lineIdx)}<span class="block {diffLineClass(line)}">{line}</span>{/each}</pre>
          </div>
        {/each}
      </div>
    {/if}
  </div>
{/if}
