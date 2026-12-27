<script lang="ts">
  import type {
    CodeSessionSummary,
    DirtyWorktreeInfo,
    PullRequestBinding,
  } from '@singularity/contracts';
  import {
    AlertTriangle,
    Archive,
    ExternalLink,
    GitBranch,
    GitMerge,
    GitPullRequest,
    GitPullRequestClosed,
    GitPullRequestDraft,
    Link,
    ListChecks,
    Pin,
    PinOff,
    RotateCcw,
    Trash2,
    Unlink,
  } from '@lucide/svelte';
  import { buildChecklistStripSummary } from '$lib/checklist-strip';
  import {
    computePopoverPosition,
    getSessionBranchSummary,
    getSessionStatusDescriptor,
    POPOVER_WIDTH_PX,
  } from '$lib/code-rail-state';
  import {
    parentGlancePullRequest,
    treePullRequestBindings,
  } from '$lib/code-session-tree';
  import {
    formatPrExtraCount,
    getPullRequestGlanceColorClass,
    getPullRequestGlanceIconKey,
    getPullRequestGlanceLabel,
    isSamePullRequestIdentity,
    orderPullRequestBindingsForDisclosure,
    truncatePrTitle,
  } from '$lib/pull-request-glance';
  import { approvalsStore } from '$lib/stores/approvals.svelte';
  import { formatRelativeTime } from '$lib/stores/automation-events';
  import { extractDirtyWorktrees } from '$lib/stores/code-session-events';
  import { codeSessionsStore } from '$lib/stores/code-sessions.svelte';
  import Button from '$lib/components/ui/Button.svelte';

  interface Props {
    session: CodeSessionSummary;
    anchorRect: DOMRect;
    autoFocus?: boolean;
    onclose: (restoreFocus?: boolean) => void;
    oninteractionpin?: (pinned: boolean) => void;
    onpanelref?: (el: HTMLElement | null) => void;
    onpointerenter?: () => void;
    onpointerleave?: () => void;
    onfocusout?: (e: FocusEvent) => void;
    onsessiondeleted?: (sessionId: string) => void;
  }

  let {
    session,
    anchorRect,
    autoFocus = false,
    onclose,
    oninteractionpin,
    onpanelref,
    onpointerenter,
    onpointerleave,
    onfocusout,
    onsessiondeleted,
  }: Props = $props();

  let wrapperEl = $state<HTMLElement | null>(null);
  let cardEl = $state<HTMLElement | null>(null);
  let deleteTriggerEl = $state<HTMLButtonElement | null>(null);
  let cancelDeleteEl = $state<HTMLButtonElement | null>(null);
  let bindInputEl = $state<HTMLInputElement | null>(null);

  let panelHeight = $state(180);
  let viewportWidth = $state(typeof window !== 'undefined' ? window.innerWidth : 1280);
  let viewportHeight = $state(typeof window !== 'undefined' ? window.innerHeight : 800);

  let confirmingDelete = $state(false);
  let dirtyConfirm = $state<{
    action: 'archive' | 'delete';
    worktrees: DirtyWorktreeInfo[];
  } | null>(null);
  let prManageOpen = $state(false);
  let bindRef = $state('');
  let bindingBusy = $state(false);
  let prActionBusyKey = $state<string | null>(null);
  let archiving = $state(false);
  let reopening = $state(false);
  let deleting = $state(false);
  let errorMsg = $state<string | null>(null);

  let isArchived = $derived(session.status === 'archived');
  let pendingApprovalCount = $derived(
    isArchived ? 0 : approvalsStore.pendingForCodeSession(session.id).length,
  );
  let isRunning = $derived(
    !isArchived &&
      (session.runtimeState === 'running' || session.runtimeState === 'waiting_approval'),
  );
  let status = $derived(getSessionStatusDescriptor(session, pendingApprovalCount));
  let branchSummary = $derived(getSessionBranchSummary(session));
  let checklistSummary = $derived(buildChecklistStripSummary(session.checklist));
  let updatedRelative = $derived(formatRelativeTime(session.updatedAt));

  let treeBindings = $derived(treePullRequestBindings(session, codeSessionsStore.sessions));
  let glancePr = $derived(parentGlancePullRequest(session, codeSessionsStore.sessions));
  let orderedBindings = $derived(orderPullRequestBindingsForDisclosure(treeBindings, glancePr));
  let extraPrCount = $derived(formatPrExtraCount(orderedBindings.length));

  let isBusy = $derived(archiving || reopening || deleting || bindingBusy || Boolean(prActionBusyKey));
  let needsInteractionPin = $derived(
    confirmingDelete || dirtyConfirm !== null || prManageOpen || isBusy,
  );

  let position = $derived(
    computePopoverPosition({
      anchorRect,
      panelWidth: POPOVER_WIDTH_PX,
      panelHeight,
      viewportWidth,
      viewportHeight,
    }),
  );

  let wrapperStyle = $derived(
    `left: ${position.left}px; top: ${position.top}px; width: ${POPOVER_WIDTH_PX}px;`,
  );

  let lastSessionId = '';
  $effect(() => {
    if (session.id !== lastSessionId) {
      lastSessionId = session.id;
      confirmingDelete = false;
      dirtyConfirm = null;
      prManageOpen = false;
      bindRef = '';
      errorMsg = null;
    }
  });

  $effect(() => {
    oninteractionpin?.(needsInteractionPin);
    return () => {
      oninteractionpin?.(false);
    };
  });

  $effect(() => {
    onpanelref?.(wrapperEl);
    return () => {
      onpanelref?.(null);
    };
  });

  $effect(() => {
    if (!cardEl) return;
    const updateHeight = () => {
      if (!cardEl) return;
      const next = Math.ceil(cardEl.getBoundingClientRect().height);
      if (next > 0 && next !== panelHeight) {
        panelHeight = next;
      }
    };
    updateHeight();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateHeight);
    observer.observe(cardEl);
    return () => observer.disconnect();
  });

  $effect(() => {
    if (typeof window === 'undefined') return;
    const handleResize = () => {
      viewportWidth = window.innerWidth;
      viewportHeight = window.innerHeight;
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  });

  $effect(() => {
    if (autoFocus && cardEl) {
      queueMicrotask(() => {
        const firstFocusable = cardEl?.querySelector<HTMLElement>(
          'button:not([disabled]), a[href], input:not([disabled])',
        );
        if (firstFocusable) {
          firstFocusable.focus();
        } else {
          wrapperEl?.focus();
        }
      });
    }
  });

  function ownsBinding(binding: PullRequestBinding): boolean {
    return (session.pullRequestBindings ?? []).some((owned) =>
      isSamePullRequestIdentity(owned, binding),
    );
  }

  function identityKey(b: PullRequestBinding): string {
    return `${b.host.toLowerCase()}/${b.owner.toLowerCase()}/${b.repo.toLowerCase()}#${b.number}`;
  }

  function openExternalPr(url: string): void {
    if (window.singularity?.openExternal) {
      void window.singularity.openExternal(url);
      return;
    }
    window.open(url, '_blank', 'noopener,noreferrer');
  }

  async function handleArchive(forceDirty = false): Promise<void> {
    if (archiving || isRunning) return;
    archiving = true;
    oninteractionpin?.(true);
    errorMsg = null;
    try {
      await codeSessionsStore.archiveSession(session.id, forceDirty);
      dirtyConfirm = null;
      onclose(false);
    } catch (err) {
      const dirty = extractDirtyWorktrees(err);
      if (dirty) {
        dirtyConfirm = { action: 'archive', worktrees: dirty };
      } else {
        errorMsg = err instanceof Error ? err.message : 'Failed to archive Agent';
      }
    } finally {
      archiving = false;
    }
  }

  async function handleUnarchive(): Promise<void> {
    if (reopening) return;
    reopening = true;
    oninteractionpin?.(true);
    errorMsg = null;
    try {
      await codeSessionsStore.reopenSession(session.id);
      onclose(false);
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : 'Failed to unarchive Agent';
    } finally {
      reopening = false;
    }
  }

  function requestDeleteConfirmation(): void {
    if (deleting || isRunning) return;
    errorMsg = null;
    dirtyConfirm = null;
    confirmingDelete = true;
    oninteractionpin?.(true);
    queueMicrotask(() => cancelDeleteEl?.focus());
  }

  function cancelDeleteConfirmation(): void {
    confirmingDelete = false;
    dirtyConfirm = null;
    errorMsg = null;
    queueMicrotask(() => deleteTriggerEl?.focus());
  }

  async function confirmDelete(forceDirty = false): Promise<void> {
    if (deleting || isRunning) return;
    deleting = true;
    oninteractionpin?.(true);
    errorMsg = null;
    try {
      const deletedId = session.id;
      await codeSessionsStore.deleteSession(deletedId, forceDirty);
      confirmingDelete = false;
      dirtyConfirm = null;
      onsessiondeleted?.(deletedId);
      onclose(false);
    } catch (err) {
      const dirty = extractDirtyWorktrees(err);
      if (dirty) {
        confirmingDelete = false;
        dirtyConfirm = { action: 'delete', worktrees: dirty };
      } else {
        errorMsg = err instanceof Error ? err.message : 'Failed to delete Agent';
      }
    } finally {
      deleting = false;
    }
  }

  async function handleBindSubmit(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    const trimmed = bindRef.trim();
    if (!trimmed) {
      errorMsg = 'Enter owner/repo#number or a GitHub PR URL.';
      return;
    }
    bindingBusy = true;
    errorMsg = null;
    try {
      await codeSessionsStore.bindPullRequest(session.id, trimmed);
      bindRef = '';
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : 'Failed to bind Pull Request';
    } finally {
      bindingBusy = false;
    }
  }

  async function handleTogglePin(binding: PullRequestBinding, isPinned: boolean): Promise<void> {
    const key = `pin:${identityKey(binding)}`;
    if (prActionBusyKey) return;
    prActionBusyKey = key;
    errorMsg = null;
    try {
      if (isPinned) {
        await codeSessionsStore.unpinPullRequest(session.id);
      } else {
        await codeSessionsStore.pinPullRequest(session.id, {
          host: binding.host,
          owner: binding.owner,
          repo: binding.repo,
          number: binding.number,
        });
      }
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : 'Failed to update pin';
    } finally {
      prActionBusyKey = null;
    }
  }

  async function handleUnbind(binding: PullRequestBinding): Promise<void> {
    const key = `unbind:${identityKey(binding)}`;
    if (prActionBusyKey) return;
    prActionBusyKey = key;
    errorMsg = null;
    try {
      await codeSessionsStore.unbindPullRequest(session.id, {
        host: binding.host,
        owner: binding.owner,
        repo: binding.repo,
        number: binding.number,
      });
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : 'Failed to unbind Pull Request';
    } finally {
      prActionBusyKey = null;
    }
  }

  function handleWindowKeydown(e: KeyboardEvent): void {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onclose(true);
    }
  }
