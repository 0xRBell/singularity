<script lang="ts">
  import type { Approval, ProviderProfile, SpawnChildSpec } from '@singularity/contracts';
  import { AlertTriangle, Check, ShieldCheck, X } from '@lucide/svelte';
  import {
    detectSplitOwnsOverlap,
    editedSplitPayload,
    parseSplitChildren,
    splitBriefLines,
    validateSplitSpecs,
  } from '$lib/code-session-tree';
  import { approvalsStore } from '$lib/stores/approvals.svelte';
  import { codeSessionsStore } from '$lib/stores/code-sessions.svelte';
  import { pluginsStore } from '$lib/stores/plugins.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';
  import Button from '$lib/components/ui/Button.svelte';

  interface Props {
    approval: Approval;
    inline?: boolean;
  }

  let { approval, inline = false }: Props = $props();

  let children = $state<SpawnChildSpec[]>([]);
  let initialPayloadSnapshot = $state<string>('');
  let errorMsg = $state<string | null>(null);
  let syncedId = $state<string | null>(null);

  let isDispatch = $derived(approval.category === 'code_dispatch');
  let isPending = $derived(approval.status === 'pending');
  let bot = $derived(
    approval.botId ? (workspaceStore.bots.find((b) => b.id === approval.botId) ?? null) : null,
  );
  let enabledSkillNames = $derived(new Set(pluginsStore.activeSkills.map((s) => s.name)));

  $effect(() => {
    if (approval.id !== syncedId) {
      syncedId = approval.id;
      errorMsg = null;
      const parsed = parseSplitChildren(approval.payload).map((child) => ({
        ...child,
        brief: {
          ...child.brief,
          owns: [...(child.brief.owns ?? [])],
          constraints: [...(child.brief.constraints ?? [])],
          sharedDecisions: [...(child.brief.sharedDecisions ?? [])],
          skills: [...(child.brief.skills ?? [])],
        },
      }));
      children = parsed;
      initialPayloadSnapshot = JSON.stringify(editedSplitPayload(parsed));
    }
  });

  let overlapWarnings = $derived(detectSplitOwnsOverlap(children));
  let validation = $derived(validateSplitSpecs(children, { requireProject: false }));
  let isResolving = $derived(Boolean(approvalsStore.resolvingIds[approval.id]));

  function resolveProfileForChild(child: SpawnChildSpec): ProviderProfile | null {
    const profileId =
      child.providerProfileId ||
      (isDispatch
        ? bot?.defaultCodeProviderProfileId || bot?.defaultProviderProfileId
        : null) ||
      null;
    if (!profileId) return null;
    return workspaceStore.profiles.find((p) => p.id === profileId) ?? null;
  }

  function reasoningLevelsForChild(child: SpawnChildSpec, profile: ProviderProfile | null) {
    const models = profile?.modelCatalog?.models ?? [];
    const chosen = child.model
      ? (models.find((m) => m.id === child.model) ?? null)
      : profile?.modelCatalog?.currentModelId
        ? (models.find((m) => m.id === profile?.modelCatalog?.currentModelId) ?? null)
        : null;
    if (chosen) {
      if (chosen.supportsReasoning === false) return [];
      if (chosen.reasoningLevels && chosen.reasoningLevels.length > 0) {
        return chosen.reasoningLevels;
      }
    }
    return profile?.modelCatalog?.reasoningLevels ?? [];
  }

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

  function toggleSkill(index: number, skillName: string): void {
    if (!isPending) return;
    const child = children[index];
    if (!child) return;
    const current = child.brief.skills ?? [];
    const next = current.includes(skillName)
      ? current.filter((s) => s !== skillName)
      : [...current, skillName];
    updateBrief(index, { skills: next });
  }

  async function approve(): Promise<void> {
    if (!validation.valid) return;
    errorMsg = null;
    try {
      const normalized = editedSplitPayload(children);
      const changed = JSON.stringify(normalized) !== initialPayloadSnapshot;
      await approvalsStore.resolve(
        approval.id,
        'approve_once',
        undefined,
        changed ? normalized : undefined,
      );
    } catch (err) {
      errorMsg =
        err instanceof Error
          ? err.message
          : isDispatch
            ? 'Failed to dispatch Code Sessions'
            : 'Failed to launch split';
    }
  }

  async function deny(): Promise<void> {
    errorMsg = null;
    try {
      await approvalsStore.resolve(approval.id, 'deny');
    } catch (err) {
      errorMsg =
        err instanceof Error
          ? err.message
          : isDispatch
            ? 'Failed to deny dispatch'
            : 'Failed to deny split';
    }
  }
