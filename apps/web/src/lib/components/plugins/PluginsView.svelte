<script lang="ts">
  import { Blocks, BookOpen, KeyRound, Plug, RefreshCw, X } from '@lucide/svelte';
  import { pluginsStore } from '$lib/stores/plugins.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import McpServersTab from './McpServersTab.svelte';
  import PluginsTab from './PluginsTab.svelte';
  import SecretsTab from './SecretsTab.svelte';
  import SkillsRulesTab from './SkillsRulesTab.svelte';

  type PluginsSubTab = 'plugins' | 'mcp' | 'skills' | 'secrets';

  let activeTab = $state<PluginsSubTab>('plugins');
  let refreshing = $state(false);
  let togglingUserLayer = $state(false);
  let toggleError = $state<string | null>(null);

  let userAgentsEnabled = $derived(
    workspaceStore.workspace?.settings.userAgentsEnabled ??
      workspaceStore.settings?.userAgentsEnabled ??
      true,
  );

  $effect(() => {
    if (!pluginsStore.hydratedOnce && !pluginsStore.loading) {
      void pluginsStore.hydrate();
    }
  });

  async function handleRefreshAll(): Promise<void> {
    refreshing = true;
    toggleError = null;
    try {
      await pluginsStore.rescanUserLayer().catch(() => null);
      await pluginsStore.hydrate();
    } finally {
      refreshing = false;
    }
  }

  async function handleToggleUserLayer(e: Event): Promise<void> {
    const input = e.currentTarget as HTMLInputElement;
    const checked = input.checked;
    togglingUserLayer = true;
    toggleError = null;
    try {
      await workspaceStore.updateWorkspace({ settings: { userAgentsEnabled: checked } });
      await pluginsStore.rescanUserLayer();
    } catch (err) {
      toggleError = err instanceof Error ? err.message : 'Failed to update User Layer setting';
      input.checked = !checked;
    } finally {
      togglingUserLayer = false;
    }
  }
</script>

<div class="flex min-h-0 min-w-0 flex-1 flex-col">
  <header class="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-3 px-6 pt-5 pb-3">
    <div class="flex min-w-0 items-center gap-2.5">
      <h2
        id="plugins-modal-title"
        class="min-w-0 truncate text-[18px] font-semibold tracking-tight"
      >
        Plugins &amp; MCP
      </h2>
      {#if pluginsStore.pendingUserLayerReviewCount > 0}
        <Badge tone="warn">
          {pluginsStore.pendingUserLayerReviewCount} pending review
        </Badge>
      {/if}
      {#if pluginsStore.missingRequiredSecretsCount > 0}
        <Badge tone="warn">
          {pluginsStore.missingRequiredSecretsCount} missing secret{pluginsStore.missingRequiredSecretsCount ===
          1
            ? ''
            : 's'}
        </Badge>
      {/if}
    </div>

    <div class="flex shrink-0 flex-wrap items-center gap-2">
      <label
        class="inline-flex h-8 cursor-pointer items-center gap-2 rounded-full border border-base-content/8 bg-base-200/90 px-3 text-[12px] text-base-content/80 transition-colors hover:border-base-content/15"
        title="Discover read-only Skills, Rules, MCP Servers, Hooks, and Plugins from ~/.agents/"
      >
        <span class="font-mono-tabular text-[11px] font-medium">~/.agents</span>
        <input
          type="checkbox"
          class="toggle toggle-primary toggle-xs"
          checked={userAgentsEnabled}
          disabled={togglingUserLayer}
          aria-label="Enable User Layer (~/.agents)"
          onchange={handleToggleUserLayer}
        />
      </label>
      <Button variant="secondary" size="sm" disabled={refreshing} onclick={handleRefreshAll}>
        <RefreshCw class="h-3.5 w-3.5 {refreshing ? 'animate-spin' : ''}" />
        Refresh
      </Button>
      <button
        type="button"
        onclick={() => uiStore.closeWorkbenchModal()}
        aria-label="Close"
        class="btn btn-ghost btn-sm btn-circle text-base-content/55 hover:text-base-content"
      >
        <X class="h-4 w-4" />
      </button>
    </div>
  </header>

  <div class="shrink-0 px-6 pb-3">
    <div class="mx-auto max-w-4xl">
      <div
        role="tablist"
        aria-label="Plugins and MCP sections"
        class="inline-flex flex-wrap items-center gap-0.5 rounded-xl border border-base-content/8 bg-base-200/90 p-1"
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'plugins'}
          onclick={() => (activeTab = 'plugins')}
          class="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-medium transition-colors {activeTab ===
          'plugins'
            ? 'bg-base-300/90 text-base-content'
            : 'text-base-content/55 hover:text-base-content'}"
        >
          <Blocks class="h-3.5 w-3.5" />
          <span>Plugins</span>
          <span class="font-mono-tabular text-[11px] opacity-60">
            {pluginsStore.plugins.length}
          </span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'mcp'}
          onclick={() => (activeTab = 'mcp')}
          class="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-medium transition-colors {activeTab ===
          'mcp'
            ? 'bg-base-300/90 text-base-content'
            : 'text-base-content/55 hover:text-base-content'}"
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
          class="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-medium transition-colors {activeTab ===
          'skills'
            ? 'bg-base-300/90 text-base-content'
            : 'text-base-content/55 hover:text-base-content'}"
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
          class="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-medium transition-colors {activeTab ===
          'secrets'
            ? 'bg-base-300/90 text-base-content'
            : 'text-base-content/55 hover:text-base-content'}"
        >
          <KeyRound class="h-3.5 w-3.5" />
          <span>Secrets</span>
          <span class="font-mono-tabular text-[11px] opacity-60">
            {pluginsStore.secrets.length}
          </span>
        </button>
      </div>
    </div>
  </div>

  <div class="min-h-0 flex-1 overflow-y-auto px-6 py-3 pb-8">
    <div class="mx-auto max-w-4xl">
      {#if pluginsStore.error || toggleError}
        <div class="alert alert-error alert-soft mb-4 rounded-2xl py-2.5 text-[12px]">
          <span>{toggleError ?? pluginsStore.error}</span>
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
