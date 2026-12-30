<script lang="ts">
  import { ArrowLeft, Check, Edit3, FolderOpen, Lock, RefreshCw, Save } from '@lucide/svelte';
  import { desktopBridge } from '$lib/desktop-bridge';
  import { filesStore } from '$lib/stores/files.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import FileTreeNode from './FileTreeNode.svelte';

  let editing = $state(false);
  let draftContent = $state('');
  let savedFlash = $state(false);
  let hydratedOnce = false;
  let savedFlashTimer: ReturnType<typeof setTimeout> | null = null;

  $effect(() => {
    if (!hydratedOnce && workspaceStore.initialized) {
      hydratedOnce = true;
      void filesStore.loadTree();
    }
  });

  $effect(() => {
    return () => {
      if (savedFlashTimer) {
        clearTimeout(savedFlashTimer);
        savedFlashTimer = null;
      }
    };
  });

  async function handleRevealInFinder(): Promise<void> {
    if (!filesStore.selectedPath || !desktopBridge.canRevealWorkspacePath) return;
    await desktopBridge.revealWorkspacePath(filesStore.selectedPath).catch(() => {});
  }

  async function handleSelectFile(filePath: string): Promise<void> {
    editing = false;
    savedFlash = false;
    await filesStore.openFile(filePath);
    draftContent = filesStore.activeFile?.content ?? '';
  }

  function startEditing(): void {
    if (!filesStore.activeFile) return;
    draftContent = filesStore.activeFile.content;
    editing = true;
    savedFlash = false;
  }

  async function handleSave(): Promise<void> {
    if (!filesStore.activeFile) return;
    try {
      await filesStore.saveFile(filesStore.activeFile.path, draftContent);
      editing = false;
      savedFlash = true;
      if (savedFlashTimer) clearTimeout(savedFlashTimer);
      savedFlashTimer = setTimeout(() => {
        savedFlash = false;
        savedFlashTimer = null;
      }, 1800);
    } catch {
      // filesStore.fileError already captures and displays the error
    }
  }
</script>

