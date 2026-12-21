<script lang="ts">
  import type { CodeAutonomyPolicy } from '@singularity/contracts';
  import {
    ArrowUp,
    AtSign,
    Check,
    ChevronDown,
    Code2,
    FolderGit2,
    FolderPlus,
    GitBranch,
    RefreshCw,
    Search,
    Shield,
    X,
  } from '@lucide/svelte';
  import { applyMentionSelection, findMentionTrigger } from '$lib/mentions';
  import {
    filterBranches,
    formatShortPath,
    resolveEffectiveBaseBranch,
    resolveEffectiveWorktree,
  } from '$lib/code-session-draft';
  import { extractExistingProjectId, extractLockConflict } from '$lib/stores/code-session-events';
  import { codeSessionsStore } from '$lib/stores/code-sessions.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import MentionAutocomplete, {
    type MentionCandidate,
  } from '$lib/components/chat/MentionAutocomplete.svelte';
  import ModelPicker, { type ModelSelectionValue } from '$lib/components/chat/ModelPicker.svelte';
  import SkillComposerMirror from '$lib/components/chat/SkillComposerMirror.svelte';
  import Button from '$lib/components/ui/Button.svelte';

  let prompt = $state('');
  let cursorPos = $state(0);
  let composerScrollTop = $state(0);
  let mentionIndex = $state(0);
  let createWorktree = $state(true);
  let selectedBranch = $state('');
  let selectedWorktreeId = $state('');
  let autonomyPolicy = $state<CodeAutonomyPolicy>('code_default');
  let codeMode = $state<'off' | 'on'>('off');
  let selectedProfileId = $state(workspaceStore.profiles[0]?.id ?? '');
  let selectedModelId = $state<string | null>(workspaceStore.profiles[0]?.defaultModel ?? null);
  let selectedReasoningLevel = $state<string | null>(
    workspaceStore.profiles[0]?.defaultReasoningLevel ?? null,
  );

  let submitting = $state(false);
  let errorMsg = $state<string | null>(null);

  // Popover state
  let projectMenuOpen = $state(false);
  let branchMenuOpen = $state(false);
  let projectSearch = $state('');
  let branchSearch = $state('');
  let showManualRegister = $state(false);
  let manualRepoPath = $state('');
  let registeringProject = $state(false);
  let registerError = $state<string | null>(null);

  let promptEl = $state<HTMLTextAreaElement | null>(null);
  let projectMenuRoot = $state<HTMLDivElement | null>(null);
  let branchMenuRoot = $state<HTMLDivElement | null>(null);
  let projectSearchEl = $state<HTMLInputElement | null>(null);
  let branchSearchEl = $state<HTMLInputElement | null>(null);
  let manualPathEl = $state<HTMLInputElement | null>(null);

  let selectedProject = $derived.by(() => {
    if (uiStore.selectedProjectId) {
      const match = codeSessionsStore.projects.find((p) => p.id === uiStore.selectedProjectId);
      if (match) return match;
    }
    return codeSessionsStore.projects[0] ?? null;
  });

  let selectedProjectId = $derived(selectedProject?.id ?? '');

  let branchInfo = $derived(
    selectedProjectId ? (codeSessionsStore.branchesByProject[selectedProjectId] ?? null) : null,
  );
  let loadingBranches = $derived(
    selectedProjectId ? Boolean(codeSessionsStore.loadingBranchesByProject[selectedProjectId]) : false,
  );
  let allBranches = $derived(branchInfo?.branches ?? []);
  let filteredBranches = $derived(filterBranches(allBranches, branchSearch));

  let effectiveBaseBranch = $derived(
    resolveEffectiveBaseBranch(selectedBranch, branchInfo, selectedProject),
  );

  let availableWorktrees = $derived(selectedProject?.worktrees ?? []);
  let effectiveWorktree = $derived(resolveEffectiveWorktree(selectedWorktreeId, selectedProject));

  let filteredProjects = $derived.by(() => {
    const q = projectSearch.trim().toLowerCase();
    if (!q) return codeSessionsStore.projects;
    return codeSessionsStore.projects.filter(
      (p) => p.name.toLowerCase().includes(q) || p.rootPath.toLowerCase().includes(q),
    );
  });

  let activeProfile = $derived(
    workspaceStore.profiles.find((p) => p.id === selectedProfileId) ?? null,
  );
  let supportsCodeMode = $derived(Boolean(activeProfile?.capabilities.supportsCodeMode));

  let mentionTrigger = $derived(findMentionTrigger(prompt, cursorPos));
  let mentionCandidates = $derived.by((): MentionCandidate[] => {
    if (!mentionTrigger) return [];
    const q = mentionTrigger.query;
    const list: MentionCandidate[] = [];
    for (const candidate of workspaceStore.bots) {
      if (
        !q ||
        candidate.slug.toLowerCase().includes(q) ||
        candidate.name.toLowerCase().includes(q)
      ) {
        list.push({
          handle: candidate.slug,
          label: candidate.name,
          description: candidate.description || `@${candidate.slug}`,
          avatar: candidate.avatar,
          seed: candidate.id,
        });
      }
    }
    return list.slice(0, 8);
  });

  $effect(() => {
    void mentionCandidates.length;
    mentionIndex = 0;
  });

  // Sync default provider profile once workspace profiles hydrate
  $effect(() => {
    if (!selectedProfileId && workspaceStore.profiles.length > 0) {
      const first = workspaceStore.profiles[0]!;
      selectedProfileId = first.id;
      selectedModelId = first.defaultModel ?? null;
      selectedReasoningLevel = first.defaultReasoningLevel ?? null;
    }
  });

  // Reset codeMode if newly chosen profile does not advertise support
  $effect(() => {
    if (!supportsCodeMode && codeMode !== 'off') {
      codeMode = 'off';
    }
  });

  // React to Project changes (from dropdown or CodeRail `+`): preserve prompt, reset branch/worktree, load fresh git metadata
  let lastLoadedProjectId = '';
  $effect(() => {
    const pid = selectedProjectId;
    if (!pid || pid === lastLoadedProjectId) return;
    lastLoadedProjectId = pid;
    selectedBranch = '';
    selectedWorktreeId = '';
    branchSearch = '';
    errorMsg = null;
    void codeSessionsStore.loadProjectBranches(pid).catch(() => {});
    void codeSessionsStore.refreshProjectWorktrees(pid).catch(() => {});
  });

  // Focus prompt on mount
  $effect(() => {
    promptEl?.focus();
  });

  function closePopovers(): void {
    projectMenuOpen = false;
    branchMenuOpen = false;
    showManualRegister = false;
    registerError = null;
  }

  function toggleProjectMenu(): void {
    if (submitting) return;
    branchMenuOpen = false;
    projectMenuOpen = !projectMenuOpen;
    if (projectMenuOpen) {
      projectSearch = '';
      showManualRegister = false;
      registerError = null;
      if (codeSessionsStore.projects.length > 4) {
        queueMicrotask(() => projectSearchEl?.focus());
      }
    }
  }

  function toggleBranchMenu(): void {
    if (submitting || !selectedProject) return;
    projectMenuOpen = false;
    branchMenuOpen = !branchMenuOpen;
    if (branchMenuOpen) {
      branchSearch = '';
      if (createWorktree && selectedProjectId) {
        void codeSessionsStore.loadProjectBranches(selectedProjectId).catch(() => {});
        queueMicrotask(() => branchSearchEl?.focus());
      } else if (!createWorktree && selectedProjectId) {
        void codeSessionsStore.refreshProjectWorktrees(selectedProjectId).catch(() => {});
      }
    }
  }

  function selectProject(projectId: string): void {
    uiStore.selectedProjectId = projectId;
    projectMenuOpen = false;
    showManualRegister = false;
    registerError = null;
    queueMicrotask(() => promptEl?.focus());
  }

  function selectBranch(branchName: string): void {
    selectedBranch = branchName;
    branchMenuOpen = false;
    queueMicrotask(() => promptEl?.focus());
  }

  function selectWorktree(worktreeId: string): void {
    selectedWorktreeId = worktreeId;
    branchMenuOpen = false;
    queueMicrotask(() => promptEl?.focus());
  }

  function handleModelChange(next: ModelSelectionValue): void {
    selectedProfileId = next.providerProfileId;
    selectedModelId = next.modelId;
    selectedReasoningLevel = next.reasoningLevel;
  }

  async function doRegisterPath(rawPath: string): Promise<void> {
    const trimmed = rawPath.trim();
    if (!trimmed) {
      registerError = 'Enter a path to a local git repository.';
      return;
    }
    registeringProject = true;
    registerError = null;
    try {
      const project = await codeSessionsStore.registerProject(trimmed);
      manualRepoPath = '';
      showManualRegister = false;
      selectProject(project.id);
    } catch (err) {
      const existingId = extractExistingProjectId(err);
      if (existingId) {
        const existing = codeSessionsStore.projects.find((p) => p.id === existingId);
        if (existing) {
          selectProject(existing.id);
          return;
        }
        registerError = 'This repository is already registered.';
      } else {
        registerError = err instanceof Error ? err.message : 'Failed to register Project';
      }
    } finally {
      registeringProject = false;
    }
  }

  async function handleRegisterProjectClick(): Promise<void> {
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
    showManualRegister = !showManualRegister;
    if (showManualRegister) {
      queueMicrotask(() => manualPathEl?.focus());
    }
  }

  async function handleManualRegisterSubmit(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    await doRegisterPath(manualRepoPath);
  }

  async function handleRefreshBranches(e: MouseEvent): Promise<void> {
    e.stopPropagation();
    if (!selectedProjectId || loadingBranches) return;
    await codeSessionsStore.loadProjectBranches(selectedProjectId).catch(() => {});
  }

  function handleWindowClick(e: MouseEvent): void {
    if (!projectMenuOpen && !branchMenuOpen) return;
    const target = e.target as Node | null;
    if (!target) return;
    if (projectMenuOpen && projectMenuRoot && !projectMenuRoot.contains(target)) {
      projectMenuOpen = false;
      showManualRegister = false;
      registerError = null;
    }
    if (branchMenuOpen && branchMenuRoot && !branchMenuRoot.contains(target)) {
      branchMenuOpen = false;
    }
  }

  function handleWindowKeydown(e: KeyboardEvent): void {
    if (e.key === 'Escape' && (projectMenuOpen || branchMenuOpen)) {
      e.preventDefault();
      e.stopPropagation();
      closePopovers();
      queueMicrotask(() => promptEl?.focus());
    }
  }

  async function handleSubmit(): Promise<void> {
    const cleanPrompt = prompt.trim();
    if (!cleanPrompt || !selectedProjectId || submitting) return;

    submitting = true;
    errorMsg = null;
    closePopovers();
    try {
      const res = await codeSessionsStore.createSession({
        projectId: selectedProjectId,
        prompt: cleanPrompt,
        ...(selectedProfileId ? { providerProfileId: selectedProfileId } : {}),
        ...(selectedModelId ? { model: selectedModelId } : {}),
        ...(selectedReasoningLevel ? { effort: selectedReasoningLevel } : {}),
        autonomyPolicy,
        ...(supportsCodeMode ? { codeMode } : {}),
        createWorktree,
        ...(createWorktree && effectiveBaseBranch ? { baseBranch: effectiveBaseBranch } : {}),
        ...(!createWorktree && effectiveWorktree ? { worktreeId: effectiveWorktree.id } : {}),
      });
      prompt = '';
      cursorPos = 0;
      composerScrollTop = 0;
      uiStore.selectCodeSession(res.codeSession.id, selectedProjectId);
      void codeSessionsStore.openSession(res.codeSession.id).catch(() => {});
    } catch (err) {
      const lock = extractLockConflict(err);
      if (lock) {
        errorMsg = `Worktree is currently locked by "${lock.lockedByTitle}". Enable Worktree isolation or wait for that turn to finish.`;
      } else {
        errorMsg = err instanceof Error ? err.message : 'Failed to start Code Session';
      }
    } finally {
      submitting = false;
    }
  }

  function updateCursor(e: Event): void {
    const el = e.currentTarget as HTMLTextAreaElement;
    cursorPos = el.selectionStart ?? el.value.length;
  }

  function selectMention(candidate: MentionCandidate): void {
    if (!mentionTrigger) return;
    const next = applyMentionSelection(prompt, mentionTrigger, candidate.handle);
    prompt = next.text;
    cursorPos = next.cursorPos;
    queueMicrotask(() => {
      if (promptEl) {
        promptEl.focus();
        promptEl.setSelectionRange(next.cursorPos, next.cursorPos);
      }
    });
  }

  function insertMentionTrigger(): void {
    const needsSpace = prompt.length > 0 && !/\s$/.test(prompt);
    const nextText = `${prompt}${needsSpace ? ' ' : ''}@`;
    prompt = nextText;
    cursorPos = nextText.length;
    queueMicrotask(() => {
      if (promptEl) {
        promptEl.focus();
        promptEl.setSelectionRange(nextText.length, nextText.length);
      }
    });
  }

  function handleComposerKeydown(e: KeyboardEvent): void {
    if (mentionCandidates.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        mentionIndex = (mentionIndex + 1) % mentionCandidates.length;
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        mentionIndex = (mentionIndex - 1 + mentionCandidates.length) % mentionCandidates.length;
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        const picked = mentionCandidates[mentionIndex];
        if (picked) {
          e.preventDefault();
          selectMention(picked);
          return;
        }
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        cursorPos = 0;
        return;
      }
    }

    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      void handleSubmit();
    }
  }
