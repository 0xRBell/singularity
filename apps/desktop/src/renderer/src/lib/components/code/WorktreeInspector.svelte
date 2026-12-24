<script lang="ts">
  import type {
    CodeSessionSummary,
    WorktreeDiffResponse,
    WorktreeFileEntry,
  } from '@singularity/contracts';
  import {
    ChevronDown,
    ChevronRight,
    ExternalLink,
    File,
    FileDiff,
    Folder,
    FolderOpen,
    GitBranch,
    GitPullRequest,
    Plus,
    RefreshCw,
    Upload,
    X,
  } from '@lucide/svelte';
  import { daemonClient } from '$lib/api/client';
  import { childrenOf } from '$lib/code-session-tree';
  import { codeSessionsStore } from '$lib/stores/code-sessions.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';
  import Button from '$lib/components/ui/Button.svelte';

  interface Props {
    session: CodeSessionSummary;
  }

  let { session }: Props = $props();

  let selectedWorktreeId = $state<string>('');
  let subTab = $state<'files' | 'diff'>('files');
  let showAddMount = $state(false);
  let mountProjectId = $state('');
  let mountCreateWorktree = $state(true);
  let mountWorktreeId = $state('');
  let mountBranch = $state('');
  let mountBaseBranch = $state('');
  let addingMount = $state(false);
  let mountError = $state<string | null>(null);
  let removingWorktreeId = $state<string | null>(null);

  // Files state (lazy directory tree)
  let rootEntries = $state<WorktreeFileEntry[]>([]);
  let childrenByPath = $state<Record<string, WorktreeFileEntry[]>>({});
  let expandedPaths = $state<Record<string, boolean>>({});
  let loadingPaths = $state<Record<string, boolean>>({});
  let loadingRootFiles = $state(false);
  let filesError = $state<string | null>(null);

  // Diff state
  let diff = $state<WorktreeDiffResponse | null>(null);
  let loadingDiff = $state(false);
  let diffError = $state<string | null>(null);

  // Push & PR action state
  let pushingBranch = $state(false);
  let gitActionError = $state<string | null>(null);
  let gitActionNotice = $state<string | null>(null);
  let showPrForm = $state(false);
  let prTitle = $state('');
  let prBody = $state('');
  let prDraft = $state(false);
  let prPushFirst = $state(true);
  let submittingPr = $state(false);
  let combiningPr = $state(false);
  let combineError = $state<string | null>(null);

  let selectedMount = $derived(
    session.mounts.find((m) => m.worktreeId === selectedWorktreeId) ?? session.mounts[0] ?? null,
  );
  let selectedProject = $derived(
    selectedMount
      ? (codeSessionsStore.projects.find((p) => p.id === selectedMount.worktree.projectId) ?? null)
      : null,
  );
  let isDetachedOrDefaultBranch = $derived(
    !selectedMount?.worktree.branch ||
      (selectedProject?.defaultBranch !== undefined &&
        selectedMount.worktree.branch === selectedProject.defaultBranch),
  );
  let prResponse = $derived(codeSessionsStore.prStatusBySession[session.id] ?? null);
  let refreshingPr = $derived(Boolean(codeSessionsStore.refreshingPrBySession[session.id]));
  let selectedPr = $derived(
    selectedMount && prResponse?.ghAvailable
      ? (prResponse.worktrees[selectedMount.worktreeId] ?? null)
      : null,
  );
  let isRunning = $derived(
    session.runtimeState === 'running' || session.runtimeState === 'waiting_approval',
  );
  let mountProject = $derived(
    codeSessionsStore.projects.find((p) => p.id === mountProjectId) ?? null,
  );
  let childSessions = $derived(childrenOf(codeSessionsStore.sessions, session.id, 'active'));

  // Keep selectedWorktreeId valid when session or mounts change
  $effect(() => {
    const valid = session.mounts.some((m) => m.worktreeId === selectedWorktreeId);
    if (!valid) {
      selectedWorktreeId = session.mounts[0]?.worktreeId ?? '';
    }
  });

  $effect(() => {
    if (!mountProjectId && codeSessionsStore.projects.length > 0) {
      mountProjectId =
        selectedMount?.worktree.projectId ?? codeSessionsStore.projects[0]!.id;
    }
  });

  $effect(() => {
    if (!mountCreateWorktree && !mountWorktreeId && mountProject) {
      mountWorktreeId =
        mountProject.primaryWorktreeId ?? mountProject.worktrees[0]?.id ?? '';
    }
  });

  // Load files/diff whenever selected worktree or tab changes
  let lastLoadKey = '';
  $effect(() => {
    const wtId = selectedMount?.worktreeId ?? '';
    if (!wtId) return;
    const key = `${session.id}:${wtId}:${subTab}`;
    if (key === lastLoadKey) return;
    lastLoadKey = key;

    if (subTab === 'files') {
      void loadRootFiles(wtId);
    } else {
      void loadDiff(wtId);
    }
  });

  async function loadRootFiles(wtId: string): Promise<void> {
    loadingRootFiles = true;
    filesError = null;
    rootEntries = [];
    childrenByPath = {};
    expandedPaths = {};
    try {
      const res = await daemonClient.listWorktreeFiles(session.id, wtId, '');
      rootEntries = res.entries;
    } catch (err) {
      filesError = err instanceof Error ? err.message : 'Failed to list worktree files';
    } finally {
      loadingRootFiles = false;
    }
  }

  async function toggleDir(entry: WorktreeFileEntry): Promise<void> {
    if (entry.kind !== 'directory' || !selectedMount) return;
    const currentlyOpen = Boolean(expandedPaths[entry.path]);
    if (currentlyOpen) {
      expandedPaths = { ...expandedPaths, [entry.path]: false };
      return;
    }
    expandedPaths = { ...expandedPaths, [entry.path]: true };
    if (childrenByPath[entry.path]) return;

    loadingPaths = { ...loadingPaths, [entry.path]: true };
    try {
      const res = await daemonClient.listWorktreeFiles(
        session.id,
        selectedMount.worktreeId,
        entry.path,
      );
      childrenByPath = { ...childrenByPath, [entry.path]: res.entries };
    } catch (err) {
      filesError = err instanceof Error ? err.message : 'Failed to expand directory';
    } finally {
      const next = { ...loadingPaths };
      delete next[entry.path];
      loadingPaths = next;
    }
  }

  async function loadDiff(wtId: string): Promise<void> {
    loadingDiff = true;
    diffError = null;
    try {
      diff = await daemonClient.getWorktreeDiff(session.id, wtId);
    } catch (err) {
      diff = null;
      diffError = err instanceof Error ? err.message : 'Failed to load diff';
    } finally {
      loadingDiff = false;
    }
  }

  function handleRefreshActive(): void {
    if (!selectedMount) return;
    if (subTab === 'files') {
      void loadRootFiles(selectedMount.worktreeId);
    } else {
      void loadDiff(selectedMount.worktreeId);
    }
  }

  async function handleRefreshPr(): Promise<void> {
    await codeSessionsStore.refreshPrStatus(session.id, true);
  }

  async function handleCombinePr(): Promise<void> {
    if (combiningPr || childSessions.length === 0) return;
    combiningPr = true;
    combineError = null;
    try {
      await codeSessionsStore.combinePullRequest(session.id, {
        childSessionIds: childSessions.map((child) => child.id),
      });
    } catch (err) {
      combineError = err instanceof Error ? err.message : 'Failed to combine Pull Requests';
    } finally {
      combiningPr = false;
    }
  }

  async function handlePushBranch(): Promise<void> {
    if (!selectedMount || pushingBranch || isDetachedOrDefaultBranch) return;
    pushingBranch = true;
    gitActionError = null;
    gitActionNotice = null;
    try {
      const res = await daemonClient.pushWorktreeBranch(session.id, selectedMount.worktreeId);
      gitActionNotice = `Pushed ${res.branch} to ${res.remote}`;
      await codeSessionsStore.refreshPrStatus(session.id, true);
    } catch (err) {
      gitActionError = err instanceof Error ? err.message : 'Failed to push branch';
    } finally {
      pushingBranch = false;
    }
  }

  function openPrFormToggle(): void {
    gitActionError = null;
    gitActionNotice = null;
    if (!showPrForm) {
      prTitle = selectedPr?.title ?? session.title ?? '';
      prBody = '';
      prDraft = selectedPr?.isDraft ?? false;
      prPushFirst = true;
    }
    showPrForm = !showPrForm;
  }

  async function handleSubmitPr(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    if (!selectedMount || submittingPr || !prTitle.trim() || isDetachedOrDefaultBranch) return;
    submittingPr = true;
    gitActionError = null;
    gitActionNotice = null;
    try {
      const res = await daemonClient.openOrEditPullRequest(session.id, selectedMount.worktreeId, {
        title: prTitle.trim(),
        ...(prBody.trim() ? { body: prBody.trim() } : {}),
        ...(selectedPr?.state === 'OPEN' ? {} : { draft: prDraft }),
        pushFirst: prPushFirst,
      });
      showPrForm = false;
      gitActionNotice = `${res.action === 'created' ? 'Opened' : 'Updated'} PR #${res.prStatus.number}`;
      await codeSessionsStore.refreshPrStatus(session.id, true);
    } catch (err) {
      gitActionError = err instanceof Error ? err.message : 'Failed to open pull request';
    } finally {
      submittingPr = false;
    }
  }

  async function handleAddMount(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    if (!mountProjectId || addingMount) return;
    addingMount = true;
    mountError = null;
    try {
      await codeSessionsStore.addMount(session.id, {
        projectId: mountProjectId,
        createWorktree: mountCreateWorktree,
        ...(mountCreateWorktree && mountBaseBranch.trim()
          ? { baseBranch: mountBaseBranch.trim() }
          : {}),
        ...(mountCreateWorktree && mountBranch.trim()
          ? { branch: mountBranch.trim() }
          : {}),
        ...(!mountCreateWorktree && mountWorktreeId
          ? { worktreeId: mountWorktreeId }
          : {}),
      });
      showAddMount = false;
      mountBranch = '';
      mountBaseBranch = '';
    } catch (err) {
      mountError = err instanceof Error ? err.message : 'Failed to mount Worktree';
    } finally {
      addingMount = false;
    }
  }

  async function handleRemoveMount(worktreeId: string): Promise<void> {
    if (removingWorktreeId || session.mounts.length <= 1 || isRunning) return;
    removingWorktreeId = worktreeId;
    mountError = null;
    try {
      await codeSessionsStore.removeMount(session.id, worktreeId);
    } catch (err) {
      mountError = err instanceof Error ? err.message : 'Failed to unmount Worktree';
    } finally {
      removingWorktreeId = null;
    }
  }

  function openPrUrl(e: MouseEvent, url: string): void {
    if (window.singularity?.openExternal) {
      e.preventDefault();
      void window.singularity.openExternal(url);
    }
  }

  function diffLineClass(line: string): string {
    if (line.startsWith('+') && !line.startsWith('+++')) return 'bg-success/10 text-success';
    if (line.startsWith('-') && !line.startsWith('---')) return 'bg-error/10 text-error';
    if (line.startsWith('@@')) return 'text-primary';
    if (line.startsWith('diff --git')) return 'font-semibold text-base-content/90';
    return 'text-base-content/75';
  }
