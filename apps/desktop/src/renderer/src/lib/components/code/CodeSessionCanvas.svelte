<script lang="ts">
  import type {
    CodeAutonomyPolicy,
    CodeMessage,
    CodeSessionSummary,
    DirtyWorktreeInfo,
  } from '@singularity/contracts';
  import {
    AlertTriangle,
    Archive,
    ArrowUp,
    AtSign,
    Check,
    Code2,
    GitBranch,
    Pencil,
    RotateCcw,
    Shield,
    Square,
    Trash2,
    X,
  } from '@lucide/svelte';
  import { applyMentionSelection, findMentionTrigger } from '$lib/mentions';
  import { approvalsStore } from '$lib/stores/approvals.svelte';
  import {
    extractDirtyWorktrees,
    extractLockConflict,
  } from '$lib/stores/code-session-events';
  import { codeSessionsStore } from '$lib/stores/code-sessions.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import ApprovalCard from '$lib/components/approvals/ApprovalCard.svelte';
  import MarkdownContent from '$lib/components/chat/MarkdownContent.svelte';
  import MentionAutocomplete, { type MentionCandidate } from '$lib/components/chat/MentionAutocomplete.svelte';
  import ModelPicker, { type ModelSelectionValue } from '$lib/components/chat/ModelPicker.svelte';
  import SkillComposerMirror from '$lib/components/chat/SkillComposerMirror.svelte';
  import ToolDrawer from '$lib/components/chat/ToolDrawer.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';
  import BotAvatar from '$lib/components/ui/BotAvatar.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import ModelIcon from '$lib/components/ui/ModelIcon.svelte';

  interface Props {
    session: CodeSessionSummary;
  }

  let { session }: Props = $props();

  let composerText = $state('');
  let cursorPos = $state(0);
  let composerScrollTop = $state(0);
  let mentionIndex = $state(0);
  let composerEl = $state<HTMLTextAreaElement | null>(null);
  let sending = $state(false);
  let stopping = $state(false);
  let archiving = $state(false);
  let reopening = $state(false);
  let deleting = $state(false);
  let updatingSetting = $state(false);
  let actionError = $state<string | null>(null);
  let editingTitle = $state(false);
  let titleDraft = $state('');
  let scrollContainer = $state<HTMLDivElement | null>(null);
  let pinnedToBottom = $state(true);

  let dirtyDialog = $state<{
    action: 'archive' | 'delete';
    worktrees: DirtyWorktreeInfo[];
  } | null>(null);

  let messages = $derived(codeSessionsStore.messagesBySession[session.id] ?? []);
  let hasMore = $derived(Boolean(codeSessionsStore.hasMoreBySession[session.id]));
  let loadingMessages = $derived(Boolean(codeSessionsStore.loadingMessagesBySession[session.id]));
  let loadingOlder = $derived(Boolean(codeSessionsStore.loadingOlderBySession[session.id]));
  let pendingApprovals = $derived(approvalsStore.pendingForCodeSession(session.id));
  let reopenWarnings = $derived(codeSessionsStore.reopenWarningsBySession[session.id] ?? []);
  let activeStreaming = $derived(codeSessionsStore.streamingBySession[session.id] ?? null);

  let mentionTrigger = $derived(findMentionTrigger(composerText, cursorPos));
  let mentionCandidates = $derived.by((): MentionCandidate[] => {
    if (!mentionTrigger) return [];
    const q = mentionTrigger.query;
    const list: MentionCandidate[] = [];
    for (const candidate of workspaceStore.bots) {
      if (
        !q ||
        candidate.slug.toLowerCase().includes(q) ||
        candidate.name.toLowerCase().includes(q)
      ) {
        list.push({
          handle: candidate.slug,
          label: candidate.name,
          description: candidate.description || `@${candidate.slug}`,
          avatar: candidate.avatar,
          seed: candidate.id,
        });
      }
    }
    return list.slice(0, 8);
  });

  $effect(() => {
    void mentionCandidates.length;
    mentionIndex = 0;
  });

  let isRunning = $derived(
    session.runtimeState === 'running' || session.runtimeState === 'waiting_approval',
  );
  let isArchived = $derived(session.status === 'archived');

  let primaryMount = $derived(session.mounts[0] ?? null);
  let projectName = $derived.by(() => {
    if (primaryMount?.projectName) return primaryMount.projectName;
    const pid = primaryMount?.worktree.projectId;
    if (pid) {
      return codeSessionsStore.projects.find((p) => p.id === pid)?.name ?? 'Project';
    }
    return 'Code';
  });

  let activeProfile = $derived(
    workspaceStore.profiles.find((p) => p.id === session.providerProfileId) ?? null,
  );
  let modelLabel = $derived.by(() => {
    if (!session.model) return null;
    return (
      activeProfile?.modelCatalog?.models.find((m) => m.id === session.model)?.name ??
      session.model
    );
  });

  let lastSessionId = '';
  $effect(() => {
    if (session.id !== lastSessionId) {
      lastSessionId = session.id;
      cursorPos = 0;
      actionError = null;
      editingTitle = false;
      dirtyDialog = null;
      pinnedToBottom = true;
      void codeSessionsStore.openSession(session.id).catch((err) => {
        actionError = err instanceof Error ? err.message : 'Failed to load Code Session';
      });
    }
  });

  $effect(() => {
    const len = messages.length;
    const streamLen = activeStreaming?.contentMd.length ?? 0;
    const streamBlocks = activeStreaming?.blocks.length ?? 0;
    const apprLen = pendingApprovals.length;
    void len;
    void streamLen;
    void streamBlocks;
    void apprLen;
    if (scrollContainer && pinnedToBottom) {
      scrollContainer.scrollTop = scrollContainer.scrollHeight;
    }
  });

  function handleScroll(): void {
    if (!scrollContainer) return;
    const dist =
      scrollContainer.scrollHeight - scrollContainer.scrollTop - scrollContainer.clientHeight;
    pinnedToBottom = dist <= 48;
  }

  function formatTime(iso: string): string {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function formatError(err: unknown, fallback: string): string {
    const lock = extractLockConflict(err);
    if (lock) {
      return `Worktree is locked by "${lock.lockedByTitle}". Wait for its turn to finish before writing.`;
    }
    return err instanceof Error ? err.message : fallback;
  }

  function startTitleEdit(): void {
    titleDraft = session.title;
    editingTitle = true;
  }

  async function commitTitleEdit(): Promise<void> {
    const trimmed = titleDraft.trim();
    editingTitle = false;
    if (!trimmed || trimmed === session.title) return;
    actionError = null;
    try {
      await codeSessionsStore.updateSession(session.id, { title: trimmed });
    } catch (err) {
      actionError = formatError(err, 'Failed to rename session');
    }
  }

  async function handleModelChange(next: ModelSelectionValue): Promise<void> {
    if (updatingSetting || isArchived) return;
    updatingSetting = true;
    actionError = null;
    try {
      await codeSessionsStore.updateSession(session.id, {
        providerProfileId: next.providerProfileId,
        model: next.modelId,
        effort: next.reasoningLevel,
      });
    } catch (err) {
      actionError = formatError(err, 'Failed to update provider or model');
    } finally {
      updatingSetting = false;
    }
  }

  async function setAutonomyPolicy(policy: CodeAutonomyPolicy): Promise<void> {
    if (updatingSetting || session.autonomyPolicy === policy) return;
    updatingSetting = true;
    actionError = null;
    try {
      await codeSessionsStore.updateSession(session.id, { autonomyPolicy: policy });
    } catch (err) {
      actionError = formatError(err, 'Failed to update Autonomy Policy');
    } finally {
      updatingSetting = false;
    }
  }

  async function toggleCodeMode(): Promise<void> {
    if (updatingSetting || session.codeMode === 'unsupported') return;
    const next = session.codeMode === 'on' ? 'off' : 'on';
    updatingSetting = true;
    actionError = null;
    try {
      await codeSessionsStore.updateSession(session.id, { codeMode: next });
    } catch (err) {
      actionError = formatError(err, 'Failed to toggle Code Mode');
    } finally {
      updatingSetting = false;
    }
  }

  async function handleSend(): Promise<void> {
    const content = composerText.trim();
    if (!content || sending || isRunning || isArchived) return;
    sending = true;
    actionError = null;
    pinnedToBottom = true;
    try {
      await codeSessionsStore.sendMessage(session.id, content);
      composerText = '';
      cursorPos = 0;
      composerScrollTop = 0;
    } catch (err) {
      actionError = formatError(err, 'Failed to send prompt');
    } finally {
      sending = false;
    }
  }

  function updateCursor(e: Event): void {
    const el = e.currentTarget as HTMLTextAreaElement;
    cursorPos = el.selectionStart ?? el.value.length;
  }

  function selectMention(candidate: MentionCandidate): void {
    if (!mentionTrigger) return;
    const next = applyMentionSelection(composerText, mentionTrigger, candidate.handle);
    composerText = next.text;
    cursorPos = next.cursorPos;
    queueMicrotask(() => {
      if (composerEl) {
        composerEl.focus();
        composerEl.setSelectionRange(next.cursorPos, next.cursorPos);
      }
    });
  }

  function insertMentionTrigger(): void {
    const needsSpace = composerText.length > 0 && !/\s$/.test(composerText);
    const nextText = `${composerText}${needsSpace ? ' ' : ''}@`;
    composerText = nextText;
    cursorPos = nextText.length;
    queueMicrotask(() => {
      if (composerEl) {
        composerEl.focus();
        composerEl.setSelectionRange(nextText.length, nextText.length);
      }
    });
  }

  function handleComposerKeydown(e: KeyboardEvent): void {
    if (mentionCandidates.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        mentionIndex = (mentionIndex + 1) % mentionCandidates.length;
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        mentionIndex = (mentionIndex - 1 + mentionCandidates.length) % mentionCandidates.length;
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        const picked = mentionCandidates[mentionIndex];
        if (picked) {
          e.preventDefault();
          selectMention(picked);
          return;
        }
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        cursorPos = 0;
        return;
      }
    }

    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      void handleSend();
    }
  }

  async function handleStop(): Promise<void> {
    if (stopping) return;
    stopping = true;
    actionError = null;
    try {
      await codeSessionsStore.stopSession(session.id);
    } catch (err) {
      actionError = formatError(err, 'Failed to stop turn');
    } finally {
      stopping = false;
    }
  }

  async function handleArchive(forceDirty = false): Promise<void> {
    if (archiving) return;
    archiving = true;
    actionError = null;
    try {
      await codeSessionsStore.archiveSession(session.id, forceDirty);
      dirtyDialog = null;
    } catch (err) {
      const dirty = extractDirtyWorktrees(err);
      if (dirty) {
        dirtyDialog = { action: 'archive', worktrees: dirty };
      } else {
        actionError = formatError(err, 'Failed to archive Code Session');
      }
    } finally {
      archiving = false;
    }
  }

  async function handleReopen(): Promise<void> {
    if (reopening) return;
    reopening = true;
    actionError = null;
    try {
      await codeSessionsStore.reopenSession(session.id);
    } catch (err) {
      actionError = formatError(err, 'Failed to reopen Code Session');
    } finally {
      reopening = false;
    }
  }

  async function handleDelete(forceDirty = false): Promise<void> {
    if (deleting) return;
    deleting = true;
    actionError = null;
    try {
      const deletedId = session.id;
      await codeSessionsStore.deleteSession(deletedId, forceDirty);
      dirtyDialog = null;
      if (uiStore.selectedCodeSessionId === deletedId) {
        uiStore.selectCodeSession(null);
      }
    } catch (err) {
      const dirty = extractDirtyWorktrees(err);
      if (dirty) {
        dirtyDialog = { action: 'delete', worktrees: dirty };
      } else {
        actionError = formatError(err, 'Failed to delete Code Session');
      }
    } finally {
      deleting = false;
    }
  }

  function handoffBlocksFor(msg: CodeMessage) {
    return msg.blocks.filter((b) => b.kind === 'handoff');
  }

  function drawerBlocksFor(msg: CodeMessage) {
    return msg.blocks.filter(
      (b) => b.kind !== 'handoff' && b.kind !== 'delegation' && b.kind !== 'code_session_ref',
    );
  }

  function findBot(botId: string | null | undefined) {
    if (!botId) return null;
    return workspaceStore.bots.find((b) => b.id === botId) ?? null;
  }

  let showStreamingBubble = $derived(
    Boolean(activeStreaming) &&
      !messages.some((m) => m.id === activeStreaming?.messageId),
  );
