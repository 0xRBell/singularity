<script lang="ts">
  import type { Bot, Conversation } from '@singularity/contracts';
  import { daemonClient } from '$lib/api/client';
  import {
    canSendComposerPayload,
    composerAttachmentIds,
    revokeComposerAttachmentPreviews,
    validateComposerFiles,
    type ComposerAttachmentChip,
  } from '$lib/attachments';
  import {
    AlertTriangle,
    ArrowUp,
    Clock,
    Code2,
    GitBranch,
    MessageSquare,
    Square,
    X,
    Zap,
  } from '@lucide/svelte';
  import { toComposerSkillCandidates } from '$lib/composer';
  import { extractPromptHistory } from '$lib/prompt-history';
  import { approvalsStore } from '$lib/stores/approvals.svelte';
  import { codeSessionsStore } from '$lib/stores/code-sessions.svelte';
  import { conversationsStore } from '$lib/stores/conversations.svelte';
  import { pluginsStore } from '$lib/stores/plugins.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import ApprovalCard from '$lib/components/approvals/ApprovalCard.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import ChecklistStrip from '$lib/components/chat/ChecklistStrip.svelte';
  import Composer from '$lib/components/chat/Composer.svelte';
  import ComposerAttachmentStrip from '$lib/components/chat/ComposerAttachmentStrip.svelte';
  import ConversationSessionsChip from '$lib/components/chat/ConversationSessionsChip.svelte';
  import MarkdownContent from '$lib/components/chat/MarkdownContent.svelte';
  import ModelPicker, { type ModelSelectionValue } from '$lib/components/chat/ModelPicker.svelte';
  import TimelineEntry from '$lib/components/chat/TimelineEntry.svelte';

  interface Props {
    thread: Conversation;
    active?: boolean;
  }

  let { thread, active = true }: Props = $props();

  let composerText = $state('');
  let attachmentChips = $state<ComposerAttachmentChip[]>([]);
  let attachmentError = $state<string | null>(null);
  let sending = $state(false);
  let busyCycleBotId = $state<string | null>(null);
  let sendError = $state<string | null>(null);
  let pinnedToBottom = $state(true);
  let scrollEl = $state<HTMLDivElement | null>(null);
  let composerRef = $state<{ resetAfterSend: () => void } | null>(null);
  let lastThreadId = '';
  let savedScrollTop = 0;
  let wasActive = true;

  let messages = $derived(conversationsStore.messagesByConversation[thread.id] ?? []);
  let promptHistory = $derived(extractPromptHistory(messages));
  let activeTurns = $derived(conversationsStore.getActiveTurns(thread.id));
  let activeTurn = $derived(activeTurns[activeTurns.length - 1]);
  let queuedTurns = $derived(conversationsStore.getQueuedTurns(thread.id));
  let pausedTraces = $derived(conversationsStore.getPausedTraces(thread.id));
  let pausedBotCycles = $derived(conversationsStore.getPausedBotCycles(thread.id));
  let referencedCodeSessionIds = $derived(uiStore.getReferencedCodeSessionIds(thread.id));
  let threadApprovals = $derived(approvalsStore.pendingForConversation(thread.id));
  let messageIds = $derived(new Set(messages.map((m) => m.id)));
  let unattachedApprovals = $derived(
    threadApprovals.filter((a) => !a.messageId || !messageIds.has(a.messageId)),
  );

  let parentConversation = $derived(
    thread.parentConversationId
      ? (conversationsStore.findById(thread.parentConversationId) ?? null)
      : null,
  );
  let threadDirectChatBotId = $derived(
    parentConversation?.kind === 'direct_chat'
      ? (parentConversation.defaultResponderBotId ?? null)
      : null,
  );

  let parentMessage = $derived.by(() => {
    if (!thread.parentConversationId || !thread.parentMessageId) return null;
    const parentMsgs = conversationsStore.messagesByConversation[thread.parentConversationId] ?? [];
    return parentMsgs.find((m) => m.id === thread.parentMessageId) ?? null;
  });

  let parentIsChannel = $derived(
    Boolean(
      thread.parentConversationId &&
      conversationsStore.conversations.find((c) => c.id === thread.parentConversationId)?.kind ===
        'channel',
    ),
  );

  // Member Bots scoped to this Thread (falling back to parent conversation members, then workspace)
  let threadMemberBots = $derived.by((): Bot[] => {
    const direct = conversationsStore.membersByConversation[thread.id] ?? [];
    const parent = thread.parentConversationId
      ? (conversationsStore.membersByConversation[thread.parentConversationId] ?? [])
      : [];
    const source = direct.length > 0 ? direct : parent;
    const botIds = new Set(source.filter((m) => m.actorKind === 'bot').map((m) => m.actorId));
    const filtered = workspaceStore.bots.filter((b) => botIds.has(b.id));
    return filtered.length > 0 ? filtered : workspaceStore.bots;
  });

  // Explicit responder indicator per designs/archive/02-bots-collaboration-and-filesystem.md Section 2
  let expectedResponderBot = $derived.by(() => {
    const lastBotMsg = [...messages].reverse().find((m) => m.actor.kind === 'bot');
    if (lastBotMsg) {
      return workspaceStore.bots.find((b) => b.id === lastBotMsg.actor.id) ?? null;
    }
    if (thread.defaultResponderBotId) {
      return workspaceStore.bots.find((b) => b.id === thread.defaultResponderBotId) ?? null;
    }
    if (parentMessage && parentMessage.actor.kind === 'bot') {
      return workspaceStore.bots.find((b) => b.id === parentMessage.actor.id) ?? null;
    }
    return null;
  });

  let availableSkills = $derived(
    toComposerSkillCandidates(
      expectedResponderBot
        ? pluginsStore.getSkillsForBot(expectedResponderBot.id)
        : pluginsStore.skills,
      expectedResponderBot,
    ),
  );

  let selectedProfileId = $derived(thread.selectedProviderProfileId ?? '');
  let selectedModelId = $derived(thread.selectedModelId ?? null);
  let selectedReasoningLevel = $derived(thread.selectedReasoningLevel ?? null);

  let stagedCodeSessions = $derived(
    referencedCodeSessionIds
      .map((id) => codeSessionsStore.sessions.find((s) => s.id === id))
      .filter((s): s is NonNullable<typeof s> => Boolean(s)),
  );

  function toggleCodeSessionRef(sessionId: string): void {
    uiStore.toggleReferencedCodeSession(thread.id, sessionId);
  }

  // Reset local state when switching between Threads
  $effect(() => {
    const id = thread.id;
    if (id !== lastThreadId) {
      lastThreadId = id;
      composerText = '';
      revokeComposerAttachmentPreviews(attachmentChips);
      attachmentChips = [];
      attachmentError = null;
      sendError = null;
      pinnedToBottom = true;
      void conversationsStore.loadBotCycles(id).catch(() => {});
    }
  });

  $effect(() => {
    if (expectedResponderBot && !pluginsStore.skillsByBot[expectedResponderBot.id]) {
      void pluginsStore.refreshSkills(expectedResponderBot.id).catch(() => {});
    }
  });

  $effect(() => {
    const targetId = uiStore.highlightedMessageId;
    const len = messages.length;
    void len;
    if (!active || !targetId || !scrollEl) return;
    if (!messages.some((m) => m.id === targetId)) return;
    pinnedToBottom = false;
    queueMicrotask(() => {
      const el = scrollEl?.querySelector(`[data-message-id="${CSS.escape(targetId)}"]`);
      if (el instanceof HTMLElement) {
        el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
    });
  });

  $effect(() => {
    const len = messages.length;
    const lastLen = len > 0 ? (messages[len - 1]?.contentMd.length ?? 0) : 0;
    const approvalLen = unattachedApprovals.length;
    void len;
    void lastLen;
    void approvalLen;
    if (!active) return;
    if (scrollEl && pinnedToBottom) {
      scrollEl.scrollTop = scrollEl.scrollHeight;
    }
  });

  $effect(() => {
    const isActive = active;
    if (!scrollEl) {
      wasActive = isActive;
      return;
    }
    if (wasActive && !isActive) {
      savedScrollTop = scrollEl.scrollTop;
    } else if (!wasActive && isActive) {
      const top = pinnedToBottom ? scrollEl.scrollHeight : savedScrollTop;
      queueMicrotask(() => {
        if (scrollEl) scrollEl.scrollTop = top;
      });
    }
    wasActive = isActive;
  });

  function handleScroll(): void {
    if (!scrollEl) return;
    const distanceFromBottom = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight;
    pinnedToBottom = distanceFromBottom <= 40;
  }

  function handleModelSelectionChange(next: ModelSelectionValue): void {
    void conversationsStore.setModelSelection(thread.id, next).catch((err) => {
      uiStore.globalError = err instanceof Error ? err.message : 'Failed to save model selection';
    });
  }

  async function uploadComposerFiles(files: File[]): Promise<void> {
    const { accepted, error } = validateComposerFiles(attachmentChips, files);
    attachmentError = error;
    for (const file of accepted) {
      const localId = `chip_${crypto.randomUUID()}`;
      const previewUrl = file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined;
      attachmentChips = [...attachmentChips, { localId, file, status: 'uploading', previewUrl }];
      try {
        const attachment = await daemonClient.uploadAttachment(thread.id, file);
        attachmentChips = attachmentChips.map((chip) =>
          chip.localId === localId ? { ...chip, status: 'ready', attachment } : chip,
        );
      } catch (err) {
        attachmentChips = attachmentChips.map((chip) =>
          chip.localId === localId
            ? {
                ...chip,
                status: 'failed',
                error: err instanceof Error ? err.message : 'Upload failed',
              }
            : chip,
        );
      }
    }
  }

  async function retryComposerAttachment(localId: string): Promise<void> {
    const chip = attachmentChips.find((item) => item.localId === localId);
    if (!chip) return;
    attachmentChips = attachmentChips.map((item) =>
      item.localId === localId ? { ...item, status: 'uploading', error: undefined } : item,
    );
    try {
      const attachment = await daemonClient.uploadAttachment(thread.id, chip.file);
      attachmentChips = attachmentChips.map((item) =>
        item.localId === localId ? { ...item, status: 'ready', attachment } : item,
      );
    } catch (err) {
      attachmentChips = attachmentChips.map((item) =>
        item.localId === localId
          ? {
              ...item,
              status: 'failed',
              error: err instanceof Error ? err.message : 'Upload failed',
            }
          : item,
      );
    }
  }

  async function dismissComposerAttachment(localId: string): Promise<void> {
    const chip = attachmentChips.find((item) => item.localId === localId);
    if (!chip) return;
    if (chip.attachment) {
      await daemonClient
        .deleteStagedAttachment(thread.id, chip.attachment.id)
        .catch(() => undefined);
    }
    if (chip.previewUrl) URL.revokeObjectURL(chip.previewUrl);
    attachmentChips = attachmentChips.filter((item) => item.localId !== localId);
  }

  async function handleSend(mode: 'queue' | 'steer' = 'queue'): Promise<void> {
    const content = composerText.trim();
    const attachmentIds = composerAttachmentIds(attachmentChips);
    if (!canSendComposerPayload(composerText, attachmentChips) || sending) return;
    sending = true;
    sendError = null;
    pinnedToBottom = true;
    try {
      await conversationsStore.sendMessage(thread.id, {
        contentMd: content,
        attachmentIds,
        ...(selectedProfileId ? { providerProfileId: selectedProfileId } : {}),
        ...(selectedModelId ? { model: selectedModelId } : {}),
        ...(selectedReasoningLevel ? { reasoningLevel: selectedReasoningLevel } : {}),
        ...(referencedCodeSessionIds.length > 0 ? { referencedCodeSessionIds } : {}),
        mode,
      });
      composerRef?.resetAfterSend();
      revokeComposerAttachmentPreviews(attachmentChips);
      attachmentChips = [];
      attachmentError = null;
      uiStore.clearReferencedCodeSessions(thread.id);
    } catch (err) {
      sendError = err instanceof Error ? err.message : 'Failed to send Thread reply';
    } finally {
      sending = false;
    }
  }

  async function handleCancelAllActive(): Promise<void> {
    sendError = null;
    try {
      await Promise.all(activeTurns.map((t) => conversationsStore.cancelTurn(thread.id, t.turnId)));
    } catch (err) {
      sendError = err instanceof Error ? err.message : 'Failed to stop Thread turn';
    }
  }

  async function handleSteerQueued(turnId: string): Promise<void> {
    sendError = null;
    try {
      await conversationsStore.steerTurn(thread.id, turnId);
    } catch (err) {
      sendError = err instanceof Error ? err.message : 'Failed to steer queued turn';
    }
  }

  async function handleContinueTrace(traceId: string): Promise<void> {
    sendError = null;
    try {
      await conversationsStore.continueTrace(thread.id, traceId);
    } catch (err) {
      sendError = err instanceof Error ? err.message : 'Failed to continue autonomous chain';
    }
  }

  async function handleStopTrace(traceId: string): Promise<void> {
    sendError = null;
    try {
      await conversationsStore.stopTrace(thread.id, traceId);
    } catch (err) {
      sendError = err instanceof Error ? err.message : 'Failed to stop paused trace';
    }
  }

  async function handleContinueBotCycle(botId: string): Promise<void> {
    if (busyCycleBotId) return;
    busyCycleBotId = botId;
    sendError = null;
    try {
      await conversationsStore.continueBotCycle(thread.id, botId);
    } catch (err) {
      sendError = err instanceof Error ? err.message : 'Failed to continue autonomous cycles';
    } finally {
      busyCycleBotId = null;
    }
  }

  async function handleDismissBotCycle(botId: string): Promise<void> {
    if (busyCycleBotId) return;
    busyCycleBotId = botId;
    sendError = null;
    try {
      await conversationsStore.dismissBotCycle(thread.id, botId);
    } catch (err) {
      sendError = err instanceof Error ? err.message : 'Failed to dismiss paused cycles';
    } finally {
      busyCycleBotId = null;
    }
  }

  function botSlugById(id: string): string {
    return workspaceStore.bots.find((b) => b.id === id)?.slug ?? id;
  }

  let hopIncrement = $derived(workspaceStore.workspace?.maxAutonomousHops ?? 6);
  let cycleLimitIncrement = $derived(
    workspaceStore.settings?.botAutonomousCycleLimit ??
      workspaceStore.workspace?.settings.botAutonomousCycleLimit ??
      6,
  );
</script>

<div class="flex min-h-0 flex-1 flex-col">
  <div class="flex items-center justify-between gap-2 pb-2">
    <div class="flex min-w-0 items-center gap-1.5">
      <MessageSquare class="h-3.5 w-3.5 shrink-0 text-primary" />
      <span class="truncate text-[13px] font-semibold text-base-content">{thread.title}</span>
    </div>
    <div class="flex shrink-0 items-center gap-1.5">
      <ConversationSessionsChip
        conversation={thread}
        directChatBotId={threadDirectChatBotId}
        parentConversationKind={parentConversation?.kind ?? null}
        variant="thread"
      />
      <button
        type="button"
        onclick={() => uiStore.closeThread(thread.id)}
        class="btn btn-ghost btn-xs btn-circle text-base-content/50 hover:text-base-content"
        title="Close Thread"
        aria-label="Close Thread"
      >
        <X class="h-3.5 w-3.5" />
      </button>
    </div>
  </div>

  {#if parentMessage}
    <div class="mb-2.5 rounded-xl bg-base-100/80 p-2.5 text-[11px] ring-1 ring-base-content/6">
      <div class="font-medium text-base-content/50">Parent message</div>
      <div class="mt-1 max-h-20 overflow-hidden [&>div]:space-y-1 [&>div]:text-[11px]">
        <MarkdownContent content={parentMessage.contentMd} />
      </div>
    </div>
  {/if}

  <div bind:this={scrollEl} onscroll={handleScroll} class="min-h-0 flex-1 overflow-y-auto pr-1">
    {#if messages.length === 0}
      <div class="py-8 text-center text-[12px] text-base-content/50">
        Start a focused Thread conversation below.
      </div>
    {:else}
      <div class="space-y-1">
        {#each messages as message, idx (message.id)}
          <TimelineEntry
            {message}
            approvals={threadApprovals.filter((a) => a.messageId === message.id)}
            compact={true}
            isLast={idx === messages.length - 1 && unattachedApprovals.length === 0}
          />
        {/each}
      </div>
    {/if}

    {#if unattachedApprovals.length > 0}
      <div class="space-y-2 py-2">
        {#each unattachedApprovals as approval (approval.id)}
          <ApprovalCard {approval} inline={true} />
        {/each}
      </div>
    {/if}

    {#if pausedBotCycles.length > 0}
      <div class="my-2 space-y-2">
        {#each pausedBotCycles as cycle (`${cycle.conversationId}:${cycle.botId}`)}
          <div class="rounded-xl bg-warning/12 p-2.5 text-[11px] ring-1 ring-warning/30">
            <div class="flex items-start gap-1.5 text-base-content/85">
              <AlertTriangle class="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" />
              <span>
                Cycle limit ({cycle.cycleCount}/{cycle.cycleLimit}) reached for @{cycle.botSlug}
              </span>
            </div>
            <div class="mt-2 flex gap-1.5">
              <Button
                variant="primary"
                size="xs"
                disabled={busyCycleBotId === cycle.botId}
                onclick={() => void handleContinueBotCycle(cycle.botId)}
              >
                Continue (+{cycleLimitIncrement})
              </Button>
              <Button
                variant="ghost"
                size="xs"
                disabled={busyCycleBotId === cycle.botId}
                onclick={() => void handleDismissBotCycle(cycle.botId)}
              >
                Dismiss
              </Button>
            </div>
          </div>
        {/each}
      </div>
    {/if}

    {#if pausedTraces.length > 0}
      <div class="my-2 space-y-2">
        {#each pausedTraces as trace (`${trace.traceId}:${trace.fromBotId}:${trace.targetBotId}`)}
          <div class="rounded-xl bg-warning/12 p-2.5 text-[11px] ring-1 ring-warning/30">
            <div class="flex items-start gap-1.5 text-base-content/85">
              <AlertTriangle class="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" />
              <span>
                Hop limit ({trace.maxHops}) reached: @{trace.fromBotSlug} → @{trace.targetBotSlug}
              </span>
            </div>
            <div class="mt-2 flex gap-1.5">
              <Button
                variant="primary"
                size="xs"
                onclick={() => handleContinueTrace(trace.traceId)}
              >
                Continue (+{hopIncrement})
              </Button>
              <Button variant="ghost" size="xs" onclick={() => handleStopTrace(trace.traceId)}>
                Stop
              </Button>
            </div>
          </div>
        {/each}
      </div>
    {/if}
  </div>

  <div class="mt-2 shrink-0 pt-2">
    <ChecklistStrip
      checklist={thread.checklist}
      isRunning={Boolean(activeTurn)}
      compact={true}
      showActorAttribution={parentIsChannel}
      resetKey={thread.id}
      onDismiss={() => conversationsStore.dismissChecklist(thread.id)}
    />

    {#if queuedTurns.length > 0}
      <div
        class="mb-2 space-y-1 rounded-xl bg-base-100/80 p-2 text-[11px] ring-1 ring-base-content/8"
      >
        <div class="flex items-center gap-1 text-base-content/55">
          <Clock class="h-3 w-3" />
          <span>Queued ({queuedTurns.length})</span>
        </div>
        {#each queuedTurns as q (q.turnId)}
          <div class="flex items-center justify-between gap-1.5">
            <span class="truncate text-base-content/75">
              <span class="font-mono-tabular text-primary">@{botSlugById(q.botId)}</span>
              {q.promptPreview}
            </span>
            <button
              type="button"
              onclick={() => handleSteerQueued(q.turnId)}
              class="btn btn-soft btn-primary btn-xs rounded-full px-2 text-[10px]"
            >
              <Zap class="h-2.5 w-2.5" />
              Steer
            </button>
          </div>
        {/each}
      </div>
    {/if}

    {#if sendError}
      <div class="mb-1.5 text-[11px] text-error">{sendError}</div>
    {/if}

    <div class="mb-1 px-1 text-[11px] text-base-content/45">
      {#if expectedResponderBot}
        Will reply: <span class="font-mono-tabular text-base-content/75">
          @{expectedResponderBot.slug}
        </span> (or @mention)
      {:else}
        Mention <span class="font-mono-tabular text-base-content/75">@botname</span> to wake a Bot
      {/if}
    </div>

    <Composer
      bind:this={composerRef}
      bind:value={composerText}
      variant="compact"
      skills={availableSkills}
      mentionBots={threadMemberBots}
      highlightBots={workspaceStore.bots}
      allowAllMention={threadMemberBots.length > 1}
      allMentionLabel="All Thread Bots"
      allMentionDescription={`Wake all ${threadMemberBots.length} Bots in this Thread`}
      mentionLimit={6}
      {promptHistory}
      resetKey={thread.id}
      placeholder="Reply in Thread..."
      ariaLabel="Reply in Thread"
      showMentionTrigger={true}
      showCodeSessionRefTrigger={true}
      {referencedCodeSessionIds}
      onToggleCodeSessionRef={toggleCodeSessionRef}
      attachmentsEnabled={true}
      onAttachFiles={(files) => void uploadComposerFiles(files)}
      onSend={() => void handleSend('queue')}
    >
      {#snippet attachmentStrip()}
        <ComposerAttachmentStrip
          chips={attachmentChips}
          error={attachmentError}
          compact={true}
          onRetry={(id) => void retryComposerAttachment(id)}
          onDismiss={(id) => void dismissComposerAttachment(id)}
          onDismissError={() => (attachmentError = null)}
        />
      {/snippet}
      {#snippet header()}
        {#if stagedCodeSessions.length > 0}
          <div class="mb-2 flex flex-wrap items-center gap-1">
            {#each stagedCodeSessions as cs (cs.id)}
              {@const branch = cs.mounts[0]?.worktree.branch}
              <span
                class="inline-flex max-w-full items-center gap-1 rounded-lg border border-primary/25 bg-primary/10 px-2 py-0.5 text-[10.5px] text-base-content/90"
              >
                <Code2 class="h-2.5 w-2.5 shrink-0 text-primary" />
                <span class="max-w-[140px] truncate font-medium">{cs.title}</span>
                {#if branch}
                  <span
                    class="font-mono-tabular inline-flex items-center gap-0.5 truncate text-[9.5px] text-base-content/55"
                  >
                    <GitBranch class="h-2 w-2 shrink-0" />
                    <span class="max-w-[80px] truncate">{branch}</span>
                  </span>
                {/if}
                <button
                  type="button"
                  onclick={() => toggleCodeSessionRef(cs.id)}
                  class="ml-0.5 flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full text-base-content/50 transition-colors hover:bg-base-300/80 hover:text-base-content"
                  aria-label="Remove {cs.title}"
                >
                  <X class="h-2.5 w-2.5" />
                </button>
              </span>
            {/each}
          </div>
        {/if}
      {/snippet}

      {#snippet toolbarRight()}
        <div class="min-w-0 shrink">
          <ModelPicker
            {selectedProfileId}
            {selectedModelId}
            {selectedReasoningLevel}
            allowBotDefault={true}
            fallbackProfileId={expectedResponderBot?.defaultProviderProfileId ?? ''}
            fallbackModelId={expectedResponderBot?.defaultModel ?? null}
            fallbackReasoningLevel={expectedResponderBot?.defaultReasoningLevel ?? null}
            compact={true}
            minimal={true}
            align="right"
            onChange={handleModelSelectionChange}
          />
        </div>
        {#if activeTurn}
          <button
            type="button"
            onclick={handleCancelAllActive}
            class="btn btn-soft btn-error btn-xs btn-circle shrink-0"
            title="Stop active Thread turn(s)"
            aria-label="Stop active Thread turn"
          >
            <Square class="h-3 w-3 fill-current" />
          </button>
        {/if}
        <button
          type="button"
          disabled={sending || !canSendComposerPayload(composerText, attachmentChips)}
          onclick={() => handleSend('queue')}
          class="btn btn-primary btn-xs btn-circle shrink-0"
          aria-label="Send Thread reply"
        >
          <ArrowUp class="h-3.5 w-3.5" />
        </button>
      {/snippet}
    </Composer>
  </div>
</div>
