<script lang="ts">
  import type { Bot, Conversation } from '@singularity/contracts';
  import { Bell, Blocks, Clock, Cpu, FolderOpen, Hash, Pencil, Plus, Server, Settings } from 'lucide-svelte';
  import { approvalsStore } from '$lib/stores/approvals.svelte';
  import { conversationsStore } from '$lib/stores/conversations.svelte';
  import { routinesStore } from '$lib/stores/routines.svelte';
  import { servicesStore } from '$lib/stores/services.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';
  import BotAvatar from '$lib/components/ui/BotAvatar.svelte';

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

<aside class="flex w-60 shrink-0 flex-col bg-base-200/75 px-3 py-3.5 text-[13px]">
  <div class="space-y-1">
    <button
      type="button"
      onclick={() => uiStore.setView('approvals')}
      class="flex w-full items-center justify-between rounded-xl px-3 py-2 text-left transition-colors {uiStore.activeView ===
      'approvals'
        ? 'bg-base-300/90 text-base-content font-medium'
        : 'text-base-content/70 hover:bg-base-300/50 hover:text-base-content'}"
    >
      <span class="flex items-center gap-2.5">
        <Bell class="h-4 w-4 opacity-80" />
        <span>Approvals Inbox</span>
      </span>
      {#if approvalsStore.pendingCount > 0}
        <Badge tone="warn">{approvalsStore.pendingCount}</Badge>
      {/if}
    </button>
  </div>

  <div class="mt-5 flex-1 space-y-5 overflow-y-auto">
    <div class="space-y-1">
      <div class="flex items-center justify-between px-3 py-1">
        <span class="text-[11px] font-semibold tracking-wider text-base-content/45 uppercase">
          Channels
        </span>
        <button
          type="button"
          onclick={() => (uiStore.newChannelModalOpen = true)}
          class="btn btn-ghost btn-xs btn-circle text-base-content/60 hover:text-base-content"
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
          class="flex w-full items-center gap-2 rounded-xl px-3 py-1.5 text-left text-[12px] text-base-content/45 transition-colors hover:bg-base-300/40 hover:text-base-content/75"
        >
          <Plus class="h-3.5 w-3.5" />
          <span>Create a Channel</span>
        </button>
      {:else}
        {#each conversationsStore.channels as channel (channel.id)}
          {@const active =
            uiStore.activeView === 'chat' && uiStore.selectedConversationId === channel.id}
          {@const running = conversationsStore.getActiveTurns(channel.id).length}
          <button
            type="button"
            onclick={() => selectChannel(channel)}
            class="flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left transition-colors {active
              ? 'bg-base-300/90 text-base-content font-medium'
              : 'text-base-content/70 hover:bg-base-300/50 hover:text-base-content'}"
          >
            <span class="flex min-w-0 items-center gap-2">
              <Hash class="h-3.5 w-3.5 shrink-0 opacity-65" />
              <span class="truncate">{channel.title}</span>
            </span>
            {#if running > 0}
              <span class="inline-block h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-primary"></span>
            {/if}
          </button>
        {/each}
      {/if}
    </div>

    <div class="space-y-1">
      <div class="flex items-center justify-between px-3 py-1">
        <span class="text-[11px] font-semibold tracking-wider text-base-content/45 uppercase">
          Bots (Direct)
        </span>
        <button
          type="button"
          onclick={() => uiStore.openNewBotModal()}
          class="btn btn-ghost btn-xs btn-circle text-base-content/60 hover:text-base-content"
          title="New Bot"
          aria-label="New Bot"
        >
          <Plus class="h-3.5 w-3.5" />
        </button>
      </div>

      {#if workspaceStore.bots.length === 0}
        <div class="px-3 py-2 text-[12px] text-base-content/45">No Bots yet</div>
      {:else}
        {#each workspaceStore.bots as bot (bot.id)}
          {@const active = uiStore.activeView === 'chat' && uiStore.selectedBotId === bot.id}
          {@const status = conversationsStore.botStatuses[bot.id] ?? 'idle'}
          <div
            class="group flex items-center gap-1 rounded-xl transition-colors {active
              ? 'bg-base-300/90 text-base-content font-medium'
              : 'text-base-content/70 hover:bg-base-300/50 hover:text-base-content'}"
          >
            <button
              type="button"
              onclick={() => selectBot(bot)}
              class="flex min-w-0 flex-1 items-center justify-between gap-2 px-2.5 py-1.5 text-left"
            >
              <span class="flex min-w-0 items-center gap-2.5">
                <BotAvatar avatar={bot.avatar} name={bot.name} seed={bot.id} {status} size="sm" />
                <span class="truncate">{bot.name}</span>
              </span>
              <span class="font-mono-tabular shrink-0 text-[11px] text-base-content/40 group-hover:hidden">
                @{bot.slug}
              </span>
            </button>
            <button
              type="button"
              onclick={(e) => {
                e.stopPropagation();
                uiStore.openEditBotModal(bot.id);
              }}
              class="btn btn-ghost btn-xs btn-circle mr-1 hidden shrink-0 text-base-content/50 hover:text-base-content group-hover:inline-flex"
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

  <div class="mt-auto space-y-1 pt-4">
    <div class="mx-2 mb-3 h-px bg-base-content/6"></div>
    <button
      type="button"
      onclick={() => uiStore.setView('routines')}
      class="flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left transition-colors {uiStore.activeView ===
      'routines'
        ? 'bg-base-300/90 text-base-content font-medium'
        : 'text-base-content/70 hover:bg-base-300/50 hover:text-base-content'}"
    >
      <span class="flex items-center gap-2.5">
        <Clock class="h-4 w-4 opacity-80" />
        <span>Routines</span>
      </span>
      {#if routinesStore.enabledCount > 0}
        <Badge tone="neutral">{routinesStore.enabledCount}</Badge>
      {/if}
    </button>
    <button
      type="button"
      onclick={() => uiStore.setView('services')}
      class="flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left transition-colors {uiStore.activeView ===
      'services'
        ? 'bg-base-300/90 text-base-content font-medium'
        : 'text-base-content/70 hover:bg-base-300/50 hover:text-base-content'}"
    >
      <span class="flex items-center gap-2.5">
        <Server class="h-4 w-4 opacity-80" />
        <span>Services</span>
      </span>
      {#if servicesStore.crashedCount > 0}
        <Badge tone="err">{servicesStore.crashedCount}!</Badge>
      {:else if servicesStore.runningCount > 0}
        <Badge tone="ok">{servicesStore.runningCount}</Badge>
      {/if}
    </button>
    <button
      type="button"
      onclick={() => uiStore.openFilesInspector()}
      class="flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-base-content/70 transition-colors hover:bg-base-300/50 hover:text-base-content"
    >
      <span class="flex items-center gap-2.5">
        <FolderOpen class="h-4 w-4 opacity-80" />
        <span>Workspace Files</span>
      </span>
      {#if uiStore.inspectorOpen && uiStore.inspectorTab === 'files'}
        <span
          class="inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-primary"
          title="Files drawer open in Right Inspector"
        ></span>
      {/if}
    </button>
    <button
      type="button"
      onclick={() => uiStore.setView('plugins')}
      class="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left transition-colors {uiStore.activeView ===
      'plugins'
        ? 'bg-base-300/90 text-base-content font-medium'
        : 'text-base-content/70 hover:bg-base-300/50 hover:text-base-content'}"
    >
      <Blocks class="h-4 w-4 opacity-80" />
      <span>Plugins &amp; MCP</span>
    </button>
    <button
      type="button"
      onclick={() => uiStore.setView('providers')}
      class="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left transition-colors {uiStore.activeView ===
      'providers'
        ? 'bg-base-300/90 text-base-content font-medium'
        : 'text-base-content/70 hover:bg-base-300/50 hover:text-base-content'}"
    >
      <Cpu class="h-4 w-4 opacity-80" />
      <span>Providers</span>
    </button>
    <button
      type="button"
      onclick={() => uiStore.setView('settings')}
      class="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left transition-colors {uiStore.activeView ===
      'settings'
        ? 'bg-base-300/90 text-base-content font-medium'
        : 'text-base-content/70 hover:bg-base-300/50 hover:text-base-content'}"
    >
      <Settings class="h-4 w-4 opacity-80" />
      <span>Settings</span>
    </button>
  </div>
</aside>
