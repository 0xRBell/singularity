<script lang="ts">
  import {
    AlertCircle,
    AlertTriangle,
    Archive,
    Check,
    FileText,
    FlaskConical,
    Layers,
    Pencil,
    Search,
    Square,
    Terminal,
  } from '@lucide/svelte';
  import { cn } from '$lib/utils';
  import {
    buildWorkingStatus,
    createStatusSmoother,
    formatElapsedTime,
    type StatusSmoother,
    type WorkingPhase,
    type WorkingStatusModel,
  } from '$lib/working-status';

  interface Props {
    status?: WorkingStatusModel | null;
    phase?: WorkingPhase;
    label?: string;
    variant?: 'dot' | 'inline' | 'banner';
    size?: 'xs' | 'sm' | 'md';
    showElapsed?: boolean;
    showChecklistProgress?: boolean;
    smooth?: boolean;
    minDwellMs?: number;
    announce?: boolean;
    title?: string;
    class?: string;
  }

  let {
    status = null,
    phase = 'idle',
    label,
    variant = 'inline',
    size = 'sm',
    showElapsed = false,
    showChecklistProgress = false,
    smooth,
    minDwellMs = 320,
    announce = false,
    title,
    class: className = '',
  }: Props = $props();

  let targetStatus = $derived<WorkingStatusModel>(
    status ??
      buildWorkingStatus({
        phase,
        label: label ?? (phase === 'idle' ? 'Idle' : 'Working…'),
      }),
  );

  let effectiveSmooth = $derived(smooth ?? variant !== 'dot');

  let smoothedStatus = $state<WorkingStatusModel | null>(null);
  let liveAnnouncement = $state<string | null>(null);

  let smoother: StatusSmoother | null = null;
  let smootherDwell = -1;

  $effect(() => {
    const next = targetStatus;
    const dwell = effectiveSmooth ? minDwellMs : 0;

    if (!smoother || smootherDwell !== dwell) {
      smoother?.dispose();
      smootherDwell = dwell;
      smoother = createStatusSmoother({
        minDwellMs: dwell,
        onChange: (nextDisplayed, nextAnnouncement) => {
          smoothedStatus = nextDisplayed;
          liveAnnouncement = nextAnnouncement;
        },
      });
    }

    smoother.push(next);
  });

  $effect(() => {
    return () => {
      smoother?.dispose();
      smoother = null;
    };
  });

  let displayed = $derived(smoothedStatus ?? targetStatus);

  let nowMs = $state(Date.now());
  $effect(() => {
    if (!showElapsed || !displayed.isActive || !displayed.startedAt) return;
    nowMs = Date.now();
    const interval = setInterval(() => {
      nowMs = Date.now();
    }, 1000);
    return () => clearInterval(interval);
  });

  let elapsedText = $derived(
    showElapsed && displayed.isActive ? formatElapsedTime(displayed.startedAt, nowMs) : null,
  );

  let tooltipText = $derived(
    title ??
      (displayed.isActive || displayed.phase === 'waiting_approval' ? displayed.label : undefined),
  );

  const dotBoxClasses = {
    xs: 'h-2.5 w-2.5',
    sm: 'h-3 w-3',
    md: 'h-3.5 w-3.5',
  } as const;

  const glyphSlotClasses = {
    xs: 'h-3.5 w-3.5',
    sm: 'h-3.5 w-3.5',
    md: 'h-4 w-4',
  } as const;

  const iconClasses = {
    xs: 'h-3 w-3',
    sm: 'h-3.5 w-3.5',
    md: 'h-3.5 w-3.5',
  } as const;

  const textSizeClasses = {
    xs: 'text-[11px]',
    sm: 'text-[12px]',
    md: 'text-[12.5px]',
  } as const;

  const metaSizeClasses = {
    xs: 'text-[10px]',
    sm: 'text-[11px]',
    md: 'text-[11px]',
  } as const;

  let labelClass = $derived.by(() => {
    if (displayed.shimmerLabel) return 'wi-shimmer-text font-medium';
    if (displayed.phase === 'waiting_approval') return 'font-medium text-warning';
    if (displayed.phase === 'error') return 'font-medium text-error';
    if (displayed.phase === 'done') return 'text-success/85';
    return 'text-base-content/58';
  });

  let bannerSurfaceClass = $derived.by(() => {
    if (displayed.phase === 'waiting_approval') {
      return 'border-warning/28 bg-warning/10';
    }
    if (displayed.phase === 'error') {
      return 'border-error/22 bg-error/8';
    }
    return 'wi-banner-track';
  });
