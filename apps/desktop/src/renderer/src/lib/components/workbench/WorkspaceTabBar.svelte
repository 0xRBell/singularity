<script lang="ts">
  import type { Bot, CodeSessionSummary, Conversation } from '@singularity/contracts';
  import { Hash, Pencil, Plus, X } from '@lucide/svelte';
  import { standaloneTreeContextKey } from '$lib/workbench-state';
  import { approvalsStore } from '$lib/stores/approvals.svelte';
  import { codeSessionsStore } from '$lib/stores/code-sessions.svelte';
  import { conversationsStore } from '$lib/stores/conversations.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import ConversationSessionsChip from '$lib/components/chat/ConversationSessionsChip.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';
  import BotAvatar from '$lib/components/ui/BotAvatar.svelte';

  interface Props {
    conversation?: Conversation | null;
    bot?: Bot | null;
    standaloneRoot?: CodeSessionSummary | null;
  }

  let { conversation = null, bot = null, standaloneRoot = null }: Props = $props();

  let isConversationMode = $derived(Boolean(conversation || bot));
  let isChannel = $derived(conversation?.kind === 'channel');
  let contextKey = $derived.by(() => {
    if (conversation) return conversation.id;
    if (standaloneRoot) return standaloneTreeContextKey(standaloneRoot.id);
    return null;
  });

  let openTabIds = $derived(uiStore.getOpenCodeSessionTabs(contextKey));
  let openSessions = $derived(
    openTabIds
      .map((id) => codeSessionsStore.getSession(id))
      .filter((s): s is CodeSessionSummary => Boolean(s)),
  );

  let activeTurns = $derived(
    conversation ? conversationsStore.getActiveTurns(conversation.id) : [],
  );
  let botStatus = $derived(bot ? (conversationsStore.botStatuses[bot.id] ?? 'idle') : 'idle');
  let memberCount = $derived.by(() => {
    if (!conversation || !isChannel) return 0;
    return (conversationsStore.membersByConversation[conversation.id] ?? []).filter(
      (m) => m.actorKind === 'bot',
    ).length;
  });

  let isAnchorActive = $derived(
    isConversationMode
      ? uiStore.activeView === 'chat'
      : Boolean(
          standaloneRoot &&
            uiStore.activeView === 'code_session' &&
            uiStore.selectedCodeSessionId === standaloneRoot.id,
        ),
  );
  let isNewTabActive = $derived(
    isConversationMode &&
      uiStore.activeView === 'new_code_session' &&
      uiStore.activeTabContextKey === contextKey,
  );

  function sessionDotClass(session: CodeSessionSummary): string {
    if (session.status === 'archived') return 'bg-base-content/25';
    const pendingApprovals = approvalsStore.hydrated
      ? approvalsStore.pendingForCodeSession(session.id).length
      : session.pendingApprovalCount;
    if (session.runtimeState === 'waiting_approval' || pendingApprovals > 0) {
      return 'bg-warning';
    }
    if (session.runtimeState === 'running') {
      return 'bg-primary animate-pulse';
    }
    if (session.lastTurnStatus === 'failed' || session.lastTurnStatus === 'interrupted') {
      return 'bg-error';
    }
    return 'border border-base-content/35 bg-transparent';
  }

  function activateAnchor(): void {
    if (isConversationMode) {
      uiStore.activateConversationTab();
      return;
    }
    if (standaloneRoot) {
      const projectId = standaloneRoot.mounts[0]?.worktree.projectId ?? null;
      uiStore.openStandaloneTreeTab(standaloneRoot.id, standaloneRoot.id, projectId);
      void codeSessionsStore.openSession(standaloneRoot.id).catch(() => {});
    }
  }

  function activateSessionTab(session: CodeSessionSummary): void {
    const projectId = session.mounts[0]?.worktree.projectId ?? null;
    if (isConversationMode && conversation) {
      uiStore.openCodeSessionTab(session.id, {
        conversationId: conversation.id,
        botId: isChannel ? null : (bot?.id ?? conversation.defaultResponderBotId ?? null),
        projectId,
        keepInspectorOnSessions: uiStore.codeInspectorTab === 'sessions',
      });
    } else if (standaloneRoot) {
      uiStore.openStandaloneTreeTab(standaloneRoot.id, session.id, projectId);
    }
    void codeSessionsStore.openSession(session.id).catch(() => {});
  }

  function closeTab(sessionId: string): void {
    if (!contextKey) return;
    const { nextCodeSessionId } = uiStore.closeCodeSessionTab(contextKey, sessionId);
    if (nextCodeSessionId) {
      void codeSessionsStore.openSession(nextCodeSessionId).catch(() => {});
    }
  }

  function handleTabAuxClick(e: MouseEvent, sessionId: string): void {
    if (e.button === 1) {
      e.preventDefault();
      closeTab(sessionId);
    }
  }

  function openNewTab(): void {
    if (!contextKey) return;
    uiStore.openNewCodeSessionFromTabStrip(contextKey);
  }
