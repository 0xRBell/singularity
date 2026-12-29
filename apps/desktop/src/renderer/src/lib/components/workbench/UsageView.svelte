<script lang="ts">
  import { RefreshCw } from '@lucide/svelte';
  import type {
    ProviderQuotaBucket,
    ProviderUsageDashboard,
    ProviderUsagePanel,
    TurnUsage,
  } from '@singularity/contracts';
  import { daemonClient } from '$lib/api/client';
  import {
    buildUsageChartBars,
    formatCreditUsagePercent,
    formatPayAsYouGo,
    formatQuotaResetAt,
    formatRemainingFraction,
    formatTokenCount,
  } from '$lib/usage-chart';
  import Button from '$lib/components/ui/Button.svelte';

  let dashboard = $state<ProviderUsageDashboard | null>(null);
  let loading = $state(false);
  let errorMsg = $state<string | null>(null);

  async function loadUsage(refresh = false): Promise<void> {
    loading = true;
    errorMsg = null;
    try {
      dashboard = await daemonClient.getProviderUsage(refresh ? { refresh: true } : undefined);
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : 'Failed to load usage';
    } finally {
      loading = false;
    }
  }

  $effect(() => {
    void loadUsage();
  });

  function reportedFields(usage: TurnUsage): Array<{ label: string; value: string }> {
    const rows: Array<{ label: string; value: string }> = [];
    const push = (label: string, value: number | undefined) => {
      if (value === undefined) return;
      rows.push({ label, value: formatTokenCount(value) });
    };
    push('Input', usage.inputTokens);
    push('Output', usage.outputTokens);
    push('Cache read', usage.cachedReadTokens);
    push('Cache create', usage.cacheCreationTokens);
    push('Cache write', usage.cachedWriteTokens);
    push('Reasoning', usage.reasoningTokens);
    push('Thought', usage.thoughtTokens);
    push('Total', usage.totalTokens);
    if (usage.costUsd !== undefined) {
      rows.push({ label: 'Cost', value: `$${usage.costUsd.toFixed(4)}` });
    }
    return rows;
  }

  function latestUsage(panel: ProviderUsagePanel): TurnUsage | null {
    return panel.series.at(-1)?.usage ?? null;
  }

  function bucketValue(bucket: ProviderQuotaBucket): string {
    if (bucket.remainingFraction !== undefined) {
      return formatRemainingFraction(bucket.remainingFraction);
    }
    if (bucket.remaining !== undefined) {
      return bucket.limit !== undefined
        ? `${bucket.remaining} / ${bucket.limit}`
        : String(bucket.remaining);
    }
    return '—';
  }
</script>

