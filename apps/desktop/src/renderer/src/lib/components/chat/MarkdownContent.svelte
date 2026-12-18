<script lang="ts">
  import { Check, Copy } from '@lucide/svelte';
  import { parseMarkdownBlocks, type InlineSpan } from '$lib/markdown';

  interface Props {
    content: string;
    streaming?: boolean;
  }

  let { content, streaming = false }: Props = $props();

  let blocks = $derived(parseMarkdownBlocks(content));
  let copiedBlockIdx = $state<number | null>(null);

  async function copyCode(code: string, idx: number): Promise<void> {
    try {
      await navigator.clipboard.writeText(code);
      copiedBlockIdx = idx;
      setTimeout(() => {
        if (copiedBlockIdx === idx) copiedBlockIdx = null;
      }, 1500);
    } catch {
      // Clipboard unavailable
    }
  }

  function handleLinkClick(e: MouseEvent, href: string): void {
    if (window.singularity?.openExternal) {
      e.preventDefault();
      void window.singularity.openExternal(href);
    }
  }
</script>

{#snippet renderSpans(spans: InlineSpan[])}
  {#each spans as span, spanIdx (spanIdx)}
    {#if span.kind === 'code'}
      <code class="font-mono-tabular rounded-md bg-base-200 px-1.5 py-0.5 text-[12px] text-base-content/90">
        {span.text}
      </code>
    {:else if span.kind === 'bold'}
      <strong class="font-semibold text-base-content">{span.text}</strong>
    {:else if span.kind === 'italic'}
      <em class="italic">{span.text}</em>
    {:else if span.kind === 'link'}
      <a
        href={span.href}
        target="_blank"
        rel="noopener noreferrer"
        onclick={(e) => handleLinkClick(e, span.href)}
        class="text-primary underline decoration-primary/40 underline-offset-2 hover:decoration-primary"
      >
        {span.text}
      </a>
    {:else}
      {span.text}
    {/if}
  {/each}
{/snippet}

<div class="space-y-3 text-[14px] leading-relaxed text-base-content/92">
  {#each blocks as block, idx (idx)}
    {#if block.kind === 'code'}
      <div class="overflow-hidden rounded-2xl border border-base-content/8 bg-base-200/90">
        <div
          class="flex items-center justify-between border-b border-base-content/6 bg-base-300/35 px-3.5 py-1.5 text-[11px] text-base-content/55"
        >
          <span class="font-mono-tabular">{block.lang || 'text'}</span>
          <button
            type="button"
            onclick={() => copyCode(block.code, idx)}
            class="btn btn-ghost btn-xs rounded-full gap-1 px-2 text-[11px] text-base-content/65 hover:text-base-content"
          >
            {#if copiedBlockIdx === idx}
              <Check class="h-3 w-3 text-success" />
              <span>Copied</span>
            {:else}
              <Copy class="h-3 w-3" />
              <span>Copy</span>
            {/if}
          </button>
        </div>
        <pre class="font-mono-tabular overflow-x-auto p-3.5 text-[12px] leading-relaxed text-base-content/90"><code>{block.code}</code></pre>
      </div>
    {:else if block.kind === 'heading'}
      {#if block.level === 1}
        <h3 class="pt-1 text-[16px] font-semibold tracking-tight text-base-content">
          {@render renderSpans(block.spans)}
        </h3>
      {:else if block.level === 2}
        <h4 class="pt-1 text-[15px] font-semibold tracking-tight text-base-content">
          {@render renderSpans(block.spans)}
        </h4>
      {:else}
        <h5 class="pt-0.5 text-[14px] font-semibold text-base-content">
          {@render renderSpans(block.spans)}
        </h5>
      {/if}
    {:else if block.kind === 'blockquote'}
      <blockquote
        class="border-l-2 border-primary/40 bg-base-200/50 py-1.5 pr-3 pl-3.5 text-base-content/80 rounded-r-xl"
      >
        <p class="whitespace-pre-wrap break-words">{@render renderSpans(block.spans)}</p>
      </blockquote>
    {:else if block.kind === 'list'}
      <ul class="list-disc space-y-1.5 pl-5 marker:text-base-content/35">
        {#each block.items as item, itemIdx (itemIdx)}
          <li class="break-words">{@render renderSpans(item)}</li>
        {/each}
      </ul>
    {:else}
      <p class="whitespace-pre-wrap break-words">
        {@render renderSpans(block.spans)}{#if streaming && idx === blocks.length - 1}<span
            class="ml-1 inline-block h-3.5 w-1.5 animate-pulse rounded-full bg-primary align-middle"
          ></span>{/if}
      </p>
    {/if}
  {/each}
</div>
