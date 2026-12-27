<script lang="ts">
  import type { Checklist } from '@singularity/contracts';
  import {
    AlertCircle,
    Check,
    ChevronDown,
    ChevronRight,
    ListChecks,
    Minus,
    X,
  } from '@lucide/svelte';
  import {
    buildChecklistStripSummary,
    canDismissChecklist,
    resolveChecklistExpanded,
    shouldResetChecklistManualExpanded,
  } from '$lib/checklist-strip';
  import WorkingIndicator from '$lib/components/ui/WorkingIndicator.svelte';

  let {
    checklist,
    isRunning = false,
    compact = false,
    showActorAttribution = false,
    resetKey,
    onDismiss,
  }: {
    checklist: Checklist | null | undefined;
    isRunning?: boolean;
    compact?: boolean;
    showActorAttribution?: boolean;
    resetKey: string;
    onDismiss?: () => void | Promise<void>;
  } = $props();

  let manualExpanded = $state<boolean | null>(null);
  let dismissing = $state(false);

  let summary = $derived(buildChecklistStripSummary(checklist));
  let hasChecklist = $derived(summary !== null);
  let isResolved = $derived(summary?.isResolved ?? false);
  let expanded = $derived(
    resolveChecklistExpanded({
      manualExpanded,
      compact,
      isResolved,
    }),
  );
  let showDismiss = $derived(
    canDismissChecklist({
      isRunning,
      hasOnDismiss: Boolean(onDismiss),
    }),
  );

  let prevResetKey: string | null = null;
  let prevHadChecklist = false;
  let prevResolved: boolean | null = null;

  $effect(() => {
    const nextResetKey = resetKey;
    const nextHadChecklist = hasChecklist;
    const nextResolved = summary ? summary.isResolved : null;

    if (
      shouldResetChecklistManualExpanded({
        prevResetKey,
        nextResetKey,
        prevHadChecklist,
        nextHadChecklist,
        prevResolved,
        nextResolved,
      })
    ) {
      manualExpanded = null;
    }

    if ((prevResetKey !== null && prevResetKey !== nextResetKey) || !nextHadChecklist) {
      dismissing = false;
    }

    prevResetKey = nextResetKey;
    prevHadChecklist = nextHadChecklist;
    prevResolved = nextResolved;
  });

  function toggleExpanded(): void {
    manualExpanded = !expanded;
  }

  async function handleDismiss(): Promise<void> {
    if (!onDismiss || isRunning || dismissing) return;
    const targetKey = resetKey;
    dismissing = true;
    try {
      await onDismiss();
    } catch {
      // Leave live checklist intact if daemon rejects (e.g., 409 TURN_RUNNING)
    } finally {
      if (resetKey === targetKey) {
        dismissing = false;
      }
    }
  }
</script>

{#if checklist && summary}
  <div
    data-testid="checklist-strip"
    class="{compact
      ? 'mb-2 rounded-xl'
      : 'mb-2.5 rounded-2xl'} overflow-hidden border border-base-content/8 bg-base-200/85"
  >
    <div class="flex min-w-0 items-center">
      <button
        type="button"
        aria-expanded={expanded}
        data-testid="checklist-toggle"
        onclick={toggleExpanded}
        class="flex min-w-0 flex-1 items-center gap-1.5 text-left transition-colors hover:bg-base-content/[0.03] {compact
          ? 'px-2.5 py-1.5 text-[11.5px]'
          : 'px-3.5 py-2 text-[12px]'}"
      >
        {#if expanded}
          <ChevronDown class="h-3.5 w-3.5 shrink-0 text-base-content/45" strokeWidth={1.5} />
        {:else}
          <ChevronRight class="h-3.5 w-3.5 shrink-0 text-base-content/45" strokeWidth={1.5} />
        {/if}

        <ListChecks
          strokeWidth={1.5}
          class="h-3.5 w-3.5 shrink-0 {summary.isResolved
            ? 'text-success/80'
            : 'text-base-content/55'}"
        />

        {#if expanded}
          <span class="shrink-0 font-medium text-base-content/80">Checklist</span>
          <span class="font-mono-tabular shrink-0 text-[11px] text-base-content/50">
            {summary.resolvedCount}/{summary.totalCount}
          </span>
        {:else}
          <span class="font-mono-tabular shrink-0 font-medium text-base-content/65">
            {summary.resolvedCount}/{summary.totalCount}
          </span>
          <span class="shrink-0 text-base-content/30">·</span>
          <span
            class="min-w-0 truncate {summary.isResolved
              ? 'text-base-content/55'
              : 'text-base-content/80'}"
          >
            {summary.previewText}
          </span>
        {/if}

        {#if showActorAttribution && checklist.actorBotSlug}
          <span
            class="font-mono-tabular max-w-[96px] shrink-0 truncate rounded-full bg-base-300/75 px-1.5 py-0.5 text-[10px] leading-none text-base-content/55"
          >
            @{checklist.actorBotSlug}
          </span>
        {/if}
      </button>

      {#if showDismiss}
        <button
          type="button"
          data-testid="checklist-dismiss"
          aria-label="Dismiss checklist"
          title="Dismiss checklist"
          disabled={dismissing}
          onclick={handleDismiss}
          class="mr-1.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-base-content/40 transition-colors hover:bg-base-content/8 hover:text-base-content disabled:opacity-40"
        >
          <X class="h-3.5 w-3.5" strokeWidth={1.5} />
        </button>
      {/if}
    </div>

    {#if expanded}
      <ul
        data-testid="checklist-items"
        class="max-h-[148px] space-y-1 overflow-y-auto border-t border-base-content/6 {compact
          ? 'px-2.5 py-1.5'
          : 'px-3 py-2'}"
      >
        {#each checklist.items as item, idx (idx)}
          <li
            class="flex items-start gap-2 leading-snug {compact
              ? 'text-[11.5px]'
              : 'text-[12.5px]'}"
          >
            <span class="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center">
              {#if item.status === 'completed'}
                <Check class="h-3.5 w-3.5 text-success" strokeWidth={1.5} />
              {:else if item.status === 'skipped'}
                <Minus class="h-3.5 w-3.5 text-base-content/40" strokeWidth={1.5} />
              {:else if item.status === 'in_progress'}
                {#if isRunning}
                  <WorkingIndicator phase="working" variant="dot" size="xs" />
                {:else}
                  <span class="inline-block h-1.5 w-1.5 rounded-full bg-primary"></span>
                {/if}
              {:else if item.status === 'failed'}
                <AlertCircle class="h-3.5 w-3.5 text-error" strokeWidth={1.5} />
              {:else}
                <span class="inline-block h-2 w-2 rounded-full border border-base-content/30"
                ></span>
              {/if}
            </span>

            <span
              class="min-w-0 break-words {item.status === 'completed'
                ? 'text-base-content/55 line-through decoration-base-content/25'
                : item.status === 'skipped'
                  ? 'text-base-content/45 line-through decoration-base-content/20'
                    : item.status === 'in_progress'
                    ? 'font-medium text-primary'
                    : item.status === 'failed'
                      ? 'text-error/90'
                      : 'text-base-content/80'}"
            >
              {item.title}
            </span>
          </li>
        {/each}
      </ul>
    {/if}
  </div>
{/if}
