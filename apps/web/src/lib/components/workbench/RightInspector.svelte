<script lang="ts">
  import {
    Blocks,
    BookOpen,
    Check,
    FileText,
    Hash,
    MessageSquare,
    Pencil,
    Shield,
    Users,
    X,
  } from '@lucide/svelte';
  import { projectChatCodeSessions, projectTreeChildCodeSessions } from '$lib/chat-code-sessions';
  import { countEnabledMcpForBot, isSkillEnabledForBot } from '$lib/plugins-helpers';
  import {
    botPresenceAvatarProps,
    computePendingApprovalCountsForRail,
    findRootCodeSessionId,
    isStandaloneTreeContextKey,
    resolveBotPresence,
  } from '$lib/workbench-state';
  import { approvalsStore } from '$lib/stores/approvals.svelte';
  import { codeSessionsStore } from '$lib/stores/code-sessions.svelte';
  import { conversationsStore } from '$lib/stores/conversations.svelte';
  import { pluginsStore } from '$lib/stores/plugins.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import WorktreeInspector from '$lib/components/code/WorktreeInspector.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';
  import BotAvatar from '$lib/components/ui/BotAvatar.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import ModelIcon from '$lib/components/ui/ModelIcon.svelte';
  import WorkingIndicator from '$lib/components/ui/WorkingIndicator.svelte';
  import { deriveSessionsChipWorkingStatus } from '$lib/working-status';
  import ConversationCodeSessionsPanel from './ConversationCodeSessionsPanel.svelte';
  import FileBrowser from './FileBrowser.svelte';
  import ThreadTabStrip from './ThreadTabStrip.svelte';
  import ThreadView from './ThreadView.svelte';

  let selectedBot = $derived(
    workspaceStore.bots.find((b) => b.id === uiStore.selectedBotId) ?? null,
  );
  let selectedCodeSession = $derived(codeSessionsStore.getSession(uiStore.selectedCodeSessionId));
  let isCodeInspector = $derived(
    uiStore.activeView === 'code_session' && Boolean(selectedCodeSession),
  );
  let selectedConversation = $derived(
    conversationsStore.findById(uiStore.selectedConversationId) ?? null,
  );
  let sessionsScopedConversation = $derived(
    uiStore.sessionsScopeConversationId
      ? (conversationsStore.findById(uiStore.sessionsScopeConversationId) ?? selectedConversation)
      : selectedConversation,
  );
  let hasWorktreeMounts = $derived(
    Boolean(selectedCodeSession && selectedCodeSession.mounts.length > 0),
  );
  let hasConversationTabContext = $derived(
    Boolean(
      isCodeInspector &&
      uiStore.activeTabContextKey &&
      !isStandaloneTreeContextKey(uiStore.activeTabContextKey) &&
      sessionsScopedConversation,
    ),
  );
  let standaloneInspectorRoot = $derived.by(() => {
    if (!isCodeInspector || hasConversationTabContext || !selectedCodeSession) return null;
    const rootId = findRootCodeSessionId(selectedCodeSession.id, codeSessionsStore.sessions);
    return rootId ? (codeSessionsStore.getSession(rootId) ?? null) : null;
  });
  let hasAgentsInspectorContext = $derived(
    hasConversationTabContext || Boolean(standaloneInspectorRoot),
  );
  let sessionsScopedParent = $derived(
    sessionsScopedConversation?.parentConversationId
      ? (conversationsStore.findById(sessionsScopedConversation.parentConversationId) ?? null)
      : null,
  );
  let sessionsScopedBot = $derived(
    sessionsScopedConversation?.kind === 'channel'
      ? null
      : sessionsScopedConversation?.kind === 'thread'
        ? sessionsScopedParent?.kind === 'direct_chat' && sessionsScopedParent.defaultResponderBotId
          ? (workspaceStore.bots.find((b) => b.id === sessionsScopedParent.defaultResponderBotId) ??
            null)
          : null
        : (selectedBot ??
          (sessionsScopedConversation?.kind === 'direct_chat' &&
          sessionsScopedConversation.defaultResponderBotId
            ? (workspaceStore.bots.find(
                (b) => b.id === sessionsScopedConversation.defaultResponderBotId,
              ) ?? null)
            : null)),
  );
  let sessionsProjection = $derived(
    standaloneInspectorRoot
      ? projectTreeChildCodeSessions({
          rootCodeSessionId: standaloneInspectorRoot.id,
          sessions: codeSessionsStore.sessions,
          approvals: approvalsStore.approvals,
          approvalsHydrated: approvalsStore.hydrated,
        })
      : projectChatCodeSessions({
          conversationId: sessionsScopedConversation?.id ?? '',
          conversationKind:
            sessionsScopedConversation?.kind ?? (sessionsScopedBot ? 'direct_chat' : 'channel'),
          parentConversationKind: sessionsScopedParent?.kind ?? null,
          directChatBotId:
            sessionsScopedConversation?.kind === 'direct_chat' ||
            (!sessionsScopedConversation && sessionsScopedBot)
              ? (sessionsScopedBot?.id ?? sessionsScopedConversation?.defaultResponderBotId ?? null)
              : null,
          sessions: codeSessionsStore.sessions,
          approvals: approvalsStore.approvals,
          approvalsHydrated: approvalsStore.hydrated,
        }),
  );
  let sessionsChipStatus = $derived(
    deriveSessionsChipWorkingStatus({
      projection: sessionsProjection,
      streamingBySession: codeSessionsStore.streamingBySession,
      messagesBySession: codeSessionsStore.messagesBySession,
    }),
  );
  let selectedBotProfile = $derived(
    selectedBot
      ? workspaceStore.profiles.find((p) => p.id === selectedBot.defaultProviderProfileId)
      : null,
  );
  let selectedBotCodeProfile = $derived(
    selectedBot?.defaultCodeProviderProfileId
      ? workspaceStore.profiles.find((p) => p.id === selectedBot.defaultCodeProviderProfileId)
      : null,
  );
  let hasBotImplementorDefaults = $derived(
    Boolean(
      selectedBot?.defaultCodeProviderProfileId ||
      selectedBot?.defaultCodeModel ||
      selectedBot?.defaultCodeReasoningLevel,
    ),
  );
  let channelMemberIds = $derived.by(() => {
    if (!selectedConversation || selectedConversation.kind !== 'channel') return new Set<string>();
    const members = conversationsStore.membersByConversation[selectedConversation.id] ?? [];
    return new Set(members.filter((m) => m.actorKind === 'bot').map((m) => m.actorId));
  });
  let channelMembers = $derived(workspaceStore.bots.filter((b) => channelMemberIds.has(b.id)));
  let savingChannel = $state(false);
  let confirmingDelete = $state(false);
  let deletingChannel = $state(false);
  let deleteError = $state<string | null>(null);
  let settingsError = $state<string | null>(null);
  let topicDraft = $state('');
  let topicConversationId = '';

  $effect(() => {
    if (selectedConversation?.kind !== 'channel') {
      if (topicConversationId !== '') topicConversationId = '';
      return;
    }
    if (selectedConversation.id === topicConversationId) return;
    topicConversationId = selectedConversation.id;
    topicDraft = selectedConversation.topic ?? '';
    confirmingDelete = false;
    deleteError = null;
    settingsError = null;
  });

  let topicDirty = $derived(
    selectedConversation?.kind === 'channel' &&
      topicDraft.trim() !== (selectedConversation.topic ?? '').trim(),
  );

  async function toggleChannelMember(botId: string): Promise<void> {
    const conversation = selectedConversation;
    if (!conversation || conversation.kind !== 'channel' || savingChannel || deletingChannel)
      return;
    savingChannel = true;
    settingsError = null;
    try {
      if (channelMemberIds.has(botId)) {
        await conversationsStore.removeMember(conversation.id, botId);
      } else {
        await conversationsStore.addMember(conversation.id, botId);
      }
    } catch (error) {
      settingsError = error instanceof Error ? error.message : 'Failed to update Channel members';
    } finally {
      savingChannel = false;
    }
  }

  async function updateDefaultResponder(botId: string): Promise<void> {
    const conversation = selectedConversation;
    if (!conversation || conversation.kind !== 'channel' || savingChannel || deletingChannel)
      return;
    savingChannel = true;
    settingsError = null;
    try {
      await conversationsStore.updateConversation(conversation.id, {
        defaultResponderBotId: botId || null,
      });
    } catch (error) {
      settingsError = error instanceof Error ? error.message : 'Failed to update default responder';
    } finally {
      savingChannel = false;
    }
  }

  async function saveTopic(): Promise<void> {
    const conversation = selectedConversation;
    if (!conversation || conversation.kind !== 'channel' || savingChannel || deletingChannel)
      return;
    savingChannel = true;
    settingsError = null;
    try {
      await conversationsStore.updateConversation(conversation.id, {
        topic: topicDraft.trim(),
      });
    } catch (error) {
      settingsError = error instanceof Error ? error.message : 'Failed to save Channel topic';
    } finally {
      savingChannel = false;
    }
  }

  async function deleteChannel(): Promise<void> {
    const conversation = selectedConversation;
    if (conversation?.kind !== 'channel' || deletingChannel || savingChannel) return;
    const id = conversation.id;
    deletingChannel = true;
    deleteError = null;
    try {
      const deleted = await conversationsStore.deleteChannel(id);
      uiStore.clearDeletedConversations(deleted);
      void approvalsStore.hydrate().catch(() => {});
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to delete Channel';
      if (uiStore.selectedConversationId === id) deleteError = message;
      else uiStore.globalError = message;
    } finally {
      deletingChannel = false;
    }
  }
  let conversationThreads = $derived(
    selectedConversation ? conversationsStore.threadsForConversation(selectedConversation.id) : [],
  );
  let openThreadIds = $derived(uiStore.getOpenThreadIds(selectedConversation?.id ?? null));
  let openThreads = $derived(
    openThreadIds
      .map((id) => conversationsStore.findById(id))
      .filter(
        (thread): thread is NonNullable<typeof thread> =>
          thread != null && thread.parentConversationId === selectedConversation?.id,
      ),
  );
  let hasOpenThreads = $derived(openThreadIds.length > 0);
  let hasUnseenOpenThreads = $derived(openThreadIds.some((id) => uiStore.isThreadUnseen(id)));
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- non-reactive load-attempt guard so failed Thread opens do not retry in a loop
  const threadLoadAttempted = new Set<string>();

  $effect(() => {
    const ids = openThreadIds;
    for (const threadId of [...threadLoadAttempted]) {
      if (!ids.includes(threadId)) threadLoadAttempted.delete(threadId);
    }
    for (const threadId of ids) {
      if (threadLoadAttempted.has(threadId)) continue;
      if (conversationsStore.loadingByConversation[threadId]) continue;
      threadLoadAttempted.add(threadId);
      void conversationsStore.openConversation(threadId).catch(() => {});
    }
  });

  async function openThreadTab(threadId: string): Promise<void> {
    const parentId = selectedConversation?.id ?? null;
    const result = uiStore.openThread(threadId, parentId);
    if (!result.opened) return;
    await conversationsStore.openConversation(threadId).catch(() => {});
  }
  let selectedBotActiveMcpCount = $derived(
    selectedBot ? countEnabledMcpForBot(pluginsStore.mcpServers, selectedBot) : 0,
  );
  let selectedBotActiveSkillsCount = $derived.by(() => {
    if (!selectedBot) return 0;
    const list = pluginsStore.getSkillsForBot(selectedBot.id);
    return list.filter(
      (s) => !s.shadowedBy && s.enabled && isSkillEnabledForBot(s.name, selectedBot),
    ).length;
  });
  let railPendingApprovalCounts = $derived(
    computePendingApprovalCountsForRail({
      approvals: approvalsStore.pendingApprovals,
      approvalsHydrated: approvalsStore.hydrated,
      codeSessions: codeSessionsStore.sessions,
      channels: conversationsStore.channels,
    }),
  );
  let selectedBotPresence = $derived(
    selectedBot
      ? resolveBotPresence({
          botId: selectedBot.id,
          runtimeStatus: conversationsStore.botStatuses[selectedBot.id],
          pendingApprovalCount: railPendingApprovalCounts.byBot[selectedBot.id] ?? 0,
          sessions: codeSessionsStore.sessions,
        })
      : 'idle',
  );
  let selectedBotAvatar = $derived(botPresenceAvatarProps(selectedBotPresence));
