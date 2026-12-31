<script lang="ts">
  import type { Bot, Conversation } from '@singularity/contracts';
  import {
    Bell,
    Blocks,
    ChevronDown,
    ChevronRight,
    Clock,
    Cpu,
    FolderOpen,
    Hash,
    Moon,
    ChartColumn,
    PanelLeft,
    Pencil,
    Plug,
    Plus,
    Search,
    Server,
    Settings,
    Sun,
    UserPlus,
  } from '@lucide/svelte';
  import {
    botPresenceAvatarProps,
    computeCollapsedTeamIndicator,
    computePendingApprovalCountsForRail,
    resolveBotPresence,
    resolveChannelDisplayStatus,
  } from '$lib/workbench-state';
  import { desktopBridge } from '$lib/desktop-bridge';
  import { computeHarnessesRailBadge } from '$lib/harnesses-view';
  import { approvalsStore } from '$lib/stores/approvals.svelte';
  import { codeSessionsStore } from '$lib/stores/code-sessions.svelte';
  import { conversationsStore } from '$lib/stores/conversations.svelte';
  import { routinesStore } from '$lib/stores/routines.svelte';
  import { servicesStore } from '$lib/stores/services.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import titlebarIcon from '../../../assets/titlebar-icon.png';
  import CodeRail from '$lib/components/code/CodeRail.svelte';
  import BotAvatar from '$lib/components/ui/BotAvatar.svelte';
  import WorkingIndicator from '$lib/components/ui/WorkingIndicator.svelte';

  let createMenuOpen = $state(false);
  let createMenuTriggerEl = $state<HTMLButtonElement | null>(null);
  let createMenuPanelEl = $state<HTMLDivElement | null>(null);

  let settingsMenuOpen = $state(false);
  let settingsMenuTriggerEl = $state<HTMLButtonElement | null>(null);
  let settingsMenuPanelEl = $state<HTMLDivElement | null>(null);

  let connectionDotClass = $derived(
    uiStore.connectionState === 'online'
      ? uiStore.wsState === 'connected'
        ? 'bg-success'
        : 'bg-warning animate-pulse'
      : 'bg-error',
  );

  let settingsMenuActive = $derived(
    uiStore.workbenchModal === 'settings' ||
      uiStore.workbenchModal === 'providers' ||
      uiStore.workbenchModal === 'plugins' ||
      uiStore.workbenchModal === 'usage' ||
      (uiStore.inspectorOpen && uiStore.inspectorTab === 'files'),
  );

  let railPendingApprovalCounts = $derived(
    computePendingApprovalCountsForRail({
      approvals: approvalsStore.pendingApprovals,
      approvalsHydrated: approvalsStore.hydrated,
      codeSessions: codeSessionsStore.sessions,
      channels: conversationsStore.channels,
    }),
  );

  let pendingApprovalCountByBot = $derived(railPendingApprovalCounts.byBot);
  let pendingApprovalCountByChannel = $derived(railPendingApprovalCounts.byChannel);

  let collapsedTeamIndicator = $derived(
    computeCollapsedTeamIndicator({
      bots: workspaceStore.bots,
      botStatuses: conversationsStore.botStatuses,
      channelIds: conversationsStore.channels.map((c) => c.id),
      activeTurnsByConversation: conversationsStore.activeTurnsByConversation,
      pendingApprovalCountByBot,
      pendingApprovalCountByChannel,
      codeSessions: codeSessionsStore.sessions,
    }),
  );

  let harnessesActive = $derived(
    uiStore.activeView === 'harnesses' ||
      (uiStore.activeView === 'code_session' && uiStore.returnContext?.kind === 'harnesses'),
  );

  let pendingApprovalCountByHarnessSession = $derived.by(() => {
    if (!approvalsStore.hydrated) return undefined;
    const counts: Record<string, number> = {};
    for (const session of codeSessionsStore.activeHarnessSessions) {
      counts[session.id] = approvalsStore.pendingForCodeSession(session.id).length;
    }
    return counts;
  });

  let harnessesBadge = $derived(
    computeHarnessesRailBadge(codeSessionsStore.sessions, pendingApprovalCountByHarnessSession),
  );

  let servicesTooltip = $derived(
    servicesStore.crashedCount > 0
      ? `Services (${servicesStore.crashedCount} crashed)`
      : servicesStore.runningCount > 0
        ? `Services (${servicesStore.runningCount} running)`
        : 'Services',
  );

  let routinesTooltip = $derived(
    routinesStore.enabledCount > 0
      ? `Routines (${routinesStore.enabledCount} enabled)`
      : 'Routines',
  );

  async function selectBot(bot: Bot): Promise<void> {
    const existing = conversationsStore.findDirectChatForBot(bot.id);
    uiStore.selectBotChat(bot.id, existing?.id ?? null);
    const conv = await conversationsStore.openDirectChatForBot(bot);
    uiStore.selectBotChat(bot.id, conv.id);
  }

  async function selectChannel(channel: Conversation): Promise<void> {
    uiStore.selectChannel(channel.id);
    await conversationsStore.openConversation(channel.id);
  }

  function handleWindowClick(e: MouseEvent): void {
    const target = e.target as Node | null;
    if (!target) return;
    if (
      createMenuOpen &&
      !createMenuTriggerEl?.contains(target) &&
      !createMenuPanelEl?.contains(target)
    ) {
      createMenuOpen = false;
    }
    if (
      settingsMenuOpen &&
      !settingsMenuTriggerEl?.contains(target) &&
      !settingsMenuPanelEl?.contains(target)
    ) {
      settingsMenuOpen = false;
    }
  }

  function handleWindowKeydown(e: KeyboardEvent): void {
    if (e.key !== 'Escape') return;
    if (createMenuOpen) {
      e.preventDefault();
      createMenuOpen = false;
      queueMicrotask(() => createMenuTriggerEl?.focus());
    }
    if (settingsMenuOpen) {
      e.preventDefault();
      settingsMenuOpen = false;
      queueMicrotask(() => settingsMenuTriggerEl?.focus());
    }
  }
