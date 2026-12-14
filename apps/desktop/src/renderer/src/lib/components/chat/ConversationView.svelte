<script lang="ts">
  import { tick } from 'svelte';
  import type { Bot, Conversation, Message } from '@singularity/contracts';
  import {
    AlertTriangle,
    ArrowDown,
    ArrowUp,
    Clock,
    FolderOpen,
    Hash,
    Pencil,
    Settings2,
    Square,
    Users,
    X,
    Zap,
  } from 'lucide-svelte';
  import { applyMentionSelection, findMentionTrigger } from '$lib/mentions';
  import { isSkillEnabledForBot } from '$lib/plugins-helpers';
  import {
    createPromptHistoryState,
    extractPromptHistory,
    stepPromptHistory,
  } from '$lib/prompt-history';
  import { applySkillSelection, findSkillTrigger } from '$lib/skills';
  import { approvalsStore } from '$lib/stores/approvals.svelte';
  import { conversationsStore } from '$lib/stores/conversations.svelte';
  import { pluginsStore } from '$lib/stores/plugins.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import ApprovalCard from '$lib/components/approvals/ApprovalCard.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';
  import BotAvatar from '$lib/components/ui/BotAvatar.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import ModelIcon from '$lib/components/ui/ModelIcon.svelte';
  import MentionAutocomplete, { type MentionCandidate } from './MentionAutocomplete.svelte';
  import ModelPicker, { type ModelSelectionValue } from './ModelPicker.svelte';
  import SkillAutocomplete, { type SkillCandidate } from './SkillAutocomplete.svelte';
  import TimelineEntry from './TimelineEntry.svelte';

  interface Props {
    conversation: Conversation | null;
    bot?: Bot | null;
  }

  let { conversation, bot = null }: Props = $props();

  let composerText = $state('');
  let cursorPos = $state(0);
  let promptHistoryState = $state(createPromptHistoryState());
  let lastContextKey = '';
  let sending = $state(false);
  let cancelling = $state(false);
  let steeringTurnId = $state<string | null>(null);
  let continuingTraceId = $state<string | null>(null);
  let sendError = $state<string | null>(null);
  let scrollContainer = $state<HTMLDivElement | null>(null);
  let composerTextarea = $state<HTMLTextAreaElement | null>(null);
  let pinnedToBottom = $state(true);
  let mentionIndex = $state(0);
  let skillIndex = $state(0);
  let channelSettingsOpen = $state(false);
  let savingChannel = $state(false);
  let confirmingDelete = $state(false);
  let deletingChannel = $state(false);
  let deleteError = $state<string | null>(null);
  let editTopic = $state('');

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
  let defaultProfile = $derived(
    activeBot
      ? workspaceStore.profiles.find((p) => p.id === activeBot.defaultProviderProfileId)
      : defaultResponderBot
        ? workspaceStore.profiles.find(
            (p) => p.id === defaultResponderBot.defaultProviderProfileId,
          )
        : workspaceStore.profiles[0],
  );

  let storedSelection = $derived(
    conversation ? uiStore.modelSelectionByConversation[conversation.id] : undefined,
  );
  let selectedProfileId = $derived(
    storedSelection !== undefined
      ? storedSelection.providerProfileId
      : isChannel
        ? ''
        : (activeBot?.defaultProviderProfileId ?? ''),
  );
  let selectedModelId = $derived(
    storedSelection !== undefined
      ? storedSelection.modelId
      : isChannel
        ? null
        : (activeBot?.defaultModel ?? null),
  );
  let selectedReasoningLevel = $derived(
    storedSelection !== undefined
      ? storedSelection.reasoningLevel
      : isChannel
        ? null
        : (activeBot?.defaultReasoningLevel ?? null),
  );
  let activeSelectedProfile = $derived(
    selectedProfileId
      ? (workspaceStore.profiles.find((p) => p.id === selectedProfileId) ?? defaultProfile)
      : defaultProfile,
  );
  let activeSelectedModelId = $derived(
    selectedModelId ??
      (selectedProfileId === activeBot?.defaultProviderProfileId
        ? activeBot?.defaultModel
        : null) ??
      activeSelectedProfile?.defaultModel ??
      null,
  );
  let activeSelectedModelLabel = $derived.by(() => {
    const mId = activeSelectedModelId;
    if (!mId) return null;
    const found = activeSelectedProfile?.modelCatalog?.models.find((m) => m.id === mId);
    return found?.name ?? mId;
  });

  let conversationApprovals = $derived(
    conversation ? approvalsStore.pendingForConversation(conversation.id) : [],
  );
  let messageIds = $derived(new Set(messages.map((m) => m.id)));
  let unattachedApprovals = $derived(
    conversationApprovals.filter((a) => !a.messageId || !messageIds.has(a.messageId)),
  );

  // @mention autocomplete (suppressed while browsing prompt history)
  let mentionTrigger = $derived(
    promptHistoryState.index !== null ? null : findMentionTrigger(composerText, cursorPos),
  );
  let mentionCandidates = $derived.by((): MentionCandidate[] => {
    if (!mentionTrigger) return [];
    const q = mentionTrigger.query;
    const pool: Bot[] = isChannel && memberBots.length > 0 ? memberBots : workspaceStore.bots;
    const list: MentionCandidate[] = [];
    if (isChannel && 'all'.startsWith(q)) {
      list.push({
        handle: 'all',
        label: 'All Channel Bots',
        description: `Wake all ${memberBots.length} Bot${memberBots.length === 1 ? '' : 's'} in #${conversation?.title ?? ''}`,
        isAll: true,
      });
    }
    for (const candidate of pool) {
      if (
        !q ||
        candidate.slug.toLowerCase().includes(q) ||
        candidate.name.toLowerCase().includes(q)
      ) {
        list.push({
          handle: candidate.slug,
          label: candidate.name,
          description: candidate.description || `@${candidate.slug}`,
          avatar: candidate.avatar,
          seed: candidate.id,
        });
      }
    }
    return list.slice(0, 8);
  });

  $effect(() => {
    void mentionCandidates.length;
    mentionIndex = 0;
  });

  // /skill autocomplete (only active when @mention popup is not open and not browsing history)
  let skillTrigger = $derived(
    promptHistoryState.index !== null || mentionCandidates.length > 0
      ? null
      : findSkillTrigger(composerText, cursorPos),
  );
  let skillCandidates = $derived.by((): SkillCandidate[] => {
    if (!skillTrigger) return [];
    const q = skillTrigger.query;
    const rawSkills = activeBot
      ? pluginsStore.getSkillsForBot(activeBot.id)
      : pluginsStore.skills;
    const list: SkillCandidate[] = [];
    for (const skill of rawSkills) {
      if (skill.shadowedBy || !skill.enabled) continue;
      if (activeBot && !isSkillEnabledForBot(skill.name, activeBot)) continue;
      if (
        !q ||
        skill.name.toLowerCase().includes(q) ||
        skill.description.toLowerCase().includes(q)
      ) {
        list.push({
          name: skill.name,
          description: skill.description,
          sourceLayer: skill.sourceLayer,
          pluginId: skill.pluginId,
        });
      }
    }
    return list.slice(0, 8);
  });

  $effect(() => {
    void skillCandidates.length;
    skillIndex = 0;
  });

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
      promptHistoryState = createPromptHistoryState();
      sendError = null;
      pinnedToBottom = true;
      channelSettingsOpen = false;
      confirmingDelete = false;
      deleteError = null;
      editTopic = conversation?.topic ?? '';
      if (conversation && conversation.kind === 'channel') {
        void conversationsStore.loadMembers(conversation.id).catch(() => {});
        void conversationsStore.loadQueue(conversation.id).catch(() => {});
      }
    }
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
    const pausedLen = pausedTraces.length;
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
      if (composerTextarea) {
        composerTextarea.focus();
        composerTextarea.setSelectionRange(next.cursorPos, next.cursorPos);
      }
    });
  }

  function selectSkill(candidate: SkillCandidate): void {
    if (!skillTrigger) return;
    const next = applySkillSelection(composerText, skillTrigger, candidate.name);
    composerText = next.text;
    cursorPos = next.cursorPos;
    queueMicrotask(() => {
      if (composerTextarea) {
        composerTextarea.focus();
        composerTextarea.setSelectionRange(next.cursorPos, next.cursorPos);
      }
    });
  }

  function handleModelSelectionChange(next: ModelSelectionValue): void {
    if (!conversation) return;
    uiStore.setConversationModelSelection(conversation.id, next);
  }

  async function handleSend(mode: 'queue' | 'steer' = 'queue'): Promise<void> {
    const content = composerText.trim();
    if (!content || sending || !conversation) return;

    sending = true;
    sendError = null;
    pinnedToBottom = true;
    try {
      const targetProfileId = isChannel
        ? selectedProfileId || undefined
        : selectedProfileId || activeBot?.defaultProviderProfileId || undefined;
      await conversationsStore.sendMessage(conversation.id, {
        contentMd: content,
        ...(targetProfileId ? { providerProfileId: targetProfileId } : {}),
        ...(selectedModelId ? { model: selectedModelId } : {}),
        ...(selectedReasoningLevel ? { reasoningLevel: selectedReasoningLevel } : {}),
        mode,
      });
      composerText = '';
      cursorPos = 0;
      promptHistoryState = createPromptHistoryState();
    } catch (err) {
      sendError = err instanceof Error ? err.message : 'Failed to send message';
    } finally {
      sending = false;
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
    } else if (skillCandidates.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        skillIndex = (skillIndex + 1) % skillCandidates.length;
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        skillIndex = (skillIndex - 1 + skillCandidates.length) % skillCandidates.length;
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        const picked = skillCandidates[skillIndex];
        if (picked) {
          e.preventDefault();
          selectSkill(picked);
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
          if (composerTextarea) {
            composerTextarea.setSelectionRange(result.nextCursorPos, result.nextCursorPos);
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

  async function handleOpenThread(msg: Message): Promise<void> {
    if (!conversation) return;
    try {
      const thread = await conversationsStore.openOrCreateThread(conversation, msg);
      uiStore.openThread(thread.id);
    } catch (err) {
      sendError = err instanceof Error ? err.message : 'Failed to open Thread';
    }
  }

  async function toggleChannelMember(botId: string): Promise<void> {
    if (!conversation || savingChannel) return;
    savingChannel = true;
    try {
      if (memberBotIds.has(botId)) {
        await conversationsStore.removeMember(conversation.id, botId);
      } else {
        await conversationsStore.addMember(conversation.id, botId);
      }
    } finally {
      savingChannel = false;
    }
  }

  async function updateDefaultResponder(botId: string): Promise<void> {
    if (!conversation || savingChannel) return;
    savingChannel = true;
    try {
      await conversationsStore.updateConversation(conversation.id, {
        defaultResponderBotId: botId || null,
      });
    } finally {
      savingChannel = false;
    }
  }

  async function deleteChannel(): Promise<void> {
    if (conversation?.kind !== 'channel' || deletingChannel || savingChannel) return;
    const id = conversation.id;
    deletingChannel = true;
    deleteError = null;
    try {
      const deleted = await conversationsStore.deleteChannel(id);
      uiStore.clearDeletedConversations(deleted);
      // The daemon detaches historical approvals from deleted conversations.
      void approvalsStore.hydrate().catch(() => {});
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to delete Channel';
      if (uiStore.selectedConversationId === id) deleteError = message;
      else uiStore.globalError = message;
    } finally {
      deletingChannel = false;
    }
  }

  async function saveTopic(): Promise<void> {
    if (!conversation || savingChannel) return;
    savingChannel = true;
    try {
      await conversationsStore.updateConversation(conversation.id, {
        topic: editTopic.trim(),
      });
    } finally {
      savingChannel = false;
    }
  }

  function botSlugById(id: string): string {
    return workspaceStore.bots.find((b) => b.id === id)?.slug ?? id;
  }

  let hopIncrement = $derived(workspaceStore.workspace?.maxAutonomousHops ?? 6);
</script>

<div class="relative flex h-full min-h-0 min-w-0 flex-col bg-base-100">
  <header class="flex min-h-13 min-w-0 shrink-0 flex-wrap items-center justify-between gap-2 px-6 py-2">
    <div class="flex min-w-0 items-center gap-2.5">
      {#if isChannel && conversation}
        <div
          class="flex h-7 w-7 shrink-0 items-center justify-center rounded-xl bg-base-200 text-base-content/75"
        >
          <Hash class="h-4 w-4" />
        </div>
        <div class="min-w-0">
          <div class="flex items-center gap-2">
            <span class="truncate text-[14px] font-semibold tracking-tight text-base-content">
              {conversation.title}
            </span>
            <Badge tone="neutral">
              <Users class="h-3 w-3" />
              {memberBots.length} {memberBots.length === 1 ? 'Bot' : 'Bots'}
            </Badge>
            {#if activeTurns.length > 0}
              <Badge tone="accent">
                <span class="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-primary"></span>
                {activeTurns.length} running
              </Badge>
            {/if}
          </div>
          {#if conversation.topic}
            <p class="truncate text-[11px] text-base-content/50">{conversation.topic}</p>
          {/if}
        </div>
      {:else if activeBot}
        <BotAvatar
          avatar={activeBot.avatar}
          name={activeBot.name}
          seed={activeBot.id}
          status={botStatus}
          size="md"
          framed={true}
        />
        <span class="min-w-[80px] shrink-0 text-[14px] font-semibold tracking-tight text-base-content">
          {activeBot.name}
        </span>
        <span class="font-mono-tabular hidden shrink-0 text-[12px] text-base-content/45 md:inline">
          @{activeBot.slug}
        </span>

        {#if botStatus === 'thinking'}
          <Badge tone="accent">Thinking</Badge>
        {:else if botStatus === 'waiting_approval'}
          <Badge tone="warn">Waiting Approval</Badge>
        {:else if botStatus === 'error'}
          <Badge tone="err">Error</Badge>
        {/if}
      {/if}
    </div>

    <div class="flex min-w-0 shrink-0 items-center gap-1.5">
      {#if isChannel && conversation}
        <button
          type="button"
          onclick={() => {
            channelSettingsOpen = !channelSettingsOpen;
            if (!channelSettingsOpen) {
              confirmingDelete = false;
              deleteError = null;
            }
          }}
          disabled={deletingChannel}
          aria-expanded={channelSettingsOpen}
          class="btn btn-ghost btn-xs rounded-full gap-1.5 px-2.5 text-base-content/65 hover:text-base-content {channelSettingsOpen
            ? 'bg-base-200 text-base-content'
            : ''}"
          title="Channel Settings"
        >
          <Settings2 class="h-3.5 w-3.5" />
          <span>Settings</span>
        </button>
      {:else if activeSelectedProfile}
        <Badge tone="neutral" class="max-w-[240px] truncate">
          <ModelIcon
            modelId={activeSelectedModelId}
            modelName={activeSelectedModelLabel}
            driverId={activeSelectedProfile.driverId}
            profileName={activeSelectedProfile.name}
            class="h-3 w-3"
          />
          <span class="truncate">
            {activeSelectedModelLabel
              ? `${activeSelectedModelLabel} · ${activeSelectedProfile.name}`
              : activeSelectedProfile.name}
          </span>
        </Badge>
      {/if}

      {#if !isChannel && activeBot}
        <button
          type="button"
          onclick={() => uiStore.openEditBotModal(activeBot.id)}
          class="btn btn-ghost btn-xs rounded-full gap-1.5 px-2.5 text-base-content/65 hover:text-base-content"
          title="Edit Bot settings, instructions, and Autonomy Policy"
        >
          <Pencil class="h-3.5 w-3.5" />
          <span>Edit Bot</span>
        </button>
      {/if}

      <button
        type="button"
        onclick={() => uiStore.openFilesInspector()}
        class="btn btn-ghost btn-xs rounded-full gap-1.5 px-2.5 text-base-content/65 hover:text-base-content"
        title="Open Workspace Files in Inspector"
      >
        <FolderOpen class="h-3.5 w-3.5" />
        <span>Files</span>
      </button>
    </div>
  </header>

  {#if isChannel && conversation && channelSettingsOpen}
    <div class="mx-6 mb-2 rounded-2xl bg-base-200/80 p-4 text-[12px] ring-1 ring-base-content/8">
      <div class="flex items-center justify-between">
        <span class="font-semibold text-base-content">Channel Settings</span>
        <button
          type="button"
          onclick={() => {
            channelSettingsOpen = false;
            confirmingDelete = false;
            deleteError = null;
          }}
          disabled={deletingChannel}
          class="btn btn-ghost btn-xs btn-circle text-base-content/50"
          aria-label="Close channel settings"
        >
          <X class="h-3.5 w-3.5" />
        </button>
      </div>

      <div class="mt-3 grid gap-3 sm:grid-cols-2">
        <div>
          <span class="block text-[11px] font-medium text-base-content/55">Member Bots</span>
          <div class="mt-1.5 flex flex-wrap gap-1.5">
            {#each workspaceStore.bots as candidate (candidate.id)}
              {@const isMember = memberBotIds.has(candidate.id)}
              <button
                type="button"
                disabled={savingChannel || deletingChannel}
                onclick={() => toggleChannelMember(candidate.id)}
                class="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors {isMember
                  ? 'bg-primary/15 text-primary ring-1 ring-primary/35'
                  : 'bg-base-100 text-base-content/60 ring-1 ring-base-content/8 hover:text-base-content'}"
              >
                <BotAvatar
                  avatar={candidate.avatar}
                  name={candidate.name}
                  seed={candidate.id}
                  size="xs"
                  showStatusBadge={false}
                />
                <span class="font-mono-tabular">@{candidate.slug}</span>
              </button>
            {/each}
          </div>
        </div>

        <div class="space-y-2.5">
          <div>
            <label
              class="block text-[11px] font-medium text-base-content/55"
              for="channel-default-responder"
            >
              Default Responder (when no @mention)
            </label>
            <select
              id="channel-default-responder"
              value={conversation.defaultResponderBotId ?? ''}
              onchange={(e) =>
                updateDefaultResponder((e.currentTarget as HTMLSelectElement).value)}
              disabled={savingChannel || deletingChannel}
              class="select select-xs mt-1 h-8 w-full rounded-xl bg-base-100 text-[12px]"
            >
              <option value="">None (explicit @mention or @all only)</option>
              {#each memberBots as b (b.id)}
                <option value={b.id}>@{b.slug} ({b.name})</option>
              {/each}
            </select>
          </div>

          <div class="flex items-center gap-2">
            <input
              type="text"
              bind:value={editTopic}
              placeholder="Channel topic..."
              class="input input-xs h-8 flex-1 rounded-xl bg-base-100 text-[12px]"
            />
            <Button variant="secondary" size="xs" disabled={savingChannel || deletingChannel} onclick={saveTopic}>
              Save Topic
            </Button>
          </div>
        </div>
      </div>
      <div class="mt-3 space-y-2 border-t border-base-content/8 pt-3">
        {#if confirmingDelete}
          <p>Delete <strong>#{conversation.title}</strong> and all its messages and Threads? This can’t be undone.</p>
          {#if deleteError}
            <p class="text-error" role="alert">{deleteError}</p>
          {/if}
          <div class="flex gap-2">
            <Button
              variant="secondary"
              size="xs"
              disabled={deletingChannel}
              onclick={() => {
                confirmingDelete = false;
                deleteError = null;
              }}
            >Cancel</Button>
            <Button variant="danger" size="xs" disabled={deletingChannel || savingChannel} onclick={deleteChannel}>
              {deletingChannel ? 'Deleting…' : 'Delete permanently'}
            </Button>
          </div>
        {:else}
          <Button variant="danger" size="xs" disabled={deletingChannel || savingChannel} onclick={() => (confirmingDelete = true)}>
            Delete Channel
          </Button>
        {/if}
      </div>
    </div>
  {/if}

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
          {#if isChannel && conversation}
            <div
              class="flex h-14 w-14 items-center justify-center rounded-3xl bg-base-200 text-base-content/70 ring-1 ring-base-content/6"
            >
              <Hash class="h-7 w-7" />
            </div>
            <h2 class="mt-4 text-[18px] font-semibold tracking-tight text-base-content">
              #{conversation.title}
            </h2>
            <p class="mt-1.5 max-w-md text-[13px] leading-relaxed text-base-content/55">
              {#if memberBots.length > 0}
                Collaborate with
                {#each memberBots as b, i (b.id)}
                  <span class="font-mono-tabular text-base-content/80">@{b.slug}</span>{i <
                  memberBots.length - 1
                    ? ', '
                    : ''}
                {/each}.
                Mention <span class="font-mono-tabular text-base-content/80">@botname</span> or
                <span class="font-mono-tabular text-base-content/80">@all</span> to wake Bots in
                parallel.
              {:else}
                Add Bots via the Members button above, then mention them with @botname.
              {/if}
            </p>
          {:else if activeBot}
            <BotAvatar
              avatar={activeBot.avatar}
              name={activeBot.name}
              seed={activeBot.id}
              status={botStatus}
              size="xl"
              framed={true}
            />
            <h2 class="mt-4 text-[18px] font-semibold tracking-tight text-base-content">
              {activeBot.name}
            </h2>
            <p class="mt-1.5 max-w-md text-[13px] leading-relaxed text-base-content/55">
              Direct Chat with
              <span class="font-mono-tabular text-base-content/75">@{activeBot.slug}</span>. Ask a
              question or kick off a task below.
            </p>
          {/if}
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

      {#if pausedTraces.length > 0}
        <div class="my-3 space-y-2">
          {#each pausedTraces as trace (`${trace.traceId}:${trace.fromBotId}:${trace.targetBotId}`)}
            <div
              class="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-warning/12 px-4 py-3 text-[12px] ring-1 ring-warning/30"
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
                <Button
                  variant="ghost"
                  size="xs"
                  onclick={() => handleStopTrace(trace.traceId)}
                >
                  Stop
                </Button>
              </div>
            </div>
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
      {#if queuedTurns.length > 0}
        <div
          class="mb-2 space-y-1.5 rounded-2xl bg-base-200/80 px-3.5 py-2.5 text-[12px] ring-1 ring-base-content/8"
        >
          <div class="flex items-center gap-1.5 text-[11px] font-medium text-base-content/55">
            <Clock class="h-3 w-3" />
            <span>Queued turns ({queuedTurns.length})</span>
          </div>
          {#each queuedTurns as q (q.turnId)}
            <div class="flex items-center justify-between gap-2 rounded-xl bg-base-100/75 px-3 py-1.5">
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

      <MentionAutocomplete
        candidates={mentionCandidates}
        selectedIndex={mentionIndex}
        onSelect={selectMention}
        onHover={(idx) => (mentionIndex = idx)}
      />

      <SkillAutocomplete
        candidates={skillCandidates}
        selectedIndex={skillIndex}
        onSelect={selectSkill}
        onHover={(idx) => (skillIndex = idx)}
      />

      {#if sendError}
        <div class="mb-2 px-2 text-[12px] text-error">
          {sendError}
        </div>
      {/if}

      <div
        class="rounded-3xl bg-base-200/90 px-4 pt-3.5 pb-2.5 shadow-lg ring-1 ring-base-content/10 transition-all focus-within:ring-primary/50"
      >
        <textarea
          bind:this={composerTextarea}
          rows="2"
          bind:value={composerText}
          oninput={handleComposerInput}
          onclick={updateCursor}
          onkeyup={updateCursor}
          onkeydown={handleKeydown}
          placeholder={composerPlaceholder}
          disabled={!conversation}
          aria-label={isChannel && conversation
            ? `Message #${conversation.title}`
            : activeBot
              ? `Message @${activeBot.slug}`
              : 'Message'}
          class="w-full resize-none bg-transparent text-[14px] leading-relaxed text-base-content placeholder:text-base-content/40 focus:outline-none"
        ></textarea>

        <div class="mt-2 flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div class="flex min-w-0 flex-1 items-center gap-2">
            <ModelPicker
              {selectedProfileId}
              {selectedModelId}
              {selectedReasoningLevel}
              allowBotDefault={isChannel}
              fallbackProfileId={activeBot?.defaultProviderProfileId ?? defaultResponderBot?.defaultProviderProfileId ?? ''}
              fallbackModelId={activeBot?.defaultModel ?? defaultResponderBot?.defaultModel ?? null}
              fallbackReasoningLevel={activeBot?.defaultReasoningLevel ?? defaultResponderBot?.defaultReasoningLevel ?? null}
              disabled={!conversation}
              onChange={handleModelSelectionChange}
            />
            <span class="hidden truncate text-[11px] text-base-content/35 lg:inline">
              {isChannel
                ? '@ to mention · / for Skills · ↑/↓ history · Enter to send'
                : '/ for Skills · ↑/↓ history · Enter to send · Shift+Enter newline'}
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
                onclick={handleCancelActiveTurns}
                class="btn btn-soft btn-error btn-sm btn-circle"
                title="Stop active turn(s)"
                aria-label="Stop active turn"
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
