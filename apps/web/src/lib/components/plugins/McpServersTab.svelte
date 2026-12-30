<script lang="ts">
  import {
    Activity,
    AlertTriangle,
    Check,
    FileJson,
    Plug,
    Plus,
    Trash2,
    XCircle,
  } from '@lucide/svelte';
  import type { Bot } from '@singularity/contracts';
  import type { McpServerConfig, McpServerRecord, UserLayerExecutableItem } from '$lib/api/types';
  import {
    formatMcpEndpoint,
    isMcpEnabledForBot,
    nextBotMcpOverrides,
    parseKeyValueLines,
    parseMcpImportSnippet,
  } from '$lib/plugins-helpers';
  import { pluginsStore } from '$lib/stores/plugins.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import CapabilityReviewCard from './CapabilityReviewCard.svelte';

  let activePanel = $state<'none' | 'add' | 'import'>('none');

  // Add form state
  let serverName = $state('');
  let serverId = $state('');
  let transport = $state<'stdio' | 'http'>('stdio');
  let command = $state('');
  let argsText = $state('');
  let envText = $state('');
  let httpUrl = $state('');
  let headersText = $state('');
  let savingAdd = $state(false);

  // Import JSON state
  let importJsonText = $state('');
  let importing = $state(false);

  let testingIds = $state<Record<string, boolean>>({});
  let busyIds = $state<Record<string, boolean>>({});
  let busyUserItemKeys = $state<Record<string, boolean>>({});
  let busyMatrixCells = $state<Record<string, boolean>>({});
  let actionError = $state<string | null>(null);
  let actionNotice = $state<string | null>(null);

  let enabledServers = $derived(pluginsStore.mcpServers.filter((s) => s.enabled));
  let pendingUserItems = $derived(
    (pluginsStore.userLayer?.executables ?? []).filter(
      (item) =>
        (item.kind === 'mcp' || item.kind === 'hooks') &&
        item.status === 'pending_review' &&
        !item.shadowedBy,
    ),
  );
  let otherUserItems = $derived(
    (pluginsStore.userLayer?.executables ?? []).filter(
      (item) =>
        (item.kind === 'mcp' || item.kind === 'hooks') &&
        (item.status !== 'pending_review' || Boolean(item.shadowedBy)),
    ),
  );
  let mcpWarnings = $derived(
    pluginsStore.userLayerWarnings.filter(
      (w) =>
        w.code === 'mcp_shadowed' ||
        ((w.code === 'parse_error' || w.code === 'symlink_denied' || w.code === 'symlink_loop') &&
          (w.path.includes('mcp') || w.path.includes('hooks'))),
    ),
  );

  function slugifyId(name: string): string {
    return name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '');
  }

  async function handleAddServer(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    actionError = null;
    actionNotice = null;

    const cleanName = serverName.trim();
    const cleanId = serverId.trim() || slugifyId(cleanName);
    if (!cleanName || !cleanId) {
      actionError = 'Enter a name for the MCP Server.';
      return;
    }

    let config: McpServerConfig;
    if (transport === 'stdio') {
      const cmd = command.trim();
      if (!cmd) {
        actionError = 'Enter a command for the stdio MCP Server.';
        return;
      }
      const args = argsText
        .trim()
        .split(/\s+/)
        .filter((part) => part.length > 0);
      config = {
        id: cleanId,
        name: cleanName,
        transport: 'stdio',
        command: cmd,
        args,
        env: parseKeyValueLines(envText),
      };
    } else {
      const url = httpUrl.trim();
      if (!url) {
        actionError = 'Enter an HTTP URL for the MCP Server.';
        return;
      }
      config = {
        id: cleanId,
        name: cleanName,
        transport: 'http',
        url,
        headers: parseKeyValueLines(headersText),
      };
    }

    savingAdd = true;
    try {
      const created = await pluginsStore.createMcpServer({
        name: cleanName,
        config,
        enabled: true,
      });
      actionNotice = `Added MCP Server "${created.name}".`;
      serverName = '';
      serverId = '';
      command = '';
      argsText = '';
      envText = '';
      httpUrl = '';
      headersText = '';
      activePanel = 'none';
    } catch (err) {
      actionError = err instanceof Error ? err.message : 'Failed to create MCP Server';
    } finally {
      savingAdd = false;
    }
  }

  async function handleImportJson(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    actionError = null;
    actionNotice = null;
    importing = true;
    try {
      const payload = parseMcpImportSnippet(importJsonText);
      const imported = await pluginsStore.importMcpServers(
        payload as Parameters<typeof pluginsStore.importMcpServers>[0],
      );
      actionNotice = `Imported ${imported.length} MCP Server${imported.length === 1 ? '' : 's'}.`;
      importJsonText = '';
      activePanel = 'none';
    } catch (err) {
      actionError = err instanceof Error ? err.message : 'Failed to import MCP JSON';
    } finally {
      importing = false;
    }
  }

  async function handleTestServer(server: McpServerRecord): Promise<void> {
    testingIds = { ...testingIds, [server.id]: true };
    actionError = null;
    try {
      await pluginsStore.testMcpServer(server.id);
    } catch (err) {
      actionError = err instanceof Error ? err.message : `Health test failed for ${server.name}`;
    } finally {
      const next = { ...testingIds };
      delete next[server.id];
      testingIds = next;
    }
  }

  async function handleToggleServer(server: McpServerRecord): Promise<void> {
    busyIds = { ...busyIds, [server.id]: true };
    actionError = null;
    try {
      await pluginsStore.updateMcpServer(server.id, { enabled: !server.enabled });
    } catch (err) {
      actionError = err instanceof Error ? err.message : 'Failed to update MCP Server';
    } finally {
      const next = { ...busyIds };
      delete next[server.id];
      busyIds = next;
    }
  }

  async function handleDeleteServer(server: McpServerRecord): Promise<void> {
    busyIds = { ...busyIds, [server.id]: true };
    actionError = null;
    actionNotice = null;
    try {
      await pluginsStore.deleteMcpServer(server.id);
      actionNotice = `Deleted MCP Server "${server.name}".`;
    } catch (err) {
      actionError = err instanceof Error ? err.message : 'Failed to delete MCP Server';
    } finally {
      const next = { ...busyIds };
      delete next[server.id];
      busyIds = next;
    }
  }

  async function handleToggleBotMcp(bot: Bot, server: McpServerRecord): Promise<void> {
    const cellKey = `${bot.id}:${server.id}`;
    busyMatrixCells = { ...busyMatrixCells, [cellKey]: true };
    actionError = null;
    try {
      const currentlyEnabled = isMcpEnabledForBot(server, bot);
      const nextOverrides = nextBotMcpOverrides(bot, server, !currentlyEnabled);
      await workspaceStore.updateBot(bot.id, { mcpOverrides: nextOverrides });
    } catch (err) {
      actionError =
        err instanceof Error ? err.message : `Failed to update MCP access for @${bot.slug}`;
    } finally {
      const next = { ...busyMatrixCells };
      delete next[cellKey];
      busyMatrixCells = next;
    }
  }

  function pluginNameFor(pluginId: string | null): string | null {
    if (!pluginId) return null;
    return (
      pluginsStore.plugins.find((p) => p.pluginId === pluginId || p.id === pluginId)?.manifest
        .name ?? pluginId
    );
  }

  function safeUserItemEndpoint(item: UserLayerExecutableItem): string {
    const cmd = item.review.executables.mcpCommands[0];
    if (cmd) {
      if (cmd.transport === 'http') return cmd.url ?? 'HTTP endpoint';
      return [cmd.command, ...(cmd.args ?? [])].filter(Boolean).join(' ');
    }
    const hooks = item.review.executables.hooks;
    if (hooks.length > 0) {
      return `${hooks.length} hook${hooks.length === 1 ? '' : 's'}: ${hooks
        .map((h) => h.event)
        .join(', ')}`;
    }
    return item.sourcePath;
  }

  async function handleApproveUserItem(item: UserLayerExecutableItem): Promise<void> {
    busyUserItemKeys = { ...busyUserItemKeys, [item.itemKey]: true };
    actionError = null;
    actionNotice = null;
    try {
      await pluginsStore.approveUserLayerItem(item.itemKey, item.digest, true);
      actionNotice = `Approved User Layer ${item.kind === 'hooks' ? 'hooks' : 'MCP server'} "${item.name}".`;
    } catch (err) {
      actionError = err instanceof Error ? err.message : `Failed to approve "${item.name}"`;
    } finally {
      const next = { ...busyUserItemKeys };
      delete next[item.itemKey];
      busyUserItemKeys = next;
    }
  }

  async function handleToggleUserItem(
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

<div class="space-y-6">
  <div class="flex flex-wrap items-center justify-between gap-3">
    <div>
      <h3 class="text-[13px] font-semibold text-base-content">App-Level MCP Servers</h3>
      <p class="mt-0.5 text-[12px] text-base-content/55">
        Configure each MCP Server once at the app level and control per-Bot access below.
      </p>
    </div>
    <div class="flex shrink-0 flex-wrap items-center gap-2">
      <Button
        variant={activePanel === 'import' ? 'secondary' : 'outline'}
        size="sm"
        onclick={() => {
          activePanel = activePanel === 'import' ? 'none' : 'import';
          actionError = null;
        }}
      >
        <FileJson class="h-3.5 w-3.5" />
        Import MCP JSON
      </Button>
      <Button
        variant={activePanel === 'add' ? 'ghost' : 'primary'}
        size="sm"
        onclick={() => {
          activePanel = activePanel === 'add' ? 'none' : 'add';
          actionError = null;
        }}
      >
        <Plus class="h-3.5 w-3.5" />
        {activePanel === 'add' ? 'Close Form' : 'Add MCP Server'}
      </Button>
    </div>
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
    <div
      class="rounded-2xl bg-base-200/60 px-4 py-2.5 text-[12px] text-base-content/55 ring-1 ring-base-content/6"
    >
      User Layer (<span class="font-mono-tabular">~/.agents/</span>) disabled. Toggle it on in the
      header to discover read-only MCP Servers and Hooks.
    </div>
  {/if}

  {#if mcpWarnings.length > 0}
    <div class="space-y-2">
      {#each mcpWarnings as warning (`${warning.code}:${warning.path}`)}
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

  {#if pendingUserItems.length > 0}
    <section class="space-y-3">
      <div class="text-[12px] font-semibold text-base-content/80">Pending User Layer Review</div>
      {#each pendingUserItems as item (item.itemKey)}
        <CapabilityReviewCard
          review={item.review}
          mode="user_layer"
          subtitle="Pending User Layer Review · {item.kind === 'hooks'
            ? 'Hooks'
            : 'MCP Server'} · {item.sourcePath}"
          installing={Boolean(busyUserItemKeys[item.itemKey])}
          onApprove={() => handleApproveUserItem(item)}
          onCancel={() => handleToggleUserItem(item, false)}
        />
      {/each}
    </section>
  {/if}

  {#if activePanel === 'add'}
    <form
      onsubmit={handleAddServer}
      class="space-y-4 rounded-3xl bg-base-200/80 p-5 ring-1 ring-primary/25"
    >
      <div class="flex flex-wrap items-center justify-between gap-2">
        <span class="text-[13px] font-semibold text-base-content">Add MCP Server</span>
        <div class="inline-flex items-center gap-1 rounded-full bg-base-300/65 p-1">
          <button
            type="button"
            onclick={() => (transport = 'stdio')}
            class="rounded-full px-3 py-1 text-[11px] font-medium transition-colors {transport ===
            'stdio'
              ? 'bg-base-100 text-base-content shadow-xs'
              : 'text-base-content/60 hover:text-base-content'}"
          >
            stdio
          </button>
          <button
            type="button"
            onclick={() => (transport = 'http')}
            class="rounded-full px-3 py-1 text-[11px] font-medium transition-colors {transport ===
            'http'
              ? 'bg-base-100 text-base-content shadow-xs'
              : 'text-base-content/60 hover:text-base-content'}"
          >
            HTTP / SSE
          </button>
        </div>
      </div>

      <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <label class="block text-[11px] font-medium text-base-content/60" for="mcp-add-name">
            Display Name
          </label>
          <input
            id="mcp-add-name"
            type="text"
            placeholder="GitHub"
            bind:value={serverName}
            class="input input-sm mt-1 h-9 w-full rounded-xl bg-base-100 text-[12px]"
          />
        </div>
        <div>
          <label class="block text-[11px] font-medium text-base-content/60" for="mcp-add-id">
            Server ID (optional)
          </label>
          <input
            id="mcp-add-id"
            type="text"
            placeholder="github"
            bind:value={serverId}
            class="input input-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-100 text-[12px]"
          />
        </div>
      </div>

      {#if transport === 'stdio'}
        <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label class="block text-[11px] font-medium text-base-content/60" for="mcp-add-cmd">
              Command
            </label>
            <input
              id="mcp-add-cmd"
              type="text"
              placeholder="npx"
              bind:value={command}
              class="input input-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-100 text-[12px]"
            />
          </div>
          <div>
            <label class="block text-[11px] font-medium text-base-content/60" for="mcp-add-args">
              Arguments (space-separated)
            </label>
            <input
              id="mcp-add-args"
              type="text"
              placeholder="-y @modelcontextprotocol/server-github"
              bind:value={argsText}
              class="input input-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-100 text-[12px]"
            />
          </div>
        </div>
        <div>
          <label class="block text-[11px] font-medium text-base-content/60" for="mcp-add-env">
            Environment Variables (KEY=VALUE per line)
          </label>
          <p class="mt-0.5 text-[11px] text-base-content/45">
            Reference OS Keychain secrets with
            <span class="font-mono-tabular text-base-content/75">${'{secret:KEY}'}</span>
            rather than pasting raw tokens.
          </p>
          <textarea
            id="mcp-add-env"
            rows="3"
            placeholder={'GITHUB_PERSONAL_ACCESS_TOKEN=${secret:GITHUB_TOKEN}'}
            bind:value={envText}
            class="textarea font-mono-tabular mt-1.5 w-full rounded-2xl bg-base-100 text-[12px]"
          ></textarea>
        </div>
      {:else}
        <div>
          <label class="block text-[11px] font-medium text-base-content/60" for="mcp-add-url">
            Endpoint URL
          </label>
          <input
            id="mcp-add-url"
            type="url"
            placeholder="https://mcp.example.com/v1"
            bind:value={httpUrl}
            class="input input-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-100 text-[12px]"
          />
        </div>
        <div>
          <label class="block text-[11px] font-medium text-base-content/60" for="mcp-add-headers">
            HTTP Headers (Header=Value per line)
          </label>
          <p class="mt-0.5 text-[11px] text-base-content/45">
            Reference OS Keychain secrets with
            <span class="font-mono-tabular text-base-content/75">${'{secret:KEY}'}</span>.
          </p>
          <textarea
            id="mcp-add-headers"
            rows="3"
            placeholder={'Authorization=Bearer ${secret:API_TOKEN}'}
            bind:value={headersText}
            class="textarea font-mono-tabular mt-1.5 w-full rounded-2xl bg-base-100 text-[12px]"
          ></textarea>
        </div>
      {/if}

      <div class="flex justify-end gap-2">
        <Button variant="ghost" size="sm" onclick={() => (activePanel = 'none')}>Cancel</Button>
        <Button type="submit" variant="primary" size="sm" disabled={savingAdd}>
          {savingAdd ? 'Adding...' : 'Save MCP Server'}
        </Button>
      </div>
    </form>
  {:else if activePanel === 'import'}
    <form
      onsubmit={handleImportJson}
      class="space-y-3.5 rounded-3xl bg-base-200/80 p-5 ring-1 ring-primary/25"
    >
      <div>
        <div class="text-[13px] font-semibold text-base-content">Import Standard MCP JSON</div>
        <p class="mt-0.5 text-[11px] text-base-content/55">
          Paste a standard <span class="font-mono-tabular">{'{ "mcpServers": { ... } }'}</span>
          configuration snippet from Claude Desktop, Cursor, or `.mcp.json`.
        </p>
      </div>
      <textarea
        rows="6"
        bind:value={importJsonText}
        aria-label="MCP JSON configuration"
        placeholder={'{\n  "mcpServers": {\n    "github": {\n      "command": "npx",\n      "args": ["-y", "@modelcontextprotocol/server-github"],\n      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "${secret:GITHUB_TOKEN}" }\n    }\n  }\n}'}
        class="textarea font-mono-tabular w-full rounded-2xl bg-base-100 text-[12px] leading-relaxed"
      ></textarea>
      <div class="flex justify-end gap-2">
        <Button variant="ghost" size="sm" onclick={() => (activePanel = 'none')}>Cancel</Button>
        <Button type="submit" variant="primary" size="sm" disabled={importing}>
          {importing ? 'Importing...' : 'Import Servers'}
        </Button>
      </div>
    </form>
  {/if}

  {#if pluginsStore.mcpServers.length === 0}
    <div
      class="rounded-2xl bg-base-200/60 p-6 text-center text-[12px] text-base-content/55 ring-1 ring-base-content/6"
    >
      <Plug class="mx-auto mb-2 h-5 w-5 opacity-45" />
      <p>No MCP Servers configured yet.</p>
      <p class="mt-1 text-[11px] text-base-content/45">
        Add a standalone server, import an MCP JSON snippet, or install a Plugin that contributes
        MCP Servers.
      </p>
    </div>
  {:else}
    <div class="space-y-3">
      {#each pluginsStore.mcpServers as server (server.id)}
        {@const testing = Boolean(testingIds[server.id])}
        {@const busy = Boolean(busyIds[server.id])}
        {@const ownerPlugin = pluginNameFor(server.pluginId)}
        <div class="rounded-2xl bg-base-200/75 p-4 ring-1 ring-base-content/6">
          <div class="flex flex-wrap items-start justify-between gap-3">
            <div class="min-w-0 flex-1">
              <div class="flex flex-wrap items-center gap-2">
                <span class="text-[14px] font-semibold text-base-content">{server.name}</span>
                <Badge tone="neutral">
                  {server.config.transport === 'http' ? 'HTTP' : 'stdio'}
                </Badge>
                {#if ownerPlugin}
                  <Badge tone="accent">Plugin: {ownerPlugin}</Badge>
                {:else}
                  <Badge tone="neutral">Standalone</Badge>
                {/if}
                {#if server.lastHealth}
                  {#if server.lastHealth.ok}
                    <Badge tone="ok">
                      <Check class="h-3 w-3" />
                      Healthy
                      {#if server.lastHealth.toolCount !== undefined}
                        · {server.lastHealth.toolCount} tools
                      {/if}
                    </Badge>
                  {:else}
                    <Badge tone="err">
                      <XCircle class="h-3 w-3" />
                      Unhealthy
                    </Badge>
                  {/if}
                {:else}
                  <Badge tone="neutral">Untested</Badge>
                {/if}
              </div>

              <div class="font-mono-tabular mt-1.5 truncate text-[11px] text-base-content/55">
                {formatMcpEndpoint(server.config)}
              </div>

              {#if server.lastHealth?.detail}
                <div
                  class="mt-1.5 text-[11px] {server.lastHealth.ok
                    ? 'text-base-content/50'
                    : 'text-error'}"
                >
                  {server.lastHealth.detail}
                  {#if server.lastHealth.latencyMs !== undefined}
                    <span class="font-mono-tabular ml-1 text-base-content/40">
                      ({server.lastHealth.latencyMs}ms)
                    </span>
                  {/if}
                </div>
              {/if}
            </div>

            <div class="flex shrink-0 items-center gap-2">
              <Button
                variant="secondary"
                size="xs"
                disabled={testing}
                onclick={() => handleTestServer(server)}
              >
                <Activity class="h-3 w-3 {testing ? 'animate-pulse' : ''}" />
                {testing ? 'Testing...' : 'Test Connection'}
              </Button>
              <input
                type="checkbox"
                class="toggle toggle-primary toggle-sm"
                checked={server.enabled}
                disabled={busy}
                aria-label="Enable or disable {server.name}"
                onchange={() => handleToggleServer(server)}
              />
              {#if !server.pluginId}
                <Button
                  variant="ghost"
                  size="xs"
                  circle={true}
                  disabled={busy}
                  onclick={() => handleDeleteServer(server)}
                  title="Delete MCP Server"
                  aria-label="Delete {server.name}"
                >
                  <Trash2 class="h-3.5 w-3.5 text-base-content/60 hover:text-error" />
                </Button>
              {/if}
            </div>
          </div>
        </div>
      {/each}
    </div>
  {/if}

  {#if otherUserItems.length > 0}
    <section class="space-y-3 border-t border-base-content/6 pt-5">
      <div>
        <h3 class="text-[13px] font-semibold text-base-content">
          User Layer MCP Servers &amp; Hooks (<span class="font-mono-tabular">~/.agents/</span>)
        </h3>
        <p class="mt-0.5 text-[12px] text-base-content/55">
          Read-in-place definitions discovered from <span class="font-mono-tabular">
            ~/.agents/
          </span>. Toggle items on or off without modifying files on disk.
        </p>
      </div>
      <div class="space-y-3">
        {#each otherUserItems as item (item.itemKey)}
          {@const busy = Boolean(busyUserItemKeys[item.itemKey])}
          <div
            class="rounded-2xl bg-base-200/75 p-4 ring-1 ring-base-content/6 {item.shadowedBy
              ? 'opacity-70'
              : ''}"
          >
            <div class="flex flex-wrap items-start justify-between gap-3">
              <div class="min-w-0 flex-1">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="text-[14px] font-semibold text-base-content">{item.name}</span>
                  <Badge tone="neutral">{item.kind === 'hooks' ? 'Hooks' : 'MCP Server'}</Badge>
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
                <div class="font-mono-tabular mt-1.5 break-all text-[11px] text-base-content/60">
                  {safeUserItemEndpoint(item)}
                </div>
                <div class="font-mono-tabular mt-1 break-all text-[11px] text-base-content/45">
                  {item.sourcePath}
                </div>
              </div>

              <div class="flex shrink-0 items-center gap-2">
                <input
                  type="checkbox"
                  class="toggle toggle-primary toggle-sm"
                  checked={item.enabled}
                  disabled={busy}
                  aria-label="Enable or disable User Layer item {item.name}"
                  onchange={() => handleToggleUserItem(item, !item.enabled)}
                />
              </div>
            </div>
          </div>
        {/each}
      </div>
    </section>
  {/if}

  <!-- Per-Bot MCP Access Matrix -->
  <section class="space-y-3 pt-2">
    <div>
      <h3 class="text-[13px] font-semibold text-base-content">Per-Bot MCP Access Matrix</h3>
      <p class="mt-0.5 text-[12px] text-base-content/55">
        Enabled MCP Servers are shared across Bots by default. Toggle overrides below to keep each
        Bot's tool surface focused.
      </p>
    </div>

    {#if enabledServers.length === 0 || workspaceStore.bots.length === 0}
      <div
        class="rounded-2xl bg-base-200/55 p-4 text-[12px] text-base-content/50 ring-1 ring-base-content/6"
      >
        {#if enabledServers.length === 0}
          Enable at least one MCP Server above to configure per-Bot tool access.
        {:else}
          Create a Bot to manage per-Bot MCP Server overrides.
        {/if}
      </div>
    {:else}
      <div class="overflow-x-auto rounded-2xl bg-base-200/70 ring-1 ring-base-content/6">
        <table class="w-full border-collapse text-left text-[12px]">
          <thead>
            <tr class="border-b border-base-content/6 text-[11px] text-base-content/50">
              <th class="px-4 py-3 font-semibold">MCP Server</th>
              {#each workspaceStore.bots as bot (bot.id)}
                <th class="px-3 py-3 text-center font-medium">
                  <div class="inline-flex flex-col items-center gap-0.5">
                    <span class="text-[12px] text-base-content">{bot.name}</span>
                    <span class="font-mono-tabular text-[10px] text-base-content/45">
                      @{bot.slug}
                    </span>
                  </div>
                </th>
              {/each}
            </tr>
          </thead>
          <tbody>
            {#each enabledServers as server, idx (server.id)}
              <tr class={idx > 0 ? 'border-t border-base-content/6' : ''}>
                <td class="px-4 py-3">
                  <div class="font-medium text-base-content">{server.name}</div>
                  <div class="font-mono-tabular text-[10px] text-base-content/45">
                    {server.config.transport === 'http' ? 'HTTP' : 'stdio'} · {server.config.id}
                  </div>
                </td>
                {#each workspaceStore.bots as bot (bot.id)}
                  {@const enabled = isMcpEnabledForBot(server, bot)}
                  {@const cellKey = `${bot.id}:${server.id}`}
                  <td class="px-3 py-3 text-center">
                    <input
                      type="checkbox"
                      class="toggle toggle-primary toggle-xs"
                      checked={enabled}
                      disabled={Boolean(busyMatrixCells[cellKey])}
                      aria-label="Allow {server.name} for {bot.name}"
                      onchange={() => handleToggleBotMcp(bot, server)}
                    />
                  </td>
                {/each}
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
  </section>
</div>
