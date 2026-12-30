<script lang="ts">
  import type { Snippet } from 'svelte';
  import { Users } from '@lucide/svelte';
  import { segmentBotMentions, type ComposerBotRef, type MentionBotSegment } from '$lib/mentions';
  import {
    segmentComposerSkills,
    type ComposerSkillRef,
    type ComposerSkillSegment,
  } from '$lib/skills';
  import BotAvatar from '$lib/components/ui/BotAvatar.svelte';

  interface Pointer {
    offset: number;
    x: number;
    y: number;
  }

  type MirrorSegment = { kind: 'text'; text: string } | ComposerSkillSegment | MentionBotSegment;

  interface Props {
    text: string;
    skills?: readonly ComposerSkillRef[];
    bots?: readonly ComposerBotRef[];
    allowAllMention?: boolean;
    excludeStart?: number | null;
    excludeEnd?: number | null;
    mentionExcludeStart?: number | null;
    mentionExcludeEnd?: number | null;
    scrollTop?: number;
    height?: number | null;
    pointer?: Pointer | null;
    children?: Snippet;
  }

  let {
    text,
    skills = [],
    bots = [],
    allowAllMention = false,
    excludeStart = null,
    excludeEnd = null,
    mentionExcludeStart = null,
    mentionExcludeEnd = null,
    scrollTop = 0,
    height = null,
    pointer = null,
    children,
  }: Props = $props();

  let host = $state<HTMLDivElement | null>(null);
  let mirrorEl = $state<HTMLDivElement | null>(null);
  let internalPointer = $state<Pointer | null>(null);

  let effectivePointer = $derived(pointer ?? internalPointer);

  let segments = $derived.by((): MirrorSegment[] => {
    const skillSegments =
      skills.length > 0
        ? segmentComposerSkills(text, skills, { excludeStart, excludeEnd })
        : text.length > 0
          ? [{ kind: 'text' as const, text }]
          : [];

    if (bots.length === 0 && !allowAllMention) {
      return skillSegments;
    }

    const merged: MirrorSegment[] = [];
    let offset = 0;
    for (const seg of skillSegments) {
      if (seg.kind === 'skill') {
        merged.push(seg);
        offset = seg.end;
        continue;
      }
      const localExcludeStart = mentionExcludeStart != null ? mentionExcludeStart - offset : null;
      const localExcludeEnd = mentionExcludeEnd != null ? mentionExcludeEnd - offset : null;
      const subSegments = segmentBotMentions(seg.text, bots, {
        allowAll: allowAllMention,
        excludeStart: localExcludeStart,
        excludeEnd: localExcludeEnd,
      });
      for (const sub of subSegments) {
        if (sub.kind === 'mention') {
          merged.push({
            ...sub,
            start: sub.start + offset,
            end: sub.end + offset,
          });
        } else {
          merged.push(sub);
        }
      }
      offset += seg.text.length;
    }
    return merged;
  });

  type TooltipData =
    | {
        kind: 'skill';
        name: string;
        description: string;
        left: number;
        top: number;
      }
    | {
        kind: 'mention';
        handle: string;
        bot: ComposerBotRef | null;
        isAll: boolean;
        left: number;
        top: number;
      };

  let tip = $derived.by((): TooltipData | null => {
    const p = effectivePointer;
    if (!p) return null;

    let hit: ComposerSkillSegment | MentionBotSegment | null = null;
    for (const seg of segments) {
      if (
        (seg.kind === 'skill' || seg.kind === 'mention') &&
        p.offset >= seg.start &&
        p.offset <= seg.end
      ) {
        hit = seg;
        break;
      }
    }
    if (!hit) return null;

    const hostWidth = host?.clientWidth ?? 0;
    const maxWidth = 256;
    const left =
      hostWidth > 0
        ? Math.min(Math.max(0, p.x - 12), Math.max(0, hostWidth - maxWidth))
        : Math.max(0, p.x - 12);

    if (hit.kind === 'skill') {
      return {
        kind: 'skill',
        name: hit.name,
        description: hit.description.trim(),
        left,
        top: p.y,
      };
    }

    return {
      kind: 'mention',
      handle: hit.handle,
      bot: hit.bot,
      isAll: hit.isAll,
      left,
      top: p.y,
    };
  });

  function caretOffsetFromPoint(
    textarea: HTMLTextAreaElement,
    x: number,
    y: number,
  ): number | null {
    const doc = textarea.ownerDocument as Document & {
      caretPositionFromPoint?: (
        x: number,
        y: number,
      ) => { offsetNode: Node; offset: number } | null;
      caretRangeFromPoint?: (x: number, y: number) => Range | null;
    };
    const belongs = (node: Node): boolean => node === textarea || textarea.contains(node);
    const position = doc.caretPositionFromPoint?.(x, y);
    if (position && belongs(position.offsetNode)) return position.offset;
    const range = doc.caretRangeFromPoint?.(x, y);
    if (range && belongs(range.startContainer)) return range.startOffset;
    return null;
  }

  function handleHostMouseMove(e: MouseEvent): void {
    if (pointer !== null) return;
    if (!host) return;
    const textarea = host.querySelector('textarea');
    if (!textarea) {
      internalPointer = null;
      return;
    }
    const offset = caretOffsetFromPoint(textarea, e.clientX, e.clientY);
    if (offset == null) {
      internalPointer = null;
      return;
    }
    const box = host.getBoundingClientRect();
    internalPointer = {
      offset,
      x: e.clientX - box.left,
      y: e.clientY - box.top,
    };
  }

  function handleHostMouseLeave(): void {
    internalPointer = null;
  }

  $effect(() => {
    const top = scrollTop;
    void text;
    void height;
    if (mirrorEl && mirrorEl.scrollTop !== top) {
      mirrorEl.scrollTop = top;
    }
  });
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="relative"
  style:height={height != null ? `${height}px` : undefined}
  bind:this={host}
  onmousemove={handleHostMouseMove}
  onmouseleave={handleHostMouseLeave}
