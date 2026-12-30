<script lang="ts">
  import { onMount } from 'svelte';
  import type { CodeAutonomyPolicy, McpConfigSnippetResponse } from '@singularity/contracts';
  import { AlertCircle, Check, Copy, Plug, RefreshCw } from '@lucide/svelte';
  import { daemonClient } from '$lib/api/client';
  import Button from '$lib/components/ui/Button.svelte';

  type SnippetTab = 'claudeDesktop' | 'cursor' | 'codex' | 'streamableHttp';

  interface Props {
    allowedRootsText: string;
    mcpDefaultAutonomyPolicy: CodeAutonomyPolicy;
    mcpAllowAutoPolicy: boolean;
    mcpApprovalTimeoutSec: number;
    mcpDefaultSyncTimeoutSec: number;
  }

  let {
    allowedRootsText = $bindable(),
    mcpDefaultAutonomyPolicy = $bindable(),
    mcpAllowAutoPolicy = $bindable(),
    mcpApprovalTimeoutSec = $bindable(),
    mcpDefaultSyncTimeoutSec = $bindable(),
  }: Props = $props();

  const SNIPPET_TABS: ReadonlyArray<{ id: SnippetTab; label: string }> = [
    { id: 'claudeDesktop', label: 'Claude Desktop' },
    { id: 'cursor', label: 'Cursor' },
    { id: 'codex', label: 'Codex' },
    { id: 'streamableHttp', label: 'Streamable HTTP' },
  ];

  let mcpConfig = $state<McpConfigSnippetResponse | null>(null);
  let loadingConfig = $state(true);
  let configError = $state<string | null>(null);
  let activeTab = $state<SnippetTab>('claudeDesktop');
  let copiedTarget = $state<'url' | 'stdio' | 'snippet' | null>(null);
  let copyError = $state<string | null>(null);
  let copiedTimer: ReturnType<typeof setTimeout> | null = null;

  let activeSnippet = $derived(mcpConfig ? mcpConfig.snippets[activeTab] : '');

  $effect(() => {
    if (!mcpAllowAutoPolicy && mcpDefaultAutonomyPolicy !== 'code_default') {
      mcpDefaultAutonomyPolicy = 'code_default';
    }
  });

  async function loadMcpConfig(): Promise<void> {
    loadingConfig = true;
    configError = null;
    try {
      mcpConfig = await daemonClient.getMcpConfig();
    } catch (err) {
      configError = err instanceof Error ? err.message : 'Failed to load MCP configuration';
    } finally {
      loadingConfig = false;
    }
  }

  async function copyToClipboard(text: string, target: 'url' | 'stdio' | 'snippet'): Promise<void> {
    if (!text) return;
    copyError = null;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        throw new Error('Clipboard API unavailable');
      }
      copiedTarget = target;
      if (copiedTimer) clearTimeout(copiedTimer);
      copiedTimer = setTimeout(() => {
        copiedTarget = null;
        copiedTimer = null;
      }, 1800);
    } catch {
      copyError = 'Could not access clipboard. Select the text and copy manually.';
    }
  }

  onMount(() => {
    void loadMcpConfig();
    return () => {
      if (copiedTimer) {
        clearTimeout(copiedTimer);
        copiedTimer = null;
      }
    };
  });
</script>

<section
  id="settings-mcp"
  aria-labelledby="settings-mcp-heading"
  data-testid="settings-mcp-section"
  class="floating-panel space-y-5 rounded-2xl border border-base-content/8 bg-base-200/85 p-5"
