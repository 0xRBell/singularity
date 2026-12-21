<script lang="ts">
  import { BookOpen } from '@lucide/svelte';
  import type { SkillSourceLayer } from '$lib/api/types';
  import Badge from '$lib/components/ui/Badge.svelte';

  export interface SkillCandidate {
    name: string;
    description: string;
    sourceLayer: SkillSourceLayer;
    pluginId?: string;
  }

  interface Props {
    candidates: SkillCandidate[];
    selectedIndex: number;
    onSelect: (candidate: SkillCandidate) => void;
    onHover?: (index: number) => void;
  }

  let { candidates, selectedIndex, onSelect, onHover }: Props = $props();

  function layerLabel(layer: SkillCandidate['sourceLayer']): string {
    if (layer === 'bot') return 'Bot';
    if (layer === 'workspace') return 'Workspace';
    if (layer === 'user') return 'User';
    return 'Plugin';
  }

  function layerTone(layer: SkillCandidate['sourceLayer']): 'accent' | 'ok' | 'neutral' {
    if (layer === 'bot') return 'accent';
    if (layer === 'workspace') return 'ok';
    return 'neutral';
  }

  function layerClass(layer: SkillCandidate['sourceLayer']): string {
    if (layer === 'user') return 'border-info/25 bg-info/12 text-info';
    return '';
  }
</script>

{#if candidates.length > 0}
  <div
    role="listbox"
    aria-label="Skill suggestions"
    class="floating-panel mb-2 max-h-56 overflow-y-auto rounded-2xl border border-base-content/10 bg-base-200/95 p-1.5"
  >
    {#each candidates as item, idx (item.name)}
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
            class="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-base-100 text-primary ring-1 ring-base-content/6"
          >
            <BookOpen class="h-3.5 w-3.5" />
          </div>
          <div class="min-w-0">
            <div class="flex items-center gap-1.5">
              <span class="font-mono-tabular font-medium text-base-content">/{item.name}</span>
            </div>
            {#if item.description}
              <div class="truncate text-[11px] text-base-content/50">{item.description}</div>
            {/if}
          </div>
        </div>
        <Badge tone={layerTone(item.sourceLayer)} class={layerClass(item.sourceLayer)}>
          {layerLabel(item.sourceLayer)}
        </Badge>
      </button>
    {/each}
  </div>
{/if}
