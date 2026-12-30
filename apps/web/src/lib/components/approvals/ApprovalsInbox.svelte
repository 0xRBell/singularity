<script lang="ts">
  import { ShieldCheck } from '@lucide/svelte';
  import { approvalsStore } from '$lib/stores/approvals.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import ApprovalCard from './ApprovalCard.svelte';

  let filter = $state<'pending' | 'all'>('pending');
  let selectedIndex = $state(0);

  let items = $derived(
    filter === 'pending' ? approvalsStore.pendingApprovals : approvalsStore.approvals,
  );

  $effect(() => {
    if (items.length === 0) {
      selectedIndex = 0;
    } else if (selectedIndex >= items.length) {
      selectedIndex = items.length - 1;
    }
  });

  function isEditableTarget(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    const tag = target.tagName.toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select' || target.isContentEditable;
  }

  function handleKeydown(e: KeyboardEvent): void {
    if (
      uiStore.commandPaletteOpen ||
      uiStore.newBotModalOpen ||
      uiStore.newChannelModalOpen ||
      uiStore.workbenchModal
    ) {
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey || isEditableTarget(e.target)) return;
    if (items.length === 0) return;

    const key = e.key.toLowerCase();
    if (key === 'j') {
      e.preventDefault();
      selectedIndex = Math.min(selectedIndex + 1, items.length - 1);
    } else if (key === 'k') {
      e.preventDefault();
      selectedIndex = Math.max(selectedIndex - 1, 0);
    } else if (key === 'a') {
      const current = items[selectedIndex];
      if (
        current &&
        current.status === 'pending' &&
        current.category !== 'code_dispatch' &&
        current.category !== 'code_split'
      ) {
        e.preventDefault();
        void approvalsStore.resolve(current.id, 'approve_once');
      }
    } else if (key === 'd') {
      const current = items[selectedIndex];
      if (current && current.status === 'pending') {
        e.preventDefault();
        void approvalsStore.resolve(current.id, 'deny');
      }
    }
  }
</script>

<svelte:window onkeydown={handleKeydown} />

<div class="flex h-full min-h-0 min-w-0 flex-col">
  <header
    class="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-2 px-6 pt-16 pb-3"
  >
    <div class="flex min-w-0 flex-wrap items-center gap-2.5">
      <h2 class="shrink-0 text-[18px] font-semibold tracking-tight">Approvals Inbox</h2>
      <span class="font-mono-tabular shrink-0 text-[12px] text-base-content/45">
        {approvalsStore.pendingCount} pending
      </span>
      {#if items.length > 0}
        <span class="font-mono-tabular hidden text-[11px] text-base-content/35 lg:inline">
          · J/K navigate · A approve · D deny
        </span>
      {/if}
    </div>

    <div
      class="flex shrink-0 items-center gap-0.5 rounded-full border border-base-content/8 bg-base-200/90 p-1 text-[12px]"
    >
      <button
        type="button"
        onclick={() => (filter = 'pending')}
        class="rounded-full px-3 py-1 font-medium transition-colors {filter === 'pending'
          ? 'bg-base-300/90 text-base-content'
          : 'text-base-content/55 hover:text-base-content'}"
      >
        Pending ({approvalsStore.pendingCount})
      </button>
      <button
        type="button"
        onclick={() => (filter = 'all')}
        class="rounded-full px-3 py-1 font-medium transition-colors {filter === 'all'
          ? 'bg-base-300/90 text-base-content'
          : 'text-base-content/55 hover:text-base-content'}"
      >
        All ({approvalsStore.approvals.length})
      </button>
    </div>
  </header>

  <div class="min-h-0 flex-1 overflow-y-auto px-6 py-3 pb-8">
    <div class="mx-auto max-w-3xl space-y-3.5">
      {#if items.length === 0}
        <div
          class="floating-panel flex flex-col items-center justify-center rounded-2xl border border-base-content/8 bg-base-200/85 py-16 text-center"
        >
          <div
            class="flex h-12 w-12 items-center justify-center rounded-2xl bg-base-100 text-base-content/50"
          >
            <ShieldCheck class="h-6 w-6" />
          </div>
          <p class="mt-3.5 text-[14px] font-semibold">
            {filter === 'pending' ? 'No pending Approvals' : 'No Approvals recorded yet'}
          </p>
          <p class="mt-1 text-[12px] text-base-content/55">
            Sensitive actions requested by Bots will appear here and inline in chat.
          </p>
        </div>
      {:else}
        {#each items as approval, idx (approval.id)}
          <!-- svelte-ignore a11y_click_events_have_key_events -->
          <!-- svelte-ignore a11y_no_static_element_interactions -->
          <div
            onclick={() => (selectedIndex = idx)}
            class="rounded-2xl transition-shadow {idx === selectedIndex
              ? 'ring-2 ring-primary/60 ring-offset-2 ring-offset-base-100'
              : ''}"
          >
            <ApprovalCard {approval} />
          </div>
        {/each}
      {/if}
    </div>
  </div>
</div>
