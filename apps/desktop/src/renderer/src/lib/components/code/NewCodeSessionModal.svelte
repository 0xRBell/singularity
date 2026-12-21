<script lang="ts">
  import { FolderGit2, GitBranch, X } from '@lucide/svelte';
  import { extractLockConflict } from '$lib/stores/code-session-events';
  import { codeSessionsStore } from '$lib/stores/code-sessions.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import ModelPicker, { type ModelSelectionValue } from '$lib/components/chat/ModelPicker.svelte';
  import Button from '$lib/components/ui/Button.svelte';

  let projectId = $state(uiStore.newCodeSessionProjectId ?? codeSessionsStore.projects[0]?.id ?? '');
  let prompt = $state('');
  let title = $state('');
  let createWorktree = $state(true);
  let baseBranch = $state('');
  let branch = $state('');
  let worktreeId = $state('');
  let selectedProfileId = $state(workspaceStore.profiles[0]?.id ?? '');
  let selectedModelId = $state<string | null>(workspaceStore.profiles[0]?.defaultModel ?? null);
  let selectedReasoningLevel = $state<string | null>(
    workspaceStore.profiles[0]?.defaultReasoningLevel ?? null,
  );
  let submitting = $state(false);
  let errorMsg = $state<string | null>(null);
  let promptEl = $state<HTMLTextAreaElement | null>(null);

  let selectedProject = $derived(
    codeSessionsStore.projects.find((p) => p.id === projectId) ?? null,
  );
  let availableWorktrees = $derived(selectedProject?.worktrees ?? []);

  $effect(() => {
    if (!projectId && codeSessionsStore.projects.length > 0) {
      projectId = uiStore.newCodeSessionProjectId ?? codeSessionsStore.projects[0]!.id;
    }
  });

  $effect(() => {
    if (!selectedProfileId && workspaceStore.profiles.length > 0) {
      const first = workspaceStore.profiles[0]!;
      selectedProfileId = first.id;
      selectedModelId = first.defaultModel ?? null;
      selectedReasoningLevel = first.defaultReasoningLevel ?? null;
    }
  });

  $effect(() => {
    if (!createWorktree && !worktreeId && selectedProject) {
      worktreeId = selectedProject.primaryWorktreeId ?? availableWorktrees[0]?.id ?? '';
    }
  });

  $effect(() => {
    promptEl?.focus();
  });

  function close(): void {
    uiStore.closeNewCodeSessionModal();
  }

  function handleKeydown(e: KeyboardEvent): void {
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  }

  function handleModelChange(next: ModelSelectionValue): void {
    selectedProfileId = next.providerProfileId;
    selectedModelId = next.modelId;
    selectedReasoningLevel = next.reasoningLevel;
  }

  async function handleSubmit(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    errorMsg = null;

    if (!projectId) {
      errorMsg = 'Select a registered Project.';
      return;
    }
    const cleanPrompt = prompt.trim();
    if (!cleanPrompt) {
      errorMsg = 'Enter an opening prompt for the Code Session.';
      return;
    }

    submitting = true;
    try {
      const res = await codeSessionsStore.createSession({
        projectId,
        prompt: cleanPrompt,
        ...(title.trim() ? { title: title.trim() } : {}),
        ...(selectedProfileId ? { providerProfileId: selectedProfileId } : {}),
        ...(selectedModelId ? { model: selectedModelId } : {}),
        ...(selectedReasoningLevel ? { effort: selectedReasoningLevel } : {}),
        createWorktree,
        ...(createWorktree && baseBranch.trim() ? { baseBranch: baseBranch.trim() } : {}),
        ...(createWorktree && branch.trim() ? { branch: branch.trim() } : {}),
        ...(!createWorktree && worktreeId ? { worktreeId } : {}),
      });
      uiStore.selectCodeSession(res.codeSession.id, projectId);
      close();
      await codeSessionsStore.openSession(res.codeSession.id).catch(() => {});
    } catch (err) {
      const lock = extractLockConflict(err);
      if (lock) {
        errorMsg = `Worktree is currently locked by "${lock.lockedByTitle}". Create a new Worktree or wait for that turn to finish.`;
      } else {
        errorMsg = err instanceof Error ? err.message : 'Failed to create Code Session';
      }
    } finally {
      submitting = false;
    }
  }
</script>

<svelte:window onkeydown={handleKeydown} />

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
  onclick={(e) => {
    if (e.target === e.currentTarget) close();
  }}
