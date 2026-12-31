<script lang="ts">
  import type {
    BuildCodeSessionInput,
    CodeSessionSummary,
    PlanBuildDelivery,
    PlanBuildMode,
  } from '@singularity/contracts';
  import {
    defaultPlanBuildMode,
    findPlanArtifactPath,
    parsePlanBrief,
    stripPlanTitleSuffix,
  } from '$lib/plan-build';
  import { codeSessionsStore } from '$lib/stores/code-sessions.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import ModelPicker, { type ModelSelectionValue } from '$lib/components/chat/ModelPicker.svelte';

  interface Props {
    session: CodeSessionSummary;
    open: boolean;
    align?: 'left' | 'right';
    strategy?: 'absolute' | 'fixed';
    onClose: () => void;
    onStarted: (sessionId: string) => void;
  }

  let {
    session,
    open,
    align = 'right',
    strategy = 'absolute',
    onClose,
    onStarted,
  }: Props = $props();

  let panelEl = $state<HTMLDivElement | null>(null);
  let fixedStyle = $state('');

  let mode = $state<PlanBuildMode>('continue');
  let delivery = $state<PlanBuildDelivery>('open_pr');
  let note = $state('');
  let title = $state('');
  let projectId = $state('');
  let starting = $state(false);
  let error = $state<string | null>(null);
  let modelSelection = $state<ModelSelectionValue>({
    providerProfileId: '',
    modelId: null,
    reasoningLevel: null,
  });

  const brief = $derived(parsePlanBrief(session.briefJson));
  const planPath = $derived(
    findPlanArtifactPath({
      owns: brief?.owns,
    }),
  );
  const needsProjectPicker = $derived(mode === 'spawn' && session.mounts.length === 0);

  $effect(() => {
    if (!open) return;
    mode = defaultPlanBuildMode(session.mounts.length);
    delivery = 'open_pr';
    note = '';
    title = stripPlanTitleSuffix(session.title);
    projectId = session.mounts[0]?.worktree.projectId ?? codeSessionsStore.projects[0]?.id ?? '';
    error = null;
    starting = false;
    modelSelection = {
      providerProfileId: session.providerProfileId,
      modelId: session.model,
      reasoningLevel: session.effort,
    };
  });

  $effect(() => {
    if (!open || strategy !== 'fixed') {
      fixedStyle = '';
      return;
    }
    const place = () => {
      const anchor = panelEl?.parentElement;
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      const width = Math.min(352, window.innerWidth - 32);
      const left =
        align === 'right'
          ? Math.max(16, Math.min(rect.right - width, window.innerWidth - width - 16))
          : Math.max(16, Math.min(rect.left, window.innerWidth - width - 16));
      const estimatedHeight = 420;
      const below = rect.bottom + 6;
      const top =
        below + estimatedHeight > window.innerHeight - 16
          ? Math.max(16, rect.top - estimatedHeight - 6)
          : below;
      fixedStyle = `top:${top}px;left:${left}px;width:${width}px;`;
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  });

  $effect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (panelEl?.contains(target) || panelEl?.parentElement?.contains(target)) return;
      onClose();
    };
    const onKeydown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeydown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeydown);
    };
  });

  async function startBuild(): Promise<void> {
    if (starting) return;
    starting = true;
    error = null;
    try {
      const input: BuildCodeSessionInput = {
        mode,
        delivery,
        providerProfileId: modelSelection.providerProfileId || session.providerProfileId,
        model: modelSelection.modelId,
        effort: modelSelection.reasoningLevel,
        ...(note.trim() ? { note: note.trim() } : {}),
        ...(mode === 'spawn' ? { title: title.trim() || session.title } : {}),
        ...(mode === 'spawn' && projectId ? { projectId } : {}),
      };
      const result = await codeSessionsStore.buildFromPlan(session.id, input);
      onStarted(result.codeSession.id);
      onClose();
    } catch (err) {
      error = err instanceof Error ? err.message : 'Failed to start Build';
    } finally {
      starting = false;
    }
  }
