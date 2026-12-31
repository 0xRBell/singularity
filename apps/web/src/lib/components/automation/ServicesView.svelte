<script lang="ts">
  import { untrack } from 'svelte';
  import {
    AlertTriangle,
    FileJson,
    KeyRound,
    Pencil,
    Play,
    Plus,
    RefreshCw,
    RotateCw,
    Server,
    Square,
    Terminal,
    Trash2,
    X,
  } from '@lucide/svelte';
  import type { ServiceRecord, ServiceRuntime, ServiceRuntimeStatus } from '$lib/api/types';
  import { formatRelativeTime } from '$lib/stores/automation-events';
  import { pluginsStore } from '$lib/stores/plugins.svelte';
  import { servicesStore } from '$lib/stores/services.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import ServiceLogViewer from './ServiceLogViewer.svelte';
  import ServiceModal from './ServiceModal.svelte';

  let modalOpen = $state(false);
  let editingService = $state<ServiceRecord | null>(null);
  let detailTab = $state<'logs' | 'manifest'>('logs');
  let refreshing = $state(false);
  let actionError = $state<string | null>(null);
  let confirmDeleteId = $state<string | null>(null);

  let selectedService = $derived(
    servicesStore.services.find((s) => s.id === uiStore.selectedServiceId) ??
      servicesStore.services[0] ??
      null,
  );
  let selectedServiceId = $derived(selectedService?.id ?? null);

  let selectedManifest = $derived(
    selectedService ? servicesStore.getManifest(selectedService.id) : null,
  );

  $effect(() => {
    if (!servicesStore.hydratedOnce && !servicesStore.loading) {
      untrack(() => {
        void servicesStore.hydrate();
      });
    }
  });

  $effect(() => {
    const id = selectedServiceId;
    if (!id) return;
    untrack(() => {
      if (uiStore.selectedServiceId !== id) {
        uiStore.selectedServiceId = id;
      }
      void servicesStore.loadDetail(id).catch(() => {});
    });
  });

  async function handleRefresh(): Promise<void> {
    refreshing = true;
    actionError = null;
    try {
      await servicesStore.hydrate();
      if (selectedService) {
        await servicesStore.loadDetail(selectedService.id);
      }
    } catch (err) {
      actionError = err instanceof Error ? err.message : 'Failed to refresh Services';
    } finally {
      refreshing = false;
    }
  }

  function openCreate(): void {
    editingService = null;
    modalOpen = true;
  }

  async function openEdit(svc: ServiceRecord): Promise<void> {
    if (!servicesStore.getManifest(svc.id)) {
      await servicesStore.loadDetail(svc.id).catch(() => {});
    }
    editingService = svc;
    modalOpen = true;
  }

  async function handleStart(svc: ServiceRecord): Promise<void> {
    actionError = null;
    try {
      uiStore.selectedServiceId = svc.id;
      await servicesStore.startService(svc.id);
    } catch (err) {
      actionError = err instanceof Error ? err.message : `Failed to start ${svc.name}`;
    }
  }

  async function handleStop(svc: ServiceRecord): Promise<void> {
    actionError = null;
    try {
      await servicesStore.stopService(svc.id);
    } catch (err) {
      actionError = err instanceof Error ? err.message : `Failed to stop ${svc.name}`;
    }
  }

  async function handleRestart(svc: ServiceRecord): Promise<void> {
    actionError = null;
    try {
      uiStore.selectedServiceId = svc.id;
      await servicesStore.restartService(svc.id);
    } catch (err) {
      actionError = err instanceof Error ? err.message : `Failed to restart ${svc.name}`;
    }
  }

  async function handleToggleAutostart(svc: ServiceRecord): Promise<void> {
    actionError = null;
    try {
      await servicesStore.updateService(svc.id, { autostart: !svc.autostart });
    } catch (err) {
      actionError = err instanceof Error ? err.message : 'Failed to update autostart';
    }
  }

  async function handleDelete(id: string): Promise<void> {
    actionError = null;
    try {
      await servicesStore.deleteService(id);
      confirmDeleteId = null;
      if (uiStore.selectedServiceId === id) {
        uiStore.selectedServiceId = servicesStore.services[0]?.id ?? null;
      }
    } catch (err) {
      actionError = err instanceof Error ? err.message : 'Failed to delete Service';
    }
  }

  function statusTone(status: ServiceRuntimeStatus): 'ok' | 'neutral' | 'warn' | 'err' {
    if (status === 'running') return 'ok';
    if (status === 'starting') return 'warn';
    if (status === 'crashed') return 'err';
    return 'neutral';
  }

  function statusDotClass(status: ServiceRuntimeStatus): string {
    if (status === 'running') return 'bg-success';
    if (status === 'starting') return 'bg-warning animate-pulse';
    if (status === 'crashed') return 'bg-error';
    return 'bg-base-content/30';
  }

  function runtimeLabel(rt: ServiceRuntime): string {
    if (rt === 'node') return 'Node';
    if (rt === 'python') return 'Python';
    if (rt === 'shell') return 'Shell';
    return 'Binary';
  }

  function hasSecretValue(ref: string): boolean {
    return pluginsStore.secrets.some((s) => s.ref === ref && s.hasValue);
  }
