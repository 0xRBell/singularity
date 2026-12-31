<script lang="ts">
  import { ChevronDown, ChevronUp, Info, RefreshCw, X } from '@lucide/svelte';
  import type {
    ProviderQuotaBucket,
    ProviderUsageDashboard,
    ProviderUsagePanel,
    TurnUsage,
  } from '@singularity/contracts';
  import { daemonClient } from '$lib/api/client';
  import {
    aggregateUsageSeries,
    buildDetailedUsageChartBars,
    formatChartTimestamp,
    formatCompactTokenCount,
    formatCreditUsagePercent,
    formatFillPercent,
    formatPayAsYouGo,
    formatQuotaResetAt,
    formatRelativeResetCountdown,
    formatRelativeTimeAgo,
    formatRemainingFraction,
    formatTokenCount,
    formatTurnUsageFields,
    getBucketRemainingPercent,
    getContextFillPercent,
    getContextHealthTone,
    getCreditRemainingPercent,
    presentSegmentKinds,
    USAGE_CONCEPT_DEFINITIONS,
    USAGE_FIELD_META,
    USAGE_SEGMENT_LABELS,
    type DetailedUsageChartBar,
    type UsageSegmentKind,
  } from '$lib/usage-chart';
  import { uiStore } from '$lib/stores/ui.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import UsageRing from './UsageRing.svelte';

  type SummaryMode = 'all' | 'latest';

  let dashboard = $state<ProviderUsageDashboard | null>(null);
  let loading = $state(false);
  let errorMsg = $state<string | null>(null);
  let guideOpen = $state(false);

  let summaryModeByProfile = $state<Record<string, SummaryMode>>({});
  let activeBarByProfile = $state<Record<string, number | null>>({});
  let openInfoKey = $state<string | null>(null);

  const segmentColorClass: Record<UsageSegmentKind, string> = {
    input: 'bg-primary/85',
    cacheRead: 'bg-info/75',
    cacheWrite: 'bg-secondary/75',
    reasoning: 'bg-warning/80',
    output: 'bg-success/80',
  };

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

  function getSummaryMode(profileId: string): SummaryMode {
    return summaryModeByProfile[profileId] ?? 'all';
  }

  function setSummaryMode(profileId: string, mode: SummaryMode): void {
    summaryModeByProfile = { ...summaryModeByProfile, [profileId]: mode };
  }

  function getActiveBarIndex(profileId: string): number | null {
    return activeBarByProfile[profileId] ?? null;
  }

  function setActiveBar(profileId: string, idx: number | null): void {
    if ((activeBarByProfile[profileId] ?? null) === idx) return;
    activeBarByProfile = { ...activeBarByProfile, [profileId]: idx };
  }

  function latestUsage(panel: ProviderUsagePanel): TurnUsage | null {
    return panel.series.at(-1)?.usage ?? null;
  }

  function bucketRawLabel(bucket: ProviderQuotaBucket): string {
    if (bucket.remaining !== undefined) {
      return bucket.limit !== undefined
        ? `${formatTokenCount(bucket.remaining)} / ${formatTokenCount(bucket.limit)}`
        : formatTokenCount(bucket.remaining);
    }
    if (bucket.remainingFraction !== undefined) {
      return formatRemainingFraction(bucket.remainingFraction);
    }
    return '—';
  }

  function hasQuotaRings(panel: ProviderUsagePanel): boolean {
    if (panel.quota.status !== 'available') return false;
    const hasBucket = (panel.quota.buckets?.length ?? 0) > 0;
    const hasCredit = panel.quota.creditUsagePercent !== undefined;
    return hasBucket || hasCredit;
  }

  function hasQuotaMetadata(panel: ProviderUsagePanel): boolean {
    if (panel.quota.status !== 'available') return false;
    const q = panel.quota;
    return Boolean(
      q.subscriptionTier ||
      q.prepaidBalance !== undefined ||
      q.currentPeriod ||
      q.resetAt ||
      q.payAsYouGo ||
      q.onDemandEnabled !== undefined,
    );
  }

  function tooltipPositionStyle(activeIdx: number, total: number): string {
    if (total <= 1) return 'left: 0;';
    const pct = ((activeIdx + 0.5) / total) * 100;
    if (pct < 24) return 'left: 0;';
    if (pct > 76) return 'right: 0;';
    return `left: ${pct.toFixed(2)}%; transform: translateX(-50%);`;
  }

  function sourceLabel(source: DetailedUsageChartBar['source']): string {
    return source === 'code_session' ? 'Code' : 'Chat';
  }

  function contextBarClass(fillPercent: number): string {
    const tone = getContextHealthTone(fillPercent);
    if (tone === 'err') return 'bg-error';
    if (tone === 'warn') return 'bg-warning';
    return 'bg-primary';
  }

  function contextTextClass(fillPercent: number): string {
    const tone = getContextHealthTone(fillPercent);
    if (tone === 'err') return 'text-error';
    if (tone === 'warn') return 'text-warning';
    return 'text-base-content/75';
  }

  function infoPopoverAlignClass(index: number): string {
    return index % 2 === 1 ? 'right-0 sm:left-0 sm:right-auto' : 'left-0';
  }

  function handleChartFocusOut(profileId: string, event: FocusEvent): void {
    const container = event.currentTarget as HTMLElement | null;
    const next = event.relatedTarget as Node | null;
    if (!container || !next || !container.contains(next)) {
      setActiveBar(profileId, null);
    }
  }
