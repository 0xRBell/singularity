<script lang="ts">
  import { untrack } from 'svelte';
  import {
    ArrowUpRight,
    Check,
    ChevronDown,
    ChevronRight,
    Clock,
    Copy,
    Pencil,
    Play,
    Plus,
    RefreshCw,
    ShieldCheck,
    Terminal,
    Trash2,
    Webhook,
    X,
  } from '@lucide/svelte';
  import type { Routine, RoutineRun, RoutineRunStatus } from '$lib/api/types';
  import {
    describeRoutineTrigger,
    formatDurationMs,
    formatRelativeTime,
    triggerKindLabel,
  } from '$lib/stores/automation-events';
  import { conversationsStore } from '$lib/stores/conversations.svelte';
  import { routinesStore } from '$lib/stores/routines.svelte';
  import { servicesStore } from '$lib/stores/services.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import RoutineModal from './RoutineModal.svelte';

  let modalOpen = $state(false);
  let editingRoutine = $state<Routine | null>(null);
  let refreshing = $state(false);
  let expandedRunIds = $state<Record<string, boolean>>({});
  let copiedUrl = $state(false);
  let testPayloadJson = $state('{\n  "source": "manual_test"\n}');
  let actionError = $state<string | null>(null);
  let confirmDeleteId = $state<string | null>(null);

  let selectedRoutine = $derived(
    routinesStore.routines.find((r) => r.id === uiStore.selectedRoutineId) ??
      routinesStore.routines[0] ??
      null,
  );
  let selectedRoutineId = $derived(selectedRoutine?.id ?? null);

  let selectedRuns = $derived(selectedRoutine ? routinesStore.getRuns(selectedRoutine.id) : []);

  $effect(() => {
    if (!routinesStore.hydratedOnce && !routinesStore.loading) {
      untrack(() => {
        void routinesStore.hydrate();
      });
    }
  });

  $effect(() => {
    const id = selectedRoutineId;
    if (!id) return;
    untrack(() => {
      if (uiStore.selectedRoutineId !== id) {
        uiStore.selectedRoutineId = id;
      }
      void routinesStore.loadRuns(id).catch(() => {});
    });
  });

  async function handleRefresh(): Promise<void> {
    refreshing = true;
    actionError = null;
    try {
      await routinesStore.hydrate();
      if (selectedRoutine) {
        await routinesStore.loadRuns(selectedRoutine.id);
      }
    } catch (err) {
      actionError = err instanceof Error ? err.message : 'Failed to refresh Routines';
    } finally {
      refreshing = false;
    }
  }

  function openCreate(): void {
    editingRoutine = null;
    modalOpen = true;
  }

  function openEdit(routine: Routine): void {
    editingRoutine = routine;
    modalOpen = true;
  }

  async function handleToggleEnabled(routine: Routine): Promise<void> {
    actionError = null;
    try {
      await routinesStore.toggleEnabled(routine);
    } catch (err) {
      actionError = err instanceof Error ? err.message : 'Failed to update Routine';
    }
  }

  async function handleTrigger(routine: Routine, withTestPayload = false): Promise<void> {
    actionError = null;
    let payload: unknown = undefined;
    if (withTestPayload) {
      const trimmed = testPayloadJson.trim();
      if (trimmed) {
        try {
          payload = JSON.parse(trimmed);
        } catch {
          actionError = 'Test payload must be valid JSON.';
          return;
        }
      }
    }
    try {
      uiStore.selectedRoutineId = routine.id;
      await routinesStore.triggerRoutine(
        routine.id,
        payload !== undefined ? { payload } : undefined,
      );
      await routinesStore.loadRuns(routine.id);
    } catch (err) {
      actionError = err instanceof Error ? err.message : 'Failed to trigger Routine';
    }
  }

  async function handleDelete(id: string): Promise<void> {
    actionError = null;
    try {
      await routinesStore.deleteRoutine(id);
      confirmDeleteId = null;
      if (uiStore.selectedRoutineId === id) {
        uiStore.selectedRoutineId = routinesStore.routines[0]?.id ?? null;
      }
    } catch (err) {
      actionError = err instanceof Error ? err.message : 'Failed to delete Routine';
    }
  }

  async function jumpToConversation(conversationId: string): Promise<void> {
    await conversationsStore.hydrate().catch(() => {});
    const conv = conversationsStore.findById(conversationId);
    await conversationsStore.openConversation(conversationId).catch(() => {});
    if (conv?.kind === 'thread') {
      if (conv.parentConversationId) {
        const parent = conversationsStore.findById(conv.parentConversationId);
        if (parent?.kind === 'direct_chat' && parent.defaultResponderBotId) {
          uiStore.selectBotChat(parent.defaultResponderBotId, parent.id);
        } else {
          uiStore.selectChannel(conv.parentConversationId);
        }
        await conversationsStore.openConversation(conv.parentConversationId).catch(() => {});
      }
      uiStore.openThread(conv.id, conv.parentConversationId);
    } else if (conv?.kind === 'direct_chat' && conv.defaultResponderBotId) {
      uiStore.selectBotChat(conv.defaultResponderBotId, conv.id);
    } else {
      uiStore.selectChannel(conversationId);
    }
  }

  function targetLabel(routine: Routine): string {
    const target = routine.target;
    if (target.kind === 'bot') {
      const bot = workspaceStore.bots.find((b) => b.id === target.botId);
      return bot ? `@${bot.slug}` : target.botId;
    }
    const svc = servicesStore.services.find((s) => s.id === target.serviceId);
    return `${svc ? svc.name : target.serviceId} ${target.endpoint}`;
  }

  function runStatusTone(status: RoutineRunStatus): 'ok' | 'neutral' | 'accent' | 'warn' | 'err' {
    if (status === 'succeeded') return 'ok';
    if (status === 'skipped') return 'neutral';
    if (status === 'running') return 'accent';
    if (status === 'waiting_approval') return 'warn';
    return 'err';
  }

  function runStatusLabel(run: RoutineRun): string {
    if (run.status === 'skipped') return 'skipped (pre-check)';
    if (run.status === 'waiting_approval') return 'waiting approval';
    return run.status;
  }

  function toggleRunExpanded(runId: string): void {
    expandedRunIds = { ...expandedRunIds, [runId]: !expandedRunIds[runId] };
  }

  async function copyText(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      copiedUrl = true;
      setTimeout(() => {
        copiedUrl = false;
      }, 1600);
    } catch {
      // Ignore clipboard failures
    }
  }