</script>

<div
  class="floating-panel rounded-2xl border bg-base-200/90 p-4 transition-all {isPending
    ? 'border-warning/35'
    : 'border-base-content/8'} {inline ? 'mt-3' : ''}"
  data-testid={isDispatch ? 'code-dispatch-approval-card' : 'code-split-approval-card'}
>
  <div class="flex items-start justify-between gap-3">
    <div class="flex min-w-0 items-start gap-2.5">
      <div
        class="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-xl {isPending
          ? 'bg-warning/15 text-warning'
          : approval.status === 'approved'
            ? 'bg-success/15 text-success'
            : 'bg-error/15 text-error'}"
      >
        {#if isPending}
          <AlertTriangle class="h-4 w-4" />
        {:else if approval.status === 'approved'}
          <ShieldCheck class="h-4 w-4" />
        {:else}
          <X class="h-4 w-4" />
        {/if}
      </div>

      <div class="min-w-0">
        <div class="flex flex-wrap items-center gap-1.5 text-[12px] font-medium text-base-content/65">
          <span>
            {isPending ? 'Approval Required' : 'Approval'} ·
            {isDispatch ? 'Dispatch Agents' : 'Split Agent'}
          </span>
          {#if bot && !inline}
            <span class="font-mono-tabular text-[11px] text-base-content/45">@{bot.slug}</span>
          {/if}
        </div>
        <div class="mt-0.5 text-[14px] font-semibold text-base-content">{approval.title}</div>
      </div>
    </div>

    <div class="shrink-0">
      {#if approval.status === 'pending'}
        <Badge tone="warn">Pending</Badge>
      {:else if approval.status === 'approved'}
        <Badge tone="ok">Approved</Badge>
      {:else if approval.status === 'denied'}
        <Badge tone="err">Denied</Badge>
      {:else}
        <Badge tone="neutral">Expired</Badge>
      {/if}
    </div>
  </div>

  {#if overlapWarnings.length > 0}
    <div
      class="mt-3 rounded-xl border border-warning/30 bg-warning/10 px-3 py-2 text-[12px] text-warning"
      data-testid="split-overlap-warning"
    >
      <div class="flex items-center gap-1.5 font-medium">
        <AlertTriangle class="h-3.5 w-3.5 shrink-0" />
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
      {@const profile = resolveProfileForChild(child)}
      {@const catalogModels = profile?.modelCatalog?.models ?? []}
      {@const reasoningLevels = reasoningLevelsForChild(child, profile)}
      {@const selectedSkills = child.brief.skills ?? []}
      {@const unavailableSkills = selectedSkills.filter((name) => !enabledSkillNames.has(name))}
      {@const hasProject = Boolean(child.projectId?.trim())}
      <div class="rounded-xl border border-base-content/8 bg-base-100/70 p-3">
        <div class="flex items-center justify-between gap-2">
          <input
            value={child.title}
            disabled={!isPending}
            oninput={(e) => updateChild(index, { title: e.currentTarget.value })}
            placeholder="Agent title"
            class="input input-xs h-7 flex-1 rounded-lg bg-base-200 text-[12.5px] font-medium"
            aria-label="Agent title"
          />
          {#if isPending}
            <button
              type="button"
              class="rounded-md px-1.5 py-0.5 text-[11px] text-base-content/50 transition-colors hover:bg-error/10 hover:text-error"
              onclick={() => {
                children = children.filter((_, i) => i !== index);
              }}
            >
              Remove
            </button>
          {/if}
        </div>

        <div class="mt-2 grid grid-cols-2 gap-2">
          <select
            value={child.projectId ?? ''}
            disabled={!isPending}
            onchange={(e) => {
              const nextProjectId = e.currentTarget.value || undefined;
              updateChild(index, {
                projectId: nextProjectId,
                ...(!nextProjectId ? { baseBranch: undefined, branch: undefined } : {}),
              });
            }}
            class="select select-xs h-7 rounded-lg bg-base-200 text-[11px]"
            aria-label="Project"
          >
            <option value="">
              {isDispatch ? 'No repository (fresh context)' : 'Parent Project / Fresh context'}
            </option>
            {#each codeSessionsStore.projects as project (project.id)}
              <option value={project.id}>{project.name}</option>
            {/each}
          </select>

          <input
            value={child.baseBranch ?? ''}
            disabled={!isPending || (isDispatch && !hasProject)}
            oninput={(e) =>
              updateChild(index, {
                baseBranch: e.currentTarget.value.trim() || undefined,
              })}
            placeholder={isDispatch && !hasProject ? 'No repo mounted' : 'Base branch (optional)'}
            aria-label="Base branch"
            class="input input-xs font-mono-tabular h-7 rounded-lg bg-base-200 text-[11px]"
          />

          <input
            value={child.branch ?? ''}
            disabled={!isPending || (isDispatch && !hasProject)}
            oninput={(e) =>
              updateChild(index, {
                branch: e.currentTarget.value.trim() || undefined,
              })}
            placeholder={isDispatch && !hasProject ? 'No repo mounted' : 'Target branch (optional)'}
            aria-label="Target branch"
            class="input input-xs font-mono-tabular h-7 rounded-lg bg-base-200 text-[11px]"
          />

          <select
            value={child.providerProfileId ?? ''}
            disabled={!isPending}
            onchange={(e) =>
              updateChild(index, {
                providerProfileId: e.currentTarget.value || undefined,
                model: undefined,
                effort: undefined,
              })}
            class="select select-xs h-7 rounded-lg bg-base-200 text-[11px]"
            aria-label="Provider Profile"
          >
            <option value="">{isDispatch ? 'Bot / Default profile' : 'Default profile'}</option>
            {#each workspaceStore.profiles as prof (prof.id)}
              <option value={prof.id}>{prof.name}</option>
            {/each}
          </select>

          {#if catalogModels.length > 0}
            <select
              value={child.model ?? ''}
              disabled={!isPending}
              onchange={(e) =>
                updateChild(index, { model: e.currentTarget.value || undefined })}
              class="select select-xs h-7 rounded-lg bg-base-200 text-[11px]"
              aria-label="Model override"
            >
              <option value="">Default model</option>
              {#if child.model && !catalogModels.some((m) => m.id === child.model)}
                <option value={child.model}>{child.model}</option>
              {/if}
              {#each catalogModels as m (m.id)}
                <option value={m.id}>{m.name}</option>
              {/each}
            </select>
          {:else}
            <input
              value={child.model ?? ''}
              disabled={!isPending}
              oninput={(e) =>
                updateChild(index, { model: e.currentTarget.value.trim() || undefined })}
              placeholder="Model override"
              aria-label="Model override"
              class="input input-xs font-mono-tabular h-7 rounded-lg bg-base-200 text-[11px]"
            />
          {/if}

          {#if reasoningLevels.length > 0}
            <select
              value={child.effort ?? ''}
              disabled={!isPending}
              onchange={(e) =>
                updateChild(index, { effort: e.currentTarget.value || undefined })}
              class="select select-xs h-7 rounded-lg bg-base-200 text-[11px]"
              aria-label="Effort override"
            >
              <option value="">Default effort</option>
              {#if child.effort && !reasoningLevels.some((r) => r.id === child.effort)}
                <option value={child.effort}>{child.effort}</option>
              {/if}
              {#each reasoningLevels as lvl (lvl.id)}
                <option value={lvl.id}>{lvl.name}</option>
              {/each}
            </select>
          {:else}
            <input
              value={child.effort ?? ''}
              disabled={!isPending}
              oninput={(e) =>
                updateChild(index, { effort: e.currentTarget.value.trim() || undefined })}
              placeholder="Effort override"
              aria-label="Effort override"
              class="input input-xs font-mono-tabular h-7 rounded-lg bg-base-200 text-[11px]"
            />
          {/if}
        </div>

        <div class="mt-2.5 space-y-2">
          <div>
            <span class="block text-[10px] font-medium text-base-content/45">Goal</span>
            <textarea
              value={child.brief.goal}
              disabled={!isPending}
              oninput={(e) => updateBrief(index, { goal: e.currentTarget.value })}
              rows="2"
              placeholder="Brief goal"
              class="textarea textarea-xs mt-0.5 w-full rounded-lg bg-base-200 text-[12px]"
              aria-label="Brief goal"
            ></textarea>
          </div>

          <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div>
              <span class="block text-[10px] font-medium text-base-content/45">
                Owns (one path per line)
              </span>
              <textarea
                value={child.brief.owns.join('\n')}
                disabled={!isPending}
                oninput={(e) =>
                  updateBrief(index, { owns: splitBriefLines(e.currentTarget.value) })}
                rows="2"
                placeholder="src/..."
                class="textarea textarea-xs font-mono-tabular mt-0.5 w-full rounded-lg bg-base-200 text-[11px]"
                aria-label="Owns"
              ></textarea>
            </div>
            <div>
              <span class="block text-[10px] font-medium text-base-content/45">Constraints</span>
              <textarea
                value={child.brief.constraints.join('\n')}
                disabled={!isPending}
                oninput={(e) =>
                  updateBrief(index, { constraints: splitBriefLines(e.currentTarget.value) })}
                rows="2"
                placeholder="Invariants or fences"
                class="textarea textarea-xs mt-0.5 w-full rounded-lg bg-base-200 text-[11px]"
                aria-label="Constraints"
              ></textarea>
            </div>
          </div>

          <div>
            <span class="block text-[10px] font-medium text-base-content/45">
              Acceptance check
            </span>
            <input
              value={child.brief.acceptanceCheck}
              disabled={!isPending}
              oninput={(e) => updateBrief(index, { acceptanceCheck: e.currentTarget.value })}
              placeholder="Verification command or condition"
              class="input input-xs mt-0.5 h-7 w-full rounded-lg bg-base-200 text-[12px]"
              aria-label="Acceptance check"
            />
          </div>

          <div>
            <span class="block text-[10px] font-medium text-base-content/45">
              Shared decisions
            </span>
            <textarea
              value={child.brief.sharedDecisions.join('\n')}
              disabled={!isPending}
              oninput={(e) =>
                updateBrief(index, { sharedDecisions: splitBriefLines(e.currentTarget.value) })}
              rows="2"
              placeholder="Settled decisions across sessions"
              class="textarea textarea-xs mt-0.5 w-full rounded-lg bg-base-200 text-[11px]"
              aria-label="Shared decisions"
            ></textarea>
          </div>

          {#if pluginsStore.activeSkills.length > 0 || unavailableSkills.length > 0}
            <div>
              <span class="block text-[10px] font-medium text-base-content/45">Skills</span>
              <div class="mt-1 flex flex-wrap gap-1.5" role="group" aria-label="Brief Skills">
                {#each pluginsStore.activeSkills as skill (skill.name)}
                  {@const active = selectedSkills.includes(skill.name)}
                  <button
                    type="button"
                    disabled={!isPending}
                    aria-pressed={active}
                    onclick={() => toggleSkill(index, skill.name)}
                    title={skill.description || skill.name}
                    class="font-mono-tabular inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] transition-colors disabled:opacity-60 {active
                      ? 'border-primary/35 bg-primary/15 font-medium text-primary'
                      : 'border-base-content/10 bg-base-200/75 text-base-content/60 hover:text-base-content'}"
                  >
                    <span>/{skill.name}</span>
                  </button>
                {/each}
                {#each unavailableSkills as skillName (skillName)}
                  <button
                    type="button"
                    disabled={!isPending}
                    aria-pressed={true}
                    onclick={() => toggleSkill(index, skillName)}
                    title="Skill is disabled or unavailable — click to remove"
                    class="font-mono-tabular inline-flex items-center gap-1 rounded-full border border-error/30 bg-error/12 px-2 py-0.5 text-[10.5px] font-medium text-error"
                  >
                    <span>/{skillName}</span>
                    <X class="h-2.5 w-2.5" />
                  </button>
                {/each}
              </div>
            </div>
          {/if}
        </div>
      </div>
    {/each}
  </div>

  {#if isPending && !validation.valid && validation.reason}
    <p class="mt-2.5 text-[11.5px] text-warning">{validation.reason}</p>
  {/if}

  {#if errorMsg}
    <p class="mt-2 text-[12px] text-error" role="alert">{errorMsg}</p>
  {/if}

  {#if isPending}
    <div class="mt-3.5 flex flex-wrap gap-2">
      <Button
        variant="primary"
        size="sm"
        disabled={isResolving || !validation.valid}
        onclick={() => void approve()}
      >
        <Check class="h-3.5 w-3.5" />
        Approve &amp; Launch
      </Button>
      <Button variant="danger" size="sm" disabled={isResolving} onclick={() => void deny()}>
        <X class="h-3.5 w-3.5" />
        Deny
      </Button>
    </div>
  {:else if approval.resolutionNote}
    <div class="mt-2.5 text-[12px] text-base-content/55">
      Note: {approval.resolutionNote}
    </div>
  {/if}
</div>