<div class="flex min-h-0 flex-1 flex-col">
  <div class="flex items-center justify-between gap-2 pb-2">
    <div class="min-w-0">
      <div class="truncate text-[12px] font-semibold text-base-content">Workspace Files</div>
      {#if filesStore.rootPath || workspaceStore.workspace?.rootPath}
        <div class="font-mono-tabular truncate text-[10px] text-base-content/45">
          {filesStore.rootPath || workspaceStore.workspace?.rootPath}
        </div>
      {/if}
    </div>
    <button
      type="button"
      onclick={() => filesStore.loadTree()}
      disabled={filesStore.loadingTree}
      class="btn btn-ghost btn-xs btn-circle text-base-content/55 hover:text-base-content"
      title="Refresh Workspace Files"
      aria-label="Refresh Workspace Files"
    >
      <RefreshCw class="h-3.5 w-3.5 {filesStore.loadingTree ? 'animate-spin' : ''}" />
    </button>
  </div>

  {#if filesStore.treeError}
    <div class="mb-2 rounded-xl bg-error/10 px-3 py-2 text-[11px] text-error">
      {filesStore.treeError}
    </div>
  {/if}

  {#if filesStore.selectedPath}
    <div
      class="flex min-h-0 flex-1 flex-col rounded-xl border border-base-content/7 bg-base-100/80"
    >
      <div class="flex items-center justify-between gap-2 border-b border-base-content/6 px-3 py-2">
        <button
          type="button"
          onclick={() => {
            editing = false;
            filesStore.clearSelection();
          }}
          class="btn btn-ghost btn-xs rounded-full gap-1 px-2 text-base-content/65 hover:text-base-content"
        >
          <ArrowLeft class="h-3 w-3" />
          Tree
        </button>

        <div class="flex items-center gap-1.5">
          {#if savedFlash}
            <Badge tone="ok">
              <Check class="h-2.5 w-2.5" />
              Saved
            </Badge>
          {/if}
          {#if desktopBridge.canRevealWorkspacePath}
            <Button
              variant="ghost"
              size="xs"
              onclick={handleRevealInFinder}
              title="Reveal in Finder"
            >
              <FolderOpen class="h-3 w-3" />
              Reveal
            </Button>
          {/if}
          {#if filesStore.activeFile && !filesStore.activeFile.truncated}
            {#if editing}
              <Button
                variant="primary"
                size="xs"
                disabled={filesStore.savingFile}
                onclick={handleSave}
              >
                <Save class="h-3 w-3" />
                {filesStore.savingFile ? 'Saving...' : 'Save'}
              </Button>
            {:else}
              <Button variant="ghost" size="xs" onclick={startEditing}>
                <Edit3 class="h-3 w-3" />
                Edit
              </Button>
            {/if}
          {/if}
        </div>
      </div>

      <div
        class="flex items-center justify-between gap-2 border-b border-base-content/6 px-3 py-1.5"
      >
        <span class="font-mono-tabular truncate text-[11px] text-base-content/75">
          {filesStore.selectedPath}
        </span>
        {#if filesStore.activeFile?.isPrivate}
          <Badge tone="warn">
            <Lock class="h-2.5 w-2.5" />
            Private
          </Badge>
        {/if}
      </div>

      {#if filesStore.activeFile?.isPrivate}
        <div class="bg-warning/8 px-3 py-1.5 text-[10px] text-base-content/65">
          Visible to you &amp; owning Bot only; blocked for peer Bots.
        </div>
      {/if}

      {#if filesStore.loadingFile}
        <div class="flex flex-1 items-center justify-center p-6 text-[12px] text-base-content/50">
          <span class="loading loading-spinner loading-xs mr-2 text-primary"></span>
          Reading file...
        </div>
      {:else if filesStore.fileError}
        <div class="p-3 text-[12px] text-error">{filesStore.fileError}</div>
      {:else if filesStore.activeFile}
        {#if editing}
          <textarea
            bind:value={draftContent}
            aria-label="Edit file content"
            class="font-mono-tabular min-h-0 flex-1 resize-none bg-transparent p-3 text-[11px] leading-relaxed text-base-content focus:outline-none"
          ></textarea>
        {:else}
          <pre
            class="font-mono-tabular min-h-0 flex-1 overflow-auto p-3 text-[11px] leading-relaxed whitespace-pre-wrap break-words text-base-content/85 select-text">{filesStore
              .activeFile.content || '(empty file)'}</pre>
          {#if filesStore.activeFile.truncated}
            <div class="border-t border-base-content/6 px-3 py-1.5 text-[10px] text-warning">
              Preview truncated at 512 KB (read-only).
            </div>
          {/if}
        {/if}
      {/if}
    </div>
  {:else}
    <div
      class="min-h-0 flex-1 overflow-y-auto rounded-xl border border-base-content/7 bg-base-100/75 p-2"
    >
      {#if filesStore.loadingTree && filesStore.entries.length === 0}
        <div class="flex items-center justify-center py-8 text-[12px] text-base-content/50">
          <span class="loading loading-spinner loading-xs mr-2 text-primary"></span>
          Loading tree...
        </div>
      {:else if filesStore.entries.length === 0}
        <div class="py-8 text-center text-[12px] text-base-content/45">
          No files in Workspace yet.
        </div>
      {:else}
        {#each filesStore.entries as entry (entry.path)}
          <FileTreeNode
            {entry}
            depth={0}
            selectedPath={filesStore.selectedPath}
            onSelectFile={handleSelectFile}
          />
        {/each}
      {/if}
    </div>

    <p class="mt-2 px-1 text-[10px] leading-relaxed text-base-content/45">
      <Lock class="mr-1 inline h-2.5 w-2.5 text-warning" />
      <span class="font-mono-tabular">private/</span> directories are visible to you and the owning Bot
      only; peer Bots are blocked.
    </p>
  {/if}
</div>
