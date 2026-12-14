<script lang="ts">
  import { Moon, OctagonX, PanelLeft, PanelRight, RefreshCw, Search, Sun } from 'lucide-svelte';
  import horizonIcon from './assets/horizon-icon.png';
  import { daemonClient } from '$lib/api/client';
  import { buildQuickJumpTargets } from '$lib/search-helpers';
  import { approvalsStore } from '$lib/stores/approvals.svelte';
  import { conversationsStore } from '$lib/stores/conversations.svelte';
  import { pluginsStore } from '$lib/stores/plugins.svelte';
  import { routinesStore } from '$lib/stores/routines.svelte';
  import { servicesStore } from '$lib/stores/services.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import ApprovalsInbox from '$lib/components/approvals/ApprovalsInbox.svelte';
  import RoutinesView from '$lib/components/automation/RoutinesView.svelte';
  import ServicesView from '$lib/components/automation/ServicesView.svelte';
  import ConversationView from '$lib/components/chat/ConversationView.svelte';
  import OnboardingWizard from '$lib/components/onboarding/OnboardingWizard.svelte';
  import PluginsView from '$lib/components/plugins/PluginsView.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import CommandPalette from '$lib/components/workbench/CommandPalette.svelte';
  import LeftRail from '$lib/components/workbench/LeftRail.svelte';
  import NewBotModal from '$lib/components/workbench/NewBotModal.svelte';
  import NewChannelModal from '$lib/components/workbench/NewChannelModal.svelte';
  import ProvidersView from '$lib/components/workbench/ProvidersView.svelte';
  import RightInspector from '$lib/components/workbench/RightInspector.svelte';
  import SettingsView from '$lib/components/workbench/SettingsView.svelte';

  let selectedConversation = $derived(
    uiStore.selectedConversationId
      ? (conversationsStore.conversations.find((c) => c.id === uiStore.selectedConversationId) ??
          null)
      : uiStore.selectedBotId
        ? (conversationsStore.findDirectChatForBot(uiStore.selectedBotId) ?? null)
        : null,
  );

  let selectedBot = $derived(
    selectedConversation?.kind === 'channel'
      ? null
      : (workspaceStore.bots.find((b) => b.id === uiStore.selectedBotId) ??
          (selectedConversation?.kind === 'direct_chat' &&
          selectedConversation.defaultResponderBotId
            ? (workspaceStore.bots.find(
                (b) => b.id === selectedConversation.defaultResponderBotId,
              ) ?? null)
            : null)),
  );

  let statusLabel = $derived(
    uiStore.connectionState === 'online'
      ? uiStore.wsState === 'connected'
        ? `Online · ${workspaceStore.health?.storageAdapter ?? 'sqlite'}`
        : `WS ${uiStore.wsState}`
      : uiStore.connectionState === 'connecting'
        ? 'Connecting...'
        : 'Offline',
  );

  let statusDotClass = $derived(
    uiStore.connectionState === 'online'
      ? uiStore.wsState === 'connected'
        ? 'bg-success'
        : 'bg-warning'
      : uiStore.connectionState === 'connecting'
        ? 'bg-warning animate-pulse'
        : 'bg-error',
  );

  let needsOnboarding = $derived(
    uiStore.connectionState === 'online' &&
      workspaceStore.hydratedOnce &&
      (!workspaceStore.initialized || workspaceStore.bots.length === 0),
  );

  $effect(() => {
    document.documentElement.dataset.theme = uiStore.theme;
  });

  async function jumpToQuickSlot(slot: number): Promise<void> {
    const targets = buildQuickJumpTargets({
      channels: conversationsStore.channels,
      bots: workspaceStore.bots,
    });
    const target = targets.find((t) => t.slot === slot);
    if (!target) return;

    if (target.kind === 'approvals') {
      uiStore.setView('approvals');
      return;
    }

    if (target.kind === 'channel') {
      uiStore.selectChannel(target.id);
      await conversationsStore.openConversation(target.id).catch(() => {});
      return;
    }

    const bot = workspaceStore.bots.find((b) => b.id === target.id);
    if (bot) {
      const conv = await conversationsStore.openDirectChatForBot(bot);
      uiStore.selectBotChat(bot.id, conv.id);
    }
  }

  async function handleStopAll(): Promise<void> {
    await workspaceStore.stopAll();
    conversationsStore.clearPausedAndQueued();
  }

  async function resyncActiveState(): Promise<void> {
    await workspaceStore.hydrate();
    if (!workspaceStore.initialized) return;
    await Promise.all([
      conversationsStore.hydrate(),
      approvalsStore.hydrate(),
      pluginsStore.hydrate(),
      routinesStore.hydrate(),
      servicesStore.hydrate(),
    ]);
    const activeConvId = uiStore.selectedConversationId ?? selectedConversation?.id;
    if (activeConvId) {
      await conversationsStore.openConversation(activeConvId).catch(() => {});
    }
    if (uiStore.activeThreadId) {
      await conversationsStore.openConversation(uiStore.activeThreadId).catch(() => {});
    }
  }

  async function bootstrap(): Promise<void> {
    uiStore.connectionState = 'connecting';
    daemonClient.refreshConfig();
    await workspaceStore.hydrate();

    if (!workspaceStore.health) {
      uiStore.connectionState = 'offline';
      return;
    }

    uiStore.connectionState = 'online';

    if (workspaceStore.initialized) {
      await Promise.all([
        conversationsStore.hydrate(),
        approvalsStore.hydrate(),
        pluginsStore.hydrate(),
        routinesStore.hydrate(),
        servicesStore.hydrate(),
      ]);

      const firstChannel = conversationsStore.channels[0];
      const firstBot = workspaceStore.bots[0];
      if (!uiStore.selectedConversationId && !uiStore.selectedBotId) {
        if (firstChannel) {
          await conversationsStore.openConversation(firstChannel.id);
          uiStore.selectChannel(firstChannel.id);
        } else if (firstBot) {
          const conv = await conversationsStore.openDirectChatForBot(firstBot);
          uiStore.selectBotChat(firstBot.id, conv.id);
        }
      }

      // Lazily populate model & reasoning catalogs for connected providers in the background
      void workspaceStore.ensureModelsProbed();
    }

    void daemonClient.connectWs();
  }

  $effect(() => {
    const offEvents = daemonClient.onEvent((event) => {
      workspaceStore.applyWsEvent(event);
      conversationsStore.applyWsEvent(event);
      approvalsStore.applyWsEvent(event);
      routinesStore.applyWsEvent(event);
      servicesStore.applyWsEvent(event);
    });
    const offState = daemonClient.onStateChange((state) => {
      uiStore.wsState = state;
      if (state === 'connected') {
        servicesStore.resubscribeActiveLogs();
      }
    });
    const offResync = daemonClient.onResyncRequired(() => {
      void resyncActiveState();
    });
    const offTrayAction = window.singularity?.onTrayAction?.((action) => {
      if (action.type === 'navigate') {
        uiStore.setView(action.view);
      } else if (action.type === 'stop_all') {
        void handleStopAll();
      }
    });

    void bootstrap();

    return () => {
      offEvents();
      offState();
      offResync();
      offTrayAction?.();
      daemonClient.disconnectWs();
    };
  });

  // Keep Electron system tray icon & dynamic menu synchronized with live daemon state
  $effect(() => {
    const bridge = window.singularity;
    if (!bridge?.updateTrayState) return;
    void bridge.updateTrayState({
      daemonOnline: uiStore.connectionState === 'online',
      pendingApprovals: approvalsStore.pendingCount,
      enabledRoutines: routinesStore.enabledCount,
      totalRoutines: routinesStore.routines.length,
      runningServices: servicesStore.runningCount,
      crashedServices: servicesStore.crashedCount,
      totalServices: servicesStore.services.length,
      keepDaemonOnQuit: workspaceStore.settings?.keepDaemonOnQuit ?? true,
      services: servicesStore.services.slice(0, 8).map((s) => ({
        id: s.id,
        name: s.name,
        runtimeStatus: s.runtimeStatus,
        assignedPort: s.assignedPort,
      })),
    });
  });

  function handleWindowKeydown(e: KeyboardEvent): void {
    const mod = e.metaKey || e.ctrlKey;
    if (!mod) return;

    const lowerKey = e.key.toLowerCase();
    const canUseWorkbench = uiStore.connectionState === 'online' && !needsOnboarding;

    if (lowerKey === 'k' && !e.shiftKey && !e.altKey) {
      if (canUseWorkbench && !uiStore.newBotModalOpen && !uiStore.newChannelModalOpen) {
        e.preventDefault();
        uiStore.toggleCommandPalette();
      }
      return;
    }

    if (lowerKey === 'b' && !e.shiftKey && !e.altKey) {
      if (canUseWorkbench) {
        e.preventDefault();
        uiStore.toggleLeftRail();
      }
      return;
    }

    if (e.key === '\\' && !e.shiftKey && !e.altKey) {
      if (canUseWorkbench) {
        e.preventDefault();
        uiStore.toggleInspector();
      }
      return;
    }

    if (e.shiftKey && (e.code === 'Period' || e.key === '.' || e.key === '>')) {
      if (canUseWorkbench) {
        e.preventDefault();
        void handleStopAll();
      }
      return;
    }

    if (
      !e.shiftKey &&
      !e.altKey &&
      canUseWorkbench &&
      !uiStore.commandPaletteOpen &&
      !uiStore.newBotModalOpen &&
      !uiStore.newChannelModalOpen &&
      e.key >= '1' &&
      e.key <= '9'
    ) {
      e.preventDefault();
      void jumpToQuickSlot(Number(e.key));
    }
  }