</script>

<div class="ambient-glow-subtle relative flex h-full min-h-0 min-w-0 flex-col">
  <!-- Whisper-quiet top context strip integrated with single hidden-inset titlebar -->
  <header class="flex min-h-13 min-w-0 shrink-0 items-stretch border-b border-base-content/6">
    {#if !uiStore.leftRailOpen}
      <div class="w-48 shrink-0"></div>
    {/if}
    <div
      class="titlebar-drag flex min-w-0 flex-1 items-center gap-2 py-2.5 {uiStore.leftRailOpen
        ? 'pl-6'
        : ''}"
    >
      <div class="titlebar-no-drag flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
        <span class="truncate text-[13px] font-medium text-base-content/50">
          {projectName}
        </span>
        <span class="text-base-content/25">/</span>

        {#if editingTitle}
          <form
            class="flex items-center gap-1"
            onsubmit={(e) => {
              e.preventDefault();
              void commitTitleEdit();
            }}
          >
            <input
              type="text"
              bind:value={titleDraft}
              onblur={() => void commitTitleEdit()}
              class="input input-xs h-6 w-52 rounded-lg bg-base-200 text-[13px] font-semibold"
              aria-label="Session title"
            />
            <button
              type="submit"
              class="flex h-6 w-6 items-center justify-center rounded-md text-primary hover:bg-base-200"
              aria-label="Save title"
            >
              <Check class="h-3.5 w-3.5" />
            </button>
          </form>
        {:else}
          <button
            type="button"
            onclick={startTitleEdit}
            class="group inline-flex min-w-0 items-center gap-1.5 rounded-lg px-1.5 py-0.5 text-left transition-colors hover:bg-base-200/75"
            title="Click to rename Code Session"
          >
            <span class="truncate text-[14px] font-semibold tracking-tight text-base-content">
              {session.title}
            </span>
            <Pencil class="h-3 w-3 shrink-0 text-base-content/40 opacity-0 transition-opacity group-hover:opacity-100" />
          </button>
        {/if}

        {#if session.runtimeState === 'running'}
          <Badge tone="accent">
            <span class="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-primary"></span>
            Running
          </Badge>
        {:else if session.runtimeState === 'waiting_approval'}
          <Badge tone="warn">Waiting Approval</Badge>
        {:else if isArchived}
          <Badge tone="neutral">Archived</Badge>
        {/if}

        {#if !isArchived}
          <!-- Autonomy Policy human toggle (Supervised <-> Auto) -->
          <div
            class="ml-1 inline-flex shrink-0 items-center rounded-full border border-base-content/8 bg-base-200/80 p-0.5 text-[10.5px]"
            title="Supervised asks Approval for shell commands; Auto allows shell, commit, and non-default push inside the Worktree"
          >
            <button
              type="button"
              disabled={updatingSetting}
              onclick={() => setAutonomyPolicy('code_default')}
              class="rounded-full px-2 py-0.5 font-medium transition-colors {session.autonomyPolicy ===
              'code_default'
                ? 'bg-base-300 text-base-content'
                : 'text-base-content/50 hover:text-base-content'}"
            >
              Supervised
            </button>
            <button
              type="button"
              disabled={updatingSetting}
              onclick={() => setAutonomyPolicy('code_loose')}
              class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium transition-colors {session.autonomyPolicy ===
              'code_loose'
                ? 'bg-warning/20 text-warning'
                : 'text-base-content/50 hover:text-base-content'}"
            >
              <Shield class="h-2.5 w-2.5" />
              Auto
            </button>
          </div>

          <!-- Code Mode toggle: hidden completely when codeMode === 'unsupported' -->
          {#if session.codeMode !== 'unsupported'}
            <button
              type="button"
              disabled={updatingSetting}
              onclick={toggleCodeMode}
              aria-pressed={session.codeMode === 'on'}
              class="inline-flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-0.5 text-[10.5px] font-medium transition-colors {session.codeMode ===
              'on'
                ? 'border-primary/35 bg-primary/15 text-primary'
                : 'border-base-content/8 bg-base-200/75 text-base-content/55 hover:text-base-content'}"
              title="Toggle provider Code Mode"
            >
              <Code2 class="h-3 w-3" />
              Code Mode
            </button>
          {/if}
        {/if}

        <div class="ml-auto flex shrink-0 items-center gap-1">
          {#if isRunning}
            <Button variant="danger" size="xs" disabled={stopping} onclick={handleStop}>
              <Square class="h-3 w-3 fill-current" />
              Stop
            </Button>
          {/if}

          {#if !isArchived}
            <button
              type="button"
              disabled={archiving || isRunning}
              onclick={() => handleArchive(false)}
              class="flex h-7 w-7 items-center justify-center rounded-lg text-base-content/50 transition-colors hover:bg-base-200 hover:text-base-content disabled:opacity-40"
              title="Archive Code Session"
              aria-label="Archive Code Session"
            >
              <Archive class="h-3.5 w-3.5" />
            </button>
          {/if}

          <button
            type="button"
            disabled={deleting || isRunning}
            onclick={() => handleDelete(false)}
            class="flex h-7 w-7 items-center justify-center rounded-lg text-base-content/50 transition-colors hover:bg-error/15 hover:text-error disabled:opacity-40"
            title="Delete Code Session"
            aria-label="Delete Code Session"
          >
            <Trash2 class="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </div>
    <div class="shrink-0" style:width="var(--top-right-chrome, 8rem)"></div>
  </header>

  <!-- Transcript Timeline -->
  <div
    bind:this={scrollContainer}
    onscroll={handleScroll}
    class="min-h-0 flex-1 overflow-y-auto px-4 pt-3 pb-6 sm:px-6"
  >
    <div class="mx-auto max-w-[760px] space-y-4">
      {#if actionError}
        <div
          role="alert"
          class="flex items-start justify-between gap-2 rounded-2xl border border-error/25 bg-error/10 px-4 py-2.5 text-[12px] text-error"
        >
          <span class="leading-relaxed">{actionError}</span>
          <button
            type="button"
            onclick={() => (actionError = null)}
            class="shrink-0 opacity-70 hover:opacity-100"
            aria-label="Dismiss error"
          >
            <X class="h-3.5 w-3.5" />
          </button>
        </div>
      {/if}

      {#if reopenWarnings.length > 0}
        <div
          class="rounded-2xl border border-warning/25 bg-warning/10 px-4 py-3 text-[12px] text-base-content/85"
        >
          <div class="flex items-start justify-between gap-2">
            <div class="flex items-center gap-2 font-medium text-warning">
              <AlertTriangle class="h-3.5 w-3.5 shrink-0" />
              <span>Reopen warnings</span>
            </div>
            <button
              type="button"
              onclick={() => codeSessionsStore.dismissReopenWarnings(session.id)}
              class="text-base-content/50 hover:text-base-content"
              aria-label="Dismiss warnings"
            >
              <X class="h-3.5 w-3.5" />
            </button>
          </div>
          <ul class="mt-1.5 list-disc space-y-0.5 pl-5 text-[11.5px] text-base-content/70">
            {#each reopenWarnings as warning, idx (idx)}
              <li>{warning}</li>
            {/each}
          </ul>
        </div>
      {/if}

      {#if hasMore}
        <div class="flex justify-center pt-1">
          <Button
            variant="ghost"
            size="xs"
            disabled={loadingOlder}
            onclick={() => codeSessionsStore.loadOlderMessages(session.id)}
          >
            {loadingOlder ? 'Loading earlier messages...' : 'Load earlier messages'}
          </Button>
        </div>
      {/if}

      {#if loadingMessages && messages.length === 0}
        <div class="flex items-center justify-center py-20 text-[13px] text-base-content/50">
          <span class="loading loading-spinner loading-sm mr-2 text-primary"></span>
          Loading transcript...
        </div>
      {:else if messages.length === 0 && !showStreamingBubble}
        <div class="py-16 text-center text-[13px] text-base-content/50">
          No messages in this Code Session yet.
        </div>
      {:else}
        {#each messages as msg (msg.id)}
          {@const handoffs = handoffBlocksFor(msg)}
          {@const drawerBlocks = drawerBlocksFor(msg)}
          <article class="space-y-2">
            {#each handoffs as handoff (`${handoff.fromProviderProfileId ?? 'none'}:${handoff.toProviderProfileId}:${handoff.toProviderProfileName}`)}
              <div class="my-4 flex items-center gap-3">
                <div class="h-px flex-1 bg-base-content/8"></div>
                <span
                  class="font-mono-tabular rounded-full bg-base-200/80 px-3 py-0.5 text-[11px] text-base-content/55 ring-1 ring-base-content/6"
                >
                  Handoff → {handoff.toProviderProfileName}
                </span>
                <div class="h-px flex-1 bg-base-content/8"></div>
              </div>
            {/each}

            {#if msg.authorKind === 'human' || msg.authorKind === 'bot'}
              {@const steerBot = msg.authorKind === 'bot' ? findBot(msg.authorId) : null}
              <div class="flex flex-col items-end">
                <div
                  class="max-w-[82%] rounded-2xl bg-base-200/95 px-4 py-2.5 text-[14px] leading-relaxed text-base-content select-text"
                >
                  {#if msg.authorKind === 'bot'}
                    <div class="mb-1 text-[10.5px] font-medium text-primary/80">
                      {steerBot ? `@${steerBot.slug} prompt` : 'Bot prompt'}
                    </div>
                  {/if}
                  <MarkdownContent content={msg.contentMd} />
                </div>
                <span class="font-mono-tabular mt-1 px-1 text-[10px] text-base-content/35">
                  {formatTime(msg.createdAt)}
                </span>
              </div>
            {:else if msg.authorKind === 'bot_reply'}
              {@const replyBot = findBot(msg.authorId)}
              <div class="flex items-start gap-3 select-text" data-testid="code-session-bot-reply">
                <BotAvatar
                  avatar={replyBot?.avatar}
                  name={replyBot?.name ?? 'Bot'}
                  seed={replyBot?.id ?? msg.authorId ?? msg.id}
                  working={msg.status === 'streaming'}
                  size="sm"
                  framed={true}
                  showStatusBadge={false}
                  class="mt-0.5"
                />
                <div class="min-w-0 flex-1">
                  <div class="flex flex-wrap items-center gap-2 select-none">
                    <span class="text-[12.5px] font-semibold text-base-content/95">
                      {replyBot?.name ?? 'Bot'}
                    </span>
                    {#if replyBot}
                      <span class="font-mono-tabular text-[11px] text-base-content/45">
                        @{replyBot.slug}
                      </span>
                    {/if}
                    <span class="font-mono-tabular text-[10.5px] text-base-content/35">
                      {formatTime(msg.createdAt)}
                    </span>
                    {#if msg.status === 'streaming'}
                      <span class="inline-flex items-center gap-1.5 text-[11px] text-primary">
                        <span class="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-primary"></span>
                        streaming
                      </span>
                    {:else if msg.status === 'interrupted'}
                      <Badge tone="warn">Interrupted</Badge>
                    {:else if msg.status === 'failed'}
                      <Badge tone="err">Failed</Badge>
                    {/if}
                  </div>

                  {#if drawerBlocks.length > 0}
                    <ToolDrawer blocks={drawerBlocks} />
                  {/if}

                  {#if msg.contentMd}
                    <div class="mt-1.5">
                      <MarkdownContent
                        content={msg.contentMd}
                        streaming={msg.status === 'streaming'}
                      />
                    </div>
                  {:else if msg.status === 'streaming'}
                    <div class="mt-2 flex items-center gap-2 text-[13px] text-base-content/50">
                      <span class="loading loading-dots loading-xs text-primary"></span>
                      <span>Thinking...</span>
                    </div>
                  {/if}
                </div>
              </div>
            {:else if msg.contentMd || drawerBlocks.length > 0 || msg.status === 'streaming'}
              <div class="min-w-0 select-text">
                <div class="flex flex-wrap items-center gap-2 select-none">
                  <span class="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-base-content/90">
                    <ModelIcon
                      modelId={session.model}
                      modelName={modelLabel}
                      driverId={activeProfile?.driverId}
                      profileName={activeProfile?.name}
                      class="h-3.5 w-3.5"
                    />
                    {modelLabel ?? activeProfile?.name ?? 'Provider'}
                  </span>
                  <span class="font-mono-tabular text-[10.5px] text-base-content/35">
                    {formatTime(msg.createdAt)}
                  </span>
                  {#if msg.status === 'streaming'}
                    <span class="inline-flex items-center gap-1.5 text-[11px] text-primary">
                      <span class="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-primary"></span>
                      streaming
                    </span>
                  {:else if msg.status === 'interrupted'}
                    <Badge tone="warn">Interrupted</Badge>
                  {:else if msg.status === 'failed'}
                    <Badge tone="err">Failed</Badge>
                  {/if}
                </div>

                {#if drawerBlocks.length > 0}
                  <ToolDrawer blocks={drawerBlocks} />
                {/if}

                {#if msg.contentMd}
                  <div class="mt-2">
                    <MarkdownContent
                      content={msg.contentMd}
                      streaming={msg.status === 'streaming'}
                    />
                  </div>
                {:else if msg.status === 'streaming'}
                  <div class="mt-2 flex items-center gap-2 text-[13px] text-base-content/50">
                    <span class="loading loading-dots loading-xs text-primary"></span>
                    <span>Working...</span>
                  </div>
                {/if}
              </div>
            {/if}
          </article>
        {/each}

        {#if showStreamingBubble && activeStreaming}
          <article class="min-w-0 select-text">
            <div class="flex items-center gap-2 select-none">
              <span class="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-base-content/90">
                <ModelIcon
                  modelId={session.model}
                  modelName={modelLabel}
                  driverId={activeProfile?.driverId}
                  profileName={activeProfile?.name}
                  class="h-3.5 w-3.5"
                />
                {modelLabel ?? activeProfile?.name ?? 'Provider'}
              </span>
              <span class="inline-flex items-center gap-1.5 text-[11px] text-primary">
                <span class="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-primary"></span>
                streaming
              </span>
            </div>
            {#if activeStreaming.blocks.length > 0}
              <ToolDrawer blocks={activeStreaming.blocks} />
            {/if}
            {#if activeStreaming.contentMd}
              <div class="mt-2">
                <MarkdownContent content={activeStreaming.contentMd} streaming={true} />
              </div>
            {:else}
              <div class="mt-2 flex items-center gap-2 text-[13px] text-base-content/50">
                <span class="loading loading-dots loading-xs text-primary"></span>
                <span>Working...</span>
              </div>
            {/if}
          </article>
        {/if}
      {/if}

      {#if pendingApprovals.length > 0}
        <div class="space-y-3 pt-2">
          {#each pendingApprovals as approval (approval.id)}
            <ApprovalCard {approval} inline={true} />
          {/each}
        </div>
      {/if}
    </div>
  </div>

  <!-- Bottom-anchored Composer or Archived Reopen Bar -->
  <div class="shrink-0 px-4 pt-1 pb-5 sm:px-6">
    <div class="mx-auto w-full max-w-[760px]">
      {#if isArchived}
        <div
          class="floating-panel flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-base-content/8 bg-base-200/95 px-5 py-3.5"
        >
          <div class="min-w-0">
            <div class="text-[13px] font-semibold text-base-content">
              This Code Session is archived
            </div>
            <p class="mt-0.5 text-[12px] text-base-content/50">
              Reopen to restore the transcript and recreate managed Worktrees for existing branches.
            </p>
          </div>
          <div class="flex shrink-0 items-center gap-2">
            <Button
              variant="danger"
              size="sm"
              disabled={deleting}
              onclick={() => handleDelete(false)}
            >
              <Trash2 class="h-3.5 w-3.5" />
              Delete
            </Button>
            <Button variant="primary" size="sm" disabled={reopening} onclick={handleReopen}>
              <RotateCcw class="h-3.5 w-3.5" />
              {reopening ? 'Reopening...' : 'Reopen Session'}
            </Button>
          </div>
        </div>
      {:else}
        <MentionAutocomplete
          candidates={mentionCandidates}
          selectedIndex={mentionIndex}
          onSelect={selectMention}
          onHover={(idx) => (mentionIndex = idx)}
        />

        <div
          class="floating-composer rounded-2xl bg-base-200/95 px-4 pt-3.5 pb-2.5 transition-all focus-within:ring-1 focus-within:ring-primary/55"
        >
          <SkillComposerMirror
            text={composerText}
            bots={workspaceStore.bots}
            mentionExcludeStart={mentionTrigger?.startIndex}
            mentionExcludeEnd={mentionTrigger?.endIndex}
            scrollTop={composerScrollTop}
          >
            <textarea
              bind:this={composerEl}
              rows="2"
              bind:value={composerText}
              oninput={updateCursor}
              onclick={updateCursor}
              onkeyup={updateCursor}
              onkeydown={handleComposerKeydown}
              onscroll={(e) => {
                composerScrollTop = (e.currentTarget as HTMLTextAreaElement).scrollTop;
              }}
              placeholder={isRunning
                ? 'Turn is running — stop or wait to send another prompt...'
                : workspaceStore.bots.length > 0
                  ? 'Ask for a change, or @bot to consult a Bot…'
                  : 'Ask for a change…'}
              aria-label="Prompt Code Session"
              class="composer-input relative z-[1]"
            ></textarea>
          </SkillComposerMirror>

          <div class="mt-2 flex min-w-0 flex-wrap items-center justify-between gap-2">
            <div class="flex min-w-0 max-w-full items-center gap-1.5 text-[11px] text-base-content/45">
              {#if workspaceStore.bots.length > 0}
                <button
                  type="button"
                  disabled={isRunning || sending}
                  onclick={insertMentionTrigger}
                  class="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-base-content/55 transition-colors hover:bg-base-300/70 hover:text-base-content disabled:opacity-40"
                  title="Consult a Bot (@)"
                  aria-label="Consult a Bot"
                >
                  <AtSign class="h-3.5 w-3.5" />
                </button>
              {/if}
              {#if primaryMount}
                <span class="font-mono-tabular inline-flex items-center gap-1 truncate">
                  <GitBranch class="h-3 w-3 shrink-0" />
                  <span class="truncate">{primaryMount.worktree.branch ?? 'HEAD'}</span>
                </span>
              {/if}
              {#if session.mounts.length > 1}
                <span class="font-mono-tabular shrink-0 opacity-75">
                  +{session.mounts.length - 1}
                </span>
              {/if}
            </div>

            <div class="flex min-w-0 flex-1 items-center justify-end gap-1.5">
              <div class="min-w-0 shrink">
                <ModelPicker
                  selectedProfileId={session.providerProfileId}
                  selectedModelId={session.model}
                  selectedReasoningLevel={session.effort}
                  minimal={true}
                  align="right"
                  disabled={updatingSetting}
                  onChange={handleModelChange}
                />
              </div>

              {#if isRunning}
                <button
                  type="button"
                  disabled={stopping}
                  onclick={handleStop}
                  class="btn btn-soft btn-error btn-sm btn-circle shrink-0"
                  title="Stop active turn"
                  aria-label="Stop active turn"
                >
                  <Square class="h-3.5 w-3.5 fill-current" />
                </button>
              {/if}

              <button
                type="button"
                disabled={!composerText.trim() || sending || isRunning}
                onclick={handleSend}
                class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary text-primary-content shadow-sm transition-all hover:brightness-110 disabled:bg-primary/22 disabled:text-primary/70 disabled:shadow-none"
                title={isRunning ? 'Wait for current turn to finish' : 'Send prompt'}
                aria-label="Send prompt"
              >
                {#if sending}
                  <span class="loading loading-spinner loading-xs"></span>
                {:else}
                  <ArrowUp class="h-4 w-4" />
                {/if}
              </button>
            </div>
          </div>
        </div>
      {/if}
    </div>
  </div>
</div>

<!-- Dirty Worktrees Confirmation Dialog (single prompt listing every dirty managed Worktree) -->
{#if dirtyDialog}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
    onclick={(e) => {
      if (e.target === e.currentTarget) dirtyDialog = null;
    }}
  >
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="dirty-worktrees-title"
      class="floating-panel w-full max-w-lg rounded-2xl border border-warning/30 bg-base-200/95 p-6"
    >
      <div class="flex items-start gap-3">
        <div
          class="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-warning/15 text-warning"
        >
          <AlertTriangle class="h-4.5 w-4.5" />
        </div>
        <div class="min-w-0">
          <h3 id="dirty-worktrees-title" class="text-[15px] font-semibold text-base-content">
            Uncommitted changes in managed Worktrees
          </h3>
          <p class="mt-1 text-[12.5px] leading-relaxed text-base-content/65">
            {dirtyDialog.action === 'delete' ? 'Deleting' : 'Archiving'} this Code Session will
            remove the following managed Worktrees with uncommitted or untracked changes. Local
            branches and pull requests are preserved.
          </p>
        </div>
      </div>

      <div class="mt-4 max-h-60 space-y-2 overflow-y-auto">
        {#each dirtyDialog.worktrees as wt (wt.worktreeId)}
          <div class="rounded-xl border border-base-content/8 bg-base-100/80 p-3 text-[12px]">
            <div class="flex items-center justify-between gap-2">
              <span class="font-semibold text-base-content">{wt.projectName}</span>
              <span class="font-mono-tabular text-[11px] text-base-content/60">
                {wt.branch ?? 'HEAD'}
              </span>
            </div>
            <div class="font-mono-tabular mt-1 break-all text-[10.5px] text-base-content/45">
              {wt.path}
            </div>
            <div class="font-mono-tabular mt-1.5 flex flex-wrap gap-2 text-[11px] text-warning">
              <span>
                {wt.stagedCount} staged · {wt.unstagedCount} unstaged · {wt.untrackedCount} untracked
              </span>
            </div>
          </div>
        {/each}
      </div>

      <div class="mt-5 flex justify-end gap-2">
        <Button variant="ghost" size="sm" onclick={() => (dirtyDialog = null)}>Cancel</Button>
        <Button
          variant="danger"
          size="sm"
          disabled={archiving || deleting}
          onclick={() =>
            dirtyDialog?.action === 'delete' ? handleDelete(true) : handleArchive(true)}
        >
          {dirtyDialog.action === 'delete'
            ? deleting
              ? 'Deleting...'
              : 'Force Delete Session'
            : archiving
              ? 'Archiving...'
              : 'Force Archive Session'}
        </Button>
      </div>
    </div>
  </div>
{/if}