</script>

<div class="flex min-h-0 min-w-0 flex-1 flex-col">
  <header class="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-3 px-6 pt-5 pb-3">
    <div class="flex min-w-0 items-center gap-2.5">
      <h2
        id="routines-modal-title"
        class="min-w-0 truncate text-[18px] font-semibold tracking-tight"
      >
        Routines
      </h2>
      <Badge tone={routinesStore.enabledCount > 0 ? 'accent' : 'neutral'}>
        <span class="font-mono-tabular">{routinesStore.enabledCount}</span> active
      </Badge>
    </div>

    <div class="flex shrink-0 items-center gap-2">
      <Button variant="secondary" size="sm" disabled={refreshing} onclick={handleRefresh}>
        <RefreshCw class="h-3.5 w-3.5 {refreshing ? 'animate-spin' : ''}" />
        Refresh
      </Button>
      <Button variant="primary" size="sm" onclick={openCreate}>
        <Plus class="h-3.5 w-3.5" />
        New Routine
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
      {#if actionError || routinesStore.error}
        <div class="alert alert-error alert-soft rounded-2xl py-2.5 text-[12px]">
          <span>{actionError ?? routinesStore.error}</span>
        </div>
      {/if}

      {#if routinesStore.routines.length === 0 && !routinesStore.loading}
        <div
          class="floating-panel flex flex-col items-center justify-center rounded-2xl border border-base-content/8 bg-base-200/85 py-14 text-center"
        >
          <div
            class="flex h-12 w-12 items-center justify-center rounded-2xl bg-base-100 text-base-content/50"
          >
            <Clock class="h-6 w-6" />
          </div>
          <p class="mt-3.5 text-[14px] font-semibold">No Routines configured</p>
          <p class="mt-1 max-w-md text-[12px] leading-relaxed text-base-content/55">
            Create scheduled cron/interval checks, webhooks, or event triggers. Pair with a
            deterministic pre-check script so polling spends zero LLM turns when nothing changed.
          </p>
          <div class="mt-4">
            <Button variant="primary" size="sm" onclick={openCreate}>
              <Plus class="h-3.5 w-3.5" />
              Create First Routine
            </Button>
          </div>
        </div>
      {:else}
        <!-- Routines List -->
        <div
          class="floating-panel overflow-hidden rounded-2xl border border-base-content/8 bg-base-200/85"
        >
          <div class="divide-y divide-base-content/6">
            {#each routinesStore.routines as routine (routine.id)}
              {@const isSelected = selectedRoutine?.id === routine.id}
              {@const latestRun = routinesStore.getLatestRun(routine.id)}
              {@const isTriggering = Boolean(routinesStore.triggeringIds[routine.id])}
              <div
                class="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5 transition-colors {isSelected
                  ? 'bg-base-300/45'
                  : 'hover:bg-base-300/25'}"
              >
                <button
                  type="button"
                  onclick={() => (uiStore.selectedRoutineId = routine.id)}
                  class="flex min-w-0 flex-1 flex-col gap-1 text-left"
                >
                  <div class="flex flex-wrap items-center gap-2">
                    <span class="truncate text-[13.5px] font-semibold text-base-content">
                      {routine.name}
                    </span>
                    <Badge tone="neutral">{triggerKindLabel(routine.trigger.kind)}</Badge>
                    {#if routine.preCheck}
                      <Badge tone="accent">
                        <ShieldCheck class="h-3 w-3" />
                        Pre-check · {routine.preCheck.runtime}
                      </Badge>
                    {/if}
                    {#if latestRun}
                      <Badge tone={runStatusTone(latestRun.status)}>
                        {runStatusLabel(latestRun)}
                      </Badge>
                    {/if}
                  </div>
                  <div
                    class="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-base-content/60"
                  >
                    <span class="font-mono-tabular">{describeRoutineTrigger(routine.trigger)}</span>
                    <span class="opacity-40">·</span>
                    <span>
                      Target:
                      <span class="font-mono-tabular font-medium text-base-content/80">
                        {targetLabel(routine)}
                      </span>
                    </span>
                    <span class="opacity-40">·</span>
                    <span class="font-mono-tabular">
                      Last run: {formatRelativeTime(routine.lastRunAt)}
                    </span>
                  </div>
                </button>

                <div class="flex shrink-0 items-center gap-2">
                  <input
                    type="checkbox"
                    aria-label="Enable {routine.name}"
                    checked={routine.enabled}
                    onchange={() => handleToggleEnabled(routine)}
                    class="toggle toggle-primary toggle-xs"
                  />
                  <Button
                    variant="secondary"
                    size="xs"
                    disabled={isTriggering}
                    onclick={() => handleTrigger(routine)}
                  >
                    <Play class="h-3 w-3" />
                    {isTriggering ? 'Running...' : 'Run Now'}
                  </Button>
                  <button
                    type="button"
                    onclick={() => openEdit(routine)}
                    class="btn btn-ghost btn-xs btn-circle text-base-content/60 hover:text-base-content"
                    title="Edit Routine"
                    aria-label="Edit {routine.name}"
                  >
                    <Pencil class="h-3.5 w-3.5" />
                  </button>
                  {#if confirmDeleteId === routine.id}
                    <Button variant="danger" size="xs" onclick={() => handleDelete(routine.id)}>
                      Confirm
                    </Button>
                    <Button variant="ghost" size="xs" onclick={() => (confirmDeleteId = null)}>
                      Cancel
                    </Button>
                  {:else}
                    <button
                      type="button"
                      onclick={() => (confirmDeleteId = routine.id)}
                      class="btn btn-ghost btn-xs btn-circle text-base-content/50 hover:text-error"
                      title="Delete Routine"
                      aria-label="Delete {routine.name}"
                    >
                      <Trash2 class="h-3.5 w-3.5" />
                    </button>
                  {/if}
                </div>
              </div>
            {/each}
          </div>
        </div>

        <!-- Selected Routine Inspector & Run History -->
        {#if selectedRoutine}
          <section class="space-y-4 rounded-3xl bg-base-200/55 p-5 ring-1 ring-base-content/6">
            <div class="flex flex-wrap items-start justify-between gap-3">
              <div class="min-w-0">
                <div class="flex flex-wrap items-center gap-2">
                  <h3 class="truncate text-[14px] font-semibold tracking-tight text-base-content">
                    {selectedRoutine.name}
                  </h3>
                  <Badge tone={selectedRoutine.enabled ? 'ok' : 'neutral'}>
                    {selectedRoutine.enabled ? 'Enabled' : 'Paused'}
                  </Badge>
                </div>
                <div
                  class="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-base-content/60"
                >
                  <span>
                    Overlap: <span class="font-mono-tabular text-base-content/80">
                      {selectedRoutine.overlapPolicy}
                    </span>
                  </span>
                  <span>
                    Approvals: <span class="font-mono-tabular text-base-content/80">
                      {selectedRoutine.unattendedApprovalMode}
                    </span>
                  </span>
                  {#if selectedRoutine.nextRunAt}
                    <span class="font-mono-tabular">
                      Next: {formatRelativeTime(selectedRoutine.nextRunAt)}
                    </span>
                  {/if}
                </div>
              </div>

              <div class="flex shrink-0 items-center gap-2">
                <Button variant="secondary" size="xs" onclick={() => openEdit(selectedRoutine)}>
                  <Pencil class="h-3 w-3" />
                  Edit Configuration
                </Button>
                <Button
                  variant="primary"
                  size="xs"
                  disabled={Boolean(routinesStore.triggeringIds[selectedRoutine.id])}
                  onclick={() => handleTrigger(selectedRoutine)}
                >
                  <Play class="h-3 w-3" />
                  Run Now
                </Button>
              </div>
            </div>

            {#if selectedRoutine.preCheck}
              <div
                class="rounded-2xl bg-base-100/80 px-4 py-3 text-[12px] ring-1 ring-base-content/6"
              >
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <span class="flex items-center gap-1.5 font-medium text-base-content">
                    <Terminal class="h-3.5 w-3.5 text-primary" />
                    Pre-Check Script ({selectedRoutine.preCheck.runtime})
                  </span>
                  <span class="font-mono-tabular text-[11px] text-base-content/55">
                    timeout {selectedRoutine.preCheck.timeoutMs}ms
                  </span>
                </div>
                <div class="font-mono-tabular mt-1 text-[11.5px] text-base-content/75">
                  {selectedRoutine.preCheck.scriptPath}
                </div>
              </div>
            {/if}

            {#if selectedRoutine.trigger.kind === 'webhook'}
              {@const localBase =
                routinesStore.webhookStatus?.localBaseUrl ?? 'http://127.0.0.1:43020'}
              {@const localHookUrl = `${localBase}/hooks/${selectedRoutine.trigger.slug}`}
              {@const publicHookUrl = routinesStore.webhookStatus?.publicBaseUrl
                ? `${routinesStore.webhookStatus.publicBaseUrl}/hooks/${selectedRoutine.trigger.slug}`
                : null}
              <div class="space-y-3 rounded-2xl bg-base-100/80 p-4 ring-1 ring-base-content/6">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <span
                    class="flex items-center gap-1.5 text-[12px] font-semibold text-base-content"
                  >
                    <Webhook class="h-3.5 w-3.5 text-primary" />
                    Webhook Endpoint (Isolated Port)
                  </span>
                  <div class="flex items-center gap-1.5">
                    <Badge tone="neutral">{selectedRoutine.trigger.authMode}</Badge>
                    <Badge tone="neutral">secret: {selectedRoutine.trigger.secretRef}</Badge>
                  </div>
                </div>

                <div
                  class="flex items-center justify-between gap-2 rounded-xl bg-base-200/80 px-3 py-2"
                >
                  <span
                    class="font-mono-tabular min-w-0 truncate text-[11.5px] text-base-content/85"
                  >
                    {publicHookUrl ?? localHookUrl}
                  </span>
                  <button
                    type="button"
                    onclick={() => copyText(publicHookUrl ?? localHookUrl)}
                    class="btn btn-ghost btn-xs gap-1 rounded-lg text-[11px]"
                  >
                    {#if copiedUrl}
                      <Check class="h-3 w-3 text-success" />
                      Copied
                    {:else}
                      <Copy class="h-3 w-3" />
                      Copy
                    {/if}
                  </button>
                </div>

                <div class="space-y-2">
                  <label
                    class="block text-[11px] font-medium text-base-content/65"
                    for="webhook-test-payload"
                  >
                    Test Payload (JSON)
                  </label>
                  <textarea
                    id="webhook-test-payload"
                    rows="3"
                    bind:value={testPayloadJson}
                    class="textarea font-mono-tabular w-full rounded-xl bg-base-200/70 text-[11.5px]"
                  ></textarea>
                  <div class="flex justify-end">
                    <Button
                      variant="secondary"
                      size="xs"
                      disabled={Boolean(routinesStore.triggeringIds[selectedRoutine.id])}
                      onclick={() => handleTrigger(selectedRoutine, true)}
                    >
                      <Play class="h-3 w-3" />
                      Send Test Payload
                    </Button>
                  </div>
                </div>
              </div>
            {/if}

            <!-- Run History -->
            <div class="space-y-2.5">
              <div class="flex items-center justify-between">
                <span
                  class="text-[11px] font-semibold tracking-wider text-base-content/50 uppercase"
                >
                  Run History ({selectedRuns.length})
                </span>
                {#if routinesStore.loadingRuns[selectedRoutine.id]}
                  <span class="loading loading-spinner loading-xs text-primary"></span>
                {/if}
              </div>

              {#if selectedRuns.length === 0}
                <div
                  class="rounded-2xl bg-base-100/70 px-4 py-8 text-center text-[12px] text-base-content/50 ring-1 ring-base-content/6"
                >
                  No runs recorded yet. Click <span class="font-medium text-base-content/75">
                    Run Now
                  </span> to execute immediately.
                </div>
              {:else}
                <div class="space-y-2">
                  {#each selectedRuns as run (run.id)}
                    {@const isExpanded = Boolean(expandedRunIds[run.id])}
                    {@const hasDetails = Boolean(
                      run.preCheckOutput || run.error || run.triggerPayload !== undefined,
                    )}
                    <div class="rounded-2xl bg-base-100/85 p-3.5 ring-1 ring-base-content/6">
                      <div class="flex flex-wrap items-center justify-between gap-2">
                        <div class="flex min-w-0 flex-wrap items-center gap-2">
                          {#if hasDetails}
                            <button
                              type="button"
                              onclick={() => toggleRunExpanded(run.id)}
                              class="btn btn-ghost btn-xs btn-circle h-6 w-6 text-base-content/60"
                              aria-label="Toggle run details"
                            >
                              {#if isExpanded}
                                <ChevronDown class="h-3.5 w-3.5" />
                              {:else}
                                <ChevronRight class="h-3.5 w-3.5" />
                              {/if}
                            </button>
                          {/if}
                          <Badge tone={runStatusTone(run.status)}>
                            {runStatusLabel(run)}
                          </Badge>
                          {#if run.preCheckOutput}
                            <Badge tone={run.preCheckOutput.wake ? 'accent' : 'neutral'}>
                              wake: {run.preCheckOutput.wake ? 'true' : 'false'}
                            </Badge>
                          {/if}
                          {#if run.attempt > 1}
                            <span class="font-mono-tabular text-[11px] text-base-content/50">
                              attempt #{run.attempt}
                            </span>
                          {/if}
                          <span class="font-mono-tabular text-[11px] text-base-content/55">
                            {formatDurationMs(run.durationMs)}
                          </span>
                          <span class="font-mono-tabular text-[11px] text-base-content/45">
                            {formatRelativeTime(run.startedAt)}
                          </span>
                        </div>

                        <div class="flex shrink-0 items-center gap-2">
                          {#if run.resultConversationId}
                            <Button
                              variant="secondary"
                              size="xs"
                              onclick={() => jumpToConversation(run.resultConversationId!)}
                            >
                              Open Output
                              <ArrowUpRight class="h-3 w-3" />
                            </Button>
                          {/if}
                        </div>
                      </div>

                      {#if run.error}
                        <p
                          class="font-mono-tabular mt-2 rounded-xl bg-error/10 px-3 py-2 text-[11.5px] text-error"
                        >
                          {run.error}
                        </p>
                      {/if}

                      {#if isExpanded && run.preCheckOutput}
                        <div class="mt-3 space-y-2 rounded-xl bg-base-200/80 p-3 text-[11.5px]">
                          <div
                            class="flex flex-wrap items-center justify-between gap-2 text-base-content/65"
                          >
                            <span class="font-medium text-base-content/85">Pre-Check Output</span>
                            <span class="font-mono-tabular">
                              exit={run.preCheckOutput.exitCode ?? 'null'} · {formatDurationMs(
                                run.preCheckOutput.durationMs,
                              )}
                              {run.preCheckOutput.timedOut ? ' · timed out' : ''}
                            </span>
                          </div>
                          {#if run.preCheckOutput.stdout}
                            <pre
                              class="font-mono-tabular max-h-40 overflow-auto rounded-lg bg-base-100 p-2.5 text-[11px] break-all whitespace-pre-wrap text-base-content/85 select-text">{run
                                .preCheckOutput.stdout}</pre>
                          {/if}
                          {#if run.preCheckOutput.stderr}
                            <pre
                              class="font-mono-tabular max-h-32 overflow-auto rounded-lg bg-error/10 p-2.5 text-[11px] break-all whitespace-pre-wrap text-error select-text">{run
                                .preCheckOutput.stderr}</pre>
                          {/if}
                        </div>
                      {/if}
                    </div>
                  {/each}
                </div>
              {/if}
            </div>
          </section>
        {/if}
      {/if}
    </div>
  </div>
</div>

{#if modalOpen}
  <RoutineModal
    routine={editingRoutine}
    onclose={() => (modalOpen = false)}
    onsaved={(saved) => {
      uiStore.selectedRoutineId = saved.id;
    }}
  />
{/if}
