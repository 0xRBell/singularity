<script lang="ts">
  import { X } from '@lucide/svelte';
  import type {
    ServiceHealthCheck,
    ServiceManifest,
    ServiceRecord,
    ServiceRuntime,
  } from '$lib/api/types';
  import { servicesStore } from '$lib/stores/services.svelte';
  import Button from '$lib/components/ui/Button.svelte';

  interface Props {
    service?: ServiceRecord | null;
    manifest?: ServiceManifest | null;
    onclose: () => void;
    onsaved?: (service: ServiceRecord) => void;
  }

  let { service = null, manifest = null, onclose, onsaved }: Props = $props();

  let isEdit = $derived(Boolean(service));

  let name = $state('');
  let slug = $state('');
  let slugEdited = $state(false);
  let description = $state('');
  let runtime = $state<ServiceRuntime>('node');
  let command = $state('node');
  let argsText = $state('index.js');
  let portMode = $state<'auto' | 'none'>('auto');
  let autostart = $state(false);

  // Health check
  let healthKind = $state<'none' | 'http' | 'tcp' | 'script'>('none');
  let healthPath = $state('/health');
  let healthCommand = $state('');
  let healthIntervalMs = $state(15_000);
  let healthTimeoutMs = $state(3_000);

  // Restart policy
  let maxRestarts = $state(5);
  let windowMs = $state(60_000);
  let backoffBaseMs = $state(1000);

  // Secrets (refs only)
  let secretsText = $state('');

  let submitting = $state(false);
  let errorMsg = $state<string | null>(null);
  let syncedKey: string | null | undefined = undefined;

  function slugify(val: string): string {
    return val
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48);
  }

  $effect(() => {
    const key = service ? `${service.id}:${manifest?.id ?? ''}` : null;
    if (syncedKey === key) return;
    syncedKey = key;

    if (service) {
      name = manifest?.name ?? service.name;
      slug = service.slug;
      slugEdited = true;
      description = manifest?.description ?? service.description;
      runtime = manifest?.runtime ?? service.runtime;
      command =
        manifest?.command ??
        (runtime === 'python' ? 'python3' : runtime === 'shell' ? 'sh' : 'node');
      argsText = (manifest?.args ?? []).join(' ');
      portMode = manifest?.portMode ?? (service.assignedPort ? 'auto' : 'none');
      autostart = manifest?.autostart ?? service.autostart;

      if (manifest?.healthCheck) {
        healthKind = manifest.healthCheck.kind;
        healthPath = manifest.healthCheck.path ?? '/health';
        healthCommand = manifest.healthCheck.command ?? '';
        healthIntervalMs = manifest.healthCheck.intervalMs;
        healthTimeoutMs = manifest.healthCheck.timeoutMs;
      } else {
        healthKind = 'none';
      }

      if (manifest?.restartPolicy) {
        maxRestarts = manifest.restartPolicy.maxRestarts;
        windowMs = manifest.restartPolicy.windowMs;
        backoffBaseMs = manifest.restartPolicy.backoffBaseMs;
      }

      secretsText = (manifest?.secrets ?? []).join(', ');
    }
  });

  function handleRuntimeChange(next: ServiceRuntime): void {
    runtime = next;
    if (!isEdit) {
      if (next === 'node') {
        command = 'node';
        argsText = 'index.js';
      } else if (next === 'python') {
        command = 'python3';
        argsText = 'main.py';
      } else if (next === 'shell') {
        command = 'sh';
        argsText = 'run.sh';
      } else {
        command = './bin/service';
        argsText = '';
      }
    }
  }

  function handleKeydown(e: KeyboardEvent): void {
    if (e.key === 'Escape') {
      e.preventDefault();
      onclose();
    }
  }

  function parseArgs(raw: string): string[] {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    const tokens: string[] = [];
    let current = '';
    let quote: '"' | "'" | null = null;
    for (const ch of trimmed) {
      if (quote) {
        if (ch === quote) {
          quote = null;
        } else {
          current += ch;
        }
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (/\s/.test(ch)) {
        if (current) {
          tokens.push(current);
          current = '';
        }
      } else {
        current += ch;
      }
    }
    if (current) tokens.push(current);
    return tokens;
  }

  async function handleSubmit(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    errorMsg = null;

    const cleanName = name.trim();
    const cleanSlug = slugify(slug || cleanName);
    const cleanCommand = command.trim();

    if (!cleanName) {
      errorMsg = 'Enter a Service name.';
      return;
    }
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(cleanSlug)) {
      errorMsg = 'Service slug must be lowercase letters, numbers, - or _.';
      return;
    }
    if (!cleanCommand) {
      errorMsg = 'Enter an executable command.';
      return;
    }

    let healthCheck: ServiceHealthCheck | undefined = undefined;
    if (healthKind !== 'none') {
      healthCheck = {
        kind: healthKind,
        path: healthKind === 'http' ? healthPath.trim() || '/health' : undefined,
        command: healthKind === 'script' ? healthCommand.trim() || undefined : undefined,
        args: [],
        intervalMs: Math.max(1000, Math.round(Number(healthIntervalMs) || 15_000)),
        timeoutMs: Math.max(200, Math.round(Number(healthTimeoutMs) || 3_000)),
      };
    }

    const secrets = secretsText
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const nextManifest: ServiceManifest = {
      id: cleanSlug,
      name: cleanName,
      description: description.trim(),
      runtime,
      command: cleanCommand,
      args: parseArgs(argsText),
      autostart,
      portMode,
      healthCheck,
      restartPolicy: {
        maxRestarts: Math.max(0, Math.round(Number(maxRestarts) || 0)),
        windowMs: Math.max(1000, Math.round(Number(windowMs) || 60_000)),
        backoffBaseMs: Math.max(100, Math.round(Number(backoffBaseMs) || 1000)),
      },
      secrets,
    };

    submitting = true;
    try {
      const result = service
        ? await servicesStore.updateService(service.id, {
            name: cleanName,
            description: description.trim(),
            autostart,
            manifest: nextManifest,
          })
        : await servicesStore.createService({ manifest: nextManifest });
      onsaved?.(result.service);
      onclose();
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : 'Failed to save Service';
    } finally {
      submitting = false;
    }
  }