</script>

<aside
  class="floating-panel flex h-full w-[312px] xl:w-[348px] shrink-0 flex-col rounded-2xl border border-base-content/8 bg-base-200/95 p-3.5 text-[13px]"
>
  {#if isCodeInspector && selectedCodeSession}
    {#if hasAgentsInspectorContext && hasWorktreeMounts}
      <div class="mb-3 flex items-center gap-1.5">
        <div
          class="flex min-w-0 flex-1 items-center gap-0.5 rounded-xl border border-base-content/6 bg-base-100/70 p-0.5"
        >
          <button
            type="button"
            onclick={() => uiStore.setCodeInspectorTab('worktree')}
            data-testid="code-inspector-tab-worktree"
            class="flex flex-auto items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-[11.5px] font-medium whitespace-nowrap transition-colors {uiStore.codeInspectorTab ===
            'worktree'
              ? 'bg-base-300/90 text-base-content'
              : 'text-base-content/55 hover:text-base-content'}"
          >
            <span>Worktree</span>
          </button>
          <button
            type="button"
            onclick={() => uiStore.setCodeInspectorTab('sessions')}
            data-testid="code-inspector-tab-sessions"
            class="flex flex-auto items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-[11.5px] font-medium whitespace-nowrap transition-colors {uiStore.codeInspectorTab ===
            'sessions'
              ? 'bg-base-300/90 text-base-content'
              : 'text-base-content/55 hover:text-base-content'}"
          >
            <span>Agents</span>
            {#if sessionsProjection.chip.visible}
              <WorkingIndicator status={sessionsChipStatus} variant="dot" size="xs" />
            {/if}
          </button>
        </div>

        <button
          type="button"
          onclick={() => uiStore.closeInspector()}
          class="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-base-content/45 transition-colors hover:bg-base-300/70 hover:text-base-content"
          title="Close Inspector (Cmd+\)"
          aria-label="Close Inspector"
        >
          <X class="h-3.5 w-3.5" />
        </button>
      </div>

      {#if uiStore.codeInspectorTab === 'sessions'}
        <ConversationCodeSessionsPanel
          conversation={hasConversationTabContext ? sessionsScopedConversation : null}
          standaloneRoot={standaloneInspectorRoot}
          bot={hasConversationTabContext ? sessionsScopedBot : null}
          parentConversationKind={hasConversationTabContext
            ? (sessionsScopedParent?.kind ?? null)
            : null}
        />
      {:else}
        <WorktreeInspector session={selectedCodeSession} />
      {/if}
    {:else if hasAgentsInspectorContext && !hasWorktreeMounts}
      <div class="mb-2.5 flex items-center justify-between gap-2">
        <div class="truncate text-[12px] font-semibold text-base-content">Agents</div>
        <button
          type="button"
          onclick={() => uiStore.closeInspector()}
          class="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-base-content/45 transition-colors hover:bg-base-300/70 hover:text-base-content"
          title="Close Inspector (Cmd+\)"
          aria-label="Close Inspector"
        >
          <X class="h-3.5 w-3.5" />
        </button>
      </div>
      <ConversationCodeSessionsPanel
        conversation={hasConversationTabContext ? sessionsScopedConversation : null}
        standaloneRoot={standaloneInspectorRoot}
        bot={hasConversationTabContext ? sessionsScopedBot : null}
        parentConversationKind={hasConversationTabContext
          ? (sessionsScopedParent?.kind ?? null)
          : null}
      />
    {:else if hasWorktreeMounts}
      <div class="mb-2.5 flex items-center justify-between gap-2">
        <div class="truncate text-[12px] font-semibold text-base-content">Worktree Inspector</div>
        <button
          type="button"
          onclick={() => uiStore.closeInspector()}
          class="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-base-content/45 transition-colors hover:bg-base-300/70 hover:text-base-content"
          title="Close Inspector (Cmd+\)"
          aria-label="Close Inspector"
        >
          <X class="h-3.5 w-3.5" />
        </button>
      </div>
      <WorktreeInspector session={selectedCodeSession} />
    {:else}
      <div class="mb-2.5 flex items-center justify-between gap-2">
        <div class="truncate text-[12px] font-semibold text-base-content">Workspace Files</div>
        <button
          type="button"
          onclick={() => uiStore.closeInspector()}
          class="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-base-content/45 transition-colors hover:bg-base-300/70 hover:text-base-content"
          title="Close Inspector (Cmd+\)"
          aria-label="Close Inspector"
        >
          <X class="h-3.5 w-3.5" />
        </button>
      </div>
      <FileBrowser />
    {/if}
  {:else}
    <div class="mb-3 flex items-center gap-1.5">
      <div
        class="flex min-w-0 flex-1 items-center gap-0.5 rounded-xl border border-base-content/6 bg-base-100/70 p-0.5"
      >
        <button
          type="button"
          onclick={() => uiStore.openSessionsInspector(null)}
          class="flex flex-auto items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-[11.5px] font-medium whitespace-nowrap transition-colors {uiStore.inspectorTab ===
          'sessions'
            ? 'bg-base-300/90 text-base-content'
            : 'text-base-content/55 hover:text-base-content'}"
        >
          <span>Agents</span>
          {#if sessionsProjection.chip.visible}
            <WorkingIndicator status={sessionsChipStatus} variant="dot" size="xs" />
          {/if}
        </button>
        <button
          type="button"
          onclick={() => uiStore.setInspectorTab('details')}
          class="flex flex-auto items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-[11.5px] font-medium whitespace-nowrap transition-colors {uiStore.inspectorTab ===
          'details'
            ? 'bg-base-300/90 text-base-content'
            : 'text-base-content/55 hover:text-base-content'}"
        >
          <span>Details</span>
        </button>
        <button
          type="button"
          onclick={() => uiStore.setInspectorTab('thread')}
          class="flex flex-auto items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-[11.5px] font-medium whitespace-nowrap transition-colors {uiStore.inspectorTab ===
          'thread'
            ? 'bg-base-300/90 text-base-content'
            : 'text-base-content/55 hover:text-base-content'}"
        >
          <span>Threads</span>
          {#if hasOpenThreads || hasUnseenOpenThreads}
            <span class="inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-primary"></span>
          {/if}
        </button>
        <button
          type="button"
          onclick={() => uiStore.setInspectorTab('files')}
          class="flex flex-auto items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-[11.5px] font-medium whitespace-nowrap transition-colors {uiStore.inspectorTab ===
          'files'
            ? 'bg-base-300/90 text-base-content'
            : 'text-base-content/55 hover:text-base-content'}"
        >
          <span>Files</span>
        </button>
      </div>

      <button
        type="button"
        onclick={() => uiStore.closeInspector()}
        class="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-base-content/45 transition-colors hover:bg-base-300/70 hover:text-base-content"
        title="Close Inspector (Cmd+\)"
        aria-label="Close Inspector"
      >
        <X class="h-3.5 w-3.5" />
      </button>
    </div>

    {#if uiStore.inspectorTab === 'sessions'}
      <ConversationCodeSessionsPanel
        conversation={sessionsScopedConversation}
        bot={sessionsScopedBot}
        parentConversationKind={sessionsScopedParent?.kind ?? null}
        onBackToThread={sessionsScopedConversation?.kind === 'thread'
          ? () => {
              const thread = sessionsScopedConversation;
              if (thread?.kind !== 'thread') return;
              uiStore.openThread(thread.id, thread.parentConversationId);
            }
          : undefined}
      />
    {:else if uiStore.inspectorTab === 'files'}
      <FileBrowser />
    {/if}
    {#if selectedConversation && openThreads.length > 0}
      <div
        class="flex min-h-0 flex-1 flex-col {uiStore.inspectorTab === 'thread' ? '' : 'hidden'}"
        inert={uiStore.inspectorTab !== 'thread'}
        aria-hidden={uiStore.inspectorTab !== 'thread'}
      >
        <ThreadTabStrip
          parentConversationId={selectedConversation.id}
          threads={conversationThreads}
          onOpenThread={openThreadTab}
        />
        {#if openThreads.length > 0}
          <div class="flex min-h-0 flex-1 flex-col">
            {#each openThreads as thread (thread.id)}
              <div
                class="flex min-h-0 flex-1 flex-col {uiStore.activeThreadId === thread.id
                  ? ''
                  : 'hidden'}"
                inert={uiStore.activeThreadId !== thread.id}
              >
                <ThreadView {thread} active={uiStore.activeThreadId === thread.id} />
              </div>
            {/each}
          </div>
        {:else}
          <div class="flex flex-1 flex-col justify-between">
            <div class="space-y-2.5 overflow-y-auto">
              {#if conversationThreads.length > 0}
                <div class="px-1 text-[11px] font-medium tracking-wide text-base-content/45">
                  Active Threads
                </div>
                {#each conversationThreads as t (t.id)}
                  <button
                    type="button"
                    onclick={() => void openThreadTab(t.id)}
                    class="flex w-full items-center gap-2 rounded-xl border border-base-content/7 bg-base-100/80 px-3 py-2.5 text-left text-[12px] transition-colors hover:bg-base-100"
                  >
                    <MessageSquare class="h-3.5 w-3.5 shrink-0 text-primary" />
                    <span class="truncate text-base-content">{t.title}</span>
                  </button>
                {/each}
              {:else}
                <p class="px-1 pt-2 text-[12px] leading-relaxed text-base-content/50">
                  Hover any message in a Channel or Direct Chat and click
                  <span class="font-medium text-base-content/80">Reply in Thread</span> to branch a focused
                  sub-conversation here.
                </p>
              {/if}
            </div>
          </div>
        {/if}
      </div>
    {:else if uiStore.inspectorTab === 'thread'}
      <div class="flex min-h-0 flex-1 flex-col">
        <ThreadTabStrip
          parentConversationId={selectedConversation?.id ?? null}
          threads={conversationThreads}
          onOpenThread={openThreadTab}
        />
        <div class="flex flex-1 flex-col justify-between">
          <div class="space-y-2.5 overflow-y-auto">
            {#if conversationThreads.length > 0}
              <div class="px-1 text-[11px] font-medium tracking-wide text-base-content/45">
                Active Threads
              </div>
              {#each conversationThreads as t (t.id)}
                <button
                  type="button"
                  onclick={() => void openThreadTab(t.id)}
                  class="flex w-full items-center gap-2 rounded-xl border border-base-content/7 bg-base-100/80 px-3 py-2.5 text-left text-[12px] transition-colors hover:bg-base-100"
                >
                  <MessageSquare class="h-3.5 w-3.5 shrink-0 text-primary" />
                  <span class="truncate text-base-content">{t.title}</span>
                </button>
              {/each}
            {:else}
              <p class="px-1 pt-2 text-[12px] leading-relaxed text-base-content/50">
                Hover any message in a Channel or Direct Chat and click
                <span class="font-medium text-base-content/80">Reply in Thread</span> to branch a focused
                sub-conversation here.
              </p>
            {/if}
          </div>
        </div>
      </div>
    {/if}
    {#if uiStore.inspectorTab === 'details'}
      {#if selectedConversation?.kind === 'channel' && uiStore.activeView === 'chat'}
        <div class="min-h-0 flex-1 space-y-3.5 overflow-y-auto">
          <div class="rounded-xl border border-base-content/7 bg-base-100/75 p-4">
            <div class="flex items-center gap-3">
              <div
                class="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-base-200 text-base-content/75 ring-1 ring-base-content/6"
              >
                <Hash class="h-4.5 w-4.5" />
              </div>
              <div class="min-w-0 truncate text-[14px] font-semibold text-base-content">
                #{selectedConversation.title}
              </div>
            </div>

            <div class="mt-3.5 space-y-3 border-t border-base-content/6 pt-3 text-[12px]">
              <button
                type="button"
                onclick={() => uiStore.focusThreadsInspector()}
                class="flex w-full items-center justify-between rounded-lg px-0.5 py-0.5 text-left transition-colors hover:bg-base-200/80"
                data-testid="channel-details-threads"
              >
                <span class="text-base-content/50">Threads</span>
                <span class="font-mono-tabular text-base-content/75">
                  {conversationThreads.length}
                </span>
              </button>

              <div>
                <label
                  class="block text-[11px] font-medium text-base-content/55"
                  for="channel-topic"
                >
                  Topic
                </label>
                <div class="mt-1.5 flex items-center gap-1.5">
                  <input
                    id="channel-topic"
                    type="text"
                    bind:value={topicDraft}
                    placeholder="What this Channel is for"
                    disabled={savingChannel || deletingChannel}
                    class="input input-xs h-8 min-w-0 flex-1 rounded-xl bg-base-100 text-[12px]"
                  />
                  <Button
                    variant="secondary"
                    size="xs"
                    disabled={!topicDirty || savingChannel || deletingChannel}
                    onclick={saveTopic}
                  >
                    Save
                  </Button>
                </div>
              </div>

              <div>
                <label
                  class="block text-[11px] font-medium text-base-content/55"
                  for="channel-default-responder"
                >
                  Default Responder
                </label>
                <p class="mt-0.5 text-[11px] leading-snug text-base-content/40">
                  Replies when a message has no @mention
                </p>
                <select
                  id="channel-default-responder"
                  value={selectedConversation.defaultResponderBotId ?? ''}
                  onchange={(e) =>
                    updateDefaultResponder((e.currentTarget as HTMLSelectElement).value)}
                  disabled={savingChannel || deletingChannel}
                  class="select select-xs mt-1.5 h-8 w-full rounded-xl bg-base-100 text-[12px]"
                >
                  <option value="">None (@mention or @all only)</option>
                  {#each channelMembers as member (member.id)}
                    <option value={member.id}>@{member.slug} ({member.name})</option>
                  {/each}
                </select>
              </div>
            </div>
          </div>

          <div class="rounded-xl border border-base-content/7 bg-base-100/75 p-4">
            <div
              class="flex items-center gap-1.5 text-[11px] font-medium tracking-wide text-base-content/45"
            >
              <Users class="h-3 w-3" />
              Member Bots ({channelMembers.length})
            </div>
            <p class="mt-1 text-[11px] leading-snug text-base-content/40">
              Click a Bot to add or remove it.
            </p>
            {#if workspaceStore.bots.length === 0}
              <p class="mt-2 text-[12px] text-base-content/50">No Bots in this Workspace yet.</p>
            {:else}
              <div class="mt-2.5 space-y-1">
                {#each workspaceStore.bots as candidate (candidate.id)}
                  {@const isMember = channelMemberIds.has(candidate.id)}
                  <button
                    type="button"
                    disabled={savingChannel || deletingChannel}
                    onclick={() => toggleChannelMember(candidate.id)}
                    aria-pressed={isMember}
                    class="flex w-full items-center justify-between gap-2 rounded-lg px-1.5 py-1 text-left text-[12px] transition-colors disabled:opacity-60 {isMember
                      ? 'bg-primary/10 text-base-content ring-1 ring-primary/30'
                      : 'text-base-content/55 hover:bg-base-200/80 hover:text-base-content'}"
                  >
                    <span class="flex min-w-0 items-center gap-2">
                      <BotAvatar
                        avatar={candidate.avatar}
                        name={candidate.name}
                        seed={candidate.id}
                        status={conversationsStore.botStatuses[candidate.id] ?? 'idle'}
                        size="xs"
                        showStatusBadge={false}
                      />
                      <span class="font-mono-tabular truncate">@{candidate.slug}</span>
                    </span>
                    {#if isMember}
                      <Check class="h-3.5 w-3.5 shrink-0 text-primary" />
                    {/if}
                  </button>
                {/each}
              </div>
            {/if}
          </div>

          {#if settingsError}
            <p class="px-1 text-[12px] text-error" role="alert">{settingsError}</p>
          {/if}

          <div class="rounded-xl border border-base-content/7 bg-base-100/75 p-4">
            {#if confirmingDelete}
              <p class="text-[12px] leading-relaxed text-base-content/75">
                Delete <strong>#{selectedConversation.title}</strong> and all its messages and Threads?
                This can’t be undone.
              </p>
              {#if deleteError}
                <p class="mt-2 text-[12px] text-error" role="alert">{deleteError}</p>
              {/if}
              <div class="mt-3 flex gap-2">
                <Button
                  variant="secondary"
                  size="xs"
                  disabled={deletingChannel}
                  onclick={() => {
                    confirmingDelete = false;
                    deleteError = null;
                  }}
                >
                  Cancel
                </Button>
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
      {:else if selectedBot && uiStore.activeView === 'chat'}
        <div class="space-y-3.5 overflow-y-auto">
          <div class="rounded-xl border border-base-content/7 bg-base-100/75 p-4">
            <div class="flex min-w-0 items-center gap-3">
              <BotAvatar
                avatar={selectedBot.avatar}
                name={selectedBot.name}
                seed={selectedBot.id}
                status={selectedBotAvatar.status}
                working={selectedBotAvatar.working}
                size="lg"
                framed={true}
              />
              <div class="min-w-0">
                <div class="truncate text-[14px] font-semibold text-base-content">
                  {selectedBot.name}
                </div>
                <div class="font-mono-tabular truncate text-[11px] text-base-content/50">
                  @{selectedBot.slug}
                </div>
              </div>
            </div>

            {#if selectedBot.description}
              <p class="mt-2.5 text-[12px] leading-relaxed text-base-content/65">
                {selectedBot.description}
              </p>
            {/if}

            <div class="mt-3.5 space-y-2 border-t border-base-content/6 pt-3 text-[12px]">
              <div class="flex items-center justify-between gap-2">
                <span class="text-base-content/50">Autonomy</span>
                <Badge tone="accent">{selectedBot.autonomyPolicy.mode}</Badge>
              </div>
              <div class="flex items-center justify-between gap-2">
                <span class="text-base-content/50">Provider</span>
                <Badge tone="neutral">
                  {selectedBotProfile?.name ?? selectedBot.defaultProviderProfileId}
                </Badge>
              </div>
              {#if selectedBot.defaultModel}
                {@const botModelObj = selectedBotProfile?.modelCatalog?.models.find(
                  (m) => m.id === selectedBot.defaultModel,
                )}
                <div class="flex items-center justify-between gap-2">
                  <span class="text-base-content/50">Default Model</span>
                  <span
                    class="inline-flex min-w-0 items-center gap-1.5 text-[11px] text-base-content/80"
                  >
                    <ModelIcon
                      modelId={selectedBot.defaultModel}
                      modelName={botModelObj?.name}
                      driverId={selectedBotProfile?.driverId}
                      profileName={selectedBotProfile?.name}
                      class="h-3.5 w-3.5"
                    />
                    <span class="font-mono-tabular truncate">
                      {botModelObj?.name ?? selectedBot.defaultModel}
                    </span>
                  </span>
                </div>
              {/if}
              {#if selectedBot.defaultReasoningLevel}
                <div class="flex items-center justify-between gap-2">
                  <span class="text-base-content/50">Reasoning</span>
                  <Badge tone="neutral">{selectedBot.defaultReasoningLevel}</Badge>
                </div>
              {/if}
              {#if hasBotImplementorDefaults}
                {@const effectiveCodeProf = selectedBotCodeProfile ?? selectedBotProfile}
                {@const codeModelObj = selectedBot.defaultCodeModel
                  ? effectiveCodeProf?.modelCatalog?.models.find(
                      (m) => m.id === selectedBot.defaultCodeModel,
                    )
                  : null}
                <div class="space-y-1.5 border-t border-base-content/6 pt-2">
                  <div
                    class="text-[10.5px] font-medium tracking-wide text-base-content/45 uppercase"
                  >
                    Implementor Defaults
                  </div>
                  {#if selectedBot.defaultCodeProviderProfileId}
                    <div class="flex items-center justify-between gap-2">
                      <span class="text-base-content/50">Code Provider</span>
                      <Badge tone="neutral">
                        {selectedBotCodeProfile?.name ?? selectedBot.defaultCodeProviderProfileId}
                      </Badge>
                    </div>
                  {/if}
                  {#if selectedBot.defaultCodeModel}
                    <div class="flex items-center justify-between gap-2">
                      <span class="text-base-content/50">Code Model</span>
                      <span
                        class="inline-flex min-w-0 items-center gap-1.5 text-[11px] text-base-content/80"
                      >
                        <ModelIcon
                          modelId={selectedBot.defaultCodeModel}
                          modelName={codeModelObj?.name}
                          driverId={effectiveCodeProf?.driverId}
                          profileName={effectiveCodeProf?.name}
                          class="h-3.5 w-3.5"
                        />
                        <span class="font-mono-tabular truncate">
                          {codeModelObj?.name ?? selectedBot.defaultCodeModel}
                        </span>
                      </span>
                    </div>
                  {/if}
                  {#if selectedBot.defaultCodeReasoningLevel}
                    <div class="flex items-center justify-between gap-2">
                      <span class="text-base-content/50">Code Reasoning</span>
                      <Badge tone="neutral">{selectedBot.defaultCodeReasoningLevel}</Badge>
                    </div>
                  {/if}
                </div>
              {/if}
              <div class="flex items-center justify-between gap-2">
                <span class="text-base-content/50">Base Prompt</span>
                <Badge tone={selectedBot.overrideBasePrompt ? 'warn' : 'neutral'}>
                  {selectedBot.overrideBasePrompt ? 'Overridden' : 'Inherited'}
                </Badge>
              </div>
              <div class="flex items-center justify-between gap-2">
                <span class="text-base-content/50">Isolation</span>
                <Badge tone={selectedBot.isolationEnabled ? 'ok' : 'neutral'}>
                  <Shield class="h-3 w-3" />
                  {selectedBot.isolationEnabled ? 'Enabled' : 'Disabled'}
                </Badge>
              </div>
              <div class="flex items-center justify-between gap-2">
                <span class="text-base-content/50">MCP Servers</span>
                <span class="font-mono-tabular text-base-content/75">
                  {selectedBotActiveMcpCount} active
                </span>
              </div>
              <div class="flex items-center justify-between gap-2">
                <span class="text-base-content/50">Skills</span>
                <span class="font-mono-tabular text-base-content/75">
                  {selectedBotActiveSkillsCount} enabled
                </span>
              </div>
            </div>

            <div class="mt-3 space-y-1.5 border-t border-base-content/6 pt-2.5">
              <button
                type="button"
                onclick={() => uiStore.openEditBotModal(selectedBot.id, 'memory')}
                data-testid="inspector-open-bot-memory-btn"
                class="flex w-full items-center justify-center gap-1.5 rounded-xl border border-base-content/8 bg-base-200/80 px-3 py-1.5 text-[11px] font-medium text-base-content/80 transition-colors hover:bg-base-300/75 hover:text-base-content"
              >
                <BookOpen class="h-3.5 w-3.5" />
                <span>Memory &amp; Gardening</span>
              </button>
              <button
                type="button"
                onclick={() => uiStore.openEditBotModal(selectedBot.id)}
                class="flex w-full items-center justify-center gap-1.5 rounded-xl border border-base-content/8 bg-base-200/80 px-3 py-1.5 text-[11px] font-medium text-base-content/80 transition-colors hover:bg-base-300/75 hover:text-base-content"
              >
                <Pencil class="h-3.5 w-3.5" />
                <span>Edit Bot Settings</span>
              </button>
              <button
                type="button"
                onclick={() => uiStore.openPlugins()}
                class="flex w-full items-center justify-center gap-1.5 rounded-xl px-3 py-1.5 text-[11px] font-medium text-base-content/60 transition-colors hover:bg-base-300/60 hover:text-base-content"
              >
                <Blocks class="h-3.5 w-3.5" />
                <span>Manage Plugins &amp; MCP</span>
              </button>
            </div>
          </div>

          {#if selectedBot.instructions}
            <div class="rounded-xl border border-base-content/7 bg-base-100/75 p-4">
              <div
                class="flex items-center gap-1.5 text-[11px] font-medium tracking-wide text-base-content/45"
              >
                <FileText class="h-3 w-3" />
                Instructions
              </div>
              <p class="mt-2 text-[12px] leading-relaxed text-base-content/75">
                {selectedBot.instructions}
              </p>
            </div>
          {/if}
        </div>
      {:else if workspaceStore.workspace}
        <div class="rounded-xl border border-base-content/7 bg-base-100/75 p-4">
          <div class="text-[13px] font-semibold">{workspaceStore.workspace.name}</div>
          <div class="font-mono-tabular mt-1.5 break-all text-[11px] text-base-content/50">
            {workspaceStore.workspace.rootPath}
          </div>
        </div>
      {:else}
        <p class="px-1 text-[12px] leading-relaxed text-base-content/50">
          Select a Channel or Bot to inspect its members, Threads, and Workspace files.
        </p>
      {/if}
    {/if}
  {/if}
</aside>
