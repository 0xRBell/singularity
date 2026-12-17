<script lang="ts">
  import type { Snippet } from 'svelte';
  import {
    segmentComposerSkills,
    skillSegmentAtOffset,
    type ComposerSkillRef,
  } from '$lib/skills';

  interface Pointer {
    offset: number;
    x: number;
    y: number;
  }

  interface Props {
    text: string;
    skills: readonly ComposerSkillRef[];
    excludeStart?: number | null;
    excludeEnd?: number | null;
    scrollTop: number;
    pointer: Pointer | null;
    children?: Snippet;
  }

  let {
    text,
    skills,
    excludeStart = null,
    excludeEnd = null,
    scrollTop,
    pointer,
    children,
  }: Props = $props();

  let host = $state<HTMLDivElement | null>(null);
  let mirrorEl = $state<HTMLDivElement | null>(null);

  let segments = $derived(
    segmentComposerSkills(text, skills, { excludeStart, excludeEnd }),
  );

  let tip = $derived.by(() => {
    if (!pointer) return null;
    const segment = skillSegmentAtOffset(segments, pointer.offset);
    if (!segment) return null;
    const hostWidth = host?.clientWidth ?? 0;
    const maxWidth = 256;
    const left =
      hostWidth > 0
        ? Math.min(Math.max(0, pointer.x - 12), Math.max(0, hostWidth - maxWidth))
        : Math.max(0, pointer.x - 12);
    return {
      name: segment.name,
      description: segment.description.trim(),
      left,
      top: pointer.y,
    };
  });

  $effect(() => {
    const top = scrollTop;
    if (mirrorEl && mirrorEl.scrollTop !== top) {
      mirrorEl.scrollTop = top;
    }
  });
</script>

<div class="relative" bind:this={host}>
  <div bind:this={mirrorEl} class="composer-mirror absolute inset-0" aria-hidden="true">
    {#each segments as segment, index (`${segment.kind}-${segment.kind === 'skill' ? segment.start : index}`)}{#if segment.kind === 'skill'}<span class="composer-skill-token">{segment.text}</span>{:else}{segment.text}{/if}{/each}{#if text.endsWith('\n')}<br />{/if}
  </div>
  {@render children?.()}
  {#if tip}
    <div
      role="tooltip"
      class="floating-panel pointer-events-none absolute z-20 w-max max-w-64 -translate-y-[calc(100%+8px)] rounded-xl border border-base-content/10 bg-base-200/95 px-2.5 py-1.5"
      style="left: {tip.left}px; top: {tip.top}px;"
    >
      <div class="font-mono-tabular text-[11px] font-medium text-primary">/{tip.name}</div>
      {#if tip.description}
        <p class="mt-0.5 line-clamp-4 text-[11px] leading-snug text-base-content/65">
          {tip.description}
        </p>
      {/if}
    </div>
  {/if}
</div>
