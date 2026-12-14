<script lang="ts">
  import type { Approval, Conversation, Message } from '@singularity/contracts';
  import { AlertTriangle, MessageSquare, Play, RotateCcw } from 'lucide-svelte';
  import { conversationsStore } from '$lib/stores/conversations.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import ApprovalCard from '$lib/components/approvals/ApprovalCard.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import DelegationCard from './DelegationCard.svelte';
  import MarkdownContent from './MarkdownContent.svelte';
  import ToolDrawer from './ToolDrawer.svelte';

  interface Props {
    message: Message;
    approvals: Approval[];
    isLast?: boolean;
    existingThread?: Conversation;
    onOpenThread?: (message: Message) => void;
    compact?: boolean;
  }

  let {
    message,
    approvals,
    isLast = false,
    existingThread,
    onOpenThread,
    compact = false,
  }: Props = $props();

  let activeRecoveryMode = $state<'resume' | 'retry' | null>(null);
  let resumeError = $state<string | null>(null);

  let isHighlighted = $derived(uiStore.highlightedMessageId === message.id);
  let interruptionReason = $derived(
    conversationsStore.interruptionReasonByMessage[message.id] ?? null,
  );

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
  let delegationBlocks = $derived(message.blocks.filter((b) => b.kind === 'delegation'));
  let drawerBlocks = $derived(
    message.blocks.filter((b) => b.kind !== 'handoff' && b.kind !== 'delegation'),
  );
  let canResume = $derived(
    !isHuman &&
      Boolean(message.turnId) &&
      (message.status === 'interrupted' || message.status === 'failed'),
  );

  let threadMessageCount = $derived(
    existingThread
      ? (conversationsStore.messagesByConversation[existingThread.id]?.length ?? 0)
      : 0,
  );

  let timeLabel = $derived.by(() => {
    const d = new Date(message.createdAt);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  });

  async function handleRecovery(mode: 'resume' | 'retry'): Promise<void> {
    if (!message.turnId || activeRecoveryMode) return;
    activeRecoveryMode = mode;
    resumeError = null;
    try {
      await conversationsStore.resumeTurn(message.conversationId, message.turnId, mode);
    } catch (err) {
      resumeError =
        err instanceof Error
          ? err.message
          : mode === 'retry'
            ? 'Unable to retry turn'
            : 'Unable to resume turn';
    } finally {
      activeRecoveryMode = null;
    }
  }
</script>

<article
  data-message-id={message.id}
  class="group rounded-2xl transition-all duration-300 {compact ? 'py-2' : 'py-3'} {isLast
    ? 'pb-4'
    : ''} {isHighlighted ? 'bg-primary/8 px-3 ring-1 ring-primary/45' : ''}"
