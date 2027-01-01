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
    ArrowLeft,
    ArrowUp,
    Check,
    Code2,
    ChevronRight,
    GitBranch,
    MoreHorizontal,
    Pencil,
    RotateCcw,
    Shield,
    Square,
    Trash2,
    X,
  } from '@lucide/svelte';
  import { daemonClient } from '$lib/api/client';
  import { desktopBridge } from '$lib/desktop-bridge';
  import {
    canSendComposerPayload,
    composerAttachmentIds,
    revokeComposerAttachmentPreviews,
    validateComposerFiles,
    type ComposerAttachmentChip,
  } from '$lib/attachments';
  import { counterpartJumpTarget, counterpartRowLabel } from '$lib/code-session-tree';
  import { parseAgentWakeMessage } from '$lib/code-session-wakes';
  import { isPlanBuildEligible } from '$lib/plan-build';
  import { isStandaloneTreeContextKey, resolveStandaloneTreeRootId } from '$lib/workbench-state';
  import { toComposerSkillCandidates } from '$lib/composer';
  import { extractCodePromptHistory } from '$lib/prompt-history';
  import { approvalsStore } from '$lib/stores/approvals.svelte';
  import { extractDirtyWorktrees, extractLockConflict } from '$lib/stores/code-session-events';
  import { codeSessionsStore } from '$lib/stores/code-sessions.svelte';
  import { conversationsStore } from '$lib/stores/conversations.svelte';
  import { pluginsStore } from '$lib/stores/plugins.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import ApprovalCard from '$lib/components/approvals/ApprovalCard.svelte';
  import AgentWakeCard from '$lib/components/code/AgentWakeCard.svelte';
  import PlanBuildPopover from '$lib/components/code/PlanBuildPopover.svelte';
  import ChecklistStrip from '$lib/components/chat/ChecklistStrip.svelte';
  import Composer from '$lib/components/chat/Composer.svelte';
  import ComposerAttachmentStrip from '$lib/components/chat/ComposerAttachmentStrip.svelte';
  import MarkdownContent from '$lib/components/chat/MarkdownContent.svelte';
  import MessageAttachments from '$lib/components/chat/MessageAttachments.svelte';
  import ModelPicker, { type ModelSelectionValue } from '$lib/components/chat/ModelPicker.svelte';
  import TurnTimeline from '$lib/components/chat/TurnTimeline.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';
  import BotAvatar from '$lib/components/ui/BotAvatar.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import ModelIcon from '$lib/components/ui/ModelIcon.svelte';
  import WorkingIndicator from '$lib/components/ui/WorkingIndicator.svelte';
  import { deriveCodeSessionWorkingStatus, deriveTurnWorkingStatus } from '$lib/working-status';

  interface Props {
    session: CodeSessionSummary;
    embeddedInTabBar?: boolean;
  }

  let { session, embeddedInTabBar = false }: Props = $props();

  let composerText = $state('');
  let attachmentChips = $state<ComposerAttachmentChip[]>([]);
  let attachmentError = $state<string | null>(null);
  let composerRef = $state<{ resetAfterSend: () => void } | null>(null);
  let sending = $state(false);
  let stopping = $state(false);
  let archiving = $state(false);
  let reopening = $state(false);
  let deleting = $state(false);
  let updatingSetting = $state(false);
  let actionError = $state<string | null>(null);
  let editingTitle = $state(false);
  let titleDraft = $state('');
  let sessionMenuOpen = $state(false);
  let planBuildOpen = $state(false);
  let sessionMenuTriggerEl = $state<HTMLButtonElement | null>(null);
  let sessionMenuPanelEl = $state<HTMLDivElement | null>(null);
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

  let availableSkills = $derived(toComposerSkillCandidates(pluginsStore.skills));
  let promptHistory = $derived(extractCodePromptHistory(messages));

  let isRunning = $derived(
    session.runtimeState === 'running' || session.runtimeState === 'waiting_approval',
  );
  let sessionWorkingStatus = $derived(
    deriveCodeSessionWorkingStatus({
      session,
      streaming: activeStreaming,
      messages,
      pendingApprovalCount: pendingApprovals.length,
    }),
  );
  let isArchived = $derived(session.status === 'archived');
  let canPlanBuild = $derived(isPlanBuildEligible(session));
  let parentSession = $derived(
    session.parentCodeSessionId ? codeSessionsStore.getSession(session.parentCodeSessionId) : null,
  );

  let primaryMount = $derived(session.mounts[0] ?? null);
  let projectName = $derived.by(() => {
    if (primaryMount?.projectName) return primaryMount.projectName;
    const pid = primaryMount?.worktree.projectId;
    if (pid) {
      return codeSessionsStore.projects.find((p) => p.id === pid)?.name ?? 'Project';
    }
    if (session.externalCwd) {
      const parts = session.externalCwd.replace(/\/+$/, '').split('/').filter(Boolean);
      return parts[parts.length - 1] ?? session.externalCwd;
    }
    return 'Fresh context';
  });

  let activeProfile = $derived(
    workspaceStore.profiles.find((p) => p.id === session.providerProfileId) ?? null,
  );
  let modelLabel = $derived.by(() => {
    if (!session.model) return null;
    return (
      activeProfile?.modelCatalog?.models.find((m) => m.id === session.model)?.name ?? session.model
    );
  });

  let lastSessionId = '';
  $effect(() => {
    if (session.id !== lastSessionId) {
      lastSessionId = session.id;
      composerText = '';
      actionError = null;
      revokeComposerAttachmentPreviews(attachmentChips);
      attachmentChips = [];
      attachmentError = null;
      editingTitle = false;
      sessionMenuOpen = false;
      planBuildOpen = false;
      dirtyDialog = null;
      pinnedToBottom = true;
      void codeSessionsStore.openSession(session.id).catch((err) => {
        actionError = err instanceof Error ? err.message : 'Failed to load Agent';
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

  async function uploadComposerFiles(files: File[]): Promise<void> {
    if (isArchived) return;
    const targetSessionId = session.id;
    const { accepted, error } = validateComposerFiles(attachmentChips, files);
    attachmentError = error;
    for (const file of accepted) {
      const localId = `chip_${crypto.randomUUID()}`;
      const previewUrl = file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined;
      attachmentChips = [...attachmentChips, { localId, file, status: 'uploading', previewUrl }];
      try {
        const attachment = await daemonClient.uploadCodeSessionAttachment(targetSessionId, file);
        if (session.id !== targetSessionId) {
          if (previewUrl) URL.revokeObjectURL(previewUrl);
          continue;
        }
        attachmentChips = attachmentChips.map((chip) =>
          chip.localId === localId ? { ...chip, status: 'ready', attachment } : chip,
        );
      } catch (err) {
        if (session.id !== targetSessionId) {
          if (previewUrl) URL.revokeObjectURL(previewUrl);
          continue;
        }
        attachmentChips = attachmentChips.map((chip) =>
          chip.localId === localId
            ? {
                ...chip,
                status: 'failed',
                error: err instanceof Error ? err.message : 'Upload failed',
              }
            : chip,
        );
      }
    }
  }

  async function retryComposerAttachment(localId: string): Promise<void> {
    const chip = attachmentChips.find((item) => item.localId === localId);
    if (!chip || isArchived) return;
    const targetSessionId = session.id;
    attachmentChips = attachmentChips.map((item) =>
      item.localId === localId ? { ...item, status: 'uploading', error: undefined } : item,
    );
    try {
      const attachment = await daemonClient.uploadCodeSessionAttachment(targetSessionId, chip.file);
      if (session.id !== targetSessionId) return;
      attachmentChips = attachmentChips.map((item) =>
        item.localId === localId ? { ...item, status: 'ready', attachment } : item,
      );
    } catch (err) {
      if (session.id !== targetSessionId) return;
      attachmentChips = attachmentChips.map((item) =>
        item.localId === localId
          ? {
              ...item,
              status: 'failed',
              error: err instanceof Error ? err.message : 'Upload failed',
            }
          : item,
      );
    }
  }

  async function dismissComposerAttachment(localId: string): Promise<void> {
    const chip = attachmentChips.find((item) => item.localId === localId);
    if (!chip) return;
    if (chip.attachment) {
      await daemonClient
        .deleteStagedCodeSessionAttachment(session.id, chip.attachment.id)
        .catch(() => undefined);
    }
    if (chip.previewUrl) URL.revokeObjectURL(chip.previewUrl);
    attachmentChips = attachmentChips.filter((item) => item.localId !== localId);
  }

  async function handleSend(): Promise<void> {
    const content = composerText.trim();
    const attachmentIds = composerAttachmentIds(attachmentChips);
    if (
      !canSendComposerPayload(composerText, attachmentChips) ||
      sending ||
      isRunning ||
      isArchived
    ) {
      return;
    }
    sending = true;
    actionError = null;
    pinnedToBottom = true;
    try {
      await codeSessionsStore.sendMessage(session.id, content, { attachmentIds });
      composerRef?.resetAfterSend();
      revokeComposerAttachmentPreviews(attachmentChips);
      attachmentChips = [];
      attachmentError = null;
    } catch (err) {
      actionError = formatError(err, 'Failed to send prompt');
    } finally {
      sending = false;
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

  async function openCounterpart(targetId: string): Promise<void> {
    const target = codeSessionsStore.getSession(targetId);
    const projectId = target?.mounts[0]?.worktree.projectId ?? null;
    if (
      uiStore.activeTabContextKey &&
      !isStandaloneTreeContextKey(uiStore.activeTabContextKey) &&
      uiStore.selectedConversationId
    ) {
      uiStore.openCodeSessionTab(targetId, {
        conversationId: uiStore.selectedConversationId,
        botId: uiStore.selectedBotId,
        projectId,
        keepInspectorOnSessions: uiStore.codeInspectorTab === 'sessions',
      });
    } else {
      const rootId = resolveStandaloneTreeRootId(session.id, codeSessionsStore.sessions);
      if (rootId) {
        uiStore.openStandaloneTreeTab(rootId, targetId, projectId, {
          keepInspectorOnSessions: uiStore.codeInspectorTab === 'sessions',
        });
      } else {
        uiStore.selectCodeSession(targetId, projectId, { preserveReturnContext: true });
      }
    }
    await codeSessionsStore.openSession(targetId).catch(() => {});
  }

  async function handleNavigateBack(): Promise<void> {
    const ctx = uiStore.navigateBackFromCodeSession();
    if (!ctx) return;
    if (ctx.conversationId) {
      await conversationsStore.openConversation(ctx.conversationId).catch(() => {});
    }
    if (ctx.kind === 'thread' && ctx.threadId) {
      await conversationsStore.openConversation(ctx.threadId).catch(() => {});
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
        actionError = formatError(err, 'Failed to archive Agent');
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
      actionError = formatError(err, 'Failed to reopen Agent');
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
        if (uiStore.returnContext) {
          await handleNavigateBack();
        } else {
          uiStore.selectCodeSession(null);
        }
      }
    } catch (err) {
      const dirty = extractDirtyWorktrees(err);
      if (dirty) {
        dirtyDialog = { action: 'delete', worktrees: dirty };
      } else {
        actionError = formatError(err, 'Failed to delete Agent');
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
    Boolean(activeStreaming) && !messages.some((m) => m.id === activeStreaming?.messageId),
  );

  function closeSessionMenu(restoreFocus = false): void {
    sessionMenuOpen = false;
    if (restoreFocus) {
      queueMicrotask(() => sessionMenuTriggerEl?.focus());
    }
  }

  function handleSessionMenuWindowClick(e: MouseEvent): void {
    if (!sessionMenuOpen) return;
    const target = e.target as Node | null;
    if (!target) return;
    if (sessionMenuTriggerEl?.contains(target) || sessionMenuPanelEl?.contains(target)) {
      return;
    }
    closeSessionMenu(false);
  }

  function handleSessionMenuWindowKeydown(e: KeyboardEvent): void {
    if (e.key === 'Escape' && sessionMenuOpen) {
      e.preventDefault();
      e.stopPropagation();
      closeSessionMenu(true);
    }
  }
</script>

<svelte:window onclick={handleSessionMenuWindowClick} onkeydown={handleSessionMenuWindowKeydown} />

<div class="ambient-glow-subtle relative flex h-full min-h-0 min-w-0 flex-col">
  <!-- Whisper-quiet top context strip integrated with single hidden-inset titlebar -->
  <header
    class="flex min-w-0 shrink-0 items-stretch border-b border-base-content/6 {embeddedInTabBar
      ? 'min-h-10 bg-base-100/40'
      : 'min-h-13'}"
  >
    {#if !embeddedInTabBar && !uiStore.leftRailOpen}
      <div class="shrink-0 {desktopBridge.hasMacInsetTitlebar ? 'w-48' : 'w-24'}"></div>
    {/if}
    <div
      class="flex min-w-0 flex-1 items-center gap-2 {embeddedInTabBar
        ? 'px-5 py-1.5'
        : `${desktopBridge.isDesktop ? 'titlebar-drag ' : ''}py-2.5 ${uiStore.leftRailOpen ? 'pl-6' : ''}`}"
    >
      <div class="titlebar-no-drag flex min-w-0 flex-1 items-center gap-2">
        {#if uiStore.returnContext && (!embeddedInTabBar || uiStore.returnContext.kind === 'harnesses')}
          <button
            type="button"
            onclick={() => void handleNavigateBack()}
            data-testid="code-session-back-breadcrumb"
            class="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-[12px] font-medium text-base-content/65 transition-colors hover:bg-base-200/80 hover:text-base-content focus-visible:outline-2 focus-visible:outline-primary"
            title="Back to {uiStore.returnContext.label}"
            aria-label="Back to {uiStore.returnContext.label}"
          >
            <ArrowLeft class="h-3.5 w-3.5 shrink-0" />
            <span class="max-w-[10rem] truncate">
              {uiStore.returnContext.kind === 'harnesses'
                ? uiStore.returnContext.label
                : `Back to ${uiStore.returnContext.label}`}
            </span>
          </button>
          <span class="h-3.5 w-px shrink-0 bg-base-content/12" aria-hidden="true"></span>
        {/if}

        <span
          class="max-w-[9rem] shrink-0 truncate text-[13px] font-medium text-base-content/50"
          title={session.externalCwd ?? undefined}
        >
          {projectName}
        </span>
        <span class="shrink-0 text-base-content/25">/</span>

        {#if parentSession}
          <button
            type="button"
            class="titlebar-no-drag inline-flex min-w-0 items-center gap-1 rounded-lg px-1.5 py-0.5 text-[12px] text-base-content/55 hover:bg-base-200/75 hover:text-base-content"
            onclick={() => void openCounterpart(parentSession.id)}
          >
            <span class="max-w-[8rem] truncate">{parentSession.title}</span>
            <ChevronRight class="h-3 w-3 shrink-0" />
          </button>
        {/if}

        {#if editingTitle}
          <form
            class="flex min-w-0 items-center gap-1"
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
            title="Click to rename Agent"
          >
            <span class="truncate text-[14px] font-semibold tracking-tight text-base-content">
              {session.title}
            </span>
            <Pencil
              class="h-3 w-3 shrink-0 text-base-content/40 opacity-0 transition-opacity group-hover:opacity-100"
            />
          </button>
        {/if}

        {#if session.runtimeState === 'running' || session.runtimeState === 'waiting_approval'}
          <WorkingIndicator
            status={sessionWorkingStatus}
            variant="inline"
            size="xs"
            showChecklistProgress={true}
            showElapsed={true}
            announce={true}
            class="max-w-[260px] shrink"
          />
        {:else if isArchived}
          <Badge tone="neutral">Archived</Badge>
        {/if}

        <div class="relative ml-auto flex shrink-0 items-center gap-1.5">
          {#if canPlanBuild}
            <div class="relative">
              <Button
                variant="primary"
                size="sm"
                aria-label="Build {session.title}"
                data-testid="plan-build-canvas"
                onclick={() => (planBuildOpen = !planBuildOpen)}
              >
                Build
              </Button>
              <PlanBuildPopover
                {session}
                open={planBuildOpen}
                onClose={() => (planBuildOpen = false)}
                onStarted={(sessionId) => {
                  planBuildOpen = false;
                  if (sessionId !== session.id) {
                    void openCounterpart(sessionId);
                  }
                }}
              />
            </div>
          {/if}
          <button
            bind:this={sessionMenuTriggerEl}
            type="button"
            onclick={() => (sessionMenuOpen = !sessionMenuOpen)}
            class="flex h-7 w-7 items-center justify-center rounded-lg text-base-content/50 transition-colors hover:bg-base-200 hover:text-base-content"
            title="Agent actions"
            aria-label="Agent actions"
            aria-haspopup="menu"
            aria-expanded={sessionMenuOpen}
          >
            <MoreHorizontal class="h-3.5 w-3.5" />
          </button>

          {#if sessionMenuOpen}
            <div
              bind:this={sessionMenuPanelEl}
              role="menu"
              class="floating-panel absolute top-full right-0 z-40 mt-1.5 min-w-44 w-max overflow-hidden rounded-xl border border-base-content/10 bg-base-200 py-1 shadow-lg"
            >
              {#if !isArchived}
                <button
                  type="button"
                  role="menuitem"
                  disabled={archiving}
                  title={isRunning
                    ? 'Stop active run and archive this Agent'
                    : 'Archive this Agent'}
                  onclick={() => {
                    closeSessionMenu(false);
                    void handleArchive(false);
                  }}
                  class="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[12px] text-base-content/80 transition-colors hover:bg-base-300/70 disabled:opacity-40"
                >
                  <Archive class="h-3.5 w-3.5 shrink-0" />
                  <span>{isRunning ? 'Archive (stops active run)' : 'Archive'}</span>
                </button>
              {/if}
              <button
                type="button"
                role="menuitem"
                disabled={deleting || isRunning}
                onclick={() => {
                  closeSessionMenu(false);
                  void handleDelete(false);
                }}
                class="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[12px] text-error/85 transition-colors hover:bg-error/10 disabled:opacity-40"
              >
                <Trash2 class="h-3.5 w-3.5 shrink-0" />
                Delete
              </button>
            </div>
          {/if}
        </div>
      </div>
    </div>
    {#if !embeddedInTabBar}
      <div class="shrink-0" style:width="var(--top-right-chrome, 8rem)"></div>
    {/if}
  </header>

  <!-- Transcript Timeline -->
  <div
    bind:this={scrollContainer}
    onscroll={handleScroll}
    class="min-h-0 flex-1 overflow-y-auto px-4 pt-3 pb-6 sm:px-6"
  >
    <div class="mx-auto max-w-[760px] space-y-5">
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
          No messages in this Agent yet.
        </div>
      {:else}
        {#each messages as msg (msg.id)}
          {@const handoffs = handoffBlocksFor(msg)}
          {@const drawerBlocks = drawerBlocksFor(msg)}
          {@const parsedWake = parseAgentWakeMessage(
            msg,
            (id) => codeSessionsStore.getSession(id)?.title,
          )}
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

            {#if msg.counterpartCodeSessionId}
              {@const jumpId = counterpartJumpTarget(msg, session.id)}
              {@const counterpart = jumpId ? codeSessionsStore.getSession(jumpId) : null}
              <div class="flex items-center gap-2 py-1">
                <div class="h-px flex-1 bg-base-content/8"></div>
                <button
                  type="button"
                  class="max-w-[80%] truncate rounded-full px-2.5 py-0.5 text-[11px] text-base-content/55 ring-1 ring-base-content/8 hover:text-base-content"
                  onclick={() => jumpId && void openCounterpart(jumpId)}
                >
                  {counterpartRowLabel(msg, session.id, counterpart?.title ?? null)}
                  {msg.contentMd ? ` · ${msg.contentMd}` : ''}
                </button>
                <div class="h-px flex-1 bg-base-content/8"></div>
              </div>
            {:else if msg.authorKind === 'human' || msg.authorKind === 'bot'}
              {@const steerBot = msg.authorKind === 'bot' ? findBot(msg.authorId) : null}
              <div class="flex flex-col items-end pt-1">
                {#if msg.contentMd.trim().length > 0 || msg.authorKind === 'bot'}
                  <div
                    class="human-bubble max-w-[82%] rounded-2xl px-4 py-2.5 text-[14px] leading-relaxed text-base-content select-text"
                  >
                    {#if msg.authorKind === 'bot'}
                      <div class="mb-1 text-[10.5px] font-medium text-primary/80">
                        {steerBot ? `@${steerBot.slug} prompt` : 'Bot prompt'}
                      </div>
                    {/if}
                    {#if msg.contentMd.trim().length > 0}
                      <MarkdownContent content={msg.contentMd} />
                    {/if}
                  </div>
                {/if}
                <MessageAttachments attachments={msg.attachments ?? []} />
                <span class="font-mono-tabular mt-1 px-1 text-[10px] text-base-content/35">
                  {formatTime(msg.createdAt)}
                </span>
              </div>
            {:else if msg.authorKind === 'bot_reply'}
              {@const replyBot = findBot(msg.authorId)}
              <div
                class="flex items-start gap-3.5 select-text"
                data-testid="code-session-bot-reply"
              >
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
                    <span class="text-[13px] font-semibold text-base-content">
                      {replyBot?.name ?? 'Bot'}
                    </span>
                    {#if replyBot}
                      <span class="font-mono-tabular text-[11px] text-base-content/45">
                        @{replyBot.slug}
                      </span>
                    {/if}
                    <span class="font-mono-tabular text-[11px] text-base-content/32">
                      {formatTime(msg.createdAt)}
                    </span>
                    {#if msg.status === 'streaming'}
                      {@const msgStatus = deriveTurnWorkingStatus({
                        blocks: drawerBlocks,
                        contentMd: msg.contentMd,
                        status: msg.status,
                        startedAt: msg.createdAt,
                      })}
                      <WorkingIndicator status={msgStatus} variant="dot" size="xs" />
                    {/if}
                  </div>

                  <TurnTimeline
                    blocks={drawerBlocks}
                    contentMd={msg.contentMd}
                    status={msg.status}
                    startedAt={msg.createdAt}
                    resetKey={`${msg.id}:${msg.turnId ?? ''}`}
                  />
                </div>
              </div>
            {:else if parsedWake}
              <AgentWakeCard
                wake={parsedWake}
                createdAt={msg.createdAt}
                onOpenAgent={(id) => void openCounterpart(id)}
              />
            {:else if msg.authorKind === 'system'}
              {#if msg.contentMd.trim().length > 0}
                <div
                  class="rounded-2xl border border-base-content/8 bg-base-200/50 px-3.5 py-2.5 text-[12.5px] text-base-content/72 select-text"
                >
                  <div
                    class="mb-1 flex items-center justify-between gap-2 text-[11px] font-medium text-base-content/50 select-none"
                  >
                    <span>System notice</span>
                    <span class="font-mono-tabular text-[10.5px] text-base-content/38">
                      {formatTime(msg.createdAt)}
                    </span>
                  </div>
                  <div
                    class="[&>div]:space-y-1.5 [&>div]:text-[12.5px] [&>div]:leading-[1.52] [&>div]:text-base-content/72"
                  >
                    <MarkdownContent content={msg.contentMd} />
                  </div>
                </div>
              {/if}
            {:else if msg.contentMd || drawerBlocks.length > 0 || msg.status === 'streaming' || msg.status === 'failed' || msg.status === 'interrupted'}
              <div class="min-w-0 select-text">
                <div class="flex flex-wrap items-center gap-2 select-none">
                  <span
                    class="inline-flex items-center gap-1.5 text-[13px] font-semibold text-base-content"
                  >
                    <ModelIcon
                      modelId={session.model}
                      modelName={modelLabel}
                      driverId={activeProfile?.driverId}
                      profileName={activeProfile?.name}
                      class="h-3.5 w-3.5"
                    />
                    {modelLabel ?? activeProfile?.name ?? 'Provider'}
                  </span>
                  <span class="font-mono-tabular text-[11px] text-base-content/32">
                    {formatTime(msg.createdAt)}
                  </span>
                  {#if msg.status === 'streaming'}
                    {@const msgStatus = deriveTurnWorkingStatus({
                      blocks: drawerBlocks,
                      contentMd: msg.contentMd,
                      status: msg.status,
                      checklist: session.checklist,
                      pendingApprovalCount: pendingApprovals.length,
                      startedAt:
                        activeStreaming?.messageId === msg.id
                          ? (activeStreaming.startedAt ?? msg.createdAt)
                          : msg.createdAt,
                    })}
                    <WorkingIndicator status={msgStatus} variant="dot" size="xs" />
                  {/if}
                </div>

                <TurnTimeline
                  blocks={drawerBlocks}
                  contentMd={msg.contentMd}
                  status={msg.status}
                  checklist={msg.status === 'streaming' ? session.checklist : null}
                  pendingApprovalCount={msg.status === 'streaming' ? pendingApprovals.length : 0}
                  startedAt={activeStreaming?.messageId === msg.id
                    ? (activeStreaming.startedAt ?? msg.createdAt)
                    : msg.createdAt}
                  resetKey={`${msg.id}:${msg.turnId ?? ''}`}
                />
              </div>
            {/if}
          </article>
        {/each}

        {#if showStreamingBubble && activeStreaming}
          <article class="min-w-0 select-text">
            <div class="flex items-center gap-2 select-none">
              <span
                class="inline-flex items-center gap-1.5 text-[13px] font-semibold text-base-content"
              >
                <ModelIcon
                  modelId={session.model}
                  modelName={modelLabel}
                  driverId={activeProfile?.driverId}
                  profileName={activeProfile?.name}
                  class="h-3.5 w-3.5"
                />
                {modelLabel ?? activeProfile?.name ?? 'Provider'}
              </span>
              <WorkingIndicator status={sessionWorkingStatus} variant="dot" size="xs" />
            </div>
            <TurnTimeline
              blocks={activeStreaming.blocks}
              contentMd={activeStreaming.contentMd}
              status="streaming"
              checklist={session.checklist}
              pendingApprovalCount={pendingApprovals.length}
              startedAt={activeStreaming.startedAt ?? null}
              resetKey={`${activeStreaming.messageId}:${activeStreaming.turnId}`}
            />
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
            <div class="text-[13px] font-semibold text-base-content">This Agent is archived</div>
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
        <ChecklistStrip
          checklist={session.checklist}
          {isRunning}
          showActorAttribution={false}
          resetKey={session.id}
          onDismiss={() => codeSessionsStore.dismissChecklist(session.id)}
        />

        <Composer
          bind:this={composerRef}
          bind:value={composerText}
          skills={availableSkills}
          mentionBots={workspaceStore.bots}
          {promptHistory}
          resetKey={session.id}
          placeholder={isRunning
            ? 'Turn is running — stop or wait to send another prompt...'
            : workspaceStore.bots.length > 0
              ? 'Ask for a change, or @bot to consult a Bot…'
              : 'Ask for a change…'}
          ariaLabel="Prompt Agent"
          showMentionTrigger={workspaceStore.bots.length > 0}
          mentionTriggerTitle="Consult a Bot (@)"
          attachmentsEnabled={!isArchived}
          onAttachFiles={(files) => void uploadComposerFiles(files)}
          onSend={() => void handleSend()}
        >
          {#snippet attachmentStrip()}
            <ComposerAttachmentStrip
              chips={attachmentChips}
              error={attachmentError}
              onRetry={(id) => void retryComposerAttachment(id)}
              onDismiss={(id) => void dismissComposerAttachment(id)}
              onDismissError={() => (attachmentError = null)}
            />
          {/snippet}

          {#snippet toolbarLeft()}
            {#if primaryMount}
              <span
                class="font-mono-tabular inline-flex min-w-0 max-w-[200px] items-center gap-1 text-[11px] text-base-content/45"
                title={primaryMount.worktree.branch ?? 'HEAD'}
              >
                <GitBranch class="h-3 w-3 shrink-0" />
                <span class="truncate">{primaryMount.worktree.branch ?? 'HEAD'}</span>
              </span>
            {/if}
            {#if session.mounts.length > 1}
              <span class="font-mono-tabular shrink-0 text-[11px] text-base-content/45 opacity-75">
                +{session.mounts.length - 1}
              </span>
            {/if}

            <div
              class="inline-flex shrink-0 items-center rounded-full border border-base-content/8 bg-base-100/70 p-0.5 text-[10.5px]"
              role="group"
              aria-label="Autonomy Policy"
              title="Supervised asks Approval for shell commands. Approve Always remembers matching actions for this Agent. Auto allows shell, commit, and non-default push inside the Worktree"
            >
              <button
                type="button"
                disabled={updatingSetting}
                onclick={() => setAutonomyPolicy('code_default')}
                aria-pressed={session.autonomyPolicy === 'code_default'}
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
                aria-pressed={session.autonomyPolicy === 'code_loose'}
                class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium transition-colors {session.autonomyPolicy ===
                'code_loose'
                  ? 'bg-warning/20 text-warning'
                  : 'text-base-content/50 hover:text-base-content'}"
              >
                <Shield class="h-2.5 w-2.5" />
                Auto
              </button>
            </div>

            {#if session.codeMode !== 'unsupported'}
              <button
                type="button"
                disabled={updatingSetting}
                onclick={toggleCodeMode}
                aria-pressed={session.codeMode === 'on'}
                class="inline-flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-0.5 text-[10.5px] font-medium transition-colors {session.codeMode ===
                'on'
                  ? 'border-primary/35 bg-primary/15 text-primary'
                  : 'border-base-content/8 bg-base-100/70 text-base-content/55 hover:text-base-content'}"
                title="Toggle provider Code Mode"
              >
                <Code2 class="h-3 w-3" />
                Code Mode
              </button>
            {/if}
          {/snippet}

          {#snippet toolbarRight()}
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
              disabled={!canSendComposerPayload(composerText, attachmentChips) ||
                sending ||
                isRunning}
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
          {/snippet}
        </Composer>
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
            {dirtyDialog.action === 'delete' ? 'Deleting' : 'Archiving'} this Agent will remove the following
            managed Worktrees with uncommitted or untracked changes. Local branches and pull requests
            are preserved.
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
