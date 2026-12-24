<script lang="ts">
  import type { CodeSessionSummary, PullRequestBinding } from '@singularity/contracts';
  import {
    ExternalLink,
    GitMerge,
    GitPullRequest,
    GitPullRequestClosed,
    GitPullRequestDraft,
    Pin,
    PinOff,
    Unlink,
  } from '@lucide/svelte';
  import {
    getPullRequestGlanceColorClass,
    getPullRequestGlanceIconKey,
    getPullRequestGlanceLabel,
    isSamePullRequestIdentity,
    orderPullRequestBindingsForDisclosure,
    truncatePrTitle,
  } from '$lib/pull-request-glance';
  import {
    parentGlancePullRequest,
    treePullRequestBindings,
  } from '$lib/code-session-tree';
  import { codeSessionsStore } from '$lib/stores/code-sessions.svelte';
  import Button from '$lib/components/ui/Button.svelte';

  interface Props {
    session: CodeSessionSummary;
    anchorRect: DOMRect;
    onclose: () => void;
    onpanelref?: (el: HTMLElement | null) => void;
    onpointerenter?: () => void;
    onpointerleave?: () => void;
    onfocusout?: (e: FocusEvent) => void;
  }

  let {
    session,
    anchorRect,
    onclose,
    onpanelref,
    onpointerenter,
    onpointerleave,
    onfocusout,
  }: Props = $props();

  let panelEl = $state<HTMLElement | null>(null);
  let bindRef = $state('');
  let bindingBusy = $state(false);
  let actionBusyKey = $state<string | null>(null);
  let errorMsg = $state<string | null>(null);
  let panelHeight = $state(240);

  let treeBindings = $derived(treePullRequestBindings(session, codeSessionsStore.sessions));
  let glancePr = $derived(parentGlancePullRequest(session, codeSessionsStore.sessions));
  let orderedBindings = $derived(orderPullRequestBindingsForDisclosure(treeBindings, glancePr));

  function ownsBinding(binding: PullRequestBinding): boolean {
    return (session.pullRequestBindings ?? []).some((owned) =>
      isSamePullRequestIdentity(owned, binding),
    );
  }

  let panelStyle = $derived.by(() => {
    const viewportHeight = typeof window !== 'undefined' ? window.innerHeight : 800;
    const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const panelWidth = 328;
    const left = Math.min(anchorRect.right + 8, Math.max(8, viewportWidth - panelWidth - 8));
    const maxTop = Math.max(8, viewportHeight - panelHeight - 8);
    const top = Math.min(Math.max(8, anchorRect.top - 4), maxTop);
    return `left: ${Math.round(left)}px; top: ${Math.round(top)}px; width: ${panelWidth}px;`;
  });

  $effect(() => {
    onpanelref?.(panelEl);
    return () => {
      onpanelref?.(null);
    };
  });

  $effect(() => {
    if (!panelEl) return;
    const nextHeight = panelEl.offsetHeight;
    if (nextHeight > 0 && nextHeight !== panelHeight) {
      panelHeight = nextHeight;
    }
  });

  function identityKey(b: PullRequestBinding): string {
    return `${b.host.toLowerCase()}/${b.owner.toLowerCase()}/${b.repo.toLowerCase()}#${b.number}`;
  }

  function openExternalPr(url: string): void {
    if (window.singularity?.openExternal) {
      void window.singularity.openExternal(url);
      return;
    }
    window.open(url, '_blank', 'noopener,noreferrer');
  }

  async function handleBindSubmit(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    const trimmed = bindRef.trim();
    if (!trimmed) {
      errorMsg = 'Enter owner/repo#number or a GitHub PR URL.';
      return;
    }
    bindingBusy = true;
    errorMsg = null;
    try {
      await codeSessionsStore.bindPullRequest(session.id, trimmed);
      bindRef = '';
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : 'Failed to bind Pull Request';
    } finally {
      bindingBusy = false;
    }
  }

  async function handleTogglePin(binding: PullRequestBinding, isPinned: boolean): Promise<void> {
    const key = `pin:${identityKey(binding)}`;
    if (actionBusyKey) return;
    actionBusyKey = key;
    errorMsg = null;
    try {
      if (isPinned) {
        await codeSessionsStore.unpinPullRequest(session.id);
      } else {
        await codeSessionsStore.pinPullRequest(session.id, {
          host: binding.host,
          owner: binding.owner,
          repo: binding.repo,
          number: binding.number,
        });
      }
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : 'Failed to update pin';
    } finally {
      actionBusyKey = null;
    }
  }

  async function handleUnbind(binding: PullRequestBinding): Promise<void> {
    const key = `unbind:${identityKey(binding)}`;
    if (actionBusyKey) return;
    actionBusyKey = key;
    errorMsg = null;
    try {
      await codeSessionsStore.unbindPullRequest(session.id, {
        host: binding.host,
        owner: binding.owner,
        repo: binding.repo,
        number: binding.number,
      });
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : 'Failed to unbind Pull Request';
    } finally {
      actionBusyKey = null;
    }
  }

  function handleKeydown(e: KeyboardEvent): void {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onclose();
    }
  }
</script>

<svelte:window onkeydown={handleKeydown} />

<div
  bind:this={panelEl}
  role="region"
  aria-label="Pull Requests for {session.title}"
  style={panelStyle}
  class="floating-panel fixed z-50 rounded-2xl border border-base-content/10 bg-base-200/95 p-3 text-base-content backdrop-blur-md"
  onpointerenter={onpointerenter}
  onpointerleave={onpointerleave}
  onfocusout={onfocusout}
