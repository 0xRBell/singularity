<script lang="ts">
  import type { Snippet } from 'svelte';
  import { uiStore } from '$lib/stores/ui.svelte';

  interface Props {
    labelledBy: string;
    maxWidthClass?: string;
    children: Snippet;
  }

  let { labelledBy, maxWidthClass = 'max-w-4xl', children }: Props = $props();

  function close(): void {
    uiStore.closeWorkbenchModal();
  }

  function handleKeydown(e: KeyboardEvent): void {
    if (e.key !== 'Escape') return;
    if (typeof document !== 'undefined') {
      const dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
      if (dialogs.length > 1) return;
    }
    e.preventDefault();
    close();
  }
</script>

<svelte:window onkeydown={handleKeydown} />

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
  onclick={(e) => {
    if (e.target === e.currentTarget) close();
  }}
>
  <div
    role="dialog"
    aria-modal="true"
    aria-labelledby={labelledBy}
    class="floating-panel flex max-h-[88vh] w-full flex-col overflow-hidden rounded-2xl border border-base-content/10 bg-base-200/95 {maxWidthClass}"
  >
    {@render children()}
  </div>
</div>