</script>

{#if open}
  <div
    bind:this={panelEl}
    class="floating-panel z-50 w-[min(22rem,calc(100vw-2rem))] rounded-2xl border border-base-content/10 bg-base-200 p-3 shadow-lg {strategy ===
    'fixed'
      ? 'fixed'
      : `absolute mt-1.5 ${align === 'right' ? 'right-0' : 'left-0'}`}"
    style={strategy === 'fixed' ? fixedStyle : undefined}
    role="dialog"
    aria-label="Build {session.title}"
    data-testid="plan-build-popover"
  >
    <div class="text-[13px] font-semibold tracking-tight text-base-content">
      Build {session.title}
    </div>
    {#if planPath}
      <p class="mt-1 truncate font-mono text-[11px] text-base-content/55" title={planPath}>
        {planPath}
      </p>
    {/if}

    <fieldset class="mt-3 space-y-1.5">
      <legend class="text-[11px] font-medium text-base-content/60">Mode</legend>
      <label class="flex items-center gap-2 text-[12px] text-base-content">
        <input
          type="radio"
          name="plan-build-mode-{session.id}"
          bind:group={mode}
          value="continue"
        />
        Continue this Agent
      </label>
      <label class="flex items-center gap-2 text-[12px] text-base-content">
        <input type="radio" name="plan-build-mode-{session.id}" bind:group={mode} value="spawn" />
        New Agent
      </label>
    </fieldset>

    {#if mode === 'spawn'}
      <label class="mt-2 block text-[11px] font-medium text-base-content/60">
        Title
        <input
          class="input input-xs mt-1 h-7 w-full rounded-lg bg-base-100 text-[12px]"
          bind:value={title}
        />
      </label>
    {/if}

    {#if needsProjectPicker}
      <label class="mt-2 block text-[11px] font-medium text-base-content/60">
        Project
        <select
          class="select select-xs mt-1 h-7 w-full rounded-lg bg-base-100 text-[12px]"
          bind:value={projectId}
        >
          <option value="">Fresh context</option>
          {#each codeSessionsStore.projects as project (project.id)}
            <option value={project.id}>{project.name}</option>
          {/each}
        </select>
      </label>
    {/if}

    <label class="mt-2 block text-[11px] font-medium text-base-content/60">
      Delivery
      <select
        class="select select-xs mt-1 h-7 w-full rounded-lg bg-base-100 text-[12px]"
        bind:value={delivery}
      >
        <option value="open_pr">Open Pull Request</option>
        <option value="draft_pr">Draft Pull Request</option>
        <option value="branch_only">Branch only</option>
      </select>
    </label>

    <div class="mt-2">
      <ModelPicker
        selectedProfileId={modelSelection.providerProfileId}
        selectedModelId={modelSelection.modelId}
        selectedReasoningLevel={modelSelection.reasoningLevel}
        compact={true}
        onChange={(next) => {
          modelSelection = next;
        }}
      />
    </div>

    <label class="mt-2 block text-[11px] font-medium text-base-content/60">
      Note
      <textarea
        class="textarea textarea-xs mt-1 min-h-14 w-full rounded-lg bg-base-100 text-[12px]"
        bind:value={note}
        maxlength="2000"
        placeholder="Optional approval note"></textarea>
    </label>

    <p class="mt-2 text-[11px] leading-snug text-base-content/55">
      Starts implementation from the approved plan. Force-push, default-branch push, and writes
      outside the Worktree still ask for Approval.
    </p>

    {#if error}
      <p class="mt-2 text-[11px] text-error" role="alert">{error}</p>
    {/if}

    <div class="mt-3 flex items-center justify-end gap-1.5">
      <Button variant="ghost" size="xs" onclick={onClose} disabled={starting}>Cancel</Button>
      <Button variant="primary" size="xs" onclick={() => void startBuild()} disabled={starting}>
        {starting ? 'Starting…' : 'Start Build'}
      </Button>
    </div>
  </div>
{/if}