</script>

<svelte:window onclick={handleWindowClick} onkeydown={handleWindowKeydown} />

<div class="ambient-glow-hero relative flex h-full min-h-0 min-w-0 flex-col">
  <div class="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-6 py-12">
    <div class="flex w-full max-w-[680px] flex-col items-center">
      <!-- Centered Hero Heading -->
      <h1 class="text-center text-[26px] font-normal tracking-tight text-base-content sm:text-[28px]">
        What are we building?
      </h1>

      {#if selectedProject}
        <div
          class="mt-2 inline-flex max-w-full items-center gap-1.5 rounded-full px-3 py-0.5 text-[12px] text-base-content/45"
          title={selectedProject.rootPath}
        >
          <FolderGit2 class="h-3.5 w-3.5 shrink-0 opacity-65" />
          <span class="font-mono-tabular truncate">{formatShortPath(selectedProject.rootPath)}</span>
        </div>
      {/if}

      {#if errorMsg}
        <div
          role="alert"
          class="mt-5 flex w-full items-start justify-between gap-2 rounded-2xl border border-error/25 bg-error/10 px-4 py-2.5 text-[12px] text-error"
        >
          <span class="leading-relaxed">{errorMsg}</span>
          <button
            type="button"
            onclick={() => (errorMsg = null)}
            class="shrink-0 opacity-70 hover:opacity-100"
            aria-label="Dismiss error"
          >
            <X class="h-3.5 w-3.5" />
          </button>
        </div>
      {/if}

      <!-- Outer Setup Shell wrapping the nested Floating Composer -->
      <div
        class="mt-7 w-full rounded-[20px] border border-base-content/8 bg-base-300/45 p-1.5"
      >
        <!-- Git / Repository Context Strip -->
        <div class="flex flex-wrap items-center justify-between gap-2 px-2 pt-1 pb-2">
          <div class="flex min-w-0 flex-wrap items-center gap-1">
            <!-- Project Picker -->
            <div bind:this={projectMenuRoot} class="relative min-w-0">
              <button
                type="button"
                disabled={submitting}
                onclick={toggleProjectMenu}
                aria-haspopup="listbox"
                aria-expanded={projectMenuOpen}
                aria-label="Select Project"
                class="inline-flex max-w-[200px] items-center gap-1.5 rounded-lg px-2 py-1 text-[12px] font-medium text-base-content/85 transition-colors hover:bg-base-200/75 hover:text-base-content disabled:opacity-50"
              >
                <FolderGit2 class="h-3.5 w-3.5 shrink-0 text-primary/80" />
                <span class="truncate">{selectedProject?.name ?? 'Select Project'}</span>
                <ChevronDown
                  class="h-3 w-3 shrink-0 text-base-content/45 transition-transform {projectMenuOpen
                    ? 'rotate-180'
                    : ''}"
                />
              </button>

              {#if projectMenuOpen}
                <div
                  role="listbox"
                  aria-label="Registered Projects"
                  class="floating-panel absolute top-full left-0 z-40 mt-1.5 flex w-76 flex-col overflow-hidden rounded-2xl border border-base-content/10 bg-base-200"
                >
                  {#if codeSessionsStore.projects.length > 4}
                    <div
                      class="flex items-center gap-1.5 border-b border-base-content/8 px-3 py-2"
                    >
                      <Search class="h-3.5 w-3.5 shrink-0 text-base-content/40" />
                      <input
                        bind:this={projectSearchEl}
                        bind:value={projectSearch}
                        type="text"
                        placeholder="Filter Projects..."
                        class="min-w-0 flex-1 bg-transparent text-[12px] text-base-content placeholder:text-base-content/40 focus:outline-none"
                      />
                    </div>
                  {/if}

                  <div class="max-h-60 overflow-y-auto p-1.5">
                    {#if filteredProjects.length === 0}
                      <div class="px-3 py-3 text-center text-[12px] text-base-content/50">
                        No Projects match "{projectSearch.trim()}".
                      </div>
                    {:else}
                      {#each filteredProjects as proj (proj.id)}
                        {@const active = proj.id === selectedProjectId}
                        <button
                          type="button"
                          role="option"
                          aria-selected={active}
                          onclick={() => selectProject(proj.id)}
                          class="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12px] transition-colors {active
                            ? 'bg-primary/15 font-medium text-base-content'
                            : 'text-base-content/80 hover:bg-base-300/65'}"
                        >
                          <span class="flex min-w-0 items-center gap-2">
                            <FolderGit2 class="h-3.5 w-3.5 shrink-0 text-base-content/50" />
                            <span class="min-w-0">
                              <span class="block truncate">{proj.name}</span>
                              <span
                                class="font-mono-tabular block truncate text-[10px] text-base-content/45"
                              >
                                {formatShortPath(proj.rootPath)}
                              </span>
                            </span>
                          </span>
                          {#if active}
                            <Check class="h-3.5 w-3.5 shrink-0 text-primary" />
                          {/if}
                        </button>
                      {/each}
                    {/if}
                  </div>

                  <div class="border-t border-base-content/8 p-1.5">
                    {#if showManualRegister}
                      <form onsubmit={handleManualRegisterSubmit} class="space-y-2 p-1.5">
                        <input
                          bind:this={manualPathEl}
                          bind:value={manualRepoPath}
                          type="text"
                          placeholder="/path/to/git-repo"
                          aria-label="Git repository path"
                          disabled={registeringProject}
                          class="input input-xs font-mono-tabular h-7 w-full rounded-lg bg-base-100 text-[11px]"
                        />
                        {#if registerError}
                          <div class="text-[11px] text-error">{registerError}</div>
                        {/if}
                        <div class="flex justify-end gap-1.5">
                          <Button
                            variant="ghost"
                            size="xs"
                            onclick={() => {
                              showManualRegister = false;
                              registerError = null;
                            }}
                          >
                            Cancel
                          </Button>
                          <Button
                            type="submit"
                            variant="primary"
                            size="xs"
                            disabled={registeringProject || !manualRepoPath.trim()}
                          >
                            {registeringProject ? 'Adding...' : 'Add'}
                          </Button>
                        </div>
                      </form>
                    {:else}
                      {#if registerError}
                        <div class="px-2.5 pb-1.5 text-[11px] text-error">{registerError}</div>
                      {/if}
                      <button
                        type="button"
                        disabled={registeringProject}
                        onclick={handleRegisterProjectClick}
                        class="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12px] text-base-content/65 transition-colors hover:bg-base-300/65 hover:text-base-content disabled:opacity-50"
                      >
                        <FolderPlus class="h-3.5 w-3.5 shrink-0 opacity-75" />
                        <span>{registeringProject ? 'Registering...' : 'Register Project…'}</span>
                      </button>
                    {/if}
                  </div>
                </div>
              {/if}
            </div>

            <span class="text-base-content/20 select-none">/</span>

            <!-- Branch / Existing Worktree Picker -->
            <div bind:this={branchMenuRoot} class="relative min-w-0">
              {#if createWorktree}
                <button
                  type="button"
                  disabled={submitting || !selectedProject}
                  onclick={toggleBranchMenu}
                  aria-haspopup="listbox"
                  aria-expanded={branchMenuOpen}
                  aria-label="Select base branch"
                  title="Base branch for new managed Worktree"
                  class="inline-flex max-w-[220px] items-center gap-1.5 rounded-lg px-2 py-1 text-[12px] font-medium text-base-content/75 transition-colors hover:bg-base-200/75 hover:text-base-content disabled:opacity-50"
                >
                  <GitBranch class="h-3.5 w-3.5 shrink-0 text-base-content/50" />
                  <span class="font-mono-tabular truncate">
                    {effectiveBaseBranch || (loadingBranches ? 'Loading…' : 'No branches')}
                  </span>
                  <ChevronDown
                    class="h-3 w-3 shrink-0 text-base-content/45 transition-transform {branchMenuOpen
                      ? 'rotate-180'
                      : ''}"
                  />
                </button>

                {#if branchMenuOpen}
                  <div
                    role="listbox"
                    aria-label="Local git branches"
                    class="floating-panel absolute top-full left-0 z-40 mt-1.5 flex w-72 flex-col overflow-hidden rounded-2xl border border-base-content/10 bg-base-200"
                  >
                    <div
                      class="flex items-center justify-between gap-2 border-b border-base-content/8 px-3 py-2"
                    >
                      <div class="flex min-w-0 flex-1 items-center gap-1.5">
                        <Search class="h-3.5 w-3.5 shrink-0 text-base-content/40" />
                        <input
                          bind:this={branchSearchEl}
                          bind:value={branchSearch}
                          type="text"
                          placeholder="Filter branches..."
                          class="min-w-0 flex-1 bg-transparent text-[12px] text-base-content placeholder:text-base-content/40 focus:outline-none"
                        />
                      </div>
                      <button
                        type="button"
                        disabled={loadingBranches}
                        onclick={handleRefreshBranches}
                        title="Refresh local branches"
                        aria-label="Refresh local branches"
                        class="btn btn-ghost btn-xs btn-circle text-base-content/55 hover:text-base-content"
                      >
                        <RefreshCw
                          class="h-3 w-3 {loadingBranches ? 'animate-spin' : ''}"
                        />
                      </button>
                    </div>

                    <div class="max-h-60 overflow-y-auto p-1.5">
                      {#if loadingBranches && allBranches.length === 0}
                        <div
                          class="flex items-center justify-center gap-2 py-4 text-[12px] text-base-content/50"
                        >
                          <span class="loading loading-spinner loading-xs text-primary"></span>
                          <span>Loading branches...</span>
                        </div>
                      {:else if allBranches.length === 0}
                        <div class="px-3 py-4 text-center text-[12px] text-base-content/50">
                          No local branches yet.
                        </div>
                      {:else if filteredBranches.length === 0}
                        <div class="px-3 py-4 text-center text-[12px] text-base-content/50">
                          No branches match "{branchSearch.trim()}".
                        </div>
                      {:else}
                        {#each filteredBranches as branchName (branchName)}
                          {@const isSelected = branchName === effectiveBaseBranch}
                          {@const isDefault =
                            branchName === (branchInfo?.defaultBranch ?? selectedProject?.defaultBranch)}
                          {@const isCurrent = branchName === branchInfo?.currentBranch}
                          <button
                            type="button"
                            role="option"
                            aria-selected={isSelected}
                            onclick={() => selectBranch(branchName)}
                            class="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12px] transition-colors {isSelected
                              ? 'bg-primary/15 font-medium text-base-content'
                              : 'text-base-content/80 hover:bg-base-300/65'}"
                          >
                            <span class="flex min-w-0 items-center gap-1.5">
                              <GitBranch class="h-3 w-3 shrink-0 opacity-55" />
                              <span class="font-mono-tabular truncate">{branchName}</span>
                              {#if isDefault}
                                <span
                                  class="shrink-0 rounded bg-base-300/80 px-1 py-0.2 text-[9px] font-normal text-base-content/50"
                                >
                                  default
                                </span>
                              {:else if isCurrent}
                                <span
                                  class="shrink-0 rounded bg-base-300/80 px-1 py-0.2 text-[9px] font-normal text-base-content/50"
                                >
                                  current
                                </span>
                              {/if}
                            </span>
                            {#if isSelected}
                              <Check class="h-3.5 w-3.5 shrink-0 text-primary" />
                            {/if}
                          </button>
                        {/each}
                      {/if}
                    </div>

                    <div
                      class="border-t border-base-content/8 px-3 py-1.5 text-[10.5px] text-base-content/45"
                    >
                      Branches off into <span class="font-mono-tabular">singularity/&lt;slug&gt;</span>
                    </div>
                  </div>
                {/if}
              {:else if availableWorktrees.length > 1}
                <button
                  type="button"
                  disabled={submitting}
                  onclick={toggleBranchMenu}
                  aria-haspopup="listbox"
                  aria-expanded={branchMenuOpen}
                  aria-label="Select existing Worktree"
                  title="Target existing Worktree"
                  class="inline-flex max-w-[220px] items-center gap-1.5 rounded-lg px-2 py-1 text-[12px] font-medium text-base-content/75 transition-colors hover:bg-base-200/75 hover:text-base-content disabled:opacity-50"
                >
                  <GitBranch class="h-3.5 w-3.5 shrink-0 text-base-content/50" />
                  <span class="font-mono-tabular truncate">
                    {effectiveWorktree?.branch ?? 'HEAD (detached)'}
                  </span>
                  <ChevronDown
                    class="h-3 w-3 shrink-0 text-base-content/45 transition-transform {branchMenuOpen
                      ? 'rotate-180'
                      : ''}"
                  />
                </button>

                {#if branchMenuOpen}
                  <div
                    role="listbox"
                    aria-label="Existing Worktrees"
                    class="floating-panel absolute top-full left-0 z-40 mt-1.5 flex w-76 flex-col overflow-hidden rounded-2xl border border-base-content/10 bg-base-200 p-1.5"
                  >
                    <div
                      class="px-2.5 pt-1 pb-1.5 text-[10px] font-semibold tracking-wider text-base-content/45 uppercase"
                    >
                      Existing Worktrees
                    </div>
                    <div class="max-h-60 overflow-y-auto">
                      {#each availableWorktrees as wt (wt.id)}
                        {@const isSelected = wt.id === effectiveWorktree?.id}
                        <button
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          onclick={() => selectWorktree(wt.id)}
                          class="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12px] transition-colors {isSelected
                            ? 'bg-primary/15 font-medium text-base-content'
                            : 'text-base-content/80 hover:bg-base-300/65'}"
                        >
                          <span class="min-w-0">
                            <span class="flex items-center gap-1.5">
                              <GitBranch class="h-3 w-3 shrink-0 opacity-55" />
                              <span class="font-mono-tabular truncate">
                                {wt.branch ?? 'HEAD (detached)'}
                              </span>
                              <span
                                class="font-mono-tabular shrink-0 rounded bg-base-300/80 px-1 py-0.2 text-[9px] font-normal text-base-content/50"
                              >
                                {wt.origin}
                              </span>
                            </span>
                            <span
                              class="font-mono-tabular mt-0.5 block truncate pl-4.5 text-[10px] text-base-content/45"
                            >
                              {formatShortPath(wt.path)}
                            </span>
                          </span>
                          {#if isSelected}
                            <Check class="h-3.5 w-3.5 shrink-0 text-primary" />
                          {/if}
                        </button>
                      {/each}
                    </div>
                  </div>
                {/if}
              {:else}
                <span
                  class="inline-flex max-w-[220px] items-center gap-1.5 rounded-lg px-2 py-1 text-[12px] text-base-content/55"
                  title="Working directly in the primary Worktree"
                >
                  <GitBranch class="h-3.5 w-3.5 shrink-0 opacity-55" />
                  <span class="font-mono-tabular truncate">
                    {effectiveWorktree?.branch ?? selectedProject?.defaultBranch ?? 'HEAD'}
                  </span>
                </span>
              {/if}
            </div>
          </div>

          <!-- Worktree Isolation Checkbox -->
          <label
            class="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1 text-[12px] font-medium text-base-content/75 transition-colors hover:bg-base-200/75 hover:text-base-content select-none"
            title={createWorktree
              ? 'Creates an isolated managed Worktree on a new branch; cleaned up when archived'
              : 'Works directly in an existing Worktree without creating a new one'}
          >
            <input
              type="checkbox"
              bind:checked={createWorktree}
              disabled={submitting}
              class="checkbox checkbox-xs checkbox-primary rounded"
            />
            <span>Worktree</span>
          </label>
        </div>

        <!-- Nested Inner Floating Composer Card -->
        <div class="relative">
          <div
            class="floating-composer rounded-[14px] bg-base-200 px-4 pt-3.5 pb-2.5 transition-all focus-within:ring-1 focus-within:ring-primary/55"
          >
            <SkillComposerMirror
              text={prompt}
              bots={workspaceStore.bots}
              mentionExcludeStart={mentionTrigger?.startIndex}
              mentionExcludeEnd={mentionTrigger?.endIndex}
              scrollTop={composerScrollTop}
            >
              <textarea
                bind:this={promptEl}
                rows="3"
                bind:value={prompt}
                oninput={updateCursor}
                onclick={updateCursor}
                onkeyup={updateCursor}
                onkeydown={handleComposerKeydown}
                onscroll={(e) => {
                  composerScrollTop = (e.currentTarget as HTMLTextAreaElement).scrollTop;
                }}
                disabled={submitting || !selectedProject}
                placeholder={selectedProject
                  ? workspaceStore.bots.length > 0
                    ? `Ask for a change in ${selectedProject.name}, or @bot to consult a Bot…`
                    : `Ask for a change in ${selectedProject.name}…`
                  : 'Ask for a change…'}
                aria-label="Opening prompt for Code Session"
                class="composer-input relative z-[1]"
              ></textarea>
            </SkillComposerMirror>

            <div class="mt-2 flex min-w-0 flex-wrap items-center justify-between gap-2">
              <!-- Execution Settings: @bot consult + Autonomy Policy (+ optional Code Mode) -->
              <div class="flex shrink-0 items-center gap-1.5">
                {#if workspaceStore.bots.length > 0}
                  <button
                    type="button"
                    disabled={submitting || !selectedProject}
                    onclick={insertMentionTrigger}
                    class="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-base-content/55 transition-colors hover:bg-base-300/70 hover:text-base-content disabled:opacity-40"
                    title="Consult a Bot (@)"
                    aria-label="Consult a Bot"
                  >
                    <AtSign class="h-3.5 w-3.5" />
                  </button>
                {/if}
                <div
                  class="inline-flex shrink-0 items-center rounded-full border border-base-content/8 bg-base-100/70 p-0.5 text-[10.5px]"
                role="group"
                aria-label="Autonomy Policy"
                title="Supervised asks Approval for shell commands; Auto allows shell, commit, and non-default push inside the Worktree"
              >
                <button
                  type="button"
                  disabled={submitting}
                  onclick={() => (autonomyPolicy = 'code_default')}
                  aria-pressed={autonomyPolicy === 'code_default'}
                  class="rounded-full px-2 py-0.5 font-medium transition-colors {autonomyPolicy ===
                  'code_default'
                    ? 'bg-base-300 text-base-content'
                    : 'text-base-content/50 hover:text-base-content'}"
                >
                  Supervised
                </button>
                <button
                  type="button"
                  disabled={submitting}
                  onclick={() => (autonomyPolicy = 'code_loose')}
                  aria-pressed={autonomyPolicy === 'code_loose'}
                  class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium transition-colors {autonomyPolicy ===
                  'code_loose'
                    ? 'bg-warning/20 text-warning'
                    : 'text-base-content/50 hover:text-base-content'}"
                >
                  <Shield class="h-2.5 w-2.5" />
                  Auto
                </button>
              </div>

              {#if supportsCodeMode}
                <button
                  type="button"
                  disabled={submitting}
                  onclick={() => (codeMode = codeMode === 'on' ? 'off' : 'on')}
                  aria-pressed={codeMode === 'on'}
                  class="inline-flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-0.5 text-[10.5px] font-medium transition-colors {codeMode ===
                  'on'
                    ? 'border-primary/35 bg-primary/15 text-primary'
                    : 'border-base-content/8 bg-base-100/70 text-base-content/55 hover:text-base-content'}"
                  title="Toggle provider Code Mode"
                >
                  <Code2 class="h-3 w-3" />
                  Code Mode
                </button>
              {/if}
            </div>

            <!-- Model Picker & Send Button -->
            <div class="flex min-w-0 flex-1 items-center justify-end gap-1.5">
              <div class="min-w-0 shrink">
                <ModelPicker
                  {selectedProfileId}
                  {selectedModelId}
                  {selectedReasoningLevel}
                  minimal={true}
                  align="right"
                  disabled={submitting}
                  onChange={handleModelChange}
                />
              </div>

              <button
                type="button"
                disabled={!prompt.trim() || !selectedProject || submitting}
                onclick={handleSubmit}
                class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary text-primary-content shadow-sm transition-all hover:brightness-110 disabled:bg-primary/22 disabled:text-primary/70 disabled:shadow-none"
                title="Start Session"
                aria-label="Start Session"
              >
                {#if submitting}
                  <span class="loading loading-spinner loading-xs"></span>
                {:else}
                  <ArrowUp class="h-4 w-4" />
                {/if}
              </button>
            </div>
          </div>
        </div>

        {#if mentionCandidates.length > 0}
          <div class="absolute top-full right-0 left-0 z-30 mt-2">
            <MentionAutocomplete
              candidates={mentionCandidates}
              selectedIndex={mentionIndex}
              onSelect={selectMention}
              onHover={(idx) => (mentionIndex = idx)}
            />
          </div>
        {/if}
        </div>
      </div>
    </div>
  </div>
</div>
