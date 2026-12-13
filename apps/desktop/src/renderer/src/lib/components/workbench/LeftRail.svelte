<script lang="ts">
  import type { Bot } from '@singularity/contracts';
  import { Bell, Cpu, Plus, Settings } from 'lucide-svelte';
  import { approvalsStore } from '$lib/stores/approvals.svelte';
  import { conversationsStore } from '$lib/stores/conversations.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';

  async function selectBot(bot: Bot): Promise<void> {
    const existing = conversationsStore.findDirectChatForBot(bot.id);
    uiStore.selectBotChat(bot.id, existing?.id ?? null);
    const conv = await conversationsStore.openDirectChatForBot(bot);
    uiStore.selectBotChat(bot.id, conv.id);
  }

  function statusDotClass(botId: string): string {
    const status = conversationsStore.botStatuses[botId] ?? 'idle';
    if (status === 'thinking') return 'bg-primary animate-pulse';
    if (status === 'waiting_approval') return 'bg-warning';
    if (status === 'error') return 'bg-error';
    return 'bg-success';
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

  <div class="mt-6 flex-1 space-y-1 overflow-y-auto">
    <div class="flex items-center justify-between px-3 py-1">
      <span class="text-[11px] font-semibold tracking-wider text-base-content/45 uppercase">
        Bots
      </span>
      <button
        type="button"
        onclick={() => (uiStore.newBotModalOpen = true)}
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
        <button
          type="button"
          onclick={() => selectBot(bot)}
          class="flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left transition-colors {active
            ? 'bg-base-300/90 text-base-content font-medium'
            : 'text-base-content/70 hover:bg-base-300/50 hover:text-base-content'}"
        >
          <span class="flex min-w-0 items-center gap-2.5">
            <span class="inline-block h-2 w-2 shrink-0 rounded-full {statusDotClass(bot.id)}"></span>
            <span class="truncate">{bot.name}</span>
          </span>
          <span class="font-mono-tabular shrink-0 text-[11px] text-base-content/40">
            @{bot.slug}
          </span>
        </button>
      {/each}
    {/if}
  </div>

  <div class="mt-auto space-y-1 pt-4">
    <div class="mx-2 mb-3 h-px bg-base-content/6"></div>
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
