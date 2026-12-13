<script lang="ts">
  import type { Bot, Conversation } from '@singularity/contracts';
  import { ArrowDown, ArrowUp, Square } from 'lucide-svelte';
  import { approvalsStore } from '$lib/stores/approvals.svelte';
  import { conversationsStore } from '$lib/stores/conversations.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import ApprovalCard from '$lib/components/approvals/ApprovalCard.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';
  import TimelineEntry from './TimelineEntry.svelte';

  interface Props {
    bot: Bot;
    conversation: Conversation | null;
  }

  let { bot, conversation }: Props = $props();

  let composerText = $state('');
  let providerOverrideId = $state<string>('');
  let lastBotId = $state<string>('');
  let sending = $state(false);
  let cancelling = $state(false);
  let sendError = $state<string | null>(null);
  let scrollContainer = $state<HTMLDivElement | null>(null);
  let pinnedToBottom = $state(true);

  let messages = $derived(
    conversation ? (conversationsStore.messagesByConversation[conversation.id] ?? []) : [],
  );
  let isLoading = $derived(
    conversation ? Boolean(conversationsStore.loadingByConversation[conversation.id]) : false,
  );
  let activeTurn = $derived(
    conversation ? conversationsStore.activeTurnByConversation[conversation.id] : undefined,
  );
  let botStatus = $derived(conversationsStore.botStatuses[bot.id] ?? 'idle');
  let defaultProfile = $derived(
    workspaceStore.profiles.find((p) => p.id === bot.defaultProviderProfileId),
  );

  let conversationApprovals = $derived(
    conversation ? approvalsStore.forConversation(conversation.id) : [],
  );
  let messageIds = $derived(new Set(messages.map((m) => m.id)));
  let unattachedApprovals = $derived(
    conversationApprovals.filter((a) => !a.messageId || !messageIds.has(a.messageId)),
  );

  // Reset provider override & scroll pin only when switching to a different Bot
  $effect(() => {
    if (bot.id !== lastBotId) {
      lastBotId = bot.id;
      providerOverrideId = bot.defaultProviderProfileId;
      sendError = null;
      pinnedToBottom = true;
    }
  });

  $effect(() => {
    const len = messages.length;
    const lastContent = len > 0 ? (messages[len - 1]?.contentMd.length ?? 0) : 0;
    const lastBlocks = len > 0 ? (messages[len - 1]?.blocks.length ?? 0) : 0;
    const approvalLen = conversationApprovals.length;
    void len;
    void lastContent;
    void lastBlocks;
    void approvalLen;

    if (scrollContainer && pinnedToBottom) {
      scrollContainer.scrollTop = scrollContainer.scrollHeight;
    }
  });

  function handleScroll(): void {
    if (!scrollContainer) return;
    const distanceFromBottom =
      scrollContainer.scrollHeight - scrollContainer.scrollTop - scrollContainer.clientHeight;
    pinnedToBottom = distanceFromBottom <= 48;
  }

  function scrollToBottom(): void {
    if (!scrollContainer) return;
    pinnedToBottom = true;
    scrollContainer.scrollTop = scrollContainer.scrollHeight;
  }

  async function handleSend(mode: 'queue' | 'steer' = 'queue'): Promise<void> {
    const content = composerText.trim();
    if (!content || sending || !conversation) return;

    sending = true;
    sendError = null;
    pinnedToBottom = true;
    try {
      await conversationsStore.sendMessage(conversation.id, {
        contentMd: content,
        providerProfileId:
          providerOverrideId && providerOverrideId !== bot.defaultProviderProfileId
            ? providerOverrideId
            : undefined,
        mode,
      });
      composerText = '';
    } catch (err) {
      sendError = err instanceof Error ? err.message : 'Failed to send message';
    } finally {
      sending = false;
    }
  }

  function handleKeydown(e: KeyboardEvent): void {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSend('queue');
    }
  }

  async function handleCancelTurn(): Promise<void> {
    if (!conversation || !activeTurn || cancelling) return;
    cancelling = true;
    sendError = null;
    try {
      await conversationsStore.cancelTurn(conversation.id, activeTurn.turnId);
    } catch (err) {
      sendError = err instanceof Error ? err.message : 'Failed to stop turn';
    } finally {
      cancelling = false;
    }
  }
</script>

