<script lang="ts">
  import { X } from '@lucide/svelte';
  import { buildManualChildSpec } from '$lib/code-session-tree';
  import { codeSessionsStore } from '$lib/stores/code-sessions.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import Button from '$lib/components/ui/Button.svelte';

  interface Props {
    parentId: string;
    open: boolean;
    onclose: () => void;
    onspawned?: (childId: string) => void;
  }

  let { parentId, open, onclose, onspawned }: Props = $props();

  let title = $state('');
  let goal = $state('');
  let owns = $state('');
  let constraints = $state('');
  let acceptanceCheck = $state('');
  let sharedDecisions = $state('');
  let projectId = $state('');
  let baseBranch = $state('');
  let providerProfileId = $state('');
  let model = $state('');
  let effort = $state('');
  let saving = $state(false);
  let errorMsg = $state<string | null>(null);

  function reset(): void {
    title = '';
    goal = '';
    owns = '';
    constraints = '';
    acceptanceCheck = '';
    sharedDecisions = '';
    projectId = '';
    baseBranch = '';
    providerProfileId = '';
    model = '';
    effort = '';
    errorMsg = null;
  }

  async function handleSubmit(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    if (saving) return;
    saving = true;
    errorMsg = null;
    const spec = buildManualChildSpec({
      title,
      goal,
      owns,
      constraints,
      acceptanceCheck,
      sharedDecisions,
      projectId,
      baseBranch,
      providerProfileId,
      model,
      effort,
    });
    try {
      const childId = await codeSessionsStore.spawnManualChild(parentId, spec);
      reset();
      onspawned?.(childId);
      onclose();
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : 'Failed to spawn child Code Session';
    } finally {
      saving = false;
    }
  }
</script>

{#if open}
  <div class="fixed inset-0 z-50 flex items-center justify-center bg-base-content/20 p-4">
    <form
      class="floating-panel flex max-h-[88vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-base-content/10 bg-base-200 shadow-lg"
      onsubmit={handleSubmit}
    >
      <div class="flex items-center justify-between gap-2 px-4 pt-4">
        <h2 class="text-[14px] font-semibold text-base-content">Spawn child Code Session</h2>
        <button
          type="button"
          class="flex h-7 w-7 items-center justify-center rounded-lg text-base-content/50 hover:bg-base-300"
          aria-label="Close"
          onclick={() => {
            reset();
            onclose();
          }}
        >
          <X class="h-3.5 w-3.5" />
        </button>
      </div>

      <div class="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3">
      <label class="block text-[12px] text-base-content/70">
        Title
        <input
          bind:value={title}
          required
          class="input input-sm mt-1 h-8 w-full rounded-xl bg-base-100 text-[13px]"
        />
      </label>
      <label class="block text-[12px] text-base-content/70">
        Goal
        <textarea
          bind:value={goal}
          required
          rows="2"
          class="textarea textarea-sm mt-1 w-full rounded-xl bg-base-100 text-[13px]"
        ></textarea>
      </label>
      <label class="block text-[12px] text-base-content/70">
        Owns (one path per line)
        <textarea
          bind:value={owns}
          rows="2"
          class="textarea textarea-sm mt-1 w-full rounded-xl bg-base-100 font-mono text-[12px]"
        ></textarea>
      </label>
      <label class="block text-[12px] text-base-content/70">
        Constraints (one per line)
        <textarea
          bind:value={constraints}
          rows="2"
          class="textarea textarea-sm mt-1 w-full rounded-xl bg-base-100 text-[12px]"
        ></textarea>
      </label>
      <label class="block text-[12px] text-base-content/70">
        Acceptance check
        <input
          bind:value={acceptanceCheck}
          required
          class="input input-sm mt-1 h-8 w-full rounded-xl bg-base-100 text-[13px]"
        />
      </label>
      <label class="block text-[12px] text-base-content/70">
        Shared decisions (one per line)
        <textarea
          bind:value={sharedDecisions}
          rows="2"
          class="textarea textarea-sm mt-1 w-full rounded-xl bg-base-100 text-[12px]"
        ></textarea>
      </label>

      <div class="grid grid-cols-2 gap-2">
        <label class="block text-[12px] text-base-content/70">
          Project
          <select
            bind:value={projectId}
            class="select select-sm mt-1 h-8 w-full rounded-xl bg-base-100 text-[12px]"
          >
            <option value="">Parent Project</option>
            {#each codeSessionsStore.projects as project (project.id)}
              <option value={project.id}>{project.name}</option>
            {/each}
          </select>
        </label>
        <label class="block text-[12px] text-base-content/70">
          Base branch
          <input
            bind:value={baseBranch}
            class="input input-sm mt-1 h-8 w-full rounded-xl bg-base-100 text-[12px]"
          />
        </label>
        <label class="block text-[12px] text-base-content/70">
          Provider Profile
          <select
            bind:value={providerProfileId}
            class="select select-sm mt-1 h-8 w-full rounded-xl bg-base-100 text-[12px]"
          >
            <option value="">Parent default</option>
            {#each workspaceStore.profiles as profile (profile.id)}
              <option value={profile.id}>{profile.name}</option>
            {/each}
          </select>
        </label>
        <label class="block text-[12px] text-base-content/70">
          Model
          <input
            bind:value={model}
            class="input input-sm mt-1 h-8 w-full rounded-xl bg-base-100 text-[12px]"
          />
        </label>
        <label class="block text-[12px] text-base-content/70">
          Effort
          <input
            bind:value={effort}
            class="input input-sm mt-1 h-8 w-full rounded-xl bg-base-100 text-[12px]"
          />
        </label>
      </div>

      {#if errorMsg}
        <p class="text-[12px] text-error">{errorMsg}</p>
      {/if}
      </div>

      <div class="flex justify-end gap-2 border-t border-base-content/8 px-4 py-3">
        <Button
          variant="ghost"
          size="sm"
          onclick={() => {
            reset();
            onclose();
          }}
        >
          Cancel
        </Button>
        <Button type="submit" variant="primary" size="sm" disabled={saving}>
          {saving ? 'Spawning...' : 'Spawn child'}
        </Button>
      </div>
    </form>
  </div>
{/if}