</script>

<svelte:window onclick={handleWindowClick} onkeydown={handleWindowKeydown} />

<aside
  class="floating-panel flex h-full w-[248px] shrink-0 flex-col rounded-2xl border border-base-content/8 bg-base-200/95 text-[13px]"
>
  {#if desktopBridge.hasMacInsetTitlebar}
    <!-- Top drag strip housing macOS traffic lights (x:22, y:22) -->
    <div class="titlebar-drag h-8 shrink-0"></div>
  {:else}
    <div class="h-3 shrink-0"></div>
  {/if}

  <!-- Brand Wordmark + Search + Collapse Header -->
  <div
    class="{desktopBridge.isDesktop
      ? 'titlebar-drag '
      : ''}flex items-center justify-between gap-2 px-3.5 pb-2.5"
  >
    <span class="flex min-w-0 items-center gap-1.5 pl-0.5">
      <img src={titlebarIcon} alt="" class="h-6 w-6 shrink-0 object-contain" />
      <span class="truncate text-[15px] font-semibold tracking-tight text-base-content">
        Singularity
      </span>
    </span>

    <div class="titlebar-no-drag flex shrink-0 items-center gap-0.5">
      <button
        type="button"
        onclick={() => uiStore.openCommandPalette()}
        class="flex h-7 w-7 items-center justify-center rounded-lg text-base-content/55 transition-colors hover:bg-base-300/70 hover:text-base-content"
        title="Jump / Search (Cmd+K)"
        aria-label="Jump or Search"
      >
        <Search class="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        onclick={() => uiStore.toggleLeftRail()}
        class="flex h-7 w-7 items-center justify-center rounded-lg text-base-content/55 transition-colors hover:bg-base-300/70 hover:text-base-content"
        title="Collapse Sidebar (Cmd+B)"
        aria-label="Collapse Sidebar"
      >
        <PanelLeft class="h-3.5 w-3.5" />
      </button>
    </div>
  </div>

  <!-- Pinned Approvals & Harnesses Rows -->
  <div class="space-y-0.5 px-2.5 pb-2.5">
    <button
      type="button"
      onclick={() => uiStore.setView('approvals')}
      class="flex w-full items-center justify-between rounded-xl px-2.5 py-1.5 text-left transition-colors {uiStore.activeView ===
      'approvals'
        ? 'bg-base-300/90 font-medium text-base-content'
        : 'text-base-content/75 hover:bg-base-300/50 hover:text-base-content'}"
    >
      <span class="flex items-center gap-2.5">
        <Bell class="h-4 w-4 shrink-0 opacity-75" />
        <span>Approvals</span>
      </span>
      {#if approvalsStore.pendingCount > 0}
        <span
          class="font-mono-tabular inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-warning/18 px-1.5 text-[10px] font-semibold text-warning"
        >
          {approvalsStore.pendingCount}
        </span>
      {/if}
    </button>

    <button
      type="button"
      onclick={() => uiStore.setView('harnesses')}
      data-testid="left-rail-harnesses"
      class="flex w-full items-center justify-between rounded-xl px-2.5 py-1.5 text-left transition-colors {harnessesActive
        ? 'bg-base-300/90 font-medium text-base-content'
        : 'text-base-content/75 hover:bg-base-300/50 hover:text-base-content'}"
    >
      <span class="flex items-center gap-2.5">
        <Plug class="h-4 w-4 shrink-0 opacity-75" />
        <span>Harnesses</span>
      </span>
      {#if harnessesBadge.tone === 'warn'}
        {@const waitingTitle = `Waiting for Approval (${harnessesBadge.pendingApprovalCount})`}
        <span
          class="flex shrink-0 items-center gap-1"
          title={waitingTitle}
          data-testid="harnesses-status-indicator"
        >
          <WorkingIndicator phase="waiting_approval" variant="dot" size="xs" title={waitingTitle} />
          <span
            class="font-mono-tabular inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-warning/18 px-1.5 text-[10px] font-semibold text-warning"
            aria-hidden="true"
          >
            {harnessesBadge.pendingApprovalCount}
          </span>
          <span class="sr-only">{waitingTitle}</span>
        </span>
      {:else if harnessesBadge.tone === 'accent'}
        {@const runningTitle = `${harnessesBadge.runningCount} running`}
        <span
          class="flex shrink-0 items-center gap-1"
          title={runningTitle}
          data-testid="harnesses-status-indicator"
        >
          <WorkingIndicator phase="working" variant="dot" size="xs" title={runningTitle} />
          <span
            class="font-mono-tabular inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-primary/14 px-1.5 text-[10px] font-semibold text-primary"
            aria-hidden="true"
          >
            {harnessesBadge.runningCount}
          </span>
          <span class="sr-only">{runningTitle}</span>
        </span>
      {/if}
    </button>
  </div>

  <div class="mx-3.5 h-px bg-base-content/6"></div>

  <!-- Collapsible Bots & Channels Section -->
  <section class="flex max-h-[38%] shrink-0 flex-col px-2.5 py-2.5" aria-label="Bots and Channels">
    <div class="relative flex items-center justify-between gap-1 px-1.5 pb-1">
      <button
        type="button"
        onclick={() => uiStore.toggleLeftRailTeamCollapsed()}
        aria-expanded={!uiStore.leftRailTeamCollapsed}
        data-testid="toggle-bots-channels"
        class="flex min-w-0 flex-1 items-center gap-1 rounded-md py-0.5 text-left transition-colors hover:text-base-content"
      >
        {#if uiStore.leftRailTeamCollapsed}
          <ChevronRight class="h-3 w-3 shrink-0 text-base-content/45" />
        {:else}
          <ChevronDown class="h-3 w-3 shrink-0 text-base-content/45" />
        {/if}
        <span
          class="truncate text-[10.5px] font-semibold tracking-wider text-base-content/45 uppercase"
        >
          Bots &amp; Channels
        </span>
        {#if uiStore.leftRailTeamCollapsed && collapsedTeamIndicator.tone !== 'none' && collapsedTeamIndicator.label}
          <span
            class="ml-auto inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium {collapsedTeamIndicator.tone ===
            'warn'
              ? 'bg-warning/15 text-warning'
              : 'bg-primary/12 text-primary'}"
            title={collapsedTeamIndicator.tone === 'warn'
              ? collapsedTeamIndicator.activeCount > 0
                ? `${collapsedTeamIndicator.waitingApprovalCount} waiting for Approval, ${collapsedTeamIndicator.activeCount} active`
                : `${collapsedTeamIndicator.waitingApprovalCount} waiting for Approval`
              : `${collapsedTeamIndicator.activeCount} active`}
            data-testid="collapsed-team-indicator"
          >
            <WorkingIndicator
              phase={collapsedTeamIndicator.tone === 'warn' ? 'waiting_approval' : 'thinking'}
              variant="dot"
              size="xs"
            />
            <span class="font-mono-tabular">{collapsedTeamIndicator.label}</span>
          </span>
        {/if}
      </button>

      <div class="relative shrink-0">
        <button
          bind:this={createMenuTriggerEl}
          type="button"
          onclick={() => (createMenuOpen = !createMenuOpen)}
          aria-haspopup="menu"
          aria-expanded={createMenuOpen}
          title="New Bot or Channel"
          aria-label="New Bot or Channel"
          class="flex h-5 w-5 items-center justify-center rounded-md text-base-content/45 transition-colors hover:bg-base-300/70 hover:text-base-content"
        >
          <Plus class="h-3.5 w-3.5" />
        </button>

        {#if createMenuOpen}
          <div
            bind:this={createMenuPanelEl}
            role="menu"
            class="floating-panel absolute top-full right-0 z-40 mt-1 w-40 overflow-hidden rounded-xl border border-base-content/10 bg-base-200 p-1"
          >
            <button
              type="button"
              role="menuitem"
              onclick={() => {
                createMenuOpen = false;
                uiStore.openNewBotModal();
              }}
              class="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] text-base-content/80 transition-colors hover:bg-base-300/70 hover:text-base-content"
            >
              <UserPlus class="h-3.5 w-3.5 shrink-0 opacity-70" />
              <span>New Bot</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onclick={() => {
                createMenuOpen = false;
                uiStore.openNewChannelModal();
              }}
              class="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] text-base-content/80 transition-colors hover:bg-base-300/70 hover:text-base-content"
            >
              <Hash class="h-3.5 w-3.5 shrink-0 opacity-70" />
              <span>New Channel</span>
            </button>
          </div>
        {/if}
      </div>
    </div>

    {#if !uiStore.leftRailTeamCollapsed}
      <div class="min-h-0 flex-1 space-y-0.5 overflow-y-auto pt-0.5">
        {#if conversationsStore.channels.length > 0}
          {#each conversationsStore.channels as channel (channel.id)}
            {@const active =
              (uiStore.activeView === 'chat' && uiStore.selectedConversationId === channel.id) ||
              ((uiStore.activeView === 'code_session' ||
                uiStore.activeView === 'new_code_session') &&
                uiStore.activeTabContextKey === channel.id)}
            {@const running = conversationsStore.getActiveTurns(channel.id).length}
            {@const pendingCount = pendingApprovalCountByChannel[channel.id] ?? 0}
            {@const channelStatus = resolveChannelDisplayStatus(running, pendingCount)}
            <button
              type="button"
              onclick={() => selectChannel(channel)}
              class="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left transition-colors {active
                ? 'bg-base-300/90 font-medium text-base-content'
                : 'text-base-content/72 hover:bg-base-300/50 hover:text-base-content'}"
            >
              <span class="flex min-w-0 items-center gap-2">
                <Hash class="h-3.5 w-3.5 shrink-0 opacity-55" />
                <span class="truncate">{channel.title}</span>
              </span>
              {#if channelStatus === 'waiting_approval'}
                {@const waitingTitle = `Waiting for Approval (${pendingCount})`}
                <span
                  class="flex shrink-0 items-center gap-1"
                  title={waitingTitle}
                  data-testid="channel-status-indicator-{channel.id}"
                >
                  <WorkingIndicator
                    phase="waiting_approval"
                    variant="dot"
                    size="xs"
                    title={waitingTitle}
                  />
                  <span
                    class="font-mono-tabular inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-warning/18 px-1 text-[9.5px] font-semibold text-warning"
                    aria-hidden="true"
                  >
                    {pendingCount}
                  </span>
                  <span class="sr-only">{waitingTitle}</span>
                </span>
              {:else if channelStatus === 'working'}
                <span
                  class="flex shrink-0 items-center"
                  title="Working…"
                  data-testid="channel-status-indicator-{channel.id}"
                >
                  <WorkingIndicator phase="working" variant="dot" size="xs" title="Working…" />
                  <span class="sr-only">Working…</span>
                </span>
              {/if}
            </button>
          {/each}
        {/if}

        {#if workspaceStore.bots.length === 0}
          <button
            type="button"
            onclick={() => uiStore.openNewBotModal()}
            class="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12.5px] text-base-content/45 transition-colors hover:bg-base-300/45 hover:text-base-content/80"
          >
            <Plus class="h-3.5 w-3.5" />
            <span>New Bot</span>
          </button>
        {:else}
          {#each workspaceStore.bots as bot (bot.id)}
            {@const active =
              (uiStore.activeView === 'chat' && uiStore.selectedBotId === bot.id) ||
              ((uiStore.activeView === 'code_session' ||
                uiStore.activeView === 'new_code_session') &&
                uiStore.selectedBotId === bot.id &&
                Boolean(uiStore.activeTabContextKey) &&
                !uiStore.activeTabContextKey?.startsWith('tree:'))}
            {@const pendingCount = pendingApprovalCountByBot[bot.id] ?? 0}
            {@const presence = resolveBotPresence({
              botId: bot.id,
              runtimeStatus: conversationsStore.botStatuses[bot.id],
              pendingApprovalCount: pendingCount,
              sessions: codeSessionsStore.sessions,
            })}
            {@const avatar = botPresenceAvatarProps(presence)}
            {@const status = avatar.status}
            <div
              class="group flex items-center gap-1 rounded-xl transition-colors {active
                ? 'bg-base-300/90 font-medium text-base-content'
                : 'text-base-content/75 hover:bg-base-300/50 hover:text-base-content'}"
            >
              <button
                type="button"
                onclick={() => selectBot(bot)}
                class="flex min-w-0 flex-1 items-center justify-between gap-2 px-2.5 py-1.5 text-left group-hover:pr-1"
              >
                <span class="flex min-w-0 items-center gap-2">
                  <BotAvatar
                    avatar={bot.avatar}
                    name={bot.name}
                    seed={bot.id}
                    status={avatar.status}
                    working={avatar.working}
                    size="sm"
                  />
                  <span class="truncate">{bot.name}</span>
                </span>
                {#if status === 'waiting_approval'}
                  {@const waitingTitle =
                    pendingCount > 0
                      ? `Waiting for Approval (${pendingCount})`
                      : 'Waiting for Approval'}
                  <span
                    class="flex shrink-0 items-center gap-1"
                    title={waitingTitle}
                    data-testid="bot-status-indicator-{bot.id}"
                  >
                    <WorkingIndicator
                      phase="waiting_approval"
                      variant="dot"
                      size="xs"
                      title={waitingTitle}
                    />
                    {#if pendingCount > 0}
                      <span
                        class="font-mono-tabular inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-warning/18 px-1 text-[9.5px] font-semibold text-warning"
                        aria-hidden="true"
                      >
                        {pendingCount}
                      </span>
                    {/if}
                    <span class="sr-only">{waitingTitle}</span>
                  </span>
                {:else if status === 'error'}
                  <span
                    class="flex shrink-0 items-center"
                    title="Error"
                    data-testid="bot-status-indicator-{bot.id}"
                  >
                    <WorkingIndicator phase="error" variant="dot" size="xs" title="Error" />
                    <span class="sr-only">Error</span>
                  </span>
                {:else if status === 'thinking'}
                  <span
                    class="flex shrink-0 items-center"
                    title="Working…"
                    data-testid="bot-status-indicator-{bot.id}"
                  >
                    <WorkingIndicator phase="thinking" variant="dot" size="xs" title="Working…" />
                    <span class="sr-only">Working…</span>
                  </span>
                {/if}
              </button>
              <button
                type="button"
                onclick={(e) => {
                  e.stopPropagation();
                  uiStore.openEditBotModal(bot.id);
                }}
                class="mr-1.5 hidden h-6 w-6 shrink-0 items-center justify-center rounded-lg text-base-content/45 transition-colors hover:bg-base-100/70 hover:text-base-content group-hover:inline-flex"
                title="Edit @{bot.slug}"
                aria-label="Edit @{bot.slug}"
              >
                <Pencil class="h-3 w-3" />
              </button>
            </div>
          {/each}
        {/if}
      </div>
    {/if}
  </section>

  <div class="mx-3.5 h-px bg-base-content/6"></div>

  <!-- Main Scrollable Projects & Code Sessions Section -->
  <CodeRail />

  <!-- Compact Utility Footer -->
  <div
    class="relative flex items-center justify-between gap-1.5 border-t border-base-content/6 px-2.5 py-2"
  >
    <button
      type="button"
      onclick={() => uiStore.openSettings()}
      class="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-1.5 py-1 text-left transition-colors hover:bg-base-300/50"
      title="{workspaceStore.workspace?.name ?? 'Singularity'} · {uiStore.wsState === 'connected'
        ? 'Local Online'
        : `WS ${uiStore.wsState}`}"
    >
      <span class="relative flex h-2 w-2 shrink-0 items-center justify-center">
        <span class="inline-block h-2 w-2 rounded-full {connectionDotClass}"></span>
      </span>
      <span class="truncate text-[12px] font-medium text-base-content/85">
        {workspaceStore.workspace?.name ?? 'Singularity'}
      </span>
    </button>

    <div class="flex shrink-0 items-center gap-0.5">
      <button
        type="button"
        onclick={() => uiStore.openRoutines()}
        class="flex h-6.5 w-6.5 items-center justify-center rounded-lg transition-colors {uiStore.workbenchModal ===
        'routines'
          ? 'bg-base-300 text-base-content'
          : 'text-base-content/50 hover:bg-base-300/70 hover:text-base-content'}"
        title={routinesTooltip}
        aria-label="Routines"
      >
        <Clock class="h-3.5 w-3.5" />
      </button>

      <button
        type="button"
        onclick={() => uiStore.openServices()}
        class="relative flex h-6.5 w-6.5 items-center justify-center rounded-lg transition-colors {uiStore.workbenchModal ===
        'services'
          ? 'bg-base-300 text-base-content'
          : 'text-base-content/50 hover:bg-base-300/70 hover:text-base-content'}"
        title={servicesTooltip}
        aria-label="Services"
      >
        <Server class="h-3.5 w-3.5" />
        {#if servicesStore.crashedCount > 0}
          <span
            class="absolute top-1 right-1 inline-block h-1.5 w-1.5 rounded-full bg-error ring-1 ring-base-200"
          ></span>
        {:else if servicesStore.runningCount > 0}
          <span
            class="absolute top-1 right-1 inline-block h-1.5 w-1.5 rounded-full bg-success ring-1 ring-base-200"
          ></span>
        {/if}
      </button>

      <div class="relative">
        <button
          bind:this={settingsMenuTriggerEl}
          type="button"
          onclick={() => (settingsMenuOpen = !settingsMenuOpen)}
          aria-haspopup="menu"
          aria-expanded={settingsMenuOpen}
          class="flex h-6.5 w-6.5 items-center justify-center rounded-lg transition-colors {settingsMenuOpen ||
          settingsMenuActive
            ? 'bg-base-300 text-base-content'
            : 'text-base-content/50 hover:bg-base-300/70 hover:text-base-content'}"
          title="Settings & Tools"
          aria-label="Settings & Tools"
        >
          <Settings class="h-3.5 w-3.5" />
        </button>

        {#if settingsMenuOpen}
          <div
            bind:this={settingsMenuPanelEl}
            role="menu"
            class="floating-panel absolute right-0 bottom-full z-40 mb-2 w-44 overflow-hidden rounded-xl border border-base-content/10 bg-base-200 p-1"
          >
            <button
              type="button"
              role="menuitem"
              onclick={() => {
                settingsMenuOpen = false;
                uiStore.openPlugins();
              }}
              class="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] transition-colors {uiStore.workbenchModal ===
              'plugins'
                ? 'bg-base-300/90 font-medium text-base-content'
                : 'text-base-content/75 hover:bg-base-300/65 hover:text-base-content'}"
            >
              <Blocks class="h-3.5 w-3.5 shrink-0 opacity-75" />
              <span>Plugins &amp; MCP</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onclick={() => {
                settingsMenuOpen = false;
                uiStore.openProviders();
              }}
              class="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] transition-colors {uiStore.workbenchModal ===
              'providers'
                ? 'bg-base-300/90 font-medium text-base-content'
                : 'text-base-content/75 hover:bg-base-300/65 hover:text-base-content'}"
            >
              <Cpu class="h-3.5 w-3.5 shrink-0 opacity-75" />
              <span>Providers</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onclick={() => {
                settingsMenuOpen = false;
                uiStore.openUsage();
              }}
              class="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] transition-colors {uiStore.workbenchModal ===
              'usage'
                ? 'bg-base-300/90 font-medium text-base-content'
                : 'text-base-content/75 hover:bg-base-300/65 hover:text-base-content'}"
            >
              <ChartColumn class="h-3.5 w-3.5 shrink-0 opacity-75" />
              <span>Usage</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onclick={() => {
                settingsMenuOpen = false;
                uiStore.openFilesInspector();
              }}
              class="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] text-base-content/75 transition-colors hover:bg-base-300/65 hover:text-base-content"
            >
              <span class="flex items-center gap-2">
                <FolderOpen class="h-3.5 w-3.5 shrink-0 opacity-75" />
                <span>Workspace Files</span>
              </span>
              {#if uiStore.inspectorOpen && uiStore.inspectorTab === 'files'}
                <span class="inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-primary"></span>
              {/if}
            </button>
            <div role="separator" class="my-1 h-px bg-base-content/8"></div>
            <button
              type="button"
              role="menuitem"
              onclick={() => {
                settingsMenuOpen = false;
                uiStore.openSettings();
              }}
              class="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] transition-colors {uiStore.workbenchModal ===
              'settings'
                ? 'bg-base-300/90 font-medium text-base-content'
                : 'text-base-content/75 hover:bg-base-300/65 hover:text-base-content'}"
            >
              <Settings class="h-3.5 w-3.5 shrink-0 opacity-75" />
              <span>Settings</span>
            </button>
          </div>
        {/if}
      </div>

      <button
        type="button"
        onclick={() => uiStore.toggleTheme()}
        class="flex h-6.5 w-6.5 items-center justify-center rounded-lg text-base-content/50 transition-colors hover:bg-base-300/70 hover:text-base-content"
        title={uiStore.theme === 'singularity-dark'
          ? 'Switch to Light Theme'
          : 'Switch to Dark Theme'}
        aria-label="Switch Theme"
      >
        {#if uiStore.theme === 'singularity-dark'}
          <Sun class="h-3.5 w-3.5" />
        {:else}
          <Moon class="h-3.5 w-3.5" />
        {/if}
      </button>
    </div>
  </div>
</aside>
