<script lang="ts">
  import { Check, Copy, GitPullRequest, Users } from '@lucide/svelte';
  import {
    parseFileRef,
    parseMarkdownBlocksCached,
    type InlineNode,
    type MarkdownBlock,
    type MarkdownListItem,
    type MarkdownParseCache,
    type TableAlign,
  } from '$lib/markdown';
  import { segmentBotMentions } from '$lib/mentions';
  import { desktopBridge } from '$lib/desktop-bridge';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import BotAvatar from '$lib/components/ui/BotAvatar.svelte';
  import FileTypeIcon from './FileTypeIcon.svelte';

  interface Props {
    content: string;
    streaming?: boolean;
  }

  let { content, streaming = false }: Props = $props();

  const parseCache: { current: MarkdownParseCache | null } = { current: null };
  let blocks = $derived.by(() => {
    const next = parseMarkdownBlocksCached(parseCache.current, content);
    parseCache.current = next;
    return next.blocks;
  });
  let copiedKey = $state<string | null>(null);

  async function copyCode(code: string, key: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(code);
      copiedKey = key;
      setTimeout(() => {
        if (copiedKey === key) copiedKey = null;
      }, 1500);
    } catch {
      // Clipboard unavailable
    }
  }

  function handleLinkClick(e: MouseEvent, href: string): void {
    if (desktopBridge.isDesktop) {
      e.preventDefault();
      void desktopBridge.openExternal(href);
    }
  }

  function prLinkTitle(node: Extract<InlineNode, { kind: 'pr_link' }>): string {
    const base = `${node.owner}/${node.repo}#${node.number}`;
    return node.subpath ? `${base}/${node.subpath}` : base;
  }

  function alignClass(align: TableAlign): string {
    if (align === 'center') return 'text-center';
    if (align === 'right') return 'text-right';
    return 'text-left';
  }

  function headingClass(level: 1 | 2 | 3 | 4 | 5 | 6): string {
    if (level === 1) {
      return 'mt-6 border-b border-base-content/10 pb-1.5 text-[16.5px] font-bold tracking-tight text-base-content first:mt-0';
    }
    if (level === 2) {
      return 'mt-5 border-b border-base-content/10 pb-1.5 text-[15.5px] font-bold tracking-tight text-base-content first:mt-0';
    }
    if (level === 3) {
      return 'mt-4 text-[14.5px] font-semibold tracking-tight text-base-content first:mt-0';
    }
    return 'mt-3 text-[13px] font-semibold tracking-tight text-base-content/85 first:mt-0';
  }

  function isTightParagraphItem(item: MarkdownListItem): boolean {
    return item.blocks.length === 1 && item.blocks[0]?.kind === 'paragraph';
  }
</script>

