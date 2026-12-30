<script lang="ts">
  import { onMount } from 'svelte';
  import type { AgentRun, CodeSessionSummary } from '@singularity/contracts';
  import { AlertCircle, ChevronRight, Plug, RefreshCw, Search, Settings, X } from '@lucide/svelte';
  import {
    computeHarnessesRailBadge,
    extractDistinctHarnesses,
    filterAndSortHarnessSessions,
    formatRelativeTimestamp,
    formatRunDuration,
    getAgentWorkingDir,
    getAutonomyPolicyLabel,
    getHarnessName,
    resolveHarnessAgentStatus,
    type HarnessStatusFilter,
    type HarnessTab,
  } from '$lib/harnesses-view';
  import { approvalsStore } from '$lib/stores/approvals.svelte';
  import { codeSessionsStore } from '$lib/stores/code-sessions.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import { deriveCodeSessionWorkingStatus } from '$lib/working-status';
  import Badge from '$lib/components/ui/Badge.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import WorkingIndicator from '$lib/components/ui/WorkingIndicator.svelte';

  let tab = $state<HarnessTab>('active');
  let query = $state('');
  let harnessFilter = $state('all');
  let providerFilter = $state('all');
  let statusFilter = $state<HarnessStatusFilter>('all');
  let nowMs = $state(Date.now());
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- non-reactive deduplication set for cold-load run hydration
  const hydratedRunSessionIds = new Set<string>();

  $effect(() => {
    for (const session of codeSessionsStore.activeHarnessSessions) {
      if (session.runtimeState === 'idle') continue;
      if (codeSessionsStore.runsBySession[session.id] !== undefined) continue;
      if (hydratedRunSessionIds.has(session.id)) continue;
      hydratedRunSessionIds.add(session.id);
      void codeSessionsStore.loadRuns(session.id).catch(() => {});
    }
  });

  onMount(() => {
    void codeSessionsStore.refreshHarnessSessions();
    const timer = setInterval(() => {
      nowMs = Date.now();
    }, 15_000);
    return () => {
      clearInterval(timer);
      hydratedRunSessionIds.clear();
    };
  });

  let providerNameById = $derived(
    new Map(workspaceStore.profiles.map((profile) => [profile.id, profile.name])),
  );

  let pendingApprovalCountBySession = $derived.by(() => {
    if (!approvalsStore.hydrated) return undefined;
    const counts: Record<string, number> = {};
    for (const session of codeSessionsStore.activeHarnessSessions) {
      counts[session.id] = approvalsStore.pendingForCodeSession(session.id).length;
    }
    return counts;
  });

  let latestRunBySession = $derived.by(() => {
    const map: Record<string, AgentRun | undefined> = {};
    for (const session of codeSessionsStore.harnessSessions) {
      map[session.id] = codeSessionsStore.runsBySession[session.id]?.[0];
    }
    return map;
  });

  let distinctHarnesses = $derived(extractDistinctHarnesses(codeSessionsStore.sessions));

  let providerOptions = $derived.by(() => {
    const entries: Array<{ id: string; label: string }> = workspaceStore.profiles.map((p) => ({
      id: p.id,
      label: p.name,
    }));
    for (const session of codeSessionsStore.harnessSessions) {
      if (!entries.some((e) => e.id === session.providerProfileId)) {
        entries.push({ id: session.providerProfileId, label: session.providerProfileId });
      }
    }
    return entries;
  });

  let railBadge = $derived(
    computeHarnessesRailBadge(codeSessionsStore.sessions, pendingApprovalCountBySession),
  );

  let totalHarnessCount = $derived(codeSessionsStore.harnessSessions.length);
  let activeCount = $derived(codeSessionsStore.activeHarnessSessions.length);
  let archivedCount = $derived(codeSessionsStore.archivedHarnessSessions.length);

  let filteredSessions = $derived(
    filterAndSortHarnessSessions({
      sessions: codeSessionsStore.sessions,
      filters: {
        tab,
        query,
        harnessName: harnessFilter,
        providerProfileId: providerFilter,
        status: tab === 'archived' ? 'all' : statusFilter,
      },
      pendingApprovalCountBySession,
      latestRunBySession,
      providerNameById,
    }),
  );

  let hasActiveFilters = $derived(
    query.trim().length > 0 ||
      harnessFilter !== 'all' ||
      providerFilter !== 'all' ||
      (tab === 'active' && statusFilter !== 'all'),
  );

  function clearFilters(): void {
    query = '';
    harnessFilter = 'all';
    providerFilter = 'all';
    statusFilter = 'all';
  }

  function pendingCountFor(session: CodeSessionSummary): number {
    if (session.status === 'archived') return 0;
    const live = pendingApprovalCountBySession?.[session.id];
    return live !== undefined ? live : (session.pendingApprovalCount ?? 0);
  }

  function rowWorkingStatus(session: CodeSessionSummary, pendingCount: number) {
    return deriveCodeSessionWorkingStatus({
      session,
      streaming: codeSessionsStore.streamingBySession[session.id] ?? null,
      messages: codeSessionsStore.messagesBySession[session.id],
      pendingApprovalCount: pendingCount,
    });
  }

  function timingMetaFor(session: CodeSessionSummary): string {
    const latestRun = latestRunBySession[session.id];
    if (
      session.status === 'active' &&
      (session.runtimeState === 'running' || session.runtimeState === 'waiting_approval') &&
      latestRun &&
      (latestRun.status === 'running' || latestRun.status === 'waiting_approval')
    ) {
      const elapsed = Math.max(
        latestRun.durationMs,
        Math.max(0, nowMs - Date.parse(latestRun.startedAt)),
      );
      return formatRunDuration(elapsed);
    }
    return formatRelativeTimestamp(session.updatedAt, nowMs);
  }

  async function handleOpenAgent(session: CodeSessionSummary): Promise<void> {
    uiStore.selectHarnessAgent(session.id);
    await codeSessionsStore.openSession(session.id).catch(() => {});
  }
