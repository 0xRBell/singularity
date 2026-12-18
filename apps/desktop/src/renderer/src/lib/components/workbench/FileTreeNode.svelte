<script lang="ts">
  import type { FileTreeEntry } from '@singularity/contracts';
  import { ChevronDown, ChevronRight, FileText, Folder, FolderOpen, Lock } from '@lucide/svelte';
  import FileTreeNode from './FileTreeNode.svelte';

  interface Props {
    entry: FileTreeEntry;
    depth?: number;
    selectedPath: string | null;
    onSelectFile: (path: string) => void;
  }

  let { entry, depth = 0, selectedPath, onSelectFile }: Props = $props();

  let expanded = $state(false);
  let initialized = false;

  // Auto-expand top-level folders (shared, bots) on initial mount
  $effect(() => {
    if (!initialized) {
      initialized = true;
      expanded = depth === 0 && (entry.name === 'shared' || entry.name === 'bots');
    }
  });

  let isSelected = $derived(entry.kind === 'file' && selectedPath === entry.path);

  function handleClick(): void {
    if (entry.kind === 'directory') {
      expanded = !expanded;
    } else {
      onSelectFile(entry.path);
    }
  }
</script>

<div>
  <button
    type="button"
    onclick={handleClick}
    style={`padding-left: ${depth * 14 + 8}px`}
    title={entry.isPrivate
      ? 'Visible to you & owning Bot only; blocked for peer Bots'
      : entry.path}
    class="flex w-full items-center justify-between gap-1.5 rounded-xl py-1.5 pr-2 text-left text-[12px] transition-colors {isSelected
      ? 'bg-base-300/90 font-medium text-base-content'
      : 'text-base-content/75 hover:bg-base-300/45 hover:text-base-content'}"
  >
    <span class="flex min-w-0 items-center gap-1.5">
      {#if entry.kind === 'directory'}
        {#if expanded}
          <ChevronDown class="h-3 w-3 shrink-0 opacity-55" />
          <FolderOpen class="h-3.5 w-3.5 shrink-0 text-primary/80" />
        {:else}
          <ChevronRight class="h-3 w-3 shrink-0 opacity-55" />
          <Folder class="h-3.5 w-3.5 shrink-0 text-base-content/55" />
        {/if}
      {:else}
        <span class="inline-block w-3 shrink-0"></span>
        <FileText class="h-3.5 w-3.5 shrink-0 text-base-content/50" />
      {/if}

      <span class="font-mono-tabular truncate">{entry.name}</span>
    </span>

    <span class="flex shrink-0 items-center gap-1">
      {#if entry.badge === 'shared'}
        <span
          class="rounded-full bg-primary/12 px-1.5 py-0.5 text-[9px] font-medium text-primary"
        >
          team
        </span>
      {:else if entry.badge === 'private' || entry.isPrivate}
        <span
          class="inline-flex items-center gap-0.5 rounded-full bg-warning/15 px-1.5 py-0.5 text-[9px] font-medium text-warning"
          title="Visible to you & owning Bot only; blocked for peer Bots"
        >
          <Lock class="h-2.5 w-2.5" />
          {#if entry.badge === 'private'}
            <span>private</span>
          {/if}
        </span>
      {:else if entry.badge === 'services'}
        <span
          class="rounded-full bg-base-300/80 px-1.5 py-0.5 text-[9px] font-medium text-base-content/55"
        >
          svc
        </span>
      {/if}
    </span>
  </button>

  {#if entry.kind === 'directory' && expanded && entry.children && entry.children.length > 0}
    <div>
      {#each entry.children as child (child.path)}
        <FileTreeNode
          entry={child}
          depth={depth + 1}
          {selectedPath}
          {onSelectFile}
        />
      {/each}
    </div>
  {:else if entry.kind === 'directory' && expanded && (!entry.children || entry.children.length === 0)}
    <div
      style={`padding-left: ${(depth + 1) * 14 + 24}px`}
      class="py-1 text-[11px] italic text-base-content/35"
    >
      empty
    </div>
  {/if}
</div>
