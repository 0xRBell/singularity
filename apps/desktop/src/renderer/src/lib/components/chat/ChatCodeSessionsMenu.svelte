<script lang="ts">
  import type { Conversation } from '@singularity/contracts';
  import {
    Check,
    ChevronDown,
    ChevronRight,
    Code2,
    GitBranch,
    GitMerge,
    GitPullRequest,
    GitPullRequestClosed,
    GitPullRequestDraft,
    Square,
    Unlink,
    X,
  } from '@lucide/svelte';
  import {
    projectChatCodeSessions,
    type ChatCodeSessionAttentionState,
    type ChatCodeSessionRowViewModel,
    type ChatCodeSessionsChipTone,
  } from '$lib/chat-code-sessions';
  import {
    formatPrExtraCount,
    getPullRequestGlanceColorClass,
    getPullRequestGlanceIconKey,
    getPullRequestGlanceLabel,
  } from '$lib/pull-request-glance';
  import { approvalsStore } from '$lib/stores/approvals.svelte';
  import { codeSessionsStore } from '$lib/stores/code-sessions.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import BotAvatar from '$lib/components/ui/BotAvatar.svelte';

  interface Props {
    conversation: Conversation;
    directChatBotId?: string | null;
    parentConversationKind?: Conversation['kind'] | null;
    referencedSessionIds?: string[];
    onReferenceSession: (codeSessionId: string) => void;
    variant?: 'header' | 'thread';
  }

  let {
    conversation,
    directChatBotId = null,
    parentConversationKind = null,
    referencedSessionIds = [],
    onReferenceSession,
    variant = 'header',
  }: Props = $props();

  let open = $state(false);
  let showArchived = $state(false);
  let idleExpandedOverride = $state<boolean | null>(null);
  let actionError = $state<string | null>(null);
  let busyActionBySession = $state<Record<string, 'stop' | 'unlink'>>({});
  let triggerEl = $state<HTMLButtonElement | null>(null);
  let panelEl = $state<HTMLDivElement | null>(null);
  let anchorRect = $state<DOMRect | null>(null);
  let isNarrowViewport = $state(false);
  let lastConversationId = '';

  let projection = $derived(
    projectChatCodeSessions({
      conversationId: conversation.id,
      conversationKind: conversation.kind,
      parentConversationKind,
      directChatBotId,
      sessions: codeSessionsStore.sessions,
      approvals: approvalsStore.approvals,
      approvalsHydrated: approvalsStore.hydrated,
    }),
  );

  let idleExpanded = $derived(idleExpandedOverride ?? !projection.idleCollapsedByDefault);
  let referencedSet = $derived(new Set(referencedSessionIds));
  let atReferenceLimit = $derived(referencedSessionIds.length >= 10);
  let botsById = $derived(new Map(workspaceStore.bots.map((b) => [b.id, b])));
  let projectsById = $derived(new Map(codeSessionsStore.projects.map((p) => [p.id, p])));
  let modalOpen = $derived(
    uiStore.commandPaletteOpen || uiStore.newBotModalOpen || uiStore.newChannelModalOpen,
  );

  // Reset per-conversation local UI state whenever switching conversations
  $effect(() => {
    const id = conversation.id;
    if (id !== lastConversationId) {
      lastConversationId = id;
      open = false;
      showArchived = false;
      idleExpandedOverride = null;
      actionError = null;
      busyActionBySession = {};
    }
  });

  // Close popover immediately if active count drops to 0 so no orphan popover floats
  $effect(() => {
    if (!projection.chip.visible && open) {
      open = false;
      actionError = null;
    }
  });

  // Track narrow mobile breakpoint (< 640px)
  $effect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia('(max-width: 639px)');
    const sync = () => {
      isNarrowViewport = mq.matches;
    };
    sync();
    mq.addEventListener('change', sync);
    return () => {
      mq.removeEventListener('change', sync);
    };
  });

  // Close popover if a top-level modal or command palette opens
  $effect(() => {
    if (modalOpen && open) {
      open = false;
    }
  });

  // Keep desktop popover anchored cleanly on resize, scroll, rail/inspector toggle, or chip width changes
  $effect(() => {
    if (!open || typeof window === 'undefined') return;
    const _leftRail = uiStore.leftRailOpen;
    const _inspector = uiStore.inspectorOpen;
    const _label = projection.chip.label;
    void _leftRail;
    void _inspector;
    void _label;

    const updateAnchor = () => {
      if (triggerEl) {
        anchorRect = triggerEl.getBoundingClientRect();
      }
    };
    updateAnchor();
    const rafId = window.requestAnimationFrame(updateAnchor);

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(updateAnchor);
      if (triggerEl) observer.observe(triggerEl);
      observer.observe(document.documentElement);
    }

    window.addEventListener('resize', updateAnchor);
    window.addEventListener('scroll', updateAnchor, true);
    return () => {
      window.cancelAnimationFrame(rafId);
      observer?.disconnect();
      window.removeEventListener('resize', updateAnchor);
      window.removeEventListener('scroll', updateAnchor, true);
    };
  });

  let desktopPanelStyle = $derived.by(() => {
    if (isNarrowViewport || !anchorRect) return '';
    const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const viewportHeight = typeof window !== 'undefined' ? window.innerHeight : 800;
    const targetWidth = variant === 'thread' ? 304 : 360;
    const width = Math.max(240, Math.min(targetWidth, viewportWidth - 16));
    const rawLeft = variant === 'thread' ? anchorRect.right - width : anchorRect.left;
    const left = Math.max(8, Math.min(rawLeft, viewportWidth - width - 8));
    const top = Math.max(8, Math.min(anchorRect.bottom + 6, viewportHeight - 160));
    const availableHeight = Math.max(140, viewportHeight - top - 8);
    return `left: ${Math.round(left)}px; top: ${Math.round(top)}px; width: ${Math.round(width)}px; max-height: min(420px, 65vh, ${Math.round(availableHeight)}px);`;
  });

  const chipToneClasses: Record<ChatCodeSessionsChipTone, string> = {
    warn: 'border-warning/30 bg-warning/12 text-warning hover:bg-warning/18',
    accent: 'border-primary/25 bg-primary/10 text-primary hover:bg-primary/16',
    err: 'border-error/25 bg-error/10 text-error hover:bg-error/16',
    neutral:
      'border-base-content/10 bg-base-200/80 text-base-content/70 hover:bg-base-300/75 hover:text-base-content',
  };

  function chipDotClass(tone: ChatCodeSessionsChipTone): string {
    if (tone === 'warn') return 'bg-warning';
    if (tone === 'accent') return 'bg-primary animate-pulse';
    if (tone === 'err') return 'bg-error';
    return 'border border-base-content/35 bg-transparent';
  }

  function rowDotClass(attentionState: ChatCodeSessionAttentionState, archived: boolean): string {
    if (archived) return 'bg-base-content/25';
    if (attentionState === 'waiting_approval') return 'bg-warning';
    if (attentionState === 'running') return 'bg-primary animate-pulse';
    if (attentionState === 'failed' || attentionState === 'interrupted') return 'bg-error';
    return 'border border-base-content/35 bg-transparent';
  }

  function statusTextClass(attentionState: ChatCodeSessionAttentionState): string {
    if (attentionState === 'waiting_approval') return 'text-warning';
    if (attentionState === 'running') return 'text-primary';
    if (attentionState === 'failed' || attentionState === 'interrupted') return 'text-error';
    return 'text-base-content/45';
  }

  function togglePopover(): void {
    if (open) {
      closePopover(false);
      return;
    }
    if (triggerEl) {
      anchorRect = triggerEl.getBoundingClientRect();
    }
    actionError = null;
    open = true;
  }

  function closePopover(restoreFocus = false): void {
    open = false;
    if (restoreFocus) {
      queueMicrotask(() => triggerEl?.focus());
    }
  }

  function handleWindowClick(e: MouseEvent): void {
    if (!open) return;
    const target = e.target as Node | null;
    if (!target) return;
    if (triggerEl?.contains(target) || panelEl?.contains(target)) {
      return;
    }
    closePopover(false);
  }

  function handleWindowKeydown(e: KeyboardEvent): void {
    if (e.key === 'Escape' && open && !modalOpen) {
      e.preventDefault();
      e.stopPropagation();
      closePopover(true);
    }
  }

  function handleOpenSession(row: ChatCodeSessionRowViewModel): void {
    closePopover(false);
    uiStore.selectCodeSession(row.session.id, row.primaryProjectId);
    void codeSessionsStore.openSession(row.session.id).catch(() => {});
  }

  function handleReference(sessionId: string): void {
    if (referencedSet.has(sessionId) || atReferenceLimit) return;
    onReferenceSession(sessionId);
  }

  async function handleStop(sessionId: string): Promise<void> {
    if (busyActionBySession[sessionId]) return;
    busyActionBySession = { ...busyActionBySession, [sessionId]: 'stop' };
    actionError = null;
    try {
      await codeSessionsStore.stopSession(sessionId);
    } catch (err) {
      actionError =
        err instanceof Error ? err.message : 'Failed to stop Code Session. Please try again.';
    } finally {
      const next = { ...busyActionBySession };
      delete next[sessionId];
      busyActionBySession = next;
    }
  }

  async function handleUnlink(sessionId: string): Promise<void> {
    if (busyActionBySession[sessionId]) return;
    busyActionBySession = { ...busyActionBySession, [sessionId]: 'unlink' };
    actionError = null;
    try {
      await codeSessionsStore.unlinkFromConversation(sessionId);
    } catch (err) {
      actionError =
        err instanceof Error
          ? err.message
          : 'Failed to unlink Code Session from chat. Please try again.';
    } finally {
      const next = { ...busyActionBySession };
      delete next[sessionId];
      busyActionBySession = next;
    }
  }