</script>

{#if isConversationMode || standaloneRoot}
  <header
    class="flex min-h-13 min-w-0 shrink-0 items-stretch border-b border-base-content/6"
    data-testid="workspace-tab-bar"
  >
    {#if !uiStore.leftRailOpen}
      <div class="hidden w-48 shrink-0 sm:block"></div>
    {/if}

    <div
      class="titlebar-drag flex min-w-0 flex-1 items-center gap-2 py-2 max-sm:px-3 max-sm:pt-12 max-sm:pb-2 {uiStore.leftRailOpen
        ? 'sm:pl-5'
        : ''}"
    >
      <div
        role="tablist"
        aria-label="Workspace tabs"
        class="titlebar-no-drag flex min-w-0 flex-1 items-center gap-1 overflow-x-auto pr-1"
      >
        <!-- Pinned Anchor Tab (Bot, Channel, or Standalone Root Code Session) -->
        {#if isConversationMode}
          <div
            class="inline-flex shrink-0 items-center rounded-xl transition-colors {isAnchorActive
              ? 'bg-base-200/95 text-base-content shadow-xs ring-1 ring-base-content/8'
              : 'text-base-content/60 hover:bg-base-200/65 hover:text-base-content'}"
          >
            <button
              type="button"
              role="tab"
              aria-selected={isAnchorActive}
              onclick={activateAnchor}
              data-testid="workspace-tab-anchor"
              class="flex max-w-[190px] items-center gap-1.5 px-2.5 py-1.5 text-left text-[13px] font-medium whitespace-nowrap"
              title={isChannel && conversation
                ? `#${conversation.title}`
                : bot
                  ? `${bot.name} (@${bot.slug})`
                  : (conversation?.title ?? 'Chat')}
            >
              {#if isChannel && conversation}
                <Hash class="h-3.5 w-3.5 shrink-0 opacity-60" />
                <span class="truncate">{conversation.title}</span>
                {#if isAnchorActive && memberCount > 0}
                  <span class="font-mono-tabular hidden text-[10.5px] text-base-content/40 sm:inline">
                    {memberCount}
                  </span>
                {/if}
              {:else if bot}
                <BotAvatar
                  avatar={bot.avatar}
                  name={bot.name}
                  seed={bot.id}
                  status={botStatus}
                  size="xs"
                />
                <span class="truncate">{bot.name}</span>
              {:else if conversation}
                <span class="truncate">{conversation.title}</span>
              {/if}
            </button>

            {#if isAnchorActive && bot}
              <button
                type="button"
                onclick={() => uiStore.openEditBotModal(bot.id)}
                class="mr-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-base-content/45 transition-colors hover:bg-base-300/75 hover:text-base-content"
                title="Edit @{bot.slug}"
                aria-label="Edit Bot"
              >
                <Pencil class="h-3 w-3" />
              </button>
            {:else if isAnchorActive && isChannel}
              <button
                type="button"
                onclick={() => uiStore.setInspectorTab('details')}
                class="mr-1 hidden h-6 items-center rounded-lg px-1.5 text-[11px] text-base-content/45 transition-colors hover:bg-base-300/75 hover:text-base-content md:inline-flex"
                title="Channel Details"
              >
                Details
              </button>
            {/if}
          </div>

          {#if isAnchorActive && isChannel && activeTurns.length > 0}
            <Badge tone="accent">
              <span class="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-primary"></span>
              {activeTurns.length}
            </Badge>
          {:else if isAnchorActive && bot && botStatus === 'thinking'}
            <span class="hidden shrink-0 items-center gap-1 px-1 text-[11px] text-primary md:inline-flex">
              <span class="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-primary"></span>
              Thinking
            </span>
          {:else if isAnchorActive && bot && botStatus === 'waiting_approval'}
            <Badge tone="warn">Waiting Approval</Badge>
          {:else if isAnchorActive && bot && botStatus === 'error'}
            <Badge tone="err">Error</Badge>
          {/if}
        {:else if standaloneRoot}
          <button
            type="button"
            role="tab"
            aria-selected={isAnchorActive}
            onclick={activateAnchor}
            data-testid="workspace-tab-anchor"
            class="inline-flex max-w-[200px] shrink-0 items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-[12.5px] font-medium whitespace-nowrap transition-colors {isAnchorActive
              ? 'bg-base-200/95 text-base-content shadow-xs ring-1 ring-base-content/8'
              : 'text-base-content/60 hover:bg-base-200/65 hover:text-base-content'}"
            title={standaloneRoot.title}
          >
            <span class="inline-block h-1.5 w-1.5 shrink-0 rounded-full {sessionDotClass(standaloneRoot)}"></span>
            <span class="truncate">{standaloneRoot.title}</span>
          </button>
        {/if}

        <!-- Opened Code Session Working-Set Tabs -->
        {#each openSessions as tabSession (tabSession.id)}
          {@const tabActive =
            uiStore.activeView === 'code_session' && uiStore.selectedCodeSessionId === tabSession.id}
          <div
            class="group inline-flex max-w-[210px] shrink-0 items-center rounded-xl transition-colors {tabActive
              ? 'bg-base-200/95 text-base-content shadow-xs ring-1 ring-base-content/8'
              : 'text-base-content/60 hover:bg-base-200/65 hover:text-base-content'}"
            data-testid="workspace-session-tab"
            data-session-id={tabSession.id}
          >
            <button
              type="button"
              role="tab"
              aria-selected={tabActive}
              onclick={() => activateSessionTab(tabSession)}
              onauxclick={(e) => handleTabAuxClick(e, tabSession.id)}
              class="flex min-w-0 items-center gap-1.5 py-1.5 pr-1 pl-2.5 text-left text-[12.5px] font-medium whitespace-nowrap"
              title={tabSession.title}
            >
              <span
                class="inline-block h-1.5 w-1.5 shrink-0 rounded-full {sessionDotClass(tabSession)}"
              ></span>
              <span class="truncate">{tabSession.title}</span>
            </button>
            <button
              type="button"
              onclick={() => closeTab(tabSession.id)}
              aria-label="Close {tabSession.title} tab"
              title="Close tab (Code Session keeps running)"
              data-testid="workspace-session-tab-close"
              class="mr-1 flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-base-content/45 transition-opacity hover:bg-base-300/80 hover:text-base-content {tabActive
                ? 'opacity-80 hover:opacity-100'
                : 'opacity-0 group-hover:opacity-80 focus-visible:opacity-100 hover:opacity-100'}"
            >
              <X class="h-3 w-3" />
            </button>
          </div>
        {/each}

        <!-- New Code Session Tab Trigger -->
        {#if isConversationMode && conversation && codeSessionsStore.projects.length > 0}
          <button
            type="button"
            onclick={openNewTab}
            data-testid="workspace-tab-new"
            class="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg transition-colors {isNewTabActive
              ? 'bg-base-200/95 text-base-content ring-1 ring-base-content/8'
              : 'text-base-content/45 hover:bg-base-200/75 hover:text-base-content'}"
            title="New Code Session tab"
            aria-label="New Code Session tab"
          >
            <Plus class="h-3.5 w-3.5" />
          </button>
        {/if}
      </div>

      <!-- Persistent Sessions Pill for the Conversation -->
      {#if isConversationMode && conversation}
        <div class="titlebar-no-drag shrink-0">
          <ConversationSessionsChip
            {conversation}
            {bot}
            directChatBotId={conversation.kind === 'direct_chat'
              ? (bot?.id ?? conversation.defaultResponderBotId ?? null)
              : null}
            variant="header"
          />
        </div>
      {/if}
    </div>

    <div class="hidden shrink-0 sm:block" style:width="var(--top-right-chrome, 8rem)"></div>
  </header>
{/if}
