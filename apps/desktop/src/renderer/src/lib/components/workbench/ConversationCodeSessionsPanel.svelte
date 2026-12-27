<script lang="ts">
  import type { Bot, CodeSessionSummary, Conversation, DirtyWorktreeInfo } from '@singularity/contracts';
  import {
    AlertTriangle,
    Archive,
    ArrowLeft,
    Check,
    ChevronDown,
    ChevronRight,
    Code2,
    GitBranch,
    GitMerge,
    GitPullRequest,
    GitPullRequestClosed,
    GitPullRequestDraft,
    ListChecks,
    Square,
    Unlink,
    X,
  } from '@lucide/svelte';
  import {
    formatChecklistProgressLine,
    projectChatCodeSessions,
    projectTreeChildCodeSessions,
    type ChatCodeSessionAttentionState,
    type ChatCodeSessionChildViewModel,
    type ChatCodeSessionRowViewModel,
  } from '$lib/chat-code-sessions';
  import { hasLiveDescendantTurn } from '$lib/code-session-tree';
  import {
    formatPrExtraCount,
    getPullRequestGlanceColorClass,
    getPullRequestGlanceIconKey,
    getPullRequestGlanceLabel,
  } from '$lib/pull-request-glance';
  import {
    buildReturnContextForConversation,
    standaloneTreeContextKey,
  } from '$lib/workbench-state';
  import { approvalsStore } from '$lib/stores/approvals.svelte';
  import { extractDirtyWorktrees } from '$lib/stores/code-session-events';
  import { codeSessionsStore } from '$lib/stores/code-sessions.svelte';
  import { conversationsStore } from '$lib/stores/conversations.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import BotAvatar from '$lib/components/ui/BotAvatar.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import WorkingIndicator from '$lib/components/ui/WorkingIndicator.svelte';
  import { deriveCodeSessionWorkingStatus } from '$lib/working-status';

  interface Props {
    conversation: Conversation | null;
    standaloneRoot?: CodeSessionSummary | null;
    bot?: Bot | null;
    parentConversationKind?: Conversation['kind'] | null;
    compactSheet?: boolean;
    onNavigate?: () => void;
    onBackToThread?: () => void;
  }

  let {
    conversation,
    standaloneRoot = null,
    bot = null,
    parentConversationKind = null,
    compactSheet = false,
    onNavigate,
    onBackToThread,
  }: Props = $props();

  let showArchived = $state(false);
  let expandedChildrenBySession = $state<Record<string, boolean>>({});
  let busyActionBySession = $state<Record<string, 'stop' | 'unlink' | 'archive'>>({});
  let stoppingChildren = $state(false);
  let combiningPr = $state(false);
  let actionError = $state<string | null>(null);
  let dirtyArchiveConfirm = $state<{
    sessionId: string;
    title: string;
    worktrees: DirtyWorktreeInfo[];
  } | null>(null);
  let lastScopeKey = '';

  let isStandaloneTreeMode = $derived(Boolean(standaloneRoot));
  let conversationKind = $derived<Conversation['kind']>(
    conversation?.kind ?? (bot ? 'direct_chat' : 'channel'),
  );
  let effectiveDirectBotId = $derived(
    isStandaloneTreeMode
      ? null
      : conversationKind === 'direct_chat'
        ? (bot?.id ?? conversation?.defaultResponderBotId ?? null)
        : conversationKind === 'thread' && parentConversationKind === 'direct_chat'
          ? (bot?.id ?? null)
          : null,
  );
  let effectiveBot = $derived(
    isStandaloneTreeMode
      ? null
      : (bot ??
          (effectiveDirectBotId
            ? (workspaceStore.bots.find((b) => b.id === effectiveDirectBotId) ?? null)
            : null)),
  );
  let parentConversation = $derived(
    conversation?.parentConversationId
      ? (conversationsStore.findById(conversation.parentConversationId) ?? null)
      : null,
  );

  let projection = $derived(
    standaloneRoot
      ? projectTreeChildCodeSessions({
          rootCodeSessionId: standaloneRoot.id,
          sessions: codeSessionsStore.sessions,
          approvals: approvalsStore.approvals,
          approvalsHydrated: approvalsStore.hydrated,
        })
      : projectChatCodeSessions({
          conversationId: conversation?.id ?? '',
          conversationKind,
          parentConversationKind: parentConversationKind ?? parentConversation?.kind ?? null,
          directChatBotId: effectiveDirectBotId,
          sessions: codeSessionsStore.sessions,
          approvals: approvalsStore.approvals,
          approvalsHydrated: approvalsStore.hydrated,
        }),
  );

  let showStopChildren = $derived(
    standaloneRoot ? hasLiveDescendantTurn(codeSessionsStore.sessions, standaloneRoot.id) : false,
  );
  let referencedSessionIds = $derived(
    isStandaloneTreeMode ? [] : uiStore.getReferencedCodeSessionIds(conversation?.id),
  );
  let referencedSet = $derived(new Set(referencedSessionIds));
  let openTabSet = $derived(
    new Set(
      standaloneRoot
        ? uiStore.getOpenCodeSessionTabs(standaloneTreeContextKey(standaloneRoot.id))
        : conversation?.id
          ? uiStore.getOpenCodeSessionTabs(conversation.id)
          : [],
    ),
  );
  let atReferenceLimit = $derived(referencedSessionIds.length >= 10);
  let botsById = $derived(new Map(workspaceStore.bots.map((b) => [b.id, b])));
  let projectsById = $derived(new Map(codeSessionsStore.projects.map((p) => [p.id, p])));

  let scopeHeading = $derived.by(() => {
    if (standaloneRoot) {
      return standaloneRoot.title;
    }
    if (conversationKind === 'direct_chat' && effectiveBot) {
      return `@${effectiveBot.slug}`;
    }
    if (conversationKind === 'channel' && conversation) {
      return `#${conversation.title}`;
    }
    if (conversationKind === 'thread') {
      return 'Thread';
    }
    return null;
  });

  let returnContext = $derived(
    isStandaloneTreeMode
      ? null
      : buildReturnContextForConversation({
          conversation,
          bot: effectiveBot,
          parentConversation,
        }),
  );

  $effect(() => {
    const key = standaloneRoot
      ? `tree:${standaloneRoot.id}`
      : `${conversation?.id ?? ''}:${effectiveDirectBotId ?? ''}`;
    if (key !== lastScopeKey) {
      lastScopeKey = key;
      showArchived = false;
      expandedChildrenBySession = {};
      actionError = null;
      dirtyArchiveConfirm = null;
    }
  });

  function statusTextClass(attentionState: ChatCodeSessionAttentionState): string {
    if (attentionState === 'waiting_approval') return 'text-warning';
    if (attentionState === 'running') return 'text-primary';
    if (attentionState === 'failed' || attentionState === 'interrupted') return 'text-error';
    return 'text-base-content/45';
  }

  function workingStatusForSession(
    session: ChatCodeSessionRowViewModel['session'],
    pendingApprovalCount: number,
  ) {
    return deriveCodeSessionWorkingStatus({
      session,
      streaming: codeSessionsStore.streamingBySession[session.id] ?? null,
      messages: codeSessionsStore.messagesBySession[session.id],
      pendingApprovalCount,
    });
  }

  function isChildrenExpanded(row: ChatCodeSessionRowViewModel): boolean {
    const override = expandedChildrenBySession[row.session.id];
    return override !== undefined ? override : row.childrenExpandedByDefault;
  }

  function toggleChildren(row: ChatCodeSessionRowViewModel): void {
    const current = isChildrenExpanded(row);
    expandedChildrenBySession = {
      ...expandedChildrenBySession,
      [row.session.id]: !current,
    };
  }

  function openSessionCanvas(sessionId: string, projectId: string | null): void {
    if (standaloneRoot) {
      uiStore.openStandaloneTreeTab(standaloneRoot.id, sessionId, projectId, {
        keepInspectorOnSessions: !compactSheet,
      });
    } else if (conversation && conversation.kind !== 'thread') {
      uiStore.openCodeSessionTab(sessionId, {
        conversationId: conversation.id,
        botId: effectiveDirectBotId,
        projectId,
        keepInspectorOnSessions: !compactSheet,
      });
    } else {
      uiStore.selectCodeSession(sessionId, projectId, { returnContext });
    }
    void codeSessionsStore.openSession(sessionId).catch(() => {});
    onNavigate?.();
  }

  async function handleStopChildren(): Promise<void> {
    if (!standaloneRoot || stoppingChildren) return;
    stoppingChildren = true;
    actionError = null;
    try {
      await codeSessionsStore.stopChildren(standaloneRoot.id);
    } catch (err) {
      actionError = err instanceof Error ? err.message : 'Failed to stop child Agents';
    } finally {
      stoppingChildren = false;
    }
  }

  async function handleCombinePr(): Promise<void> {
    if (!standaloneRoot || combiningPr || projection.activeRows.length === 0) return;
    combiningPr = true;
    actionError = null;
    try {
      await codeSessionsStore.combinePullRequest(standaloneRoot.id, {
        childSessionIds: projection.activeRows.map((row) => row.session.id),
      });
    } catch (err) {
      actionError = err instanceof Error ? err.message : 'Failed to combine Pull Requests';
    } finally {
      combiningPr = false;
    }
  }

  function handleReference(sessionId: string): void {
    if (!conversation?.id || referencedSet.has(sessionId) || atReferenceLimit) return;
    uiStore.addReferencedCodeSession(conversation.id, sessionId);
  }

  async function handleStop(sessionId: string): Promise<void> {
    if (busyActionBySession[sessionId]) return;
    busyActionBySession = { ...busyActionBySession, [sessionId]: 'stop' };
    actionError = null;
    try {
      await codeSessionsStore.stopSession(sessionId);
    } catch (err) {
      actionError =
        err instanceof Error ? err.message : 'Failed to stop Code Session. Please try again.';
    } finally {
      const next = { ...busyActionBySession };
      delete next[sessionId];
      busyActionBySession = next;
    }
  }

  async function handleUnlink(sessionId: string): Promise<void> {
    if (busyActionBySession[sessionId]) return;
    busyActionBySession = { ...busyActionBySession, [sessionId]: 'unlink' };
    actionError = null;
    try {
      await codeSessionsStore.unlinkFromConversation(sessionId);
    } catch (err) {
      actionError =
        err instanceof Error
          ? err.message
          : 'Failed to unlink Code Session from chat. Please try again.';
    } finally {
      const next = { ...busyActionBySession };
      delete next[sessionId];
      busyActionBySession = next;
    }
  }

  async function handleArchive(sessionId: string, title: string, forceDirty = false): Promise<void> {
    if (busyActionBySession[sessionId]) return;
    busyActionBySession = { ...busyActionBySession, [sessionId]: 'archive' };
    actionError = null;
    try {
      await codeSessionsStore.archiveSession(sessionId, forceDirty);
      if (dirtyArchiveConfirm?.sessionId === sessionId) {
        dirtyArchiveConfirm = null;
      }
    } catch (err) {
      const dirty = extractDirtyWorktrees(err);
      if (dirty) {
        dirtyArchiveConfirm = { sessionId, title, worktrees: dirty };
      } else {
        actionError =
          err instanceof Error
            ? err.message
            : 'Failed to archive Code Session. Please try again.';
      }
    } finally {
      const next = { ...busyActionBySession };
      delete next[sessionId];
      busyActionBySession = next;
    }
  }
