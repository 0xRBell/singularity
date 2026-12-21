<script lang="ts">
  import {
    AlertTriangle,
    FolderOpen,
    GitBranch,
    Globe,
    Package,
    Plus,
    RefreshCw,
    Search,
    Trash2,
  } from '@lucide/svelte';
  import type {
    CapabilityReview,
    PluginCatalog,
    PluginCatalogEntry,
    PluginRecord,
    PluginSourceKind,
    UserLayerExecutableItem,
  } from '$lib/api/types';
  import { formatSourceKindLabel } from '$lib/plugins-helpers';
  import { pluginsStore } from '$lib/stores/plugins.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import CapabilityReviewCard from './CapabilityReviewCard.svelte';

  let showInstallDrawer = $state(false);
  let sourceKind = $state<PluginSourceKind>('local');
  let sourceUri = $state('');
  let gitRef = $state('');

  let previewing = $state(false);
  let installing = $state(false);
  let loadingCatalog = $state(false);
  let catalog = $state<PluginCatalog | null>(null);
  let pendingReview = $state<CapabilityReview | null>(null);
  let pendingInstallMeta = $state<{
    sourceKind: PluginSourceKind;
    sourceUri: string;
    pluginId?: string;
    ref?: string;
  } | null>(null);

  let busyPluginIds = $state<Record<string, boolean>>({});
  let busyUserItemKeys = $state<Record<string, boolean>>({});
  let actionError = $state<string | null>(null);
  let actionNotice = $state<string | null>(null);

  let pendingUserPlugins = $derived(
    (pluginsStore.userLayer?.executables ?? []).filter(
      (item) => item.kind === 'plugin' && item.status === 'pending_review' && !item.shadowedBy,
    ),
  );
  let otherUserPlugins = $derived(
    (pluginsStore.userLayer?.executables ?? []).filter(
      (item) => item.kind === 'plugin' && (item.status !== 'pending_review' || Boolean(item.shadowedBy)),
    ),
  );
  let pluginWarnings = $derived(
    pluginsStore.userLayerWarnings.filter(
      (w) =>
        w.code === 'plugin_shadowed' ||
        ((w.code === 'symlink_denied' || w.code === 'symlink_loop' || w.code === 'parse_error') &&
          w.path.includes('plugins')),
    ),
  );

  let hasDirectoryPicker = $derived(
    typeof window !== 'undefined' && typeof window.singularity?.selectDirectory === 'function',
  );

  function resetInstallState(): void {
    pendingReview = null;
    pendingInstallMeta = null;
    actionError = null;
  }

  function switchSourceKind(next: PluginSourceKind): void {
    sourceKind = next;
    sourceUri = '';
    gitRef = '';
    catalog = null;
    resetInstallState();
  }

  async function pickLocalDirectory(): Promise<void> {
    if (!window.singularity?.selectDirectory) return;
    const picked = await window.singularity.selectDirectory();
    if (picked) {
      sourceUri = picked;
    }
  }

  async function handleInspectCapabilities(): Promise<void> {
    const uri = sourceUri.trim();
    if (!uri) {
      actionError =
        sourceKind === 'local'
          ? 'Enter a local Plugin directory path.'
          : 'Enter a Git repository URL.';
      return;
    }

    actionError = null;
    actionNotice = null;
    previewing = true;
    try {
      const ref = sourceKind === 'git' && gitRef.trim() ? gitRef.trim() : undefined;
      const review = await pluginsStore.previewPlugin({
        sourceKind,
        sourceUri: uri,
        ref,
      });
      pendingReview = review;
      pendingInstallMeta = {
        sourceKind,
        sourceUri: uri,
        ref,
      };
    } catch (err) {
      actionError = err instanceof Error ? err.message : 'Failed to inspect Plugin capabilities';
    } finally {
      previewing = false;
    }
  }

  async function handleFetchCatalog(): Promise<void> {
    const uri = sourceUri.trim();
    if (!uri) {
      actionError = 'Enter a JSON Catalog URL or file path.';
      return;
    }
    actionError = null;
    actionNotice = null;
    pendingReview = null;
    loadingCatalog = true;
    try {
      catalog = await pluginsStore.fetchCatalog({ sourceUri: uri });
    } catch (err) {
      actionError = err instanceof Error ? err.message : 'Failed to load Plugin catalog';
      catalog = null;
    } finally {
      loadingCatalog = false;
    }
  }

  async function handleInspectCatalogEntry(entry: PluginCatalogEntry): Promise<void> {
    actionError = null;
    actionNotice = null;
    previewing = true;
    try {
      const catalogUri = sourceUri.trim();
      const review = await pluginsStore.previewPlugin({
        sourceKind: 'catalog',
        sourceUri: catalogUri,
        pluginId: entry.id,
        ref: entry.ref,
      });
      pendingReview = review;
      pendingInstallMeta = {
        sourceKind: 'catalog',
        sourceUri: catalogUri,
        pluginId: entry.id,
        ref: entry.ref,
      };
    } catch (err) {
      actionError =
        err instanceof Error ? err.message : `Failed to inspect ${entry.name} capabilities`;
    } finally {
      previewing = false;
    }
  }

  async function handleApproveInstall(): Promise<void> {
    if (!pendingInstallMeta || !pendingReview) return;
    installing = true;
    actionError = null;
    try {
      const res = await pluginsStore.installPlugin({
        sourceKind: pendingInstallMeta.sourceKind,
        sourceUri: pendingInstallMeta.sourceUri,
        pluginId: pendingInstallMeta.pluginId,
        ref: pendingInstallMeta.ref,
        approvedCapabilities: true,
        enabled: true,
      });
      actionNotice = `Installed ${res.plugin.manifest.name} v${res.plugin.version}.`;
      pendingReview = null;
      pendingInstallMeta = null;
      sourceUri = '';
      gitRef = '';
      showInstallDrawer = false;
    } catch (err) {
      actionError = err instanceof Error ? err.message : 'Failed to install Plugin';
    } finally {
      installing = false;
    }
  }

  async function handleTogglePlugin(plugin: PluginRecord): Promise<void> {
    busyPluginIds = { ...busyPluginIds, [plugin.id]: true };
    actionError = null;
    try {
      await pluginsStore.togglePlugin(plugin.id, { enabled: !plugin.enabled });
    } catch (err) {
      actionError = err instanceof Error ? err.message : 'Failed to update Plugin state';
    } finally {
      const next = { ...busyPluginIds };
      delete next[plugin.id];
      busyPluginIds = next;
    }
  }

  async function handleRefreshPlugin(plugin: PluginRecord): Promise<void> {
    busyPluginIds = { ...busyPluginIds, [plugin.id]: true };
    actionError = null;
    actionNotice = null;
    try {
      const res = await pluginsStore.refreshPlugin(plugin.id);
      actionNotice = `Updated ${res.plugin.manifest.name} to v${res.plugin.version}.`;
    } catch (err) {
      actionError = err instanceof Error ? err.message : 'Failed to update Plugin';
    } finally {
      const next = { ...busyPluginIds };
      delete next[plugin.id];
      busyPluginIds = next;
    }
  }

  async function handleUninstallPlugin(plugin: PluginRecord): Promise<void> {
    busyPluginIds = { ...busyPluginIds, [plugin.id]: true };
    actionError = null;
    actionNotice = null;
    try {
      await pluginsStore.uninstallPlugin(plugin.id);
      actionNotice = `Uninstalled ${plugin.manifest.name}.`;
    } catch (err) {
      actionError = err instanceof Error ? err.message : 'Failed to uninstall Plugin';
    } finally {
      const next = { ...busyPluginIds };
      delete next[plugin.id];
      busyPluginIds = next;
    }
  }

  async function handleApproveUserPlugin(item: UserLayerExecutableItem): Promise<void> {
    busyUserItemKeys = { ...busyUserItemKeys, [item.itemKey]: true };
    actionError = null;
    actionNotice = null;
    try {
      await pluginsStore.approveUserLayerItem(item.itemKey, item.digest, true);
      actionNotice = `Approved User Layer plugin "${item.name}".`;
    } catch (err) {
      actionError = err instanceof Error ? err.message : `Failed to approve "${item.name}"`;
    } finally {
      const next = { ...busyUserItemKeys };
      delete next[item.itemKey];
      busyUserItemKeys = next;
    }
  }

  async function handleToggleUserPlugin(
    item: UserLayerExecutableItem,
    enabled: boolean,
  ): Promise<void> {
    busyUserItemKeys = { ...busyUserItemKeys, [item.itemKey]: true };
    actionError = null;
    actionNotice = null;
    try {
      await pluginsStore.toggleUserLayerItem(item.itemKey, enabled);
    } catch (err) {
      actionError = err instanceof Error ? err.message : `Failed to update "${item.name}"`;
    } finally {
      const next = { ...busyUserItemKeys };
      delete next[item.itemKey];
      busyUserItemKeys = next;
    }
  }
