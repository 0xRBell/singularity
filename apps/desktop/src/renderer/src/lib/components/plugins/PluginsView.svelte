<script lang="ts">
  import { Blocks, BookOpen, KeyRound, Plug, RefreshCw } from 'lucide-svelte';
  import { pluginsStore } from '$lib/stores/plugins.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import McpServersTab from './McpServersTab.svelte';
  import PluginsTab from './PluginsTab.svelte';
  import SecretsTab from './SecretsTab.svelte';
  import SkillsRulesTab from './SkillsRulesTab.svelte';

  type PluginsSubTab = 'plugins' | 'mcp' | 'skills' | 'secrets';

  let activeTab = $state<PluginsSubTab>('plugins');
  let refreshing = $state(false);

  $effect(() => {
    if (!pluginsStore.hydratedOnce && !pluginsStore.loading) {
      void pluginsStore.hydrate();
    }
  });

  async function handleRefreshAll(): Promise<void> {
    refreshing = true;
    try {
      await pluginsStore.hydrate();
    } finally {
      refreshing = false;
    }
  }
</script>

<div class="flex h-full min-h-0 min-w-0 flex-col bg-base-100">
  <header class="flex min-h-13 min-w-0 shrink-0 flex-wrap items-center justify-between gap-3 px-6 py-2.5">
    <div class="flex min-w-0 items-center gap-2.5">
      <h2 class="min-w-0 truncate text-[15px] font-semibold tracking-tight">
        Plugins &amp; MCP
      </h2>
      {#if pluginsStore.missingRequiredSecretsCount > 0}
        <Badge tone="warn">
          {pluginsStore.missingRequiredSecretsCount} missing secret{pluginsStore.missingRequiredSecretsCount ===
          1
            ? ''
            : 's'}
        </Badge>
      {/if}
    </div>

    <div class="flex shrink-0 items-center gap-2">
      <Button variant="secondary" size="sm" disabled={refreshing} onclick={handleRefreshAll}>
        <RefreshCw class="h-3.5 w-3.5 {refreshing ? 'animate-spin' : ''}" />
        Refresh
      </Button>
    </div>
  </header>

  <div class="shrink-0 px-6 pb-3">
    <div class="mx-auto max-w-4xl">
      <div
        role="tablist"
        aria-label="Plugins and MCP sections"
        class="inline-flex flex-wrap items-center gap-1 rounded-2xl bg-base-200/85 p-1 ring-1 ring-base-content/6"
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'plugins'}
          onclick={() => (activeTab = 'plugins')}
          class="inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-[12px] font-medium transition-colors {activeTab ===
          'plugins'
            ? 'bg-base-100 text-base-content shadow-xs'
            : 'text-base-content/60 hover:text-base-content'}"
        >
          <Blocks class="h-3.5 w-3.5" />
          <span>Plugins</span>
          <span class="font-mono-tabular text-[11px] opacity-60">{pluginsStore.plugins.length}</span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'mcp'}
          onclick={() => (activeTab = 'mcp')}
          class="inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-[12px] font-medium transition-colors {activeTab ===
          'mcp'
            ? 'bg-base-100 text-base-content shadow-xs'
            : 'text-base-content/60 hover:text-base-content'}"
        >
          <Plug class="h-3.5 w-3.5" />
          <span>MCP Servers</span>
          <span class="font-mono-tabular text-[11px] opacity-60">
            {pluginsStore.mcpServers.length}
          </span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'skills'}
          onclick={() => (activeTab = 'skills')}
          class="inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-[12px] font-medium transition-colors {activeTab ===
          'skills'
            ? 'bg-base-100 text-base-content shadow-xs'
            : 'text-base-content/60 hover:text-base-content'}"
        >
          <BookOpen class="h-3.5 w-3.5" />
          <span>Skills &amp; Rules</span>
          <span class="font-mono-tabular text-[11px] opacity-60">
            {pluginsStore.activeSkills.length}
          </span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'secrets'}
          onclick={() => (activeTab = 'secrets')}
          class="inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-[12px] font-medium transition-colors {activeTab ===
          'secrets'
            ? 'bg-base-100 text-base-content shadow-xs'
            : 'text-base-content/60 hover:text-base-content'}"
        >
          <KeyRound class="h-3.5 w-3.5" />
          <span>Secrets Vault</span>
          <span class="font-mono-tabular text-[11px] opacity-60">
            {pluginsStore.secrets.length}
          </span>
        </button>
      </div>
    </div>
  </div>

  <div class="min-h-0 flex-1 overflow-y-auto px-6 py-3 pb-8">
    <div class="mx-auto max-w-4xl">
      {#if pluginsStore.error}
        <div class="alert alert-error alert-soft mb-4 rounded-2xl py-2.5 text-[12px]">
          <span>{pluginsStore.error}</span>
        </div>
      {/if}

      {#if activeTab === 'plugins'}
        <PluginsTab />
      {:else if activeTab === 'mcp'}
        <McpServersTab />
      {:else if activeTab === 'skills'}
        <SkillsRulesTab />
      {:else}
        <SecretsTab />
      {/if}
    </div>
  </div>
</div>