>
  <div
    bind:this={mirrorEl}
    class="composer-mirror absolute inset-0"
    style:height={height != null ? `${height}px` : undefined}
    aria-hidden="true"
  >
    {#each segments as segment, index (`${segment.kind}-${segment.kind !== 'text' ? segment.start : index}`)}{#if segment.kind === 'skill'}<span
          class="composer-skill-token"
        >
          {segment.text}
        </span>{:else if segment.kind === 'mention'}<span class="composer-mention-token">
          {segment.text}
        </span>{:else}{segment.text}{/if}{/each}{#if text.endsWith('\n')}<br />{/if}
  </div>
  {@render children?.()}
  {#if tip}
    <div
      role="tooltip"
      class="floating-panel pointer-events-none absolute z-20 w-max max-w-64 -translate-y-[calc(100%+8px)] rounded-xl border border-base-content/10 bg-base-200/95 px-2.5 py-1.5"
      style="left: {tip.left}px; top: {tip.top}px;"
    >
      {#if tip.kind === 'skill'}
        <div class="font-mono-tabular text-[11px] font-medium text-primary">/{tip.name}</div>
        {#if tip.description}
          <p class="mt-0.5 line-clamp-4 text-[11px] leading-snug text-base-content/65">
            {tip.description}
          </p>
        {/if}
      {:else}
        <div class="flex items-center gap-2">
          {#if tip.bot}
            <BotAvatar
              avatar={tip.bot.avatar}
              name={tip.bot.name}
              seed={tip.bot.id}
              size="xs"
              showStatusBadge={false}
            />
          {:else}
            <span
              class="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-base-100 ring-1 ring-base-content/8"
            >
              <Users class="h-3 w-3 text-primary" />
            </span>
          {/if}
          <div class="min-w-0">
            <div class="flex items-center gap-1.5 text-[11.5px]">
              <span class="font-medium text-base-content">
                {tip.bot ? tip.bot.name : 'All Bots'}
              </span>
              <span class="font-mono-tabular text-[10.5px] text-primary">@{tip.handle}</span>
            </div>
            {#if tip.bot?.description}
              <p class="mt-0.5 line-clamp-3 text-[11px] leading-snug text-base-content/65">
                {tip.bot.description}
              </p>
            {/if}
          </div>
        </div>
      {/if}
    </div>
  {/if}
</div>
