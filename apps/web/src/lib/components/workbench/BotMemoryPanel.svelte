<script lang="ts">
  import type { Bot, BotMemoryOverview, MemoryGardenRun } from '@singularity/contracts';
  import {
    AlertTriangle,
    Archive,
    BookOpen,
    Check,
    ChevronDown,
    ChevronRight,
    FileText,
    Plus,
    RefreshCw,
    Save,
    Sparkles,
    X,
  } from '@lucide/svelte';
  import { daemonClient } from '$lib/api/client';
  import {
    BOT_MEMORY_KIND_COPY,
    groupActiveBotMemoryFiles,
    typedMemoryPath,
    type WritableBotMemoryKind,
  } from '$lib/bot-memory';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';
  import Button from '$lib/components/ui/Button.svelte';

  interface Props {
    bot: Bot;
  }

  let { bot }: Props = $props();

  const SCHEDULE_PRESETS = [
    { id: 'weekly', label: 'Weekly (Sun 3:00 AM)', cron: '0 3 * * 0' },
    { id: 'daily', label: 'Daily (3:00 AM)', cron: '0 3 * * *' },
    { id: 'custom', label: 'Custom cron', cron: '' },
  ] as const;

  let overview = $state<BotMemoryOverview | null>(null);
  let loadingOverview = $state(false);
  let overviewError = $state<string | null>(null);

  // File browser & inline editor state
  let selectedPath = $state<string>('MEMORY.md');
  let editorContent = $state('');
  let savedContent = $state('');
  let fileByteSize = $state<number | null>(null);
  let fileUpdatedAt = $state<string | null>(null);
  let loadingFile = $state(false);
  let savingFile = $state(false);
  let archivingFile = $state(false);
  let confirmArchive = $state(false);
  let fileError = $state<string | null>(null);
  let fileSavedFlash = $state(false);
  let archiveExpanded = $state(false);

  // New topic file state
  let creatingTopic = $state(false);
  let newTopicName = $state('');
  let newTopicKind = $state<WritableBotMemoryKind>('semantic');
  let createTopicError = $state<string | null>(null);
  let submittingTopic = $state(false);

  // Memory gardening settings state
  let gardenEnabled = $state(true);
  let gardenCron = $state('0 3 * * 0');
  let gardenPreset = $state<'weekly' | 'daily' | 'custom'>('weekly');
  let notifyOnContradictions = $state(true);
  let savingSettings = $state(false);
  let settingsSavedFlash = $state(false);
  let settingsError = $state<string | null>(null);

  // Manual garden trigger state
  let triggeringGarden = $state(false);
  let gardenError = $state<string | null>(null);

  let fileSavedTimer: ReturnType<typeof setTimeout> | null = null;
  let settingsSavedTimer: ReturnType<typeof setTimeout> | null = null;
  let loadedBotId = '';
  let lastGardenVersion = -1;

  let isArchiveSelected = $derived(selectedPath.startsWith('archive/'));
  let isIndexSelected = $derived(selectedPath === 'MEMORY.md');
  let isDirty = $derived(!isArchiveSelected && editorContent !== savedContent);
  let groupedTopicFiles = $derived(groupActiveBotMemoryFiles(overview?.activeFiles ?? []));
  let topicFiles = $derived([
    ...groupedTopicFiles.semantic,
    ...groupedTopicFiles.procedural,
    ...groupedTopicFiles.episodic,
    ...groupedTopicFiles.unclassified,
  ]);
  let topicGroups: Array<{
    kind: WritableBotMemoryKind;
    files: string[];
  }> = $derived([
    { kind: 'semantic', files: groupedTopicFiles.semantic },
    { kind: 'procedural', files: groupedTopicFiles.procedural },
    { kind: 'episodic', files: groupedTopicFiles.episodic },
    { kind: 'unclassified', files: groupedTopicFiles.unclassified },
  ]);
  let archiveFiles = $derived(overview?.archiveFiles ?? []);
  let indexPct = $derived.by(() => {
    if (!overview || overview.indexMaxChars <= 0) return 0;
    return Math.min(100, Math.round((overview.indexChars / overview.indexMaxChars) * 100));
  });
  let filesPct = $derived.by(() => {
    if (!overview || overview.activeFilesCap <= 0) return 0;
    return Math.min(100, Math.round((overview.activeFiles.length / overview.activeFilesCap) * 100));
  });
  let isGardenRunning = $derived(
    triggeringGarden || Boolean(overview?.recentRuns.some((r) => r.status === 'running')),
  );

  function detectPreset(cronExpr: string): 'weekly' | 'daily' | 'custom' {
    const trimmed = cronExpr.trim();
    if (trimmed === '0 3 * * 0') return 'weekly';
    if (trimmed === '0 3 * * *') return 'daily';
    return 'custom';
  }

  function syncSettingsFromOverview(data: BotMemoryOverview): void {
    gardenEnabled = data.memorySettings.gardening.enabled;
    gardenCron = data.memorySettings.gardening.cron;
    gardenPreset = detectPreset(data.memorySettings.gardening.cron);
    notifyOnContradictions = data.memorySettings.gardening.notifyOnContradictions;
  }

  async function loadOverview(opts?: { keepSelection?: boolean }): Promise<void> {
    loadingOverview = true;
    overviewError = null;
    try {
      const data = await daemonClient.getBotMemory(bot.id, { includeArchive: true });
      overview = data;
      syncSettingsFromOverview(data);

      const keepPath = opts?.keepSelection ? selectedPath : 'MEMORY.md';
      const existsInActive = data.activeFiles.includes(keepPath);
      const existsInArchive = data.archiveFiles.includes(keepPath);
      const targetPath =
        keepPath === 'MEMORY.md' || existsInActive || existsInArchive ? keepPath : 'MEMORY.md';

      if (targetPath === 'MEMORY.md' && !existsInActive) {
        selectedPath = 'MEMORY.md';
        editorContent = data.indexContent;
        savedContent = data.indexContent;
        fileByteSize = new TextEncoder().encode(data.indexContent).length;
        fileUpdatedAt = null;
        fileError = null;
      } else {
        await openMemoryFile(targetPath);
      }
    } catch (err) {
      overviewError = err instanceof Error ? err.message : 'Failed to load Bot memory';
    } finally {
      loadingOverview = false;
    }
  }

  async function openMemoryFile(relPath: string): Promise<void> {
    selectedPath = relPath;
    confirmArchive = false;
    fileError = null;
    fileSavedFlash = false;
    loadingFile = true;
    try {
      const file = await daemonClient.getBotMemoryFile(bot.id, relPath);
      if (selectedPath !== relPath) return;
      editorContent = file.content;
      savedContent = file.content;
      fileByteSize = file.byteSize;
      fileUpdatedAt = file.updatedAt;
    } catch (err) {
      if (selectedPath !== relPath) return;
      if (relPath === 'MEMORY.md' && overview) {
        editorContent = overview.indexContent;
        savedContent = overview.indexContent;
        fileByteSize = new TextEncoder().encode(overview.indexContent).length;
        fileUpdatedAt = null;
        fileError = null;
      } else {
        editorContent = '';
        savedContent = '';
        fileByteSize = null;
        fileUpdatedAt = null;
        fileError = err instanceof Error ? err.message : 'Failed to read memory file';
      }
    } finally {
      if (selectedPath === relPath) {
        loadingFile = false;
      }
    }
  }

  async function handleSaveFile(): Promise<void> {
    if (savingFile || isArchiveSelected || !selectedPath) return;
    savingFile = true;
    fileError = null;
    fileSavedFlash = false;
    try {
      const res = await daemonClient.putBotMemoryFile(bot.id, {
        path: selectedPath,
        content: editorContent,
      });
      savedContent = editorContent;
      fileByteSize = res.byteSize;
      fileUpdatedAt = res.updatedAt;

      const updated = await daemonClient.getBotMemory(bot.id, { includeArchive: true });
      overview = updated;

      fileSavedFlash = true;
      if (fileSavedTimer) clearTimeout(fileSavedTimer);
      fileSavedTimer = setTimeout(() => {
        fileSavedFlash = false;
        fileSavedTimer = null;
      }, 2000);
    } catch (err) {
      fileError = err instanceof Error ? err.message : 'Failed to save memory file';
    } finally {
      savingFile = false;
    }
  }

  async function handleCreateTopic(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    if (submittingTopic) return;
    createTopicError = null;
    let raw = newTopicName.trim().replace(/^\/+/, '');
    if (!raw) {
      createTopicError = 'Enter a topic filename (e.g. preferences.md).';
      return;
    }
    if (raw.includes('..') || raw.startsWith('archive/')) {
      createTopicError = 'Topic files must stay under memory/ (not archive/ or ..).';
      return;
    }
    const typedPath = typedMemoryPath(newTopicKind, raw);

    submittingTopic = true;
    try {
      const title = typedPath
        .replace(/\.md$/i, '')
        .split(/[/_-]+/)
        .filter(Boolean)
        .map((part) => part[0]!.toUpperCase() + part.slice(1))
        .join(' ');
      const starter = `# ${title || 'Topic Notes'}\n\n`;
      await daemonClient.putBotMemoryFile(bot.id, { path: typedPath, content: starter });
      newTopicName = '';
      creatingTopic = false;
      const updated = await daemonClient.getBotMemory(bot.id, { includeArchive: true });
      overview = updated;
      await openMemoryFile(typedPath);
    } catch (err) {
      createTopicError = err instanceof Error ? err.message : 'Failed to create topic file';
    } finally {
      submittingTopic = false;
    }
  }

  async function handleArchiveSelected(): Promise<void> {
    if (archivingFile || isArchiveSelected || isIndexSelected) return;
    archivingFile = true;
    fileError = null;
    try {
      await daemonClient.deleteBotMemoryFile(bot.id, selectedPath, { archive: true });
      confirmArchive = false;
      archiveExpanded = true;
      await loadOverview({ keepSelection: false });
    } catch (err) {
      fileError = err instanceof Error ? err.message : 'Failed to archive memory file';
    } finally {
      archivingFile = false;
    }
  }

  function handlePresetChange(preset: 'weekly' | 'daily' | 'custom'): void {
    gardenPreset = preset;
    if (preset === 'weekly') gardenCron = '0 3 * * 0';
    else if (preset === 'daily') gardenCron = '0 3 * * *';
  }

  async function handleSaveGardeningSettings(): Promise<void> {
    if (savingSettings) return;
    const trimmedCron = gardenCron.trim();
    if (!trimmedCron) {
      settingsError = 'Enter a valid 5-field cron expression.';
      return;
    }
    savingSettings = true;
    settingsError = null;
    settingsSavedFlash = false;
    try {
      await workspaceStore.updateBot(bot.id, {
        memorySettings: {
          gardening: {
            enabled: gardenEnabled,
            cron: trimmedCron,
            notifyOnContradictions,
          },
        },
      });
      const updated = await daemonClient.getBotMemory(bot.id, { includeArchive: true });
      overview = updated;
      syncSettingsFromOverview(updated);

      settingsSavedFlash = true;
      if (settingsSavedTimer) clearTimeout(settingsSavedTimer);
      settingsSavedTimer = setTimeout(() => {
        settingsSavedFlash = false;
        settingsSavedTimer = null;
      }, 2000);
    } catch (err) {
      settingsError =
        err instanceof Error ? err.message : 'Failed to save Memory Gardening settings';
    } finally {
      savingSettings = false;
    }
  }

  async function handleGardenNow(): Promise<void> {
    if (isGardenRunning) return;
    triggeringGarden = true;
    gardenError = null;
    try {
      await daemonClient.triggerBotMemoryGarden(bot.id);
      await loadOverview({ keepSelection: true });
    } catch (err) {
      gardenError = err instanceof Error ? err.message : 'Failed to trigger Memory Gardening';
    } finally {
      triggeringGarden = false;
    }
  }

  function formatTimestamp(iso: string | null | undefined): string {
    if (!iso) return 'Never';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString([], {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  function runStatusTone(
    status: MemoryGardenRun['status'],
  ): 'ok' | 'warn' | 'err' | 'accent' | 'neutral' {
    if (status === 'completed') return 'ok';
    if (status === 'running') return 'accent';
    if (status === 'failed') return 'err';
    return 'neutral';
  }

  $effect(() => {
    const id = bot.id;
    const version = workspaceStore.memoryGardenVersionByBot[id] ?? 0;
    if (id !== loadedBotId) {
      loadedBotId = id;
      lastGardenVersion = version;
      selectedPath = 'MEMORY.md';
      confirmArchive = false;
      creatingTopic = false;
      gardenError = null;
      settingsError = null;
      void loadOverview({ keepSelection: false });
    } else if (version !== lastGardenVersion) {
      lastGardenVersion = version;
      void loadOverview({ keepSelection: true });
    }
  });

  $effect(() => {
    return () => {
      if (fileSavedTimer) clearTimeout(fileSavedTimer);
      if (settingsSavedTimer) clearTimeout(settingsSavedTimer);
    };
  });
</script>

<div class="space-y-4" data-testid="bot-memory-panel">
  {#if overviewError}
    <div class="alert alert-error alert-soft rounded-2xl py-2.5 text-[12px]" role="alert">
      <span>{overviewError}</span>
      <Button variant="ghost" size="xs" onclick={() => void loadOverview({ keepSelection: true })}>
        Retry
      </Button>
    </div>
  {/if}

  <!-- Hot Budget Meter -->
  <section class="rounded-2xl border border-base-content/8 bg-base-100/80 p-4">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="flex items-center gap-2">
        <BookOpen class="h-4 w-4 text-primary" />
        <h3 class="text-[13px] font-semibold text-base-content">Hot Memory Budget</h3>
        {#if overview?.budgetPressure}
          <Badge tone="warn">
            <AlertTriangle class="h-3 w-3" />
            Budget pressure
          </Badge>
        {/if}
      </div>
      <button
        type="button"
        onclick={() => void loadOverview({ keepSelection: true })}
        disabled={loadingOverview}
        class="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-base-content/55 transition-colors hover:bg-base-200 hover:text-base-content disabled:opacity-50"
        title="Refresh memory overview"
      >
        <RefreshCw class="h-3 w-3 {loadingOverview ? 'animate-spin' : ''}" />
        <span>Refresh</span>
      </button>
    </div>

    {#if loadingOverview && !overview}
      <div class="mt-3 flex items-center gap-2 text-[12px] text-base-content/55">
        <span class="loading loading-spinner loading-xs"></span>
        <span>Loading memory overview…</span>
      </div>
    {:else if overview}
      <div class="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div class="rounded-xl bg-base-200/65 p-3 ring-1 ring-base-content/6">
          <div class="flex items-center justify-between text-[11.5px]">
            <span class="font-medium text-base-content/75">MEMORY.md (Hot index)</span>
            <span
              class="font-mono-tabular {overview.indexChars >
              Math.floor(overview.indexMaxChars * 0.8)
                ? 'font-semibold text-warning'
                : 'text-base-content/60'}"
              data-testid="memory-index-budget"
            >
              {overview.indexChars.toLocaleString()} / {overview.indexMaxChars.toLocaleString()} chars
            </span>
          </div>
          <div class="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-base-300/80">
            <div
              class="h-full rounded-full transition-all duration-200 {overview.indexChars >
              Math.floor(overview.indexMaxChars * 0.8)
                ? 'bg-warning'
                : 'bg-primary'}"
              style:width="{indexPct}%"
            ></div>
          </div>
        </div>

        <div class="rounded-xl bg-base-200/65 p-3 ring-1 ring-base-content/6">
          <div class="flex items-center justify-between text-[11.5px]">
            <span class="font-medium text-base-content/75">Active Topic Files (Warm)</span>
            <span
              class="font-mono-tabular {overview.activeFiles.length >= overview.activeFilesCap
                ? 'font-semibold text-warning'
                : 'text-base-content/60'}"
              data-testid="memory-files-budget"
            >
              {overview.activeFiles.length} / {overview.activeFilesCap} files
            </span>
          </div>
          <div class="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-base-300/80">
            <div
              class="h-full rounded-full transition-all duration-200 {overview.activeFiles.length >=
              overview.activeFilesCap
                ? 'bg-warning'
                : 'bg-primary'}"
              style:width="{filesPct}%"
            ></div>
          </div>
        </div>
      </div>

      {#if overview.budgetPressure}
        <p class="mt-2.5 text-[11.5px] leading-relaxed text-warning">
          Hot memory is nearing its cap. Consolidate stale notes into Semantic, Procedural, or
          Episodic files, archive old topics, or run Memory Gardening now.
        </p>
      {/if}
    {/if}
  </section>

  <!-- Memory File Browser & Inline Editor -->
  <section class="rounded-2xl border border-base-content/8 bg-base-100/80 p-4">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div>
        <h3 class="text-[13px] font-semibold text-base-content">Memory Files</h3>
        <p class="font-mono-tabular text-[11px] text-base-content/45">
          bots/{bot.slug}/memory/
        </p>
        <p class="mt-1 text-[11.5px] leading-relaxed text-base-content/55">
          Semantic notes keep durable facts and preferences. Procedural notes keep how-tos and
          pitfalls. Episodic notes keep dated decisions and lessons. Working chat context stays in
          the Session, not in these files.
        </p>
      </div>
      <Button
        variant="secondary"
        size="xs"
        onclick={() => {
          creatingTopic = !creatingTopic;
          createTopicError = null;
        }}
      >
        <Plus class="h-3 w-3" />
        New Note
      </Button>
    </div>

    {#if creatingTopic}
      <form
        class="mt-3 flex flex-wrap items-center gap-2 rounded-xl border border-base-content/8 bg-base-200/60 p-2.5"
        onsubmit={handleCreateTopic}
      >
        <select
          bind:value={newTopicKind}
          disabled={submittingTopic}
          class="select select-xs h-8 rounded-lg bg-base-100 text-[12px]"
          aria-label="Memory type"
        >
          <option value="semantic">Semantic</option>
          <option value="procedural">Procedural</option>
          <option value="episodic">Episodic</option>
          <option value="unclassified">Unclassified</option>
        </select>
        <input
          type="text"
          bind:value={newTopicName}
          placeholder={newTopicKind === 'episodic'
            ? 'e.g. 2026-12-30-decision.md'
            : 'e.g. preferences.md'}
          disabled={submittingTopic}
          class="input input-xs font-mono-tabular h-8 min-w-[180px] flex-1 rounded-lg bg-base-100 text-[12px]"
        />
        <Button type="submit" variant="primary" size="xs" disabled={submittingTopic}>
          {submittingTopic ? 'Creating…' : 'Create'}
        </Button>
        <button
          type="button"
          onclick={() => {
            creatingTopic = false;
            createTopicError = null;
          }}
          class="btn btn-ghost btn-xs btn-circle text-base-content/50"
          aria-label="Cancel new topic"
        >
          <X class="h-3.5 w-3.5" />
        </button>
        {#if createTopicError}
          <p class="w-full text-[11px] text-error">{createTopicError}</p>
        {/if}
      </form>
    {/if}

    <div class="mt-3 grid grid-cols-1 gap-3 md:grid-cols-[200px_1fr]">
      <!-- File list sidebar -->
      <div
        class="flex max-h-[300px] flex-col gap-1 overflow-y-auto rounded-xl border border-base-content/6 bg-base-200/50 p-2"
      >
        <!-- Pinned Hot Index -->
        <button
          type="button"
          onclick={() => void openMemoryFile('MEMORY.md')}
          data-testid="memory-file-MEMORY.md"
          class="flex w-full items-center justify-between gap-1.5 rounded-lg px-2 py-1.5 text-left text-[12px] transition-colors {selectedPath ===
          'MEMORY.md'
            ? 'bg-primary/12 font-medium text-base-content ring-1 ring-primary/25'
            : 'text-base-content/75 hover:bg-base-200 hover:text-base-content'}"
        >
          <span class="flex min-w-0 items-center gap-1.5">
            <FileText class="h-3.5 w-3.5 shrink-0 text-primary" />
            <span class="font-mono-tabular truncate">MEMORY.md</span>
          </span>
          <span
            class="shrink-0 rounded bg-base-300/80 px-1 py-0.5 text-[9.5px] font-medium text-base-content/60"
          >
            Hot
          </span>
        </button>

        <!-- Active typed Warm files -->
        {#if topicFiles.length > 0}
          {#each topicGroups as group (group.kind)}
            {#if group.files.length > 0}
              <div
                class="mt-1.5 px-2 text-[10px] font-semibold tracking-wider text-base-content/40 uppercase"
                data-testid="memory-group-{group.kind}"
                title={BOT_MEMORY_KIND_COPY[group.kind].hint}
              >
                {BOT_MEMORY_KIND_COPY[group.kind].label} ({group.files.length})
              </div>
              {#each group.files as relPath (relPath)}
                <button
                  type="button"
                  onclick={() => void openMemoryFile(relPath)}
                  class="flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-[12px] transition-colors {selectedPath ===
                  relPath
                    ? 'bg-primary/12 font-medium text-base-content ring-1 ring-primary/25'
                    : 'text-base-content/70 hover:bg-base-200 hover:text-base-content'}"
                >
                  <FileText class="h-3.5 w-3.5 shrink-0 text-base-content/45" />
                  <span class="font-mono-tabular truncate">{relPath}</span>
                </button>
              {/each}
            {/if}
          {/each}
        {:else if overview}
          <p class="px-2 py-1.5 text-[11px] text-base-content/45">
            No Semantic, Procedural, or Episodic notes yet.
          </p>
        {/if}

        <!-- Collapsible read-only archive/ -->
        <div class="mt-2 border-t border-base-content/6 pt-1.5">
          <button
            type="button"
            onclick={() => (archiveExpanded = !archiveExpanded)}
            data-testid="memory-archive-toggle"
            class="flex w-full items-center justify-between gap-1 rounded-lg px-2 py-1 text-left text-[11px] font-medium text-base-content/55 transition-colors hover:bg-base-200 hover:text-base-content"
          >
            <span class="flex items-center gap-1">
              {#if archiveExpanded}
                <ChevronDown class="h-3 w-3" />
              {:else}
                <ChevronRight class="h-3 w-3" />
              {/if}
              <Archive class="h-3 w-3" />
              <span>archive/</span>
            </span>
            <span class="font-mono-tabular text-[10.5px] text-base-content/45">
              {archiveFiles.length}
            </span>
          </button>

          {#if archiveExpanded}
            {#if archiveFiles.length === 0}
              <p class="px-2 py-1 text-[11px] text-base-content/40">No archived files.</p>
            {:else}
              <div class="mt-1 space-y-0.5 pl-1">
                {#each archiveFiles as relPath (relPath)}
                  <button
                    type="button"
                    onclick={() => void openMemoryFile(relPath)}
                    class="flex w-full items-center gap-1.5 rounded-lg px-2 py-1 text-left text-[11.5px] transition-colors {selectedPath ===
                    relPath
                      ? 'bg-base-300/90 font-medium text-base-content'
                      : 'text-base-content/55 hover:bg-base-200 hover:text-base-content'}"
                  >
                    <FileText class="h-3 w-3 shrink-0 opacity-60" />
                    <span class="font-mono-tabular truncate">
                      {relPath.replace(/^archive\//, '')}
                    </span>
                  </button>
                {/each}
              </div>
            {/if}
          {/if}
        </div>
      </div>

      <!-- Inline file editor / viewer -->
      <div class="flex min-w-0 flex-col rounded-xl border border-base-content/6 bg-base-200/40 p-3">
        <div class="flex flex-wrap items-center justify-between gap-2 pb-2">
          <div class="flex min-w-0 items-center gap-2">
            <span class="font-mono-tabular truncate text-[12px] font-medium text-base-content">
              {selectedPath}
            </span>
            {#if isArchiveSelected}
              <Badge tone="neutral">Read-only archive</Badge>
            {:else if isDirty}
              <Badge tone="warn">Unsaved</Badge>
            {:else if fileSavedFlash}
              <Badge tone="ok">
                <Check class="h-3 w-3" />
                Saved
              </Badge>
            {/if}
          </div>

          <div class="flex shrink-0 items-center gap-1.5">
            {#if !isArchiveSelected && !isIndexSelected}
              {#if confirmArchive}
                <Button
                  variant="danger"
                  size="xs"
                  disabled={archivingFile}
                  onclick={() => void handleArchiveSelected()}
                >
                  {archivingFile ? 'Archiving…' : 'Confirm Archive'}
                </Button>
                <Button variant="ghost" size="xs" onclick={() => (confirmArchive = false)}>
                  Cancel
                </Button>
              {:else}
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={loadingFile || archivingFile}
                  onclick={() => (confirmArchive = true)}
                  title="Move file to memory/archive/"
                >
                  <Archive class="h-3 w-3" />
                  Archive
                </Button>
              {/if}
            {/if}

            {#if !isArchiveSelected}
              <Button
                variant="primary"
                size="xs"
                disabled={loadingFile || savingFile || !isDirty}
                onclick={() => void handleSaveFile()}
              >
                <Save class="h-3 w-3" />
                {savingFile ? 'Saving…' : 'Save'}
              </Button>
            {/if}
          </div>
        </div>

        {#if fileError}
          <div class="mb-2 text-[11.5px] text-error" role="alert">{fileError}</div>
        {/if}

        {#if loadingFile}
          <div class="flex h-48 items-center justify-center gap-2 text-[12px] text-base-content/50">
            <span class="loading loading-spinner loading-xs"></span>
            <span>Loading {selectedPath}…</span>
          </div>
        {:else}
          <textarea
            bind:value={editorContent}
            readonly={isArchiveSelected}
            rows="10"
            data-testid="memory-file-editor"
            placeholder={isIndexSelected
              ? '# MEMORY.md\n\n## Semantic\n## Procedural\n## Working Priorities\n## Topic Index\n'
              : 'Write a durable Semantic, Procedural, or Episodic note...'}
            class="textarea font-mono-tabular min-h-[200px] w-full flex-1 resize-y rounded-xl bg-base-100 text-[12px] leading-relaxed {isArchiveSelected
              ? 'opacity-80'
              : ''}"></textarea>
          <div class="mt-1.5 flex items-center justify-between text-[10.5px] text-base-content/45">
            <span class="font-mono-tabular">
              {editorContent.length.toLocaleString()} chars{#if fileByteSize !== null}
                · {fileByteSize.toLocaleString()} B{/if}
            </span>
            {#if fileUpdatedAt}
              <span class="font-mono-tabular">Updated {formatTimestamp(fileUpdatedAt)}</span>
            {/if}
          </div>
        {/if}
      </div>
    </div>
  </section>

  <!-- Memory Gardening Controls -->
  <section class="rounded-2xl border border-base-content/8 bg-base-100/80 p-4">
    <div class="flex flex-wrap items-start justify-between gap-3">
      <div>
        <div class="flex items-center gap-2">
          <Sparkles class="h-4 w-4 text-primary" />
          <h3 class="text-[13px] font-semibold text-base-content">Memory Gardening</h3>
          {#if settingsSavedFlash}
            <Badge tone="ok">
              <Check class="h-3 w-3" />
              Saved
            </Badge>
          {/if}
        </div>
        <p class="mt-0.5 text-[11.5px] text-base-content/55">
          Sandboxed pass over <span class="font-mono-tabular">memory/</span> that classifies Semantic,
          Procedural, and Episodic notes, decays old episodes, archives chat-summary residue, and flags
          contradictions.
        </p>
      </div>
      <Button
        variant="secondary"
        size="xs"
        disabled={isGardenRunning}
        onclick={() => void handleGardenNow()}
        data-testid="garden-now-btn"
      >
        <RefreshCw class="h-3 w-3 {isGardenRunning ? 'animate-spin' : ''}" />
        {isGardenRunning ? 'Gardening…' : 'Garden Now'}
      </Button>
    </div>

    {#if gardenError}
      <div class="mt-2.5 text-[11.5px] text-error" role="alert">{gardenError}</div>
    {/if}

    <div class="mt-3 space-y-3 rounded-xl bg-base-200/55 p-3 ring-1 ring-base-content/6">
      <label class="flex cursor-pointer items-center justify-between gap-3 text-[12px]">
        <span>
          <span class="block font-medium text-base-content/85">Scheduled Memory Gardening</span>
          <span class="block text-[11px] text-base-content/50">
            Runs automatically on schedule (catches up if the daemon was asleep).
          </span>
        </span>
        <input
          type="checkbox"
          class="toggle toggle-primary toggle-xs shrink-0"
          bind:checked={gardenEnabled}
        />
      </label>

      <div class="grid grid-cols-1 gap-3 border-t border-base-content/6 pt-2.5 sm:grid-cols-2">
        <div>
          <label
            class="block text-[11.5px] font-medium text-base-content/75"
            for="mem-garden-preset"
          >
            Schedule
          </label>
          <select
            id="mem-garden-preset"
            value={gardenPreset}
            onchange={(e) =>
              handlePresetChange(
                (e.currentTarget as HTMLSelectElement).value as 'weekly' | 'daily' | 'custom',
              )}
            class="select select-xs mt-1 h-8 w-full rounded-xl bg-base-100 text-[12px]"
          >
            {#each SCHEDULE_PRESETS as preset (preset.id)}
              <option value={preset.id}>{preset.label}</option>
            {/each}
          </select>
        </div>

        <div>
          <label class="block text-[11.5px] font-medium text-base-content/75" for="mem-garden-cron">
            Cron Expression
          </label>
          <input
            id="mem-garden-cron"
            type="text"
            bind:value={gardenCron}
            oninput={() => {
              gardenPreset = detectPreset(gardenCron);
            }}
            placeholder="0 3 * * 0"
            class="input input-xs font-mono-tabular mt-1 h-8 w-full rounded-xl bg-base-100 text-[12px]"
          />
        </div>
      </div>

      <label
        class="flex cursor-pointer items-center justify-between gap-3 border-t border-base-content/6 pt-2.5 text-[12px]"
      >
        <span>
          <span class="block font-medium text-base-content/85">Notify on contradictions</span>
          <span class="block text-[11px] text-base-content/50">
            Post a concise summary to this Bot’s Direct Chat only when conflicting rules need your
            input.
          </span>
        </span>
        <input
          type="checkbox"
          class="toggle toggle-primary toggle-xs shrink-0"
          bind:checked={notifyOnContradictions}
        />
      </label>

      {#if settingsError}
        <p class="text-[11.5px] text-error" role="alert">{settingsError}</p>
      {/if}

      <div class="flex justify-end pt-1">
        <Button
          variant="secondary"
          size="xs"
          disabled={savingSettings}
          onclick={() => void handleSaveGardeningSettings()}
        >
          {savingSettings ? 'Saving…' : 'Save Schedule'}
        </Button>
      </div>
    </div>

    <!-- Last run status & Recent Runs -->
    {#if overview}
      <div class="mt-3 space-y-2 border-t border-base-content/6 pt-3 text-[12px]">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="text-base-content/55">Last gardened</span>
          <span class="font-mono-tabular text-base-content/80">
            {formatTimestamp(overview.lastGardenedAt)}
          </span>
        </div>

        {#if overview.lastGardenSummary}
          <p
            class="rounded-xl bg-base-200/55 px-3 py-2 text-[11.5px] leading-relaxed text-base-content/75"
          >
            {overview.lastGardenSummary}
          </p>
        {/if}

        {#if overview.recentRuns.length > 0}
          <div class="pt-1">
            <div
              class="mb-1.5 text-[10.5px] font-semibold tracking-wider text-base-content/45 uppercase"
            >
              Recent Runs
            </div>
            <div class="max-h-36 space-y-1.5 overflow-y-auto">
              {#each overview.recentRuns as run (run.id)}
                <div
                  class="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-base-200/50 px-2.5 py-1.5 text-[11.5px]"
                >
                  <div class="flex min-w-0 items-center gap-2">
                    <Badge tone={runStatusTone(run.status)}>{run.status}</Badge>
                    <span class="font-mono-tabular text-[10.5px] text-base-content/50">
                      {run.trigger}
                    </span>
                    <span class="truncate text-base-content/75">
                      {run.error ||
                        run.summary ||
                        `${run.filesUpdated} updated · ${run.filesArchived} archived`}
                    </span>
                  </div>
                  <div
                    class="font-mono-tabular flex shrink-0 items-center gap-2 text-[10.5px] text-base-content/45"
                  >
                    {#if run.contradictionsFlagged > 0}
                      <span class="text-warning">
                        {run.contradictionsFlagged} conflict{run.contradictionsFlagged === 1
                          ? ''
                          : 's'}
                      </span>
                    {/if}
                    <span>{formatTimestamp(run.startedAt)}</span>
                  </div>
                </div>
              {/each}
            </div>
          </div>
        {:else}
          <p class="text-[11.5px] text-base-content/45">No Memory Gardening runs recorded yet.</p>
        {/if}
      </div>
    {/if}
  </section>
</div>
