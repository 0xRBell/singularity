<script lang="ts">
  import { onMount } from 'svelte';
  import type { CodeSessionCreatedPayload } from '@singularity/contracts';
  import { PanelLeft, PanelRight, RefreshCw, Search } from '@lucide/svelte';
  import {
    DaemonApiError,
    daemonClient,
    extractAgentDeepLinkFromLocation,
    extractBootstrapCodeFromHash,
  } from '$lib/api/client';
  import { isHarnessManagedSession } from '$lib/code-session-tree';
  import { desktopBridge } from '$lib/desktop-bridge';
  import { buildQuickJumpTargets } from '$lib/search-helpers';
  import {
    isStandaloneTreeContextKey,
    resolveStandaloneTreeRootId,
    shouldAutoOpenSessionsInspector,
  } from '$lib/workbench-state';
  import { approvalsStore } from '$lib/stores/approvals.svelte';
  import { codeSessionsStore } from '$lib/stores/code-sessions.svelte';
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
  import CodeSessionCanvas from '$lib/components/code/CodeSessionCanvas.svelte';
  import NewCodeSessionView from '$lib/components/code/NewCodeSessionView.svelte';
  import HarnessesView from '$lib/components/harnesses/HarnessesView.svelte';
  import OnboardingWizard from '$lib/components/onboarding/OnboardingWizard.svelte';
  import PluginsView from '$lib/components/plugins/PluginsView.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import CommandPalette from '$lib/components/workbench/CommandPalette.svelte';
  import LeftRail from '$lib/components/workbench/LeftRail.svelte';
  import NewBotModal from '$lib/components/workbench/NewBotModal.svelte';
  import NewChannelModal from '$lib/components/workbench/NewChannelModal.svelte';
  import ProvidersView from '$lib/components/workbench/ProvidersView.svelte';
  import UsageView from '$lib/components/workbench/UsageView.svelte';
  import RightInspector from '$lib/components/workbench/RightInspector.svelte';
  import SettingsView from '$lib/components/workbench/SettingsView.svelte';
  import UnlockScreen from '$lib/components/workbench/UnlockScreen.svelte';
  import WorkspaceTabBar from '$lib/components/workbench/WorkspaceTabBar.svelte';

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

  let selectedCodeSession = $derived(codeSessionsStore.getSession(uiStore.selectedCodeSessionId));

  let needsOnboarding = $derived(
    uiStore.connectionState === 'online' &&
      workspaceStore.hydratedOnce &&
      (!workspaceStore.initialized || workspaceStore.bots.length === 0),
  );

  let isChatView = $derived(
    (uiStore.activeView === 'chat' && Boolean(selectedConversation || selectedBot)) ||
      (uiStore.activeView === 'code_session' && Boolean(selectedCodeSession)) ||
      uiStore.activeView === 'new_code_session',
  );

  let isConversationTabView = $derived.by(() => {
    if (!selectedConversation && !selectedBot) return false;
    if (uiStore.activeView === 'chat') {
      const openTabs = selectedConversation
        ? uiStore.getOpenCodeSessionTabs(selectedConversation.id)
        : [];
      const convMsgs = selectedConversation
        ? (conversationsStore.messagesByConversation[selectedConversation.id] ?? [])
        : [];
      const hasLinkedSession = Boolean(
        codeSessionsStore.sessions.some(
          (s) =>
            s.status === 'active' &&
            ((selectedConversation && s.linkedConversationId === selectedConversation.id) ||
              (selectedBot && s.linkedBotId === selectedBot.id)),
        ),
      );
      return openTabs.length > 0 || convMsgs.length > 0 || hasLinkedSession;
    }
    if (uiStore.activeView === 'code_session' || uiStore.activeView === 'new_code_session') {
      return Boolean(
        selectedConversation &&
        uiStore.activeTabContextKey === selectedConversation.id &&
        !isStandaloneTreeContextKey(uiStore.activeTabContextKey),
      );
    }
    return false;
  });

  let standaloneTabRoot = $derived.by(() => {
    if (isConversationTabView) return null;
    if (uiStore.activeView !== 'code_session' || !selectedCodeSession) return null;
    const rootId = resolveStandaloneTreeRootId(selectedCodeSession.id, codeSessionsStore.sessions);
    return rootId ? (codeSessionsStore.getSession(rootId) ?? null) : null;
  });

  let hasWorkspaceTabBar = $derived(isConversationTabView || Boolean(standaloneTabRoot));
  // Includes the 16px right inset. Drag gutters stay at least 8rem, matching
  // the old header padding, and grow when status pills sit beside the toggle.
  let topRightChromeWidth = $state(0);

  $effect(() => {
    document.documentElement.dataset.theme = uiStore.theme;
  });

  onMount(() => {
    const refreshPullRequestsIfReady = () => {
      if (uiStore.connectionState === 'online' && workspaceStore.initialized) {
        void codeSessionsStore.refreshAllPullRequests(false);
      }
    };

    const handleWindowFocus = () => {
      refreshPullRequestsIfReady();
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        refreshPullRequestsIfReady();
      }
    };

    window.addEventListener('focus', handleWindowFocus);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      window.removeEventListener('focus', handleWindowFocus);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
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
      codeSessionsStore.hydrate(),
    ]);
    if (uiStore.selectedCodeSessionId) {
      await codeSessionsStore.openSession(uiStore.selectedCodeSessionId).catch(() => {});
    }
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

    if (typeof window !== 'undefined') {
      const bootstrapCode = extractBootstrapCodeFromHash(window.location, window.history);
      if (bootstrapCode) {
        try {
          await daemonClient.exchangeBootstrapCode(bootstrapCode);
        } catch (err) {
          if (err instanceof DaemonApiError && (err.status === 401 || err.status === 429)) {
            const msg =
              err.status === 401
                ? err.message || 'Sign-in link expired or already used.'
                : err.message || 'Too many authentication attempts.';
            workspaceStore.clearForLock(msg);
            uiStore.connectionState = 'locked';
            return;
          }
          workspaceStore.error =
            err instanceof Error ? err.message : 'Unable to reach local daemon';
          uiStore.connectionState = 'offline';
          return;
        }
      }
    }

    await workspaceStore.hydrate();

    if (workspaceStore.authRequired) {
      uiStore.connectionState = 'locked';
      return;
    }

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
        codeSessionsStore.hydrate(),
      ]);

      const deepLinkAgentId =
        typeof window !== 'undefined'
          ? extractAgentDeepLinkFromLocation(window.location, window.history)
          : null;

      let openedDeepLink = false;
      if (deepLinkAgentId) {
        let target = codeSessionsStore.getSession(deepLinkAgentId);
        if (!target) {
          await codeSessionsStore.openSession(deepLinkAgentId).catch(() => {});
          target = codeSessionsStore.getSession(deepLinkAgentId);
        }
        if (target) {
          const byId = new Map(codeSessionsStore.sessions.map((s) => [s.id, s]));
          if (isHarnessManagedSession(target, byId)) {
            uiStore.selectHarnessAgent(target.id);
          } else {
            const projectId = target.mounts[0]?.worktree.projectId ?? null;
            const treeRootId = resolveStandaloneTreeRootId(target.id, codeSessionsStore.sessions);
            if (treeRootId) {
              uiStore.openStandaloneTreeTab(treeRootId, target.id, projectId);
            } else {
              uiStore.selectCodeSession(target.id, projectId);
            }
          }
          await codeSessionsStore.openSession(target.id).catch(() => {});
          openedDeepLink = true;
        }
      }

      const firstChannel = conversationsStore.channels[0];
      const firstBot = workspaceStore.bots[0];
      if (
        !openedDeepLink &&
        uiStore.activeView === 'chat' &&
        !uiStore.selectedConversationId &&
        !uiStore.selectedBotId
      ) {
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
      const hadSelectedCodeSession = Boolean(
        uiStore.selectedCodeSessionId &&
        codeSessionsStore.getSession(uiStore.selectedCodeSessionId),
      );
      workspaceStore.applyWsEvent(event);
      conversationsStore.applyWsEvent(event);
      approvalsStore.applyWsEvent(event);
      routinesStore.applyWsEvent(event);
      servicesStore.applyWsEvent(event);
      codeSessionsStore.applyWsEvent(event);

      if (
        (event.type === 'approval.created' || event.type === 'approval.resolved') &&
        approvalsStore.hydrated
      ) {
        const approval = (event.payload as { approval?: { codeSessionId?: string | null } } | null)
          ?.approval;
        if (approval?.codeSessionId) {
          codeSessionsStore.syncPendingApprovalCount(
            approval.codeSessionId,
            approvalsStore.pendingForCodeSession(approval.codeSessionId).length,
          );
        }
      }

      if (event.type === 'code_session.created') {
        const created = (event.payload as CodeSessionCreatedPayload | null)?.codeSession;
        const isNarrow =
          typeof window !== 'undefined' && window.matchMedia('(max-width: 639px)').matches;
        if (
          created &&
          shouldAutoOpenSessionsInspector({
            session: created,
            activeView: uiStore.activeView,
            selectedConversationId: selectedConversation?.id ?? uiStore.selectedConversationId,
            selectedBotId: selectedBot?.id ?? uiStore.selectedBotId,
            selectedCodeSessionId: uiStore.selectedCodeSessionId,
            sessions: codeSessionsStore.sessions,
            inspectorOpen: uiStore.inspectorOpen,
            inspectorTab: uiStore.inspectorTab,
            dismissedForVisit: uiStore.inspectorDismissedForVisit,
            isNarrowViewport: isNarrow,
          })
        ) {
          uiStore.openSessionsInspector(null);
        }
      }

      if (event.type === 'project.deleted' || event.type === 'code_session.deleted') {
        const deletedProjectId = (event.payload as { projectId?: string } | null)?.projectId;
        if (deletedProjectId && uiStore.selectedProjectId === deletedProjectId) {
          uiStore.selectedProjectId = null;
        }
        if (event.type === 'project.deleted') {
          uiStore.pruneCollapsedProjects(new Set(codeSessionsStore.projects.map((p) => p.id)));
        }
        uiStore.pruneCodeSessionTabs(new Set(codeSessionsStore.sessions.map((s) => s.id)));
        if (
          hadSelectedCodeSession &&
          uiStore.selectedCodeSessionId &&
          !codeSessionsStore.getSession(uiStore.selectedCodeSessionId)
        ) {
          const tabKey = uiStore.activeTabContextKey;
          uiStore.selectedCodeSessionId = null;
          if (uiStore.returnContext?.kind === 'harnesses') {
            uiStore.navigateBackFromCodeSession();
          } else if (tabKey && !isStandaloneTreeContextKey(tabKey)) {
            const remaining = uiStore.getOpenCodeSessionTabs(tabKey);
            if (remaining.length > 0) {
              uiStore.selectedCodeSessionId = remaining[0]!;
            } else {
              uiStore.activateConversationTab();
            }
          } else if (uiStore.activeView === 'code_session') {
            uiStore.setView(codeSessionsStore.projects.length > 0 ? 'new_code_session' : 'chat');
          }
        }
      }
    });
    const offState = daemonClient.onStateChange((state) => {
      uiStore.wsState = state;
      if (state === 'connected') {
        servicesStore.resubscribeActiveLogs();
        if (!workspaceStore.health) {
          void workspaceStore.probeHealth({ preserveOnNetworkError: true });
        }
      }
    });
    const offReconnectAttempt = daemonClient.onReconnectAttempt(() => {
      void workspaceStore.probeHealth({ preserveOnNetworkError: true }).then(() => {
        if (workspaceStore.authRequired) {
          daemonClient.disconnectWs();
          uiStore.connectionState = 'locked';
        }
      });
    });
    const offResync = daemonClient.onResyncRequired(() => {
      void resyncActiveState();
    });
    const offUnauthorized = daemonClient.onUnauthorized(() => {
      daemonClient.disconnectWs();
      workspaceStore.clearForLock();
      uiStore.connectionState = 'locked';
    });
    const offTrayAction = desktopBridge.onTrayAction((action) => {
      if (action.type === 'navigate') {
        uiStore.setView(action.view);
      }
    });
    const handleHashChange = () => {
      if (uiStore.connectionState === 'locked' && typeof window !== 'undefined') {
        if (window.location.hash.includes('code=')) {
          void bootstrap();
        }
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('hashchange', handleHashChange);
    }

    void bootstrap();

    return () => {
      offEvents();
      offState();
      offReconnectAttempt();
      offResync();
      offUnauthorized();
      offTrayAction();
      if (typeof window !== 'undefined') {
        window.removeEventListener('hashchange', handleHashChange);
      }
      daemonClient.disconnectWs();
    };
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

    if (lowerKey === 'n' && !e.shiftKey && !e.altKey) {
      if (
        canUseWorkbench &&
        !uiStore.commandPaletteOpen &&
        !uiStore.newBotModalOpen &&
        !uiStore.newChannelModalOpen &&
        codeSessionsStore.projects.length > 0
      ) {
        e.preventDefault();
        uiStore.openNewCodeSession();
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

<div class="relative flex h-full w-full overflow-hidden bg-base-100 text-base-content select-none">
  {#if uiStore.connectionState === 'locked'}
    {#if desktopBridge.isDesktop}
      <div class="titlebar-drag pointer-events-none absolute inset-x-0 top-0 z-20 h-10"></div>
    {/if}
    <UnlockScreen initialError={workspaceStore.authError} onUnlocked={bootstrap} />
  {:else if uiStore.connectionState === 'offline'}
    {#if desktopBridge.isDesktop}
      <div class="titlebar-drag pointer-events-none absolute inset-x-0 top-0 z-20 h-10"></div>
    {/if}
    <main class="ambient-glow-hero flex min-w-0 flex-1 items-center justify-center p-8">
      <div
        class="floating-panel w-full max-w-md rounded-2xl border border-base-content/8 bg-base-200/95 p-7"
      >
        <h1 class="text-[16px] font-semibold tracking-tight">Local Daemon Offline</h1>
        <p class="mt-2 text-[13px] leading-relaxed text-base-content/60">
          Could not connect to <span class="font-mono-tabular">apps/daemon</span> on
          <span class="font-mono-tabular">
            {typeof window !== 'undefined' && window.location.host
              ? window.location.host
              : '127.0.0.1:43010'}
          </span>. Start the daemon and retry.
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
    {#if desktopBridge.isDesktop}
      <div class="titlebar-drag pointer-events-none absolute inset-x-0 top-0 z-20 h-10"></div>
    {/if}
    <main
      class="ambient-glow-hero flex min-w-0 flex-1 items-center justify-center p-8 text-[13px] text-base-content/55"
    >
      <span class="loading loading-spinner loading-sm mr-2.5 text-primary"></span>
      Connecting to Singularity daemon...
    </main>
  {:else if needsOnboarding}
    {#if desktopBridge.isDesktop}
      <div class="titlebar-drag pointer-events-none absolute inset-x-0 top-0 z-20 h-10"></div>
    {/if}
    <main class="ambient-glow-hero min-w-0 flex-1 overflow-y-auto">
      <OnboardingWizard />
    </main>
  {:else}
    {#if uiStore.leftRailOpen}
      <div
        class="fixed inset-0 z-30 hidden bg-black/35 max-sm:block"
        aria-hidden="true"
        onclick={() => uiStore.toggleLeftRail()}
      ></div>
      <div
        class="flex h-full shrink-0 p-2.5 pr-0 max-sm:fixed max-sm:inset-y-0 max-sm:left-0 max-sm:z-40 max-sm:pr-2.5"
      >
        <LeftRail />
      </div>
    {:else}
      <!-- Floating reopen + search pill cleared past macOS traffic lights when inset titlebar is active -->
      <div
        class="{desktopBridge.isDesktop
          ? 'titlebar-no-drag '
          : ''}floating-pill absolute top-3 {desktopBridge.hasMacInsetTitlebar
          ? 'left-24'
          : 'left-3'} z-30 flex items-center gap-0.5 rounded-full border border-base-content/8 bg-base-200/90 p-1 backdrop-blur-md"
      >
        <button
          type="button"
          onclick={() => uiStore.toggleLeftRail()}
          class="flex h-7 w-7 items-center justify-center rounded-full text-base-content/65 transition-colors hover:bg-base-300/75 hover:text-base-content"
          title="Open Sidebar (Cmd+B)"
          aria-label="Open Sidebar"
        >
          <PanelLeft class="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onclick={() => uiStore.openCommandPalette()}
          class="flex h-7 w-7 items-center justify-center rounded-full text-base-content/65 transition-colors hover:bg-base-300/75 hover:text-base-content"
          title="Jump / Search (Cmd+K)"
          aria-label="Jump or Search"
        >
          <Search class="h-3.5 w-3.5" />
        </button>
      </div>
    {/if}

    <main
      class="relative flex min-w-0 flex-1 flex-col overflow-hidden {!isChatView
        ? 'ambient-glow-subtle'
        : ''}"
      style:--top-right-chrome="{Math.max(topRightChromeWidth, 128)}px"
    >
      {#if desktopBridge.isDesktop}
        <!-- Drag rect stops before the floating controls. The conversation header
             excludes the same gutters; a drag box that includes them swallows clicks. -->
        <div class="pointer-events-none absolute inset-x-0 top-0 z-10 flex h-11">
          {#if !uiStore.leftRailOpen}
            <div
              class="pointer-events-none shrink-0 {desktopBridge.hasMacInsetTitlebar
                ? 'w-48'
                : 'w-24'}"
            ></div>
          {/if}
          <div class="titlebar-drag pointer-events-none min-w-0 flex-1"></div>
          <div
            class="pointer-events-none shrink-0"
            style:width="var(--top-right-chrome, 8rem)"
          ></div>
        </div>
      {/if}

      <!-- Minimal floating top-right pill cluster -->
      <div
        class="titlebar-no-drag pointer-events-auto absolute top-3 right-0 z-30 flex items-center gap-2 pr-4"
        bind:clientWidth={topRightChromeWidth}
      >
        {#if uiStore.wsState !== 'connected'}
          <span
            class="floating-pill inline-flex items-center gap-1.5 rounded-full border border-warning/25 bg-base-200/90 px-2.5 py-1.5 text-[11px] font-medium text-warning backdrop-blur-md"
          >
            <span class="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-warning"></span>
            <span class="font-mono-tabular">WS {uiStore.wsState}</span>
          </span>
        {/if}

        {#if servicesStore.crashedCount > 0}
          <button
            type="button"
            onclick={() => uiStore.setView('services')}
            class="floating-pill inline-flex items-center gap-1.5 rounded-full border border-error/25 bg-base-200/90 px-2.5 py-1.5 text-[11px] font-medium text-error backdrop-blur-md transition-colors hover:bg-error/12"
            title="Inspect crashed Services"
          >
            <span class="inline-block h-1.5 w-1.5 rounded-full bg-error"></span>
            <span class="font-mono-tabular">{servicesStore.crashedCount} Crashed</span>
          </button>
        {/if}

        <div
          class="floating-pill flex items-center gap-0.5 rounded-full border border-base-content/8 bg-base-200/90 p-1 backdrop-blur-md"
        >
          <button
            type="button"
            onclick={() => uiStore.toggleInspector()}
            class="flex h-7 w-7 items-center justify-center rounded-full transition-colors {uiStore.inspectorOpen
              ? 'bg-primary/15 text-primary'
              : 'text-base-content/60 hover:bg-base-300/75 hover:text-base-content'}"
            title="Toggle Inspector (Cmd+\)"
            aria-label="Toggle Inspector"
          >
            <PanelRight class="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {#if hasWorkspaceTabBar}
        <WorkspaceTabBar
          conversation={isConversationTabView ? selectedConversation : null}
          bot={isConversationTabView ? selectedBot : null}
          standaloneRoot={standaloneTabRoot}
        />
      {/if}

      {#if uiStore.activeView === 'approvals'}
        <ApprovalsInbox />
      {:else if uiStore.activeView === 'harnesses'}
        <HarnessesView />
      {:else if uiStore.activeView === 'routines'}
        <RoutinesView />
      {:else if uiStore.activeView === 'services'}
        <ServicesView />
      {:else if uiStore.activeView === 'plugins'}
        <PluginsView />
      {:else if uiStore.activeView === 'providers'}
        <ProvidersView />
      {:else if uiStore.activeView === 'usage'}
        <UsageView />
      {:else if uiStore.activeView === 'settings'}
        <SettingsView />
      {:else if uiStore.activeView === 'code_session'}
        {#if selectedCodeSession}
          <CodeSessionCanvas session={selectedCodeSession} embeddedInTabBar={hasWorkspaceTabBar} />
        {:else}
          <NewCodeSessionView />
        {/if}
      {:else if uiStore.activeView === 'new_code_session'}
        <NewCodeSessionView />
      {:else if selectedConversation || selectedBot}
        <ConversationView
          conversation={selectedConversation}
          bot={selectedBot}
          hideHeader={isConversationTabView}
        />
      {:else}
        <div
          class="ambient-glow-hero flex flex-1 flex-col items-center justify-center px-6 text-center"
        >
          <h2 class="text-[24px] font-normal tracking-tight text-base-content">
            Ready when you are
          </h2>
          <p class="mt-2 max-w-sm text-[13px] text-base-content/50">
            Select a Channel or Bot from the sidebar, or press
            <kbd
              class="font-mono-tabular mx-1 rounded-md border border-base-content/10 bg-base-200 px-1.5 py-0.5 text-[11px] text-base-content/70"
            >
              ⌘K
            </kbd>
            to jump anywhere.
          </p>
        </div>
      {/if}
    </main>

    {#if uiStore.inspectorOpen}
      <div
        class="fixed inset-0 z-30 hidden bg-black/35 max-sm:block"
        aria-hidden="true"
        onclick={() => uiStore.closeInspector()}
      ></div>
      <div
        class="flex h-full shrink-0 p-2.5 pl-0 max-sm:fixed max-sm:inset-y-0 max-sm:right-0 max-sm:z-40 max-sm:pl-2.5"
      >
        <RightInspector />
      </div>
    {/if}
  {/if}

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
