<script lang="ts">
  import type { Conversation } from '@singularity/contracts';
  import { MessageSquare, Plus, Search, X } from '@lucide/svelte';
  import { approvalsStore } from '$lib/stores/approvals.svelte';
  import { conversationsStore } from '$lib/stores/conversations.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import WorkingIndicator from '$lib/components/ui/WorkingIndicator.svelte';

  interface Props {
    parentConversationId: string | null;
    threads: Conversation[];
    onOpenThread: (threadId: string) => void | Promise<void>;
  }

  let { parentConversationId, threads, onOpenThread }: Props = $props();

  let pickerOpen = $state(false);
  let pickerQuery = $state('');
  let pickerTriggerEl = $state<HTMLButtonElement | null>(null);
  let pickerPanelEl = $state<HTMLDivElement | null>(null);
  let pickerInputEl = $state<HTMLInputElement | null>(null);
  let openThreadIds = $derived(uiStore.getOpenThreadIds(parentConversationId));
  let openThreadSet = $derived(new Set(openThreadIds));
  let openThreads = $derived(
    openThreadIds
      .map((id) => conversationsStore.findById(id))
      .filter((thread): thread is Conversation => Boolean(thread)),
  );
  let pickerItems = $derived.by(() => {
    const q = pickerQuery.trim().toLowerCase();
    if (!q) return threads;
    return threads.filter((thread) => thread.title.toLowerCase().includes(q));
  });

  $effect(() => {
    void uiStore.threadPickerNonce;
    if (uiStore.consumeThreadPickerRequest()) openPicker();
  });

  function threadHasActiveTurn(threadId: string): boolean {
    return conversationsStore.getActiveTurns(threadId).length > 0;
  }

  function threadPendingApprovals(threadId: string): number {
    return approvalsStore.pendingForConversation(threadId).length;
  }

  function openPicker(): void {
    pickerOpen = true;
    pickerQuery = '';
    queueMicrotask(() => pickerInputEl?.focus());
  }

  function togglePicker(): void {
    if (pickerOpen) {
      pickerOpen = false;
      return;
    }
    openPicker();
  }

  function closePicker(restoreFocus = false): void {
    pickerOpen = false;
    pickerQuery = '';
    if (restoreFocus) queueMicrotask(() => pickerTriggerEl?.focus());
  }

  async function activateThread(threadId: string): Promise<void> {
    closePicker();
    uiStore.activateThreadTab(threadId);
    await onOpenThread(threadId);
  }

  async function openFromPicker(threadId: string): Promise<void> {
    closePicker();
    await onOpenThread(threadId);
  }

  function closeTab(threadId: string): void {
    uiStore.closeThread(threadId);
  }

  function handleTabAuxClick(e: MouseEvent, threadId: string): void {
    if (e.button === 1) {
      e.preventDefault();
      closeTab(threadId);
    }
  }

  function handleTablistKeydown(e: KeyboardEvent): void {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    if (openThreadIds.length === 0) return;
    e.preventDefault();
    const currentIndex = Math.max(
      0,
      openThreadIds.indexOf(uiStore.activeThreadId ?? openThreadIds[0] ?? ''),
    );
    const delta = e.key === 'ArrowRight' ? 1 : -1;
    const nextIndex = (currentIndex + delta + openThreadIds.length) % openThreadIds.length;
    const nextId = openThreadIds[nextIndex];
    if (!nextId) return;
    void activateThread(nextId);
    queueMicrotask(() => {
      const tab = document.querySelector<HTMLButtonElement>(
        `[data-testid="thread-tab"][data-thread-id="${CSS.escape(nextId)}"]`,
      );
      tab?.focus();
    });
  }

  function handleWindowClick(e: MouseEvent): void {
    if (!pickerOpen) return;
    const target = e.target as Node | null;
    if (!target) return;
    if (pickerTriggerEl?.contains(target) || pickerPanelEl?.contains(target)) return;
    closePicker();
  }

  function handleWindowKeydown(e: KeyboardEvent): void {
    if (!pickerOpen) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closePicker(true);
    }
  }

  function handlePickerKeydown(e: KeyboardEvent): void {
    if (e.key === 'Enter') {
      e.preventDefault();
      const first = pickerItems[0];
      if (first) void openFromPicker(first.id);
    }
  }
</script>

<svelte:window onclick={handleWindowClick} onkeydown={handleWindowKeydown} />

