<script lang="ts">
  import { X } from '@lucide/svelte';
  import type {
    CreateRoutineInput,
    Routine,
    RoutineOverlapPolicy,
    RoutinePreCheck,
    RoutineTarget,
    RoutineTrigger,
    UnattendedApprovalMode,
    UpdateRoutineInput,
    WebhookProviderPreset,
  } from '$lib/api/types';
  import { conversationsStore } from '$lib/stores/conversations.svelte';
  import { routinesStore } from '$lib/stores/routines.svelte';
  import { servicesStore } from '$lib/stores/services.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import Button from '$lib/components/ui/Button.svelte';

  interface Props {
    routine?: Routine | null;
    onclose: () => void;
    onsaved?: (routine: Routine) => void;
  }

  let { routine = null, onclose, onsaved }: Props = $props();

  let isEdit = $derived(Boolean(routine));

  // Form state initialized from `routine` prop
  let name = $state('');
  let enabled = $state(true);
  let triggerKind = $state<RoutineTrigger['kind']>('cron');

  // Cron fields
  let cronExpression = $state('*/15 * * * *');
  let cronTimezone = $state('UTC');

  // Interval fields
  let intervalSeconds = $state(300);

  // Webhook fields
  let webhookSlug = $state('');
  let webhookAuthMode = $state<'hmac-sha256' | 'bearer'>('hmac-sha256');
  let webhookSecretRef = $state('');
  let webhookPreset = $state<WebhookProviderPreset>('singularity');

  // File watch fields
  let watchPath = $state('shared/');
  let watchCreate = $state(true);
  let watchModify = $state(true);
  let watchDelete = $state(false);
  let watchDebounceMs = $state(1000);

  // Service event fields
  let eventServiceId = $state('');
  let eventType = $state('new_item');

  // Policies
  let overlapPolicy = $state<RoutineOverlapPolicy>('skip');
  let maxRetries = $state(0);
  let unattendedApprovalMode = $state<UnattendedApprovalMode>('pause_and_notify');
  let approvalTimeoutSec = $state(120);

  // Pre-check
  let usePreCheck = $state(false);
  let preCheckRuntime = $state<'node' | 'python' | 'shell'>('node');
  let preCheckScriptPath = $state('');
  let preCheckTimeoutMs = $state(15_000);

  // Target
  let targetKind = $state<'bot' | 'service'>('bot');
  let targetBotId = $state('');
  let targetDestKind = $state<'channel' | 'direct_chat' | 'run_log'>('run_log');
  let targetDestChannelId = $state('');
  let targetPromptTemplate = $state('');
  let targetProviderProfileId = $state('');
  let targetSessionMode = $state<'fresh' | 'reuse'>('fresh');
  let targetRecentContextMessages = $state(0);
  let recentContextTouched = $state(false);

  let targetServiceId = $state('');
  let targetServiceEndpoint = $state('/run');
  let targetServiceMethod = $state<'POST' | 'GET'>('POST');

  let submitting = $state(false);
  let errorMsg = $state<string | null>(null);
  let syncedId: string | null | undefined = undefined;

  const cronPresets = [
    { label: 'Every 5m', expr: '*/5 * * * *' },
    { label: 'Every 15m', expr: '*/15 * * * *' },
    { label: 'Hourly', expr: '0 * * * *' },
    { label: 'Daily 09:00', expr: '0 9 * * *' },
  ];

  $effect(() => {
    const key = routine?.id ?? null;
    if (syncedId === key) return;
    syncedId = key;

    if (routine) {
      name = routine.name;
      enabled = routine.enabled;
      triggerKind = routine.trigger.kind;
      overlapPolicy = routine.overlapPolicy;
      maxRetries = routine.retryPolicy.maxRetries;
      unattendedApprovalMode = routine.unattendedApprovalMode;
      approvalTimeoutSec = routine.approvalTimeoutMs
        ? Math.round(routine.approvalTimeoutMs / 1000)
        : 120;

      if (routine.trigger.kind === 'cron') {
        cronExpression = routine.trigger.expression;
        cronTimezone = routine.trigger.timezone;
        overlapPolicy = routine.trigger.overlapPolicy;
      } else if (routine.trigger.kind === 'interval') {
        intervalSeconds = Math.max(1, Math.round(routine.trigger.intervalMs / 1000));
        overlapPolicy = routine.trigger.overlapPolicy;
      } else if (routine.trigger.kind === 'webhook') {
        webhookSlug = routine.trigger.slug;
        webhookAuthMode = routine.trigger.authMode;
        webhookSecretRef = routine.trigger.secretRef;
        webhookPreset = routine.trigger.providerPreset;
      } else if (routine.trigger.kind === 'file_watch') {
        watchPath = routine.trigger.path;
        watchCreate = routine.trigger.events.includes('create');
        watchModify = routine.trigger.events.includes('modify');
        watchDelete = routine.trigger.events.includes('delete');
        watchDebounceMs = routine.trigger.debounceMs;
      } else if (routine.trigger.kind === 'service_event') {
        eventServiceId = routine.trigger.serviceId;
        eventType = routine.trigger.eventType;
      }

      if (routine.preCheck) {
        usePreCheck = true;
        preCheckRuntime = routine.preCheck.runtime;
        preCheckScriptPath = routine.preCheck.scriptPath;
        preCheckTimeoutMs = routine.preCheck.timeoutMs;
      } else {
        usePreCheck = false;
        preCheckScriptPath = '';
      }

      targetKind = routine.target.kind;
      if (routine.target.kind === 'bot') {
        targetBotId = routine.target.botId;
        targetDestKind = routine.target.destination.kind;
        targetDestChannelId = routine.target.destination.id ?? '';
        targetPromptTemplate = routine.target.promptTemplate;
        targetProviderProfileId = routine.target.providerProfileId ?? '';
        targetSessionMode = routine.target.sessionMode ?? 'fresh';
        targetRecentContextMessages =
          routine.target.recentContextMessages ??
          (routine.target.destination.kind === 'run_log' ? 0 : 3);
        recentContextTouched = routine.target.recentContextMessages !== undefined;
      } else {
        targetServiceId = routine.target.serviceId;
        targetServiceEndpoint = routine.target.endpoint;
        targetServiceMethod = routine.target.method;
      }
    } else {
      targetBotId = workspaceStore.bots[0]?.id ?? '';
      targetDestChannelId = conversationsStore.channels[0]?.id ?? '';
      targetServiceId = servicesStore.services[0]?.id ?? '';
      eventServiceId = servicesStore.services[0]?.id ?? '';
      targetSessionMode = 'fresh';
      targetRecentContextMessages = targetDestKind === 'run_log' ? 0 : 3;
      recentContextTouched = false;
    }
  });

  function handleKeydown(e: KeyboardEvent): void {
    if (e.key === 'Escape') {
      e.preventDefault();
      onclose();
    }
  }

  function buildTrigger(): RoutineTrigger | null {
    switch (triggerKind) {
      case 'cron': {
        const expr = cronExpression.trim();
        if (!expr) {
          errorMsg = 'Enter a cron expression (e.g. */15 * * * *).';
          return null;
        }
        return {
          kind: 'cron',
          expression: expr,
          timezone: cronTimezone.trim() || 'UTC',
          overlapPolicy,
        };
      }
      case 'interval': {
        const ms = Math.max(1000, Math.round(Number(intervalSeconds) * 1000));
        if (!Number.isFinite(ms) || ms < 1000) {
          errorMsg = 'Interval must be at least 1 second.';
          return null;
        }
        return {
          kind: 'interval',
          intervalMs: ms,
          overlapPolicy,
        };
      }
      case 'webhook': {
        const slug = webhookSlug.trim().toLowerCase();
        if (!/^[a-z0-9][a-z0-9_-]*$/.test(slug)) {
          errorMsg = 'Webhook slug must be lowercase letters, numbers, - or _.';
          return null;
        }
        const secretRef = webhookSecretRef.trim();
        if (!secretRef) {
          errorMsg = 'Enter a SecretStore ref name for webhook authentication.';
          return null;
        }
        return {
          kind: 'webhook',
          slug,
          authMode: webhookAuthMode,
          secretRef,
          providerPreset: webhookPreset,
        };
      }
      case 'file_watch': {
        const pathVal = watchPath.trim();
        if (!pathVal) {
          errorMsg = 'Enter a relative Workspace path to watch.';
          return null;
        }
        const events: ('create' | 'modify' | 'delete')[] = [];
        if (watchCreate) events.push('create');
        if (watchModify) events.push('modify');
        if (watchDelete) events.push('delete');
        if (events.length === 0) {
          errorMsg = 'Select at least one file watch event.';
          return null;
        }
        return {
          kind: 'file_watch',
          path: pathVal,
          events,
          debounceMs: Math.max(100, Math.round(Number(watchDebounceMs) || 1000)),
        };
      }
      case 'service_event': {
        if (!eventServiceId.trim() || !eventType.trim()) {
          errorMsg = 'Select a source Service and event type.';
          return null;
        }
        return {
          kind: 'service_event',
          serviceId: eventServiceId.trim(),
          eventType: eventType.trim(),
        };
      }
    }
  }

  function buildTarget(): RoutineTarget | null {
    if (targetKind === 'bot') {
      if (!targetBotId) {
        errorMsg = 'Select a target Bot.';
        return null;
      }
      const prompt = targetPromptTemplate.trim();
      if (!prompt) {
        errorMsg = 'Enter a Bot prompt message.';
        return null;
      }
      if (targetDestKind === 'channel' && !targetDestChannelId) {
        errorMsg = 'Select a target Channel or switch destination to Run Log / Direct Chat.';
        return null;
      }
      const clampedRecentContext = Math.min(
        12,
        Math.max(0, Math.round(Number(targetRecentContextMessages) || 0)),
      );
      return {
        kind: 'bot',
        botId: targetBotId,
        destination: {
          kind: targetDestKind,
          id: targetDestKind === 'channel' ? targetDestChannelId : undefined,
        },
        promptTemplate: prompt,
        providerProfileId: targetProviderProfileId || undefined,
        sessionMode: targetSessionMode,
        ...(targetSessionMode === 'fresh' ? { recentContextMessages: clampedRecentContext } : {}),
      };
    }

    if (!targetServiceId) {
      errorMsg = 'Select a target Service.';
      return null;
    }
    const endpoint = targetServiceEndpoint.trim();
    if (!endpoint) {
      errorMsg = 'Enter a Service HTTP endpoint path (e.g. /sync).';
      return null;
    }
    return {
      kind: 'service',
      serviceId: targetServiceId,
      endpoint,
      method: targetServiceMethod,
    };
  }

  async function handleSubmit(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    errorMsg = null;

    const cleanName = name.trim();
    if (!cleanName) {
      errorMsg = 'Enter a Routine name.';
      return;
    }

    const trigger = buildTrigger();
    if (!trigger) return;

    const target = buildTarget();
    if (!target) return;

    let preCheck: RoutinePreCheck | null = null;
    if (usePreCheck) {
      const scriptPath = preCheckScriptPath.trim();
      if (!scriptPath) {
        errorMsg = 'Enter a pre-check script path relative to the Workspace root.';
        return;
      }
      preCheck = {
        runtime: preCheckRuntime,
        scriptPath,
        timeoutMs: Math.min(
          300_000,
          Math.max(500, Math.round(Number(preCheckTimeoutMs) || 15_000)),
        ),
      };
    }

    const approvalTimeoutMs =
      unattendedApprovalMode === 'deny_on_timeout'
        ? Math.max(1000, Math.round(Number(approvalTimeoutSec) * 1000))
        : null;

    const retryPolicy = {
      maxRetries: Math.min(10, Math.max(0, Math.round(Number(maxRetries) || 0))),
      backoffBaseMs: 1000,
      maxBackoffMs: 60_000,
    };

    submitting = true;
    try {
      let saved: Routine;
      if (routine) {
        const patch: UpdateRoutineInput = {
          name: cleanName,
          enabled,
          trigger,
          preCheck,
          target,
          overlapPolicy,
          retryPolicy,
          unattendedApprovalMode,
          approvalTimeoutMs,
        };
        saved = await routinesStore.updateRoutine(routine.id, patch);
      } else {
        const input: CreateRoutineInput = {
          name: cleanName,
          enabled,
          trigger,
          preCheck,
          target,
          overlapPolicy,
          retryPolicy,
          unattendedApprovalMode,
          approvalTimeoutMs,
          scopedAllowlist: [],
        };
        saved = await routinesStore.createRoutine(input);
      }
      onsaved?.(saved);
      onclose();
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : 'Failed to save Routine';
    } finally {
      submitting = false;
    }
  }