</script>

<svelte:window onclick={handleWindowClick} onkeydown={handleWindowKeydown} />

{#snippet sessionRow(row: ChatCodeSessionRowViewModel, isArchived: boolean)}
  {@const session = row.session}
  {@const primaryPr = session.primaryPullRequest ?? null}
  {@const prIconKey = primaryPr ? getPullRequestGlanceIconKey(primaryPr.glance) : null}
  {@const prColor = primaryPr ? getPullRequestGlanceColorClass(primaryPr.glance) : ''}
  {@const prLabel = primaryPr ? getPullRequestGlanceLabel(primaryPr.glance) : null}
  {@const extraPrCount = primaryPr
    ? formatPrExtraCount(session.pullRequestBindings?.length ?? 0)
    : null}
  {@const linkedBot =
    row.showBotAttribution && session.linkedBotId
      ? (botsById.get(session.linkedBotId) ?? null)
      : null}
  {@const alreadyReferenced = referencedSet.has(session.id)}
  {@const refDisabled = alreadyReferenced || atReferenceLimit}
  {@const refTooltip = alreadyReferenced
    ? 'Already referenced in composer'
    : atReferenceLimit
      ? 'Maximum 10 Code Session References per message'
      : 'Reference in composer'}
  {@const busyAction = busyActionBySession[session.id]}
  {@const fallbackProjectName =
    row.primaryProjectId ? (projectsById.get(row.primaryProjectId)?.name ?? null) : null}
  {@const branchLabel =
    session.mounts.length > 0
      ? (row.primaryBranch ?? row.primaryProjectName ?? fallbackProjectName ?? 'HEAD')
      : null}

  <div
    class="group relative rounded-xl transition-colors hover:bg-base-300/55 focus-within:bg-base-300/55"
    data-testid="chat-code-session-row"
    data-session-id={session.id}
  >
    <button
      type="button"
      onclick={() => handleOpenSession(row)}
      class="block w-full rounded-xl px-2.5 py-2 text-left focus-visible:ring-1 focus-visible:ring-primary/50 focus-visible:outline-none"
    >
      <!-- Line 1: status dot + title + approval badge + Primary Pull Request glance -->
      <div class="flex items-center justify-between gap-2">
        <span class="flex min-w-0 items-center gap-2">
          <span
            class="inline-block h-1.5 w-1.5 shrink-0 rounded-full {rowDotClass(
              row.attentionState,
              isArchived,
            )}"
          ></span>
          <span
            class="truncate text-[12.5px] font-medium {isArchived
              ? 'text-base-content/60'
              : 'text-base-content'}"
          >
            {session.title}
          </span>
        </span>

        <span class="flex shrink-0 items-center gap-1.5">
          {#if !isArchived && row.pendingApprovalCount > 0}
            <span
              class="font-mono-tabular inline-flex shrink-0 items-center rounded-full border border-warning/30 bg-warning/15 px-1.5 py-0.5 text-[10px] leading-none font-semibold text-warning"
            >
              {row.pendingApprovalCount} Approval{row.pendingApprovalCount === 1 ? '' : 's'}
            </span>
          {/if}

          {#if primaryPr && prIconKey && prLabel}
            <span
              class="font-mono-tabular inline-flex shrink-0 items-center gap-0.5 text-[10.5px] leading-none {prColor}"
              title="Pull Request #{primaryPr.number}: {prLabel} — {primaryPr.title}"
            >
              {#if prIconKey === 'draft'}
                <GitPullRequestDraft class="h-3 w-3 shrink-0" aria-hidden="true" />
              {:else if prIconKey === 'merged'}
                <GitMerge class="h-3 w-3 shrink-0" aria-hidden="true" />
              {:else if prIconKey === 'closed'}
                <GitPullRequestClosed class="h-3 w-3 shrink-0" aria-hidden="true" />
              {:else}
                <GitPullRequest class="h-3 w-3 shrink-0" aria-hidden="true" />
              {/if}
              <span>#{primaryPr.number}</span>
              {#if extraPrCount}
                <span class="text-[9.5px] text-base-content/45">{extraPrCount}</span>
              {/if}
            </span>
          {/if}
        </span>
      </div>

      <!-- Line 2: worktree branch + non-idle status + optional Bot attribution -->
      {#if branchLabel || (!isArchived && row.statusLabel) || linkedBot}
        <div
          class="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 pl-3.5 text-[11px] leading-tight text-base-content/50"
        >
          {#if branchLabel}
            <span
              class="font-mono-tabular inline-flex max-w-[160px] min-w-0 items-center gap-1 truncate"
            >
              <GitBranch class="h-2.5 w-2.5 shrink-0 opacity-75" aria-hidden="true" />
              <span class="truncate">{branchLabel}</span>
              {#if row.extraMountCount > 0}
                <span class="shrink-0 text-[10px] text-base-content/40">
                  +{row.extraMountCount}
                </span>
              {/if}
            </span>
          {/if}

          {#if !isArchived && row.statusLabel}
            {#if branchLabel}
              <span class="text-base-content/25" aria-hidden="true">·</span>
            {/if}
            <span class="shrink-0 font-medium {statusTextClass(row.attentionState)}">
              {row.statusLabel}
            </span>
          {/if}

          {#if row.descendantCount > 0}
            {#if branchLabel || (!isArchived && row.statusLabel)}
              <span class="text-base-content/25" aria-hidden="true">·</span>
            {/if}
            <span class="shrink-0 text-base-content/45">
              {row.descendantRunningCount > 0
                ? `${row.descendantRunningCount} child running`
                : `${row.descendantCount} child${row.descendantCount === 1 ? '' : 'ren'}`}
            </span>
          {/if}

          {#if linkedBot}
            {#if branchLabel || (!isArchived && row.statusLabel)}
              <span class="text-base-content/25" aria-hidden="true">·</span>
            {/if}
            <span class="inline-flex min-w-0 items-center gap-1 text-base-content/60">
              <BotAvatar
                avatar={linkedBot.avatar}
                name={linkedBot.name}
                seed={linkedBot.id}
                size="xs"
                showStatusBadge={false}
                class="!h-3.5 !w-3.5"
              />
              <span class="font-mono-tabular truncate text-[10.5px]">@{linkedBot.slug}</span>
            </span>
          {/if}
        </div>
      {/if}
    </button>

    <!-- Row triage actions: subtle hover/focus overlay on desktop, full-height touch row on coarse/narrow viewports -->
    <div
      class="chat-session-row-actions pointer-events-none absolute right-1.5 bottom-1.5 flex items-center gap-1 rounded-lg border border-base-content/8 bg-base-200/95 p-0.5 opacity-0 shadow-xs backdrop-blur-sm transition-opacity group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100"
    >
      {#if !isArchived}
        <button
          type="button"
          disabled={refDisabled}
          onclick={() => handleReference(session.id)}
          title={refTooltip}
          aria-label={refTooltip}
          class="chat-session-action-btn flex h-6 items-center justify-center gap-1 rounded-md px-1.5 text-[11px] font-medium transition-colors disabled:opacity-45 {alreadyReferenced
            ? 'text-primary'
            : 'text-base-content/65 hover:bg-base-300/80 hover:text-base-content'}"
        >
          {#if alreadyReferenced}
            <Check class="h-3 w-3 shrink-0" />
          {:else}
            <Code2 class="h-3 w-3 shrink-0" />
          {/if}
          <span class="chat-session-action-label hidden">
            {alreadyReferenced ? 'Referenced' : 'Reference'}
          </span>
        </button>

        {#if row.canStop}
          <button
            type="button"
            disabled={Boolean(busyAction)}
            onclick={() => void handleStop(session.id)}
            title="Stop Code Session"
            aria-label="Stop Code Session"
            class="chat-session-action-btn flex h-6 items-center justify-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-error/80 transition-colors hover:bg-error/12 hover:text-error disabled:opacity-45"
          >
            {#if busyAction === 'stop'}
              <span class="loading loading-spinner loading-xs"></span>
            {:else}
              <Square class="h-2.5 w-2.5 shrink-0 fill-current" />
            {/if}
            <span class="chat-session-action-label hidden">Stop</span>
          </button>
        {/if}
      {/if}

      <button
        type="button"
        disabled={Boolean(busyAction)}
        onclick={() => void handleUnlink(session.id)}
        title="Unlink from chat"
        aria-label="Unlink from chat"
        class="chat-session-action-btn flex h-6 items-center justify-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-base-content/60 transition-colors hover:bg-base-300/80 hover:text-base-content disabled:opacity-45"
      >
        {#if busyAction === 'unlink'}
          <span class="loading loading-spinner loading-xs"></span>
        {:else}
          <Unlink class="h-3 w-3 shrink-0" />
        {/if}
        <span class="chat-session-action-label hidden">Unlink from chat</span>
      </button>
    </div>
  </div>
{/snippet}

{#if projection.chip.visible}
  <div class="relative {variant === 'thread' ? 'shrink-0' : 'min-w-0 max-w-full shrink'}">
    <button
      bind:this={triggerEl}
      type="button"
      onclick={togglePopover}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-label={projection.chip.ariaLabel}
      title={projection.chip.label}
      data-testid="chat-code-sessions-chip"
      class="inline-flex max-w-full items-center rounded-full border font-medium leading-none whitespace-nowrap transition-colors max-sm:min-h-[44px] max-sm:min-w-[44px] {variant ===
      'thread'
        ? 'shrink-0 gap-1 px-2 py-1 text-[11px] max-sm:px-2.5'
        : 'min-w-0 gap-1.5 px-2.5 py-1 text-[11.5px] max-sm:px-3'} {chipToneClasses[
        projection.chip.tone
      ]}"
    >
      <span
        class="inline-block h-1.5 w-1.5 shrink-0 rounded-full {chipDotClass(projection.chip.tone)}"
      ></span>
      {#if variant === 'thread'}
        <span class="font-mono-tabular">{projection.chip.threadCountLabel}</span>
      {:else}
        <span class="min-w-0 truncate tabular-nums">{projection.chip.label}</span>
      {/if}
      <ChevronDown
        class="h-3 w-3 shrink-0 opacity-70 transition-transform {open ? 'rotate-180' : ''}"
        aria-hidden="true"
      />
    </button>

    {#if open}
      {#if isNarrowViewport}
        <div
          class="fixed inset-0 z-40 bg-black/35"
          aria-hidden="true"
          onclick={() => closePopover(false)}
        ></div>
      {/if}

      <div
        bind:this={panelEl}
        role="dialog"
        aria-modal={isNarrowViewport ? 'true' : undefined}
        aria-label="Linked Code Sessions"
        data-testid="chat-code-sessions-popover"
        style={desktopPanelStyle}
        class={isNarrowViewport
          ? 'floating-panel fixed inset-x-0 bottom-0 z-50 flex max-h-[70dvh] flex-col overflow-hidden rounded-t-2xl border-t border-base-content/10 bg-base-200/98 backdrop-blur-md'
          : 'floating-panel fixed z-40 flex flex-col overflow-hidden rounded-2xl border border-base-content/10 bg-base-200/95 backdrop-blur-md'}
      >
        <!-- Popover Header -->
        <div
          class="flex shrink-0 items-center justify-between gap-2 border-b border-base-content/7 px-3.5 py-2.5"
        >
          <span class="text-[10.5px] font-semibold tracking-wider text-base-content/45 uppercase">
            Code Sessions
          </span>
          <div class="flex items-center gap-2">
            <span class="font-mono-tabular text-[11px] font-medium text-base-content/55">
              {projection.chip.activeCount}
            </span>
            {#if isNarrowViewport}
              <button
                type="button"
                onclick={() => closePopover(true)}
                aria-label="Close Linked Code Sessions"
                class="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg text-base-content/50 hover:bg-base-300/70 hover:text-base-content"
              >
                <X class="h-4 w-4" />
              </button>
            {/if}
          </div>
        </div>

        {#if actionError}
          <div
            role="alert"
            class="mx-2.5 mt-2 flex shrink-0 items-start justify-between gap-2 rounded-xl border border-error/25 bg-error/10 px-3 py-2 text-[11.5px] text-error"
          >
            <span class="min-w-0 flex-1">{actionError}</span>
            <button
              type="button"
              onclick={() => (actionError = null)}
              aria-label="Dismiss error"
              class="shrink-0 rounded-md p-0.5 text-error/70 hover:text-error"
            >
              <X class="h-3.5 w-3.5" />
            </button>
          </div>
        {/if}

        <!-- Active Sessions List -->
        <div class="min-h-0 flex-1 space-y-1.5 overflow-y-auto p-2">
          {#if projection.hasSplitGroups}
            <div class="space-y-0.5">
              <div
                class="px-2.5 pt-0.5 pb-0.5 text-[10px] font-semibold tracking-wider text-base-content/40 uppercase"
              >
                Active
              </div>
              {#each projection.attentionGroup as row (row.session.id)}
                {@render sessionRow(row, false)}
              {/each}
            </div>

            <div class="space-y-0.5 pt-1">
              <button
                type="button"
                onclick={() => (idleExpandedOverride = !idleExpanded)}
                aria-expanded={idleExpanded}
                class="flex w-full items-center gap-1.5 rounded-lg px-2 py-1 text-left text-[11px] font-medium text-base-content/50 transition-colors hover:bg-base-300/50 hover:text-base-content/80 max-sm:min-h-[44px]"
              >
                {#if idleExpanded}
                  <ChevronDown class="h-3 w-3 shrink-0 opacity-70" />
                {:else}
                  <ChevronRight class="h-3 w-3 shrink-0 opacity-70" />
                {/if}
                <span>Idle</span>
                <span class="font-mono-tabular text-[10.5px] text-base-content/40">
                  ({projection.idleGroup.length})
                </span>
              </button>

              {#if idleExpanded}
                <div class="space-y-0.5">
                  {#each projection.idleGroup as row (row.session.id)}
                    {@render sessionRow(row, false)}
                  {/each}
                </div>
              {/if}
            </div>
          {:else}
            <div class="space-y-0.5">
              {#each projection.activeRows as row (row.session.id)}
                {@render sessionRow(row, false)}
              {/each}
            </div>
          {/if}
        </div>

        <!-- Archived Sessions Footer -->
        {#if projection.archivedRows.length > 0}
          <div class="shrink-0 border-t border-base-content/7 bg-base-200/70 px-2 py-1.5">
            <button
              type="button"
              onclick={() => (showArchived = !showArchived)}
              aria-expanded={showArchived}
              class="flex w-full items-center gap-1.5 rounded-lg px-2 py-1 text-left text-[11px] font-medium text-base-content/50 transition-colors hover:bg-base-300/50 hover:text-base-content/80 max-sm:min-h-[44px]"
            >
              {#if showArchived}
                <ChevronDown class="h-3 w-3 shrink-0 opacity-70" />
              {:else}
                <ChevronRight class="h-3 w-3 shrink-0 opacity-70" />
              {/if}
              <span class="tabular-nums">
                {showArchived
                  ? `Hide ${projection.archivedRows.length} archived`
                  : `Show ${projection.archivedRows.length} archived`}
              </span>
            </button>

            {#if showArchived}
              <div class="mt-1 max-h-40 space-y-0.5 overflow-y-auto">
                {#each projection.archivedRows as row (row.session.id)}
                  {@render sessionRow(row, true)}
                {/each}
              </div>
            {/if}
          </div>
        {/if}
      </div>
    {/if}
  </div>
{/if}

<style>
  @media (pointer: coarse), (max-width: 639px) {
    .chat-session-row-actions {
      position: static;
      opacity: 1;
      pointer-events: auto;
      margin: 0.25rem 0.5rem 0.5rem;
      border-width: 0;
      background-color: transparent;
      box-shadow: none;
      padding: 0;
      gap: 0.375rem;
    }

    .chat-session-action-btn {
      min-height: 44px;
      min-width: 44px;
      padding-inline: 0.625rem;
      border-radius: 0.75rem;
      background-color: color-mix(in oklch, var(--color-base-300) 65%, transparent);
    }

    .chat-session-action-label {
      display: inline;
    }
  }
</style>
