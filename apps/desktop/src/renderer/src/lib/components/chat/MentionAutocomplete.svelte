<script lang="ts">
  import { Users } from 'lucide-svelte';

  export interface MentionCandidate {
    handle: string;
    label: string;
    description: string;
    emoji?: string;
    isAll?: boolean;
  }

  interface Props {
    candidates: MentionCandidate[];
    selectedIndex: number;
    onSelect: (candidate: MentionCandidate) => void;
    onHover?: (index: number) => void;
  }

  let { candidates, selectedIndex, onSelect, onHover }: Props = $props();
</script>

{#if candidates.length > 0}
  <div
    role="listbox"
    aria-label="Mention Bot suggestions"
    class="mb-2 max-h-56 overflow-y-auto rounded-2xl bg-base-200/95 p-1.5 shadow-xl ring-1 ring-base-content/12 backdrop-blur-sm"
  >
    {#each candidates as item, idx (item.handle)}
      <button
        type="button"
        role="option"
        aria-selected={idx === selectedIndex}
        onmousedown={(e) => {
          e.preventDefault();
          onSelect(item);
        }}
        onmouseenter={() => onHover?.(idx)}
        class="flex w-full items-center justify-between gap-2.5 rounded-xl px-2.5 py-2 text-left text-[12px] transition-colors {idx ===
        selectedIndex
          ? 'bg-base-300/90 text-base-content'
          : 'text-base-content/75 hover:bg-base-300/50'}"
      >
        <div class="flex min-w-0 items-center gap-2.5">
          <div
            class="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-base-100 text-[13px] ring-1 ring-base-content/6"
          >
            {#if item.isAll}
              <Users class="h-3.5 w-3.5 text-primary" />
            {:else if item.emoji}
              {item.emoji}
            {:else}
              {item.label.slice(0, 1).toUpperCase()}
            {/if}
          </div>
          <div class="min-w-0">
            <div class="flex items-center gap-1.5">
              <span class="font-medium text-base-content">{item.label}</span>
              <span class="font-mono-tabular text-[11px] text-primary">@{item.handle}</span>
            </div>
            {#if item.description}
              <div class="truncate text-[11px] text-base-content/50">{item.description}</div>
            {/if}
          </div>
        </div>
      </button>
    {/each}
  </div>
{/if}
