<script lang="ts">
  import type { Approval, SpawnChildSpec } from '@singularity/contracts';
  import { AlertTriangle, Check, X } from '@lucide/svelte';
  import {
    detectSplitOwnsOverlap,
    editedSplitPayload,
    parseSplitChildren,
    splitBriefLines,
  } from '$lib/code-session-tree';
  import { approvalsStore } from '$lib/stores/approvals.svelte';
  import { codeSessionsStore } from '$lib/stores/code-sessions.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import Button from '$lib/components/ui/Button.svelte';

  interface Props {
    approval: Approval;
    inline?: boolean;
  }

  let { approval, inline = false }: Props = $props();

  let children = $state<SpawnChildSpec[]>([]);
  let errorMsg = $state<string | null>(null);
  let syncedId = $state<string | null>(null);

  $effect(() => {
    if (approval.id !== syncedId) {
      syncedId = approval.id;
      children = parseSplitChildren(approval.payload).map((child) => ({
        ...child,
        brief: {
          ...child.brief,
          owns: [...(child.brief.owns ?? [])],
          constraints: [...(child.brief.constraints ?? [])],
          sharedDecisions: [...(child.brief.sharedDecisions ?? [])],
        },
      }));
    }
  });

  let overlapWarnings = $derived(detectSplitOwnsOverlap(children));
  let isResolving = $derived(Boolean(approvalsStore.resolvingIds[approval.id]));

  function updateChild(index: number, patch: Partial<SpawnChildSpec>): void {
    children = children.map((child, i) => (i === index ? { ...child, ...patch } : child));
  }

  function updateBrief(
    index: number,
    patch: Partial<SpawnChildSpec['brief']>,
  ): void {
    children = children.map((child, i) =>
      i === index ? { ...child, brief: { ...child.brief, ...patch } } : child,
    );
  }

  async function approve(): Promise<void> {
    errorMsg = null;
    try {
      await approvalsStore.resolve(
        approval.id,
        'approve_once',
        undefined,
        editedSplitPayload(children),
      );
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : 'Failed to launch split';
    }
  }

  async function deny(): Promise<void> {
    errorMsg = null;
    try {
      await approvalsStore.resolve(approval.id, 'deny');
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : 'Failed to deny split';
    }
  }
</script>

<div
  class="floating-panel rounded-2xl border border-warning/35 bg-base-200/90 p-4 {inline
    ? 'mt-3'
    : ''}"