>
  <div class="mb-2 flex items-center justify-between gap-2 px-1">
    <span class="text-[11px] font-medium tracking-wide text-base-content/45 uppercase">
      Pull Requests
    </span>
    {#if orderedBindings.length > 0}
      <span class="font-mono-tabular text-[10.5px] text-base-content/40">
        {orderedBindings.length}
      </span>
    {/if}
  </div>

  {#if orderedBindings.length === 0}
    <p class="px-1 py-2 text-[12px] text-base-content/50">No Pull Requests bound yet.</p>
  {:else}
    <ul class="max-h-64 space-y-1.5 overflow-y-auto pr-0.5">
      {#each orderedBindings as binding (identityKey(binding))}
        {@const iconKey = getPullRequestGlanceIconKey(binding.glance)}
        {@const colorClass = getPullRequestGlanceColorClass(binding.glance)}
        {@const glanceLabel = getPullRequestGlanceLabel(binding.glance)}
        {@const isPinned = isSamePullRequestIdentity(binding, session.pinnedPullRequest)}
        {@const key = identityKey(binding)}
        <li
          class="rounded-xl border border-base-content/7 bg-base-100/75 px-2.5 py-2 transition-colors hover:border-base-content/12"
        >
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-1.5">
                {#if iconKey === 'draft'}
                  <GitPullRequestDraft class="h-3.5 w-3.5 shrink-0 {colorClass}" aria-hidden="true" />
                {:else if iconKey === 'merged'}
                  <GitMerge class="h-3.5 w-3.5 shrink-0 {colorClass}" aria-hidden="true" />
                {:else if iconKey === 'closed'}
                  <GitPullRequestClosed class="h-3.5 w-3.5 shrink-0 {colorClass}" aria-hidden="true" />
                {:else}
                  <GitPullRequest class="h-3.5 w-3.5 shrink-0 {colorClass}" aria-hidden="true" />
                {/if}
                <span class="font-mono-tabular shrink-0 text-[11px] font-medium text-base-content/60">
                  #{binding.number}
                </span>
                <span
                  class="truncate text-[12px] font-medium text-base-content/90"
                  title={binding.title}
                >
                  {truncatePrTitle(binding.title, 48)}
                </span>
              </div>
              <div class="mt-1 flex items-center justify-between gap-2 text-[11px]">
                <span class="truncate text-base-content/45" title="{binding.owner}/{binding.repo}">
                  {binding.owner}/{binding.repo}
                </span>
                <span class="shrink-0 font-medium {colorClass}">{glanceLabel}</span>
              </div>
            </div>
          </div>

          <div class="mt-2 flex items-center justify-end gap-1 border-t border-base-content/6 pt-1.5">
            <button
              type="button"
              onclick={() => openExternalPr(binding.url)}
              class="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] text-base-content/60 transition-colors hover:bg-base-300/65 hover:text-base-content"
              title="Open #{binding.number} on GitHub"
              aria-label="Open #{binding.number} {binding.title} on GitHub"
            >
              <ExternalLink class="h-3 w-3" />
              <span>Open</span>
            </button>
            {#if ownsBinding(binding)}
              <button
                type="button"
                disabled={Boolean(actionBusyKey)}
                onclick={() => handleTogglePin(binding, isPinned)}
                class="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] transition-colors disabled:opacity-45 {isPinned
                  ? 'bg-primary/12 text-primary hover:bg-primary/20'
                  : 'text-base-content/60 hover:bg-base-300/65 hover:text-base-content'}"
                title={isPinned ? 'Unpin Primary Pull Request' : 'Pin as Primary Pull Request'}
                aria-label={isPinned
                  ? `Unpin #${binding.number} ${binding.title}`
                  : `Pin #${binding.number} ${binding.title} as primary`}
              >
                {#if isPinned}
                  <PinOff class="h-3 w-3" />
                  <span>Unpin</span>
                {:else}
                  <Pin class="h-3 w-3" />
                  <span>Pin</span>
                {/if}
              </button>
              <button
                type="button"
                disabled={Boolean(actionBusyKey)}
                onclick={() => handleUnbind(binding)}
                class="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] text-base-content/55 transition-colors hover:bg-error/12 hover:text-error disabled:opacity-45"
                title="Unbind Pull Request"
                aria-label="Unbind #{binding.number} {binding.title}"
              >
                <Unlink class="h-3 w-3" />
                <span>Unbind</span>
              </button>
            {/if}
            {#if actionBusyKey === `pin:${key}` || actionBusyKey === `unbind:${key}`}
              <span class="loading loading-spinner loading-xs ml-1 text-base-content/40"></span>
            {/if}
          </div>
        </li>
      {/each}
    </ul>
  {/if}

  <form
    onsubmit={handleBindSubmit}
    class="mt-2.5 flex items-center gap-1.5 border-t border-base-content/8 pt-2.5"
  >
    <input
      type="text"
      bind:value={bindRef}
      placeholder="owner/repo#number or PR URL"
      aria-label="Bind Pull Request reference"
      disabled={bindingBusy}
      class="input input-xs h-7 min-w-0 flex-1 rounded-lg border border-base-content/10 bg-base-100/85 px-2 text-[11.5px] placeholder:text-base-content/35 focus:border-primary/50 focus:outline-none"
    />
    <Button
      type="submit"
      variant="secondary"
      size="xs"
      disabled={bindingBusy || !bindRef.trim()}
    >
      {bindingBusy ? '...' : 'Bind'}
    </Button>
  </form>

  {#if errorMsg}
    <p role="alert" class="mt-1.5 px-1 text-[11px] leading-snug text-error">
      {errorMsg}
    </p>
  {/if}
</div>