</script>

<div class="flex min-h-0 min-w-0 flex-1 flex-col">
  <header class="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-3 px-6 pt-5 pb-3">
    <div class="flex min-w-0 flex-wrap items-center gap-2.5">
      <h2
        id="services-modal-title"
        class="min-w-0 truncate text-[18px] font-semibold tracking-tight"
      >
        Services
      </h2>
      <Badge tone={servicesStore.runningCount > 0 ? 'ok' : 'neutral'}>
        <span class="font-mono-tabular">{servicesStore.runningCount}</span> running
      </Badge>
      {#if servicesStore.crashedCount > 0}
        <Badge tone="err">
          <AlertTriangle class="h-3 w-3" />
          <span class="font-mono-tabular">{servicesStore.crashedCount}</span> crashed
        </Badge>
      {/if}
    </div>

    <div class="flex shrink-0 items-center gap-2">
      <Button variant="secondary" size="sm" disabled={refreshing} onclick={handleRefresh}>
        <RefreshCw class="h-3.5 w-3.5 {refreshing ? 'animate-spin' : ''}" />
        Refresh
      </Button>
      <Button variant="primary" size="sm" onclick={openCreate}>
        <Plus class="h-3.5 w-3.5" />
        New Service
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

  <div class="min-h-0 flex-1 overflow-y-auto px-6 py-3 pb-8">
    <div class="mx-auto max-w-5xl space-y-5">
      {#if actionError || servicesStore.error}
        <div class="alert alert-error alert-soft rounded-2xl py-2.5 text-[12px]">
          <span>{actionError ?? servicesStore.error}</span>
        </div>
      {/if}

      {#if servicesStore.services.length === 0 && !servicesStore.loading}
        <div
          class="floating-panel flex flex-col items-center justify-center rounded-2xl border border-base-content/8 bg-base-200/85 py-14 text-center"
        >
          <div
            class="flex h-12 w-12 items-center justify-center rounded-2xl bg-base-100 text-base-content/50"
          >
            <Server class="h-6 w-6" />
          </div>
          <p class="mt-3.5 text-[14px] font-semibold">No Deterministic Services yet</p>
          <p class="mt-1 max-w-md text-[12px] leading-relaxed text-base-content/55">
            Run always-on local scripts, collectors, or lightweight HTTP APIs supervised by the
            Singularity daemon with automatic crash recovery and live log streaming.
          </p>
          <div class="mt-4">
            <Button variant="primary" size="sm" onclick={openCreate}>
              <Plus class="h-3.5 w-3.5" />
              Register First Service
            </Button>
          </div>
        </div>
      {:else}
        <!-- Services List -->
        <div
          class="floating-panel overflow-hidden rounded-2xl border border-base-content/8 bg-base-200/85"
        >
          <div class="divide-y divide-base-content/6">
            {#each servicesStore.services as svc (svc.id)}
              {@const isSelected = selectedService?.id === svc.id}
              {@const isBusy = Boolean(servicesStore.busyIds[svc.id])}
              {@const isActive =
                svc.runtimeStatus === 'running' || svc.runtimeStatus === 'starting'}
              <div
                class="px-4 py-3.5 transition-colors {isSelected
                  ? 'bg-base-300/45'
                  : 'hover:bg-base-300/25'}"
              >
                <div class="flex flex-wrap items-center justify-between gap-3">
                  <button
                    type="button"
                    onclick={() => (uiStore.selectedServiceId = svc.id)}
                    class="flex min-w-0 flex-1 flex-col gap-1 text-left"
                  >
                    <div class="flex flex-wrap items-center gap-2">
                      <span
                        class="inline-block h-2 w-2 shrink-0 rounded-full {statusDotClass(
                          svc.runtimeStatus,
                        )}"
                      ></span>
                      <span class="truncate text-[13.5px] font-semibold text-base-content">
                        {svc.name}
                      </span>
                      <Badge tone="neutral">{runtimeLabel(svc.runtime)}</Badge>
                      <Badge tone={statusTone(svc.runtimeStatus)}>{svc.runtimeStatus}</Badge>
                    </div>
                    <div
                      class="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11.5px] text-base-content/55"
                    >
                      <span class="font-mono-tabular">{svc.slug}</span>
                      {#if svc.assignedPort}
                        <span class="opacity-40">·</span>
                        <span class="font-mono-tabular text-base-content/75">
                          localhost:{svc.assignedPort}
                        </span>
                      {/if}
                      {#if svc.pid}
                        <span class="opacity-40">·</span>
                        <span class="font-mono-tabular">PID {svc.pid}</span>
                      {/if}
                      {#if svc.restartCount > 0}
                        <span class="opacity-40">·</span>
                        <span class="font-mono-tabular">{svc.restartCount} restarts</span>
                      {/if}
                    </div>
                    {#if svc.description}
                      <p class="truncate text-[11.5px] text-base-content/60">
                        {svc.description}
                      </p>
                    {/if}
                  </button>

                  <div class="flex shrink-0 items-center gap-2">
                    <label
                      class="flex cursor-pointer items-center gap-1.5 text-[11px] text-base-content/60"
                      title="Autostart with daemon"
                    >
                      <span>Auto</span>
                      <input
                        type="checkbox"
                        checked={svc.autostart}
                        onchange={() => handleToggleAutostart(svc)}
                        class="toggle toggle-primary toggle-xs"
                      />
                    </label>

                    {#if isActive}
                      <Button
                        variant="secondary"
                        size="xs"
                        disabled={isBusy}
                        onclick={() => handleStop(svc)}
                      >
                        <Square class="h-3 w-3" />
                        Stop
                      </Button>
                      <Button
                        variant="secondary"
                        size="xs"
                        disabled={isBusy}
                        onclick={() => handleRestart(svc)}
                      >
                        <RotateCw class="h-3 w-3 {isBusy ? 'animate-spin' : ''}" />
                        Restart
                      </Button>
                    {:else}
                      <Button
                        variant="primary"
                        size="xs"
                        disabled={isBusy}
                        onclick={() => handleStart(svc)}
                      >
                        <Play class="h-3 w-3" />
                        {isBusy ? 'Starting...' : 'Start'}
                      </Button>
                    {/if}

                    <button
                      type="button"
                      onclick={() => openEdit(svc)}
                      class="btn btn-ghost btn-xs btn-circle text-base-content/60 hover:text-base-content"
                      title="Edit Service"
                      aria-label="Edit {svc.name}"
                    >
                      <Pencil class="h-3.5 w-3.5" />
                    </button>

                    {#if confirmDeleteId === svc.id}
                      <Button variant="danger" size="xs" onclick={() => handleDelete(svc.id)}>
                        Confirm
                      </Button>
                      <Button variant="ghost" size="xs" onclick={() => (confirmDeleteId = null)}>
                        Cancel
                      </Button>
                    {:else}
                      <button
                        type="button"
                        onclick={() => (confirmDeleteId = svc.id)}
                        class="btn btn-ghost btn-xs btn-circle text-base-content/50 hover:text-error"
                        title="Delete Service"
                        aria-label="Delete {svc.name}"
                      >
                        <Trash2 class="h-3.5 w-3.5" />
                      </button>
                    {/if}
                  </div>
                </div>

                {#if svc.lastError}
                  <div
                    class="font-mono-tabular mt-2.5 flex items-center gap-2 rounded-xl bg-error/10 px-3 py-1.5 text-[11px] text-error"
                  >
                    <AlertTriangle class="h-3.5 w-3.5 shrink-0" />
                    <span class="min-w-0 truncate">{svc.lastError}</span>
                  </div>
                {/if}
              </div>
            {/each}
          </div>
        </div>

        <!-- Selected Service Inspector (Live Logs & Manifest) -->
        {#if selectedService}
          <section class="space-y-4 rounded-3xl bg-base-200/55 p-5 ring-1 ring-base-content/6">
            <div class="flex flex-wrap items-center justify-between gap-3">
              <div class="min-w-0">
                <div class="flex flex-wrap items-center gap-2">
                  <h3 class="truncate text-[14px] font-semibold tracking-tight text-base-content">
                    {selectedService.name}
                  </h3>
                  <Badge tone={statusTone(selectedService.runtimeStatus)}>
                    {selectedService.runtimeStatus}
                  </Badge>
                  {#if selectedService.lastHealthAt}
                    <span class="font-mono-tabular text-[11px] text-base-content/50">
                      health {formatRelativeTime(selectedService.lastHealthAt)}
                    </span>
                  {/if}
                </div>
                <p class="font-mono-tabular mt-0.5 truncate text-[11px] text-base-content/50">
                  {selectedService.manifestPath}
                </p>
              </div>

              <div
                role="tablist"
                aria-label="Service inspector tabs"
                class="inline-flex items-center gap-1 rounded-xl bg-base-100 p-1 ring-1 ring-base-content/6"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={detailTab === 'logs'}
                  onclick={() => (detailTab = 'logs')}
                  class="inline-flex items-center gap-1.5 rounded-lg px-3 py-1 text-[11.5px] font-medium transition-colors {detailTab ===
                  'logs'
                    ? 'bg-base-300/80 text-base-content'
                    : 'text-base-content/60 hover:text-base-content'}"
                >
                  <Terminal class="h-3.5 w-3.5" />
                  <span>Live Logs</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={detailTab === 'manifest'}
                  onclick={() => (detailTab = 'manifest')}
                  class="inline-flex items-center gap-1.5 rounded-lg px-3 py-1 text-[11.5px] font-medium transition-colors {detailTab ===
                  'manifest'
                    ? 'bg-base-300/80 text-base-content'
                    : 'text-base-content/60 hover:text-base-content'}"
                >
                  <FileJson class="h-3.5 w-3.5" />
                  <span>Manifest &amp; Details</span>
                </button>
              </div>
            </div>

            {#if detailTab === 'logs'}
              <ServiceLogViewer serviceId={selectedService.id} />
            {:else}
              <div class="space-y-3">
                {#if selectedManifest}
                  <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div
                      class="rounded-2xl bg-base-100/85 p-3.5 text-[12px] ring-1 ring-base-content/6"
                    >
                      <div
                        class="text-[11px] font-semibold tracking-wider text-base-content/45 uppercase"
                      >
                        Command
                      </div>
                      <div class="font-mono-tabular mt-1.5 break-all text-base-content/90">
                        {selectedManifest.command}
                        {selectedManifest.args.join(' ')}
                      </div>
                    </div>
                    <div
                      class="rounded-2xl bg-base-100/85 p-3.5 text-[12px] ring-1 ring-base-content/6"
                    >
                      <div
                        class="text-[11px] font-semibold tracking-wider text-base-content/45 uppercase"
                      >
                        Restart Policy
                      </div>
                      <div class="font-mono-tabular mt-1.5 text-base-content/85">
                        max {selectedManifest.restartPolicy.maxRestarts} / {Math.round(
                          selectedManifest.restartPolicy.windowMs / 1000,
                        )}s · backoff {selectedManifest.restartPolicy.backoffBaseMs}ms
                      </div>
                    </div>
                  </div>

                  {#if selectedManifest.secrets.length > 0}
                    <div
                      class="rounded-2xl bg-base-100/85 p-3.5 text-[12px] ring-1 ring-base-content/6"
                    >
                      <div
                        class="flex items-center gap-1.5 text-[11px] font-semibold tracking-wider text-base-content/45 uppercase"
                      >
                        <KeyRound class="h-3 w-3" />
                        Injected SecretStore Refs
                      </div>
                      <div class="mt-2 flex flex-wrap gap-1.5">
                        {#each selectedManifest.secrets as ref (ref)}
                          <Badge tone={hasSecretValue(ref) ? 'ok' : 'warn'}>
                            <span class="font-mono-tabular">{ref}</span>
                            {hasSecretValue(ref) ? '· set' : '· missing'}
                          </Badge>
                        {/each}
                      </div>
                    </div>
                  {/if}

                  <div class="rounded-2xl bg-base-100/85 p-3.5 ring-1 ring-base-content/6">
                    <div class="mb-2 flex items-center justify-between">
                      <span
                        class="text-[11px] font-semibold tracking-wider text-base-content/45 uppercase"
                      >
                        service.json
                      </span>
                      <Button variant="ghost" size="xs" onclick={() => openEdit(selectedService)}>
                        <Pencil class="h-3 w-3" />
                        Edit Manifest
                      </Button>
                    </div>
                    <pre
                      class="font-mono-tabular max-h-64 overflow-auto rounded-xl bg-base-200/80 p-3 text-[11.5px] text-base-content/85 select-text">{JSON.stringify(
                        selectedManifest,
                        null,
                        2,
                      )}</pre>
                  </div>
                {:else}
                  <div
                    class="rounded-2xl bg-base-100/80 p-5 text-[12px] text-base-content/55 ring-1 ring-base-content/6"
                  >
                    Manifest file <span class="font-mono-tabular">
                      {selectedService.manifestPath}
                    </span> could not be loaded.
                  </div>
                {/if}
              </div>
            {/if}
          </section>
        {/if}
      {/if}
    </div>
  </div>
</div>

{#if modalOpen}
  <ServiceModal
    service={editingService}
    manifest={editingService ? servicesStore.getManifest(editingService.id) : null}
    onclose={() => (modalOpen = false)}
    onsaved={(saved) => {
      uiStore.selectedServiceId = saved.id;
    }}
  />
{/if}
