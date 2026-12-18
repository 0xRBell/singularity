<script lang="ts">
  import type { BotAvatar as BotAvatarType } from '@singularity/contracts';
  import { Users } from '@lucide/svelte';
  import BotAvatar from '$lib/components/ui/BotAvatar.svelte';

  export interface MentionCandidate {
    handle: string;
    label: string;
    description: string;
    avatar?: BotAvatarType;
    seed?: string;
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
    class="floating-panel mb-2 max-h-56 overflow-y-auto rounded-2xl border border-base-content/10 bg-base-200/95 p-1.5"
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
          {#if item.isAll}
            <div
              class="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-base-100 ring-1 ring-base-content/6"
            >
              <Users class="h-3.5 w-3.5 text-primary" />
            </div>
          {:else}
            <BotAvatar
              avatar={item.avatar}
              name={item.label}
              seed={item.seed ?? item.handle}
              size="sm"
              showStatusBadge={false}
            />
          {/if}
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