<div class="flex h-full min-h-0 flex-col">
  <header class="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-3 px-6 pt-16 pb-3">
    <div class="min-w-0">
      <h2 class="text-[18px] font-semibold tracking-tight text-base-content">Usage</h2>
      <p class="mt-0.5 text-[12px] text-base-content/60">
        Charts only fields a Provider Profile reported. Missing quota stays blank.
      </p>
    </div>
    <Button variant="outline" size="sm" disabled={loading} onclick={() => void loadUsage(true)}>
      <RefreshCw class="h-3.5 w-3.5 {loading ? 'animate-spin' : ''}" />
      Refresh
    </Button>
  </header>

  <div class="min-h-0 flex-1 overflow-y-auto px-6 py-4">
    <div class="mx-auto max-w-3xl space-y-4">
      {#if errorMsg}
        <div class="alert alert-error alert-soft rounded-2xl py-2.5 text-[12px]">
          <span>{errorMsg}</span>
        </div>
      {/if}

      {#if loading && !dashboard}
        <p class="text-[13px] text-base-content/55">Loading usage…</p>
      {:else if dashboard && dashboard.profiles.length === 0}
        <div class="floating-panel rounded-2xl border border-base-content/10 bg-base-200/80 p-5">
          <p class="text-[13px] text-base-content/70">No Provider Profiles yet.</p>
        </div>
      {:else if dashboard}
        {#each dashboard.profiles as panel (panel.providerProfileId)}
          {@const bars = buildUsageChartBars(panel.series)}
          {@const maxValue = Math.max(1, ...bars.map((bar) => bar.value))}
          {@const latest = latestUsage(panel)}
          <section
            class="floating-panel space-y-4 rounded-2xl border border-base-content/10 bg-base-200/80 p-5"
          >
            <div class="flex items-start justify-between gap-3">
              <div>
                <h3 class="text-[13px] font-semibold text-base-content">{panel.name}</h3>
                <p class="font-mono text-[11px] text-base-content/55">{panel.driverId}</p>
              </div>
              <p class="text-[11px] text-base-content/55">
                {panel.series.length}
                {panel.series.length === 1 ? 'reported turn' : 'reported turns'}
              </p>
            </div>

            <div>
              <div class="mb-2 text-[11px] font-medium tracking-wide text-base-content/55 uppercase">
                Turn tokens
              </div>
              {#if bars.length === 0}
                <p class="text-[12px] text-base-content/55">No reported turn usage yet.</p>
              {:else}
                <div class="flex h-28 items-end gap-1" role="img" aria-label="{panel.name} token series">
                  {#each bars as bar (bar.messageId)}
                    <div
                      class="min-w-0 flex-1 rounded-t-sm bg-primary/70"
                      style="height: {Math.max(6, (bar.value / maxValue) * 100)}%"
                      title="{bar.recordedAt}: {formatTokenCount(bar.value)} {bar.label}"
                    ></div>
                  {/each}
                </div>
              {/if}
            </div>

            {#if latest}
              <dl class="grid grid-cols-2 gap-x-4 gap-y-1.5 sm:grid-cols-3">
                {#each reportedFields(latest) as field (field.label)}
                  <div>
                    <dt class="text-[11px] text-base-content/55">{field.label}</dt>
                    <dd class="font-mono text-[12px] tabular-nums text-base-content/85">{field.value}</dd>
                  </div>
                {/each}
              </dl>
            {/if}

            <div>
              <div class="mb-2 text-[11px] font-medium tracking-wide text-base-content/55 uppercase">
                Session context
              </div>
              {#if panel.latestContext}
                <p class="font-mono text-[12px] tabular-nums text-base-content/85">
                  {formatTokenCount(panel.latestContext.used)}
                  /
                  {formatTokenCount(panel.latestContext.size)}
                </p>
                {#if panel.latestContext.cost}
                  <p class="mt-1 font-mono text-[11px] text-base-content/55">
                    {panel.latestContext.cost.amount}
                    {panel.latestContext.cost.currency}
                  </p>
                {/if}
              {:else}
                <p class="text-[12px] text-base-content/55">—</p>
              {/if}
            </div>

            <div>
              <div class="mb-2 text-[11px] font-medium tracking-wide text-base-content/55 uppercase">
                Account quota
              </div>
              {#if panel.quota.status === 'available'}
                <dl class="grid grid-cols-2 gap-x-4 gap-y-1.5">
                  {#if panel.quota.creditUsagePercent !== undefined}
                    <div>
                      <dt class="text-[11px] text-base-content/55">Credit usage</dt>
                      <dd class="font-mono text-[12px] tabular-nums">
                        {formatCreditUsagePercent(panel.quota.creditUsagePercent)}
                      </dd>
                    </div>
                  {/if}
                  {#if panel.quota.subscriptionTier}
                    <div>
                      <dt class="text-[11px] text-base-content/55">Tier</dt>
                      <dd class="text-[12px]">{panel.quota.subscriptionTier}</dd>
                    </div>
                  {/if}
                  {#if panel.quota.prepaidBalance !== undefined}
                    <div>
                      <dt class="text-[11px] text-base-content/55">Prepaid balance</dt>
                      <dd class="font-mono text-[12px] tabular-nums">{panel.quota.prepaidBalance}</dd>
                    </div>
                  {/if}
                  {#if panel.quota.currentPeriod}
                    <div>
                      <dt class="text-[11px] text-base-content/55">Period</dt>
                      <dd class="text-[12px]">{panel.quota.currentPeriod}</dd>
                    </div>
                  {/if}
                  {#if panel.quota.resetAt}
                    <div>
                      <dt class="text-[11px] text-base-content/55">Resets</dt>
                      <dd class="font-mono text-[12px] tabular-nums">
                        {formatQuotaResetAt(panel.quota.resetAt)}
                      </dd>
                    </div>
                  {/if}
                  {#if panel.quota.payAsYouGo}
                    <div>
                      <dt class="text-[11px] text-base-content/55">Pay as you go</dt>
                      <dd class="font-mono text-[12px] tabular-nums">
                        {formatPayAsYouGo(panel.quota.payAsYouGo) || '—'}
                      </dd>
                    </div>
                  {/if}
                  {#if panel.quota.onDemandEnabled !== undefined}
                    <div>
                      <dt class="text-[11px] text-base-content/55">On demand</dt>
                      <dd class="text-[12px]">{panel.quota.onDemandEnabled ? 'On' : 'Off'}</dd>
                    </div>
                  {/if}
                  {#if panel.quota.buckets}
                    {#each panel.quota.buckets as bucket (bucket.id)}
                      <div>
                        <dt class="text-[11px] text-base-content/55">{bucket.label ?? bucket.id}</dt>
                        <dd class="font-mono text-[12px] tabular-nums">{bucketValue(bucket)}</dd>
                        {#if bucket.resetAt}
                          <p class="font-mono text-[11px] tabular-nums text-base-content/55">
                            Resets {formatQuotaResetAt(bucket.resetAt)}
                          </p>
                        {/if}
                      </div>
                    {/each}
                  {/if}
                </dl>
              {:else}
                <p class="text-[12px] text-base-content/55">—</p>
              {/if}
            </div>
          </section>
        {/each}
      {/if}
    </div>
  </div>
</div>
