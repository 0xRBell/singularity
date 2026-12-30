<script lang="ts">
  import type { MessageBlock } from '@singularity/contracts';
  import { ArrowUpRight, ChevronDown, ChevronRight, Wrench } from '@lucide/svelte';
  import { approvalsStore } from '$lib/stores/approvals.svelte';
  import { conversationsStore } from '$lib/stores/conversations.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import ApprovalCard from '$lib/components/approvals/ApprovalCard.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';
  import BotAvatar from '$lib/components/ui/BotAvatar.svelte';
  import WorkingIndicator from '$lib/components/ui/WorkingIndicator.svelte';
  import MarkdownContent from './MarkdownContent.svelte';

  type DelegationBlock = Extract<MessageBlock, { kind: 'delegation' }>;

  interface Props {
    delegation: DelegationBlock;
  }

  let { delegation }: Props = $props();
  let expanded = $state(false);
  let openingChat = $state(false);

  let targetBot = $derived(
    workspaceStore.bots.find(
      (b) => b.id === delegation.targetBotId || b.slug === delegation.targetBotSlug,
    ),
  );

  let canOpenChat = $derived(
    Boolean(targetBot) ||
      Boolean(
        delegation.targetConversationId &&
        conversationsStore.findById(delegation.targetConversationId),
      ),
  );

  let pendingApprovals = $derived(
    delegation.targetMessageId
      ? approvalsStore.approvals.filter(
          (a) => a.messageId === delegation.targetMessageId && a.status === 'pending',
        )
      : [],
  );

  let statusTone = $derived<'accent' | 'ok' | 'warn' | 'err'>(
    pendingApprovals.length > 0 && delegation.status === 'running'
      ? 'warn'
      : delegation.status === 'completed'
        ? 'ok'
        : delegation.status === 'failed'
          ? 'err'
          : 'accent',
  );

  let statusLabel = $derived(
    pendingApprovals.length > 0 && delegation.status === 'running'
      ? 'Waiting Approval'
      : delegation.status === 'running'
        ? 'Running'
        : delegation.status === 'completed'
          ? 'Completed'
          : 'Failed',
  );

  async function openDelegatedChat(): Promise<void> {
    if (openingChat) return;
    openingChat = true;
    try {
      let conversationId: string | null = null;
      if (targetBot) {
        const conv = await conversationsStore.openDirectChatForBot(targetBot);
        conversationId = conv.id;
        uiStore.selectBotChat(targetBot.id, conv.id);
      } else if (delegation.targetConversationId) {
        const existing = conversationsStore.findById(delegation.targetConversationId);
        if (existing) {
          conversationId = existing.id;
          await conversationsStore.openConversation(existing.id);
          uiStore.selectBotChat(
            existing.defaultResponderBotId ?? delegation.targetBotId,
            existing.id,
          );
        }
      }

      if (conversationId && delegation.targetMessageId) {
        const loaded = await conversationsStore.ensureMessageLoaded(
          conversationId,
          delegation.targetMessageId,
        );
        if (loaded) {
          uiStore.highlightMessage(delegation.targetMessageId);
        }
      }
    } finally {
      openingChat = false;
    }
  }
</script>

<div class="my-2.5 overflow-hidden rounded-2xl border border-base-content/8 bg-base-200/80">
  <div class="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5">
    <button
      type="button"
      aria-expanded={expanded}
      onclick={() => (expanded = !expanded)}
      class="flex min-w-0 flex-1 items-center gap-2.5 rounded-xl py-0.5 text-left transition-colors hover:text-base-content"
    >
      {#if expanded}
        <ChevronDown class="h-3.5 w-3.5 shrink-0 text-base-content/50" />
      {:else}
        <ChevronRight class="h-3.5 w-3.5 shrink-0 text-base-content/50" />
      {/if}

      <BotAvatar
        avatar={targetBot?.avatar}
        name={targetBot?.name ?? delegation.targetBotSlug}
        seed={targetBot?.id ?? delegation.targetBotId}
        working={delegation.status === 'running'}
        size="sm"
        showStatusBadge={false}
      />

      <div class="min-w-0 flex-1">
        <div class="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[12px]">
          <span class="font-medium text-base-content/60">Delegated to</span>
          <span class="font-mono-tabular truncate font-semibold text-base-content">
            @{delegation.targetBotSlug}
          </span>
        </div>
        <div class="truncate text-[12px] text-base-content/65">
          {delegation.task}
        </div>
      </div>
    </button>

    <div class="flex max-w-full flex-wrap items-center gap-2">
      {#if canOpenChat}
        <button
          type="button"
          disabled={openingChat}
          onclick={openDelegatedChat}
          class="btn btn-ghost btn-xs whitespace-nowrap rounded-full gap-1 px-2 text-[11px] font-medium text-base-content/65 hover:bg-base-300/60 hover:text-base-content"
          title="Open @{delegation.targetBotSlug}'s Direct Chat"
        >
          <span>Open chat</span>
          <ArrowUpRight class="h-3 w-3 shrink-0" />
        </button>
      {/if}

      <Badge tone={statusTone}>
        {#if delegation.status === 'running' && pendingApprovals.length === 0}
          <WorkingIndicator phase="working" variant="dot" size="xs" />
        {/if}
        {statusLabel}
      </Badge>
    </div>
  </div>

  {#if pendingApprovals.length > 0}
    <div class="border-t border-base-content/6 bg-base-100/55 px-3.5 pb-3.5">
      {#each pendingApprovals as approval (approval.id)}
        <ApprovalCard {approval} inline={true} />
      {/each}
    </div>
  {/if}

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
        <div class="mt-3">
          <WorkingIndicator
            phase="working"
            label={`Waiting for @${delegation.targetBotSlug}…`}
            variant="inline"
            size="sm"
          />
        </div>
      {/if}
    </div>
  {/if}
</div>
