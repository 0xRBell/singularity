<script lang="ts">
  import type { Bot, Conversation, Message } from '@singularity/contracts';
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
    ArrowDown,
    ArrowUp,
    Clock,
    Code2,
    FolderOpen,
    GitBranch,
    Hash,
    Pencil,
    RotateCw,
    Settings2,
    Sparkles,
    Square,
    Terminal,
    Users,
    X,
    Zap,
  } from '@lucide/svelte';
  import { projectChatCodeSessions } from '$lib/chat-code-sessions';
  import { toComposerSkillCandidates } from '$lib/composer';
  import { desktopBridge } from '$lib/desktop-bridge';
  import { isSkillEnabledForBot } from '$lib/plugins-helpers';
  import { extractPromptHistory } from '$lib/prompt-history';
  import { buildStarterPrompts, type StarterPrompt } from '$lib/starter-prompts';
  import { approvalsStore } from '$lib/stores/approvals.svelte';
  import { codeSessionsStore } from '$lib/stores/code-sessions.svelte';
  import { conversationsStore } from '$lib/stores/conversations.svelte';
  import { pluginsStore } from '$lib/stores/plugins.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import ApprovalCard from '$lib/components/approvals/ApprovalCard.svelte';
  import BotAvatar from '$lib/components/ui/BotAvatar.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import WorkingIndicator from '$lib/components/ui/WorkingIndicator.svelte';
  import {
    botPresenceAvatarProps,
    computePendingApprovalCountsForRail,
    resolveBotPresence,
  } from '$lib/workbench-state';
  import { deriveConversationWorkingStatus } from '$lib/working-status';
  import ChecklistStrip from './ChecklistStrip.svelte';
  import Composer from './Composer.svelte';
  import ComposerAttachmentStrip from './ComposerAttachmentStrip.svelte';
  import ComposerSessionsTray from './ComposerSessionsTray.svelte';
  import ConversationSessionsChip from './ConversationSessionsChip.svelte';
  import ModelPicker, { type ModelSelectionValue } from './ModelPicker.svelte';
  import TimelineEntry from './TimelineEntry.svelte';

  interface Props {
    conversation: Conversation | null;
    bot?: Bot | null;
    hideHeader?: boolean;
  }

  let { conversation, bot = null, hideHeader = false }: Props = $props();

  let composerText = $state('');
  let attachmentChips = $state<ComposerAttachmentChip[]>([]);
  let attachmentError = $state<string | null>(null);
  let lastContextKey = '';
  let sending = $state(false);
  let rotatingSession = $state(false);
  let rotationNotice = $state<string | null>(null);
  let rotationNoticeTimer: ReturnType<typeof setTimeout> | null = null;
  let cancelling = $state(false);
  let steeringTurnId = $state<string | null>(null);
  let continuingTraceId = $state<string | null>(null);
  let busyCycleBotId = $state<string | null>(null);
  let sendError = $state<string | null>(null);
  let scrollContainer = $state<HTMLDivElement | null>(null);
  let composerRef = $state<{
    focus: () => void;
    focusAtEnd: () => void;
    resetAfterSend: () => void;
  } | null>(null);
  let pinnedToBottom = $state(true);

  let isChannel = $derived(conversation?.kind === 'channel');
  let activeBot = $derived(
    bot ??
      (conversation?.kind === 'direct_chat' && conversation.defaultResponderBotId
        ? (workspaceStore.bots.find((b) => b.id === conversation.defaultResponderBotId) ?? null)
        : null),
  );

  let messages = $derived(
    conversation ? (conversationsStore.messagesByConversation[conversation.id] ?? []) : [],
  );
  let promptHistory = $derived(extractPromptHistory(messages));
  let isLoading = $derived(
    conversation ? Boolean(conversationsStore.loadingByConversation[conversation.id]) : false,
  );
  let hasOlderMessages = $derived(
    conversation ? Boolean(conversationsStore.nextCursorByConversation[conversation.id]) : false,
  );
  let loadingOlder = $derived(
    conversation ? Boolean(conversationsStore.loadingOlderByConversation[conversation.id]) : false,
  );
  let activeTurns = $derived(
    conversation ? conversationsStore.getActiveTurns(conversation.id) : [],
  );
  let activeTurn = $derived(activeTurns[activeTurns.length - 1]);
  let queuedTurns = $derived(
    conversation ? conversationsStore.getQueuedTurns(conversation.id) : [],
  );
  let pausedTraces = $derived(
    conversation ? conversationsStore.getPausedTraces(conversation.id) : [],
  );
  let pausedBotCycles = $derived(
    conversation ? conversationsStore.getPausedBotCycles(conversation.id) : [],
  );
  let referencedCodeSessionIds = $derived(uiStore.getReferencedCodeSessionIds(conversation?.id));
  let members = $derived(
    conversation ? (conversationsStore.membersByConversation[conversation.id] ?? []) : [],
  );
  let memberBotIds = $derived(
    new Set(members.filter((m) => m.actorKind === 'bot').map((m) => m.actorId)),
  );
  let memberBots = $derived(workspaceStore.bots.filter((b) => memberBotIds.has(b.id)));
  let defaultResponderBot = $derived(
    conversation?.defaultResponderBotId
      ? workspaceStore.bots.find((b) => b.id === conversation.defaultResponderBotId)
      : undefined,
  );

  let botStatus = $derived(
    activeBot ? (conversationsStore.botStatuses[activeBot.id] ?? 'idle') : 'idle',
  );
  let railPendingApprovalCounts = $derived(
    computePendingApprovalCountsForRail({
      approvals: approvalsStore.pendingApprovals,
      approvalsHydrated: approvalsStore.hydrated,
      codeSessions: codeSessionsStore.sessions,
      channels: conversationsStore.channels,
    }),
  );
  let botPresence = $derived(
    activeBot
      ? resolveBotPresence({
          botId: activeBot.id,
          runtimeStatus: conversationsStore.botStatuses[activeBot.id],
          pendingApprovalCount: railPendingApprovalCounts.byBot[activeBot.id] ?? 0,
          sessions: codeSessionsStore.sessions,
        })
      : 'idle',
  );
  let botAvatar = $derived(botPresenceAvatarProps(botPresence));

  let hasModelOverride = $derived(
    !!conversation &&
      (conversation.selectedProviderProfileId != null ||
        conversation.selectedModelId != null ||
        conversation.selectedReasoningLevel != null),
  );
  let selectedProfileId = $derived(
    hasModelOverride
      ? (conversation?.selectedProviderProfileId ?? '')
      : isChannel
        ? ''
        : (activeBot?.defaultProviderProfileId ?? ''),
  );
  let selectedModelId = $derived(
    hasModelOverride
      ? (conversation?.selectedModelId ?? null)
      : isChannel
        ? null
        : (activeBot?.defaultModel ?? null),
  );
  let selectedReasoningLevel = $derived(
    hasModelOverride
      ? (conversation?.selectedReasoningLevel ?? null)
      : isChannel
        ? null
        : (activeBot?.defaultReasoningLevel ?? null),
  );

  let conversationApprovals = $derived(
    conversation ? approvalsStore.pendingForConversation(conversation.id) : [],
  );
  let conversationWorkingStatus = $derived(
    deriveConversationWorkingStatus({
      botStatus,
      activeTurns,
      messages,
      checklist: conversation?.checklist,
      pendingApprovalCount: conversationApprovals.length,
      isChannel,
    }),
  );
  let sessionsProjection = $derived(
    projectChatCodeSessions({
      conversationId: conversation?.id ?? '',
      conversationKind: conversation?.kind ?? (activeBot ? 'direct_chat' : 'channel'),
      directChatBotId:
        conversation?.kind === 'direct_chat' || (!conversation && activeBot)
          ? (activeBot?.id ?? conversation?.defaultResponderBotId ?? null)
          : null,
      sessions: codeSessionsStore.sessions,
      approvals: approvalsStore.approvals,
      approvalsHydrated: approvalsStore.hydrated,
    }),
  );
  let stagedCodeSessions = $derived(
    referencedCodeSessionIds
      .map((id) => codeSessionsStore.getSession(id))
      .filter((s): s is NonNullable<typeof s> => Boolean(s)),
  );
  let messageIds = $derived(new Set(messages.map((m) => m.id)));
  let unattachedApprovals = $derived(
    conversationApprovals.filter((a) => !a.messageId || !messageIds.has(a.messageId)),
  );

  let mentionBots = $derived(isChannel && memberBots.length > 0 ? memberBots : workspaceStore.bots);
  let availableSkills = $derived(
    toComposerSkillCandidates(
      activeBot ? pluginsStore.getSkillsForBot(activeBot.id) : pluginsStore.skills,
      activeBot,
    ),
  );
  let composerResetKey = $derived(conversation?.id ?? activeBot?.id ?? '');

  $effect(() => {
    if (activeBot && !pluginsStore.skillsByBot[activeBot.id]) {
      void pluginsStore.refreshSkills(activeBot.id).catch(() => {});
    }
  });

  // Reset per-conversation local UI state when switching conversations
  $effect(() => {
    const key = conversation?.id ?? activeBot?.id ?? '';
    if (key !== lastContextKey) {
      lastContextKey = key;
      composerText = '';
      sendError = null;
      revokeComposerAttachmentPreviews(attachmentChips);
      attachmentChips = [];
      attachmentError = null;
      rotationNotice = null;
      pinnedToBottom = true;
      if (conversation) {
        void conversationsStore.loadBotCycles(conversation.id).catch(() => {});
        if (conversation.kind === 'channel') {
          void conversationsStore.loadMembers(conversation.id).catch(() => {});
          void conversationsStore.loadQueue(conversation.id).catch(() => {});
        }
      }
    }
  });

  $effect(() => {
    return () => {
      if (rotationNoticeTimer) {
        clearTimeout(rotationNoticeTimer);
        rotationNoticeTimer = null;
      }
    };
  });

  // Scroll highlighted search target message into view
  $effect(() => {
    const targetId = uiStore.highlightedMessageId;
    const len = messages.length;
    void len;
    if (!targetId || !scrollContainer) return;
    if (!messages.some((m) => m.id === targetId)) return;
    queueMicrotask(() => {
      const container = scrollContainer;
      if (!container) return;
      const el = container.querySelector(`[data-message-id="${CSS.escape(targetId)}"]`);
      if (el instanceof HTMLElement) {
        const canScroll = container.scrollHeight - container.clientHeight > 48;
        if (canScroll) {
          pinnedToBottom = false;
          el.scrollIntoView({ block: 'center', behavior: 'smooth' });
        } else {
          pinnedToBottom = true;
        }
      }
    });
  });

  $effect(() => {
    const len = messages.length;
    const lastContent = len > 0 ? (messages[len - 1]?.contentMd.length ?? 0) : 0;
    const lastBlocks = len > 0 ? (messages[len - 1]?.blocks.length ?? 0) : 0;
    const approvalLen = conversationApprovals.length;
    const pausedLen = pausedTraces.length + pausedBotCycles.length;
    void len;
    void lastContent;
    void lastBlocks;
    void approvalLen;
    void pausedLen;

    if (scrollContainer && pinnedToBottom) {
      scrollContainer.scrollTop = scrollContainer.scrollHeight;
    }
  });

  let composerPlaceholder = $derived.by(() => {
    if (!conversation) return 'Select a conversation...';
    if (conversation.kind === 'channel') {
      if (defaultResponderBot) {
        return `Message #${conversation.title} (default: @${defaultResponderBot.slug}, or @ to mention)...`;
      }
      return `Message #${conversation.title} (@botname or @all to wake Bots)...`;
    }
    if (activeBot) {
      return `Ask @${activeBot.slug} anything...`;
    }
    return 'Send a message...';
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

  function handleModelSelectionChange(next: ModelSelectionValue): void {
    if (!conversation) return;
    void conversationsStore.setModelSelection(conversation.id, next).catch((err) => {
      uiStore.globalError = err instanceof Error ? err.message : 'Failed to save model selection';
    });
  }

  async function uploadComposerFiles(files: File[]): Promise<void> {
    if (!conversation) return;
    const targetConversationId = conversation.id;
    const { accepted, error } = validateComposerFiles(attachmentChips, files);
    attachmentError = error;
    for (const file of accepted) {
      const localId = `chip_${crypto.randomUUID()}`;
      const previewUrl = file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined;
      attachmentChips = [...attachmentChips, { localId, file, status: 'uploading', previewUrl }];
      try {
        const attachment = await daemonClient.uploadAttachment(targetConversationId, file);
        if (conversation?.id !== targetConversationId) {
          if (previewUrl) URL.revokeObjectURL(previewUrl);
          continue;
        }
        attachmentChips = attachmentChips.map((chip) =>
          chip.localId === localId ? { ...chip, status: 'ready', attachment } : chip,
        );
      } catch (err) {
        if (conversation?.id !== targetConversationId) {
          if (previewUrl) URL.revokeObjectURL(previewUrl);
          continue;
        }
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
    if (!chip || !conversation) return;
    const targetConversationId = conversation.id;
    attachmentChips = attachmentChips.map((item) =>
      item.localId === localId ? { ...item, status: 'uploading', error: undefined } : item,
    );
    try {
      const attachment = await daemonClient.uploadAttachment(targetConversationId, chip.file);
      if (conversation?.id !== targetConversationId) return;
      attachmentChips = attachmentChips.map((item) =>
        item.localId === localId ? { ...item, status: 'ready', attachment } : item,
      );
    } catch (err) {
      if (conversation?.id !== targetConversationId) return;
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
    if (!chip || !conversation) return;
    if (chip.attachment) {
      await daemonClient
        .deleteStagedAttachment(conversation.id, chip.attachment.id)
        .catch(() => undefined);
    }
    if (chip.previewUrl) URL.revokeObjectURL(chip.previewUrl);
    attachmentChips = attachmentChips.filter((item) => item.localId !== localId);
  }

  async function handleRotateSession(): Promise<void> {
    if (!conversation || rotatingSession) return;
    if (activeTurns.length > 0) {
      sendError =
        'A Bot turn is currently streaming; wait for completion or stop it before rotating.';
      return;
    }

    rotatingSession = true;
    sendError = null;
    rotationNotice = null;
    pinnedToBottom = true;
    try {
      const result = await conversationsStore.rotateConversationSession(conversation.id);
      if (result.rotated.length === 0) {
        rotationNotice = 'No active session to rotate yet.';
        if (rotationNoticeTimer) clearTimeout(rotationNoticeTimer);
        rotationNoticeTimer = setTimeout(() => {
          rotationNotice = null;
          rotationNoticeTimer = null;
        }, 3000);
      }
    } catch (err) {
      sendError = err instanceof Error ? err.message : 'Failed to rotate session';
    } finally {
      rotatingSession = false;
    }
  }

  async function handleSend(mode: 'queue' | 'steer' = 'queue'): Promise<void> {
    const content = composerText.trim();
    const attachmentIds = composerAttachmentIds(attachmentChips);
    if (!canSendComposerPayload(composerText, attachmentChips) || sending || !conversation) return;

    if (content === '/reset') {
      composerRef?.resetAfterSend();
      await handleRotateSession();
      return;
    }

    sending = true;
    sendError = null;
    rotationNotice = null;
    pinnedToBottom = true;
    try {
      const targetProfileId = isChannel
        ? selectedProfileId || undefined
        : selectedProfileId || activeBot?.defaultProviderProfileId || undefined;
      await conversationsStore.sendMessage(conversation.id, {
        contentMd: content,
        attachmentIds,
        ...(targetProfileId ? { providerProfileId: targetProfileId } : {}),
        ...(selectedModelId ? { model: selectedModelId } : {}),
        ...(selectedReasoningLevel ? { reasoningLevel: selectedReasoningLevel } : {}),
        ...(referencedCodeSessionIds.length > 0 ? { referencedCodeSessionIds } : {}),
        mode,
      });
      composerRef?.resetAfterSend();
      revokeComposerAttachmentPreviews(attachmentChips);
      attachmentChips = [];
      attachmentError = null;
      uiStore.clearReferencedCodeSessions(conversation.id);
    } catch (err) {
      sendError = err instanceof Error ? err.message : 'Failed to send message';
    } finally {
      sending = false;
    }
  }

  async function handleCancelActiveTurns(): Promise<void> {
    if (!conversation || activeTurns.length === 0 || cancelling) return;
    cancelling = true;
    sendError = null;
    try {
      await Promise.all(
        activeTurns.map((t) => conversationsStore.cancelTurn(conversation.id, t.turnId)),
      );
    } catch (err) {
      sendError = err instanceof Error ? err.message : 'Failed to stop turn';
    } finally {
      cancelling = false;
    }
  }

  async function handleSteerQueued(turnId: string): Promise<void> {
    if (!conversation || steeringTurnId) return;
    steeringTurnId = turnId;
    sendError = null;
    try {
      await conversationsStore.steerTurn(conversation.id, turnId);
    } catch (err) {
      sendError = err instanceof Error ? err.message : 'Failed to steer queued turn';
    } finally {
      steeringTurnId = null;
    }
  }

  async function handleCancelQueued(turnId: string): Promise<void> {
    if (!conversation) return;
    try {
      await conversationsStore.cancelTurn(conversation.id, turnId);
    } catch (err) {
      sendError = err instanceof Error ? err.message : 'Failed to cancel queued turn';
    }
  }

  async function handleContinueTrace(traceId: string): Promise<void> {
    if (!conversation || continuingTraceId) return;
    continuingTraceId = traceId;
    try {
      await conversationsStore.continueTrace(conversation.id, traceId);
    } catch (err) {
      sendError = err instanceof Error ? err.message : 'Failed to continue autonomous chain';
    } finally {
      continuingTraceId = null;
    }
  }

  async function handleStopTrace(traceId: string): Promise<void> {
    if (!conversation) return;
    try {
      await conversationsStore.stopTrace(conversation.id, traceId);
    } catch (err) {
      sendError = err instanceof Error ? err.message : 'Failed to stop paused trace';
    }
  }

  async function handleContinueBotCycle(botId: string): Promise<void> {
    if (!conversation || busyCycleBotId) return;
    busyCycleBotId = botId;
    sendError = null;
    try {
      await conversationsStore.continueBotCycle(conversation.id, botId);
    } catch (err) {
      sendError = err instanceof Error ? err.message : 'Failed to continue autonomous cycles';
    } finally {
      busyCycleBotId = null;
    }
  }

  async function handleDismissBotCycle(botId: string): Promise<void> {
    if (!conversation || busyCycleBotId) return;
    busyCycleBotId = botId;
    sendError = null;
    try {
      await conversationsStore.dismissBotCycle(conversation.id, botId);
    } catch (err) {
      sendError = err instanceof Error ? err.message : 'Failed to dismiss paused cycles';
    } finally {
      busyCycleBotId = null;
    }
  }

  async function handleOpenThread(msg: Message): Promise<void> {
    if (!conversation) return;
    try {
      const thread = await conversationsStore.openOrCreateThread(conversation, msg);
      uiStore.openThread(thread.id, conversation.id);
    } catch (err) {
      sendError = err instanceof Error ? err.message : 'Failed to open Thread';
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

  let enabledBotSkills = $derived.by(() => {
    if (!activeBot) return [];
    return pluginsStore
      .getSkillsForBot(activeBot.id)
      .filter((s) => !s.shadowedBy && s.enabled && isSkillEnabledForBot(s.name, activeBot))
      .map((s) => ({ name: s.name, description: s.description }));
  });

  let starterPrompts = $derived(
    buildStarterPrompts({
      isChannel,
      bot: activeBot,
      channelTitle: conversation?.title,
      memberBots,
      skills: enabledBotSkills,
    }),
  );

  let isEmptyHero = $derived(
    !isLoading &&
      messages.length === 0 &&
      !conversation?.checklist &&
      unattachedApprovals.length === 0 &&
      !sessionsProjection.chip.visible &&
      pausedTraces.length === 0 &&
      pausedBotCycles.length === 0 &&
      queuedTurns.length === 0,
  );

  function applyStarterPrompt(item: StarterPrompt): void {
    composerText = item.prompt;
    composerRef?.focusAtEnd();
  }

  function toggleCodeSessionRef(codeSessionId: string): void {
    if (!conversation) return;
    uiStore.toggleReferencedCodeSession(conversation.id, codeSessionId);
  }
</script>

{#snippet composerBox()}
  <div class="w-full">
    <ChecklistStrip
      checklist={conversation?.checklist}
      isRunning={Boolean(activeTurn)}
      showActorAttribution={isChannel}
      resetKey={conversation?.id ?? ''}
      onDismiss={conversation
        ? () => conversationsStore.dismissChecklist(conversation.id)
        : undefined}
    />

    {#if queuedTurns.length > 0}
      <div
        class="mb-2.5 space-y-1.5 rounded-2xl border border-base-content/8 bg-base-200/85 px-3.5 py-2.5 text-[12px]"
      >
        <div class="flex items-center gap-1.5 text-[11px] font-medium text-base-content/50">
          <Clock class="h-3 w-3" />
          <span>Queued turns ({queuedTurns.length})</span>
        </div>
        {#each queuedTurns as q (q.turnId)}
          <div
            class="flex items-center justify-between gap-2 rounded-xl bg-base-100/75 px-3 py-1.5"
          >
            <div class="flex min-w-0 items-center gap-2">
              <span class="font-mono-tabular shrink-0 text-[11px] font-semibold text-primary">
                @{botSlugById(q.botId)}
              </span>
              <span class="truncate text-[12px] text-base-content/75">
                {q.promptPreview}
              </span>
            </div>
            <div class="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                disabled={steeringTurnId === q.turnId}
                onclick={() => handleSteerQueued(q.turnId)}
                class="btn btn-soft btn-primary btn-xs rounded-full gap-1 px-2.5 text-[11px]"
                title="Interrupt running turn and run this queued message now"
              >
                <Zap class="h-3 w-3" />
                Steer / Interrupt
              </button>
              <button
                type="button"
                onclick={() => handleCancelQueued(q.turnId)}
                class="btn btn-ghost btn-xs btn-circle text-base-content/45 hover:text-error"
                title="Remove from queue"
                aria-label="Cancel queued turn"
              >
                <X class="h-3 w-3" />
              </button>
            </div>
          </div>
        {/each}
      </div>
    {/if}

    {#if sendError}
      <div class="mb-2 px-2 text-[12px] text-error" role="alert">
        {sendError}
      </div>
    {:else if rotationNotice}
      <div class="mb-2 px-2 text-[12px] text-base-content/60">
        {rotationNotice}
      </div>
    {/if}

    {#if conversation}
      <ComposerSessionsTray
        {conversation}
        bot={activeBot}
        directChatBotId={conversation.kind === 'direct_chat'
          ? (activeBot?.id ?? conversation.defaultResponderBotId ?? null)
          : null}
      />
    {/if}

    <Composer
      bind:this={composerRef}
      bind:value={composerText}
      skills={availableSkills}
      {mentionBots}
      highlightBots={workspaceStore.bots}
      allowAllMention={isChannel}
      allMentionLabel="All Channel Bots"
      allMentionDescription={`Wake all ${memberBots.length} Bot${memberBots.length === 1 ? '' : 's'} in #${conversation?.title ?? ''}`}
      {promptHistory}
      resetKey={composerResetKey}
      placeholder={composerPlaceholder}
      disabled={!conversation}
      showMentionTrigger={isChannel}
      showCodeSessionRefTrigger={Boolean(conversation)}
      {referencedCodeSessionIds}
      onToggleCodeSessionRef={toggleCodeSessionRef}
      attachmentsEnabled={Boolean(conversation)}
      onAttachFiles={(files) => void uploadComposerFiles(files)}
      onSend={() => void handleSend('queue')}
      ariaLabel={isChannel && conversation
        ? `Message #${conversation.title}`
        : activeBot
          ? `Message @${activeBot.slug}`
          : 'Message'}
    >
      {#snippet attachmentStrip()}
        <ComposerAttachmentStrip
          chips={attachmentChips}
          error={attachmentError}
          onRetry={(id) => void retryComposerAttachment(id)}
          onDismiss={(id) => void dismissComposerAttachment(id)}
          onDismissError={() => (attachmentError = null)}
        />
      {/snippet}
      {#snippet header()}
        {#if stagedCodeSessions.length > 0}
          <div class="mb-2.5 flex flex-wrap items-center gap-1.5">
            {#each stagedCodeSessions as cs (cs.id)}
              {@const branch = cs.mounts[0]?.worktree.branch}
              <span
                class="inline-flex max-w-full items-center gap-1.5 rounded-xl border border-primary/25 bg-primary/10 px-2.5 py-0.5 text-[11.5px] text-base-content/90"
              >
                <Code2 class="h-3 w-3 shrink-0 text-primary" />
                <span class="max-w-[180px] truncate font-medium">{cs.title}</span>
                {#if branch}
                  <span
                    class="font-mono-tabular inline-flex items-center gap-0.5 truncate text-[10px] text-base-content/55"
                  >
                    <GitBranch class="h-2.5 w-2.5 shrink-0" />
                    <span class="max-w-[110px] truncate">{branch}</span>
                  </span>
                {/if}
                <button
                  type="button"
                  onclick={() => toggleCodeSessionRef(cs.id)}
                  class="ml-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-base-content/50 transition-colors hover:bg-base-300/80 hover:text-base-content"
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
            allowBotDefault={isChannel}
            fallbackProfileId={activeBot?.defaultProviderProfileId ??
              defaultResponderBot?.defaultProviderProfileId ??
              ''}
            fallbackModelId={activeBot?.defaultModel ?? defaultResponderBot?.defaultModel ?? null}
            fallbackReasoningLevel={activeBot?.defaultReasoningLevel ??
              defaultResponderBot?.defaultReasoningLevel ??
              null}
            minimal={true}
            align="right"
            disabled={!conversation}
            onChange={handleModelSelectionChange}
          />
        </div>

        {#if activeTurn && canSendComposerPayload(composerText, attachmentChips)}
          <button
            type="button"
            disabled={sending}
            onclick={() => handleSend('steer')}
            class="btn btn-soft btn-xs shrink-0 rounded-full px-3 font-medium"
            title="Interrupt current turn and steer with this message"
          >
            Steer
          </button>
        {/if}

        {#if activeTurn}
          <button
            type="button"
            disabled={cancelling}
            onclick={handleCancelActiveTurns}
            class="btn btn-soft btn-error btn-sm btn-circle shrink-0"
            title="Stop active turn(s)"
            aria-label="Stop active turn"
          >
            <Square class="h-3.5 w-3.5 fill-current" />
          </button>
        {/if}

        <button
          type="button"
          disabled={sending ||
            !conversation ||
            !canSendComposerPayload(composerText, attachmentChips)}
          onclick={() => handleSend('queue')}
          class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary text-primary-content shadow-sm transition-all hover:brightness-110 disabled:bg-primary/22 disabled:text-primary/70 disabled:shadow-none"
          title={activeTurn ? 'Queue message for next turn' : 'Send message'}
          aria-label={activeTurn ? 'Queue message' : 'Send message'}
        >
          {#if sending}
            <span class="loading loading-spinner loading-xs"></span>
          {:else}
            <ArrowUp class="h-4 w-4" />
          {/if}
        </button>
      {/snippet}
    </Composer>
  </div>
{/snippet}

<div
  class="relative flex h-full min-h-0 min-w-0 flex-col {isEmptyHero
    ? 'ambient-glow-hero'
    : 'ambient-glow-subtle'}"
>
  {#if !isEmptyHero && !hideHeader}
    <!-- Whisper-quiet context header once the conversation has messages -->
    <header class="flex min-h-13 min-w-0 shrink-0 items-stretch">
      {#if !uiStore.leftRailOpen}
        <div class="shrink-0 {desktopBridge.hasMacInsetTitlebar ? 'w-48' : 'w-24'}"></div>
      {/if}
      <div
        class="{desktopBridge.isDesktop
          ? 'titlebar-drag '
          : ''}flex min-w-0 flex-1 items-center py-2.5 max-sm:py-1 {uiStore.leftRailOpen
          ? 'pl-6'
          : ''}"
      >
        <div class="titlebar-no-drag flex min-w-0 max-w-full items-center gap-2">
          {#if isChannel && conversation}
            <button
              type="button"
              onclick={() => uiStore.setInspectorTab('details')}
              class="flex min-w-0 items-center gap-2 rounded-xl px-2 py-1 text-left transition-colors hover:bg-base-200/75"
              title="Inspect Channel Details"
            >
              <Hash class="h-4 w-4 shrink-0 text-base-content/55" />
              <span class="truncate text-[14px] font-semibold tracking-tight text-base-content">
                {conversation.title}
              </span>
              <span class="font-mono-tabular shrink-0 text-[11px] text-base-content/40">
                {memberBots.length}
                {memberBots.length === 1 ? 'Bot' : 'Bots'}
              </span>
            </button>

            {#if conversationWorkingStatus.phase !== 'idle'}
              <WorkingIndicator
                status={conversationWorkingStatus}
                variant="inline"
                size="xs"
                showChecklistProgress={true}
                showElapsed={true}
                announce={true}
                class="max-w-[240px] shrink"
              />
            {/if}
          {:else if activeBot}
            <button
              type="button"
              onclick={() => uiStore.setInspectorTab('details')}
              class="flex min-w-0 items-center gap-2 rounded-xl px-2 py-1 text-left transition-colors hover:bg-base-200/75"
              title="Inspect Bot Details"
            >
              <BotAvatar
                avatar={activeBot.avatar}
                name={activeBot.name}
                seed={activeBot.id}
                status={botAvatar.status}
                working={botAvatar.working}
                size="xs"
              />
              <span class="truncate text-[14px] font-semibold tracking-tight text-base-content">
                {activeBot.name}
              </span>
            </button>

            {#if conversationWorkingStatus.phase !== 'idle'}
              <WorkingIndicator
                status={conversationWorkingStatus}
                variant="inline"
                size="xs"
                showChecklistProgress={true}
                showElapsed={true}
                announce={true}
                class="max-w-[240px] shrink"
              />
            {/if}

            <button
              type="button"
              onclick={() => uiStore.openEditBotModal(activeBot.id)}
              class="flex h-7 w-7 items-center justify-center rounded-lg text-base-content/45 transition-colors hover:bg-base-200/80 hover:text-base-content"
              title="Edit Bot settings"
              aria-label="Edit Bot"
            >
              <Pencil class="h-3.5 w-3.5" />
            </button>
          {/if}

          {#if conversation}
            <button
              type="button"
              onclick={() => void handleRotateSession()}
              disabled={rotatingSession || activeTurns.length > 0}
              data-testid="rotate-session-btn"
              class="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg border border-base-content/8 bg-base-200/60 px-2 text-[11.5px] font-medium text-base-content/60 transition-colors hover:border-base-content/15 hover:bg-base-200 hover:text-base-content disabled:cursor-not-allowed disabled:opacity-45"
              title={activeTurns.length > 0
                ? 'Wait for the active Bot turn to finish before rotating the session'
                : 'Compact & Fresh Session — distill key facts into memory and start a fresh context (/reset)'}
            >
              <RotateCw
                class="h-3 w-3 shrink-0 {rotatingSession ? 'animate-spin text-primary' : ''}"
              />
              <span class="hidden sm:inline">
                {rotatingSession ? 'Rotating…' : 'Compact & Fresh Session'}
              </span>
            </button>

            <ConversationSessionsChip
              {conversation}
              bot={activeBot}
              directChatBotId={conversation.kind === 'direct_chat'
                ? (activeBot?.id ?? conversation.defaultResponderBotId ?? null)
                : null}
              variant="header"
            />
          {/if}
        </div>
      </div>
      <div class="shrink-0" style:width="var(--top-right-chrome, 8rem)"></div>
    </header>
  {/if}

  {#if isEmptyHero}
    <!-- Centered Hero + Centered Composer over ambient cobalt glow -->
    <div
      class="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-6 py-12"
    >
      <div class="flex w-full max-w-[680px] flex-col items-center">
        {#if isChannel && conversation}
          <h1
            class="text-center text-[26px] font-normal tracking-tight text-base-content sm:text-[28px]"
          >
            #{conversation.title}
          </h1>
          {#if conversation.topic}
            <p class="mt-1.5 max-w-md text-center text-[13px] text-base-content/55">
              {conversation.topic}
            </p>
          {/if}
          <div
            class="mt-2 flex flex-wrap items-center justify-center gap-2 text-[12px] text-base-content/45"
          >
            {#if memberBots.length > 0}
              <span class="font-mono-tabular">
                {memberBots.map((b) => `@${b.slug}`).join(' · ')}
              </span>
            {:else}
              <span>No member Bots yet</span>
            {/if}
            <button
              type="button"
              onclick={() => uiStore.setInspectorTab('details')}
              class="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[11.5px] text-base-content/55 transition-colors hover:bg-base-200/80 hover:text-base-content"
              title="Open Channel Details"
            >
              <Settings2 class="h-3 w-3" />
              <span>Settings</span>
            </button>
          </div>
        {:else if activeBot}
          <h1
            class="text-center text-[26px] font-normal tracking-tight text-base-content sm:text-[28px]"
          >
            What's on your mind?
          </h1>
          <button
            type="button"
            onclick={() => uiStore.openEditBotModal(activeBot.id)}
            class="group mt-2.5 inline-flex items-center gap-2 rounded-full border border-transparent px-3 py-1 text-[12.5px] text-base-content/55 transition-colors hover:border-base-content/8 hover:bg-base-200/75 hover:text-base-content"
            title="Edit Bot settings"
          >
            <BotAvatar
              avatar={activeBot.avatar}
              name={activeBot.name}
              seed={activeBot.id}
              status={botAvatar.status}
              working={botAvatar.working}
              size="xs"
            />
            <span class="font-medium text-base-content/80">{activeBot.name}</span>
            <span class="font-mono-tabular text-[11.5px] opacity-60">@{activeBot.slug}</span>
            <Pencil class="h-3 w-3 opacity-0 transition-opacity group-hover:opacity-65" />
          </button>
        {/if}

        <div class="mt-7 w-full">
          {@render composerBox()}
        </div>

        {#if starterPrompts.length > 0}
          <div class="mt-6 w-full max-w-[640px] space-y-1">
            {#each starterPrompts as starter (starter.id)}
              <button
                type="button"
                onclick={() => applyStarterPrompt(starter)}
                class="group flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left text-[13px] text-base-content/65 transition-colors hover:bg-base-200/75 hover:text-base-content"
              >
                {#if starter.icon === 'folder'}
                  <FolderOpen
                    class="h-4 w-4 shrink-0 text-base-content/40 transition-colors group-hover:text-primary"
                  />
                {:else if starter.icon === 'users'}
                  <Users
                    class="h-4 w-4 shrink-0 text-base-content/40 transition-colors group-hover:text-primary"
                  />
                {:else if starter.icon === 'terminal'}
                  <Terminal
                    class="h-4 w-4 shrink-0 text-base-content/40 transition-colors group-hover:text-primary"
                  />
                {:else}
                  <Sparkles
                    class="h-4 w-4 shrink-0 text-base-content/40 transition-colors group-hover:text-primary"
                  />
                {/if}
                <span class="truncate">{starter.label}</span>
              </button>
            {/each}
          </div>
        {/if}
      </div>
    </div>
  {:else}
    <!-- Active Conversation Timeline -->
    <div
      bind:this={scrollContainer}
      onscroll={handleScroll}
      class="min-h-0 flex-1 overflow-y-auto px-4 pt-2 pb-6 sm:px-6"
    >
      <div class="mx-auto max-w-[740px] space-y-1.5">
        {#if isLoading && messages.length === 0}
          <div class="flex items-center justify-center py-20 text-[13px] text-base-content/50">
            <span class="loading loading-spinner loading-sm mr-2 text-primary"></span>
            Loading conversation...
          </div>
        {:else}
          {#if hasOlderMessages && conversation}
            <div class="mb-3 flex justify-center pt-1">
              <Button
                variant="ghost"
                size="xs"
                disabled={loadingOlder}
                onclick={() => conversationsStore.loadOlderMessages(conversation.id)}
              >
                {loadingOlder ? 'Loading earlier messages...' : 'Load earlier messages'}
              </Button>
            </div>
          {/if}
          {#each messages as message, idx (message.id)}
            {@const attachedApprovals = conversationApprovals.filter(
              (a) => a.messageId === message.id,
            )}
            {@const existingThread = conversation
              ? conversationsStore.findThreadForMessage(conversation.id, message.id)
              : undefined}
            <TimelineEntry
              {message}
              approvals={attachedApprovals}
              {existingThread}
              onOpenThread={handleOpenThread}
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

        {#if pausedBotCycles.length > 0}
          <div class="my-3 space-y-2" data-testid="paused-bot-cycles">
            {#each pausedBotCycles as cycle (`${cycle.conversationId}:${cycle.botId}`)}
              <div
                class="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-warning/30 bg-warning/10 px-4 py-3 text-[12px]"
              >
                <div class="flex min-w-0 items-start gap-2.5">
                  <AlertTriangle class="mt-0.5 h-4 w-4 shrink-0 text-warning" />
                  <div class="min-w-0">
                    <div class="text-base-content/85">
                      Autonomous cycle limit ({cycle.cycleCount}/{cycle.cycleLimit}) reached for
                      <span class="font-mono-tabular font-semibold">@{cycle.botSlug}</span>
                      {#if cycle.pendingWakeCount > 0}
                        <span class="text-base-content/65">
                          · {cycle.pendingWakeCount} update{cycle.pendingWakeCount === 1 ? '' : 's'} queued
                        </span>
                      {/if}
                    </div>
                    {#if cycle.sessionTitles.length > 0}
                      <div class="mt-0.5 truncate text-[11px] text-base-content/55">
                        {cycle.sessionTitles.join(', ')}
                      </div>
                    {/if}
                  </div>
                </div>
                <div class="flex shrink-0 items-center gap-2">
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
          <div class="my-3 space-y-2">
            {#each pausedTraces as trace (`${trace.traceId}:${trace.fromBotId}:${trace.targetBotId}`)}
              <div
                class="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-warning/30 bg-warning/10 px-4 py-3 text-[12px]"
              >
                <div class="flex min-w-0 items-center gap-2.5">
                  <AlertTriangle class="h-4 w-4 shrink-0 text-warning" />
                  <span class="text-base-content/85">
                    Autonomous hop limit ({trace.maxHops}) reached —
                    <span class="font-mono-tabular font-semibold">@{trace.fromBotSlug}</span>
                    wants to {trace.kind === 'delegation' ? 'delegate to' : 'ping'}
                    <span class="font-mono-tabular font-semibold">@{trace.targetBotSlug}</span>
                  </span>
                </div>
                <div class="flex shrink-0 items-center gap-2">
                  <Button
                    variant="primary"
                    size="xs"
                    disabled={continuingTraceId === trace.traceId}
                    onclick={() => handleContinueTrace(trace.traceId)}
                  >
                    Continue (+{hopIncrement} hops)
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
    </div>

    <!-- Bottom-anchored floating composer -->
    <div class="relative shrink-0 px-4 pt-1 pb-5 sm:px-6">
      {#if !pinnedToBottom && messages.length > 0}
        <div class="pointer-events-none absolute inset-x-0 -top-9 z-10 flex justify-center">
          <button
            type="button"
            onclick={scrollToBottom}
            class="floating-pill pointer-events-auto inline-flex items-center gap-1.5 rounded-full border border-base-content/10 bg-base-200/95 px-3 py-1.5 text-[11px] font-medium text-base-content/80 transition-colors hover:bg-base-300"
          >
            <ArrowDown class="h-3 w-3" />
            Jump to latest
          </button>
        </div>
      {/if}

      <div class="mx-auto w-full max-w-[740px]">
        {@render composerBox()}
      </div>
    </div>
  {/if}
</div>