>
  <div class="flex items-start justify-between gap-3">
    <div class="min-w-0 flex-1">
      <div class="flex items-center gap-2">
        <Plug class="h-4 w-4 text-base-content/65" />
        <h3
          id="settings-mcp-heading"
          class="text-[14px] font-semibold tracking-tight text-base-content"
        >
          MCP Server &amp; External Harnesses
        </h3>
      </div>
      <p class="mt-1 text-[11.5px] leading-relaxed text-base-content/55">
        Connect external Harnesses such as Claude Desktop, Claude Code, Cursor, or Codex to spawn
        and steer Singularity Agents.
      </p>
    </div>

    <button
      type="button"
      disabled={loadingConfig}
      onclick={() => void loadMcpConfig()}
      class="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-base-content/50 transition-colors hover:bg-base-300/70 hover:text-base-content focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-45"
      title="Reload MCP connection snippets"
      aria-label="Reload MCP connection snippets"
    >
      <RefreshCw
        class="h-3.5 w-3.5 {loadingConfig ? 'animate-spin motion-reduce:animate-none' : ''}"
      />
    </button>
  </div>

  <!-- Connection Endpoint & Snippets -->
  <div class="space-y-3">
    {#if loadingConfig && !mcpConfig}
      <div aria-busy="true" class="space-y-2.5">
        <div
          class="h-9 w-full animate-pulse rounded-xl bg-base-100/70 motion-reduce:animate-none"
        ></div>
        <div
          class="h-28 w-full animate-pulse rounded-xl bg-base-100/60 motion-reduce:animate-none"
        ></div>
      </div>
    {:else if configError}
      <div
        role="alert"
        class="flex items-center justify-between gap-3 rounded-xl border border-error/25 bg-error/10 px-3.5 py-2.5 text-[12px] text-error"
      >
        <span class="flex min-w-0 items-center gap-2">
          <AlertCircle class="h-3.5 w-3.5 shrink-0" />
          <span class="truncate">{configError}</span>
        </span>
        <Button variant="secondary" size="xs" onclick={() => void loadMcpConfig()}>Retry</Button>
      </div>
    {:else if mcpConfig}
      <div class="grid gap-2.5 sm:grid-cols-2">
        <div class="rounded-xl border border-base-content/8 bg-base-100/75 px-3 py-2">
          <div class="flex items-center justify-between gap-2">
            <span class="text-[10.5px] font-semibold tracking-wider text-base-content/45 uppercase">
              MCP Endpoint
            </span>
            <button
              type="button"
              onclick={() => void copyToClipboard(mcpConfig?.mcpUrl ?? '', 'url')}
              class="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-base-content/60 transition-colors hover:bg-base-300/70 hover:text-base-content focus-visible:outline-2 focus-visible:outline-primary"
              aria-label="Copy MCP endpoint URL"
            >
              {#if copiedTarget === 'url'}
                <Check class="h-3 w-3 text-success" />
                <span class="text-success">Copied</span>
              {:else}
                <Copy class="h-3 w-3" />
                <span>Copy</span>
              {/if}
            </button>
          </div>
          <p
            class="font-mono-tabular mt-1 truncate text-[12px] text-base-content/85 select-text"
            title={mcpConfig.mcpUrl}
            data-testid="mcp-endpoint-url"
          >
            {mcpConfig.mcpUrl}
          </p>
        </div>

        <div class="rounded-xl border border-base-content/8 bg-base-100/75 px-3 py-2">
          <div class="flex items-center justify-between gap-2">
            <span class="text-[10.5px] font-semibold tracking-wider text-base-content/45 uppercase">
              Stdio Bridge
            </span>
            <button
              type="button"
              onclick={() => void copyToClipboard(mcpConfig?.stdioCommand ?? '', 'stdio')}
              class="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-base-content/60 transition-colors hover:bg-base-300/70 hover:text-base-content focus-visible:outline-2 focus-visible:outline-primary"
              aria-label="Copy stdio bridge command"
            >
              {#if copiedTarget === 'stdio'}
                <Check class="h-3 w-3 text-success" />
                <span class="text-success">Copied</span>
              {:else}
                <Copy class="h-3 w-3" />
                <span>Copy</span>
              {/if}
            </button>
          </div>
          <p
            class="font-mono-tabular mt-1 truncate text-[12px] text-base-content/85 select-text"
            title={mcpConfig.stdioCommand}
          >
            {mcpConfig.stdioCommand}
          </p>
        </div>
      </div>

      <div class="min-w-0 space-y-2">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div
            role="tablist"
            aria-label="Harness configuration snippet"
            class="flex flex-wrap items-center gap-0.5 rounded-full border border-base-content/8 bg-base-100/80 p-0.5 text-[11.5px]"
          >
            {#each SNIPPET_TABS as item (item.id)}
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === item.id}
                onclick={() => (activeTab = item.id)}
                class="rounded-full px-2.5 py-1 font-medium transition-colors duration-150 ease-out focus-visible:outline-2 focus-visible:outline-primary {activeTab ===
                item.id
                  ? 'bg-base-300/90 text-base-content'
                  : 'text-base-content/55 hover:text-base-content'}"
              >
                {item.label}
              </button>
            {/each}
          </div>

          <Button
            variant="secondary"
            size="xs"
            onclick={() => void copyToClipboard(activeSnippet, 'snippet')}
            data-testid="mcp-copy-snippet"
          >
            {#if copiedTarget === 'snippet'}
              <Check class="h-3 w-3 text-success" />
              <span>Copied</span>
            {:else}
              <Copy class="h-3 w-3" />
              <span>Copy Snippet</span>
            {/if}
          </Button>
        </div>

        <pre
          class="font-mono-tabular max-w-full overflow-x-auto rounded-xl border border-base-content/8 bg-base-100/85 p-3.5 text-[11.5px] leading-relaxed whitespace-pre text-base-content/85 select-text"
          data-testid="mcp-snippet-preview"><code>{activeSnippet}</code></pre>

        {#if activeTab === 'streamableHttp'}
          <p class="text-[11px] text-base-content/50">
            Direct HTTP requests to <code class="font-mono-tabular">/mcp</code> require the daemon
            bearer token from <code class="font-mono-tabular">~/.singularity/daemon.token</code>.
          </p>
        {/if}

        {#if copyError}
          <p role="alert" class="text-[11px] text-error">{copyError}</p>
        {/if}
      </div>
    {/if}
  </div>

  <div class="h-px bg-base-content/6"></div>

  <!-- Workspace MCP Governance Controls -->
  <div class="space-y-4">
    <div>
      <label
        class="block text-[12px] font-medium text-base-content/80"
        for="settings-mcp-allowed-roots"
      >
        Allowed Roots
      </label>
      <p class="mt-0.5 text-[11px] text-base-content/50">
        Directory paths external Harnesses may target (one path per line). Leave empty to allow any
        local directory.
      </p>
      <textarea
        id="settings-mcp-allowed-roots"
        rows="3"
        bind:value={allowedRootsText}
        placeholder="/Users/you/github"
        class="textarea font-mono-tabular mt-1.5 w-full resize-y rounded-xl bg-base-100 text-[12px] leading-relaxed"
      ></textarea>
    </div>

    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="min-w-0">
        <span class="block text-[12px] font-medium text-base-content/80">
          Default Autonomy Policy
        </span>
        <span class="mt-0.5 block text-[11px] text-base-content/50">
          Applied to new Harness Agents when no explicit Autonomy Policy is requested.
        </span>
        {#if !mcpAllowAutoPolicy}
          <span
            class="mt-0.5 block text-[11px] text-base-content/45"
            data-testid="settings-mcp-auto-disabled-hint"
          >
            Enable 'Allow Harnesses to request Auto policy' below to default Harnesses to Auto.
          </span>
        {/if}
      </div>

      <div
        role="group"
        aria-label="Default Harness Autonomy Policy"
        class="flex shrink-0 items-center gap-0.5 rounded-full border border-base-content/8 bg-base-100/80 p-0.5 text-[12px]"
      >
        <button
          type="button"
          aria-pressed={mcpDefaultAutonomyPolicy === 'code_default'}
          onclick={() => (mcpDefaultAutonomyPolicy = 'code_default')}
          class="rounded-full px-3 py-1 font-medium transition-colors duration-150 ease-out focus-visible:outline-2 focus-visible:outline-primary {mcpDefaultAutonomyPolicy ===
          'code_default'
            ? 'bg-base-300/90 text-base-content'
            : 'text-base-content/55 hover:text-base-content'}"
        >
          Supervised
        </button>
        <button
          type="button"
          disabled={!mcpAllowAutoPolicy}
          aria-pressed={mcpDefaultAutonomyPolicy === 'code_loose'}
          title={!mcpAllowAutoPolicy
            ? "Enable 'Allow Harnesses to request Auto policy' below to default Harnesses to Auto."
            : undefined}
          onclick={() => {
            if (mcpAllowAutoPolicy) {
              mcpDefaultAutonomyPolicy = 'code_loose';
            }
          }}
          data-testid="settings-mcp-default-auto"
          class="rounded-full px-3 py-1 font-medium transition-colors duration-150 ease-out focus-visible:outline-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-40 {mcpDefaultAutonomyPolicy ===
          'code_loose'
            ? 'bg-base-300/90 text-base-content'
            : 'text-base-content/55 hover:text-base-content'}"
        >
          Auto
        </button>
      </div>
    </div>

    <label class="flex cursor-pointer items-center justify-between gap-4 pt-0.5 text-[13px]">
      <span>
        <span class="block text-[12px] font-medium text-base-content/80">
          Allow Harnesses to request Auto policy
        </span>
        <span class="block text-[11px] text-base-content/50">
          Off by default for safety. When disabled, external Harnesses requesting Auto Autonomy
          Policy are refused until enabled here.
        </span>
      </span>
      <input
        type="checkbox"
        class="toggle toggle-primary toggle-sm"
        bind:checked={mcpAllowAutoPolicy}
        data-testid="settings-mcp-allow-auto"
      />
    </label>

    <div class="grid gap-4 pt-0.5 sm:grid-cols-2">
      <div>
        <label
          class="block text-[12px] font-medium text-base-content/80"
          for="settings-mcp-approval-timeout"
        >
          Approval Timeout (seconds)
        </label>
        <p class="mt-0.5 text-[11px] text-base-content/50">
          Auto-deny unattended Harness Approvals after 10–3600s (default 300).
        </p>
        <input
          id="settings-mcp-approval-timeout"
          type="number"
          min="10"
          max="3600"
          bind:value={mcpApprovalTimeoutSec}
          class="input input-sm font-mono-tabular mt-1.5 h-9 w-28 rounded-xl bg-base-100 text-[13px]"
        />
      </div>

      <div>
        <label
          class="block text-[12px] font-medium text-base-content/80"
          for="settings-mcp-sync-timeout"
        >
          Default Sync Timeout (seconds)
        </label>
        <p class="mt-0.5 text-[11px] text-base-content/50">
          Wait window before returning a running Run handle for polling (5–300s, default 120).
        </p>
        <input
          id="settings-mcp-sync-timeout"
          type="number"
          min="5"
          max="300"
          bind:value={mcpDefaultSyncTimeoutSec}
          class="input input-sm font-mono-tabular mt-1.5 h-9 w-28 rounded-xl bg-base-100 text-[13px]"
        />
      </div>
    </div>
  </div>
</section>
