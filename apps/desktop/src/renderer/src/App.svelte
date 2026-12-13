<script lang="ts">
  import type { SystemHealth } from '@singularity/contracts';

  let health = $state<SystemHealth | null>(null);
  let connectionState = $state<'connecting' | 'online' | 'offline'>('connecting');
  let inspectorOpen = $state(true);

  let statusLabel = $derived(
    connectionState === 'online'
      ? `Daemon online · ${health?.storageAdapter ?? 'sqlite'}`
      : connectionState === 'connecting'
        ? 'Connecting to local daemon...'
        : 'Daemon offline',
  );

  $effect(() => {
    let cancelled = false;

    async function probeDaemon() {
      try {
        const config = (await window.singularity?.getDaemonConfig()) ?? {
          url: 'http://127.0.0.1:43010',
          token: null,
        };
        const res = await fetch(`${config.url}/api/v1/system/health`, {
          headers: config.token ? { Authorization: `Bearer ${config.token}` } : {},
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as SystemHealth;
        if (!cancelled) {
          health = data;
          connectionState = 'online';
        }
      } catch {
        if (!cancelled) {
          connectionState = 'offline';
        }
      }
    }

    void probeDaemon();
    return () => {
      cancelled = true;
    };
  });
</script>

<div class="flex h-full flex-col select-none">
  <header
    class="titlebar-drag flex h-11 shrink-0 items-center justify-between border-b px-4 pl-20 text-[13px]"
    style="background: var(--surface-chrome); border-color: var(--border-hairline);"
  >
    <div class="flex items-center gap-2 font-medium tracking-tight">
      <span>Singularity</span>
      <span class="font-mono-tabular text-[11px]" style="color: var(--text-muted);">
        v0.1.0
      </span>
    </div>

    <div class="titlebar-no-drag flex items-center gap-3 text-[12px]">
      <span class="flex items-center gap-1.5" style="color: var(--text-muted);">
        <span
          class="inline-block h-2 w-2 rounded-full"
          style="background: {connectionState === 'online'
            ? 'var(--status-ok)'
            : connectionState === 'connecting'
              ? 'var(--status-warn)'
              : 'var(--status-err)'};"
        ></span>
        <span class="font-mono-tabular">{statusLabel}</span>
      </span>

      <button
        type="button"
        onclick={() => (inspectorOpen = !inspectorOpen)}
        class="rounded border px-2 py-0.5 text-[12px] transition-colors"
        style="border-color: var(--border-hairline); background: var(--surface-elevated);"
      >
        {inspectorOpen ? 'Hide Inspector' : 'Show Inspector'}
      </button>
    </div>
  </header>

  <div class="flex min-h-0 flex-1">
    <aside
      class="flex w-60 shrink-0 flex-col border-r p-3 text-[13px]"
      style="background: var(--surface-chrome); border-color: var(--border-hairline);"
    >
      <div class="mb-4 space-y-1">
        <div
          class="px-2 py-1 text-[11px] font-medium tracking-wider uppercase"
          style="color: var(--text-muted);"
        >
          Workspace
        </div>
        <div class="rounded px-2 py-1.5 font-medium" style="background: var(--surface-elevated);">
          Approvals Inbox
        </div>
        <div class="px-2 py-1.5" style="color: var(--text-muted);">Channels</div>
        <div class="px-2 py-1.5" style="color: var(--text-muted);">Bots</div>
      </div>

      <div class="mt-auto space-y-1 border-t pt-3" style="border-color: var(--border-hairline);">
        <div class="px-2 py-1" style="color: var(--text-muted);">Routines</div>
        <div class="px-2 py-1" style="color: var(--text-muted);">Services</div>
        <div class="px-2 py-1" style="color: var(--text-muted);">Plugins &amp; MCP</div>
        <div class="px-2 py-1" style="color: var(--text-muted);">Providers</div>
      </div>
    </aside>

    <main
      class="flex min-w-0 flex-1 flex-col items-center justify-center p-8"
      style="background: var(--surface-canvas);"
    >
      <div
        class="w-full max-w-md rounded-lg border p-6"
        style="background: var(--surface-elevated); border-color: var(--border-hairline);"
      >
        <h1 class="text-[16px] font-semibold tracking-tight">Singularity Workbench</h1>
        <p class="mt-2 text-[13px] leading-relaxed" style="color: var(--text-muted);">
          Phase 0 foundation is ready. Start the local daemon and continue to Phase 1 to wire ACP
          Provider Profiles, first-run onboarding, and your first Bot.
        </p>
      </div>
    </main>

    {#if inspectorOpen}
      <aside
        class="flex w-80 shrink-0 flex-col border-l p-4 text-[13px]"
        style="background: var(--surface-chrome); border-color: var(--border-hairline);"
      >
        <div
          class="text-[11px] font-medium tracking-wider uppercase"
          style="color: var(--text-muted);"
        >
          Inspector
        </div>
        <p class="mt-3 text-[12px] leading-relaxed" style="color: var(--text-muted);">
          Contextual Threads, Workspace Files, and live Service logs will render here.
        </p>
      </aside>
    {/if}
  </div>
</div>
