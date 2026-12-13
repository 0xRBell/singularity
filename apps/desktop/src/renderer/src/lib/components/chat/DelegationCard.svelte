<script lang="ts">
  import type { MessageBlock } from '@singularity/contracts';
  import { ChevronDown, ChevronRight, GitBranch, Wrench } from 'lucide-svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';
  import MarkdownContent from './MarkdownContent.svelte';

  type DelegationBlock = Extract<MessageBlock, { kind: 'delegation' }>;

  interface Props {
    delegation: DelegationBlock;
  }

  let { delegation }: Props = $props();
  let expanded = $state(false);

  let targetBot = $derived(
    workspaceStore.bots.find(
      (b) => b.id === delegation.targetBotId || b.slug === delegation.targetBotSlug,
    ),
  );

  let statusTone = $derived<'accent' | 'ok' | 'err'>(
    delegation.status === 'completed'
      ? 'ok'
      : delegation.status === 'failed'
        ? 'err'
        : 'accent',
  );

  let statusLabel = $derived(
    delegation.status === 'running'
      ? 'Running'
      : delegation.status === 'completed'
        ? 'Completed'
        : 'Failed',
  );
</script>

<div class="my-2.5 overflow-hidden rounded-2xl bg-base-200/75 ring-1 ring-base-content/8">
  <button
    type="button"
    aria-expanded={expanded}
    onclick={() => (expanded = !expanded)}
    class="flex w-full items-center justify-between gap-2.5 px-3.5 py-2.5 text-left transition-colors hover:bg-base-300/45"
  >
    <div class="flex min-w-0 items-center gap-2.5">
      {#if expanded}
        <ChevronDown class="h-3.5 w-3.5 shrink-0 text-base-content/50" />
      {:else}
        <ChevronRight class="h-3.5 w-3.5 shrink-0 text-base-content/50" />
      {/if}

      <div
        class="flex h-6 w-6 shrink-0 items-center justify-center rounded-xl bg-base-100 text-[13px] ring-1 ring-base-content/6"
      >
        {#if targetBot?.avatar.kind === 'emoji'}
          {targetBot.avatar.value}
        {:else}
          <GitBranch class="h-3.5 w-3.5 text-primary" />
        {/if}
      </div>

      <div class="min-w-0">
        <div class="flex items-center gap-1.5 text-[12px]">
          <span class="font-medium text-base-content/60">Delegated to</span>
          <span class="font-mono-tabular font-semibold text-base-content">
            @{delegation.targetBotSlug}
          </span>
        </div>
        <div class="truncate text-[12px] text-base-content/65">
          {delegation.task}
        </div>
      </div>
    </div>

    <Badge tone={statusTone}>
      {#if delegation.status === 'running'}
        <span class="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-primary"></span>
      {/if}
      {statusLabel}
    </Badge>
  </button>

  {#if expanded}
    <div class="border-t border-base-content/6 bg-base-100/55 px-4 py-3 text-[13px]">
      <div class="text-[11px] font-semibold tracking-wider text-base-content/45 uppercase">
        Subtask
      </div>
      <p class="mt-1 text-[12px] leading-relaxed text-base-content/75">
        {delegation.task}
      </p>

      {#if delegation.toolCalls && delegation.toolCalls.length > 0}
        <div class="mt-3 border-t border-base-content/6 pt-2.5">
          <div
            class="flex items-center gap-1 text-[11px] font-semibold tracking-wider text-base-content/45 uppercase"
          >
            <Wrench class="h-3 w-3" />
            <span>Tool Calls ({delegation.toolCalls.length})</span>
          </div>
          <div class="mt-1.5 space-y-1">
            {#each delegation.toolCalls as call (call.callId)}
              <div
                class="font-mono-tabular flex items-center justify-between gap-2 rounded-lg bg-base-200/70 px-2.5 py-1 text-[11px]"
              >
                <span class="truncate text-base-content/85">{call.name}</span>
                <span
                  class={call.status === 'completed'
                    ? 'text-success'
                    : call.status === 'failed' || call.status === 'denied'
                      ? 'text-error'
                      : 'text-warning'}
                >
                  {call.status}
                </span>
              </div>
            {/each}
          </div>
        </div>
      {/if}

      {#if delegation.summary}
        <div class="mt-3 border-t border-base-content/6 pt-2.5">
          <div class="text-[11px] font-semibold tracking-wider text-base-content/45 uppercase">
            Returned Summary
          </div>
          <div class="mt-1.5">
            <MarkdownContent content={delegation.summary} />
          </div>
        </div>
      {:else if delegation.status === 'running'}
        <div class="mt-3 flex items-center gap-2 text-[12px] text-base-content/50">
          <span class="loading loading-dots loading-xs text-primary"></span>
          <span>Waiting for @{delegation.targetBotSlug}...</span>
        </div>
      {/if}
    </div>
  {/if}
</div>