</script>

{#snippet dotGlyph()}
  <span
    class={cn(
      'relative inline-flex shrink-0 items-center justify-center',
      dotBoxClasses[size],
      className,
    )}
    title={tooltipText}
    data-testid="working-indicator"
    data-variant="dot"
    data-phase={displayed.phase}
    data-animation={displayed.animation}
    aria-hidden="true"
  >
    {#if displayed.phase === 'waiting_approval'}
      <span class="wi-steady-warn-dot inline-block h-1.5 w-1.5 rounded-full bg-warning"></span>
    {:else if displayed.phase === 'error'}
      <span class="inline-block h-1.5 w-1.5 rounded-full bg-error"></span>
    {:else if displayed.phase === 'interrupted'}
      <span class="inline-block h-1.5 w-1.5 rounded-full bg-base-content/45"></span>
    {:else if displayed.phase === 'done'}
      <Check class="h-2.5 w-2.5 text-success/85" strokeWidth={2.2} />
    {:else if displayed.phase === 'archived'}
      <span class="inline-block h-1.5 w-1.5 rounded-full bg-base-content/25"></span>
    {:else if displayed.phase === 'idle'}
      <span
        class="inline-block h-1.5 w-1.5 rounded-full border border-base-content/35 bg-transparent"
      ></span>
    {:else if displayed.animation === 'scan'}
      <span class="wi-scan-dot-sweep inline-block h-[3px] w-2 rounded-full bg-primary"></span>
    {:else if displayed.animation === 'edit'}
      <span class="wi-edit-glyph inline-block h-1.5 w-1.5 rotate-45 rounded-[1.5px] bg-primary"
      ></span>
    {:else if displayed.animation === 'execute'}
      <span
        class="wi-exec-glyph inline-block h-1.5 w-1.5 rounded-full bg-primary ring-2 ring-primary/25"
      ></span>
    {:else}
      <!-- thinking / working / finishing / compacting: soft breathing ring -->
      <span
        class="wi-breathe-ring-halo pointer-events-none absolute inset-0 rounded-full border border-primary/55"
      ></span>
      <span class="inline-block h-1.5 w-1.5 rounded-full bg-primary"></span>
    {/if}
  </span>
{/snippet}

{#snippet stateGlyph()}
  <span
    class={cn('relative inline-flex shrink-0 items-center justify-center', glyphSlotClasses[size])}
    aria-hidden="true"
  >
    {#if displayed.phase === 'thinking'}
      <span class="inline-flex items-center gap-[2px]">
        <span class="wi-dot-wave-dot inline-block h-[3px] w-[3px] rounded-full bg-primary"></span>
        <span class="wi-dot-wave-dot inline-block h-[3px] w-[3px] rounded-full bg-primary"></span>
        <span class="wi-dot-wave-dot inline-block h-[3px] w-[3px] rounded-full bg-primary"></span>
      </span>
    {:else if displayed.phase === 'reading'}
      <FileText class={cn('wi-scan-glyph text-primary/90', iconClasses[size])} strokeWidth={1.75} />
    {:else if displayed.phase === 'searching'}
      <Search class={cn('wi-scan-glyph text-primary/90', iconClasses[size])} strokeWidth={1.75} />
    {:else if displayed.phase === 'editing'}
      <Pencil class={cn('wi-edit-glyph text-primary/90', iconClasses[size])} strokeWidth={1.75} />
    {:else if displayed.phase === 'running_tests'}
      <FlaskConical
        class={cn('wi-exec-glyph text-primary/90', iconClasses[size])}
        strokeWidth={1.75}
      />
    {:else if displayed.phase === 'running_command'}
      <Terminal class={cn('wi-exec-glyph text-primary/90', iconClasses[size])} strokeWidth={1.75} />
    {:else if displayed.phase === 'compacting'}
      <Layers class={cn('wi-exec-glyph text-primary/90', iconClasses[size])} strokeWidth={1.75} />
    {:else if displayed.phase === 'working' || displayed.phase === 'finishing'}
      <span class="relative inline-flex h-2.5 w-2.5 items-center justify-center">
        <span
          class="wi-breathe-ring-halo pointer-events-none absolute inset-0 rounded-full border border-primary/55"
        ></span>
        <span class="inline-block h-1.5 w-1.5 rounded-full bg-primary"></span>
      </span>
    {:else if displayed.phase === 'waiting_approval'}
      <AlertTriangle class={cn('text-warning', iconClasses[size])} strokeWidth={1.85} />
    {:else if displayed.phase === 'error'}
      <AlertCircle class={cn('text-error', iconClasses[size])} strokeWidth={1.85} />
    {:else if displayed.phase === 'interrupted'}
      <Square class="h-2.5 w-2.5 fill-current text-base-content/50" />
    {:else if displayed.phase === 'done'}
      <Check class={cn('text-success/85', iconClasses[size])} strokeWidth={2} />
    {:else if displayed.phase === 'archived'}
      <Archive class={cn('text-base-content/45', iconClasses[size])} strokeWidth={1.75} />
    {:else}
      <span
        class="inline-block h-1.5 w-1.5 rounded-full border border-base-content/35 bg-transparent"
      ></span>
    {/if}
  </span>
{/snippet}

{#if variant === 'dot'}
  {@render dotGlyph()}
{:else if variant === 'banner'}
  <div
    class={cn(
      'relative flex min-w-0 items-center gap-2 rounded-xl border px-3 py-1.5 leading-snug',
      bannerSurfaceClass,
      textSizeClasses[size],
      className,
    )}
    title={tooltipText}
    data-testid="working-indicator"
    data-variant="banner"
    data-phase={displayed.phase}
    data-animation={displayed.animation}
  >
    {@render stateGlyph()}

    <span class={cn('min-w-0 flex-1 truncate', labelClass)}>
      {displayed.label}
    </span>

    {#if showChecklistProgress && displayed.checklistCounter}
      <span
        class={cn(
          'font-mono-tabular shrink-0 rounded-md bg-base-content/[0.06] px-1.5 py-0.5 leading-none text-base-content/55',
          metaSizeClasses[size],
        )}
        data-testid="working-indicator-checklist"
      >
        {displayed.checklistCounter}
      </span>
    {/if}

    {#if elapsedText}
      <span
        class={cn('font-mono-tabular shrink-0 text-base-content/42', metaSizeClasses[size])}
        data-testid="working-indicator-elapsed"
      >
        {elapsedText}
      </span>
    {/if}

    {#if displayed.isActive}
      <span class="wi-banner-sweep" aria-hidden="true">
        <span class="wi-banner-sweep-bar"></span>
      </span>
    {/if}
  </div>
{:else}
  <span
    class={cn(
      'inline-flex min-w-0 max-w-full items-center gap-1.5 leading-none',
      textSizeClasses[size],
      className,
    )}
    title={tooltipText}
    data-testid="working-indicator"
    data-variant="inline"
    data-phase={displayed.phase}
    data-animation={displayed.animation}
  >
    {@render stateGlyph()}

    <span class={cn('min-w-0 truncate', labelClass)}>
      {displayed.label}
    </span>

    {#if showChecklistProgress && displayed.checklistCounter}
      <span
        class={cn('font-mono-tabular shrink-0 text-base-content/45', metaSizeClasses[size])}
        data-testid="working-indicator-checklist"
      >
        {displayed.checklistCounter}
      </span>
    {/if}

    {#if elapsedText}
      <span
        class={cn('font-mono-tabular shrink-0 text-base-content/40', metaSizeClasses[size])}
        data-testid="working-indicator-elapsed"
      >
        {elapsedText}
      </span>
    {/if}
  </span>
{/if}

{#if announce}
  <span class="sr-only" role="status" aria-live="polite" aria-atomic="true">
    {liveAnnouncement ?? ''}
  </span>
{/if}