</script>

{#snippet childRowItem(child: ChatCodeSessionChildViewModel)}
  {@const childPr = child.primaryPullRequest}
  {@const childPrIcon = childPr ? getPullRequestGlanceIconKey(childPr.glance) : null}
  {@const childPrColor = childPr ? getPullRequestGlanceColorClass(childPr.glance) : ''}
  {@const childChecklist = formatChecklistProgressLine(child.checklistProgress)}
  {@const childWorking = workingStatusForSession(child.session, child.pendingApprovalCount)}
  <button
    type="button"
    onclick={() => openSessionCanvas(child.session.id, child.primaryProjectId)}
    data-testid="conversation-code-session-child"
    data-session-id={child.session.id}
    style:padding-left="{8 + Math.max(0, child.depth - 1) * 10}px"
    class="flex w-full items-center justify-between gap-2 rounded-lg py-1.5 pr-2 text-left transition-colors hover:bg-base-300/55 {compactSheet
      ? 'min-h-[44px]'
      : ''}"
  >
    <span class="flex min-w-0 items-center gap-1.5">
      <WorkingIndicator status={childWorking} variant="dot" size="xs" />
      <span class="min-w-0">
        <span class="block truncate text-[11.5px] font-medium text-base-content/85">
          {child.session.title}
        </span>
        {#if childWorking.isActive}
          <span class="block truncate text-[10px] text-base-content/55">
            {childWorking.label}
          </span>
        {:else if childChecklist}
          <span class="font-mono-tabular block truncate text-[10px] text-base-content/45">
            {childChecklist}
          </span>
        {/if}
      </span>
    </span>
    <span class="flex shrink-0 items-center gap-1.5">
      {#if child.pendingApprovalCount > 0}
        <span
          class="font-mono-tabular inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-warning/18 px-1 text-[9.5px] font-semibold text-warning"
        >
          {child.pendingApprovalCount}
        </span>
      {/if}
      {#if childPr && childPrIcon}
        <span class="font-mono-tabular inline-flex items-center gap-0.5 text-[10px] {childPrColor}">
          {#if childPrIcon === 'draft'}
            <GitPullRequestDraft class="h-3 w-3 shrink-0" aria-hidden="true" />
          {:else if childPrIcon === 'merged'}
            <GitMerge class="h-3 w-3 shrink-0" aria-hidden="true" />
          {:else if childPrIcon === 'closed'}
            <GitPullRequestClosed class="h-3 w-3 shrink-0" aria-hidden="true" />
          {:else}
            <GitPullRequest class="h-3 w-3 shrink-0" aria-hidden="true" />
          {/if}
          <span>#{childPr.number}</span>
        </span>
      {:else if child.primaryBranch}
        <span class="font-mono-tabular max-w-[90px] truncate text-[10px] text-base-content/40">
          {child.primaryBranch}
        </span>
      {/if}
    </span>
  </button>
{/snippet}

{#snippet sessionCard(row: ChatCodeSessionRowViewModel, isArchived: boolean)}
  {@const session = row.session}
  {@const primaryPr = row.primaryPullRequest}
  {@const prIconKey = primaryPr ? getPullRequestGlanceIconKey(primaryPr.glance) : null}
  {@const prColor = primaryPr ? getPullRequestGlanceColorClass(primaryPr.glance) : ''}
  {@const prLabel = primaryPr ? getPullRequestGlanceLabel(primaryPr.glance) : null}
  {@const extraPrCount = primaryPr ? formatPrExtraCount(row.totalPullRequestCount) : null}
  {@const checklistLine = formatChecklistProgressLine(row.checklistProgress)}
  {@const linkedBot =
    row.showBotAttribution && session.linkedBotId
      ? (botsById.get(session.linkedBotId) ?? null)
      : null}
  {@const alreadyReferenced = referencedSet.has(session.id)}
  {@const refDisabled = alreadyReferenced || atReferenceLimit || !conversation?.id}
  {@const refTooltip = alreadyReferenced
    ? 'Already referenced in composer'
    : atReferenceLimit
      ? 'Maximum 10 Agent References per message'
      : 'Reference in composer'}
  {@const busyAction = busyActionBySession[session.id]}
  {@const fallbackProjectName =
    row.primaryProjectId ? (projectsById.get(row.primaryProjectId)?.name ?? null) : null}
  {@const branchLabel =
    session.mounts.length > 0
      ? (row.primaryBranch ?? row.primaryProjectName ?? fallbackProjectName ?? 'HEAD')
      : 'Fresh context'}
  {@const canUnlink =
    !isStandaloneTreeMode &&
    conversationKind !== 'direct_chat' &&
    session.linkedConversationId !== null}
  {@const canArchive =
    !isArchived && !row.canStop && (isStandaloneTreeMode || conversationKind === 'direct_chat')}
  {@const childrenOpen = row.childRows.length > 0 && isChildrenExpanded(row)}
  {@const isActiveTab =
    uiStore.activeView === 'code_session' && uiStore.selectedCodeSessionId === session.id}
  {@const isOpenInStrip = openTabSet.has(session.id)}
  {@const rowWorking = workingStatusForSession(session, row.pendingApprovalCount)}

  <div
    class="group relative rounded-xl border transition-colors {isActiveTab
      ? 'border-primary/40 bg-primary/6'
      : 'border-base-content/7 bg-base-100/75 hover:border-base-content/14 hover:bg-base-100'}"
    data-testid="conversation-code-session-card"
    data-session-id={session.id}
  >
    <button
      type="button"
      onclick={() => openSessionCanvas(session.id, row.primaryProjectId)}
      class="block w-full rounded-xl px-3 py-2.5 text-left focus-visible:ring-1 focus-visible:ring-primary/50 focus-visible:outline-none {compactSheet
        ? 'min-h-[44px]'
        : ''}"
    >
      <!-- Line 1: status dot + title + Primary Pull Request glance -->
      <div class="flex items-center justify-between gap-2">
        <span class="flex min-w-0 items-center gap-2">
          <WorkingIndicator status={rowWorking} variant="dot" size="xs" />
          <span
            class="truncate text-[12.5px] font-medium {isArchived
              ? 'text-base-content/55'
              : 'text-base-content'}"
          >
            {session.title}
          </span>
          {#if isOpenInStrip && !isActiveTab}
            <span
              class="shrink-0 rounded-md bg-base-300/80 px-1.5 py-0.5 text-[9.5px] font-medium text-base-content/55"
            >
              Tab
            </span>
          {/if}
        </span>

        {#if primaryPr && prIconKey && prLabel}
          <span
            class="font-mono-tabular inline-flex shrink-0 items-center gap-0.5 text-[10.5px] leading-none {prColor}"
            title="Pull Request #{primaryPr.number}: {prLabel} — {primaryPr.title}"
          >
            {#if prIconKey === 'draft'}
              <GitPullRequestDraft class="h-3 w-3 shrink-0" aria-hidden="true" />
            {:else if prIconKey === 'merged'}
              <GitMerge class="h-3 w-3 shrink-0" aria-hidden="true" />
            {:else if prIconKey === 'closed'}
              <GitPullRequestClosed class="h-3 w-3 shrink-0" aria-hidden="true" />
            {:else}
              <GitPullRequest class="h-3 w-3 shrink-0" aria-hidden="true" />
            {/if}
            <span>#{primaryPr.number}</span>
            {#if extraPrCount}
              <span class="text-[9.5px] text-base-content/45">{extraPrCount}</span>
            {/if}
          </span>
        {/if}
      </div>

      <!-- Line 2: Live Checklist progress line -->
      {#if checklistLine}
        <div
          class="mt-1 flex items-center gap-1.5 pl-3.5 text-[11px] leading-snug text-base-content/65"
          data-testid="session-checklist-progress"
        >
          <ListChecks class="h-3 w-3 shrink-0 text-primary/75" aria-hidden="true" />
          <span class="font-mono-tabular truncate">{checklistLine}</span>
        </div>
      {/if}

      <!-- Line 3: branch + status + Bot attribution -->
      {#if branchLabel || (!isArchived && row.statusLabel) || linkedBot}
        <div
          class="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 pl-3.5 text-[11px] leading-tight text-base-content/50"
        >
          {#if branchLabel}
            <span class="font-mono-tabular inline-flex max-w-[168px] min-w-0 items-center gap-1 truncate">
              <GitBranch class="h-2.5 w-2.5 shrink-0 opacity-75" aria-hidden="true" />
              <span class="truncate">{branchLabel}</span>
              {#if row.extraMountCount > 0}
                <span class="shrink-0 text-[10px] text-base-content/40">
                  +{row.extraMountCount}
                </span>
              {/if}
            </span>
          {/if}

          {#if !isArchived && row.attentionState === 'running'}
            {#if branchLabel}
              <span class="text-base-content/25" aria-hidden="true">·</span>
            {/if}
            <WorkingIndicator
              status={rowWorking}
              variant="inline"
              size="xs"
              class="max-w-[168px] shrink"
            />
          {:else if !isArchived && row.statusLabel && row.attentionState !== 'waiting_approval'}
            {#if branchLabel}
              <span class="text-base-content/25" aria-hidden="true">·</span>
            {/if}
            <span class="shrink-0 font-medium {statusTextClass(row.attentionState)}">
              {row.statusLabel}
            </span>
          {/if}

          {#if linkedBot}
            {#if branchLabel || (!isArchived && row.statusLabel && row.attentionState !== 'waiting_approval')}
              <span class="text-base-content/25" aria-hidden="true">·</span>
            {/if}
            <span class="inline-flex min-w-0 items-center gap-1 text-base-content/60">
              <BotAvatar
                avatar={linkedBot.avatar}
                name={linkedBot.name}
                seed={linkedBot.id}
                size="xs"
                showStatusBadge={false}
                class="!h-3.5 !w-3.5"
              />
              <span class="font-mono-tabular truncate text-[10.5px]">@{linkedBot.slug}</span>
            </span>
          {/if}
        </div>
      {/if}

      <!-- Line 4: Pending Approval badge -->
      {#if !isArchived && row.pendingApprovalCount > 0}
        <div class="mt-1.5 pl-3.5">
          <span
            class="font-mono-tabular inline-flex items-center gap-1 rounded-full border border-warning/30 bg-warning/14 px-2 py-0.5 text-[10px] font-semibold text-warning"
          >
            <AlertTriangle class="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
            {row.pendingApprovalCount} Approval{row.pendingApprovalCount === 1 ? '' : 's'}
          </span>
        </div>
      {/if}
    </button>

    <!-- Hover / touch triage actions -->
    {#if (!isArchived && !isStandaloneTreeMode && Boolean(conversation?.id)) || row.canStop || canUnlink || canArchive}
      <div
        class="panel-session-actions pointer-events-none absolute top-2 right-2 flex items-center gap-0.5 rounded-lg border border-base-content/8 bg-base-200/95 p-0.5 opacity-0 shadow-xs backdrop-blur-sm transition-opacity group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 {compactSheet
          ? 'is-compact-sheet'
          : ''}"
      >
        {#if !isArchived && !isStandaloneTreeMode && conversation?.id}
          <button
            type="button"
            disabled={refDisabled}
            onclick={() => handleReference(session.id)}
            title={refTooltip}
            aria-label={refTooltip}
            class="panel-session-action-btn flex h-6 items-center justify-center gap-1 rounded-md px-1.5 text-[10.5px] font-medium transition-colors disabled:opacity-45 {alreadyReferenced
              ? 'text-primary'
              : 'text-base-content/65 hover:bg-base-300/80 hover:text-base-content'}"
          >
            {#if alreadyReferenced}
              <Check class="h-3 w-3 shrink-0" />
            {:else}
              <Code2 class="h-3 w-3 shrink-0" />
            {/if}
            <span>{alreadyReferenced ? 'Refd' : 'Ref'}</span>
          </button>
        {/if}

        {#if row.canStop}
          <button
            type="button"
            disabled={Boolean(busyAction)}
            onclick={() => void handleStop(session.id)}
            title="Stop Agent"
            aria-label="Stop Agent"
            class="panel-session-action-btn flex h-6 items-center justify-center gap-1 rounded-md px-1.5 text-[10.5px] font-medium text-error/85 transition-colors hover:bg-error/12 hover:text-error disabled:opacity-45"
          >
            {#if busyAction === 'stop'}
              <span class="loading loading-spinner loading-xs"></span>
            {:else}
              <Square class="h-2.5 w-2.5 shrink-0 fill-current" />
            {/if}
            <span class="panel-action-label-compact hidden">Stop</span>
          </button>
        {/if}

        {#if canUnlink}
          <button
            type="button"
            disabled={Boolean(busyAction)}
            onclick={() => void handleUnlink(session.id)}
            title="Unlink from chat"
            aria-label="Unlink from chat"
            class="panel-session-action-btn flex h-6 items-center justify-center gap-1 rounded-md px-1.5 text-[10.5px] font-medium text-base-content/60 transition-colors hover:bg-base-300/80 hover:text-base-content disabled:opacity-45"
          >
            {#if busyAction === 'unlink'}
              <span class="loading loading-spinner loading-xs"></span>
            {:else}
              <Unlink class="h-3 w-3 shrink-0" />
            {/if}
            <span class="panel-action-label-compact hidden">Unlink</span>
          </button>
        {:else if canArchive}
          <button
            type="button"
            disabled={Boolean(busyAction)}
            onclick={() => void handleArchive(session.id, session.title, false)}
            title="Archive Agent"
            aria-label="Archive Agent"
            class="panel-session-action-btn flex h-6 items-center justify-center gap-1 rounded-md px-1.5 text-[10.5px] font-medium text-base-content/60 transition-colors hover:bg-base-300/80 hover:text-base-content disabled:opacity-45"
          >
            {#if busyAction === 'archive'}
              <span class="loading loading-spinner loading-xs"></span>
            {:else}
              <Archive class="h-3 w-3 shrink-0" />
            {/if}
            <span class="panel-action-label-compact hidden">Archive</span>
          </button>
        {/if}
      </div>
    {/if}

    <!-- Expandable Child Code Sessions Sub-List -->
    {#if !isArchived && row.childRows.length > 0}
      <div class="border-t border-base-content/6 px-2.5 py-1.5">
        <button
          type="button"
          onclick={() => toggleChildren(row)}
          aria-expanded={childrenOpen}
          class="flex w-full items-center gap-1 rounded-lg px-1 py-0.5 text-left text-[11px] font-medium text-base-content/55 transition-colors hover:bg-base-300/45 hover:text-base-content {compactSheet
            ? 'min-h-[44px]'
            : ''}"
        >
          {#if childrenOpen}
            <ChevronDown class="h-3 w-3 shrink-0 opacity-75" />
          {:else}
            <ChevronRight class="h-3 w-3 shrink-0 opacity-75" />
          {/if}
          <span class="tabular-nums">
            {row.childRows.length} child{row.childRows.length === 1 ? '' : 'ren'}
          </span>
          {#if row.descendantRunningCount > 0}
            <span class="font-mono-tabular text-[10.5px] text-primary">
              ({row.descendantRunningCount} active)
            </span>
          {/if}
        </button>

        {#if childrenOpen}
          <div class="mt-1 ml-1.5 space-y-0.5 border-l border-base-content/8 pl-1.5">
            {#each row.childRows as child (child.session.id)}
              {@render childRowItem(child)}
            {/each}
          </div>
        {/if}
      </div>
    {/if}
  </div>
{/snippet}

<div class="flex min-h-0 flex-1 flex-col">
  {#if !compactSheet}
    <div class="mb-2.5 flex items-center justify-between gap-2 px-0.5">
      <div class="flex min-w-0 items-center gap-1.5">
        {#if onBackToThread}
          <button
            type="button"
            onclick={onBackToThread}
            class="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-base-content/50 transition-colors hover:bg-base-300/70 hover:text-base-content"
            title="Back to Thread"
            aria-label="Back to Thread"
          >
            <ArrowLeft class="h-3.5 w-3.5" />
          </button>
        {/if}
        <span class="truncate text-[10.5px] font-semibold tracking-wider text-base-content/45 uppercase">
          Agents{scopeHeading ? ` · ${scopeHeading}` : ''}
        </span>
      </div>
      <span class="font-mono-tabular shrink-0 text-[11px] font-medium text-base-content/50">
        {projection.chip.activeCount}
      </span>
    </div>
  {/if}

  {#if standaloneRoot && (projection.activeRows.length > 0 || showStopChildren)}
    <div class="mb-2 flex shrink-0 flex-wrap items-center gap-1.5 {compactSheet ? 'px-3 pt-2' : ''}">
      {#if projection.activeRows.length > 0}
        <button
          type="button"
          disabled={combiningPr}
          onclick={() => void handleCombinePr()}
          class="inline-flex items-center gap-1 rounded-lg border border-base-content/8 bg-base-100/75 px-2 py-1 text-[11px] font-medium text-base-content/70 transition-colors hover:bg-base-300/60 hover:text-base-content disabled:opacity-45"
        >
          <GitPullRequest class="h-3 w-3 shrink-0 opacity-75" />
          <span>{combiningPr ? 'Combining...' : 'Combine PRs'}</span>
        </button>
      {/if}
      {#if showStopChildren}
        <button
          type="button"
          disabled={stoppingChildren}
          onclick={() => void handleStopChildren()}
          class="inline-flex items-center gap-1 rounded-lg border border-error/25 bg-error/10 px-2 py-1 text-[11px] font-medium text-error transition-colors hover:bg-error/15 disabled:opacity-45"
        >
          <Square class="h-2.5 w-2.5 shrink-0 fill-current" />
          <span>{stoppingChildren ? 'Stopping...' : 'Stop children'}</span>
        </button>
      {/if}
    </div>
  {/if}

  {#if actionError}
    <div
      role="alert"
      class="mb-2.5 flex shrink-0 items-start justify-between gap-2 rounded-xl border border-error/25 bg-error/10 px-3 py-2 text-[11.5px] text-error"
    >
      <span class="min-w-0 flex-1">{actionError}</span>
      <button
        type="button"
        onclick={() => (actionError = null)}
        aria-label="Dismiss error"
        class="shrink-0 rounded-md p-0.5 text-error/70 hover:text-error"
      >
        <X class="h-3.5 w-3.5" />
      </button>
    </div>
  {/if}

  {#if dirtyArchiveConfirm}
    <div
      role="alert"
      class="mb-2.5 shrink-0 space-y-2 rounded-xl border border-warning/30 bg-warning/10 p-3 text-[11.5px]"
    >
      <div class="font-medium text-warning">
        Uncommitted changes in "{dirtyArchiveConfirm.title}"
      </div>
      <p class="text-base-content/70">
        Archiving removes its managed Worktree ({dirtyArchiveConfirm.worktrees
          .map((w) => w.summary)
          .join('; ')}).
      </p>
      <div class="flex items-center gap-1.5">
        <Button
          variant="danger"
          size="xs"
          disabled={Boolean(busyActionBySession[dirtyArchiveConfirm.sessionId])}
          onclick={() =>
            dirtyArchiveConfirm &&
            void handleArchive(dirtyArchiveConfirm.sessionId, dirtyArchiveConfirm.title, true)}
        >
          Discard &amp; Archive
        </Button>
        <Button
          variant="ghost"
          size="xs"
          onclick={() => (dirtyArchiveConfirm = null)}
        >
          Cancel
        </Button>
      </div>
    </div>
  {/if}

  <div class="min-h-0 flex-1 space-y-2 overflow-y-auto {compactSheet ? 'p-3' : 'pr-0.5'}">
    {#if projection.activeRows.length === 0}
      <div class="rounded-xl border border-base-content/7 bg-base-100/60 p-4 text-[12px] leading-relaxed text-base-content/50">
        {#if standaloneRoot}
          No active child Agents spawned yet.
        {:else if conversationKind === 'direct_chat' && effectiveBot}
          No active Agents for <span class="font-mono-tabular text-base-content/75">@{effectiveBot.slug}</span> yet.
        {:else}
          No active Agents linked to this conversation yet.
        {/if}
      </div>
    {:else if projection.hasOriginGroups}
      <div class="space-y-1.5">
        <div class="px-1 text-[10px] font-semibold tracking-wider text-base-content/40 uppercase">
          This chat
        </div>
        {#each projection.thisChatRows as row (row.session.id)}
          {@render sessionCard(row, false)}
        {/each}
      </div>

      <div class="space-y-1.5 pt-2">
        <div class="px-1 text-[10px] font-semibold tracking-wider text-base-content/40 uppercase">
          From Channels
        </div>
        {#each projection.fromChannelsRows as row (row.session.id)}
          {@render sessionCard(row, false)}
        {/each}
      </div>
    {:else}
      <div class="space-y-2">
        {#each projection.activeRows as row (row.session.id)}
          {@render sessionCard(row, false)}
        {/each}
      </div>
    {/if}
  </div>

  {#if projection.archivedRows.length > 0}
    <div
      class="mt-2 shrink-0 border-t border-base-content/7 pt-2 {compactSheet ? 'px-3 pb-3' : ''}"
    >
      <button
        type="button"
        onclick={() => (showArchived = !showArchived)}
        aria-expanded={showArchived}
        class="flex w-full items-center gap-1.5 rounded-lg px-2 py-1 text-left text-[11px] font-medium text-base-content/50 transition-colors hover:bg-base-300/50 hover:text-base-content/80 {compactSheet
          ? 'min-h-[44px]'
          : ''}"
      >
        {#if showArchived}
          <ChevronDown class="h-3 w-3 shrink-0 opacity-70" />
        {:else}
          <ChevronRight class="h-3 w-3 shrink-0 opacity-70" />
        {/if}
        <span class="tabular-nums">
          {showArchived
            ? `Hide ${projection.archivedRows.length} archived`
            : `Show ${projection.archivedRows.length} archived`}
        </span>
      </button>

      {#if showArchived}
        <div class="mt-1.5 max-h-48 space-y-1.5 overflow-y-auto">
          {#each projection.archivedRows as row (row.session.id)}
            {@render sessionCard(row, true)}
          {/each}
        </div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .panel-session-actions.is-compact-sheet {
    position: static;
    opacity: 1;
    pointer-events: auto;
    margin: 0 0.625rem 0.625rem;
    border-width: 0;
    background-color: transparent;
    box-shadow: none;
    padding: 0;
    gap: 0.375rem;
  }

  .panel-session-actions.is-compact-sheet .panel-session-action-btn {
    min-height: 44px;
    min-width: 44px;
    padding-inline: 0.75rem;
    border-radius: 0.75rem;
    background-color: color-mix(in oklch, var(--color-base-300) 65%, transparent);
  }

  .panel-session-actions.is-compact-sheet .panel-action-label-compact {
    display: inline;
  }

  @media (pointer: coarse), (max-width: 639px) {
    .panel-session-actions {
      position: static;
      opacity: 1;
      pointer-events: auto;
      margin: 0 0.625rem 0.625rem;
      border-width: 0;
      background-color: transparent;
      box-shadow: none;
      padding: 0;
      gap: 0.375rem;
    }

    .panel-session-action-btn {
      min-height: 44px;
      min-width: 44px;
      padding-inline: 0.75rem;
      border-radius: 0.75rem;
      background-color: color-mix(in oklch, var(--color-base-300) 65%, transparent);
    }

    .panel-action-label-compact {
      display: inline;
    }
  }
</style>
