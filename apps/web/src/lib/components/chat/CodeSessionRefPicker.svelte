<script lang="ts">
  import type { CodeSessionSummary } from '@singularity/contracts';
  import { ArrowLeft, Check, FolderGit2, GitBranch, Search } from '@lucide/svelte';
  import { codeSessionsStore } from '$lib/stores/code-sessions.svelte';
  import { deriveCodeSessionWorkingStatus } from '$lib/working-status';
  import WorkingIndicator from '$lib/components/ui/WorkingIndicator.svelte';

  interface Props {
    selectedIds: string[];
    onToggle: (codeSessionId: string) => void;
    onBack?: (e?: MouseEvent) => void;
    onClose?: (restoreFocus?: boolean) => void;
    placement?: 'above' | 'below-overlay';
    align?: 'left' | 'right';
  }

  let {
    selectedIds,
    onToggle,
    onBack,
    onClose,
    placement = 'above',
    align = 'left',
  }: Props = $props();

  let searchQuery = $state('');
  let activeIndex = $state(0);
  let searchEl = $state<HTMLInputElement | null>(null);
  let listEl = $state<HTMLDivElement | null>(null);

  let selectedSet = $derived(new Set(selectedIds));

  interface SessionGroup {
    key: string;
    projectName: string;
    sessions: CodeSessionSummary[];
  }

  let groupedSessions = $derived.by((): SessionGroup[] => {
    const q = searchQuery.trim().toLowerCase();
    const projectNameById = new Map(codeSessionsStore.projects.map((p) => [p.id, p.name]));
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- local temporary accumulator inside $derived.by
    const byProject = new Map<string, SessionGroup>();

    for (const session of codeSessionsStore.sessions) {
      const primaryMount = session.mounts[0];
      const projectId = primaryMount?.worktree.projectId ?? '__other__';
      const projectName = primaryMount?.projectName ?? projectNameById.get(projectId) ?? 'Agents';
      const branch = primaryMount?.worktree.branch ?? '';

      if (q) {
        const matches =
          session.title.toLowerCase().includes(q) ||
          projectName.toLowerCase().includes(q) ||
          branch.toLowerCase().includes(q);
        if (!matches) continue;
      }

      let group = byProject.get(projectId);
      if (!group) {
        group = { key: projectId, projectName, sessions: [] };
        byProject.set(projectId, group);
      }
      group.sessions.push(session);
    }

    return Array.from(byProject.values()).sort((a, b) =>
      a.projectName.localeCompare(b.projectName),
    );
  });

  let flatSessions = $derived(groupedSessions.flatMap((g) => g.sessions));
  let activeSession = $derived(flatSessions[activeIndex] ?? null);

  $effect(() => {
    queueMicrotask(() => searchEl?.focus());
  });

  $effect(() => {
    const len = flatSessions.length;
    if (len === 0) {
      activeIndex = 0;
    } else if (activeIndex >= len) {
      activeIndex = len - 1;
    }
  });

  $effect(() => {
    const active = activeSession;
    if (!active || !listEl) return;
    const optionEl = listEl.querySelector(`[data-option-id="${CSS.escape(active.id)}"]`);
    if (optionEl instanceof HTMLElement) {
      optionEl.scrollIntoView({ block: 'nearest' });
    }
  });

  function handleKeydown(e: KeyboardEvent): void {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose?.(true);
      return;
    }
    if (e.key === 'ArrowDown') {
      if (flatSessions.length === 0) return;
      e.preventDefault();
      activeIndex = (activeIndex + 1) % flatSessions.length;
      return;
    }
    if (e.key === 'ArrowUp') {
      if (flatSessions.length === 0) return;
      e.preventDefault();
      activeIndex = (activeIndex - 1 + flatSessions.length) % flatSessions.length;
      return;
    }
    if (e.key === 'Enter' && !e.isComposing) {
      if (!activeSession) return;
      e.preventDefault();
      onToggle(activeSession.id);
    }
  }
</script>

<div
  role="listbox"
  tabindex="-1"
  aria-label="Reference an Agent"
  aria-multiselectable="true"
  aria-activedescendant={activeSession ? `ref-agent-opt-${activeSession.id}` : undefined}
  onkeydown={handleKeydown}
  class="floating-panel absolute z-40 flex w-76 flex-col overflow-hidden rounded-2xl border border-base-content/10 bg-base-200 {placement ===
  'below-overlay'
    ? 'top-full mt-2'
    : 'bottom-full mb-2'} {align === 'right' ? 'right-0' : 'left-0'}"
