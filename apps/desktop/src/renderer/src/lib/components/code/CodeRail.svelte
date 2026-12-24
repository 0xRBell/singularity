<script lang="ts">
  import type { CodeSessionSummary } from '@singularity/contracts';
  import {
    Archive,
    Bell,
    ChevronDown,
    ChevronRight,
    FolderGit2,
    FolderPlus,
    GitMerge,
    GitPullRequest,
    GitPullRequestClosed,
    GitPullRequestDraft,
    Plus,
    SquarePen,
    Trash2,
  } from '@lucide/svelte';
  import {
    formatPrExtraCount,
    getPullRequestGlanceColorClass,
    getPullRequestGlanceIconKey,
    getPullRequestGlanceLabel,
  } from '$lib/pull-request-glance';
  import {
    flattenCodeSessionRail,
    parentGlancePullRequest,
    treePullRequestBindings,
  } from '$lib/code-session-tree';
  import { approvalsStore } from '$lib/stores/approvals.svelte';
  import { extractExistingProjectId } from '$lib/stores/code-session-events';
  import { codeSessionsStore } from '$lib/stores/code-sessions.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import CodeSessionPrDisclosure from './CodeSessionPrDisclosure.svelte';

  let showManualPathForm = $state(false);
  let manualPath = $state('');
  let registering = $state(false);
  let registerError = $state<string | null>(null);
  let expandedArchivedByProject = $state<Record<string, boolean>>({});
  let expandedTreeIds = $state<Record<string, boolean>>({});
  let deletingProjectId = $state<string | null>(null);

  let openPrSessionId = $state<string | null>(null);
  let openAnchorRect = $state<DOMRect | null>(null);
  let disclosureEl = $state<HTMLElement | null>(null);
  let closeTimer: ReturnType<typeof setTimeout> | null = null;
  let pointerInsideDisclosure = false;
  const rowWrapperEls = new Map<string, HTMLElement>();

  let openPrSession = $derived(
    openPrSessionId ? codeSessionsStore.getSession(openPrSessionId) : null,
  );

  function cancelCloseTimer(): void {
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
  }

  function openDisclosureFor(sessionId: string, el: HTMLElement | null): void {
    cancelCloseTimer();
    if (!el) return;
    openPrSessionId = sessionId;
    openAnchorRect = el.getBoundingClientRect();
  }

  $effect(() => {
    return () => {
      cancelCloseTimer();
    };
  });

  function closeDisclosure(restoreFocus = false): void {
    const previousSessionId = openPrSessionId;
    cancelCloseTimer();
    pointerInsideDisclosure = false;
    openPrSessionId = null;
    openAnchorRect = null;
    if (restoreFocus && previousSessionId) {
      const trigger = rowWrapperEls.get(previousSessionId)?.querySelector('button');
      trigger?.focus();
    }
  }

  function scheduleCloseDisclosure(): void {
    cancelCloseTimer();
    closeTimer = setTimeout(() => {
      if (!pointerInsideDisclosure) {
        openPrSessionId = null;
        openAnchorRect = null;
      }
    }, 80);
  }

  function handleFocusOut(sessionId: string, e: FocusEvent): void {
    const nextTarget = e.relatedTarget as Node | null;
    const rowEl = rowWrapperEls.get(sessionId);
    if (nextTarget && ((rowEl && rowEl.contains(nextTarget)) || (disclosureEl && disclosureEl.contains(nextTarget)))) {
      return;
    }
    if (openPrSessionId === sessionId) {
      closeDisclosure();
    }
  }

  function handleRowKeydown(sessionId: string, e: KeyboardEvent): void {
    if (e.key === 'Escape' && openPrSessionId === sessionId) {
      e.preventDefault();
      e.stopPropagation();
      closeDisclosure(true);
    }
  }

  function trackRowWrapper(node: HTMLElement, sessionId: string) {
    rowWrapperEls.set(sessionId, node);
    return {
      update(nextId: string) {
        rowWrapperEls.delete(sessionId);
        sessionId = nextId;
        rowWrapperEls.set(sessionId, node);
      },
      destroy() {
        rowWrapperEls.delete(sessionId);
      },
    };
  }

  $effect(() => {
    if (openPrSessionId && !openPrSession) {
      closeDisclosure();
    }
  });

  function toggleArchived(projectId: string): void {
    expandedArchivedByProject = {
      ...expandedArchivedByProject,
      [projectId]: !expandedArchivedByProject[projectId],
    };
  }

  function toggleTree(sessionId: string): void {
    expandedTreeIds = {
      ...expandedTreeIds,
      [sessionId]: !expandedTreeIds[sessionId],
    };
  }

  function expandedIdSet(): Set<string> {
    return new Set(Object.entries(expandedTreeIds).filter(([, open]) => open).map(([id]) => id));
  }

  function runtimeDotClass(runtimeState: 'idle' | 'running' | 'waiting_approval'): string {
    if (runtimeState === 'running') return 'bg-primary animate-pulse';
    if (runtimeState === 'waiting_approval') return 'bg-warning';
    return 'border border-base-content/35 bg-transparent';
  }

  async function doRegisterPath(rawPath: string): Promise<void> {
    const trimmed = rawPath.trim();
    if (!trimmed) {
      registerError = 'Enter a path to a local git repository.';
      return;
    }
    registering = true;
    registerError = null;
    try {
      const project = await codeSessionsStore.registerProject(trimmed);
      manualPath = '';
      showManualPathForm = false;
      uiStore.selectedProjectId = project.id;
    } catch (err) {
      const existingId = extractExistingProjectId(err);
      if (existingId) {
        const existing = codeSessionsStore.projects.find((p) => p.id === existingId);
        registerError = existing
          ? `Already registered as "${existing.name}".`
          : 'This repository is already registered.';
      } else {
        registerError = err instanceof Error ? err.message : 'Failed to register project';
      }
    } finally {
      registering = false;
    }
  }

  async function handleRegisterClick(): Promise<void> {
    registerError = null;
    if (window.singularity?.selectDirectory) {
      try {
        const selected = await window.singularity.selectDirectory();
        if (selected) {
          await doRegisterPath(selected);
        }
      } catch (err) {
        registerError = err instanceof Error ? err.message : 'Failed to open folder picker';
      }
      return;
    }
    showManualPathForm = !showManualPathForm;
  }

  async function handleManualSubmit(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    await doRegisterPath(manualPath);
  }

  async function handleSelectSession(sessionId: string, projectId: string): Promise<void> {
    uiStore.selectCodeSession(sessionId, projectId);
    await codeSessionsStore.openSession(sessionId).catch(() => {});
  }

  async function handleDeleteProject(projectId: string): Promise<void> {
    if (deletingProjectId) return;
    deletingProjectId = projectId;
    registerError = null;
    try {
      const prunedSessionIds = await codeSessionsStore.deleteProject(projectId);
      if (uiStore.selectedProjectId === projectId) {
        uiStore.selectedProjectId = null;
      }
      if (
        uiStore.selectedCodeSessionId &&
        prunedSessionIds.includes(uiStore.selectedCodeSessionId)
      ) {
        uiStore.selectedCodeSessionId = null;
      }
    } catch (err) {
      registerError = err instanceof Error ? err.message : 'Failed to remove project';
    } finally {
      deletingProjectId = null;
    }
  }