</script>

<svelte:window onkeydown={handleWindowKeydown} />

<div
  bind:this={wrapperEl}
  role="dialog"
  aria-label="Details and actions for {session.title}"
  tabindex="-1"
  style={wrapperStyle}
  class="fixed z-50 outline-none"
  onpointerenter={onpointerenter}
  onpointerleave={onpointerleave}
  onfocusout={onfocusout}
>
  <!-- Invisible hover-bridge strip across the gap between the rail row and the popover -->
  <div
    aria-hidden="true"
    class="absolute inset-y-0 w-3 {position.placement === 'right' ? '-left-3' : '-right-3'}"
  ></div>

  <div
    bind:this={cardEl}
    data-testid="code-session-popover"
    class="floating-panel max-h-[calc(100vh-16px)] overflow-y-auto rounded-2xl border border-base-content/10 bg-base-200 p-3 text-base-content outline-none"
  >
    <!-- 1. Header: wrapped title (max 2 lines) + status pill -->
    <div class="flex items-start justify-between gap-2.5">
      <h4
        class="line-clamp-2 min-w-0 flex-1 text-[13px] leading-snug font-semibold tracking-tight text-base-content"
        title={session.title}
      >
        {session.title}
      </h4>

      <span
        class="inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[10.5px] font-medium {status.tone ===
        'running'
          ? 'bg-primary/12 text-primary'
          : status.tone === 'approval'
            ? 'bg-warning/15 text-warning'
            : status.tone === 'archived'
              ? 'bg-base-300/80 text-base-content/55'
              : 'bg-base-300/70 text-base-content/60'}"
        data-testid="popover-status-pill"
      >
        <span
          class="inline-block h-1.5 w-1.5 shrink-0 rounded-full {status.tone === 'running'
            ? 'bg-primary animate-pulse'
            : status.tone === 'approval'
              ? 'bg-warning'
              : status.tone === 'archived'
                ? 'bg-base-content/35'
                : 'border border-base-content/40 bg-transparent'}"
        ></span>
        <span>{status.label}</span>
      </span>
    </div>

    <!-- 2. Compact Metadata -->
    <div class="mt-2.5 space-y-2">
      {#if branchSummary}
        <div class="flex min-w-0 items-center gap-1.5 text-[11.5px] text-base-content/70">
          <GitBranch class="h-3 w-3 shrink-0 text-base-content/40" aria-hidden="true" />
          <span class="font-mono-tabular truncate" title={branchSummary.branch}>
            {branchSummary.branch}
          </span>
          {#if branchSummary.extraMountCount > 0}
            <span
              class="font-mono-tabular shrink-0 rounded bg-base-300/80 px-1 py-0.2 text-[10px] text-base-content/50"
              title="{branchSummary.extraMountCount} additional mounted {branchSummary.extraMountCount === 1 ? 'Worktree' : 'Worktrees'}"
            >
              +{branchSummary.extraMountCount}
            </span>
          {/if}
        </div>
      {/if}

      <div class="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-base-content/50">
        <span class="font-mono-tabular">Updated {updatedRelative}</span>

        {#if checklistSummary}
          <span
            class="inline-flex items-center gap-1 {checklistSummary.isResolved
              ? 'text-success'
              : 'text-base-content/65'}"
            title="Checklist: {checklistSummary.previewText}"
          >
            <ListChecks class="h-3 w-3 shrink-0" aria-hidden="true" />
            <span class="font-mono-tabular">
              {checklistSummary.resolvedCount}/{checklistSummary.totalCount}
            </span>
          </span>
        {/if}

        {#if orderedBindings.length === 0 && !prManageOpen}
          <button
            type="button"
            onclick={() => {
              prManageOpen = true;
              oninteractionpin?.(true);
              queueMicrotask(() => bindInputEl?.focus());
            }}
            class="ml-auto inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] text-base-content/45 transition-colors hover:bg-base-300/60 hover:text-base-content/85 focus-visible:outline-2 focus-visible:outline-primary"
          >
            <Link class="h-2.5 w-2.5" aria-hidden="true" />
            <span>Link PR</span>
          </button>
        {/if}
      </div>

      <!-- SIN-3 Pull Request Glance (when linked) -->
      {#if glancePr && !prManageOpen}
        {@const iconKey = getPullRequestGlanceIconKey(glancePr.glance)}
        {@const colorClass = getPullRequestGlanceColorClass(glancePr.glance)}
        {@const glanceLabel = getPullRequestGlanceLabel(glancePr.glance)}
        <div
          class="rounded-xl border border-base-content/8 bg-base-300/35 px-2.5 py-2"
          data-testid="popover-pr-glance"
        >
          <div class="flex items-center gap-1.5">
            {#if iconKey === 'draft'}
              <GitPullRequestDraft class="h-3.5 w-3.5 shrink-0 {colorClass}" aria-hidden="true" />
            {:else if iconKey === 'merged'}
              <GitMerge class="h-3.5 w-3.5 shrink-0 {colorClass}" aria-hidden="true" />
            {:else if iconKey === 'closed'}
              <GitPullRequestClosed class="h-3.5 w-3.5 shrink-0 {colorClass}" aria-hidden="true" />
            {:else}
              <GitPullRequest class="h-3.5 w-3.5 shrink-0 {colorClass}" aria-hidden="true" />
            {/if}
            <span class="font-mono-tabular shrink-0 text-[11px] font-medium text-base-content/60">
              #{glancePr.number}
            </span>
            <span
              class="min-w-0 flex-1 truncate text-[11.5px] font-medium text-base-content/90"
              title={glancePr.title}
            >
              {truncatePrTitle(glancePr.title, 48)}
            </span>
          </div>

          <div class="mt-1 flex items-center justify-between gap-2 text-[11px]">
            <span class="font-medium {colorClass}">{glanceLabel}</span>

            <div class="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onclick={() => openExternalPr(glancePr.url)}
                class="inline-flex h-5 items-center gap-1 rounded-md px-1.5 text-[10.5px] text-base-content/60 transition-colors hover:bg-base-300/80 hover:text-base-content focus-visible:outline-2 focus-visible:outline-primary"
                title="Open #{glancePr.number} on GitHub"
                aria-label="Open Pull Request #{glancePr.number} on GitHub"
              >
                <ExternalLink class="h-2.5 w-2.5" aria-hidden="true" />
                <span>Open</span>
              </button>
              <button
                type="button"
                onclick={() => {
                  prManageOpen = true;
                  oninteractionpin?.(true);
                }}
                class="inline-flex h-5 items-center rounded-md px-1.5 text-[10.5px] text-base-content/50 transition-colors hover:bg-base-300/80 hover:text-base-content focus-visible:outline-2 focus-visible:outline-primary"
                aria-label="Manage Pull Requests"
              >
                {extraPrCount ? `${extraPrCount} more` : 'Manage'}
              </button>
            </div>
          </div>
        </div>
      {/if}

      <!-- Expanded Pull Request Management (Pin / Unpin / Unbind / Bind) -->
      {#if prManageOpen}
        <div class="rounded-xl border border-base-content/8 bg-base-300/30 p-2">
          <div class="mb-1.5 flex items-center justify-between gap-2 px-0.5">
            <span class="text-[10.5px] font-semibold tracking-wider text-base-content/50 uppercase">
              Pull Requests
            </span>
            <button
              type="button"
              onclick={() => {
                prManageOpen = false;
                errorMsg = null;
              }}
              class="rounded px-1.5 py-0.5 text-[10.5px] text-base-content/55 transition-colors hover:bg-base-300/70 hover:text-base-content"
            >
              Done
            </button>
          </div>

          {#if orderedBindings.length > 0}
            <ul class="max-h-40 space-y-1.5 overflow-y-auto pr-0.5">
              {#each orderedBindings as binding (identityKey(binding))}
                {@const iconKey = getPullRequestGlanceIconKey(binding.glance)}
                {@const colorClass = getPullRequestGlanceColorClass(binding.glance)}
                {@const glanceLabel = getPullRequestGlanceLabel(binding.glance)}
                {@const isPinned = isSamePullRequestIdentity(binding, session.pinnedPullRequest)}
                {@const key = identityKey(binding)}
                <li
                  class="rounded-lg border border-base-content/7 bg-base-200/90 px-2 py-1.5 text-[11px]"
                >
                  <div class="flex items-center gap-1.5">
                    {#if iconKey === 'draft'}
                      <GitPullRequestDraft
                        class="h-3 w-3 shrink-0 {colorClass}"
                        aria-hidden="true"
                      />
                    {:else if iconKey === 'merged'}
                      <GitMerge class="h-3 w-3 shrink-0 {colorClass}" aria-hidden="true" />
                    {:else if iconKey === 'closed'}
                      <GitPullRequestClosed
                        class="h-3 w-3 shrink-0 {colorClass}"
                        aria-hidden="true"
                      />
                    {:else}
                      <GitPullRequest class="h-3 w-3 shrink-0 {colorClass}" aria-hidden="true" />
                    {/if}
                    <span class="font-mono-tabular shrink-0 text-base-content/60">
                      #{binding.number}
                    </span>
                    <span class="min-w-0 flex-1 truncate font-medium text-base-content/90">
                      {truncatePrTitle(binding.title, 36)}
                    </span>
                    <span class="shrink-0 text-[10.5px] font-medium {colorClass}">
                      {glanceLabel}
                    </span>
                  </div>

                  <div class="mt-1.5 flex items-center justify-end gap-1 border-t border-base-content/6 pt-1">
                    <button
                      type="button"
                      onclick={() => openExternalPr(binding.url)}
                      class="inline-flex h-5 items-center gap-1 rounded px-1.5 text-[10.5px] text-base-content/60 hover:bg-base-300/70 hover:text-base-content"
                      aria-label="Open #{binding.number} {binding.title} on GitHub"
                    >
                      <ExternalLink class="h-2.5 w-2.5" />
                      <span>Open</span>
                    </button>
                    {#if ownsBinding(binding)}
                      <button
                        type="button"
                        disabled={Boolean(prActionBusyKey)}
                        onclick={() => handleTogglePin(binding, isPinned)}
                        class="inline-flex h-5 items-center gap-1 rounded px-1.5 text-[10.5px] disabled:opacity-45 {isPinned
                          ? 'bg-primary/12 text-primary hover:bg-primary/20'
                          : 'text-base-content/60 hover:bg-base-300/70 hover:text-base-content'}"
                        aria-label={isPinned
                          ? `Unpin #${binding.number} ${binding.title}`
                          : `Pin #${binding.number} ${binding.title} as primary`}
                      >
                        {#if isPinned}
                          <PinOff class="h-2.5 w-2.5" />
                          <span>Unpin</span>
                        {:else}
                          <Pin class="h-2.5 w-2.5" />
                          <span>Pin</span>
                        {/if}
                      </button>
                      <button
                        type="button"
                        disabled={Boolean(prActionBusyKey)}
                        onclick={() => handleUnbind(binding)}
                        class="inline-flex h-5 items-center gap-1 rounded px-1.5 text-[10.5px] text-base-content/55 hover:bg-error/12 hover:text-error disabled:opacity-45"
                        aria-label="Unbind #{binding.number} {binding.title}"
                      >
                        <Unlink class="h-2.5 w-2.5" />
                        <span>Unbind</span>
                      </button>
                    {/if}
                    {#if prActionBusyKey === `pin:${key}` || prActionBusyKey === `unbind:${key}`}
                      <span class="loading loading-spinner loading-xs ml-0.5 text-base-content/40"
                      ></span>
                    {/if}
                  </div>
                </li>
              {/each}
            </ul>
          {/if}

          <form onsubmit={handleBindSubmit} class="mt-2 flex items-center gap-1.5">
            <input
              bind:this={bindInputEl}
              type="text"
              bind:value={bindRef}
              placeholder="owner/repo#number or PR URL"
              aria-label="Bind Pull Request reference"
              disabled={bindingBusy}
              class="input input-xs h-7 min-w-0 flex-1 rounded-lg border border-base-content/10 bg-base-100 px-2 text-[11px] placeholder:text-base-content/35 focus:border-primary/50 focus:outline-none"
            />
            <Button
              type="submit"
              variant="secondary"
              size="xs"
              disabled={bindingBusy || !bindRef.trim()}
            >
              {bindingBusy ? '...' : 'Bind'}
            </Button>
          </form>
        </div>
      {/if}
    </div>

    {#if errorMsg}
      <p
        role="alert"
        class="mt-2 rounded-lg border border-error/25 bg-error/10 px-2.5 py-1.5 text-[11px] leading-snug text-error"
      >
        {errorMsg}
      </p>
    {/if}

    <!-- 3. Divider + Action Footer -->
    <div class="mt-2.5 border-t border-base-content/8 pt-2.5">
      {#if dirtyConfirm}
        <div class="space-y-2" data-testid="popover-dirty-confirm">
          <div class="flex items-start gap-1.5 text-[11.5px] leading-snug text-warning">
            <AlertTriangle class="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>
              Uncommitted changes in {dirtyConfirm.worktrees.length} managed
              {dirtyConfirm.worktrees.length === 1 ? 'Worktree' : 'Worktrees'}.
            </span>
          </div>

          <ul class="max-h-24 space-y-1 overflow-y-auto">
            {#each dirtyConfirm.worktrees as wt (wt.worktreeId)}
              <li
                class="rounded-lg border border-base-content/8 bg-base-300/35 px-2 py-1 text-[10.5px]"
              >
                <div class="font-mono-tabular truncate font-medium text-base-content/80">
                  {wt.branch ?? 'HEAD'}
                </div>
                <div class="font-mono-tabular text-warning/90">
                  {wt.stagedCount} staged · {wt.unstagedCount} unstaged · {wt.untrackedCount} untracked
                </div>
              </li>
            {/each}
          </ul>

          <div class="flex items-center justify-end gap-1.5">
            <button
              type="button"
              disabled={archiving || deleting}
              onclick={cancelDeleteConfirmation}
              class="rounded-lg px-2.5 py-1 text-[11.5px] font-medium text-base-content/65 transition-colors hover:bg-base-300/75 hover:text-base-content focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-45"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={archiving || deleting}
              onclick={() =>
                dirtyConfirm?.action === 'delete' ? confirmDelete(true) : handleArchive(true)}
              class="rounded-lg bg-error px-2.5 py-1 text-[11.5px] font-medium text-error-content transition-colors hover:brightness-110 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-error disabled:opacity-45"
            >
              {dirtyConfirm.action === 'delete'
                ? deleting
                  ? 'Deleting...'
                  : 'Force Delete'
                : archiving
                  ? 'Archiving...'
                  : 'Force Archive'}
            </button>
          </div>
        </div>
      {:else if confirmingDelete}
        <div
          class="flex items-center justify-between gap-2"
          data-testid="popover-delete-confirm"
        >
          <span class="text-[11.5px] font-medium text-base-content/80">Delete this Agent?</span>
          <div class="flex shrink-0 items-center gap-1.5">
            <button
              bind:this={cancelDeleteEl}
              type="button"
              disabled={deleting}
              onclick={cancelDeleteConfirmation}
              class="rounded-lg px-2.5 py-1 text-[11.5px] font-medium text-base-content/65 transition-colors hover:bg-base-300/75 hover:text-base-content focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-45"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={deleting}
              onclick={() => confirmDelete(false)}
              class="rounded-lg bg-error px-2.5 py-1 text-[11.5px] font-medium text-error-content transition-colors hover:brightness-110 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-error disabled:opacity-45"
              data-testid="popover-confirm-delete"
            >
              {deleting ? 'Deleting...' : 'Delete'}
            </button>
          </div>
        </div>
      {:else}
        <div class="flex items-center justify-between gap-2">
          {#if isArchived}
            <button
              type="button"
              disabled={reopening}
              onclick={handleUnarchive}
              class="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-[11.5px] font-medium text-base-content/75 transition-colors hover:bg-base-300/75 hover:text-base-content focus-visible:outline-2 focus-visible:outline-primary disabled:pointer-events-none disabled:opacity-40"
              title="Unarchive and restore managed Worktrees"
              data-testid="popover-unarchive-btn"
            >
              <RotateCcw class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{reopening ? 'Unarchiving...' : 'Unarchive'}</span>
            </button>
          {:else}
            <button
              type="button"
              disabled={archiving || isRunning}
              onclick={() => handleArchive(false)}
              class="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-[11.5px] font-medium text-base-content/75 transition-colors hover:bg-base-300/75 hover:text-base-content focus-visible:outline-2 focus-visible:outline-primary disabled:pointer-events-none disabled:opacity-40"
              title={isRunning
                ? 'Stop the active turn before archiving'
                : 'Archive Agent and clean up managed Worktrees'}
              data-testid="popover-archive-btn"
            >
              <Archive class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{archiving ? 'Archiving...' : 'Archive'}</span>
            </button>
          {/if}

          <button
            bind:this={deleteTriggerEl}
            type="button"
            disabled={deleting || isRunning}
            onclick={requestDeleteConfirmation}
            class="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-[11.5px] font-medium text-error/75 transition-colors hover:bg-error/12 hover:text-error focus-visible:outline-2 focus-visible:outline-error disabled:pointer-events-none disabled:opacity-40"
            title={isRunning ? 'Stop the active turn before deleting' : 'Delete Agent'}
            data-testid="popover-delete-btn"
          >
            <Trash2 class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>Delete</span>
          </button>
        </div>
      {/if}
    </div>
  </div>
</div>