>
  <div class="text-[12px] font-medium text-base-content/65">Approval Required · Split Code Session</div>
  <div class="mt-0.5 text-[14px] font-semibold text-base-content">{approval.title}</div>

  {#if overlapWarnings.length > 0}
    <div class="mt-3 rounded-xl border border-warning/30 bg-warning/10 px-3 py-2 text-[12px] text-warning">
      <div class="flex items-center gap-1.5 font-medium">
        <AlertTriangle class="h-3.5 w-3.5" />
        Overlapping owns
      </div>
      <ul class="mt-1 list-disc pl-5 text-base-content/75">
        {#each overlapWarnings as warning (warning)}
          <li>{warning}</li>
        {/each}
      </ul>
    </div>
  {/if}

  <div class="mt-3 space-y-3">
    {#each children as child, index (index)}
      <div class="rounded-xl border border-base-content/8 bg-base-100/70 p-3">
        <div class="flex items-center justify-between gap-2">
          <input
            value={child.title}
            oninput={(e) => updateChild(index, { title: e.currentTarget.value })}
            class="input input-xs h-7 flex-1 rounded-lg bg-base-200 text-[12.5px] font-medium"
            aria-label="Child title"
          />
          <button
            type="button"
            class="text-[11px] text-base-content/50 hover:text-error"
            onclick={() => {
              children = children.filter((_, i) => i !== index);
            }}
          >
            Remove
          </button>
        </div>
        <div class="mt-2 grid grid-cols-2 gap-2">
          <select
            value={child.projectId ?? ''}
            onchange={(e) =>
              updateChild(index, {
                projectId: e.currentTarget.value || undefined,
              })}
            class="select select-xs h-7 rounded-lg bg-base-200 text-[11px]"
            aria-label="Project"
          >
            <option value="">Parent Project</option>
            {#each codeSessionsStore.projects as project (project.id)}
              <option value={project.id}>{project.name}</option>
            {/each}
          </select>
          <input
            value={child.baseBranch ?? ''}
            oninput={(e) =>
              updateChild(index, {
                baseBranch: e.currentTarget.value.trim() || undefined,
              })}
            placeholder="Base branch"
            class="input input-xs h-7 rounded-lg bg-base-200 text-[11px]"
          />
          <select
            value={child.providerProfileId ?? ''}
            onchange={(e) =>
              updateChild(index, {
                providerProfileId: e.currentTarget.value || undefined,
              })}
            class="select select-xs h-7 rounded-lg bg-base-200 text-[11px]"
            aria-label="Provider Profile"
          >
            <option value="">Default profile</option>
            {#each workspaceStore.profiles as profile (profile.id)}
              <option value={profile.id}>{profile.name}</option>
            {/each}
          </select>
          <input
            value={child.model ?? ''}
            oninput={(e) =>
              updateChild(index, { model: e.currentTarget.value.trim() || null })}
            placeholder="Model override"
            class="input input-xs h-7 rounded-lg bg-base-200 text-[11px]"
          />
          <input
            value={child.effort ?? ''}
            oninput={(e) =>
              updateChild(index, { effort: e.currentTarget.value.trim() || null })}
            placeholder="Effort override"
            class="input input-xs h-7 rounded-lg bg-base-200 text-[11px]"
            aria-label="Effort override"
          />
        </div>
        <textarea
          value={child.brief.goal}
          oninput={(e) => updateBrief(index, { goal: e.currentTarget.value })}
          rows="2"
          class="textarea textarea-xs mt-2 w-full rounded-lg bg-base-200 text-[12px]"
          aria-label="Brief goal"
        ></textarea>
        <textarea
          value={child.brief.owns.join('\n')}
          oninput={(e) => updateBrief(index, { owns: splitBriefLines(e.currentTarget.value) })}
          rows="2"
          class="textarea textarea-xs mt-2 w-full rounded-lg bg-base-200 font-mono text-[11px]"
          aria-label="Owns"
        ></textarea>
        <textarea
          value={child.brief.constraints.join('\n')}
          oninput={(e) =>
            updateBrief(index, { constraints: splitBriefLines(e.currentTarget.value) })}
          rows="2"
          class="textarea textarea-xs mt-2 w-full rounded-lg bg-base-200 text-[11px]"
          aria-label="Constraints"
        ></textarea>
        <input
          value={child.brief.acceptanceCheck}
          oninput={(e) => updateBrief(index, { acceptanceCheck: e.currentTarget.value })}
          class="input input-xs mt-2 h-7 w-full rounded-lg bg-base-200 text-[12px]"
          aria-label="Acceptance check"
        />
        <textarea
          value={child.brief.sharedDecisions.join('\n')}
          oninput={(e) =>
            updateBrief(index, { sharedDecisions: splitBriefLines(e.currentTarget.value) })}
          rows="2"
          class="textarea textarea-xs mt-2 w-full rounded-lg bg-base-200 text-[11px]"
          aria-label="Shared decisions"
        ></textarea>
      </div>
    {/each}
  </div>

  {#if errorMsg}
    <p class="mt-2 text-[12px] text-error">{errorMsg}</p>
  {/if}

  {#if approval.status === 'pending'}
    <div class="mt-3.5 flex flex-wrap gap-2">
      <Button
        variant="primary"
        size="sm"
        disabled={isResolving || children.length === 0}
        onclick={() => void approve()}
      >
        <Check class="h-3.5 w-3.5" />
        Approve & Launch
      </Button>
      <Button variant="danger" size="sm" disabled={isResolving} onclick={() => void deny()}>
        <X class="h-3.5 w-3.5" />
        Deny
      </Button>
    </div>
  {/if}
</div>