</script>

<svelte:window onkeydown={handleKeydown} />

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="fixed inset-0 z-[60] flex items-center justify-center bg-black/55 p-4"
  onclick={(e) => {
    if (e.target === e.currentTarget) onclose();
  }}
>
  <div
    role="dialog"
    aria-modal="true"
    aria-labelledby="routine-modal-title"
    class="flex max-h-[90vh] w-full max-w-2xl flex-col rounded-3xl bg-base-200 shadow-2xl ring-1 ring-base-content/10"
  >
    <div class="flex shrink-0 items-center justify-between px-6 pt-5 pb-3">
      <div>
        <h2
          id="routine-modal-title"
          class="text-[16px] font-semibold tracking-tight text-base-content"
        >
          {isEdit ? 'Edit Routine' : 'New Routine'}
        </h2>
        <p class="mt-0.5 text-[12px] text-base-content/55">
          Schedule recurring checks or event triggers with optional zero-token deterministic
          pre-checks.
        </p>
      </div>
      <button
        type="button"
        onclick={onclose}
        aria-label="Close"
        class="btn btn-ghost btn-sm btn-circle text-base-content/55 hover:text-base-content"
      >
        <X class="h-4 w-4" />
      </button>
    </div>

    <form class="flex min-h-0 flex-1 flex-col" onsubmit={handleSubmit}>
      <div class="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-2">
        {#if errorMsg}
          <div class="alert alert-error alert-soft rounded-2xl py-2.5 text-[12px]">
            <span>{errorMsg}</span>
          </div>
        {/if}

        <!-- Identity & Status -->
        <div
          class="grid grid-cols-[1fr_auto] items-end gap-3 rounded-2xl bg-base-100/80 p-4 ring-1 ring-base-content/6"
        >
          <div>
            <label class="block text-[12px] font-medium text-base-content/80" for="rtn-name">
              Routine Name
            </label>
            <input
              id="rtn-name"
              type="text"
              bind:value={name}
              placeholder="e.g. Engineering Digest Check"
              class="input input-sm mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[13px]"
            />
          </div>
          <label
            class="flex h-9 cursor-pointer items-center gap-2 rounded-xl bg-base-200/70 px-3 text-[12px]"
          >
            <span class="text-base-content/75">Enabled</span>
            <input type="checkbox" class="toggle toggle-primary toggle-xs" bind:checked={enabled} />
          </label>
        </div>

        <!-- Trigger Section -->
        <div class="space-y-3 rounded-2xl bg-base-100/80 p-4 ring-1 ring-base-content/6">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="text-[11px] font-semibold tracking-wider text-base-content/50 uppercase">
              Trigger
            </span>
            <div class="inline-flex flex-wrap gap-1 rounded-xl bg-base-200/90 p-1">
              {#each [{ id: 'cron', label: 'Cron' }, { id: 'interval', label: 'Interval' }, { id: 'webhook', label: 'Webhook' }, { id: 'file_watch', label: 'File Watch' }, { id: 'service_event', label: 'Service Event' }] as opt (opt.id)}
                <button
                  type="button"
                  onclick={() => (triggerKind = opt.id as RoutineTrigger['kind'])}
                  class="rounded-lg px-2.5 py-1 text-[11px] font-medium transition-colors {triggerKind ===
                  opt.id
                    ? 'bg-base-100 text-base-content shadow-xs'
                    : 'text-base-content/60 hover:text-base-content'}"
                >
                  {opt.label}
                </button>
              {/each}
            </div>
          </div>

          {#if triggerKind === 'cron'}
            <div class="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_180px]">
              <div>
                <label class="block text-[12px] font-medium text-base-content/80" for="rtn-cron">
                  Cron Expression
                </label>
                <input
                  id="rtn-cron"
                  type="text"
                  bind:value={cronExpression}
                  placeholder="*/15 * * * *"
                  class="input input-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12px]"
                />
                <div class="mt-1.5 flex flex-wrap gap-1.5">
                  {#each cronPresets as preset (preset.expr)}
                    <button
                      type="button"
                      onclick={() => (cronExpression = preset.expr)}
                      class="rounded-full bg-base-200 px-2 py-0.5 text-[10.5px] text-base-content/70 transition-colors hover:bg-base-300 hover:text-base-content"
                    >
                      {preset.label}
                    </button>
                  {/each}
                </div>
              </div>
              <div>
                <label class="block text-[12px] font-medium text-base-content/80" for="rtn-tz">
                  Timezone
                </label>
                <input
                  id="rtn-tz"
                  type="text"
                  bind:value={cronTimezone}
                  placeholder="UTC"
                  class="input input-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12px]"
                />
              </div>
            </div>
          {:else if triggerKind === 'interval'}
            <div>
              <label class="block text-[12px] font-medium text-base-content/80" for="rtn-interval">
                Interval (seconds)
              </label>
              <div class="mt-1 flex items-center gap-2">
                <input
                  id="rtn-interval"
                  type="number"
                  min="1"
                  bind:value={intervalSeconds}
                  class="input input-sm font-mono-tabular h-9 w-36 rounded-xl bg-base-200/70 text-[12px]"
                />
                <div class="flex flex-wrap gap-1.5">
                  {#each [{ label: '30s', sec: 30 }, { label: '5m', sec: 300 }, { label: '15m', sec: 900 }, { label: '1h', sec: 3600 }] as preset (preset.sec)}
                    <button
                      type="button"
                      onclick={() => (intervalSeconds = preset.sec)}
                      class="rounded-full bg-base-200 px-2.5 py-1 text-[11px] text-base-content/70 hover:bg-base-300"
                    >
                      {preset.label}
                    </button>
                  {/each}
                </div>
              </div>
            </div>
          {:else if triggerKind === 'webhook'}
            <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label class="block text-[12px] font-medium text-base-content/80" for="rtn-wh-slug">
                  Webhook Slug
                </label>
                <input
                  id="rtn-wh-slug"
                  type="text"
                  bind:value={webhookSlug}
                  placeholder="github-pr-opened"
                  class="input input-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12px]"
                />
              </div>
              <div>
                <label
                  class="block text-[12px] font-medium text-base-content/80"
                  for="rtn-wh-secret"
                >
                  SecretStore Ref
                </label>
                <input
                  id="rtn-wh-secret"
                  type="text"
                  bind:value={webhookSecretRef}
                  placeholder="GITHUB_WEBHOOK_SECRET"
                  class="input input-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12px]"
                />
              </div>
              <div>
                <label class="block text-[12px] font-medium text-base-content/80" for="rtn-wh-auth">
                  Auth Mode
                </label>
                <select
                  id="rtn-wh-auth"
                  bind:value={webhookAuthMode}
                  class="select select-sm mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12px]"
                >
                  <option value="hmac-sha256">HMAC-SHA256 Signature</option>
                  <option value="bearer">Bearer Token</option>
                </select>
              </div>
              <div>
                <label
                  class="block text-[12px] font-medium text-base-content/80"
                  for="rtn-wh-preset"
                >
                  Provider Preset
                </label>
                <select
                  id="rtn-wh-preset"
                  bind:value={webhookPreset}
                  class="select select-sm mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12px]"
                >
                  <option value="singularity">Singularity (X-Singularity-Signature)</option>
                  <option value="github">GitHub (X-Hub-Signature-256)</option>
                  <option value="stripe">Stripe (Stripe-Signature)</option>
                </select>
              </div>
            </div>
          {:else if triggerKind === 'file_watch'}
            <div class="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_140px]">
              <div>
                <label class="block text-[12px] font-medium text-base-content/80" for="rtn-fw-path">
                  Workspace Relative Path
                </label>
                <input
                  id="rtn-fw-path"
                  type="text"
                  bind:value={watchPath}
                  placeholder="shared/inbox"
                  class="input input-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12px]"
                />
              </div>
              <div>
                <label
                  class="block text-[12px] font-medium text-base-content/80"
                  for="rtn-fw-debounce"
                >
                  Debounce (ms)
                </label>
                <input
                  id="rtn-fw-debounce"
                  type="number"
                  min="100"
                  bind:value={watchDebounceMs}
                  class="input input-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12px]"
                />
              </div>
            </div>
            <div class="flex flex-wrap gap-4 text-[12px]">
              <label class="flex cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  class="checkbox checkbox-xs checkbox-primary"
                  bind:checked={watchCreate}
                />
                <span>Create</span>
              </label>
              <label class="flex cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  class="checkbox checkbox-xs checkbox-primary"
                  bind:checked={watchModify}
                />
                <span>Modify</span>
              </label>
              <label class="flex cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  class="checkbox checkbox-xs checkbox-primary"
                  bind:checked={watchDelete}
                />
                <span>Delete</span>
              </label>
            </div>
          {:else}
            <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label class="block text-[12px] font-medium text-base-content/80" for="rtn-se-svc">
                  Source Service
                </label>
                {#if servicesStore.services.length > 0}
                  <select
                    id="rtn-se-svc"
                    bind:value={eventServiceId}
                    class="select select-sm mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12px]"
                  >
                    {#each servicesStore.services as svc (svc.id)}
                      <option value={svc.id}>{svc.name} ({svc.slug})</option>
                    {/each}
                  </select>
                {:else}
                  <input
                    id="rtn-se-svc"
                    type="text"
                    bind:value={eventServiceId}
                    placeholder="Service ID or slug"
                    class="input input-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12px]"
                  />
                {/if}
              </div>
              <div>
                <label class="block text-[12px] font-medium text-base-content/80" for="rtn-se-type">
                  Event Type
                </label>
                <input
                  id="rtn-se-type"
                  type="text"
                  bind:value={eventType}
                  placeholder="new_item"
                  class="input input-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12px]"
                />
              </div>
            </div>
          {/if}

          <div class="grid grid-cols-1 gap-3 border-t border-base-content/6 pt-3 sm:grid-cols-2">
            <div>
              <label class="block text-[12px] font-medium text-base-content/80" for="rtn-overlap">
                Concurrency Policy
              </label>
              <select
                id="rtn-overlap"
                bind:value={overlapPolicy}
                class="select select-sm mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12px]"
              >
                <option value="skip">Skip if previous run is active</option>
                <option value="queue">Queue behind active run</option>
                <option value="cancel_previous">Cancel previous and run new</option>
              </select>
            </div>
            <div>
              <label class="block text-[12px] font-medium text-base-content/80" for="rtn-retries">
                Max Retries on Failure
              </label>
              <input
                id="rtn-retries"
                type="number"
                min="0"
                max="10"
                bind:value={maxRetries}
                class="input input-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12px]"
              />
            </div>
          </div>
        </div>

        <!-- Deterministic Pre-Check -->
        <div class="space-y-3 rounded-2xl bg-base-100/80 p-4 ring-1 ring-base-content/6">
          <label class="flex cursor-pointer items-center justify-between gap-3">
            <div>
              <span class="block text-[12px] font-semibold text-base-content">
                Deterministic Pre-Check Script
              </span>
              <span class="block text-[11px] text-base-content/55">
                Runs before waking the target. Output <span class="font-mono-tabular">
                  {'{"wake": false}'}
                </span> to skip with 0 LLM turns.
              </span>
            </div>
            <input
              type="checkbox"
              class="toggle toggle-primary toggle-xs"
              bind:checked={usePreCheck}
            />
          </label>

          {#if usePreCheck}
            <div
              class="grid grid-cols-1 gap-3 border-t border-base-content/6 pt-3 sm:grid-cols-[120px_1fr_120px]"
            >
              <div>
                <label class="block text-[12px] font-medium text-base-content/80" for="rtn-pre-rt">
                  Runtime
                </label>
                <select
                  id="rtn-pre-rt"
                  bind:value={preCheckRuntime}
                  class="select select-sm mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12px]"
                >
                  <option value="node">Node</option>
                  <option value="python">Python</option>
                  <option value="shell">Shell</option>
                </select>
              </div>
              <div>
                <label
                  class="block text-[12px] font-medium text-base-content/80"
                  for="rtn-pre-path"
                >
                  Script Path (Workspace-relative)
                </label>
                <input
                  id="rtn-pre-path"
                  type="text"
                  bind:value={preCheckScriptPath}
                  placeholder="shared/checks/poll-feeds.mjs"
                  class="input input-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12px]"
                />
              </div>
              <div>
                <label class="block text-[12px] font-medium text-base-content/80" for="rtn-pre-to">
                  Timeout (ms)
                </label>
                <input
                  id="rtn-pre-to"
                  type="number"
                  min="500"
                  max="300000"
                  bind:value={preCheckTimeoutMs}
                  class="input input-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12px]"
                />
              </div>
            </div>
          {/if}
        </div>

        <!-- Target Section -->
        <div class="space-y-3 rounded-2xl bg-base-100/80 p-4 ring-1 ring-base-content/6">
          <div class="flex items-center justify-between gap-2">
            <span class="text-[11px] font-semibold tracking-wider text-base-content/50 uppercase">
              Target Action
            </span>
            <div class="inline-flex gap-1 rounded-xl bg-base-200/90 p-1">
              <button
                type="button"
                onclick={() => (targetKind = 'bot')}
                class="rounded-lg px-2.5 py-1 text-[11px] font-medium transition-colors {targetKind ===
                'bot'
                  ? 'bg-base-100 text-base-content shadow-xs'
                  : 'text-base-content/60 hover:text-base-content'}"
              >
                Wake Bot
              </button>
              <button
                type="button"
                onclick={() => (targetKind = 'service')}
                class="rounded-lg px-2.5 py-1 text-[11px] font-medium transition-colors {targetKind ===
                'service'
                  ? 'bg-base-100 text-base-content shadow-xs'
                  : 'text-base-content/60 hover:text-base-content'}"
              >
                Call Service
              </button>
            </div>
          </div>

          {#if targetKind === 'bot'}
            <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label class="block text-[12px] font-medium text-base-content/80" for="rtn-bot">
                  Target Bot
                </label>
                <select
                  id="rtn-bot"
                  bind:value={targetBotId}
                  class="select select-sm mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12px]"
                >
                  {#each workspaceStore.bots as bot (bot.id)}
                    <option value={bot.id}>{bot.name} (@{bot.slug})</option>
                  {/each}
                </select>
              </div>
              <div>
                <label class="block text-[12px] font-medium text-base-content/80" for="rtn-dest">
                  Output Destination
                </label>
                <select
                  id="rtn-dest"
                  bind:value={targetDestKind}
                  onchange={() => {
                    if (!recentContextTouched) {
                      targetRecentContextMessages = targetDestKind === 'run_log' ? 0 : 3;
                    }
                  }}
                  class="select select-sm mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12px]"
                >
                  <option value="run_log">Dedicated Run Log</option>
                  <option value="direct_chat">Bot Direct Chat</option>
                  <option value="channel">Channel</option>
                </select>
              </div>

              {#if targetDestKind === 'channel'}
                <div>
                  <label class="block text-[12px] font-medium text-base-content/80" for="rtn-chan">
                    Channel
                  </label>
                  <select
                    id="rtn-chan"
                    bind:value={targetDestChannelId}
                    class="select select-sm mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12px]"
                  >
                    {#each conversationsStore.channels as ch (ch.id)}
                      <option value={ch.id}>#{ch.title}</option>
                    {/each}
                  </select>
                </div>
              {/if}

              <div>
                <label class="block text-[12px] font-medium text-base-content/80" for="rtn-prof">
                  Provider Profile Override (optional)
                </label>
                <select
                  id="rtn-prof"
                  bind:value={targetProviderProfileId}
                  class="select select-sm mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12px]"
                >
                  <option value="">Bot Default Profile</option>
                  {#each workspaceStore.profiles as prof (prof.id)}
                    <option value={prof.id}>{prof.name}</option>
                  {/each}
                </select>
              </div>
            </div>

            <div class="grid grid-cols-1 gap-3 border-t border-base-content/6 pt-3 sm:grid-cols-2">
              <div>
                <label
                  class="block text-[12px] font-medium text-base-content/80"
                  for="rtn-session-mode"
                >
                  Session Mode
                </label>
                <select
                  id="rtn-session-mode"
                  bind:value={targetSessionMode}
                  data-testid="routine-session-mode"
                  class="select select-sm mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12px]"
                >
                  <option value="fresh">Fresh per run (Recommended)</option>
                  <option value="reuse">Reuse conversation session</option>
                </select>
                <p class="mt-1 text-[11px] leading-snug text-base-content/50">
                  {#if targetSessionMode === 'fresh'}
                    Runs in a clean ephemeral Session so recurring jobs don’t bloat chat context.
                  {:else}
                    Continues the destination conversation’s persistent Session across runs.
                  {/if}
                </p>
              </div>

              {#if targetSessionMode === 'fresh'}
                <div>
                  <label
                    class="block text-[12px] font-medium text-base-content/80"
                    for="rtn-recent-context"
                  >
                    Recent Context Messages
                  </label>
                  <input
                    id="rtn-recent-context"
                    type="number"
                    min="0"
                    max="12"
                    bind:value={targetRecentContextMessages}
                    oninput={() => {
                      recentContextTouched = true;
                    }}
                    data-testid="routine-recent-context"
                    class="input input-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12px]"
                  />
                  <p class="mt-1 text-[11px] leading-snug text-base-content/50">
                    Optional recent messages (0–12) included for continuity. Defaults to 3 for
                    chats, 0 for Run Log.
                  </p>
                </div>
              {/if}
            </div>

            <div>
              <label class="block text-[12px] font-medium text-base-content/80" for="rtn-prompt">
                Bot Prompt
              </label>
              <textarea
                id="rtn-prompt"
                rows="3"
                bind:value={targetPromptTemplate}
                placeholder={'Review the new items in {{payload}} and post a concise summary...'}
                class="textarea mt-1 w-full resize-y rounded-2xl bg-base-200/70 text-[12px] leading-relaxed"
              ></textarea>
            </div>
          {:else}
            <div class="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_100px_1fr]">
              <div>
                <label class="block text-[12px] font-medium text-base-content/80" for="rtn-tsvc">
                  Target Service
                </label>
                <select
                  id="rtn-tsvc"
                  bind:value={targetServiceId}
                  class="select select-sm mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12px]"
                >
                  {#each servicesStore.services as svc (svc.id)}
                    <option value={svc.id}>{svc.name} ({svc.slug})</option>
                  {/each}
                </select>
              </div>
              <div>
                <label class="block text-[12px] font-medium text-base-content/80" for="rtn-tmethod">
                  Method
                </label>
                <select
                  id="rtn-tmethod"
                  bind:value={targetServiceMethod}
                  class="select select-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12px]"
                >
                  <option value="POST">POST</option>
                  <option value="GET">GET</option>
                </select>
              </div>
              <div>
                <label class="block text-[12px] font-medium text-base-content/80" for="rtn-tep">
                  Endpoint
                </label>
                <input
                  id="rtn-tep"
                  type="text"
                  bind:value={targetServiceEndpoint}
                  placeholder="/sync"
                  class="input input-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12px]"
                />
              </div>
            </div>
          {/if}
        </div>

        <!-- Unattended Approval Policy -->
        <div
          class="grid grid-cols-1 gap-3 rounded-2xl bg-base-100/80 p-4 ring-1 ring-base-content/6 sm:grid-cols-[1fr_160px]"
        >
          <div>
            <label class="block text-[12px] font-medium text-base-content/80" for="rtn-approval">
              Unattended Approval Policy
            </label>
            <select
              id="rtn-approval"
              bind:value={unattendedApprovalMode}
              class="select select-sm mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12px]"
            >
              <option value="pause_and_notify">Pause &amp; notify in Approvals Inbox</option>
              <option value="deny_on_timeout">Deny gracefully after timeout</option>
              <option value="scoped_allowlist">Scoped allowlist</option>
            </select>
          </div>
          {#if unattendedApprovalMode === 'deny_on_timeout'}
            <div>
              <label class="block text-[12px] font-medium text-base-content/80" for="rtn-app-to">
                Timeout (sec)
              </label>
              <input
                id="rtn-app-to"
                type="number"
                min="5"
                bind:value={approvalTimeoutSec}
                class="input input-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12px]"
              />
            </div>
          {/if}
        </div>
      </div>

      <div
        class="flex shrink-0 items-center justify-end gap-2 border-t border-base-content/8 px-6 py-4"
      >
        <Button variant="ghost" size="sm" onclick={onclose}>Cancel</Button>
        <Button type="submit" variant="primary" size="sm" disabled={submitting}>
          {submitting ? 'Saving...' : isEdit ? 'Save Changes' : 'Create Routine'}
        </Button>
      </div>
    </form>
  </div>
</div>
