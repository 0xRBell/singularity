<script lang="ts">
  import { tick } from 'svelte';
  import type { Bot, Conversation, Message } from '@singularity/contracts';
  import {
    AlertTriangle,
    ArrowDown,
    ArrowUp,
    AtSign,
    Clock,
    FolderOpen,
    Hash,
    Pencil,
    Settings2,
    Slash,
    Sparkles,
    Square,
    Terminal,
    Users,
    X,
    Zap,
  } from '@lucide/svelte';
  import { applyMentionSelection, findMentionTrigger } from '$lib/mentions';
  import { isSkillEnabledForBot } from '$lib/plugins-helpers';
  import {
    createPromptHistoryState,
    extractPromptHistory,
    stepPromptHistory,
  } from '$lib/prompt-history';
  import { applySkillSelection, findSkillTrigger } from '$lib/skills';
  import { buildStarterPrompts, type StarterPrompt } from '$lib/starter-prompts';
  import { approvalsStore } from '$lib/stores/approvals.svelte';
  import { conversationsStore } from '$lib/stores/conversations.svelte';
  import { pluginsStore } from '$lib/stores/plugins.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import ApprovalCard from '$lib/components/approvals/ApprovalCard.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';
  import BotAvatar from '$lib/components/ui/BotAvatar.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import MentionAutocomplete, { type MentionCandidate } from './MentionAutocomplete.svelte';
  import ModelPicker, { type ModelSelectionValue } from './ModelPicker.svelte';
  import SkillAutocomplete, { type SkillCandidate } from './SkillAutocomplete.svelte';
  import SkillComposerMirror from './SkillComposerMirror.svelte';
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
  let composerScrollTop = $state(0);
  let skillPointer = $state<{ offset: number; x: number; y: number } | null>(null);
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
  let availableSkills = $derived.by((): SkillCandidate[] => {
    const rawSkills = activeBot
      ? pluginsStore.getSkillsForBot(activeBot.id)
      : pluginsStore.skills;
    const list: SkillCandidate[] = [];
    for (const skill of rawSkills) {
      if (skill.shadowedBy || !skill.enabled) continue;
      if (activeBot && !isSkillEnabledForBot(skill.name, activeBot)) continue;
      list.push({
        name: skill.name,
        description: skill.description,
        sourceLayer: skill.sourceLayer,
        pluginId: skill.pluginId,
      });
    }
    return list;
  });

  let skillCandidates = $derived.by((): SkillCandidate[] => {
    if (!skillTrigger) return [];
    const q = skillTrigger.query;
    return availableSkills
      .filter(
        (skill) =>
          !q ||
          skill.name.toLowerCase().includes(q) ||
          skill.description.toLowerCase().includes(q),
      )
      .slice(0, 8);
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

  function caretOffsetFromPoint(
    textarea: HTMLTextAreaElement,
    x: number,
    y: number,
  ): number | null {
    const doc = textarea.ownerDocument as Document & {
      caretPositionFromPoint?: (
        x: number,
        y: number,
      ) => { offsetNode: Node; offset: number } | null;
      caretRangeFromPoint?: (x: number, y: number) => Range | null;
    };
    const belongs = (node: Node): boolean => node === textarea || textarea.contains(node);
    const position = doc.caretPositionFromPoint?.(x, y);
    if (position && belongs(position.offsetNode)) return position.offset;
    const range = doc.caretRangeFromPoint?.(x, y);
    if (range && belongs(range.startContainer)) return range.startOffset;
    return null;
  }

  function handleComposerMouseMove(e: MouseEvent): void {
    const el = e.currentTarget as HTMLTextAreaElement;
    const host = el.parentElement;
    const offset = caretOffsetFromPoint(el, e.clientX, e.clientY);
    if (!host || offset == null) {
      skillPointer = null;
      return;
    }
    const box = host.getBoundingClientRect();
    skillPointer = {
      offset,
      x: e.clientX - box.left,
      y: e.clientY - box.top,
    };
  }

  function handleComposerScroll(e: Event): void {
    const el = e.currentTarget as HTMLTextAreaElement;
    composerScrollTop = el.scrollTop;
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
    void conversationsStore.setModelSelection(conversation.id, next).catch((err) => {
      uiStore.globalError =
        err instanceof Error ? err.message : 'Failed to save model selection';
    });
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
      composerScrollTop = 0;
      skillPointer = null;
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
      unattachedApprovals.length === 0 &&
      pausedTraces.length === 0 &&
      queuedTurns.length === 0 &&
      !channelSettingsOpen,
  );

  function applyStarterPrompt(item: StarterPrompt): void {
    composerText = item.prompt;
    cursorPos = item.prompt.length;
    promptHistoryState = createPromptHistoryState();
    queueMicrotask(() => {
      if (composerTextarea) {
        composerTextarea.focus();
        composerTextarea.setSelectionRange(item.prompt.length, item.prompt.length);
      }
    });
  }

  function insertTriggerToken(token: '@' | '/'): void {
    const needsSpace = composerText.length > 0 && !/\s$/.test(composerText);
    const nextText = `${composerText}${needsSpace ? ' ' : ''}${token}`;
    composerText = nextText;
    cursorPos = nextText.length;
    promptHistoryState = createPromptHistoryState();
    queueMicrotask(() => {
      if (composerTextarea) {
        composerTextarea.focus();
        composerTextarea.setSelectionRange(nextText.length, nextText.length);
      }
    });
  }
</script>

{#snippet composerBox()}
  <div class="w-full">
    {#if queuedTurns.length > 0}
      <div
        class="mb-2.5 space-y-1.5 rounded-2xl border border-base-content/8 bg-base-200/85 px-3.5 py-2.5 text-[12px]"
      >
        <div class="flex items-center gap-1.5 text-[11px] font-medium text-base-content/50">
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
      class="floating-composer rounded-2xl bg-base-200/95 px-4 pt-3.5 pb-2.5 transition-all focus-within:ring-1 focus-within:ring-primary/55"
    >
      <SkillComposerMirror
        text={composerText}
        skills={availableSkills}
        excludeStart={skillTrigger?.startIndex}
        excludeEnd={skillTrigger?.endIndex}
        scrollTop={composerScrollTop}
        pointer={skillPointer}
      >
        <textarea
          bind:this={composerTextarea}
          rows="2"
          bind:value={composerText}
          oninput={handleComposerInput}
          onclick={updateCursor}
          onkeyup={updateCursor}
          onkeydown={handleKeydown}
          onmousemove={handleComposerMouseMove}
          onmouseleave={() => (skillPointer = null)}
          onscroll={handleComposerScroll}
          placeholder={composerPlaceholder}
          disabled={!conversation}
          aria-label={isChannel && conversation
            ? `Message #${conversation.title}`
            : activeBot
              ? `Message @${activeBot.slug}`
              : 'Message'}
          class="composer-input relative z-[1]"
        ></textarea>
      </SkillComposerMirror>

      <div class="mt-2 flex min-w-0 items-center justify-between gap-2">
        <div class="flex shrink-0 items-center gap-1">
          <button
            type="button"
            disabled={!conversation}
            onclick={() => insertTriggerToken('/')}
            class="flex h-7 w-7 items-center justify-center rounded-full text-base-content/60 transition-colors hover:bg-base-300/70 hover:text-base-content disabled:opacity-40"
            title="Insert Skill (/)"
            aria-label="Insert Skill"
          >
            <Slash class="h-3.5 w-3.5" />
          </button>
          {#if isChannel}
            <button
              type="button"
              disabled={!conversation}
              onclick={() => insertTriggerToken('@')}
              class="flex h-7 w-7 items-center justify-center rounded-full text-base-content/60 transition-colors hover:bg-base-300/70 hover:text-base-content disabled:opacity-40"
              title="Mention a Bot (@)"
              aria-label="Mention a Bot"
            >
              <AtSign class="h-3.5 w-3.5" />
            </button>
          {/if}
        </div>

        <div class="flex min-w-0 flex-1 items-center justify-end gap-1.5">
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

          {#if activeTurn && composerText.trim()}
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
            disabled={!composerText.trim() || sending || !conversation}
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
        </div>
      </div>
    </div>
  </div>
{/snippet}

<div
  class="relative flex h-full min-h-0 min-w-0 flex-col {isEmptyHero
    ? 'ambient-glow-hero'
    : 'ambient-glow-subtle'}"
>
  {#if !isEmptyHero}
    <!-- Whisper-quiet context header once conversation has messages or settings drawer open -->
    <header class="flex min-h-13 min-w-0 shrink-0 items-stretch">
      {#if !uiStore.leftRailOpen}
        <div class="w-48 shrink-0"></div>
      {/if}
      <div
        class="titlebar-drag flex min-w-0 flex-1 items-center py-2.5 {uiStore.leftRailOpen
          ? 'pl-6'
          : ''}"
      >
      <div class="titlebar-no-drag flex min-w-0 items-center gap-2">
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
              {memberBots.length} {memberBots.length === 1 ? 'Bot' : 'Bots'}
            </span>
          </button>

          {#if activeTurns.length > 0}
            <Badge tone="accent">
              <span class="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-primary"></span>
              {activeTurns.length} running
            </Badge>
          {/if}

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
            class="flex h-7 w-7 items-center justify-center rounded-lg text-base-content/50 transition-colors hover:bg-base-200/80 hover:text-base-content {channelSettingsOpen
              ? 'bg-base-200 text-base-content'
              : ''}"
            title="Channel Settings"
            aria-label="Channel Settings"
          >
            <Settings2 class="h-3.5 w-3.5" />
          </button>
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
              status={botStatus}
              size="xs"
            />
            <span class="truncate text-[14px] font-semibold tracking-tight text-base-content">
              {activeBot.name}
            </span>
          </button>

          {#if botStatus === 'thinking'}
            <span class="inline-flex items-center gap-1.5 text-[11px] text-primary">
              <span class="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-primary"></span>
              Thinking
            </span>
          {:else if botStatus === 'waiting_approval'}
            <Badge tone="warn">Waiting Approval</Badge>
          {:else if botStatus === 'error'}
            <Badge tone="err">Error</Badge>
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
      </div>
      </div>
      <div class="shrink-0" style:width="var(--top-right-chrome, 8rem)"></div>
    </header>
  {/if}

  {#if isChannel && conversation && channelSettingsOpen}
    <div
      class="floating-panel mx-6 mb-3 rounded-2xl border border-base-content/8 bg-base-200/95 p-4 text-[12px]"
    >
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
            <Button
              variant="secondary"
              size="xs"
              disabled={savingChannel || deletingChannel}
              onclick={saveTopic}
            >
              Save Topic
            </Button>
          </div>
        </div>
      </div>
      <div class="mt-3 space-y-2 border-t border-base-content/8 pt-3">
        {#if confirmingDelete}
          <p>
            Delete <strong>#{conversation.title}</strong> and all its messages and Threads? This
            can’t be undone.
          </p>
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
              }}>Cancel</Button
            >
            <Button
              variant="danger"
              size="xs"
              disabled={deletingChannel || savingChannel}
              onclick={deleteChannel}
            >
              {deletingChannel ? 'Deleting…' : 'Delete permanently'}
            </Button>
          </div>
        {:else}
          <Button
            variant="danger"
            size="xs"
            disabled={deletingChannel || savingChannel}
            onclick={() => (confirmingDelete = true)}
          >
            Delete Channel
          </Button>
        {/if}
      </div>
    </div>
  {/if}

  {#if isEmptyHero}
    <!-- Centered Hero + Centered Composer over ambient cobalt glow -->
    <div class="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-6 py-12">
      <div class="flex w-full max-w-[680px] flex-col items-center">
        {#if isChannel && conversation}
          <h1 class="text-center text-[26px] font-normal tracking-tight text-base-content sm:text-[28px]">
            #{conversation.title}
          </h1>
          {#if conversation.topic}
            <p class="mt-1.5 max-w-md text-center text-[13px] text-base-content/55">
              {conversation.topic}
            </p>
          {/if}
          <div class="mt-2 flex flex-wrap items-center justify-center gap-2 text-[12px] text-base-content/45">
            {#if memberBots.length > 0}
              <span class="font-mono-tabular">
                {memberBots.map((b) => `@${b.slug}`).join(' · ')}
              </span>
            {:else}
              <span>No member Bots yet</span>
            {/if}
            <button
              type="button"
              onclick={() => (channelSettingsOpen = true)}
              class="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[11.5px] text-base-content/55 transition-colors hover:bg-base-200/80 hover:text-base-content"
            >
              <Settings2 class="h-3 w-3" />
              <span>Settings</span>
            </button>
          </div>
        {:else if activeBot}
          <h1 class="text-center text-[26px] font-normal tracking-tight text-base-content sm:text-[28px]">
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
              status={botStatus}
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
                  <FolderOpen class="h-4 w-4 shrink-0 text-base-content/40 transition-colors group-hover:text-primary" />
                {:else if starter.icon === 'users'}
                  <Users class="h-4 w-4 shrink-0 text-base-content/40 transition-colors group-hover:text-primary" />
                {:else if starter.icon === 'terminal'}
                  <Terminal class="h-4 w-4 shrink-0 text-base-content/40 transition-colors group-hover:text-primary" />
                {:else}
                  <Sparkles class="h-4 w-4 shrink-0 text-base-content/40 transition-colors group-hover:text-primary" />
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
      <div class="mx-auto max-w-[740px]">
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
          class="floating-pill pointer-events-auto inline-flex items-center gap-1.5 rounded-full border border-base-content/10 bg-base-200/95 px-3 py-1.5 text-[11px] font-medium text-base-content/80 transition-colors hover:bg-base-300"
        >
          <ArrowDown class="h-3 w-3" />
          Jump to latest
        </button>
      </div>
    {/if}

    <!-- Bottom-anchored floating composer -->
    <div class="shrink-0 px-4 pt-1 pb-5 sm:px-6">
      <div class="mx-auto w-full max-w-[740px]">
        {@render composerBox()}
      </div>
    </div>
  {/if}
</div>