<div class="mb-2 flex min-w-0 items-center gap-1" data-testid="thread-tab-strip">
  <div
    role="tablist"
    aria-label="Open Threads"
    tabindex="0"
    class="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
    onkeydown={handleTablistKeydown}
  >
    {#each openThreads as thread (thread.id)}
      {@const tabActive = uiStore.activeThreadId === thread.id}
      {@const pendingApprovals = threadPendingApprovals(thread.id)}
      {@const working = threadHasActiveTurn(thread.id)}
      {@const unseen = uiStore.isThreadUnseen(thread.id)}
      <div
        class="group inline-flex max-w-[148px] shrink-0 items-center rounded-lg transition-colors {tabActive
          ? 'bg-base-300/90 text-base-content'
          : 'text-base-content/60 hover:bg-base-300/60 hover:text-base-content'}"
        data-testid="thread-tab-wrap"
        data-thread-id={thread.id}
      >
        <button
          type="button"
          role="tab"
          aria-selected={tabActive}
          tabindex={tabActive ? 0 : -1}
          onclick={() => void activateThread(thread.id)}
          onauxclick={(e) => handleTabAuxClick(e, thread.id)}
          data-testid="thread-tab"
          data-thread-id={thread.id}
          class="flex min-w-0 items-center gap-1 py-1 pr-0.5 pl-2 text-left text-[11.5px] font-medium whitespace-nowrap"
          title={thread.title}
        >
          {#if pendingApprovals > 0}
            <WorkingIndicator
              phase="waiting_approval"
              variant="dot"
              size="xs"
              title="Waiting for Approval"
            />
          {:else if working}
            <WorkingIndicator phase="working" variant="dot" size="xs" title="Working" />
          {:else if unseen}
            <span
              class="inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-primary"
              data-testid="thread-tab-unseen"
              aria-hidden="true"
            ></span>
          {:else}
            <MessageSquare class="h-3 w-3 shrink-0 opacity-60" />
          {/if}
          <span class="truncate">{thread.title}</span>
        </button>
        <button
          type="button"
          onclick={() => closeTab(thread.id)}
          aria-label="Close {thread.title} tab"
          title="Close tab"
          data-testid="thread-tab-close"
          class="mr-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-base-content/45 transition-opacity hover:bg-base-300/80 hover:text-base-content {tabActive
            ? 'opacity-80 hover:opacity-100'
            : 'opacity-0 group-hover:opacity-80 focus-visible:opacity-100 hover:opacity-100'}"
        >
          <X class="h-3 w-3" />
        </button>
      </div>
    {/each}
  </div>

  <div class="relative shrink-0">
    <button
      bind:this={pickerTriggerEl}
      type="button"
      onclick={togglePicker}
      aria-haspopup="dialog"
      aria-expanded={pickerOpen}
      data-testid="thread-tab-new"
      class="flex h-7 w-7 items-center justify-center rounded-lg transition-colors {pickerOpen
        ? 'bg-base-300/90 text-base-content'
        : 'text-base-content/45 hover:bg-base-300/60 hover:text-base-content'}"
      title="Open Thread"
      aria-label="Open Thread"
    >
      <Plus class="h-3.5 w-3.5" />
    </button>

    {#if pickerOpen}
      <div
        bind:this={pickerPanelEl}
        role="dialog"
        aria-label="Open a Thread"
        data-testid="thread-tab-picker"
        class="floating-panel absolute top-full right-0 z-50 mt-1.5 w-64 overflow-hidden rounded-2xl border border-base-content/10 bg-base-200/98 shadow-lg"
      >
        <div
          class="flex items-center gap-2 border-b border-base-content/8 px-3 py-2 focus-within:ring-2 focus-within:ring-primary/40"
        >
          <Search class="h-3.5 w-3.5 shrink-0 text-base-content/40" />
          <input
            bind:this={pickerInputEl}
            bind:value={pickerQuery}
            onkeydown={handlePickerKeydown}
            type="text"
            placeholder="Search Threads"
            aria-label="Search Threads"
            class="min-w-0 flex-1 bg-transparent text-[12px] text-base-content placeholder:text-base-content/40 focus:outline-none"
          />
        </div>
        <div class="max-h-56 overflow-y-auto p-1.5">
          {#if pickerItems.length > 0}
            {#each pickerItems as thread (thread.id)}
              <button
                type="button"
                onclick={() => void openFromPicker(thread.id)}
                data-testid="thread-tab-picker-row"
                data-thread-id={thread.id}
                class="flex w-full items-center gap-2 rounded-xl px-2 py-1.5 text-left text-[12px] text-base-content/85 transition-colors hover:bg-base-300/75 hover:text-base-content"
              >
                <MessageSquare class="h-3.5 w-3.5 shrink-0 text-primary" />
                <span class="min-w-0 flex-1 truncate">{thread.title}</span>
                {#if openThreadSet.has(thread.id)}
                  <span
                    class="rounded bg-base-300/90 px-1 py-0.5 text-[9.5px] text-base-content/55"
                  >
                    Tab
                  </span>
                {/if}
              </button>
            {/each}
          {:else if pickerQuery.trim()}
            <div class="px-2.5 py-3 text-center text-[12px] text-base-content/45">
              No Threads match "{pickerQuery.trim()}"
            </div>
          {:else}
            <div class="px-2.5 py-3 text-center text-[12px] text-base-content/45">
              No Threads in this conversation yet
            </div>
          {/if}
        </div>
      </div>
    {/if}
  </div>
</div>

{#if uiStore.threadTabCapNotice}
  <p
    class="mb-2 px-1 text-[11px] leading-snug text-base-content/55"
    data-testid="thread-tab-cap-notice"
  >
    Six Threads are already open. Close a tab to open another.
  </p>
{/if}