</script>

<svelte:window onkeydown={handleKeydown} />

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
  onclick={(e) => {
    if (e.target === e.currentTarget) onclose();
  }}
>
  <div
    role="dialog"
    aria-modal="true"
    aria-labelledby="service-modal-title"
    class="flex max-h-[90vh] w-full max-w-xl flex-col rounded-3xl bg-base-200 shadow-2xl ring-1 ring-base-content/10"
  >
    <div class="flex shrink-0 items-center justify-between px-6 pt-5 pb-3">
      <div>
        <h2
          id="service-modal-title"
          class="text-[16px] font-semibold tracking-tight text-base-content"
        >
          {isEdit ? 'Edit Service' : 'New Deterministic Service'}
        </h2>
        <p class="mt-0.5 text-[12px] text-base-content/55">
          Register a supervised local process under <span class="font-mono-tabular">
            services/&lt;slug&gt;/service.json
          </span>.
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

        <div class="space-y-3 rounded-2xl bg-base-100/80 p-4 ring-1 ring-base-content/6">
          <div class="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_170px]">
            <div>
              <label class="block text-[12px] font-medium text-base-content/80" for="svc-name">
                Name
              </label>
              <input
                id="svc-name"
                type="text"
                value={name}
                oninput={(e) => {
                  name = (e.currentTarget as HTMLInputElement).value;
                  if (!slugEdited && !isEdit) slug = slugify(name);
                }}
                placeholder="e.g. RSS Feed Watcher"
                class="input input-sm mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[13px]"
              />
            </div>
            <div>
              <label class="block text-[12px] font-medium text-base-content/80" for="svc-slug">
                Slug
              </label>
              <input
                id="svc-slug"
                type="text"
                disabled={isEdit}
                value={slug}
                oninput={(e) => {
                  slugEdited = true;
                  slug = (e.currentTarget as HTMLInputElement).value;
                }}
                placeholder="rss-watcher"
                class="input input-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12px]"
              />
            </div>
          </div>

          <div>
            <label class="block text-[12px] font-medium text-base-content/80" for="svc-desc">
              Description
            </label>
            <input
              id="svc-desc"
              type="text"
              bind:value={description}
              placeholder="Polls feeds and serves /items on localhost"
              class="input input-sm mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12.5px]"
            />
          </div>
        </div>

        <div class="space-y-3 rounded-2xl bg-base-100/80 p-4 ring-1 ring-base-content/6">
          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label class="block text-[12px] font-medium text-base-content/80" for="svc-rt">
                Runtime
              </label>
              <select
                id="svc-rt"
                value={runtime}
                onchange={(e) =>
                  handleRuntimeChange(
                    (e.currentTarget as HTMLSelectElement).value as ServiceRuntime,
                  )}
                class="select select-sm mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12px]"
              >
                <option value="node">Node / TypeScript</option>
                <option value="python">Python</option>
                <option value="shell">Shell Script</option>
                <option value="binary">Executable Binary</option>
              </select>
            </div>
            <div>
              <label class="block text-[12px] font-medium text-base-content/80" for="svc-port">
                Port Allocation
              </label>
              <select
                id="svc-port"
                bind:value={portMode}
                class="select select-sm mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12px]"
              >
                <option value="auto">Auto (43100–43999 via PORT env)</option>
                <option value="none">None (background worker)</option>
              </select>
            </div>
          </div>

          <div class="grid grid-cols-1 gap-3 sm:grid-cols-[160px_1fr]">
            <div>
              <label class="block text-[12px] font-medium text-base-content/80" for="svc-cmd">
                Command
              </label>
              <input
                id="svc-cmd"
                type="text"
                bind:value={command}
                placeholder="tsx"
                class="input input-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12px]"
              />
            </div>
            <div>
              <label class="block text-[12px] font-medium text-base-content/80" for="svc-args">
                Arguments
              </label>
              <input
                id="svc-args"
                type="text"
                bind:value={argsText}
                placeholder="src/index.ts"
                class="input input-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12px]"
              />
            </div>
          </div>

          <label class="flex cursor-pointer items-center justify-between gap-3 pt-1 text-[12px]">
            <span class="text-base-content/80">Start automatically when daemon boots</span>
            <input
              type="checkbox"
              class="toggle toggle-primary toggle-xs"
              bind:checked={autostart}
            />
          </label>
        </div>

        <div class="space-y-3 rounded-2xl bg-base-100/80 p-4 ring-1 ring-base-content/6">
          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label class="block text-[12px] font-medium text-base-content/80" for="svc-hc">
                Health Check
              </label>
              <select
                id="svc-hc"
                bind:value={healthKind}
                class="select select-sm mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12px]"
              >
                <option value="none">Disabled</option>
                <option value="http">HTTP GET endpoint</option>
                <option value="tcp">TCP port probe</option>
                <option value="script">Command / Script</option>
              </select>
            </div>
            {#if healthKind === 'http'}
              <div>
                <label class="block text-[12px] font-medium text-base-content/80" for="svc-hc-path">
                  HTTP Path
                </label>
                <input
                  id="svc-hc-path"
                  type="text"
                  bind:value={healthPath}
                  placeholder="/health"
                  class="input input-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12px]"
                />
              </div>
            {:else if healthKind === 'script'}
              <div>
                <label class="block text-[12px] font-medium text-base-content/80" for="svc-hc-cmd">
                  Probe Command
                </label>
                <input
                  id="svc-hc-cmd"
                  type="text"
                  bind:value={healthCommand}
                  placeholder="./health.sh"
                  class="input input-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12px]"
                />
              </div>
            {/if}
          </div>

          <div class="grid grid-cols-3 gap-2.5 border-t border-base-content/6 pt-3">
            <div>
              <label class="block text-[11px] font-medium text-base-content/70" for="svc-mr">
                Max Restarts
              </label>
              <input
                id="svc-mr"
                type="number"
                min="0"
                bind:value={maxRestarts}
                class="input input-xs font-mono-tabular mt-1 h-8 w-full rounded-lg bg-base-200/70 text-[12px]"
              />
            </div>
            <div>
              <label class="block text-[11px] font-medium text-base-content/70" for="svc-win">
                Window (ms)
              </label>
              <input
                id="svc-win"
                type="number"
                min="1000"
                bind:value={windowMs}
                class="input input-xs font-mono-tabular mt-1 h-8 w-full rounded-lg bg-base-200/70 text-[12px]"
              />
            </div>
            <div>
              <label class="block text-[11px] font-medium text-base-content/70" for="svc-bo">
                Backoff (ms)
              </label>
              <input
                id="svc-bo"
                type="number"
                min="100"
                bind:value={backoffBaseMs}
                class="input input-xs font-mono-tabular mt-1 h-8 w-full rounded-lg bg-base-200/70 text-[12px]"
              />
            </div>
          </div>

          <div>
            <label class="block text-[12px] font-medium text-base-content/80" for="svc-secrets">
              SecretStore Refs (comma-separated, never raw values)
            </label>
            <input
              id="svc-secrets"
              type="text"
              bind:value={secretsText}
              placeholder="FEED_API_KEY, SLACK_TOKEN"
              class="input input-sm font-mono-tabular mt-1 h-9 w-full rounded-xl bg-base-200/70 text-[12px]"
            />
          </div>
        </div>
      </div>

      <div
        class="flex shrink-0 items-center justify-end gap-2 border-t border-base-content/8 px-6 py-4"
      >
        <Button variant="ghost" size="sm" onclick={onclose}>Cancel</Button>
        <Button type="submit" variant="primary" size="sm" disabled={submitting}>
          {submitting ? 'Saving...' : isEdit ? 'Save Changes' : 'Register Service'}
        </Button>
      </div>
    </form>
  </div>
</div>
