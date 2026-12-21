<script lang="ts">
  import { tick } from 'svelte';
  import type { Bot, Conversation } from '@singularity/contracts';
  import { AlertTriangle, ArrowUp, Clock, Code2, GitBranch, MessageSquare, Square, X, Zap } from '@lucide/svelte';
  import { applyMentionSelection, findMentionTrigger } from '$lib/mentions';
  import {
    createPromptHistoryState,
    extractPromptHistory,
    stepPromptHistory,
  } from '$lib/prompt-history';
  import { approvalsStore } from '$lib/stores/approvals.svelte';
  import { codeSessionsStore } from '$lib/stores/code-sessions.svelte';
  import { conversationsStore } from '$lib/stores/conversations.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import ApprovalCard from '$lib/components/approvals/ApprovalCard.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import CodeSessionRefPicker from '$lib/components/chat/CodeSessionRefPicker.svelte';
  import MarkdownContent from '$lib/components/chat/MarkdownContent.svelte';
  import MentionAutocomplete, { type MentionCandidate } from '$lib/components/chat/MentionAutocomplete.svelte';
  import ModelPicker, { type ModelSelectionValue } from '$lib/components/chat/ModelPicker.svelte';
  import TimelineEntry from '$lib/components/chat/TimelineEntry.svelte';

  interface Props {
    thread: Conversation;
  }

  let { thread }: Props = $props();

  let composerText = $state('');
  let referencedCodeSessionIds = $state<string[]>([]);
  let cursorPos = $state(0);
  let promptHistoryState = $state(createPromptHistoryState());
  let sending = $state(false);
  let sendError = $state<string | null>(null);
  let mentionIndex = $state(0);
  let pinnedToBottom = $state(true);
  let scrollEl = $state<HTMLDivElement | null>(null);
  let textareaEl = $state<HTMLTextAreaElement | null>(null);
  let lastThreadId = '';

  let messages = $derived(conversationsStore.messagesByConversation[thread.id] ?? []);
  let promptHistory = $derived(extractPromptHistory(messages));
  let activeTurns = $derived(conversationsStore.getActiveTurns(thread.id));
  let activeTurn = $derived(activeTurns[activeTurns.length - 1]);
  let queuedTurns = $derived(conversationsStore.getQueuedTurns(thread.id));
  let pausedTraces = $derived(conversationsStore.getPausedTraces(thread.id));
  let threadApprovals = $derived(approvalsStore.pendingForConversation(thread.id));
  let messageIds = $derived(new Set(messages.map((m) => m.id)));
  let unattachedApprovals = $derived(
    threadApprovals.filter((a) => !a.messageId || !messageIds.has(a.messageId)),
  );

  let parentMessage = $derived.by(() => {
    if (!thread.parentConversationId || !thread.parentMessageId) return null;
    const parentMsgs =
      conversationsStore.messagesByConversation[thread.parentConversationId] ?? [];
    return parentMsgs.find((m) => m.id === thread.parentMessageId) ?? null;
  });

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

  // Explicit responder indicator per designs/02-bots-collaboration-and-filesystem.md Section 2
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

  let mentionTrigger = $derived(
    promptHistoryState.index !== null ? null : findMentionTrigger(composerText, cursorPos),
  );
  let mentionCandidates = $derived.by((): MentionCandidate[] => {
    if (!mentionTrigger) return [];
    const q = mentionTrigger.query;
    const list: MentionCandidate[] = [];
    if (threadMemberBots.length > 1 && 'all'.startsWith(q)) {
      list.push({
        handle: 'all',
        label: 'All Thread Bots',
        description: `Wake all ${threadMemberBots.length} Bots in this Thread`,
        isAll: true,
      });
    }
    for (const b of threadMemberBots) {
      if (!q || b.slug.toLowerCase().includes(q) || b.name.toLowerCase().includes(q)) {
        list.push({
          handle: b.slug,
          label: b.name,
          description: b.description || `@${b.slug}`,
          avatar: b.avatar,
          seed: b.id,
        });
      }
    }
    return list.slice(0, 6);
  });

  let selectedProfileId = $derived(thread.selectedProviderProfileId ?? '');
  let selectedModelId = $derived(thread.selectedModelId ?? null);
  let selectedReasoningLevel = $derived(thread.selectedReasoningLevel ?? null);

  let stagedCodeSessions = $derived(
    referencedCodeSessionIds
      .map((id) => codeSessionsStore.sessions.find((s) => s.id === id))
      .filter((s): s is NonNullable<typeof s> => Boolean(s)),
  );

  function toggleCodeSessionRef(sessionId: string): void {
    if (referencedCodeSessionIds.includes(sessionId)) {
      referencedCodeSessionIds = referencedCodeSessionIds.filter((id) => id !== sessionId);
    } else if (referencedCodeSessionIds.length < 10) {
      referencedCodeSessionIds = [...referencedCodeSessionIds, sessionId];
    }
  }

  // Reset local state when switching between Threads
  $effect(() => {
    const id = thread.id;
    if (id !== lastThreadId) {
      lastThreadId = id;
      composerText = '';
      referencedCodeSessionIds = [];
      cursorPos = 0;
      promptHistoryState = createPromptHistoryState();
      sendError = null;
      pinnedToBottom = true;
    }
  });

  $effect(() => {
    void mentionCandidates.length;
    mentionIndex = 0;
  });

  $effect(() => {
    const targetId = uiStore.highlightedMessageId;
    const len = messages.length;
    void len;
    if (!targetId || !scrollEl) return;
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
    if (scrollEl && pinnedToBottom) {
      scrollEl.scrollTop = scrollEl.scrollHeight;
    }
  });

  function handleScroll(): void {
    if (!scrollEl) return;
    const distanceFromBottom =
      scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight;
    pinnedToBottom = distanceFromBottom <= 40;
  }

  function updateCursor(e: Event): void {
    const el = e.currentTarget as HTMLTextAreaElement;
    cursorPos = el.selectionStart ?? composerText.length;
  }

  function handleComposerInput(e: Event): void {
    promptHistoryState = createPromptHistoryState();
    updateCursor(e);
  }

  function selectMention(candidate: MentionCandidate): void {
    if (!mentionTrigger) return;
    const next = applyMentionSelection(composerText, mentionTrigger, candidate.handle);
    composerText = next.text;
    cursorPos = next.cursorPos;
    queueMicrotask(() => {
      if (textareaEl) {
        textareaEl.focus();
        textareaEl.setSelectionRange(next.cursorPos, next.cursorPos);
      }
    });
  }

  function handleModelSelectionChange(next: ModelSelectionValue): void {
    void conversationsStore.setModelSelection(thread.id, next).catch((err) => {
      uiStore.globalError =
        err instanceof Error ? err.message : 'Failed to save model selection';
    });
  }

  async function handleSend(mode: 'queue' | 'steer' = 'queue'): Promise<void> {
    const content = composerText.trim();
    if (!content || sending) return;
    sending = true;
    sendError = null;
    pinnedToBottom = true;
    try {
      await conversationsStore.sendMessage(thread.id, {
        contentMd: content,
        ...(selectedProfileId ? { providerProfileId: selectedProfileId } : {}),
        ...(selectedModelId ? { model: selectedModelId } : {}),
        ...(selectedReasoningLevel ? { reasoningLevel: selectedReasoningLevel } : {}),
        ...(referencedCodeSessionIds.length > 0 ? { referencedCodeSessionIds } : {}),
        mode,
      });
      composerText = '';
      referencedCodeSessionIds = [];
      cursorPos = 0;
      promptHistoryState = createPromptHistoryState();
    } catch (err) {
      sendError = err instanceof Error ? err.message : 'Failed to send Thread reply';
    } finally {
      sending = false;
    }
  }

  async function handleCancelAllActive(): Promise<void> {
    sendError = null;
    try {
      await Promise.all(
        activeTurns.map((t) => conversationsStore.cancelTurn(thread.id, t.turnId)),
      );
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

  function handleKeydown(e: KeyboardEvent): void {
    if (mentionCandidates.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        mentionIndex = (mentionIndex + 1) % mentionCandidates.length;
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        mentionIndex =
          (mentionIndex - 1 + mentionCandidates.length) % mentionCandidates.length;
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        const picked = mentionCandidates[mentionIndex];
        if (picked) {
          e.preventDefault();
          selectMention(picked);
          return;
        }
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        cursorPos = 0;
        return;
      }
    }

    if (
      (e.key === 'ArrowUp' || e.key === 'ArrowDown') &&
      !e.shiftKey &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.isComposing
    ) {
      const el = e.currentTarget as HTMLTextAreaElement;
      const result = stepPromptHistory({
        direction: e.key === 'ArrowUp' ? 'up' : 'down',
        entries: promptHistory,
        state: promptHistoryState,
        currentText: composerText,
        selectionStart: el.selectionStart ?? composerText.length,
        selectionEnd: el.selectionEnd ?? composerText.length,
      });
      if (result.handled) {
        e.preventDefault();
        promptHistoryState = result.nextState;
        composerText = result.nextText;
        cursorPos = result.nextCursorPos;
        void tick().then(() => {
          if (textareaEl) {
            textareaEl.setSelectionRange(result.nextCursorPos, result.nextCursorPos);
          }
        });
        return;
      }
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSend('queue');
    }
  }

  function botSlugById(id: string): string {
    return workspaceStore.bots.find((b) => b.id === id)?.slug ?? id;
  }

  let hopIncrement = $derived(workspaceStore.workspace?.maxAutonomousHops ?? 6);
</script>

<div class="flex min-h-0 flex-1 flex-col">
  <div class="flex items-center justify-between gap-2 pb-2">
    <div class="flex min-w-0 items-center gap-1.5">
      <MessageSquare class="h-3.5 w-3.5 shrink-0 text-primary" />
      <span class="truncate text-[13px] font-semibold text-base-content">{thread.title}</span>
    </div>
    <button
      type="button"
      onclick={() => uiStore.closeThread()}
      class="btn btn-ghost btn-xs btn-circle text-base-content/50 hover:text-base-content"
      title="Close Thread"
      aria-label="Close Thread"
    >
      <X class="h-3.5 w-3.5" />
    </button>
  </div>

  {#if parentMessage}
    <div class="mb-2.5 rounded-xl bg-base-100/80 p-2.5 text-[11px] ring-1 ring-base-content/6">
      <div class="font-medium text-base-content/50">Parent message</div>
      <div class="mt-1 max-h-20 overflow-hidden [&>div]:space-y-1 [&>div]:text-[11px]">
        <MarkdownContent content={parentMessage.contentMd} />
      </div>
    </div>
  {/if}

  <div
    bind:this={scrollEl}
    onscroll={handleScroll}
    class="min-h-0 flex-1 overflow-y-auto pr-1"
  >
    {#if messages.length === 0}
      <div class="py-8 text-center text-[12px] text-base-content/50">
        Start a focused Thread conversation below.
      </div>
    {:else}
      {#each messages as message, idx (message.id)}
        <TimelineEntry
          {message}
          approvals={threadApprovals.filter((a) => a.messageId === message.id)}
          compact={true}
          isLast={idx === messages.length - 1 && unattachedApprovals.length === 0}
        />
      {/each}
    {/if}

    {#if unattachedApprovals.length > 0}
      <div class="space-y-2 py-2">
        {#each unattachedApprovals as approval (approval.id)}
          <ApprovalCard {approval} inline={true} />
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
    {#if queuedTurns.length > 0}
      <div class="mb-2 space-y-1 rounded-xl bg-base-100/80 p-2 text-[11px] ring-1 ring-base-content/8">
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

    <MentionAutocomplete
      candidates={mentionCandidates}
      selectedIndex={mentionIndex}
      onSelect={selectMention}
      onHover={(idx) => (mentionIndex = idx)}
    />

    {#if sendError}
      <div class="mb-1.5 text-[11px] text-error">{sendError}</div>
    {/if}

    <div class="mb-1 px-1 text-[11px] text-base-content/45">
      {#if expectedResponderBot}
        Will reply: <span class="font-mono-tabular text-base-content/75">@{expectedResponderBot.slug}</span> (or @mention)
      {:else}
        Mention <span class="font-mono-tabular text-base-content/75">@botname</span> to wake a Bot
      {/if}
    </div>

    <div
      class="rounded-2xl border border-base-content/10 bg-base-100/95 px-3 pt-2.5 pb-2 transition-all focus-within:border-primary/50"
    >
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
                <span class="font-mono-tabular inline-flex items-center gap-0.5 truncate text-[9.5px] text-base-content/55">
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

      <textarea
        bind:this={textareaEl}
        rows="2"
        bind:value={composerText}
        oninput={handleComposerInput}
        onclick={updateCursor}
        onkeyup={updateCursor}
        onkeydown={handleKeydown}
        placeholder="Reply in Thread..."
        aria-label="Reply in Thread"
        class="w-full resize-none bg-transparent text-[13px] leading-relaxed text-base-content placeholder:text-base-content/40 focus:outline-none"
      ></textarea>

      <div class="mt-1.5 flex items-center justify-between gap-2">
        <div class="flex min-w-0 items-center gap-1">
          <CodeSessionRefPicker
            selectedIds={referencedCodeSessionIds}
            onToggle={toggleCodeSessionRef}
            compact={true}
            align="left"
          />
          <ModelPicker
            {selectedProfileId}
            {selectedModelId}
            {selectedReasoningLevel}
            allowBotDefault={true}
            fallbackProfileId={expectedResponderBot?.defaultProviderProfileId ?? ''}
            fallbackModelId={expectedResponderBot?.defaultModel ?? null}
            fallbackReasoningLevel={expectedResponderBot?.defaultReasoningLevel ?? null}
            compact={true}
            onChange={handleModelSelectionChange}
          />
        </div>

        <div class="flex items-center gap-1">
          {#if activeTurn}
            <button
              type="button"
              onclick={handleCancelAllActive}
              class="btn btn-soft btn-error btn-xs btn-circle"
              title="Stop active Thread turn(s)"
              aria-label="Stop active Thread turn"
            >
              <Square class="h-3 w-3 fill-current" />
            </button>
          {/if}
          <button
            type="button"
            disabled={!composerText.trim() || sending}
            onclick={() => handleSend('queue')}
            class="btn btn-primary btn-xs btn-circle"
            aria-label="Send Thread reply"
          >
            <ArrowUp class="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </div>
  </div>
</div>