</script>

{#snippet fileRows(entries: WorktreeFileEntry[], depth: number)}
  {#each entries as entry (entry.path)}
    {@const isDir = entry.kind === 'directory'}
    {@const open = Boolean(expandedPaths[entry.path])}
    {@const loadingChild = Boolean(loadingPaths[entry.path])}
    <button
      type="button"
      onclick={() => (isDir ? toggleDir(entry) : undefined)}
      style:padding-left="{8 + depth * 12}px"
      class="flex w-full items-center gap-1.5 rounded-lg py-1 pr-2 text-left text-[11.5px] transition-colors {isDir
        ? 'text-base-content/80 hover:bg-base-200/80'
        : 'cursor-default text-base-content/65'}"
    >
      {#if isDir}
        {#if open}
          <ChevronDown class="h-3 w-3 shrink-0 opacity-50" />
          <FolderOpen class="h-3.5 w-3.5 shrink-0 text-primary/75" />
        {:else}
          <ChevronRight class="h-3 w-3 shrink-0 opacity-50" />
          <Folder class="h-3.5 w-3.5 shrink-0 text-primary/65" />
        {/if}
      {:else}
        <span class="w-3 shrink-0"></span>
        <File class="h-3 w-3 shrink-0 opacity-45" />
      {/if}
      <span class="font-mono-tabular truncate">{entry.name}</span>
      {#if loadingChild}
        <span class="loading loading-spinner loading-xs ml-auto text-primary"></span>
      {/if}
    </button>
    {#if isDir && open && childrenByPath[entry.path]}
      {@render fileRows(childrenByPath[entry.path]!, depth + 1)}
    {/if}
  {/each}
{/snippet}

<div class="flex min-h-0 flex-1 flex-col gap-2.5 text-[12px]">
  <!-- Mounted Worktrees switcher + Add Worktree -->
  <div class="space-y-1.5">
    <div class="flex items-center justify-between gap-2 px-0.5">
      <span class="text-[11px] font-medium tracking-wide text-base-content/45 uppercase">
        Worktrees ({session.mounts.length})
      </span>
      <button
        type="button"
        onclick={() => {
          mountError = null;
          showAddMount = !showAddMount;
        }}
        class="inline-flex items-center gap-1 rounded-lg px-1.5 py-0.5 text-[11px] font-medium text-base-content/60 transition-colors hover:bg-base-300/70 hover:text-base-content"
        title="Add Worktree"
      >
        <Plus class="h-3 w-3" />
        <span>Add Worktree</span>
      </button>
    </div>

    {#if showAddMount}
      <form
        onsubmit={handleAddMount}
        class="space-y-2 rounded-xl border border-base-content/8 bg-base-100/80 p-2.5"
      >
        <select
          bind:value={mountProjectId}
          onchange={() => (mountWorktreeId = '')}
          class="select select-xs h-7 w-full rounded-lg bg-base-200 text-[11px]"
          aria-label="Project to mount"
        >
          {#each codeSessionsStore.projects as proj (proj.id)}
            <option value={proj.id}>{proj.name}</option>
          {/each}
        </select>

        <label class="flex cursor-pointer items-center gap-2 text-[11px] text-base-content/75">
          <input
            type="checkbox"
            bind:checked={mountCreateWorktree}
            class="checkbox checkbox-xs checkbox-primary rounded"
          />
          <span>Create managed worktree</span>
        </label>

        {#if mountCreateWorktree}
          <input
            type="text"
            bind:value={mountBaseBranch}
            placeholder="Base branch (optional)"
            class="input input-xs font-mono-tabular h-7 w-full rounded-lg bg-base-200 text-[11px]"
          />
          <input
            type="text"
            bind:value={mountBranch}
            placeholder="Branch name (optional)"
            class="input input-xs font-mono-tabular h-7 w-full rounded-lg bg-base-200 text-[11px]"
          />
        {:else if mountProject}
          <select
            bind:value={mountWorktreeId}
            class="select select-xs font-mono-tabular h-7 w-full rounded-lg bg-base-200 text-[11px]"
          >
            {#each mountProject.worktrees as wt (wt.id)}
              <option value={wt.id}>{wt.branch ?? 'HEAD'} — {wt.origin}</option>
            {/each}
          </select>
        {/if}

        {#if mountError}
          <div class="text-[10.5px] text-error">{mountError}</div>
        {/if}

        <div class="flex justify-end gap-1.5">
          <Button variant="ghost" size="xs" onclick={() => (showAddMount = false)}>Cancel</Button>
          <Button type="submit" variant="primary" size="xs" disabled={addingMount}>
            {addingMount ? 'Mounting...' : 'Mount'}
          </Button>
        </div>
      </form>
    {/if}

    <div class="space-y-1">
      {#each session.mounts as mount (mount.worktreeId)}
        {@const active = selectedMount?.worktreeId === mount.worktreeId}
        <div
          class="flex items-center justify-between gap-1 rounded-xl border px-2.5 py-1.5 transition-colors {active
            ? 'border-primary/30 bg-base-100 text-base-content'
            : 'border-base-content/6 bg-base-100/50 text-base-content/65 hover:bg-base-100/80 hover:text-base-content'}"
        >
          <button
            type="button"
            onclick={() => (selectedWorktreeId = mount.worktreeId)}
            class="flex min-w-0 flex-1 items-center gap-1.5 text-left"
          >
            <GitBranch class="h-3 w-3 shrink-0 {active ? 'text-primary' : 'opacity-60'}" />
            <span class="font-mono-tabular truncate text-[11.5px] font-medium">
              {mount.worktree.branch ?? 'HEAD'}
            </span>
          </button>

          <div class="flex shrink-0 items-center gap-1">
            <span
              class="font-mono-tabular rounded bg-base-200 px-1 py-0.5 text-[9.5px] text-base-content/50"
            >
              {mount.worktree.origin}
            </span>
            <span
              class="font-mono-tabular rounded px-1 py-0.5 text-[9.5px] {mount.role === 'writer'
                ? 'bg-primary/15 text-primary'
                : 'bg-base-200 text-base-content/45'}"
            >
              {mount.role}
            </span>
            {#if session.mounts.length > 1}
              <button
                type="button"
                disabled={isRunning || removingWorktreeId === mount.worktreeId}
                onclick={() => handleRemoveMount(mount.worktreeId)}
                class="flex h-4 w-4 items-center justify-center rounded text-base-content/40 hover:bg-error/15 hover:text-error disabled:opacity-30"
                title="Unmount Worktree"
                aria-label="Unmount Worktree"
              >
                <X class="h-3 w-3" />
              </button>
            {/if}
          </div>
        </div>
      {/each}
    </div>
  </div>

  <!-- PR status row (per spec §4: quietly omit PR badge when ghAvailable === false or no PR) -->
  {#if selectedMount}
    <div class="rounded-xl border border-base-content/7 bg-base-100/75 px-3 py-2">
      <div class="flex items-center justify-between gap-2">
        <div class="flex min-w-0 items-center gap-1.5">
          <GitBranch class="h-3.5 w-3.5 shrink-0 text-base-content/45" />
          <span class="font-mono-tabular truncate text-[11.5px] font-medium text-base-content">
            {selectedMount.worktree.branch ?? 'HEAD (detached)'}
          </span>
        </div>
        <button
          type="button"
          disabled={refreshingPr}
          onclick={handleRefreshPr}
          class="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-base-content/50 transition-colors hover:bg-base-200 hover:text-base-content disabled:opacity-40"
          title="Refresh PR status"
          aria-label="Refresh PR status"
        >
          <RefreshCw class="h-3 w-3 {refreshingPr ? 'animate-spin' : ''}" />
        </button>
      </div>

      {#if selectedPr}
        <div class="mt-2 space-y-1.5 border-t border-base-content/6 pt-2">
          <div class="flex items-center justify-between gap-2">
            <a
              href={selectedPr.url}
              target="_blank"
              rel="noopener noreferrer"
              onclick={(e) => openPrUrl(e, selectedPr.url)}
              class="inline-flex min-w-0 items-center gap-1 text-[11.5px] font-medium text-primary hover:underline"
            >
              <GitPullRequest class="h-3.5 w-3.5 shrink-0" />
              <span class="font-mono-tabular shrink-0">#{selectedPr.number}</span>
              <span class="truncate">{selectedPr.title}</span>
              <ExternalLink class="h-2.5 w-2.5 shrink-0 opacity-70" />
            </a>
          </div>
          <div class="flex flex-wrap items-center gap-1.5">
            <Badge
              tone={selectedPr.state === 'MERGED'
                ? 'accent'
                : selectedPr.state === 'OPEN' && !selectedPr.isDraft
                  ? 'ok'
                  : 'neutral'}
              class="px-2 py-0.5 text-[10px]"
            >
              {selectedPr.isDraft ? 'Draft' : selectedPr.state}
            </Badge>
            {#if selectedPr.checksStatus && selectedPr.checksStatus !== 'unknown'}
              <Badge
                tone={selectedPr.checksStatus === 'passing'
                  ? 'ok'
                  : selectedPr.checksStatus === 'failing'
                    ? 'err'
                    : 'warn'}
                class="px-2 py-0.5 text-[10px]"
              >
                Checks {selectedPr.checksStatus}
              </Badge>
            {/if}
          </div>
        </div>
      {/if}

      <div class="mt-2 flex flex-wrap items-center gap-1.5 border-t border-base-content/6 pt-2">
        <Button
          variant="secondary"
          size="xs"
          disabled={pushingBranch || isDetachedOrDefaultBranch}
          title={isDetachedOrDefaultBranch
            ? 'Checkout a non-default feature branch before pushing'
            : 'Push this branch to origin using host git credentials'}
          onclick={handlePushBranch}
        >
          <Upload class="h-3 w-3" />
          {pushingBranch ? 'Pushing...' : 'Push'}
        </Button>
        <Button
          variant="secondary"
          size="xs"
          disabled={submittingPr || isDetachedOrDefaultBranch}
          title={isDetachedOrDefaultBranch
            ? 'Checkout a non-default feature branch before opening a PR'
            : selectedPr?.state === 'OPEN'
              ? 'Update the open pull request via host gh CLI'
              : 'Open a pull request via host gh CLI'}
          onclick={openPrFormToggle}
        >
          <GitPullRequest class="h-3 w-3" />
          {selectedPr?.state === 'OPEN' ? 'Update PR' : 'Open PR'}
        </Button>
        {#if childSessions.length > 0}
          <Button
            variant="secondary"
            size="xs"
            disabled={combiningPr}
            onclick={() => void handleCombinePr()}
          >
            {combiningPr ? 'Combining...' : 'Combine PRs'}
          </Button>
        {/if}
      </div>
      {#if combineError}
        <div class="mt-1.5 text-[10.5px] text-error">{combineError}</div>
      {/if}

      {#if gitActionError}
        <div class="mt-1.5 text-[10.5px] text-error">{gitActionError}</div>
      {:else if gitActionNotice}
        <div class="mt-1.5 text-[10.5px] text-success">{gitActionNotice}</div>
      {/if}

      {#if showPrForm}
        <form onsubmit={handleSubmitPr} class="mt-2 space-y-2 border-t border-base-content/6 pt-2">
          <input
            type="text"
            bind:value={prTitle}
            placeholder="PR title"
            required
            class="input input-xs h-7 w-full rounded-lg bg-base-200 text-[11px]"
          />
          <textarea
            bind:value={prBody}
            placeholder="Description (optional)"
            rows={2}
            class="textarea textarea-xs w-full rounded-lg bg-base-200 text-[11px] leading-snug"
          ></textarea>
          <div class="flex flex-wrap items-center gap-3 text-[10.5px] text-base-content/70">
            <label class="flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                bind:checked={prPushFirst}
                class="checkbox checkbox-xs checkbox-primary rounded"
              />
              <span>Push first</span>
            </label>
            {#if selectedPr?.state !== 'OPEN'}
              <label class="flex cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  bind:checked={prDraft}
                  class="checkbox checkbox-xs checkbox-primary rounded"
                />
                <span>Draft</span>
              </label>
            {/if}
          </div>
          <div class="flex justify-end gap-1.5">
            <Button variant="ghost" size="xs" onclick={() => (showPrForm = false)}>Cancel</Button>
            <Button type="submit" variant="primary" size="xs" disabled={submittingPr || !prTitle.trim()}>
              {submittingPr
                ? 'Submitting...'
                : selectedPr?.state === 'OPEN'
                  ? 'Update PR'
                  : 'Create PR'}
            </Button>
          </div>
        </form>
      {/if}
    </div>
  {/if}

  <!-- Files | Diff sub-tabs -->
  <div class="flex items-center gap-1">
    <div class="flex flex-1 items-center gap-0.5 rounded-xl border border-base-content/6 bg-base-100/70 p-0.5">
      <button
        type="button"
        onclick={() => (subTab = 'files')}
        class="flex flex-1 items-center justify-center gap-1.5 rounded-lg px-2 py-1 text-[11px] font-medium transition-colors {subTab ===
        'files'
          ? 'bg-base-300/90 text-base-content'
          : 'text-base-content/55 hover:text-base-content'}"
      >
        <FolderOpen class="h-3 w-3" />
        <span>Files</span>
      </button>
      <button
        type="button"
        onclick={() => (subTab = 'diff')}
        class="flex flex-1 items-center justify-center gap-1.5 rounded-lg px-2 py-1 text-[11px] font-medium transition-colors {subTab ===
        'diff'
          ? 'bg-base-300/90 text-base-content'
          : 'text-base-content/55 hover:text-base-content'}"
      >
        <FileDiff class="h-3 w-3" />
        <span>Diff</span>
      </button>
    </div>
    <button
      type="button"
      onclick={handleRefreshActive}
      class="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-base-content/50 transition-colors hover:bg-base-300/70 hover:text-base-content"
      title="Refresh {subTab}"
      aria-label="Refresh {subTab}"
    >
      <RefreshCw
        class="h-3.5 w-3.5 {loadingRootFiles || loadingDiff ? 'animate-spin' : ''}"
      />
    </button>
  </div>

  <!-- Tab content -->
  <div class="min-h-0 flex-1 overflow-y-auto rounded-xl border border-base-content/7 bg-base-100/75 p-2">
    {#if !selectedMount}
      <div class="py-8 text-center text-[11.5px] text-base-content/45">
        No Worktree mounted.
      </div>
    {:else if subTab === 'files'}
      {#if filesError}
        <div class="p-2 text-[11.5px] text-error">{filesError}</div>
      {:else if loadingRootFiles}
        <div class="space-y-2 p-2">
          <div class="skeleton h-4 w-3/4 rounded"></div>
          <div class="skeleton h-4 w-1/2 rounded"></div>
          <div class="skeleton h-4 w-5/6 rounded"></div>
          <div class="skeleton h-4 w-2/3 rounded"></div>
          <div class="skeleton h-4 w-3/5 rounded"></div>
        </div>
      {:else if rootEntries.length === 0}
        <div class="py-8 text-center text-[11.5px] text-base-content/45">
          Empty directory.
        </div>
      {:else}
        <div class="space-y-0.5">
          {@render fileRows(rootEntries, 0)}
        </div>
      {/if}
    {:else if diffError}
      <div class="p-2 text-[11.5px] text-error">{diffError}</div>
    {:else if loadingDiff}
      <div class="space-y-2.5 p-2">
        <div class="skeleton h-5 w-2/3 rounded"></div>
        <div class="skeleton h-20 w-full rounded-lg"></div>
        <div class="skeleton h-16 w-full rounded-lg"></div>
      </div>
    {:else if diff}
      <div class="space-y-3 p-1">
        <div class="flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div class="font-mono-tabular text-base-content/60">
            {diff.branch ?? 'HEAD'}{#if diff.headSha} · {diff.headSha.slice(0, 7)}{/if}
          </div>
          <div class="font-mono-tabular flex items-center gap-1.5">
            <span class="text-base-content/55">{diff.summary.filesChanged}f</span>
            <span class="text-success">+{diff.summary.insertions}</span>
            <span class="text-error">-{diff.summary.deletions}</span>
          </div>
        </div>

        {#if !diff.staged && !diff.unstaged && diff.untracked.length === 0}
          <div class="py-8 text-center text-[11.5px] text-base-content/45">
            Working tree clean.
          </div>
        {:else}
          {#if diff.staged}
            <div class="space-y-1">
              <div class="text-[10px] font-semibold tracking-wider text-base-content/45 uppercase">
                Staged
              </div>
              <pre class="font-mono-tabular overflow-x-auto rounded-lg bg-base-200/80 p-2 text-[10.5px] leading-snug">{#each diff.staged.split('\n') as line, idx (idx)}<span class="block px-1 {diffLineClass(line)}">{line || ' '}</span>{/each}</pre>
            </div>
          {/if}

          {#if diff.unstaged}
            <div class="space-y-1">
              <div class="text-[10px] font-semibold tracking-wider text-base-content/45 uppercase">
                Unstaged
              </div>
              <pre class="font-mono-tabular overflow-x-auto rounded-lg bg-base-200/80 p-2 text-[10.5px] leading-snug">{#each diff.unstaged.split('\n') as line, idx (idx)}<span class="block px-1 {diffLineClass(line)}">{line || ' '}</span>{/each}</pre>
            </div>
          {/if}

          {#if diff.untracked.length > 0}
            <div class="space-y-1">
              <div class="text-[10px] font-semibold tracking-wider text-base-content/45 uppercase">
                Untracked ({diff.untracked.length})
              </div>
              <div class="space-y-0.5 rounded-lg bg-base-200/60 p-2">
                {#each diff.untracked as filePath (filePath)}
                  <div class="font-mono-tabular truncate text-[10.5px] text-warning">
                    {filePath}
                  </div>
                {/each}
              </div>
            </div>
          {/if}
        {/if}
      </div>
    {/if}
  </div>
</div>