</script>

<svelte:window onkeydown={handleWindowKeydown} />

<div class="flex h-full flex-col bg-base-100 text-base-content select-none">
  <header
    class="titlebar-drag flex h-12 shrink-0 items-center justify-between gap-3 bg-base-200/80 px-4 pl-20 text-[13px]"
  >
    <div class="flex shrink-0 items-center gap-2 font-semibold tracking-tight">
      <img
        src={horizonIcon}
        alt="Horizon"
        class="h-6 w-6 shrink-0 object-contain"
        draggable="false"
      />
      <span>Singularity</span>
      <span class="font-mono-tabular text-[11px] font-normal text-base-content/40">v0.1.0</span>
    </div>

    {#if uiStore.connectionState === 'online' && !needsOnboarding}
      <button
        type="button"
        onclick={() => uiStore.openCommandPalette()}
        class="titlebar-no-drag flex w-full max-w-xs items-center justify-between gap-2 rounded-full bg-base-100/80 px-3 py-1.5 text-[12px] text-base-content/55 ring-1 ring-base-content/8 transition-colors hover:bg-base-100 hover:text-base-content/80"
        title="Command Palette & Global Search (Cmd+K)"
      >
        <span class="flex min-w-0 items-center gap-2">
          <Search class="h-3.5 w-3.5 shrink-0 text-base-content/45" />
          <span class="truncate">Jump / Search...</span>
        </span>
        <kbd
          class="font-mono-tabular shrink-0 rounded bg-base-200 px-1.5 py-0.5 text-[10px] text-base-content/55"
        >
          ⌘K
        </kbd>
      </button>
    {/if}

    <div class="titlebar-no-drag flex shrink-0 items-center gap-2 text-[12px]">
      <span
        class="inline-flex items-center gap-1.5 rounded-full bg-base-300/55 px-2.5 py-1 text-[11px] text-base-content/70"
      >
        <span class="inline-block h-1.5 w-1.5 rounded-full {statusDotClass}"></span>
        <span class="font-mono-tabular">{statusLabel}</span>
      </span>

      {#if uiStore.connectionState === 'online' && !needsOnboarding}
        <button
          type="button"
          onclick={() => uiStore.setView('services')}
          class="inline-flex items-center gap-1.5 rounded-full bg-base-300/55 px-2.5 py-1 text-[11px] text-base-content/75 transition-colors hover:bg-base-300 hover:text-base-content"
          title="Open Services Workbench"
        >
          <span
            class="inline-block h-1.5 w-1.5 rounded-full {servicesStore.crashedCount > 0
              ? 'bg-error'
              : servicesStore.runningCount > 0
                ? 'bg-success'
                : 'bg-base-content/35'}"
          ></span>
          <span class="font-mono-tabular">
            {#if servicesStore.crashedCount > 0}
              {servicesStore.crashedCount} Crashed
            {:else}
              {servicesStore.runningCount} Service{servicesStore.runningCount === 1 ? '' : 's'}
            {/if}
          </span>
        </button>

        <button
          type="button"
          onclick={handleStopAll}
          class="btn btn-soft btn-error btn-xs rounded-full gap-1 px-2.5 font-medium"
          title="Stop All Active Turns (Cmd+Shift+.)"
        >
          <OctagonX class="h-3 w-3" />
          <span>Stop All</span>
        </button>

        <button
          type="button"
          onclick={() => uiStore.toggleLeftRail()}
          class="btn btn-ghost btn-sm btn-circle {uiStore.leftRailOpen
            ? 'text-base-content'
            : 'text-base-content/45'}"
          title="Toggle Left Rail (Cmd+B)"
          aria-label="Toggle Left Rail"
        >
          <PanelLeft class="h-4 w-4" />
        </button>

        <button
          type="button"
          onclick={() => uiStore.toggleInspector()}
          class="btn btn-ghost btn-sm btn-circle {uiStore.inspectorOpen
            ? 'text-base-content'
            : 'text-base-content/45'}"
          title="Toggle Inspector (Cmd+\)"
          aria-label="Toggle Inspector"
        >
          <PanelRight class="h-4 w-4" />
        </button>
      {/if}

      <button
        type="button"
        onclick={() => uiStore.toggleTheme()}
        class="btn btn-ghost btn-sm btn-circle text-base-content/60 hover:text-base-content"
        title="Switch Theme"
        aria-label="Switch Theme"
      >
        {#if uiStore.theme === 'singularity-dark'}
          <Sun class="h-4 w-4" />
        {:else}
          <Moon class="h-4 w-4" />
        {/if}
      </button>
    </div>
  </header>

  <div class="flex min-h-0 flex-1">
    {#if uiStore.connectionState === 'offline'}
      <main class="flex min-w-0 flex-1 items-center justify-center bg-base-100 p-8">
        <div class="w-full max-w-md rounded-3xl bg-base-200/80 p-7 shadow-lg ring-1 ring-base-content/8">
          <h1 class="text-[16px] font-semibold tracking-tight">Local Daemon Offline</h1>
          <p class="mt-2 text-[13px] leading-relaxed text-base-content/65">
            Could not connect to <span class="font-mono-tabular">apps/daemon</span> on
            <span class="font-mono-tabular">127.0.0.1:43010</span>. Start the daemon and retry.
          </p>
          {#if workspaceStore.error}
            <p class="font-mono-tabular mt-2.5 text-[11px] text-error">
              {workspaceStore.error}
            </p>
          {/if}
          <div class="mt-5">
            <Button variant="primary" size="md" onclick={bootstrap}>
              <RefreshCw class="h-3.5 w-3.5" />
              Retry Connection
            </Button>
          </div>
        </div>
      </main>
    {:else if uiStore.connectionState === 'connecting' && !workspaceStore.health}
      <main class="flex min-w-0 flex-1 items-center justify-center bg-base-100 p-8 text-[13px] text-base-content/55">
        <span class="loading loading-spinner loading-sm mr-2.5 text-primary"></span>
        Connecting to Singularity daemon...
      </main>
    {:else if needsOnboarding}
      <main class="min-w-0 flex-1 overflow-y-auto bg-base-100">
        <OnboardingWizard />
      </main>
    {:else}
      {#if uiStore.leftRailOpen}
        <LeftRail />
      {/if}

      <main class="flex min-w-0 flex-1 flex-col overflow-hidden bg-base-100">
        {#if uiStore.activeView === 'approvals'}
          <ApprovalsInbox />
        {:else if uiStore.activeView === 'routines'}
          <RoutinesView />
        {:else if uiStore.activeView === 'services'}
          <ServicesView />
        {:else if uiStore.activeView === 'plugins'}
          <PluginsView />
        {:else if uiStore.activeView === 'providers'}
          <ProvidersView />
        {:else if uiStore.activeView === 'settings'}
          <SettingsView />
        {:else if selectedConversation || selectedBot}
          <ConversationView conversation={selectedConversation} bot={selectedBot} />
        {:else}
          <div class="flex flex-1 items-center justify-center text-[13px] text-base-content/50">
            Select a Channel or Bot from the left rail to start collaborating.
          </div>
        {/if}
      </main>

      {#if uiStore.inspectorOpen}
        <RightInspector />
      {/if}
    {/if}
  </div>

  {#if uiStore.commandPaletteOpen}
    <CommandPalette onStopAll={handleStopAll} />
  {/if}

  {#if uiStore.newBotModalOpen}
    <NewBotModal />
  {/if}

  {#if uiStore.newChannelModalOpen}
    <NewChannelModal />
  {/if}
</div>