>
  <div class="flex items-center gap-1.5 border-b border-base-content/8 px-2.5 py-2">
    {#if onBack}
      <button
        type="button"
        onclick={(e) => onBack(e)}
        class="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-base-content/55 transition-colors hover:bg-base-300/70 hover:text-base-content"
        title="Back to insert menu"
        aria-label="Back to insert menu"
      >
        <ArrowLeft class="h-3.5 w-3.5" />
      </button>
    {/if}
    <Search class="h-3.5 w-3.5 shrink-0 text-base-content/40" />
    <input
      bind:this={searchEl}
      bind:value={searchQuery}
      type="text"
      placeholder="Reference an Agent..."
      aria-label="Filter Agents to reference"
      class="min-w-0 flex-1 bg-transparent text-[12px] text-base-content placeholder:text-base-content/40 focus:outline-none"
    />
    {#if selectedIds.length > 0}
      <span
        class="font-mono-tabular shrink-0 rounded-full bg-primary/15 px-1.5 py-0.5 text-[10px] font-semibold text-primary"
      >
        {selectedIds.length}
      </span>
    {/if}
  </div>

  <div bind:this={listEl} class="max-h-64 overflow-y-auto p-1.5">
    {#if codeSessionsStore.sessions.length === 0}
      <div class="px-3 py-4 text-center text-[12px] text-base-content/50">No Agents yet.</div>
    {:else if groupedSessions.length === 0}
      <div class="px-3 py-4 text-center text-[12px] text-base-content/50">
        No Agents match "{searchQuery.trim()}".
      </div>
    {:else}
      {#each groupedSessions as group (group.key)}
        <div class="mb-1.5 last:mb-0">
          <div
            class="flex items-center gap-1.5 px-2.5 pt-1.5 pb-1 text-[10px] font-semibold tracking-wider text-base-content/45 uppercase"
          >
            <FolderGit2 class="h-3 w-3 shrink-0 opacity-75" />
            <span class="truncate">{group.projectName}</span>
          </div>

          {#each group.sessions as session (session.id)}
            {@const isSelected = selectedSet.has(session.id)}
            {@const isActive = activeSession?.id === session.id}
            {@const branch = session.mounts[0]?.worktree.branch}
            <button
              id="ref-agent-opt-{session.id}"
              data-option-id={session.id}
              type="button"
              role="option"
              aria-selected={isSelected}
              onmouseenter={() => {
                const idx = flatSessions.findIndex((s) => s.id === session.id);
                if (idx >= 0) activeIndex = idx;
              }}
              onclick={() => onToggle(session.id)}
              class="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12px] transition-colors {isSelected
                ? isActive
                  ? 'bg-primary/20 font-medium text-base-content'
                  : 'bg-primary/15 font-medium text-base-content'
                : isActive
                  ? 'bg-base-300/65 text-base-content'
                  : 'text-base-content/80 hover:bg-base-300/65'}"
            >
              <span class="min-w-0 flex-1">
                <span class="flex items-center gap-1.5">
                  <WorkingIndicator
                    status={deriveCodeSessionWorkingStatus({
                      session,
                      streaming: codeSessionsStore.streamingBySession[session.id] ?? null,
                      messages: codeSessionsStore.messagesBySession[session.id],
                    })}
                    variant="dot"
                    size="xs"
                  />
                  <span class="truncate">{session.title}</span>
                  {#if session.status === 'archived'}
                    <span
                      class="shrink-0 rounded bg-base-300/80 px-1 py-0.2 text-[9px] font-normal text-base-content/50"
                    >
                      archived
                    </span>
                  {/if}
                </span>
                {#if branch}
                  <span
                    class="font-mono-tabular mt-0.5 flex items-center gap-1 truncate pl-3 text-[10px] text-base-content/45"
                  >
                    <GitBranch class="h-2.5 w-2.5 shrink-0 opacity-75" />
                    <span class="truncate">{branch}</span>
                  </span>
                {/if}
              </span>
              {#if isSelected}
                <Check class="h-3.5 w-3.5 shrink-0 text-primary" />
              {/if}
            </button>
          {/each}
        </div>
      {/each}
    {/if}
  </div>
</div>