{#snippet renderInlines(nodes: InlineNode[])}
  {#each nodes as node, nodeIdx (nodeIdx)}
    {#if node.kind === 'code'}
      {@const fileRef = parseFileRef(node.text)}
      {#if fileRef}
        <span
          class="inline-flex items-center gap-1 align-[-0.16em] text-[13.5px] font-medium leading-tight text-[var(--file-ref-ink)]"
          title={fileRef.path}
          data-file-ref={fileRef.ext}
        >
          <FileTypeIcon kind={fileRef.icon} class="h-3.5 w-3.5 shrink-0" />
          <span class="break-all">{fileRef.path}</span>
        </span>
      {:else}
        <code
          class="font-mono-tabular rounded-[5px] border border-base-content/10 bg-base-300/65 px-1.5 py-[1px] text-[12px] text-base-content/94"
        >
          {node.text}
        </code>
      {/if}
    {:else if node.kind === 'bold'}
      <strong class="font-bold text-base-content">{@render renderInlines(node.children)}</strong>
    {:else if node.kind === 'italic'}
      <em class="italic text-base-content/88">{@render renderInlines(node.children)}</em>
    {:else if node.kind === 'strikethrough'}
      <del class="text-base-content/50">{@render renderInlines(node.children)}</del>
    {:else if node.kind === 'link'}
      <a
        href={node.href}
        target="_blank"
        rel="noopener noreferrer"
        onclick={(e) => handleLinkClick(e, node.href)}
        class="text-primary underline decoration-primary/40 underline-offset-2 hover:decoration-primary"
      >
        {@render renderInlines(node.children)}
      </a>
    {:else if node.kind === 'pr_link'}
      <a
        href={node.href}
        target="_blank"
        rel="noopener noreferrer"
        title={prLinkTitle(node)}
        onclick={(e) => handleLinkClick(e, node.href)}
        class="inline-flex items-center gap-1 rounded-md border border-base-content/12 bg-base-200/80 px-1.5 py-0.5 align-[-0.18em] text-[12px] font-medium leading-none text-base-content/85 no-underline transition-colors hover:border-primary/35 hover:bg-primary/10 hover:text-primary"
      >
        <GitPullRequest size={12} class="shrink-0 opacity-80" />
        <span class="font-mono-tabular">#{node.number}</span>
      </a>
    {:else if node.kind === 'break'}
      <br />
    {:else}
      {#each segmentBotMentions( node.text, workspaceStore.bots, { allowAll: true } ) as seg, segIdx (segIdx)}{#if seg.kind === 'mention'}<span
            class="inline-flex items-center gap-1 rounded-md bg-primary/14 px-1.5 py-0.5 align-[-0.18em] text-[12.5px] font-medium leading-none text-primary ring-1 ring-primary/20"
            data-bot-mention={seg.handle}
            title={seg.bot
              ? `${seg.bot.name}${seg.bot.description ? ` — ${seg.bot.description}` : ''}`
              : 'All Bots'}
          >
            {#if seg.bot}<BotAvatar
                avatar={seg.bot.avatar}
                name={seg.bot.name}
                seed={seg.bot.id}
                showStatusBadge={false}
                class="!h-3.5 !w-3.5"
              />{:else}<Users class="h-3 w-3 shrink-0" />{/if}<span>{seg.text}</span>
          </span>{:else}{seg.text}{/if}{/each}
    {/if}
  {/each}
{/snippet}

{#snippet streamingCaret()}
  <span class="ml-1 inline-block h-3.5 w-1.5 animate-pulse rounded-full bg-primary align-middle"
  ></span>
{/snippet}

{#snippet renderCode(block: Extract<MarkdownBlock, { kind: 'code' }>, key: string)}
  <div class="overflow-hidden rounded-2xl border border-base-content/8 bg-base-200/90">
    <div
      class="flex items-center justify-between border-b border-base-content/6 bg-base-300/35 px-3.5 py-1.5 text-[11px] text-base-content/55"
    >
      <span class="font-mono-tabular">{block.lang || 'text'}</span>
      <button
        type="button"
        onclick={() => copyCode(block.code, key)}
        class="btn btn-ghost btn-xs rounded-full gap-1 px-2 text-[11px] text-base-content/65 hover:text-base-content"
      >
        {#if copiedKey === key}
          <Check class="h-3 w-3 text-success" />
          <span>Copied</span>
        {:else}
          <Copy class="h-3 w-3" />
          <span>Copy</span>
        {/if}
      </button>
    </div>
    <pre
      class="font-mono-tabular overflow-x-auto p-3.5 text-[12px] leading-relaxed text-base-content/90"><code
        >{block.code}</code
      ></pre>
  </div>
{/snippet}

{#snippet renderTable(block: Extract<MarkdownBlock, { kind: 'table' }>)}
  <div class="overflow-x-auto rounded-2xl border border-base-content/8">
    <table class="w-full min-w-max border-collapse text-[13px] leading-snug">
      <thead class="bg-base-200/90">
        <tr>
          {#each block.header as cell, cellIdx (cellIdx)}
            <th
              class="border-b border-base-content/8 px-3 py-1.5 font-semibold text-base-content {alignClass(
                block.align[cellIdx] ?? null,
              )}"
            >
              {@render renderInlines(cell)}
            </th>
          {/each}
        </tr>
      </thead>
      <tbody>
        {#each block.rows as row, rowIdx (rowIdx)}
          <tr class="border-t border-base-content/6">
            {#each row as cell, cellIdx (cellIdx)}
              <td
                class="px-3 py-1.5 align-top text-base-content/90 {alignClass(
                  block.align[cellIdx] ?? null,
                )}"
              >
                {@render renderInlines(cell)}
              </td>
            {/each}
          </tr>
        {/each}
      </tbody>
    </table>
  </div>
{/snippet}

{#snippet renderList(
  block: Extract<MarkdownBlock, { kind: 'list' }>,
  key: string,
  showCaret: boolean,
  nested = false,
)}
  {@const hasSectionItems = block.items.some((item) => item.blocks.length > 1)}
  {#if block.ordered}
    <ol
      start={block.start}
      class="list-decimal pl-5 {hasSectionItems
        ? 'space-y-4'
        : 'space-y-1.5'} marker:text-[13.5px] marker:font-semibold marker:tabular-nums marker:text-base-content/55"
    >
      {@render renderListItems(block.items, key, showCaret)}
    </ol>
  {:else if nested}
    <ul class="mt-1.5 ml-0.5 list-none space-y-2 border-l border-base-content/10 pl-3.5">
      {@render renderListItems(block.items, key, showCaret, true)}
    </ul>
  {:else}
    <ul class="list-disc space-y-2 pl-5 marker:text-base-content/40">
      {@render renderListItems(block.items, key, showCaret)}
    </ul>
  {/if}
{/snippet}

{#snippet renderListItems(
  items: MarkdownListItem[],
  key: string,
  showCaret: boolean,
  withRailDot = false,
)}
  {#each items as item, itemIdx (itemIdx)}
    <li class="break-words {item.checked !== null ? 'list-none' : ''}">
      <div class="flex items-start gap-2">
        {#if item.checked !== null}
          <input
            type="checkbox"
            class="checkbox checkbox-xs mt-1 rounded border-base-content/25"
            checked={item.checked}
            disabled
            tabindex="-1"
            aria-hidden="true"
          />
        {:else if withRailDot}
          <span
            class="mt-[0.62em] h-1 w-1 shrink-0 rounded-full bg-base-content/40"
            aria-hidden="true"
          ></span>
        {/if}
        <div class="min-w-0 flex-1 {item.blocks.length > 1 ? 'space-y-2' : ''}">
          {#if isTightParagraphItem(item) && item.blocks[0]?.kind === 'paragraph'}
            {@render renderInlines(item.blocks[0].spans)}
          {:else}
            {@render renderBlocks(item.blocks, `${key}.${itemIdx}`, false, true)}
          {/if}
          {#if showCaret && itemIdx === items.length - 1}
            {@render streamingCaret()}
          {/if}
        </div>
      </div>
    </li>
  {/each}
{/snippet}

{#snippet renderBlocks(
  blocksToRender: MarkdownBlock[],
  keyPrefix: string,
  showCaret: boolean,
  nested = false,
)}
  {#each blocksToRender as block, idx (idx)}
    {@const key = `${keyPrefix}.${idx}`}
    {@const isLast = showCaret && idx === blocksToRender.length - 1}
    {#if block.kind === 'code'}
      {@render renderCode(block, key)}
      {#if isLast}{@render streamingCaret()}{/if}
    {:else if block.kind === 'heading'}
      {#if block.level === 1}
        <h1 class={headingClass(1)}>
          {@render renderInlines(block.spans)}{#if isLast}{@render streamingCaret()}{/if}
        </h1>
      {:else if block.level === 2}
        <h2 class={headingClass(2)}>
          {@render renderInlines(block.spans)}{#if isLast}{@render streamingCaret()}{/if}
        </h2>
      {:else if block.level === 3}
        <h3 class={headingClass(3)}>
          {@render renderInlines(block.spans)}{#if isLast}{@render streamingCaret()}{/if}
        </h3>
      {:else if block.level === 4}
        <h4 class={headingClass(4)}>
          {@render renderInlines(block.spans)}{#if isLast}{@render streamingCaret()}{/if}
        </h4>
      {:else if block.level === 5}
        <h5 class={headingClass(5)}>
          {@render renderInlines(block.spans)}{#if isLast}{@render streamingCaret()}{/if}
        </h5>
      {:else}
        <h6 class={headingClass(6)}>
          {@render renderInlines(block.spans)}{#if isLast}{@render streamingCaret()}{/if}
        </h6>
      {/if}
    {:else if block.kind === 'blockquote'}
      <blockquote
        class="border-l-2 border-primary/40 bg-base-200/50 py-1.5 pr-3 pl-3.5 text-base-content/80 rounded-r-xl"
      >
        <div class="space-y-2">
          {@render renderBlocks(block.blocks, key, isLast)}
        </div>
      </blockquote>
    {:else if block.kind === 'list'}
      {@render renderList(block, key, isLast, nested)}
    {:else if block.kind === 'table'}
      {@render renderTable(block)}
      {#if isLast}{@render streamingCaret()}{/if}
    {:else if block.kind === 'thematicBreak'}
      <hr class="border-0 border-t border-base-content/10" />
      {#if isLast}{@render streamingCaret()}{/if}
    {:else}
      <p class="whitespace-pre-wrap break-words">
        {@render renderInlines(block.spans)}{#if isLast}{@render streamingCaret()}{/if}
      </p>
    {/if}
  {/each}
{/snippet}

<div class="space-y-3 text-[14px] leading-[1.62] text-base-content/78">
  {@render renderBlocks(blocks, 'root', streaming)}
</div>