</script>

<div class="flex h-full min-h-0 min-w-0 flex-col" data-testid="harnesses-view">
  <header
    class="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-3 px-6 pt-16 pb-3"
  >
    <div class="flex min-w-0 flex-wrap items-center gap-2.5">
      <h2 class="shrink-0 text-[18px] font-semibold tracking-tight">Harnesses</h2>
      <span class="font-mono-tabular shrink-0 text-[12px] text-base-content/45">
        {activeCount} active
      </span>
      {#if railBadge.waitingApprovalCount > 0}
        <span
          class="font-mono-tabular inline-flex shrink-0 items-center gap-1.5 rounded-full border border-warning/25 bg-warning/12 px-2 py-0.5 text-[11px] font-medium text-warning"
        >
          <WorkingIndicator phase="waiting_approval" variant="dot" size="xs" />
          <span>{railBadge.pendingApprovalCount} waiting for Approval</span>
        </span>
      {/if}
      {#if railBadge.runningCount > 0}
        <span
          class="font-mono-tabular inline-flex shrink-0 items-center gap-1.5 rounded-full border border-primary/20 bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary"
        >
          <WorkingIndicator phase="working" variant="dot" size="xs" />
          <span>{railBadge.runningCount} running</span>
        </span>
      {/if}
    </div>

    <div class="flex shrink-0 items-center gap-2">
      <div
        role="tablist"
        aria-label="Harness Agent lifecycle"
        class="flex shrink-0 items-center gap-0.5 rounded-full border border-base-content/8 bg-base-200/90 p-1 text-[12px]"
      >
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'active'}
          onclick={() => (tab = 'active')}
          class="rounded-full px-3 py-1 font-medium transition-colors duration-150 ease-out focus-visible:outline-2 focus-visible:outline-primary {tab ===
          'active'
            ? 'bg-base-300/90 text-base-content'
            : 'text-base-content/55 hover:text-base-content'}"
        >
          Active ({activeCount})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'archived'}
          onclick={() => (tab = 'archived')}
          class="rounded-full px-3 py-1 font-medium transition-colors duration-150 ease-out focus-visible:outline-2 focus-visible:outline-primary {tab ===
          'archived'
            ? 'bg-base-300/90 text-base-content'
            : 'text-base-content/55 hover:text-base-content'}"
        >
          Archived ({archivedCount})
        </button>
      </div>

      <button
        type="button"
        disabled={codeSessionsStore.loadingHarnesses}
        onclick={() => void codeSessionsStore.refreshHarnessSessions()}
        class="flex h-8 w-8 items-center justify-center rounded-full border border-base-content/8 bg-base-200/90 text-base-content/60 transition-colors duration-150 ease-out hover:bg-base-300/70 hover:text-base-content focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-45"
        title="Refresh Harness Agents"
        aria-label="Refresh Harness Agents"
      >
        <RefreshCw
          class="h-3.5 w-3.5 {codeSessionsStore.loadingHarnesses
            ? 'animate-spin motion-reduce:animate-none'
            : ''}"
        />
      </button>
    </div>
  </header>

  {#if totalHarnessCount > 0}
    <div class="shrink-0 px-6 pb-3">
      <div class="mx-auto flex max-w-4xl flex-col gap-2">
        <div class="relative w-full">
          <Search
            class="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-base-content/40"
          />
          <input
            type="search"
            bind:value={query}
            placeholder="Search Agents, directories, or Harnesses..."
            aria-label="Search Harness Agents"
            class="input input-sm h-8 w-full rounded-xl border border-base-content/10 bg-base-200/85 pr-7 pl-8 text-[12.5px] focus:outline-2 focus:outline-primary"
          />
          {#if query}
            <button
              type="button"
              onclick={() => (query = '')}
              class="absolute top-1/2 right-2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded-md text-base-content/45 hover:text-base-content"
              aria-label="Clear search"
            >
              <X class="h-3 w-3" />
            </button>
          {/if}
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <select
            bind:value={harnessFilter}
            aria-label="Filter by Harness"
            class="select select-sm h-8 w-auto min-w-[132px] rounded-xl border border-base-content/10 bg-base-200/85 text-[12px]"
          >
            <option value="all">All Harnesses</option>
            {#each distinctHarnesses as harnessName (harnessName)}
              <option value={harnessName}>{harnessName}</option>
            {/each}
          </select>

          <select
            bind:value={providerFilter}
            aria-label="Filter by Provider Profile"
            class="select select-sm h-8 w-auto min-w-[136px] rounded-xl border border-base-content/10 bg-base-200/85 text-[12px]"
          >
            <option value="all">All Providers</option>
            {#each providerOptions as opt (opt.id)}
              <option value={opt.id}>{opt.label}</option>
            {/each}
          </select>

          {#if tab === 'active'}
            <select
              bind:value={statusFilter}
              aria-label="Filter by Status"
              class="select select-sm h-8 w-auto min-w-[144px] rounded-xl border border-base-content/10 bg-base-200/85 text-[12px]"
            >
              <option value="all">All Statuses</option>
              <option value="running">Running</option>
              <option value="waiting_approval">Waiting for Approval</option>
              <option value="idle">Idle</option>
              <option value="error">Error</option>
            </select>
          {/if}

          {#if hasActiveFilters}
            <Button variant="ghost" size="xs" onclick={clearFilters}>Clear filters</Button>
          {/if}
        </div>
      </div>
    </div>
  {/if}

  <div class="min-h-0 flex-1 overflow-y-auto px-6 py-2 pb-10">
    <div class="mx-auto max-w-4xl space-y-3">
      {#if codeSessionsStore.harnessesError}
        <div
          role="alert"
          class="flex items-center justify-between gap-3 rounded-2xl border border-error/25 bg-error/10 px-4 py-3 text-[12.5px] text-error"
        >
          <div class="flex min-w-0 items-center gap-2">
            <AlertCircle class="h-4 w-4 shrink-0" />
            <span class="truncate">{codeSessionsStore.harnessesError}</span>
          </div>
          <Button
            variant="secondary"
            size="xs"
            onclick={() => void codeSessionsStore.refreshHarnessSessions()}
          >
            Retry
          </Button>
        </div>
      {/if}

      {#if (codeSessionsStore.loadingHarnesses || codeSessionsStore.loading) && totalHarnessCount === 0}
        <div
          aria-busy="true"
          aria-label="Loading Harness Agents"
          class="floating-panel divide-y divide-base-content/6 overflow-hidden rounded-2xl border border-base-content/8 bg-base-200/80"
        >
          {#each [0, 1, 2] as idx (idx)}
            <div class="space-y-2.5 px-4 py-3.5">
              <div class="flex items-center justify-between gap-4">
                <div
                  class="h-4 w-56 animate-pulse rounded-md bg-base-300/70 motion-reduce:animate-none"
                ></div>
                <div
                  class="h-3.5 w-36 animate-pulse rounded-md bg-base-300/55 motion-reduce:animate-none"
                ></div>
              </div>
              <div class="flex items-center justify-between gap-4 pl-5">
                <div
                  class="h-3 w-72 animate-pulse rounded-md bg-base-300/45 motion-reduce:animate-none"
                ></div>
                <div
                  class="h-4 w-20 animate-pulse rounded-full bg-base-300/55 motion-reduce:animate-none"
                ></div>
              </div>
            </div>
          {/each}
        </div>
      {:else if totalHarnessCount === 0}
        <div
          class="floating-panel flex flex-col items-center justify-center rounded-2xl border border-base-content/8 bg-base-200/85 px-6 py-14 text-center"
        >
          <div
            class="flex h-11 w-11 items-center justify-center rounded-2xl border border-base-content/8 bg-base-100 text-base-content/55"
          >
            <Plug class="h-5 w-5" />
          </div>
          <p class="mt-3.5 text-[14px] font-semibold text-base-content">No Harness Agents yet</p>
          <p class="mt-1.5 max-w-md text-[12.5px] leading-relaxed text-base-content/55">
            Connect an external Harness such as Claude Desktop, Claude Code, Cursor, or Codex via
            <code class="font-mono-tabular rounded bg-base-300/70 px-1.5 py-0.5 text-[11.5px]">
              singularity stdio
            </code>
            or
            <code class="font-mono-tabular rounded bg-base-300/70 px-1.5 py-0.5 text-[11.5px]">
              /mcp
            </code>. Spawned Agents appear here for live inspection, Approval decisions, and
            steering.
          </p>
          <div class="mt-5">
            <Button
              variant="primary"
              size="sm"
              onclick={() => uiStore.openSettingsSection('mcp')}
              data-testid="harnesses-open-mcp-settings"
            >
              <Settings class="h-3.5 w-3.5" />
              Open Settings → MCP
            </Button>
          </div>
        </div>
      {:else if filteredSessions.length === 0}
        <div
          class="floating-panel flex flex-col items-center justify-center rounded-2xl border border-base-content/8 bg-base-200/85 px-6 py-12 text-center"
        >
          {#if hasActiveFilters}
            <p class="text-[13.5px] font-medium text-base-content">
              No Harness Agents match the current filters
            </p>
            <p class="mt-1 text-[12px] text-base-content/55">
              Adjust your search query or filter selections to see other Agents.
            </p>
            <div class="mt-4">
              <Button variant="secondary" size="sm" onclick={clearFilters}>Clear filters</Button>
            </div>
          {:else if tab === 'active'}
            <p class="text-[13.5px] font-medium text-base-content">No active Harness Agents</p>
            <p class="mt-1 text-[12px] text-base-content/55">
              {archivedCount > 0
                ? `${archivedCount} archived Harness ${archivedCount === 1 ? 'Agent is' : 'Agents are'} available in the Archived tab.`
                : 'New Agents started by external Harnesses will appear here live.'}
            </p>
            {#if archivedCount > 0}
              <div class="mt-4">
                <Button variant="secondary" size="sm" onclick={() => (tab = 'archived')}>
                  View Archived ({archivedCount})
                </Button>
              </div>
            {/if}
          {:else}
            <p class="text-[13.5px] font-medium text-base-content">No archived Harness Agents</p>
            <p class="mt-1 text-[12px] text-base-content/55">
              Archived Harness Agents will appear here for read-only review or reopening.
            </p>
          {/if}
        </div>
      {:else}
        <div
          class="floating-panel divide-y divide-base-content/6 overflow-hidden rounded-2xl border border-base-content/8 bg-base-200/85"
          data-testid="harnesses-list"
        >
          {#each filteredSessions as session (session.id)}
            {@const pendingCount = pendingCountFor(session)}
            {@const latestRun = latestRunBySession[session.id]}
            {@const effectiveStatus = resolveHarnessAgentStatus(session, pendingCount, latestRun)}
            {@const workingDir = getAgentWorkingDir(session)}
            {@const harnessName = getHarnessName(session)}
            {@const providerLabel =
              providerNameById.get(session.providerProfileId) ?? session.providerProfileId}
            {@const policyLabel = getAutonomyPolicyLabel(session.autonomyPolicy)}
            {@const timingMeta = timingMetaFor(session)}
            <button
              type="button"
              onclick={() => void handleOpenAgent(session)}
              data-testid="harness-agent-row-{session.id}"
              class="group flex w-full flex-col gap-1.5 px-4 py-3 text-left transition-colors duration-150 ease-out hover:bg-base-300/45 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-primary"
            >
              <div class="flex min-w-0 items-center justify-between gap-3">
                <div class="flex min-w-0 flex-1 items-center gap-2">
                  <WorkingIndicator
                    status={rowWorkingStatus(session, pendingCount)}
                    variant="dot"
                    size="sm"
                  />
                  <span
                    class="min-w-0 flex-1 truncate text-[13.5px] font-medium text-base-content"
                    title={session.title}
                  >
                    {session.title}
                  </span>
                </div>

                <div class="flex shrink-0 items-center gap-2.5">
                  {#if effectiveStatus === 'waiting_approval'}
                    <Badge tone="warn">
                      Waiting for Approval ({Math.max(1, pendingCount)})
                    </Badge>
                  {:else if effectiveStatus === 'running'}
                    <Badge tone="accent">Running</Badge>
                  {:else if effectiveStatus === 'error'}
                    <Badge tone="err">Failed</Badge>
                  {:else if effectiveStatus === 'interrupted'}
                    <Badge tone="neutral">Stopped</Badge>
                  {:else if effectiveStatus === 'archived'}
                    <Badge tone="neutral">Archived</Badge>
                  {:else if effectiveStatus === 'completed'}
                    <span class="text-[11.5px] font-medium text-base-content/50">Completed</span>
                  {:else}
                    <span class="text-[11.5px] text-base-content/45">Idle</span>
                  {/if}

                  <span
                    class="inline-flex items-center gap-0.5 text-[11.5px] font-medium text-primary/80 transition-colors group-hover:text-primary"
                  >
                    <span>Open</span>
                    <ChevronRight class="h-3.5 w-3.5" />
                  </span>
                </div>
              </div>

              <div class="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 pl-5">
                <span
                  class="font-mono-tabular min-w-0 flex-1 truncate text-[11.5px] text-base-content/48"
                  title={workingDir ?? 'Scratch directory'}
                >
                  {workingDir ?? 'Scratch directory'}
                </span>

                <div
                  class="font-mono-tabular flex shrink-0 items-center gap-1.5 text-[11px] text-base-content/50"
                >
                  <span
                    class="rounded-md border border-base-content/8 bg-base-100/80 px-1.5 py-0.5 text-[10.5px] text-base-content/75"
                  >
                    {harnessName}
                  </span>
                  <span
                    class="rounded-full border px-2 py-0.5 font-sans text-[10px] leading-none font-medium {session.autonomyPolicy ===
                    'code_loose'
                      ? 'border-warning/25 bg-warning/10 text-warning'
                      : 'border-base-content/10 bg-base-300/60 text-base-content/60'}"
                  >
                    {policyLabel}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span class="max-w-[10rem] truncate text-base-content/65">{providerLabel}</span>
                  {#if timingMeta}
                    <span aria-hidden="true">·</span>
                    <span>{timingMeta}</span>
                  {/if}
                </div>
              </div>
            </button>
          {/each}
        </div>
      {/if}
    </div>
  </div>
</div>