>
  {#each handoffBlocks as handoff (`${handoff.fromProviderProfileId ?? 'none'}:${handoff.toProviderProfileId}:${handoff.toProviderProfileName}`)}
    <div class="my-4 flex items-center gap-3">
      <div class="h-px flex-1 bg-base-content/8"></div>
      <span
        class="font-mono-tabular rounded-full bg-base-200/80 px-3 py-0.5 text-[11px] text-base-content/55 ring-1 ring-base-content/6"
      >
        Handoff → {handoff.toProviderProfileName}
      </span>
      <div class="h-px flex-1 bg-base-content/8"></div>
    </div>
  {/each}

  {#if isHuman}
    <div class="flex flex-col items-end">
      <div
        class="{compact ? 'max-w-[92%] px-3 py-2 text-[13px]' : 'max-w-[82%] px-4 py-2.5 text-[14px]'} rounded-2xl bg-base-200/95 leading-relaxed text-base-content ring-1 ring-base-content/8 select-text"
      >
        <p class="whitespace-pre-wrap break-words">{message.contentMd}</p>
      </div>
      <div class="mt-1 flex items-center gap-2 px-1">
        {#if onOpenThread}
          <button
            type="button"
            onclick={() => onOpenThread(message)}
            class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] transition-opacity {existingThread
              ? 'bg-base-200/90 text-primary opacity-100 hover:bg-base-300/70'
              : 'text-base-content/45 opacity-0 group-hover:opacity-100 hover:bg-base-200 hover:text-base-content'}"
          >
            <MessageSquare class="h-3 w-3" />
            {#if existingThread}
              <span>
                {threadMessageCount > 0 ? `${threadMessageCount} replies` : 'Open Thread'}
              </span>
            {:else}
              <span>Reply in Thread</span>
            {/if}
          </button>
        {/if}
        {#if timeLabel}
          <span class="font-mono-tabular text-[10px] text-base-content/35">
            {timeLabel}
          </span>
        {/if}
      </div>
    </div>
  {:else}
    <div class="flex items-start {compact ? 'gap-2.5' : 'gap-3.5'}">
      <div
        class="mt-0.5 flex shrink-0 items-center justify-center rounded-2xl bg-base-200 ring-1 ring-base-content/6 {compact
          ? 'h-6 w-6 text-[13px]'
          : 'h-8 w-8 text-[15px]'}"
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

          {#if onOpenThread}
            <button
              type="button"
              onclick={() => onOpenThread(message)}
              class="ml-auto inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] transition-opacity {existingThread
                ? 'bg-base-200/90 text-primary opacity-100 hover:bg-base-300/70'
                : 'text-base-content/45 opacity-0 group-hover:opacity-100 hover:bg-base-200 hover:text-base-content'}"
            >
              <MessageSquare class="h-3 w-3" />
              {#if existingThread}
                <span>
                  {threadMessageCount > 0 ? `${threadMessageCount} replies` : 'Open Thread'}
                </span>
              {:else}
                <span>Reply in Thread</span>
              {/if}
            </button>
          {/if}
        </div>

        {#if drawerBlocks.length > 0}
          <ToolDrawer blocks={drawerBlocks} />
        {/if}

        {#each delegationBlocks as delegation (delegation.delegationId)}
          <DelegationCard {delegation} />
        {/each}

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
          <div
            class="mt-3 flex flex-wrap items-center justify-between gap-2.5 rounded-2xl bg-warning/10 px-3.5 py-2.5 text-[12px] ring-1 ring-warning/25"
          >
            <div class="min-w-0 flex-1">
              <div class="flex min-w-0 items-center gap-2 text-base-content/85">
                <AlertTriangle class="h-3.5 w-3.5 shrink-0 text-warning" />
                <span>
                  {#if message.status === 'failed'}
                    Turn failed before completion.
                  {:else if message.contentMd.trim().length > 0}
                    Turn was interrupted with partial output saved.
                  {:else}
                    Turn was interrupted before producing output.
                  {/if}
                </span>
              </div>
              {#if interruptionReason && interruptionReason !== 'cancelled'}
                <p class="font-mono-tabular mt-1 pl-5.5 text-[11px] break-words text-base-content/60">
                  {interruptionReason}
                </p>
              {/if}
            </div>
            <div class="flex shrink-0 items-center gap-2">
              <Button
                variant="secondary"
                size="xs"
                disabled={activeRecoveryMode !== null}
                onclick={() => handleRecovery('resume')}
              >
                <Play class="h-3 w-3" />
                {activeRecoveryMode === 'resume' ? 'Resuming...' : 'Resume'}
              </Button>
              <Button
                variant="ghost"
                size="xs"
                disabled={activeRecoveryMode !== null}
                onclick={() => handleRecovery('retry')}
              >
                <RotateCcw class="h-3 w-3" />
                {activeRecoveryMode === 'retry' ? 'Retrying...' : 'Retry Turn'}
              </Button>
            </div>
            {#if resumeError}
              <div class="w-full text-[11px] text-error">{resumeError}</div>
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
