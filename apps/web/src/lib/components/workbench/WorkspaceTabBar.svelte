<script lang="ts">
  import type { Bot, CodeSessionSummary, Conversation } from '@singularity/contracts';
  import { Hash, Pencil, Plus, Search, X } from '@lucide/svelte';
  import { projectChatCodeSessions, projectTreeChildCodeSessions } from '$lib/chat-code-sessions';
  import { descendantSessions } from '$lib/code-session-tree';
  import {
    botPresenceAvatarProps,
    computePendingApprovalCountsForRail,
    resolveBotPresence,
    standaloneTreeContextKey,
  } from '$lib/workbench-state';
  import { desktopBridge } from '$lib/desktop-bridge';
  import { approvalsStore } from '$lib/stores/approvals.svelte';
  import { codeSessionsStore } from '$lib/stores/code-sessions.svelte';
  import { conversationsStore } from '$lib/stores/conversations.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import {
    deriveCodeSessionWorkingStatus,
    deriveConversationWorkingStatus,
  } from '$lib/working-status';
  import ConversationSessionsChip from '$lib/components/chat/ConversationSessionsChip.svelte';
  import BotAvatar from '$lib/components/ui/BotAvatar.svelte';
  import WorkingIndicator from '$lib/components/ui/WorkingIndicator.svelte';

  interface Props {
    conversation?: Conversation | null;
    bot?: Bot | null;
    standaloneRoot?: CodeSessionSummary | null;
  }

  let { conversation = null, bot = null, standaloneRoot = null }: Props = $props();

  let pickerOpen = $state(false);
  let pickerAlignRight = $state(false);
  let pickerQuery = $state('');
  let pickerTriggerEl = $state<HTMLButtonElement | null>(null);
  let pickerPanelEl = $state<HTMLDivElement | null>(null);
  let pickerInputEl = $state<HTMLInputElement | null>(null);

  let isConversationMode = $derived(Boolean(conversation || bot));
  let isChannel = $derived(conversation?.kind === 'channel');
  let contextKey = $derived.by(() => {
    if (conversation) return conversation.id;
    if (standaloneRoot) return standaloneTreeContextKey(standaloneRoot.id);
    return null;
  });

  let effectiveDirectBotId = $derived(
    conversation?.kind === 'direct_chat'
      ? (bot?.id ?? conversation.defaultResponderBotId ?? null)
      : null,
  );

  let openTabIds = $derived(uiStore.getOpenCodeSessionTabs(contextKey));
  let openTabSet = $derived(new Set(openTabIds));
  let openSessions = $derived(
    openTabIds
      .map((id) => codeSessionsStore.getSession(id))
      .filter((s): s is CodeSessionSummary => Boolean(s)),
  );

  let pickerProjection = $derived(
    isConversationMode && conversation
      ? projectChatCodeSessions({
          conversationId: conversation.id,
          conversationKind: conversation.kind,
          parentConversationKind: null,
          directChatBotId: effectiveDirectBotId,
          sessions: codeSessionsStore.sessions,
          approvals: approvalsStore.approvals,
          approvalsHydrated: approvalsStore.hydrated,
        })
      : standaloneRoot
        ? projectTreeChildCodeSessions({
            rootCodeSessionId: standaloneRoot.id,
            sessions: codeSessionsStore.sessions,
            approvals: approvalsStore.approvals,
            approvalsHydrated: approvalsStore.hydrated,
          })
        : null,
  );

  let pickerItems = $derived.by(() => {
    const q = pickerQuery.trim().toLowerCase();
    if (isConversationMode) {
      const rows = pickerProjection?.activeRows ?? [];
      const sessions = rows.map((r) => ({
        session: r.session,
        primaryBranch: r.primaryBranch,
        primaryProjectName: r.primaryProjectName,
      }));
      if (!q) return sessions;
      return sessions.filter(
        (r) =>
          r.session.title.toLowerCase().includes(q) ||
          (r.primaryBranch?.toLowerCase().includes(q) ?? false) ||
          (r.primaryProjectName?.toLowerCase().includes(q) ?? false),
      );
    }
    if (!standaloneRoot) return [];
    const descendants = descendantSessions(codeSessionsStore.sessions, standaloneRoot.id)
      .filter((s) => s.status === 'active')
      .map((session) => {
        const mount =
          session.mounts.find((m) => m.worktree.origin === 'managed') ?? session.mounts[0] ?? null;
        return {
          session,
          primaryBranch: mount?.worktree.branch ?? null,
          primaryProjectName: mount?.projectName ?? null,
        };
      });
    if (!q) return descendants;
    return descendants.filter(
      (r) =>
        r.session.title.toLowerCase().includes(q) ||
        (r.primaryBranch?.toLowerCase().includes(q) ?? false) ||
        (r.primaryProjectName?.toLowerCase().includes(q) ?? false),
    );
  });

  let activeTurns = $derived(
    conversation ? conversationsStore.getActiveTurns(conversation.id) : [],
  );
  let conversationMessages = $derived(
    conversation ? (conversationsStore.messagesByConversation[conversation.id] ?? []) : [],
  );
  let conversationApprovals = $derived(
    conversation ? approvalsStore.pendingForConversation(conversation.id) : [],
  );
  let pendingApprovalCount = $derived(conversationApprovals.length);
  let botStatus = $derived(
    !isChannel && bot ? (conversationsStore.botStatuses[bot.id] ?? 'idle') : 'idle',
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
    bot
      ? resolveBotPresence({
          botId: bot.id,
          runtimeStatus: conversationsStore.botStatuses[bot.id],
          pendingApprovalCount: railPendingApprovalCounts.byBot[bot.id] ?? 0,
          sessions: codeSessionsStore.sessions,
        })
      : 'idle',
  );
  let botAvatar = $derived(botPresenceAvatarProps(botPresence));
  let anchorWorkingStatus = $derived(
    deriveConversationWorkingStatus({
      botStatus,
      activeTurns,
      messages: conversationMessages,
      checklist: conversation?.checklist,
      pendingApprovalCount,
      isChannel,
    }),
  );
  let isAnchorWaitingApproval = $derived(
    pendingApprovalCount > 0 || anchorWorkingStatus.phase === 'waiting_approval',
  );
  let anchorWaitingTitle = $derived(
    pendingApprovalCount > 0
      ? `Waiting for Approval (${pendingApprovalCount})`
      : 'Waiting for Approval',
  );
  let anchorBaseTitle = $derived(
    isChannel && conversation
      ? `#${conversation.title}`
      : bot
        ? `${bot.name} (@${bot.slug})`
        : (conversation?.title ?? 'Chat'),
  );
  let anchorTitle = $derived(
    isAnchorWaitingApproval
      ? `${anchorBaseTitle} — ${anchorWaitingTitle}`
      : anchorWorkingStatus.phase !== 'idle'
        ? `${anchorBaseTitle} — ${anchorWorkingStatus.label}`
        : anchorBaseTitle,
  );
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

  function sessionWorkingStatus(session: CodeSessionSummary) {
    const pendingApprovals = approvalsStore.hydrated
      ? approvalsStore.pendingForCodeSession(session.id).length
      : session.pendingApprovalCount;
    return deriveCodeSessionWorkingStatus({
      session,
      streaming: codeSessionsStore.streamingBySession[session.id] ?? null,
      messages: codeSessionsStore.messagesBySession[session.id],
      pendingApprovalCount: pendingApprovals,
    });
  }

  function formatRelativeAge(iso: string): string {
    const ms = Date.now() - Date.parse(iso);
    if (!Number.isFinite(ms) || ms < 60_000) return 'now';
    const mins = Math.floor(ms / 60_000);
    if (mins < 60) return `${mins}m`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}h`;
    const days = Math.floor(hours / 24);
    return `${days}d`;
  }

  function activateAnchor(): void {
    pickerOpen = false;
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
    pickerOpen = false;
    pickerQuery = '';
    const projectId = session.mounts[0]?.worktree.projectId ?? null;
    if (isConversationMode && conversation) {
      uiStore.openCodeSessionTab(session.id, {
        conversationId: conversation.id,
        botId: isChannel ? null : effectiveDirectBotId,
        projectId,
        keepInspectorOnSessions: uiStore.codeInspectorTab === 'sessions',
      });
    } else if (standaloneRoot) {
      uiStore.openStandaloneTreeTab(standaloneRoot.id, session.id, projectId, {
        keepInspectorOnSessions: uiStore.codeInspectorTab === 'sessions',
      });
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

  function togglePicker(): void {
    pickerOpen = !pickerOpen;
    if (pickerOpen) {
      pickerQuery = '';
      if (pickerTriggerEl && typeof window !== 'undefined') {
        const rect = pickerTriggerEl.getBoundingClientRect();
        pickerAlignRight = rect.left + 296 > window.innerWidth - 12;
      } else {
        pickerAlignRight = false;
      }
      queueMicrotask(() => pickerInputEl?.focus());
    }
  }

  function openNewAgentTab(): void {
    pickerOpen = false;
    pickerQuery = '';
    if (!contextKey) return;
    uiStore.openNewCodeSessionFromTabStrip(contextKey, null);
  }

  function handleWindowClick(e: MouseEvent): void {
    if (!pickerOpen) return;
    const target = e.target as Node | null;
    if (!target) return;
    if (pickerTriggerEl?.contains(target) || pickerPanelEl?.contains(target)) return;
    pickerOpen = false;
  }

  function handleWindowKeydown(e: KeyboardEvent): void {
    if (!pickerOpen) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      pickerOpen = false;
      queueMicrotask(() => pickerTriggerEl?.focus());
    }
  }

  function handlePickerKeydown(e: KeyboardEvent): void {
    if (e.key === 'Enter') {
      e.preventDefault();
      const first = pickerItems[0];
      if (first) {
        activateSessionTab(first.session);
      } else if (isConversationMode) {
        openNewAgentTab();
      }
    }
  }
</script>

<svelte:window onclick={handleWindowClick} onkeydown={handleWindowKeydown} />

{#if isConversationMode || standaloneRoot}
  <header
    class="flex min-h-13 min-w-0 shrink-0 items-stretch border-b border-base-content/6"
    data-testid="workspace-tab-bar"
  >
    {#if !uiStore.leftRailOpen}
      <div
        class="hidden shrink-0 sm:block {desktopBridge.hasMacInsetTitlebar ? 'w-48' : 'w-24'}"
      ></div>
    {/if}

    <div
      class="{desktopBridge.isDesktop
        ? 'titlebar-drag '
        : ''}flex min-w-0 flex-1 items-center gap-2 py-2 max-sm:px-3 max-sm:pt-12 max-sm:pb-2 {uiStore.leftRailOpen
        ? 'sm:pl-5'
        : ''}"
    >
      <div class="titlebar-no-drag flex min-w-0 flex-1 items-center gap-1 pr-1">
        <div
          role="tablist"
          aria-label="Workspace tabs"
          class="flex min-w-0 shrink items-center gap-1 overflow-x-auto"
        >
          <!-- Pinned Anchor Tab (Bot, Channel, or Standalone Root Agent) -->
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
                class="flex items-center gap-1.5 py-1.5 pl-2.5 text-left text-[13px] font-medium whitespace-nowrap {isAnchorActive &&
                bot
                  ? 'pr-1.5'
                  : isAnchorActive && isChannel
                    ? 'pr-2.5 md:pr-1.5'
                    : 'pr-2.5'}"
                title={anchorTitle}
              >
                {#if isChannel && conversation}
                  <Hash class="h-3.5 w-3.5 shrink-0 opacity-60" />
                  <span class="max-w-[140px] truncate">{conversation.title}</span>
                  {#if isAnchorActive && memberCount > 0}
                    <span
                      class="font-mono-tabular hidden text-[10.5px] text-base-content/40 sm:inline"
                    >
                      {memberCount}
                    </span>
                  {/if}
                {:else if bot}
                  <BotAvatar
                    avatar={bot.avatar}
                    name={bot.name}
                    seed={bot.id}
                    status={botAvatar.status}
                    working={botAvatar.working}
                    size="xs"
                  />
                  <span class="max-w-[140px] truncate">{bot.name}</span>
                {:else if conversation}
                  <span class="max-w-[140px] truncate">{conversation.title}</span>
                {/if}

                {#if isAnchorWaitingApproval}
                  <span
                    class="flex shrink-0 items-center gap-1"
                    title={anchorWaitingTitle}
                    data-testid="workspace-tab-anchor-status"
                  >
                    <WorkingIndicator
                      phase="waiting_approval"
                      variant="dot"
                      size="xs"
                      title={anchorWaitingTitle}
                    />
                    {#if pendingApprovalCount > 0}
                      <span
                        class="font-mono-tabular inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-warning/18 px-1 text-[9.5px] font-semibold text-warning"
                        aria-hidden="true"
                      >
                        {pendingApprovalCount}
                      </span>
                    {/if}
                    <span class="sr-only">{anchorWaitingTitle}</span>
                  </span>
                {:else if anchorWorkingStatus.phase !== 'idle'}
                  {#if isAnchorActive}
                    <span
                      class="flex shrink-0 items-center"
                      title={anchorWorkingStatus.label}
                      data-testid="workspace-tab-anchor-status"
                    >
                      <WorkingIndicator
                        status={anchorWorkingStatus}
                        variant="dot"
                        size="xs"
                        title={anchorWorkingStatus.label}
                        class="md:hidden"
                      />
                      <span class="sr-only md:hidden">{anchorWorkingStatus.label}</span>
                      <span class="hidden items-center gap-1.5 md:inline-flex">
                        <span class="h-3 w-px shrink-0 bg-base-content/12" aria-hidden="true"
                        ></span>
                        <WorkingIndicator
                          status={anchorWorkingStatus}
                          variant="inline"
                          size="xs"
                          showElapsed={true}
                          class="max-w-[155px] shrink"
                        />
                      </span>
                    </span>
                  {:else}
                    <span
                      class="flex shrink-0 items-center"
                      title={anchorWorkingStatus.label}
                      data-testid="workspace-tab-anchor-status"
                    >
                      <WorkingIndicator
                        status={anchorWorkingStatus}
                        variant="dot"
                        size="xs"
                        title={anchorWorkingStatus.label}
                      />
                      <span class="sr-only">{anchorWorkingStatus.label}</span>
                    </span>
                  {/if}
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
          {:else if standaloneRoot}
            {@const rootStatus = sessionWorkingStatus(standaloneRoot)}
            <button
              type="button"
              role="tab"
              aria-selected={isAnchorActive}
              onclick={activateAnchor}
              data-testid="workspace-tab-anchor"
              class="inline-flex max-w-[200px] shrink-0 items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-[12.5px] font-medium whitespace-nowrap transition-colors {isAnchorActive
                ? 'bg-base-200/95 text-base-content shadow-xs ring-1 ring-base-content/8'
                : 'text-base-content/60 hover:bg-base-200/65 hover:text-base-content'}"
              title={rootStatus.isActive
                ? `${standaloneRoot.title} — ${rootStatus.label}`
                : standaloneRoot.title}
            >
              <WorkingIndicator status={rootStatus} variant="dot" size="xs" />
              <span class="truncate">{standaloneRoot.title}</span>
            </button>
          {/if}

          <!-- Opened Agent Working-Set Tabs -->
          {#each openSessions as tabSession (tabSession.id)}
            {@const tabActive =
              uiStore.activeView === 'code_session' &&
              uiStore.selectedCodeSessionId === tabSession.id}
            {@const tabStatus = sessionWorkingStatus(tabSession)}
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
                title={tabStatus.isActive
                  ? `${tabSession.title} — ${tabStatus.label}`
                  : tabSession.title}
              >
                <WorkingIndicator status={tabStatus} variant="dot" size="xs" />
                <span class="truncate">{tabSession.title}</span>
              </button>
              <button
                type="button"
                onclick={() => closeTab(tabSession.id)}
                aria-label="Close {tabSession.title} tab"
                title="Close tab (Agent keeps running)"
                data-testid="workspace-session-tab-close"
                class="mr-1 flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-base-content/45 transition-opacity hover:bg-base-300/80 hover:text-base-content {tabActive
                  ? 'opacity-80 hover:opacity-100'
                  : 'opacity-0 group-hover:opacity-80 focus-visible:opacity-100 hover:opacity-100'}"
              >
                <X class="h-3 w-3" />
              </button>
            </div>
          {/each}
        </div>

        <!-- + Agent Tab Picker Popover (outside overflow-x-auto so dropdown never clips) -->
        {#if (isConversationMode && conversation) || standaloneRoot}
          <div class="titlebar-no-drag relative shrink-0">
            <button
              bind:this={pickerTriggerEl}
              type="button"
              onclick={togglePicker}
              aria-haspopup="dialog"
              aria-expanded={pickerOpen}
              data-testid="workspace-tab-new"
              class="flex h-7 w-7 items-center justify-center rounded-lg transition-colors {pickerOpen ||
              isNewTabActive
                ? 'bg-base-200/95 text-base-content ring-1 ring-base-content/8'
                : 'text-base-content/45 hover:bg-base-200/75 hover:text-base-content'}"
              title={isConversationMode ? 'Open or create Agent tab' : 'Open Agent tab'}
              aria-label={isConversationMode ? 'Open or create Agent tab' : 'Open Agent tab'}
            >
              <Plus class="h-3.5 w-3.5" />
            </button>

            {#if pickerOpen}
              <div
                bind:this={pickerPanelEl}
                role="dialog"
                aria-label="Search Agents"
                data-testid="workspace-tab-picker"
                class="floating-panel absolute top-full z-50 mt-1.5 w-72 overflow-hidden rounded-2xl border border-base-content/10 bg-base-200/98 shadow-lg backdrop-blur-md {pickerAlignRight
                  ? 'right-0'
                  : 'left-0'}"
              >
                <div class="flex items-center gap-2 border-b border-base-content/8 px-3 py-2">
                  <Search class="h-3.5 w-3.5 shrink-0 text-base-content/40" />
                  <input
                    bind:this={pickerInputEl}
                    bind:value={pickerQuery}
                    onkeydown={handlePickerKeydown}
                    type="text"
                    placeholder="Search agents"
                    aria-label="Search agents"
                    class="min-w-0 flex-1 bg-transparent text-[12.5px] text-base-content placeholder:text-base-content/40 focus:outline-none"
                  />
                </div>

                <div class="max-h-60 overflow-y-auto p-1.5">
                  {#if pickerItems.length > 0}
                    <div class="px-2 pt-1 pb-1 text-[10.5px] font-medium text-base-content/45">
                      Agents
                    </div>
                    {#each pickerItems as row (row.session.id)}
                      {@const tabOpen = openTabSet.has(row.session.id)}
                      {@const pickerStatus = sessionWorkingStatus(row.session)}
                      <button
                        type="button"
                        onclick={() => activateSessionTab(row.session)}
                        data-testid="workspace-tab-picker-row"
                        data-session-id={row.session.id}
                        class="flex w-full items-center gap-2 rounded-xl px-2 py-1.5 text-left text-[12.5px] text-base-content/85 transition-colors hover:bg-base-300/75 hover:text-base-content"
                      >
                        <WorkingIndicator status={pickerStatus} variant="dot" size="xs" />
                        <span class="min-w-0 flex-1 truncate">{row.session.title}</span>
                        {#if tabOpen}
                          <span
                            class="rounded bg-base-300/90 px-1 py-0.5 text-[9.5px] text-base-content/55"
                          >
                            Tab
                          </span>
                        {/if}
                        <span class="font-mono-tabular shrink-0 text-[10.5px] text-base-content/40">
                          {formatRelativeAge(row.session.updatedAt)}
                        </span>
                      </button>
                    {/each}
                  {:else if pickerQuery.trim()}
                    <div class="px-2.5 py-3 text-center text-[12px] text-base-content/45">
                      No Agents match "{pickerQuery.trim()}"
                    </div>
                  {:else}
                    <div class="px-2.5 py-3 text-center text-[12px] text-base-content/45">
                      No active child Agents yet
                    </div>
                  {/if}
                </div>

                {#if isConversationMode}
                  <div class="border-t border-base-content/8 p-1.5">
                    <button
                      type="button"
                      onclick={openNewAgentTab}
                      data-testid="workspace-tab-picker-new"
                      class="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12.5px] font-medium text-base-content/85 transition-colors hover:bg-base-300/75 hover:text-base-content"
                    >
                      <Plus class="h-3.5 w-3.5 shrink-0 opacity-75" />
                      <span>New Agent</span>
                    </button>
                  </div>
                {/if}
              </div>
            {/if}
          </div>
        {/if}
      </div>

      <!-- Persistent Agents Pill for the Conversation or Standalone Root Agent -->
      {#if isConversationMode && conversation}
        <div class="titlebar-no-drag shrink-0">
          <ConversationSessionsChip
            {conversation}
            {bot}
            directChatBotId={effectiveDirectBotId}
            variant="header"
          />
        </div>
      {:else if standaloneRoot}
        <div class="titlebar-no-drag shrink-0">
          <ConversationSessionsChip {standaloneRoot} variant="header" />
        </div>
      {/if}
    </div>

    <div class="hidden shrink-0 sm:block" style:width="var(--top-right-chrome, 8rem)"></div>
  </header>
{/if}
