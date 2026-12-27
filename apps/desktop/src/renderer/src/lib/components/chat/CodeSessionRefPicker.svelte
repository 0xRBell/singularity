<script lang="ts">
  import type { CodeSessionSummary } from '@singularity/contracts';
  import { Check, Code2, FolderGit2, GitBranch, Search } from '@lucide/svelte';
  import { codeSessionsStore } from '$lib/stores/code-sessions.svelte';
  import { deriveCodeSessionWorkingStatus } from '$lib/working-status';
  import WorkingIndicator from '$lib/components/ui/WorkingIndicator.svelte';
  import type { ComposerPlusMenuContext, ComposerPopupPlacement } from './Composer.svelte';

  const SUBPICKER_ID = 'code-session-ref';

  interface Props {
    selectedIds: string[];
    onToggle: (codeSessionId: string) => void;
    disabled?: boolean;
    compact?: boolean;
    align?: 'left' | 'right';
    popupPlacement?: ComposerPopupPlacement;
    menu?: ComposerPlusMenuContext;
  }

  let {
    selectedIds,
    onToggle,
    disabled = false,
    compact = false,
    align = 'left',
    popupPlacement = 'above',
    menu,
  }: Props = $props();

  let standaloneOpen = $state(false);
  let searchQuery = $state('');
  let rootEl = $state<HTMLDivElement | null>(null);
  let searchEl = $state<HTMLInputElement | null>(null);

  let isOpen = $derived(menu ? menu.activeSubpicker === SUBPICKER_ID : standaloneOpen);
  let effectivePlacement = $derived(menu?.popupPlacement ?? popupPlacement);
  let selectedSet = $derived(new Set(selectedIds));

  interface SessionGroup {
    key: string;
    projectName: string;
    sessions: CodeSessionSummary[];
  }

  let groupedSessions = $derived.by((): SessionGroup[] => {
    const q = searchQuery.trim().toLowerCase();
    const projectNameById = new Map(codeSessionsStore.projects.map((p) => [p.id, p.name]));
    const byProject = new Map<string, SessionGroup>();

    for (const session of codeSessionsStore.sessions) {
      const primaryMount = session.mounts[0];
      const projectId = primaryMount?.worktree.projectId ?? '__other__';
      const projectName =
        primaryMount?.projectName ?? projectNameById.get(projectId) ?? 'Agents';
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

  let wasOpen = false;
  $effect(() => {
    const nowOpen = isOpen;
    const input = searchEl;
    if (nowOpen && !wasOpen) {
      searchQuery = '';
    }
    wasOpen = nowOpen;
    if (nowOpen && input) {
      queueMicrotask(() => input.focus());
    }
  });

  $effect(() => {
    if (disabled && standaloneOpen) {
      standaloneOpen = false;
    }
  });

  function toggleMenu(): void {
    if (disabled) return;
    standaloneOpen = !standaloneOpen;
  }

  function openFromMenu(): void {
    if (disabled || !menu) return;
    menu.openSubpicker(SUBPICKER_ID);
  }

  function handlePanelKeydown(e: KeyboardEvent): void {
    if (e.key !== 'Escape' || !isOpen) return;
    e.preventDefault();
    e.stopPropagation();
    if (menu) {
      menu.close({ focusTrigger: true });
    } else {
      standaloneOpen = false;
    }
  }

  function handleWindowClick(e: MouseEvent): void {
    if (menu || !standaloneOpen) return;
    const target = e.target as Node | null;
    if (rootEl && target && !rootEl.contains(target)) {
      standaloneOpen = false;
    }
  }

  function handleWindowKeydown(e: KeyboardEvent): void {
    if (menu || e.key !== 'Escape' || !standaloneOpen) return;
    e.preventDefault();
    e.stopPropagation();
    standaloneOpen = false;
  }
</script>

<svelte:window onclick={handleWindowClick} onkeydown={handleWindowKeydown} />

{#snippet pickerPanel()}
  <div
    role="listbox"
    tabindex="-1"
    aria-label="Reference an Agent"
    aria-multiselectable="true"
    onkeydown={handlePanelKeydown}
    class="floating-panel absolute z-40 flex w-76 flex-col overflow-hidden rounded-2xl border border-base-content/10 bg-base-200 {effectivePlacement ===
    'below-overlay'
      ? 'top-full mt-2'
      : 'bottom-full mb-2'} {align === 'right' ? 'right-0' : 'left-0'}"
  >
    <div class="flex items-center gap-1.5 border-b border-base-content/8 px-3 py-2">
      <Search class="h-3.5 w-3.5 shrink-0 text-base-content/40" />
      <input
        bind:this={searchEl}
        bind:value={searchQuery}
        type="text"
        aria-label="Search Agents"
        placeholder="Reference an Agent..."
        class="min-w-0 flex-1 bg-transparent text-[12px] text-base-content placeholder:text-base-content/40 focus:outline-none"
      />
    </div>

    <div class="max-h-64 overflow-y-auto p-1.5">
      {#if codeSessionsStore.sessions.length === 0}
        <div class="px-3 py-4 text-center text-[12px] text-base-content/50">
          No Agents yet.
        </div>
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
              {@const branch = session.mounts[0]?.worktree.branch}
              <button
                type="button"
                role="option"
                aria-selected={isSelected}
                onclick={() => onToggle(session.id)}
                class="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12px] transition-colors focus-visible:ring-1 focus-visible:ring-primary/50 focus-visible:outline-none {isSelected
                  ? 'bg-primary/15 font-medium text-base-content'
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
{/snippet}

{#if menu}
  {#if menu.activeSubpicker === null}
    <button
      type="button"
      role="menuitem"
      {disabled}
      aria-haspopup="listbox"
      aria-expanded={false}
      onclick={openFromMenu}
      class="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12px] text-base-content/85 transition-colors hover:bg-base-300/65 hover:text-base-content focus-visible:bg-base-300/65 focus-visible:text-base-content focus-visible:outline-none disabled:opacity-40"
    >
      <span class="flex items-center gap-2">
        <Code2 class="h-3.5 w-3.5 text-base-content/60" />
        <span>Reference Agent</span>
      </span>
      {#if selectedIds.length > 0}
        <span
          class="font-mono-tabular flex h-4 min-w-4 items-center justify-center rounded-full bg-primary/15 px-1 text-[10px] font-medium text-primary"
        >
          {selectedIds.length}
        </span>
      {/if}
    </button>
  {:else if isOpen}
    {@render pickerPanel()}
  {/if}
{:else}
  <div bind:this={rootEl} class="relative shrink-0">
    <button
      type="button"
      {disabled}
      onclick={toggleMenu}
      aria-haspopup="listbox"
      aria-expanded={standaloneOpen}
      title="Reference Agent"
      aria-label="Reference Agent"
      class="relative flex items-center justify-center rounded-full transition-colors disabled:opacity-40 {compact
        ? 'h-6 w-6'
        : 'h-7 w-7'} {selectedIds.length > 0 || standaloneOpen
        ? 'bg-primary/15 text-primary'
        : 'text-base-content/60 hover:bg-base-300/70 hover:text-base-content'}"
    >
      <Code2 class={compact ? 'h-3 w-3' : 'h-3.5 w-3.5'} />
      {#if selectedIds.length > 0}
        <span
          class="font-mono-tabular absolute -top-0.5 -right-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-primary px-0.5 text-[9px] font-semibold text-primary-content"
        >
          {selectedIds.length}
        </span>
      {/if}
    </button>

    {#if standaloneOpen}
      {@render pickerPanel()}
    {/if}
  </div>
{/if}
