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
    MoreHorizontal,
    PanelLeft,
    Pencil,
    Plus,
    Search,
    Server,
    Settings,
    Sun,
  } from '@lucide/svelte';
  import { approvalsStore } from '$lib/stores/approvals.svelte';
  import { conversationsStore } from '$lib/stores/conversations.svelte';
  import { routinesStore } from '$lib/stores/routines.svelte';
  import { servicesStore } from '$lib/stores/services.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import titlebarIcon from '../../../assets/titlebar-icon.png';
  import CodeRail from '$lib/components/code/CodeRail.svelte';
  import BotAvatar from '$lib/components/ui/BotAvatar.svelte';

  let connectionDotClass = $derived(
    uiStore.connectionState === 'online'
      ? uiStore.wsState === 'connected'
        ? 'bg-success'
        : 'bg-warning animate-pulse'
      : 'bg-error',
  );

  let moreActive = $derived(
    uiStore.activeView === 'plugins' ||
      uiStore.activeView === 'providers' ||
      (uiStore.inspectorOpen && uiStore.inspectorTab === 'files'),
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
</script>

<aside
  class="floating-panel flex h-full w-[248px] shrink-0 flex-col rounded-2xl border border-base-content/8 bg-base-200/95 text-[13px]"
>
  <!-- Top drag strip housing macOS traffic lights (x:22, y:22) -->
  <div class="titlebar-drag h-8 shrink-0"></div>

  <!-- Brand Wordmark + Search + Collapse Header -->
  <div class="titlebar-drag flex items-center justify-between gap-2 px-3.5 pb-2.5">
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

  <!-- Compact segmented Bots | Code surface switch -->
  <div class="px-2.5 pb-2.5">
    <div
      class="flex items-center gap-0.5 rounded-xl border border-base-content/6 bg-base-100/70 p-0.5 text-[12px]"
      role="tablist"
      aria-label="Workbench surface"
    >
      <button
        type="button"
        role="tab"
        aria-selected={uiStore.activeSurface === 'bots'}
        onclick={() => uiStore.setSurface('bots')}
        class="flex flex-1 items-center justify-center rounded-lg px-2 py-1 font-medium transition-colors {uiStore.activeSurface ===
        'bots'
          ? 'bg-base-300/90 text-base-content'
          : 'text-base-content/55 hover:text-base-content'}"
      >
        Bots
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={uiStore.activeSurface === 'code'}
        onclick={() => uiStore.setSurface('code')}
        class="flex flex-1 items-center justify-center rounded-lg px-2 py-1 font-medium transition-colors {uiStore.activeSurface ===
        'code'
          ? 'bg-base-300/90 text-base-content'
          : 'text-base-content/55 hover:text-base-content'}"
      >
        Code
      </button>
    </div>
  </div>

  {#if uiStore.activeSurface === 'code'}
    <CodeRail />
  {:else}
  <!-- Primary compact workbench navigation -->
  <div class="space-y-0.5 px-2.5 pb-3">
    <button
      type="button"
      onclick={() => uiStore.setView('approvals')}
      class="flex w-full items-center justify-between rounded-xl px-2.5 py-1.5 text-left transition-colors {uiStore.activeView ===
      'approvals'
        ? 'bg-base-300/90 font-medium text-base-content'
        : 'text-base-content/70 hover:bg-base-300/50 hover:text-base-content'}"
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
      onclick={() => uiStore.setView('routines')}
      class="flex w-full items-center justify-between rounded-xl px-2.5 py-1.5 text-left transition-colors {uiStore.activeView ===
      'routines'
        ? 'bg-base-300/90 font-medium text-base-content'
        : 'text-base-content/70 hover:bg-base-300/50 hover:text-base-content'}"
    >
      <span class="flex items-center gap-2.5">
        <Clock class="h-4 w-4 shrink-0 opacity-75" />
        <span>Routines</span>
      </span>
      {#if routinesStore.enabledCount > 0}
        <span class="font-mono-tabular text-[11px] text-base-content/40">
          {routinesStore.enabledCount}
        </span>
      {/if}
    </button>

    <button
      type="button"
      onclick={() => uiStore.setView('services')}
      class="flex w-full items-center justify-between rounded-xl px-2.5 py-1.5 text-left transition-colors {uiStore.activeView ===
      'services'
        ? 'bg-base-300/90 font-medium text-base-content'
        : 'text-base-content/70 hover:bg-base-300/50 hover:text-base-content'}"
    >
      <span class="flex items-center gap-2.5">
        <Server class="h-4 w-4 shrink-0 opacity-75" />
        <span>Services</span>
      </span>
      {#if servicesStore.crashedCount > 0}
        <span
          class="font-mono-tabular inline-flex items-center gap-1 rounded-full bg-error/15 px-1.5 py-0.5 text-[10px] font-semibold text-error"
        >
          {servicesStore.crashedCount}!
        </span>
      {:else if servicesStore.runningCount > 0}
        <span class="flex items-center gap-1.5">
          <span class="inline-block h-1.5 w-1.5 rounded-full bg-success"></span>
          <span class="font-mono-tabular text-[11px] text-base-content/45">
            {servicesStore.runningCount}
          </span>
        </span>
      {/if}
    </button>

    <!-- Collapsible More menu for secondary admin views -->
    <div>
      <button
        type="button"
        aria-expanded={uiStore.leftRailMoreOpen}
        onclick={() => uiStore.toggleLeftRailMore()}
        class="flex w-full items-center justify-between rounded-xl px-2.5 py-1.5 text-left transition-colors {moreActive &&
        !uiStore.leftRailMoreOpen
          ? 'text-base-content font-medium'
          : 'text-base-content/60 hover:bg-base-300/50 hover:text-base-content'}"
      >
        <span class="flex items-center gap-2.5">
          <MoreHorizontal class="h-4 w-4 shrink-0 opacity-75" />
          <span>More</span>
        </span>
        {#if uiStore.leftRailMoreOpen}
          <ChevronDown class="h-3.5 w-3.5 opacity-50" />
        {:else}
          <ChevronRight class="h-3.5 w-3.5 opacity-50" />
        {/if}
      </button>

      {#if uiStore.leftRailMoreOpen}
        <div class="mt-0.5 space-y-0.5 pl-3">
          <button
            type="button"
            onclick={() => uiStore.setView('plugins')}
            class="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-left text-[12.5px] transition-colors {uiStore.activeView ===
            'plugins'
              ? 'bg-base-300/90 font-medium text-base-content'
              : 'text-base-content/65 hover:bg-base-300/50 hover:text-base-content'}"
          >
            <Blocks class="h-3.5 w-3.5 shrink-0 opacity-75" />
            <span>Plugins &amp; MCP</span>
          </button>

          <button
            type="button"
            onclick={() => uiStore.setView('providers')}
            class="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-left text-[12.5px] transition-colors {uiStore.activeView ===
            'providers'
              ? 'bg-base-300/90 font-medium text-base-content'
              : 'text-base-content/65 hover:bg-base-300/50 hover:text-base-content'}"
          >
            <Cpu class="h-3.5 w-3.5 shrink-0 opacity-75" />
            <span>Providers</span>
          </button>

          <button
            type="button"
            onclick={() => uiStore.openFilesInspector()}
            class="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12.5px] text-base-content/65 transition-colors hover:bg-base-300/50 hover:text-base-content"
          >
            <span class="flex items-center gap-2.5">
              <FolderOpen class="h-3.5 w-3.5 shrink-0 opacity-75" />
              <span>Workspace Files</span>
            </span>
            {#if uiStore.inspectorOpen && uiStore.inspectorTab === 'files'}
              <span class="inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-primary"></span>
            {/if}
          </button>
        </div>
      {/if}
    </div>
  </div>

  <div class="mx-3.5 h-px bg-base-content/6"></div>

  <!-- Scrollable Channels & Bots lists -->
  <div class="min-h-0 flex-1 space-y-5 overflow-y-auto px-2.5 py-3">
    <div class="space-y-0.5">
      <div class="flex items-center justify-between px-2.5 pb-1">
        <span class="text-[11px] font-medium tracking-wide text-base-content/40">
          Channels
        </span>
        <button
          type="button"
          onclick={() => (uiStore.newChannelModalOpen = true)}
          class="flex h-5 w-5 items-center justify-center rounded-md text-base-content/45 transition-colors hover:bg-base-300/70 hover:text-base-content"
          title="New Channel"
          aria-label="New Channel"
        >
          <Plus class="h-3.5 w-3.5" />
        </button>
      </div>

      {#if conversationsStore.channels.length === 0}
        <button
          type="button"
          onclick={() => (uiStore.newChannelModalOpen = true)}
          class="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12.5px] text-base-content/45 transition-colors hover:bg-base-300/45 hover:text-base-content/80"
        >
          <Plus class="h-3.5 w-3.5" />
          <span>New Channel</span>
        </button>
      {:else}
        {#each conversationsStore.channels as channel (channel.id)}
          {@const active =
            uiStore.activeView === 'chat' && uiStore.selectedConversationId === channel.id}
          {@const running = conversationsStore.getActiveTurns(channel.id).length}
          <button
            type="button"
            onclick={() => selectChannel(channel)}
            class="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left transition-colors {active
              ? 'bg-base-300/90 font-medium text-base-content'
              : 'text-base-content/70 hover:bg-base-300/50 hover:text-base-content'}"
          >
            <span class="flex min-w-0 items-center gap-2">
              <Hash class="h-3.5 w-3.5 shrink-0 opacity-55" />
              <span class="truncate">{channel.title}</span>
            </span>
            {#if running > 0}
              <span class="inline-block h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-primary"></span>
            {/if}
          </button>
        {/each}
      {/if}
    </div>

    <div class="space-y-0.5">
      <div class="flex items-center justify-between px-2.5 pb-1">
        <span class="text-[11px] font-medium tracking-wide text-base-content/40">
          Bots
        </span>
        <button
          type="button"
          onclick={() => uiStore.openNewBotModal()}
          class="flex h-5 w-5 items-center justify-center rounded-md text-base-content/45 transition-colors hover:bg-base-300/70 hover:text-base-content"
          title="New Bot"
          aria-label="New Bot"
        >
          <Plus class="h-3.5 w-3.5" />
        </button>
      </div>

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
          {@const active = uiStore.activeView === 'chat' && uiStore.selectedBotId === bot.id}
          {@const status = conversationsStore.botStatuses[bot.id] ?? 'idle'}
          <div
            class="group flex items-center gap-1 rounded-xl transition-colors {active
              ? 'bg-base-300/90 font-medium text-base-content'
              : 'text-base-content/75 hover:bg-base-300/50 hover:text-base-content'}"
          >
            <button
              type="button"
              onclick={() => selectBot(bot)}
              class="flex min-w-0 flex-1 items-center gap-2.5 px-2.5 py-1.5 text-left"
            >
              <BotAvatar avatar={bot.avatar} name={bot.name} seed={bot.id} {status} size="xl" />
              <span class="truncate">{bot.name}</span>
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
  </div>
  {/if}

  <!-- Compact Workspace + Settings/Theme Footer -->
  <div class="flex items-center justify-between gap-2 border-t border-base-content/6 px-3 py-2.5">
    <button
      type="button"
      onclick={() => uiStore.setView('settings')}
      class="flex min-w-0 flex-1 items-center gap-2 rounded-xl px-1.5 py-1 text-left transition-colors hover:bg-base-300/50"
      title="Workspace Settings"
    >
      <span class="relative flex h-2 w-2 shrink-0 items-center justify-center">
        <span class="inline-block h-2 w-2 rounded-full {connectionDotClass}"></span>
      </span>
      <div class="min-w-0 flex-1">
        <div class="truncate text-[12px] font-medium text-base-content/90">
          {workspaceStore.workspace?.name ?? 'Singularity'}
        </div>
        <div class="font-mono-tabular truncate text-[10px] text-base-content/40">
          {uiStore.wsState === 'connected' ? 'Local · Online' : `WS ${uiStore.wsState}`}
        </div>
      </div>
    </button>

    <div class="flex shrink-0 items-center gap-0.5">
      <button
        type="button"
        onclick={() => uiStore.setView('settings')}
        class="flex h-7 w-7 items-center justify-center rounded-lg transition-colors {uiStore.activeView ===
        'settings'
          ? 'bg-base-300 text-base-content'
          : 'text-base-content/50 hover:bg-base-300/70 hover:text-base-content'}"
        title="Settings"
        aria-label="Settings"
      >
        <Settings class="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        onclick={() => uiStore.toggleTheme()}
        class="flex h-7 w-7 items-center justify-center rounded-lg text-base-content/50 transition-colors hover:bg-base-300/70 hover:text-base-content"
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
