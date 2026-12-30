<script lang="ts">
  import { untrack } from 'svelte';
  import { Pause, Play, RefreshCw, Search, Trash2 } from '@lucide/svelte';
  import type { ServiceLogStream } from '$lib/api/types';
  import { servicesStore } from '$lib/stores/services.svelte';

  interface Props {
    serviceId: string;
  }

  let { serviceId }: Props = $props();

  let streamFilter = $state<'all' | ServiceLogStream>('all');
  let query = $state('');
  let autoScroll = $state(true);
  let paused = $state(false);
  let loadingTail = $state(false);
  let scrollEl = $state<HTMLDivElement | null>(null);

  let rawLogs = $derived(servicesStore.getLogs(serviceId));

  let filteredLogs = $derived.by(() => {
    const q = query.trim().toLowerCase();
    return rawLogs.filter((entry) => {
      if (streamFilter !== 'all' && entry.stream !== streamFilter) return false;
      if (q && !entry.line.toLowerCase().includes(q)) return false;
      return true;
    });
  });

  $effect(() => {
    const id = serviceId;
    const isPaused = paused;
    if (!id) return;

    untrack(() => {
      loadingTail = true;
      void servicesStore
        .loadLogs(id, 200)
        .catch(() => {})
        .finally(() => {
          loadingTail = false;
        });

      if (!isPaused) {
        servicesStore.subscribeLogs(id);
      }
    });

    return () => {
      servicesStore.unsubscribeLogs(id);
    };
  });

  $effect(() => {
    // Track filteredLogs length so scroll tracks live stream when autoScroll is active
    const _len = filteredLogs.length;
    if (autoScroll && scrollEl) {
      queueMicrotask(() => {
        if (scrollEl) {
          scrollEl.scrollTop = scrollEl.scrollHeight;
        }
      });
    }
  });

  async function reloadTail(): Promise<void> {
    loadingTail = true;
    try {
      await servicesStore.loadLogs(serviceId, 300);
    } finally {
      loadingTail = false;
    }
  }

  function formatLogTime(iso: string): string {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '--:--:--';
    return d.toISOString().slice(11, 23);
  }

  function streamBadgeClass(stream: ServiceLogStream): string {
    if (stream === 'stderr') return 'text-error';
    if (stream === 'system') return 'text-primary';
    return 'text-base-content/45';
  }
</script>

<div class="flex flex-col gap-2.5">
  <div class="flex flex-wrap items-center justify-between gap-2">
    <div
      class="inline-flex items-center gap-1 rounded-xl bg-base-100 p-1 ring-1 ring-base-content/6"
    >
      {#each [{ id: 'all', label: 'All' }, { id: 'stdout', label: 'stdout' }, { id: 'stderr', label: 'stderr' }, { id: 'system', label: 'system' }] as tab (tab.id)}
        <button
          type="button"
          onclick={() => (streamFilter = tab.id as 'all' | ServiceLogStream)}
          class="rounded-lg px-2.5 py-1 text-[11px] font-medium transition-colors {streamFilter ===
          tab.id
            ? 'bg-base-300/80 text-base-content'
            : 'text-base-content/55 hover:text-base-content'}"
        >
          {tab.label}
        </button>
      {/each}
    </div>

    <div class="flex flex-wrap items-center gap-2">
      <label class="relative flex items-center">
        <Search class="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-base-content/45" />
        <input
          type="text"
          bind:value={query}
          placeholder="Filter logs..."
          class="input input-xs h-7 w-44 rounded-lg bg-base-100 pl-8 text-[11.5px]"
        />
      </label>

      <label class="flex cursor-pointer items-center gap-1.5 text-[11px] text-base-content/65">
        <input
          type="checkbox"
          class="checkbox checkbox-xs checkbox-primary"
          bind:checked={autoScroll}
        />
        <span>Auto-scroll</span>
      </label>

      <button
        type="button"
        onclick={() => (paused = !paused)}
        class="btn btn-ghost btn-xs gap-1 rounded-lg text-[11px]"
        title={paused ? 'Resume live stream' : 'Pause live stream'}
      >
        {#if paused}
          <Play class="h-3 w-3 text-primary" />
          Resume
        {:else}
          <Pause class="h-3 w-3" />
          Pause
        {/if}
      </button>

      <button
        type="button"
        onclick={reloadTail}
        disabled={loadingTail}
        class="btn btn-ghost btn-xs btn-circle text-base-content/60 hover:text-base-content"
        title="Reload tail"
        aria-label="Reload log tail"
      >
        <RefreshCw class="h-3.5 w-3.5 {loadingTail ? 'animate-spin' : ''}" />
      </button>

      <button
        type="button"
        onclick={() => servicesStore.clearLogs(serviceId)}
        class="btn btn-ghost btn-xs btn-circle text-base-content/55 hover:text-base-content"
        title="Clear local view"
        aria-label="Clear log view"
      >
        <Trash2 class="h-3.5 w-3.5" />
      </button>
    </div>
  </div>

  <div
    bind:this={scrollEl}
    class="font-mono-tabular h-80 overflow-y-auto rounded-2xl bg-base-100 p-3.5 text-[11.5px] leading-relaxed ring-1 ring-base-content/8 select-text"
  >
    {#if filteredLogs.length === 0}
      <div class="flex h-full items-center justify-center text-[12px] text-base-content/45">
        {#if loadingTail}
          Loading Service logs...
        {:else if rawLogs.length === 0}
          No log output yet. Start the Service to stream stdout/stderr live.
        {:else}
          No log lines match the current filter.
        {/if}
      </div>
    {:else}
      <div class="space-y-0.5">
        {#each filteredLogs as entry (entry.seq)}
          <div class="flex items-start gap-2.5 rounded px-1.5 py-0.5 hover:bg-base-200/70">
            <span class="shrink-0 text-[10.5px] text-base-content/40">
              {formatLogTime(entry.ts)}
            </span>
            <span
              class="w-9 shrink-0 text-[10px] font-semibold uppercase {streamBadgeClass(
                entry.stream,
              )}"
            >
              {entry.stream === 'stdout' ? 'OUT' : entry.stream === 'stderr' ? 'ERR' : 'SYS'}
            </span>
            <span
              class="min-w-0 flex-1 break-all whitespace-pre-wrap {entry.stream === 'stderr'
                ? 'text-error'
                : entry.stream === 'system'
                  ? 'text-primary'
                  : 'text-base-content/85'}"
            >
              {entry.line}
            </span>
          </div>
        {/each}
      </div>
    {/if}
  </div>
</div>