</script>

<!-- Primary Code surface shortcuts -->
<div class="space-y-0.5 px-2.5 pb-3">
  {#if codeSessionsStore.projects.length > 0}
    {@const isNewDraft =
      uiStore.activeView === 'chat' &&
      uiStore.activeSurface === 'code' &&
      !uiStore.selectedCodeSessionId}
    <button
      type="button"
      onclick={() => uiStore.openNewCodeSession()}
      class="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-left transition-colors {isNewDraft
        ? 'bg-base-300/90 font-medium text-base-content'
        : 'text-base-content/70 hover:bg-base-300/50 hover:text-base-content'}"
    >
      <SquarePen class="h-4 w-4 shrink-0 opacity-75" />
      <span>New Session</span>
    </button>
  {/if}

  <button
    type="button"
    onclick={() => uiStore.setView('approvals')}
    class="flex w-full items-center justify-between rounded-xl px-2.5 py-1.5 text-left transition-colors {uiStore.activeView ===
    'approvals'
      ? 'bg-base-300/90 font-medium text-base-content'
      : 'text-base-content/70 hover:bg-base-300/50 hover:text-base-content'}"
  >
    <span class="flex items-center gap-2.5">
      <Bell class="h-4 w-4 shrink-0 opacity-75" />
      <span>Approvals</span>
    </span>
    {#if approvalsStore.pendingCount > 0}
      <span
        class="font-mono-tabular inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-warning/18 px-1.5 text-[10px] font-semibold text-warning"
      >
        {approvalsStore.pendingCount}
      </span>
    {/if}
  </button>
</div>

<div class="mx-3.5 h-px bg-base-content/6"></div>

<!-- Projects & Code Sessions tree -->
<div class="min-h-0 flex-1 space-y-3 overflow-y-auto px-2.5 py-3">
  <div class="flex items-center justify-between px-2.5 pb-0.5">
    <span class="text-[11px] font-medium tracking-wide text-base-content/40 uppercase">
      Projects
    </span>
    <div class="flex items-center gap-0.5">
      {#if window.singularity?.selectDirectory}
        <button
          type="button"
          onclick={() => {
            registerError = null;
            showManualPathForm = !showManualPathForm;
          }}
          class="flex h-5 w-5 items-center justify-center rounded-md text-base-content/40 transition-colors hover:bg-base-300/70 hover:text-base-content"
          title="Enter repository path manually"
          aria-label="Enter repository path manually"
        >
          <FolderPlus class="h-3 w-3" />
        </button>
      {/if}
      <button
        type="button"
        disabled={registering}
        onclick={handleRegisterClick}
        class="flex h-5 w-5 items-center justify-center rounded-md text-base-content/45 transition-colors hover:bg-base-300/70 hover:text-base-content disabled:opacity-45"
        title="Register git repository"
        aria-label="Register Project"
      >
        <Plus class="h-3.5 w-3.5" />
      </button>
    </div>
  </div>

  {#if showManualPathForm}
    <form
      onsubmit={handleManualSubmit}
      class="mx-1 space-y-2 rounded-xl border border-base-content/8 bg-base-100/80 p-2.5"
    >
      <input
        type="text"
        bind:value={manualPath}
        placeholder="/path/to/git-repo"
        aria-label="Git repository path"
        disabled={registering}
        class="input input-xs font-mono-tabular h-7 w-full rounded-lg bg-base-200/80 text-[11px]"
      />
      <div class="flex items-center justify-end gap-1.5">
        <Button
          variant="ghost"
          size="xs"
          onclick={() => {
            showManualPathForm = false;
            registerError = null;
          }}
        >
          Cancel
        </Button>
        <Button type="submit" variant="primary" size="xs" disabled={registering || !manualPath.trim()}>
          {registering ? 'Adding...' : 'Add'}
        </Button>
      </div>
    </form>
  {/if}

  {#if registerError}
    <div
      role="alert"
      class="mx-1 rounded-xl border border-error/25 bg-error/10 px-2.5 py-2 text-[11px] leading-snug text-error"
    >
      {registerError}
    </div>
  {/if}

  {#if codeSessionsStore.projects.length === 0}
    <div class="mx-1 rounded-xl border border-base-content/7 bg-base-100/60 p-3.5 text-center">
      <div
        class="mx-auto flex h-8 w-8 items-center justify-center rounded-xl bg-base-200 text-base-content/45"
      >
        <FolderGit2 class="h-4 w-4" />
      </div>
      <p class="mt-2 text-[12px] font-medium text-base-content/80">No Projects yet</p>
      <p class="mt-1 text-[11px] leading-snug text-base-content/45">
        Register a local git repository to start a Code Session.
      </p>
      <div class="mt-3">
        <Button
          variant="secondary"
          size="xs"
          disabled={registering}
          onclick={handleRegisterClick}
        >
          <FolderPlus class="h-3 w-3" />
          {registering ? 'Registering...' : 'Register Project'}
        </Button>
      </div>
    </div>
  {:else}
    <div class="space-y-3">
      {#each codeSessionsStore.projects as project (project.id)}
        {@const activeList = codeSessionsStore.activeSessionsForProject(project.id)}
        {@const archivedList = codeSessionsStore.archivedSessionsForProject(project.id)}
        {@const archivedOpen = Boolean(expandedArchivedByProject[project.id])}
        {@const activeRows = flattenCodeSessionRail(codeSessionsStore.sessions, {
          projectId: project.id,
          archived: false,
          expandedIds: expandedIdSet(),
        })}
        {@const archivedRows = flattenCodeSessionRail(codeSessionsStore.sessions, {
          projectId: project.id,
          archived: true,
          expandedIds: expandedIdSet(),
        })}
        <div class="space-y-0.5">
          <div class="group flex items-center justify-between gap-1 px-2.5 py-1">
            <span class="flex min-w-0 items-center gap-1.5 text-[12px] font-medium text-base-content/85">
              <FolderGit2 class="h-3.5 w-3.5 shrink-0 text-base-content/45" />
              <span class="truncate" title={project.rootPath}>{project.name}</span>
            </span>
            <div class="flex shrink-0 items-center gap-0.5">
              {#if activeList.length === 0}
                <button
                  type="button"
                  disabled={deletingProjectId === project.id}
                  onclick={() => handleDeleteProject(project.id)}
                  class="hidden h-5 w-5 items-center justify-center rounded-md text-base-content/40 transition-colors hover:bg-error/15 hover:text-error group-hover:inline-flex"
                  title="Remove Project"
                  aria-label="Remove {project.name}"
                >
                  <Trash2 class="h-3 w-3" />
                </button>
              {/if}
              <button
                type="button"
                onclick={() => uiStore.openNewCodeSession(project.id)}
                class="flex h-5 w-5 items-center justify-center rounded-md text-base-content/45 transition-colors hover:bg-base-300/70 hover:text-base-content"
                title="New Session in {project.name}"
                aria-label="New Session in {project.name}"
              >
                <Plus class="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {#if activeList.length === 0}
            <button
              type="button"
              onclick={() => uiStore.openNewCodeSession(project.id)}
              class="flex w-full items-center gap-2 rounded-xl px-4 py-1.5 text-left text-[12px] text-base-content/45 transition-colors hover:bg-base-300/45 hover:text-base-content/80"
            >
              <Plus class="h-3 w-3" />
              <span>New Session</span>
            </button>
          {:else}
            {#each activeRows as row (row.session.id)}
              {@render sessionRow(row.session, project.id, false, row)}
            {/each}
          {/if}

          {#if archivedList.length > 0}
            <div>
              <button
                type="button"
                onclick={() => toggleArchived(project.id)}
                aria-expanded={archivedOpen}
                class="flex w-full items-center gap-1.5 rounded-xl px-4 py-1 text-left text-[11.5px] text-base-content/45 transition-colors hover:bg-base-300/40 hover:text-base-content/75"
              >
                {#if archivedOpen}
                  <ChevronDown class="h-3 w-3 shrink-0" />
                {:else}
                  <ChevronRight class="h-3 w-3 shrink-0" />
                {/if}
                <Archive class="h-3 w-3 shrink-0 opacity-75" />
                <span>Archived</span>
                <span class="font-mono-tabular ml-auto text-[10px] opacity-70">
                  {archivedList.length}
                </span>
              </button>

              {#if archivedOpen}
                <div class="mt-0.5 space-y-0.5 pl-3">
                  {#each archivedRows as row (row.session.id)}
                    {@render sessionRow(row.session, project.id, true, row)}
                  {/each}
                </div>
              {/if}
            </div>
          {/if}
        </div>
      {/each}
    </div>
  {/if}
</div>

{#snippet sessionRow(
  session: CodeSessionSummary,
  projectId: string,
  isArchived: boolean,
  row: { depth: number; childCount: number; expanded: boolean; parentBadge: string | null },
)}
  {@const selected =
    uiStore.activeView === 'chat' &&
    uiStore.activeSurface === 'code' &&
    uiStore.selectedCodeSessionId === session.id}
  {@const pendingCount = isArchived ? 0 : approvalsStore.pendingForCodeSession(session.id).length}
  {@const primaryPr = parentGlancePullRequest(session, codeSessionsStore.sessions)}
  {@const extraPrCount = primaryPr
    ? formatPrExtraCount(treePullRequestBindings(session, codeSessionsStore.sessions).length)
    : null}
  {@const prLabel = primaryPr ? getPullRequestGlanceLabel(primaryPr.glance) : null}
  {@const prColor = primaryPr ? getPullRequestGlanceColorClass(primaryPr.glance) : ''}
  {@const prIconKey = primaryPr ? getPullRequestGlanceIconKey(primaryPr.glance) : null}
  {@const accessibleLabel = primaryPr && prLabel
    ? `${session.title}, Pull Request ${prLabel}${extraPrCount ? `, ${extraPrCount} more` : ''}`
    : session.title}
  <div
    use:trackRowWrapper={session.id}
    role="group"
    aria-label={session.title}
    class="relative"
    onpointerenter={(e) => openDisclosureFor(session.id, e.currentTarget as HTMLElement)}
    onpointerleave={() => scheduleCloseDisclosure()}
    onfocusin={(e) => openDisclosureFor(session.id, e.currentTarget as HTMLElement)}
    onfocusout={(e) => handleFocusOut(session.id, e)}
  >
    <div
      class="flex w-full items-center gap-0.5 rounded-xl {selected
        ? isArchived
          ? 'bg-base-300/80'
          : 'bg-base-300/90'
        : ''}"
      style:padding-left="{8 + row.depth * 12}px"
    >
      {#if row.childCount > 0}
        <button
          type="button"
          class="flex h-5 w-5 shrink-0 items-center justify-center rounded text-base-content/45 hover:text-base-content"
          aria-label={row.expanded ? 'Collapse children' : 'Expand children'}
          aria-expanded={row.expanded}
          onclick={() => toggleTree(session.id)}
        >
          {#if row.expanded}
            <ChevronDown class="h-3 w-3" />
          {:else}
            <ChevronRight class="h-3 w-3" />
          {/if}
        </button>
      {:else}
        <span class="inline-block w-5 shrink-0"></span>
      {/if}
    <button
      type="button"
      aria-label={accessibleLabel}
      onclick={() => handleSelectSession(session.id, projectId)}
      onkeydown={(e) => handleRowKeydown(session.id, e)}
      class="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-xl px-2 text-left transition-colors {isArchived
        ? 'py-1 text-[12px]'
        : 'py-1.5 text-[12.5px]'} {selected
        ? isArchived
          ? 'font-medium text-base-content/90'
          : 'font-medium text-base-content'
        : isArchived
          ? 'text-base-content/50 hover:bg-base-300/45 hover:text-base-content/80'
          : 'text-base-content/72 hover:bg-base-300/50 hover:text-base-content'}"
    >
      <span class="flex min-w-0 items-center gap-2">
        <span
          class="inline-block h-1.5 w-1.5 shrink-0 rounded-full {isArchived
            ? 'bg-base-content/25'
            : runtimeDotClass(session.runtimeState)}"
        ></span>
        <span class="truncate">{session.title}</span>
        {#if row.parentBadge}
          <span class="truncate text-[10px] text-base-content/40">{row.parentBadge}</span>
        {/if}
      </span>

      <span class="flex shrink-0 items-center gap-1.5">
        {#if primaryPr && prIconKey && prLabel}
          <span
            class="inline-flex items-center gap-0.5 {prColor}"
            title="PR #{primaryPr.number}: {prLabel}"
          >
            {#if prIconKey === 'draft'}
              <GitPullRequestDraft class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            {:else if prIconKey === 'merged'}
              <GitMerge class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            {:else if prIconKey === 'closed'}
              <GitPullRequestClosed class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            {:else}
              <GitPullRequest class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            {/if}
            {#if extraPrCount}
              <span class="font-mono-tabular text-[10px] text-base-content/45">
                {extraPrCount}
              </span>
            {/if}
          </span>
        {/if}
        {#if pendingCount > 0}
          <span
            class="font-mono-tabular inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-warning/18 px-1 text-[9.5px] font-semibold text-warning"
          >
            {pendingCount}
          </span>
        {/if}
      </span>
    </button>
    </div>

    {#if openPrSessionId === session.id && openAnchorRect}
      <CodeSessionPrDisclosure
        {session}
        anchorRect={openAnchorRect}
        onclose={() => closeDisclosure(true)}
        onpanelref={(el) => {
          disclosureEl = el;
        }}
        onpointerenter={() => {
          pointerInsideDisclosure = true;
          cancelCloseTimer();
        }}
        onpointerleave={() => {
          pointerInsideDisclosure = false;
          scheduleCloseDisclosure();
        }}
        onfocusout={(e) => handleFocusOut(session.id, e)}
      />
    {/if}
  </div>
{/snippet}