>
  <div
    role="dialog"
    aria-modal="true"
    aria-labelledby="new-code-session-title"
    class="floating-panel w-full max-w-lg rounded-2xl border border-base-content/10 bg-base-200/95 p-6"
  >
    <div class="flex items-center justify-between">
      <div class="flex items-center gap-2">
        <FolderGit2 class="h-4 w-4 text-primary" />
        <h2
          id="new-code-session-title"
          class="text-[16px] font-semibold tracking-tight text-base-content"
        >
          New Code Session
        </h2>
      </div>
      <button
        type="button"
        onclick={close}
        aria-label="Close"
        class="btn btn-ghost btn-sm btn-circle text-base-content/55 hover:text-base-content"
      >
        <X class="h-4 w-4" />
      </button>
    </div>

    {#if errorMsg}
      <div
        role="alert"
        class="mt-4 rounded-xl border border-error/25 bg-error/10 px-3.5 py-2.5 text-[12px] leading-snug text-error"
      >
        {errorMsg}
      </div>
    {/if}

    <form class="mt-4 space-y-4" onsubmit={handleSubmit}>
      <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <label
            class="block text-[12px] font-medium text-base-content/80"
            for="cs-modal-project"
          >
            Project
          </label>
          <select
            id="cs-modal-project"
            bind:value={projectId}
            onchange={() => {
              worktreeId = '';
            }}
            class="select select-sm mt-1 h-9 w-full rounded-xl bg-base-100 text-[12.5px]"
          >
            {#each codeSessionsStore.projects as proj (proj.id)}
              <option value={proj.id}>{proj.name}</option>
            {/each}
          </select>
        </div>

        <div>
          <label class="block text-[12px] font-medium text-base-content/80" for="cs-modal-title">
            Title (optional)
          </label>
          <input
            id="cs-modal-title"
            type="text"
            bind:value={title}
            placeholder="Derived from opening prompt"
            class="input input-sm mt-1 h-9 w-full rounded-xl bg-base-100 text-[12.5px]"
          />
        </div>
      </div>

      <div>
        <label class="block text-[12px] font-medium text-base-content/80" for="cs-modal-prompt">
          Opening Prompt
        </label>
        <textarea
          bind:this={promptEl}
          id="cs-modal-prompt"
          rows="4"
          bind:value={prompt}
          placeholder="Describe the change, bug fix, or investigation..."
          class="textarea mt-1 w-full rounded-xl bg-base-100 text-[13px] leading-relaxed"
        ></textarea>
      </div>

      <div class="space-y-3 rounded-xl border border-base-content/7 bg-base-100/60 p-3.5">
        <label class="flex cursor-pointer items-start gap-2.5">
          <input
            type="checkbox"
            bind:checked={createWorktree}
            class="checkbox checkbox-xs checkbox-primary mt-0.5 rounded"
          />
          <span class="min-w-0">
            <span class="flex items-center gap-1.5 text-[12.5px] font-medium text-base-content">
              <GitBranch class="h-3.5 w-3.5 text-primary/80" />
              Create managed Worktree
            </span>
            <span class="block text-[11px] text-base-content/50">
              Isolates edits on a dedicated branch; cleaned up when archived.
            </span>
          </span>
        </label>

        {#if createWorktree}
          <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <div>
              <label
                class="block text-[11px] font-medium text-base-content/65"
                for="cs-modal-base-branch"
              >
                Base branch (optional)
              </label>
              <input
                id="cs-modal-base-branch"
                type="text"
                bind:value={baseBranch}
                placeholder={selectedProject?.defaultBranch ?? 'main'}
                class="input input-xs font-mono-tabular mt-1 h-8 w-full rounded-lg bg-base-200/80 text-[11.5px]"
              />
            </div>
            <div>
              <label
                class="block text-[11px] font-medium text-base-content/65"
                for="cs-modal-branch"
              >
                Branch name (optional)
              </label>
              <input
                id="cs-modal-branch"
                type="text"
                bind:value={branch}
                placeholder="singularity/<slug>"
                class="input input-xs font-mono-tabular mt-1 h-8 w-full rounded-lg bg-base-200/80 text-[11.5px]"
              />
            </div>
          </div>
        {:else}
          <div>
            <label
              class="block text-[11px] font-medium text-base-content/65"
              for="cs-modal-worktree"
            >
              Existing Worktree
            </label>
            <select
              id="cs-modal-worktree"
              bind:value={worktreeId}
              class="select select-xs font-mono-tabular mt-1 h-8 w-full rounded-lg bg-base-200/80 text-[11.5px]"
            >
              {#each availableWorktrees as wt (wt.id)}
                <option value={wt.id}>
                  {wt.branch ?? 'HEAD (detached)'} — {wt.origin}
                </option>
              {/each}
            </select>
          </div>
        {/if}
      </div>

      <div class="flex flex-wrap items-center justify-between gap-3 pt-1">
        <div class="min-w-0">
          <ModelPicker
            {selectedProfileId}
            {selectedModelId}
            {selectedReasoningLevel}
            compact={true}
            align="left"
            onChange={handleModelChange}
          />
        </div>

        <div class="flex items-center gap-2">
          <Button variant="ghost" size="sm" onclick={close}>Cancel</Button>
          <Button
            type="submit"
            variant="primary"
            size="sm"
            disabled={submitting || !projectId || !prompt.trim()}
          >
            {submitting ? 'Starting...' : 'Start Session'}
          </Button>
        </div>
      </div>
    </form>
  </div>
</div>