</script>

{#snippet infoTip(key: string, label: string, definition: string, alignClass = 'left-0')}
  <span class="relative inline-flex items-center">
    <button
      type="button"
      class="inline-flex h-4 w-4 items-center justify-center rounded-full text-base-content/40 transition-colors hover:bg-base-content/8 hover:text-base-content/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60"
      aria-label="About {label}"
      aria-describedby={openInfoKey === key ? `tip-${key}` : undefined}
      onmouseenter={() => (openInfoKey = key)}
      onmouseleave={() => {
        if (openInfoKey === key) openInfoKey = null;
      }}
      onfocus={() => (openInfoKey = key)}
      onblur={() => {
        if (openInfoKey === key) openInfoKey = null;
      }}
      onclick={() => (openInfoKey = openInfoKey === key ? null : key)}
      onkeydown={(e) => {
        if (e.key === 'Escape' && openInfoKey === key) openInfoKey = null;
      }}
    >
      <Info class="h-3 w-3" />
    </button>
    {#if openInfoKey === key}
      <div
        id="tip-{key}"
        role="tooltip"
        class="pointer-events-none absolute bottom-full z-30 mb-1.5 w-56 rounded-xl border border-base-content/12 bg-base-100 px-3 py-2 text-[11px] font-normal leading-relaxed normal-case tracking-normal text-base-content/85 shadow-lg {alignClass}"
      >
        <p class="font-medium text-base-content">{label}</p>
        <p class="mt-0.5 text-base-content/70">{definition}</p>
      </div>
    {/if}
  </span>
{/snippet}

<div class="flex min-h-0 min-w-0 flex-1 flex-col">
  <header class="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-3 px-6 pt-5 pb-3">
    <div class="min-w-0">
      <h2 id="usage-modal-title" class="text-[18px] font-semibold tracking-tight text-base-content">
        Usage
      </h2>
      <p class="mt-0.5 text-[12px] text-base-content/60">
        Reported token usage, context fill, and account quota per Provider Profile.
      </p>
    </div>
    <div class="flex items-center gap-2">
      <Button
        variant="ghost"
        size="sm"
        aria-expanded={guideOpen}
        onclick={() => (guideOpen = !guideOpen)}
      >
        <Info class="h-3.5 w-3.5" />
        What these metrics mean
        {#if guideOpen}
          <ChevronUp class="h-3.5 w-3.5 opacity-60" />
        {:else}
          <ChevronDown class="h-3.5 w-3.5 opacity-60" />
        {/if}
      </Button>
      <Button variant="outline" size="sm" disabled={loading} onclick={() => void loadUsage(true)}>
        <RefreshCw class="h-3.5 w-3.5 {loading ? 'animate-spin' : ''}" />
        Refresh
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

  <div class="min-h-0 flex-1 overflow-y-auto px-6 py-4">
    <div class="mx-auto max-w-4xl space-y-5">
      {#if guideOpen}
        <section
          aria-label="Metric definitions"
          class="rounded-2xl border border-base-content/10 bg-base-200/70 p-4"
        >
          <div class="flex items-center justify-between gap-2 pb-2.5">
            <h3 class="text-[12px] font-semibold text-base-content">What these metrics mean</h3>
            <span class="text-[11px] text-base-content/50">
              Only fields reported by each provider are shown — blank fields are never estimated.
            </span>
          </div>
          <dl
            class="grid grid-cols-1 gap-x-6 gap-y-2 border-t border-base-content/8 pt-3 text-[12px] sm:grid-cols-2 lg:grid-cols-3"
          >
            <div>
              <dt class="font-medium text-base-content/85">Input</dt>
              <dd class="mt-0.5 text-[11px] text-base-content/60">
                {USAGE_FIELD_META.inputTokens.definition}
              </dd>
            </div>
            <div>
              <dt class="font-medium text-base-content/85">Output</dt>
              <dd class="mt-0.5 text-[11px] text-base-content/60">
                {USAGE_FIELD_META.outputTokens.definition}
              </dd>
            </div>
            <div>
              <dt class="font-medium text-base-content/85">Cache read</dt>
              <dd class="mt-0.5 text-[11px] text-base-content/60">
                {USAGE_FIELD_META.cachedReadTokens.definition}
              </dd>
            </div>
            <div>
              <dt class="font-medium text-base-content/85">Cache create / write</dt>
              <dd class="mt-0.5 text-[11px] text-base-content/60">
                {USAGE_FIELD_META.cacheCreationTokens.definition}
              </dd>
            </div>
            <div>
              <dt class="font-medium text-base-content/85">Reasoning / Thought</dt>
              <dd class="mt-0.5 text-[11px] text-base-content/60">
                {USAGE_FIELD_META.reasoningTokens.definition}
              </dd>
            </div>
            <div>
              <dt class="font-medium text-base-content/85">Total</dt>
              <dd class="mt-0.5 text-[11px] text-base-content/60">
                {USAGE_FIELD_META.totalTokens.definition}
              </dd>
            </div>
            <div>
              <dt class="font-medium text-base-content/85">Session context</dt>
              <dd class="mt-0.5 text-[11px] text-base-content/60">
                {USAGE_CONCEPT_DEFINITIONS.sessionContext}
              </dd>
            </div>
            <div class="sm:col-span-2">
              <dt class="font-medium text-base-content/85">Account quota</dt>
              <dd class="mt-0.5 text-[11px] text-base-content/60">
                {USAGE_CONCEPT_DEFINITIONS.accountQuota}
              </dd>
            </div>
          </dl>
        </section>
      {/if}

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
          {@const bars = buildDetailedUsageChartBars(panel.series)}
          {@const maxValue = Math.max(1, ...bars.map((bar) => bar.value))}
          {@const legendKinds = presentSegmentKinds(bars)}
          {@const latest = latestUsage(panel)}
          {@const aggregated = aggregateUsageSeries(panel.series)}
          {@const summaryMode = getSummaryMode(panel.providerProfileId)}
          {@const activeIdx = getActiveBarIndex(panel.providerProfileId)}
          {@const activeBar = activeIdx !== null ? (bars[activeIdx] ?? null) : null}
          {@const quotaAvailable = panel.quota.status === 'available'}
          {@const quotaRings = hasQuotaRings(panel)}
          {@const quotaMeta = hasQuotaMetadata(panel)}

          <section
            class="floating-panel space-y-5 rounded-2xl border border-base-content/10 bg-base-200/80 p-5"
          >
            <!-- Profile Header -->
            <div class="flex flex-wrap items-start justify-between gap-3">
              <div class="min-w-0">
                <div class="flex flex-wrap items-center gap-2">
                  <h3 class="text-[14px] font-semibold text-base-content">{panel.name}</h3>
                  {#if quotaAvailable && panel.quota.subscriptionTier}
                    <Badge tone="neutral">{panel.quota.subscriptionTier}</Badge>
                  {/if}
                </div>
                <p class="mt-0.5 font-mono text-[11px] text-base-content/50">{panel.driverId}</p>
              </div>
              <p class="font-mono text-[11px] tabular-nums text-base-content/55">
                {panel.series.length}
                {panel.series.length === 1 ? 'reported turn' : 'reported turns'}
              </p>
            </div>

            <!-- Account Quota (prominently at top when available) -->
            {#if quotaAvailable}
              <div class="space-y-3 border-t border-base-content/8 pt-4">
                <div class="flex items-center gap-1.5">
                  <span
                    class="text-[11px] font-medium tracking-wide text-base-content/55 uppercase"
                  >
                    Account quota
                  </span>
                  {@render infoTip(
                    `${panel.providerProfileId}:quota`,
                    'Account quota',
                    USAGE_CONCEPT_DEFINITIONS.accountQuota,
                  )}
                </div>

                {#if quotaRings}
                  <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                    {#if panel.quota.creditUsagePercent !== undefined}
                      {@const creditRemaining = getCreditRemainingPercent(
                        panel.quota.creditUsagePercent,
                      )}
                      <div
                        class="flex items-center gap-3 rounded-xl border border-base-content/8 bg-base-100/60 px-3.5 py-2.5"
                      >
                        <UsageRing
                          percent={creditRemaining}
                          size={44}
                          label="Credits: {Math.round(creditRemaining)}% remaining"
                        />
                        <div class="min-w-0 flex-1">
                          <div class="truncate text-[12px] font-medium text-base-content">
                            Credits
                          </div>
                          <div class="font-mono text-[11px] tabular-nums text-base-content/75">
                            {Math.round(creditRemaining)}% remaining
                          </div>
                          <div class="font-mono text-[10px] tabular-nums text-base-content/50">
                            {formatCreditUsagePercent(panel.quota.creditUsagePercent)} used
                          </div>
                        </div>
                      </div>
                    {/if}

                    {#if panel.quota.buckets}
                      {#each panel.quota.buckets as bucket (bucket.id)}
                        {@const remainingPct = getBucketRemainingPercent(bucket)}
                        {@const countdown = bucket.resetAt
                          ? formatRelativeResetCountdown(bucket.resetAt)
                          : null}
                        <div
                          class="flex items-center gap-3 rounded-xl border border-base-content/8 bg-base-100/60 px-3.5 py-2.5"
                        >
                          {#if remainingPct !== null}
                            <UsageRing
                              percent={remainingPct}
                              size={44}
                              label="{bucket.label ?? bucket.id}: {Math.round(
                                remainingPct,
                              )}% remaining"
                            />
                          {/if}
                          <div class="min-w-0 flex-1">
                            <div class="truncate text-[12px] font-medium text-base-content">
                              {bucket.label ?? bucket.id}
                            </div>
                            <div class="font-mono text-[11px] tabular-nums text-base-content/75">
                              {#if remainingPct !== null}
                                {Math.round(remainingPct)}% remaining
                                {#if bucket.remaining !== undefined && bucket.limit !== undefined}
                                  <span class="text-base-content/45">
                                    ({formatTokenCount(bucket.remaining)}/{formatTokenCount(
                                      bucket.limit,
                                    )})
                                  </span>
                                {/if}
                              {:else}
                                {bucketRawLabel(bucket)}
                              {/if}
                            </div>
                            {#if bucket.resetAt}
                              <div
                                class="mt-0.5 truncate font-mono text-[10px] tabular-nums text-base-content/50"
                              >
                                Resets {formatQuotaResetAt(bucket.resetAt)}{#if countdown}
                                  · {countdown}
                                {/if}
                              </div>
                            {/if}
                          </div>
                        </div>
                      {/each}
                    {/if}
                  </div>
                {/if}

                {#if quotaMeta}
                  <dl
                    class="flex flex-wrap gap-x-6 gap-y-2 rounded-xl border border-base-content/8 bg-base-100/40 px-3.5 py-2.5"
                  >
                    {#if panel.quota.subscriptionTier}
                      <div>
                        <dt class="text-[10px] text-base-content/50">Tier</dt>
                        <dd class="text-[12px] font-medium text-base-content/85">
                          {panel.quota.subscriptionTier}
                        </dd>
                      </div>
                    {/if}
                    {#if panel.quota.prepaidBalance !== undefined}
                      <div>
                        <dt class="text-[10px] text-base-content/50">Prepaid balance</dt>
                        <dd class="font-mono text-[12px] tabular-nums text-base-content/85">
                          {panel.quota.prepaidBalance}
                        </dd>
                      </div>
                    {/if}
                    {#if panel.quota.currentPeriod}
                      <div>
                        <dt class="text-[10px] text-base-content/50">Period</dt>
                        <dd class="text-[12px] text-base-content/85">
                          {panel.quota.currentPeriod}
                        </dd>
                      </div>
                    {/if}
                    {#if panel.quota.resetAt}
                      {@const resetCountdown = formatRelativeResetCountdown(panel.quota.resetAt)}
                      <div>
                        <dt class="text-[10px] text-base-content/50">Resets</dt>
                        <dd class="font-mono text-[12px] tabular-nums text-base-content/85">
                          {formatQuotaResetAt(panel.quota.resetAt)}
                          {#if resetCountdown}
                            <span class="text-base-content/50">({resetCountdown})</span>
                          {/if}
                        </dd>
                      </div>
                    {/if}
                    {#if panel.quota.payAsYouGo}
                      <div>
                        <dt class="text-[10px] text-base-content/50">Pay as you go</dt>
                        <dd class="font-mono text-[12px] tabular-nums text-base-content/85">
                          {formatPayAsYouGo(panel.quota.payAsYouGo) || '—'}
                        </dd>
                      </div>
                    {/if}
                    {#if panel.quota.onDemandEnabled !== undefined}
                      <div>
                        <dt class="text-[10px] text-base-content/50">On demand</dt>
                        <dd class="text-[12px] text-base-content/85">
                          {panel.quota.onDemandEnabled ? 'On' : 'Off'}
                        </dd>
                      </div>
                    {/if}
                  </dl>
                {/if}
              </div>
            {/if}

            <!-- Session Context (with visual fill meter) -->
            <div
              class="grid grid-cols-1 gap-4 border-t border-base-content/8 pt-4 {quotaAvailable
                ? ''
                : 'md:grid-cols-2'}"
            >
              <div class="space-y-2">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <div class="flex items-center gap-1.5">
                    <span
                      class="text-[11px] font-medium tracking-wide text-base-content/55 uppercase"
                    >
                      Session context
                    </span>
                    {@render infoTip(
                      `${panel.providerProfileId}:context`,
                      'Session context',
                      USAGE_CONCEPT_DEFINITIONS.sessionContext,
                    )}
                  </div>
                  {#if panel.latestContext}
                    {@const updatedAgo = formatRelativeTimeAgo(panel.latestContext.updatedAt)}
                    {#if updatedAgo}
                      <span class="font-mono text-[10px] tabular-nums text-base-content/45">
                        Updated {updatedAgo}
                      </span>
                    {/if}
                  {/if}
                </div>

                {#if panel.latestContext}
                  {@const fillPct = getContextFillPercent(
                    panel.latestContext.used,
                    panel.latestContext.size,
                  )}
                  <div class="space-y-1.5">
                    <div class="flex flex-wrap items-baseline justify-between gap-2">
                      <span class="font-mono text-[12px] tabular-nums text-base-content/85">
                        {formatTokenCount(panel.latestContext.used)}
                        <span class="text-base-content/40">/</span>
                        {formatTokenCount(panel.latestContext.size)}
                        <span class="text-[11px] text-base-content/50">tokens</span>
                      </span>
                      <div class="flex items-center gap-2.5">
                        <span
                          class="font-mono text-[11px] font-medium tabular-nums {contextTextClass(
                            fillPct,
                          )}"
                        >
                          {formatFillPercent(fillPct)} filled
                        </span>
                        {#if panel.latestContext.cost}
                          <span class="font-mono text-[11px] tabular-nums text-base-content/55">
                            {panel.latestContext.cost.amount}
                            {panel.latestContext.cost.currency}
                          </span>
                        {/if}
                      </div>
                    </div>
                    <div
                      class="h-2 w-full overflow-hidden rounded-full bg-base-content/10"
                      role="progressbar"
                      aria-label="{panel.name} session context fill"
                      aria-valuenow={Math.round(fillPct)}
                      aria-valuemin={0}
                      aria-valuemax={100}
                    >
                      <div
                        class="h-full rounded-full transition-[width] duration-300 ease-out motion-reduce:transition-none {contextBarClass(
                          fillPct,
                        )}"
                        style="width: {fillPct > 0 ? Math.max(1.5, fillPct) : 0}%"
                      ></div>
                    </div>
                    <p class="text-[11px] text-base-content/45">
                      Latest session window fill (not account quota).
                    </p>
                  </div>
                {:else}
                  <p class="text-[12px] text-base-content/45">No session context reported yet.</p>
                {/if}
              </div>

              {#if !quotaAvailable}
                <div class="space-y-1.5 md:border-l md:border-base-content/8 md:pl-4">
                  <div class="flex items-center gap-1.5">
                    <span
                      class="text-[11px] font-medium tracking-wide text-base-content/55 uppercase"
                    >
                      Account quota
                    </span>
                    {@render infoTip(
                      `${panel.providerProfileId}:quota-unavail`,
                      'Account quota',
                      USAGE_CONCEPT_DEFINITIONS.accountQuota,
                    )}
                  </div>
                  <p class="text-[12px] text-base-content/45">Not reported by this provider.</p>
                </div>
              {/if}
            </div>

            <!-- Turn Tokens Chart & Breakdown -->
            <div class="space-y-4 border-t border-base-content/8 pt-4">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex items-center gap-2">
                  <span
                    class="text-[11px] font-medium tracking-wide text-base-content/55 uppercase"
                  >
                    Turn tokens
                  </span>
                  {#if bars.length > 0}
                    <span class="font-mono text-[10px] tabular-nums text-base-content/45">
                      Peak {formatCompactTokenCount(maxValue)}
                    </span>
                  {/if}
                </div>

                {#if legendKinds.length > 0}
                  <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
                    {#each legendKinds as kind (kind)}
                      <span
                        class="inline-flex items-center gap-1.5 text-[11px] text-base-content/60"
                      >
                        <span class="h-2 w-2 rounded-xs {segmentColorClass[kind]}"></span>
                        {USAGE_SEGMENT_LABELS[kind]}
                      </span>
                    {/each}
                  </div>
                {/if}
              </div>

              {#if bars.length === 0}
                <p class="text-[12px] text-base-content/50">No reported turn usage yet.</p>
              {:else}
                {@const firstBar = bars[0]}
                {@const lastBar = bars.at(-1)}
                <div
                  class="relative pt-2"
                  role="group"
                  aria-label="{panel.name} turn token chart"
                  onmouseleave={() => setActiveBar(panel.providerProfileId, null)}
                  onfocusout={(e) => handleChartFocusOut(panel.providerProfileId, e)}
                >
                  <!-- Subtle horizontal gridlines -->
                  <div
                    class="pointer-events-none absolute inset-x-0 top-2 bottom-6 flex flex-col justify-between"
                    aria-hidden="true"
                  >
                    <div class="border-t border-dashed border-base-content/8"></div>
                    <div class="border-t border-dashed border-base-content/6"></div>
                    <div class="border-t border-base-content/10"></div>
                  </div>

                  <!-- Floating hover/focus tooltip (edge-clamped) -->
                  {#if activeBar && activeIdx !== null}
                    {@const tooltipFields = formatTurnUsageFields(activeBar.usage)}
                    <div
                      role="tooltip"
                      class="pointer-events-none absolute bottom-full z-20 mb-2 w-64 max-w-[calc(100vw-4rem)] rounded-xl border border-base-content/12 bg-base-100 p-3 shadow-lg"
                      style={tooltipPositionStyle(activeIdx, bars.length)}
                    >
                      <div class="flex items-center justify-between gap-2">
                        <span class="font-mono text-[11px] tabular-nums text-base-content/75">
                          {formatChartTimestamp(activeBar.recordedAt)}
                        </span>
                        <Badge tone={activeBar.source === 'code_session' ? 'accent' : 'neutral'}>
                          {sourceLabel(activeBar.source)}
                        </Badge>
                      </div>
                      <div class="mt-1.5 border-b border-base-content/8 pb-1.5">
                        <span
                          class="font-mono text-[13px] font-semibold tabular-nums text-base-content"
                        >
                          {formatTokenCount(activeBar.value)}
                        </span>
                        <span class="ml-1 text-[11px] text-base-content/55">
                          {activeBar.label}
                        </span>
                      </div>
                      <dl class="mt-2 grid grid-cols-2 gap-x-3 gap-y-1">
                        {#each tooltipFields as field (field.key)}
                          <div class="min-w-0">
                            <dt class="truncate text-[10px] text-base-content/50">{field.label}</dt>
                            <dd class="font-mono text-[11px] tabular-nums text-base-content/85">
                              {field.value}
                            </dd>
                          </div>
                        {/each}
                      </dl>
                    </div>
                  {/if}

                  <!-- Interactive Bars -->
                  <div class="relative flex h-32 items-end gap-1">
                    {#each bars as bar, idx (bar.messageId)}
                      {@const heightPct = Math.max(6, (bar.value / maxValue) * 100)}
                      {@const isActive = activeIdx === idx}
                      {@const isDimmed = activeIdx !== null && activeIdx !== idx}
                      <button
                        type="button"
                        class="group relative flex h-full min-w-0 flex-1 items-end focus:outline-none"
                        aria-label="{formatChartTimestamp(bar.recordedAt)}, {sourceLabel(
                          bar.source,
                        )}: {formatTokenCount(bar.value)} {bar.label}"
                        onmouseenter={() => setActiveBar(panel.providerProfileId, idx)}
                        onfocus={() => setActiveBar(panel.providerProfileId, idx)}
                        onkeydown={(e) => {
                          if (e.key === 'Escape') setActiveBar(panel.providerProfileId, null);
                        }}
                      >
                        <span
                          class="flex w-full flex-col-reverse overflow-hidden rounded-t-sm transition-opacity duration-150 ease-out motion-reduce:transition-none {isDimmed
                            ? 'opacity-35'
                            : 'opacity-100'} {isActive
                            ? 'ring-1 ring-base-content/30'
                            : 'group-focus-visible:ring-2 group-focus-visible:ring-primary/70'}"
                          style="height: {heightPct}%"
                        >
                          {#if bar.segments.length > 0}
                            {#each bar.segments as seg (seg.kind)}
                              <span
                                class="w-full {segmentColorClass[seg.kind]}"
                                style="height: {(seg.fraction * 100).toFixed(2)}%"
                              ></span>
                            {/each}
                          {:else}
                            <span class="h-full w-full bg-primary/75"></span>
                          {/if}
                        </span>
                      </button>
                    {/each}
                  </div>

                  <!-- Baseline axis timestamps -->
                  <div
                    class="mt-1.5 flex items-center justify-between font-mono text-[10px] tabular-nums text-base-content/45"
                  >
                    {#if firstBar}
                      <span>{formatChartTimestamp(firstBar.recordedAt)}</span>
                    {/if}
                    {#if lastBar && bars.length > 1}
                      <span>{formatChartTimestamp(lastBar.recordedAt)}</span>
                    {/if}
                  </div>
                </div>
              {/if}

              <!-- Summary Breakdown: All reported (N) vs Latest turn -->
              {#if panel.series.length > 0}
                <div class="space-y-3 border-t border-base-content/8 pt-3.5">
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <span class="text-[11px] font-medium text-base-content/55">
                      {summaryMode === 'all'
                        ? `Sum across ${panel.series.length} reported ${panel.series.length === 1 ? 'turn' : 'turns'}`
                        : 'Most recent reported turn'}
                    </span>
                    <div
                      class="inline-flex rounded-lg border border-base-content/8 bg-base-300/60 p-0.5"
                      role="group"
                      aria-label="Metrics summary scope"
                    >
                      <button
                        type="button"
                        aria-pressed={summaryMode === 'all'}
                        class="rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60 {summaryMode ===
                        'all'
                          ? 'bg-base-100 text-base-content shadow-xs'
                          : 'text-base-content/55 hover:text-base-content/80'}"
                        onclick={() => setSummaryMode(panel.providerProfileId, 'all')}
                      >
                        All reported ({panel.series.length})
                      </button>
                      <button
                        type="button"
                        aria-pressed={summaryMode === 'latest'}
                        class="rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60 {summaryMode ===
                        'latest'
                          ? 'bg-base-100 text-base-content shadow-xs'
                          : 'text-base-content/55 hover:text-base-content/80'}"
                        onclick={() => setSummaryMode(panel.providerProfileId, 'latest')}
                      >
                        Latest turn
                      </button>
                    </div>
                  </div>

                  {#if summaryMode === 'all'}
                    <dl class="grid grid-cols-2 gap-x-4 gap-y-2.5 sm:grid-cols-3 md:grid-cols-4">
                      {#each aggregated as field, idx (field.key)}
                        <div>
                          <dt class="flex items-center gap-1 text-[11px] text-base-content/55">
                            <span>{field.label}</span>
                            {@render infoTip(
                              `${panel.providerProfileId}:all:${field.key}`,
                              field.label,
                              field.definition,
                              infoPopoverAlignClass(idx),
                            )}
                          </dt>
                          <dd
                            class="mt-0.5 font-mono text-[13px] font-medium tabular-nums text-base-content/90"
                          >
                            {field.value}
                          </dd>
                          {#if field.reportedCount < field.totalTurns}
                            <p class="font-mono text-[10px] tabular-nums text-base-content/45">
                              {field.reportedCount}/{field.totalTurns} turns
                            </p>
                          {/if}
                        </div>
                      {/each}
                    </dl>
                  {:else if latest}
                    {@const latestFields = formatTurnUsageFields(latest)}
                    <dl class="grid grid-cols-2 gap-x-4 gap-y-2.5 sm:grid-cols-3 md:grid-cols-4">
                      {#each latestFields as field, idx (field.key)}
                        <div>
                          <dt class="flex items-center gap-1 text-[11px] text-base-content/55">
                            <span>{field.label}</span>
                            {@render infoTip(
                              `${panel.providerProfileId}:latest:${field.key}`,
                              field.label,
                              field.definition,
                              infoPopoverAlignClass(idx),
                            )}
                          </dt>
                          <dd
                            class="mt-0.5 font-mono text-[13px] font-medium tabular-nums text-base-content/90"
                          >
                            {field.value}
                          </dd>
                        </div>
                      {/each}
                    </dl>
                  {/if}
                </div>
              {/if}
            </div>
          </section>
        {/each}
      {/if}
    </div>
  </div>
</div>