<div class="relative flex h-full min-h-0 min-w-0 flex-col bg-base-100">
  <header class="flex min-h-13 min-w-0 shrink-0 flex-wrap items-center justify-between gap-2 px-6 py-2">
    <div class="flex min-w-0 items-center gap-2.5">
      <div
        class="flex h-7 w-7 shrink-0 items-center justify-center rounded-xl bg-base-200 text-[15px]"
      >
        {bot.avatar.kind === 'emoji' ? bot.avatar.value : '🤖'}
      </div>
      <span class="min-w-[80px] shrink-0 text-[14px] font-semibold tracking-tight text-base-content">
        {bot.name}
      </span>
      <span class="font-mono-tabular hidden shrink-0 text-[12px] text-base-content/45 md:inline">
        @{bot.slug}
      </span>

      {#if botStatus === 'thinking'}
        <Badge tone="accent">Thinking</Badge>
      {:else if botStatus === 'waiting_approval'}
        <Badge tone="warn">Waiting Approval</Badge>
      {:else if botStatus === 'error'}
        <Badge tone="err">Error</Badge>
      {/if}
    </div>

    <div class="flex min-w-0 shrink-0 items-center gap-2">
      {#if defaultProfile}
        <Badge tone="neutral" class="max-w-[160px] truncate">{defaultProfile.name}</Badge>
      {/if}
    </div>
  </header>

  <div
    bind:this={scrollContainer}
    onscroll={handleScroll}
    class="min-h-0 flex-1 overflow-y-auto px-4 pt-2 pb-6 sm:px-6"
  >
    <div class="mx-auto max-w-3xl">
      {#if isLoading && messages.length === 0}
        <div class="flex items-center justify-center py-16 text-[13px] text-base-content/50">
          <span class="loading loading-spinner loading-sm mr-2 text-primary"></span>
          Loading conversation...
        </div>
      {:else if messages.length === 0}
        <div class="flex flex-col items-center justify-center py-20 text-center">
          <div
            class="flex h-14 w-14 items-center justify-center rounded-3xl bg-base-200 text-[28px] ring-1 ring-base-content/6"
          >
            {bot.avatar.kind === 'emoji' ? bot.avatar.value : '🤖'}
          </div>
          <h2 class="mt-4 text-[18px] font-semibold tracking-tight text-base-content">
            {bot.name}
          </h2>
          <p class="mt-1.5 max-w-md text-[13px] leading-relaxed text-base-content/55">
            Direct Chat with <span class="font-mono-tabular text-base-content/75">@{bot.slug}</span>.
            Ask a question or kick off a task below.
          </p>
        </div>
      {:else}
        {#each messages as message, idx (message.id)}
          {@const attachedApprovals = conversationApprovals.filter(
            (a) => a.messageId === message.id,
          )}
          <TimelineEntry
            {message}
            approvals={attachedApprovals}
            isLast={idx === messages.length - 1 && unattachedApprovals.length === 0}
          />
        {/each}
      {/if}

      {#if unattachedApprovals.length > 0}
        <div class="space-y-3 py-3">
          {#each unattachedApprovals as approval (approval.id)}
            <ApprovalCard {approval} inline={true} />
          {/each}
        </div>
      {/if}
    </div>
  </div>

  {#if !pinnedToBottom && messages.length > 0}
    <div class="pointer-events-none absolute inset-x-0 bottom-36 z-10 flex justify-center">
      <button
        type="button"
        onclick={scrollToBottom}
        class="btn btn-soft btn-xs pointer-events-auto rounded-full gap-1 px-3 shadow-md ring-1 ring-base-content/10"
      >
        <ArrowDown class="h-3 w-3" />
        Jump to latest
      </button>
    </div>
  {/if}

  <!-- Floating Antigravity-style composer -->
  <div class="shrink-0 px-4 pt-1 pb-5 sm:px-6">
    <div class="mx-auto w-full max-w-3xl">
      {#if sendError}
        <div class="mb-2 px-2 text-[12px] text-error">
          {sendError}
        </div>
      {/if}

      <div
        class="overflow-hidden rounded-3xl bg-base-200/90 px-4 pt-3.5 pb-2.5 shadow-lg ring-1 ring-base-content/10 transition-all focus-within:ring-primary/50"
      >
        <textarea
          rows="2"
          bind:value={composerText}
          onkeydown={handleKeydown}
          placeholder={`Ask @${bot.slug} anything...`}
          disabled={!conversation}
          aria-label={`Message @${bot.slug}`}
          class="w-full resize-none bg-transparent text-[14px] leading-relaxed text-base-content placeholder:text-base-content/40 focus:outline-none"
        ></textarea>

        <div class="mt-2 flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div class="flex min-w-0 flex-1 items-center gap-2">
            <select
              bind:value={providerOverrideId}
              class="select select-ghost select-xs min-w-0 max-w-[180px] truncate rounded-full bg-base-300/65 px-3 text-[11px] font-medium text-base-content/75 focus:outline-none"
              aria-label="Provider Profile"
            >
              {#each workspaceStore.profiles as profile (profile.id)}
                <option value={profile.id}>{profile.name}</option>
              {/each}
            </select>
            <span class="hidden truncate text-[11px] text-base-content/35 lg:inline">
              Enter to send · Shift+Enter newline
            </span>
          </div>

          <div class="flex shrink-0 items-center gap-1.5">
            {#if activeTurn && composerText.trim()}
              <button
                type="button"
                disabled={sending}
                onclick={() => handleSend('steer')}
                class="btn btn-soft btn-xs rounded-full px-3 font-medium"
                title="Interrupt current turn and steer with this message"
              >
                Steer
              </button>
            {/if}

            {#if activeTurn}
              <button
                type="button"
                disabled={cancelling}
                onclick={handleCancelTurn}
                class="btn btn-soft btn-error btn-sm btn-circle"
                title="Stop current turn"
                aria-label="Stop current turn"
              >
                <Square class="h-3.5 w-3.5 fill-current" />
              </button>
            {/if}

            <button
              type="button"
              disabled={!composerText.trim() || sending || !conversation}
              onclick={() => handleSend('queue')}
              class="btn btn-primary btn-sm btn-circle"
              title={activeTurn ? 'Queue message for next turn' : 'Send message'}
              aria-label={activeTurn ? 'Queue message' : 'Send message'}
            >
              {#if sending}
                <span class="loading loading-spinner loading-xs"></span>
              {:else}
                <ArrowUp class="h-4 w-4" />
              {/if}
            </button>
          </div>
        </div>
      </div>
    </div>
  </div>
</div>
