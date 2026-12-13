<script lang="ts">
  import type { Approval, Message } from '@singularity/contracts';
  import { RotateCcw } from 'lucide-svelte';
  import { conversationsStore } from '$lib/stores/conversations.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import ApprovalCard from '$lib/components/approvals/ApprovalCard.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import MarkdownContent from './MarkdownContent.svelte';
  import ToolDrawer from './ToolDrawer.svelte';

  interface Props {
    message: Message;
    approvals: Approval[];
    isLast?: boolean;
  }

  let { message, approvals, isLast = false }: Props = $props();

  let resuming = $state(false);
  let resumeError = $state<string | null>(null);

  let isHuman = $derived(message.actor.kind === 'human');
  let bot = $derived(
    message.actor.kind === 'bot'
      ? workspaceStore.bots.find((b) => b.id === message.actor.id)
      : undefined,
  );
  let profile = $derived(
    message.providerProfileId
      ? workspaceStore.profiles.find((p) => p.id === message.providerProfileId)
      : undefined,
  );
  let handoffBlocks = $derived(message.blocks.filter((b) => b.kind === 'handoff'));
  let drawerBlocks = $derived(message.blocks.filter((b) => b.kind !== 'handoff'));
  let canResume = $derived(
    !isHuman &&
      Boolean(message.turnId) &&
      (message.status === 'interrupted' || message.status === 'failed'),
  );

  let timeLabel = $derived.by(() => {
    const d = new Date(message.createdAt);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  });

  async function handleResume(): Promise<void> {
    if (!message.turnId || resuming) return;
    resuming = true;
    resumeError = null;
    try {
      await conversationsStore.resumeTurn(message.conversationId, message.turnId);
    } catch (err) {
      resumeError = err instanceof Error ? err.message : 'Unable to resume turn';
    } finally {
      resuming = false;
    }
  }
</script>

<article class="group py-3 {isLast ? 'pb-4' : ''}">
  {#each handoffBlocks as handoff}
    <div class="my-4 flex items-center gap-3">
      <div class="h-px flex-1 bg-base-content/8"></div>
      <span
        class="font-mono-tabular rounded-full bg-base-200/80 px-3 py-0.5 text-[11px] text-base-content/55"
      >
        Handoff → {handoff.toProviderProfileName}
      </span>
      <div class="h-px flex-1 bg-base-content/8"></div>
    </div>
  {/each}

  {#if isHuman}
    <div class="flex flex-col items-end">
      <div
        class="max-w-[82%] rounded-2xl bg-base-200/95 px-4 py-2.5 text-[14px] leading-relaxed text-base-content ring-1 ring-base-content/8 select-text"
      >
        <p class="whitespace-pre-wrap break-words">{message.contentMd}</p>
      </div>
      {#if timeLabel}
        <span class="font-mono-tabular mt-1 px-1 text-[10px] text-base-content/35">
          {timeLabel}
        </span>
      {/if}
    </div>
  {:else}
    <div class="flex items-start gap-3.5">
      <div
        class="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-2xl bg-base-200 text-[15px] ring-1 ring-base-content/6"
      >
        {#if bot?.avatar.kind === 'emoji'}
          {bot.avatar.value}
        {:else}
          {(bot?.name ?? 'B').slice(0, 1).toUpperCase()}
        {/if}
      </div>

      <div class="min-w-0 flex-1 select-text">
        <div class="flex flex-wrap items-center gap-2 select-none">
          <span class="text-[13px] font-semibold text-base-content">
            {#if bot}
              @{bot.slug}
            {:else}
              {message.actor.displayName ?? message.actor.id}
            {/if}
          </span>

          {#if profile}
            <Badge tone="neutral">{profile.name}</Badge>
          {/if}

          <span class="font-mono-tabular text-[11px] text-base-content/40">
            {timeLabel}
          </span>

          {#if message.status === 'streaming'}
            <span class="inline-flex items-center gap-1.5 text-[11px] text-primary">
              <span class="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-primary"></span>
              streaming
            </span>
          {:else if message.status === 'interrupted'}
            <Badge tone="warn">Interrupted</Badge>
          {:else if message.status === 'failed'}
            <Badge tone="err">Failed</Badge>
          {/if}
        </div>

        {#if drawerBlocks.length > 0}
          <ToolDrawer blocks={drawerBlocks} />
        {/if}

        {#if message.contentMd}
          <div class="mt-2">
            <MarkdownContent content={message.contentMd} streaming={message.status === 'streaming'} />
          </div>
        {:else if message.status === 'streaming'}
          <div class="mt-2 flex items-center gap-2 text-[13px] text-base-content/50">
            <span class="loading loading-dots loading-xs text-primary"></span>
            <span>Thinking...</span>
          </div>
        {/if}

        {#if canResume}
          <div class="mt-3 flex items-center gap-2.5">
            <Button variant="secondary" size="xs" disabled={resuming} onclick={handleResume}>
              <RotateCcw class="h-3 w-3" />
              {resuming ? 'Resuming...' : message.status === 'failed' ? 'Retry Turn' : 'Resume Turn'}
            </Button>
            {#if resumeError}
              <span class="text-[11px] text-error">{resumeError}</span>
            {/if}
          </div>
        {/if}

        {#each approvals as approval (approval.id)}
          <ApprovalCard {approval} inline={true} />
        {/each}
      </div>
    </div>
  {/if}
</article>