</script>

<div class="space-y-5">
  <div class="flex flex-wrap items-center justify-between gap-3">
    <div>
      <h3 class="text-[13px] font-semibold text-base-content">Installed Plugins</h3>
      <p class="mt-0.5 text-[12px] text-base-content/55">
        Install versioned bundles contributing MCP Servers, Skills, Lifecycle Hooks, and Connectors.
      </p>
    </div>
    <Button
      variant={showInstallDrawer ? 'ghost' : 'primary'}
      size="sm"
      onclick={() => {
        showInstallDrawer = !showInstallDrawer;
        if (!showInstallDrawer) resetInstallState();
      }}
    >
      <Plus class="h-3.5 w-3.5" />
      {showInstallDrawer ? 'Close Installer' : 'Install Plugin'}
    </Button>
  </div>

  {#if actionError}
    <div class="alert alert-error alert-soft rounded-2xl py-2.5 text-[12px]">
      <span>{actionError}</span>
    </div>
  {/if}

  {#if actionNotice}
    <div class="alert alert-success alert-soft rounded-2xl py-2.5 text-[12px]">
      <span>{actionNotice}</span>
    </div>
  {/if}

  {#if pluginsStore.userLayer?.enabled === false}
    <div class="rounded-2xl bg-base-200/60 px-4 py-2.5 text-[12px] text-base-content/55 ring-1 ring-base-content/6">
      User Layer (<span class="font-mono-tabular">~/.agents/</span>) disabled. Toggle it on in the
      header to discover read-only Plugins, MCP Servers, Hooks, Skills, and Rules.
    </div>
  {/if}

  {#if pluginWarnings.length > 0}
    <div class="space-y-2">
      {#each pluginWarnings as warning (`${warning.code}:${warning.path}`)}
        <div
          class="flex items-start gap-2.5 rounded-2xl bg-warning/10 px-3.5 py-2.5 text-[12px] text-base-content/80 ring-1 ring-warning/25"
        >
          <AlertTriangle class="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" />
          <div class="min-w-0">
            <span class="font-medium">{warning.message}</span>
            <div class="font-mono-tabular mt-0.5 break-all text-[11px] text-base-content/50">
              {warning.code} · {warning.path}
            </div>
          </div>
        </div>
      {/each}
    </div>
  {/if}

  {#if pendingUserPlugins.length > 0}
    <section class="space-y-3">
      <div class="text-[12px] font-semibold text-base-content/80">
        Pending User Layer Plugin Review
      </div>
      {#each pendingUserPlugins as item (item.itemKey)}
        <CapabilityReviewCard
          review={item.review}
          mode="user_layer"
          subtitle="Pending User Layer Review · {item.sourcePath}"
          installing={Boolean(busyUserItemKeys[item.itemKey])}
          onApprove={() => handleApproveUserPlugin(item)}
          onCancel={() => handleToggleUserPlugin(item, false)}
        />
      {/each}
    </section>
  {/if}

  {#if showInstallDrawer}
    <div class="space-y-4 rounded-3xl bg-base-200/80 p-5 ring-1 ring-base-content/8">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="text-[13px] font-semibold text-base-content">Install Plugin</div>
        <div class="inline-flex items-center gap-1 rounded-full bg-base-300/65 p-1">
          <button
            type="button"
            onclick={() => switchSourceKind('local')}
            class="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[11px] font-medium transition-colors {sourceKind ===
            'local'
              ? 'bg-base-100 text-base-content shadow-xs'
              : 'text-base-content/60 hover:text-base-content'}"
          >
            <FolderOpen class="h-3 w-3" />
            Local Directory
          </button>
          <button
            type="button"
            onclick={() => switchSourceKind('git')}
            class="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[11px] font-medium transition-colors {sourceKind ===
            'git'
              ? 'bg-base-100 text-base-content shadow-xs'
              : 'text-base-content/60 hover:text-base-content'}"
          >
            <GitBranch class="h-3 w-3" />
            Git Repository URL
          </button>
          <button
            type="button"
            onclick={() => switchSourceKind('catalog')}
            class="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[11px] font-medium transition-colors {sourceKind ===
            'catalog'
              ? 'bg-base-100 text-base-content shadow-xs'
              : 'text-base-content/60 hover:text-base-content'}"
          >
            <Globe class="h-3 w-3" />
            JSON Catalog URL
          </button>
        </div>
      </div>

      {#if sourceKind === 'local'}
        <div class="space-y-2">
          <label class="block text-[11px] font-medium text-base-content/60" for="plugin-local-uri">
            Local Plugin Folder (Native manifest, Claude/.agents bundle, or SKILL.md directory)
          </label>
          <div class="flex flex-wrap items-center gap-2">
            <input
              id="plugin-local-uri"
              type="text"
              placeholder="/path/to/my-plugin"
              bind:value={sourceUri}
              class="input input-sm font-mono-tabular h-9 min-w-0 flex-1 rounded-xl bg-base-100 text-[12px]"
            />
            {#if hasDirectoryPicker}
              <Button variant="outline" size="sm" onclick={pickLocalDirectory}>Browse</Button>
            {/if}
            <Button
              variant="primary"
              size="sm"
              disabled={previewing}
              onclick={handleInspectCapabilities}
            >
              <Search class="h-3.5 w-3.5" />
              {previewing ? 'Inspecting...' : 'Inspect Capabilities'}
            </Button>
          </div>
        </div>
      {:else if sourceKind === 'git'}
        <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div class="sm:col-span-2">
            <label class="block text-[11px] font-medium text-base-content/60" for="plugin-git-uri">
              Git Repository URL
            </label>
            <input
              id="plugin-git-uri"
              type="text"
              placeholder="https://github.com/org/singularity-plugin.git"
              bind:value={sourceUri}
              class="input input-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-100 text-[12px]"
            />
          </div>
          <div>
            <label class="block text-[11px] font-medium text-base-content/60" for="plugin-git-ref">
              Tag / Branch / Commit (optional)
            </label>
            <input
              id="plugin-git-ref"
              type="text"
              placeholder="v1.0.0"
              bind:value={gitRef}
              class="input input-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-100 text-[12px]"
            />
          </div>
        </div>
        <div class="flex justify-end">
          <Button
            variant="primary"
            size="sm"
            disabled={previewing}
            onclick={handleInspectCapabilities}
          >
            <Search class="h-3.5 w-3.5" />
            {previewing ? 'Inspecting...' : 'Inspect Capabilities'}
          </Button>
        </div>
      {:else}
        <div class="space-y-3">
          <div>
            <label
              class="block text-[11px] font-medium text-base-content/60"
              for="plugin-catalog-uri"
            >
              JSON Catalog URL or Local Index Path
            </label>
            <div class="mt-1 flex flex-wrap items-center gap-2">
              <input
                id="plugin-catalog-uri"
                type="text"
                placeholder="https://example.com/singularity-catalog.json"
                bind:value={sourceUri}
                class="input input-sm font-mono-tabular h-9 min-w-0 flex-1 rounded-xl bg-base-100 text-[12px]"
              />
              <Button
                variant="secondary"
                size="sm"
                disabled={loadingCatalog}
                onclick={handleFetchCatalog}
              >
                {loadingCatalog ? 'Loading...' : 'Load Catalog'}
              </Button>
            </div>
          </div>

          {#if catalog}
            <div class="space-y-2 rounded-2xl bg-base-100/70 p-3.5 ring-1 ring-base-content/6">
              <div class="flex items-center justify-between gap-2">
                <div class="text-[12px] font-semibold text-base-content">
                  {catalog.name ?? 'Plugin Catalog'}
                </div>
                <Badge tone="neutral">{catalog.plugins.length} entries</Badge>
              </div>
              {#if catalog.description}
                <p class="text-[11px] text-base-content/55">{catalog.description}</p>
              {/if}
              {#if catalog.plugins.length === 0}
                <p class="py-2 text-[12px] text-base-content/50">
                  No Plugins found in this catalog.
                </p>
              {:else}
                <div class="space-y-2 pt-1">
                  {#each catalog.plugins as entry (entry.id)}
                    <div
                      class="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-base-200/70 px-3 py-2.5"
                    >
                      <div class="min-w-0">
                        <div class="flex flex-wrap items-center gap-2">
                          <span class="text-[12px] font-semibold text-base-content">
                            {entry.name}
                          </span>
                          <span class="font-mono-tabular text-[11px] text-base-content/45">
                            v{entry.version}
                          </span>
                          <Badge tone="neutral">{formatSourceKindLabel(entry.sourceKind)}</Badge>
                        </div>
                        {#if entry.description}
                          <p class="mt-0.5 text-[11px] text-base-content/55">
                            {entry.description}
                          </p>
                        {/if}
                      </div>
                      <Button
                        variant="secondary"
                        size="xs"
                        disabled={previewing}
                        onclick={() => handleInspectCatalogEntry(entry)}
                      >
                        Inspect Capabilities
                      </Button>
                    </div>
                  {/each}
                </div>
              {/if}
            </div>
          {/if}
        </div>
      {/if}

      {#if pendingReview}
        <CapabilityReviewCard
          review={pendingReview}
          {installing}
          onApprove={handleApproveInstall}
          onCancel={resetInstallState}
        />
      {/if}
    </div>
  {/if}

  {#if pluginsStore.plugins.length === 0}
    <div
      class="rounded-2xl bg-base-200/60 p-6 text-center text-[12px] text-base-content/55 ring-1 ring-base-content/6"
    >
      <Package class="mx-auto mb-2 h-5 w-5 opacity-45" />
      <p>No Plugins installed yet.</p>
      <p class="mt-1 text-[11px] text-base-content/45">
        Click <span class="font-medium text-base-content/75">Install Plugin</span> to load a local
        directory, Git repository, or catalog bundle.
      </p>
    </div>
  {:else}
    <div class="space-y-3">
      {#each pluginsStore.plugins as plugin (plugin.id)}
        {@const busy = Boolean(busyPluginIds[plugin.id])}
        {@const mcpCount = plugin.manifest.contributes.mcpServers.length}
        {@const skillCount = plugin.manifest.contributes.skills.length}
        {@const hookCount = plugin.manifest.contributes.hooks.length}
        {@const connCount = plugin.manifest.contributes.connectors.length}
        <div class="rounded-2xl bg-base-200/75 p-4 ring-1 ring-base-content/6">
          <div class="flex flex-wrap items-start justify-between gap-3">
            <div class="min-w-0 flex-1">
              <div class="flex flex-wrap items-center gap-2">
                <span class="text-[14px] font-semibold text-base-content">
                  {plugin.manifest.name}
                </span>
                <span class="font-mono-tabular text-[11px] text-base-content/45">
                  v{plugin.version}
                </span>
                <Badge tone="neutral">{formatSourceKindLabel(plugin.sourceKind)}</Badge>
                <Badge tone={plugin.enabled ? 'ok' : 'neutral'}>
                  {plugin.enabled ? 'Enabled' : 'Disabled'}
                </Badge>
              </div>
              {#if plugin.manifest.description}
                <p class="mt-1 text-[12px] leading-relaxed text-base-content/65">
                  {plugin.manifest.description}
                </p>
              {/if}
              <div class="font-mono-tabular mt-1.5 truncate text-[11px] text-base-content/45">
                {plugin.pluginId} · {plugin.sourceUri}
              </div>
            </div>

            <div class="flex shrink-0 items-center gap-2">
              <input
                type="checkbox"
                class="toggle toggle-primary toggle-sm"
                checked={plugin.enabled}
                disabled={busy}
                aria-label="Enable or disable {plugin.manifest.name}"
                onchange={() => handleTogglePlugin(plugin)}
              />
              <Button
                variant="secondary"
                size="xs"
                disabled={busy}
                onclick={() => handleRefreshPlugin(plugin)}
                title="Reload / Update Plugin"
              >
                <RefreshCw class="h-3 w-3 {busy ? 'animate-spin' : ''}" />
                Update
              </Button>
              <Button
                variant="ghost"
                size="xs"
                circle={true}
                disabled={busy}
                onclick={() => handleUninstallPlugin(plugin)}
                title="Uninstall Plugin"
                aria-label="Uninstall {plugin.manifest.name}"
              >
                <Trash2 class="h-3.5 w-3.5 text-base-content/60 hover:text-error" />
              </Button>
            </div>
          </div>

          <div class="mt-3 flex flex-wrap gap-1.5">
            <Badge tone={mcpCount > 0 ? 'accent' : 'neutral'}>{mcpCount} MCP</Badge>
            <Badge tone={skillCount > 0 ? 'accent' : 'neutral'}>{skillCount} Skills</Badge>
            <Badge tone={hookCount > 0 ? 'warn' : 'neutral'}>{hookCount} Hooks</Badge>
            <Badge tone={connCount > 0 ? 'accent' : 'neutral'}>{connCount} Connectors</Badge>
          </div>
        </div>
      {/each}
    </div>
  {/if}

  {#if otherUserPlugins.length > 0}
    <section class="space-y-3 border-t border-base-content/6 pt-5">
      <div>
        <h3 class="text-[13px] font-semibold text-base-content">
          User Layer Plugins (<span class="font-mono-tabular">~/.agents/plugins/</span>)
        </h3>
        <p class="mt-0.5 text-[12px] text-base-content/55">
          Loaded in place and strictly read-only. Enable or disable them here without modifying disk
          files.
        </p>
      </div>
      <div class="space-y-3">
        {#each otherUserPlugins as item (item.itemKey)}
          {@const busy = Boolean(busyUserItemKeys[item.itemKey])}
          {@const mcpCount = item.review.executables.mcpCommands.length}
          {@const skillCount = item.review.skills.length}
          {@const hookCount = item.review.executables.hooks.length}
          {@const connCount = item.review.executables.connectors.length}
          <div
            class="rounded-2xl bg-base-200/75 p-4 ring-1 ring-base-content/6 {item.shadowedBy
              ? 'opacity-70'
              : ''}"
          >
            <div class="flex flex-wrap items-start justify-between gap-3">
              <div class="min-w-0 flex-1">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="text-[14px] font-semibold text-base-content">{item.name}</span>
                  <span class="font-mono-tabular text-[11px] text-base-content/45">
                    v{item.review.version}
                  </span>
                  <Badge tone="neutral" class="border-info/25 bg-info/12 text-info">
                    User (~/.agents)
                  </Badge>
                  {#if item.shadowedBy}
                    <Badge tone="warn">
                      Shadowed by {item.shadowedBy === 'workspace' ? 'Workspace' : '.mcp.json'}
                    </Badge>
                  {:else if item.status === 'approved'}
                    <Badge tone="ok">Approved</Badge>
                  {:else if item.status === 'pending_review'}
                    <Badge tone="warn">Pending Review</Badge>
                  {:else}
                    <Badge tone="neutral">Disabled</Badge>
                  {/if}
                </div>
                {#if item.review.description}
                  <p class="mt-1 text-[12px] leading-relaxed text-base-content/65">
                    {item.review.description}
                  </p>
                {/if}
                <div class="font-mono-tabular mt-1.5 break-all text-[11px] text-base-content/45">
                  {item.itemKey} · {item.sourcePath}
                </div>
              </div>

              <div class="flex shrink-0 items-center gap-2">
                <input
                  type="checkbox"
                  class="toggle toggle-primary toggle-sm"
                  checked={item.enabled}
                  disabled={busy}
                  aria-label="Enable or disable User Layer plugin {item.name}"
                  onchange={() => handleToggleUserPlugin(item, !item.enabled)}
                />
              </div>
            </div>

            <div class="mt-3 flex flex-wrap gap-1.5">
              <Badge tone={mcpCount > 0 ? 'accent' : 'neutral'}>{mcpCount} MCP</Badge>
              <Badge tone={skillCount > 0 ? 'accent' : 'neutral'}>{skillCount} Skills</Badge>
              <Badge tone={hookCount > 0 ? 'warn' : 'neutral'}>{hookCount} Hooks</Badge>
              <Badge tone={connCount > 0 ? 'accent' : 'neutral'}>{connCount} Connectors</Badge>
            </div>
          </div>
        {/each}
      </div>
    </section>
  {/if}
</div>
