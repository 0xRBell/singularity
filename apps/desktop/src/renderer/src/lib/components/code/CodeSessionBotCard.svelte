<script lang="ts">
  import { untrack } from 'svelte';
  import type { CodeSessionSummary } from '@singularity/contracts';
  import { ArrowUpRight, Code2, GitBranch, GitPullRequest } from '@lucide/svelte';
  import { approvalsStore } from '$lib/stores/approvals.svelte';
  import { projectCodeSessionBotCard } from '$lib/stores/code-session-events';
  import { codeSessionsStore } from '$lib/stores/code-sessions.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';

  interface Props {
    session: CodeSessionSummary;
  }

  let { session }: Props = $props();

  let card = $derived(
    projectCodeSessionBotCard(
      session,
      approvalsStore.approvals,
      codeSessionsStore.prStatusBySession,
      approvalsStore.hydrated,
    ),
  );

  let primaryWorktree = $derived(card.worktrees[0] ?? null);
  let notablePr = $derived(card.worktrees.find((w) => w.prStatus !== null)?.prStatus ?? null);
  let projectId = $derived(session.mounts[0]?.worktree.projectId ?? null);

  let requestedPrForId = '';
  $effect(() => {
    const id = session.id;
    const hasMounts = session.mounts.length > 0;
    if (!hasMounts || requestedPrForId === id) return;
    requestedPrForId = id;
    untrack(() => {
      if (!codeSessionsStore.prStatusBySession[id]) {
        void codeSessionsStore.refreshPrStatus(id, false).catch(() => {});
      }
    });
  });

  let statusDotClass = $derived(
    card.runtimeState === 'running'
      ? 'bg-primary animate-pulse'
      : card.runtimeState === 'waiting_approval'
        ? 'bg-warning'
        : 'border border-base-content/35 bg-transparent',
  );

  let statusLabel = $derived(
    card.runtimeState === 'running'
      ? 'Running'
      : card.runtimeState === 'waiting_approval'
        ? 'Waiting Approval'
        : card.status === 'archived'
          ? 'Archived'
          : 'Idle',
  );

  function prTone(state: 'OPEN' | 'CLOSED' | 'MERGED', isDraft: boolean): 'ok' | 'accent' | 'neutral' {
    if (state === 'MERGED') return 'accent';
    if (state === 'OPEN' && !isDraft) return 'ok';
    return 'neutral';
  }

  async function openInCodeSurface(): Promise<void> {
    uiStore.selectCodeSession(session.id, projectId);
    await codeSessionsStore.openSession(session.id).catch(() => {});
  }
</script>

<button
  type="button"
  onclick={openInCodeSurface}
  class="group flex w-full items-center justify-between gap-3 rounded-2xl border border-base-content/8 bg-base-200/80 px-4 py-3 text-left transition-colors hover:border-base-content/14 hover:bg-base-200"
  data-testid="code-session-bot-card"
>
  <div class="flex min-w-0 items-center gap-3">
    <div
      class="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-base-300/75 text-base-content/70 ring-1 ring-base-content/6"
    >
      <Code2 class="h-4 w-4" />
    </div>

    <div class="min-w-0">
      <div class="flex flex-wrap items-center gap-2">
        <span class="inline-block h-1.5 w-1.5 shrink-0 rounded-full {statusDotClass}"></span>
        <span class="truncate text-[13.5px] font-semibold text-base-content">
          {card.title}
        </span>
        <span class="text-[11px] text-base-content/45">{statusLabel}</span>
      </div>

      <div class="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-base-content/55">
        {#if primaryWorktree}
          <span class="font-mono-tabular inline-flex items-center gap-1 truncate">
            <GitBranch class="h-3 w-3 shrink-0 opacity-75" />
            <span class="truncate">{primaryWorktree.branch ?? 'HEAD'}</span>
          </span>
        {/if}

        {#if card.worktrees.length > 1}
          <span class="font-mono-tabular text-base-content/40">
            +{card.worktrees.length - 1} worktree{card.worktrees.length === 2 ? '' : 's'}
          </span>
        {/if}

        {#if notablePr}
          <Badge tone={prTone(notablePr.state, notablePr.isDraft)} class="px-2 py-0.5 text-[10px]">
            <GitPullRequest class="h-2.5 w-2.5" />
            #{notablePr.number}
            {notablePr.isDraft ? 'Draft' : notablePr.state}
          </Badge>
        {/if}
      </div>
    </div>
  </div>

  <div class="flex shrink-0 items-center gap-2">
    {#if card.pendingApprovalCount > 0}
      <Badge tone="warn">
        {card.pendingApprovalCount} Approval{card.pendingApprovalCount === 1 ? '' : 's'}
      </Badge>
    {/if}
    <span
      class="inline-flex items-center gap-1 text-[11.5px] font-medium text-base-content/45 transition-colors group-hover:text-primary"
    >
      <span class="hidden sm:inline">Open</span>
      <ArrowUpRight class="h-3.5 w-3.5" />
    </span>
  </div>
</button>
