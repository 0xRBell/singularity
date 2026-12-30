<script lang="ts">
  import type { Bot, Conversation } from '@singularity/contracts';
  import {
    ChevronDown,
    ChevronRight,
    GitBranch,
    GitMerge,
    GitPullRequest,
    GitPullRequestClosed,
    GitPullRequestDraft,
    ListChecks,
    Minus,
    PanelRight,
  } from '@lucide/svelte';
  import {
    formatChecklistProgressLine,
    projectChatCodeSessions,
    type ChatCodeSessionRowViewModel,
    type ChatCodeSessionsChipTone,
  } from '$lib/chat-code-sessions';
  import {
    getPullRequestGlanceColorClass,
    getPullRequestGlanceIconKey,
    getPullRequestGlanceLabel,
  } from '$lib/pull-request-glance';
  import {
    deriveCodeSessionWorkingStatus,
    deriveSessionsChipWorkingStatus,
  } from '$lib/working-status';
  import { approvalsStore } from '$lib/stores/approvals.svelte';
  import { codeSessionsStore } from '$lib/stores/code-sessions.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import WorkingIndicator from '$lib/components/ui/WorkingIndicator.svelte';

  interface Props {
    conversation: Conversation;
    bot?: Bot | null;
    directChatBotId?: string | null;
  }

  let { conversation, bot = null, directChatBotId = null }: Props = $props();

  let expanded = $state(false);
  let expandedChildrenBySession = $state<Record<string, boolean>>({});
  let lastConversationId = '';

  let effectiveDirectBotId = $derived(
    directChatBotId ??
      (conversation.kind === 'direct_chat'
        ? (bot?.id ?? conversation.defaultResponderBotId ?? null)
        : null),
  );

  let projection = $derived(
    projectChatCodeSessions({
      conversationId: conversation.id,
      conversationKind: conversation.kind,
      parentConversationKind: null,
      directChatBotId: effectiveDirectBotId,
      sessions: codeSessionsStore.sessions,
      approvals: approvalsStore.approvals,
      approvalsHydrated: approvalsStore.hydrated,
    }),
  );

  let openTabSet = $derived(new Set(uiStore.getOpenCodeSessionTabs(conversation.id)));
  let botsById = $derived(new Map(workspaceStore.bots.map((b) => [b.id, b])));
  let traySections = $derived(
    projection.hasOriginGroups
      ? [
          ...(projection.thisChatRows.length > 0
            ? [{ key: 'this_chat', label: 'This chat', rows: projection.thisChatRows }]
            : []),
          ...(projection.fromChannelsRows.length > 0
            ? [{ key: 'from_channels', label: 'From Channels', rows: projection.fromChannelsRows }]
            : []),
        ]
      : [{ key: 'all', label: '', rows: projection.activeRows }],
  );

  $effect(() => {
    if (conversation.id !== lastConversationId) {
      lastConversationId = conversation.id;
      expanded = false;
      expandedChildrenBySession = {};
    }
  });

  $effect(() => {
    if (!projection.chip.visible && expanded) {
      expanded = false;
    }
  });

  let chipWorkingStatus = $derived(
    deriveSessionsChipWorkingStatus({
      projection,
      streamingBySession: codeSessionsStore.streamingBySession,
      messagesBySession: codeSessionsStore.messagesBySession,
    }),
  );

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

  function pillToneClass(tone: ChatCodeSessionsChipTone, isOpen: boolean): string {
    if (tone === 'warn') {
      return isOpen
        ? 'border-warning/40 bg-warning/16 text-warning'
        : 'border-warning/25 bg-warning/10 text-warning hover:bg-warning/16';
    }
    if (tone === 'accent') {
      return isOpen
        ? 'border-primary/35 bg-primary/14 text-primary'
        : 'border-primary/20 bg-primary/8 text-primary hover:bg-primary/14';
    }
    if (tone === 'err') {
      return isOpen
        ? 'border-error/35 bg-error/14 text-error'
        : 'border-error/20 bg-error/8 text-error hover:bg-error/14';
    }
    return isOpen
      ? 'border-base-content/18 bg-base-300/90 text-base-content'
      : 'border-base-content/10 bg-base-200/85 text-base-content/75 hover:bg-base-300/75 hover:text-base-content';
  }

  function isChildrenExpanded(row: ChatCodeSessionRowViewModel): boolean {
    const override = expandedChildrenBySession[row.session.id];
    return override !== undefined ? override : row.childrenExpandedByDefault;
  }

  function toggleChildren(e: MouseEvent, row: ChatCodeSessionRowViewModel): void {
    e.stopPropagation();
    const current = isChildrenExpanded(row);
    expandedChildrenBySession = {
      ...expandedChildrenBySession,
      [row.session.id]: !current,
    };
  }

  function openTab(sessionId: string, projectId: string | null): void {
    uiStore.openCodeSessionTab(sessionId, {
      conversationId: conversation.id,
      botId: effectiveDirectBotId,
      projectId,
    });
    void codeSessionsStore.openSession(sessionId).catch(() => {});
  }
</script>

{#if projection.chip.visible}
  <div class="mb-2 flex flex-col items-start gap-2" data-testid="composer-sessions-tray">
    {#if expanded}
      <div
        class="w-full overflow-hidden rounded-2xl border border-base-content/10 bg-base-200/90 shadow-xs"
        data-testid="composer-sessions-tray-panel"
      >
        <div
          class="flex items-center justify-between gap-2 border-b border-base-content/6 px-3.5 py-2"
        >
          <span class="text-[12px] font-medium text-base-content/70 tabular-nums">
            {projection.chip.activeCount}
            {projection.chip.activeCount === 1 ? 'Agent' : 'Agents'}
          </span>
          <div class="flex items-center gap-0.5">
            <button
              type="button"
              onclick={() => uiStore.openSessionsInspector(null)}
              class="flex h-6 w-6 items-center justify-center rounded-md text-base-content/45 transition-colors hover:bg-base-300/75 hover:text-base-content"
              title="Open full Agents panel in Right Rail"
              aria-label="Open full Agents panel"
            >
              <PanelRight class="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onclick={() => (expanded = false)}
              class="flex h-6 w-6 items-center justify-center rounded-md text-base-content/45 transition-colors hover:bg-base-300/75 hover:text-base-content"
              title="Minimize"
              aria-label="Minimize Agents tray"
              data-testid="composer-sessions-tray-minimize"
            >
              <Minus class="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        <div class="max-h-[212px] overflow-y-auto py-1">
          {#each traySections as section (section.key)}
            {#if traySections.length > 1 && section.label}
              <div
                class="px-3.5 pt-1.5 pb-0.5 text-[10px] font-semibold tracking-wider text-base-content/40 uppercase"
              >
                {section.label}
              </div>
            {/if}

            {#each section.rows as row (row.session.id)}
              {@const checklistLine = formatChecklistProgressLine(row.checklistProgress)}
              {@const linkedBot = row.session.linkedBotId
                ? botsById.get(row.session.linkedBotId)
                : null}
              {@const tabOpen = openTabSet.has(row.session.id)}
              {@const prIcon = row.primaryPullRequest
                ? getPullRequestGlanceIconKey(row.primaryPullRequest.glance)
                : null}
              {@const prColor = row.primaryPullRequest
                ? getPullRequestGlanceColorClass(row.primaryPullRequest.glance)
                : ''}
              {@const childrenOpen = isChildrenExpanded(row)}
              {@const rowWorking = workingStatusForSession(row.session, row.pendingApprovalCount)}
              <div>
                <div class="flex items-center gap-1 px-2">
                  <button
                    type="button"
                    onclick={() => openTab(row.session.id, row.primaryProjectId)}
                    data-testid="composer-tray-session-row"
                    data-session-id={row.session.id}
                    class="flex min-w-0 flex-1 items-center gap-2.5 rounded-xl px-2 py-1.5 text-left transition-colors hover:bg-base-300/65"
                  >
                    <WorkingIndicator status={rowWorking} variant="dot" size="sm" />
                    <span class="min-w-0 flex-1">
                      <span class="flex items-center gap-1.5">
                        <span class="truncate text-[13px] font-medium text-base-content">
                          {row.session.title}
                        </span>
                        {#if conversation.kind === 'channel' && linkedBot}
                          <span
                            class="font-mono-tabular shrink-0 text-[10.5px] text-base-content/45"
                          >
                            @{linkedBot.slug}
                          </span>
                        {/if}
                        {#if tabOpen}
                          <span
                            class="shrink-0 rounded-md bg-base-300/90 px-1.5 py-0.5 text-[10px] font-medium text-base-content/60"
                          >
                            Tab
                          </span>
                        {/if}
                      </span>
                      {#if rowWorking.isActive}
                        <span
                          class="mt-0.5 flex items-center gap-2 text-[11px] text-base-content/55"
                        >
                          <WorkingIndicator
                            status={rowWorking}
                            variant="inline"
                            size="xs"
                            showChecklistProgress={true}
                            class="min-w-0"
                          />
                        </span>
                      {:else if checklistLine || row.primaryBranch || row.session.mounts.length === 0}
                        <span
                          class="mt-0.5 flex items-center gap-2 text-[11px] text-base-content/50"
                        >
                          {#if checklistLine}
                            <span
                              class="font-mono-tabular inline-flex min-w-0 items-center gap-1 truncate"
                            >
                              <ListChecks class="h-3 w-3 shrink-0 text-primary/70" />
                              <span class="truncate">{checklistLine}</span>
                            </span>
                          {:else if row.primaryBranch}
                            <span
                              class="font-mono-tabular inline-flex min-w-0 items-center gap-1 truncate"
                            >
                              <GitBranch class="h-2.5 w-2.5 shrink-0 opacity-65" />
                              <span class="truncate">{row.primaryBranch}</span>
                            </span>
                          {:else}
                            <span class="truncate text-base-content/45">Fresh context</span>
                          {/if}
                        </span>
                      {/if}
                    </span>

                    <span class="flex shrink-0 items-center gap-1.5">
                      {#if row.pendingApprovalCount > 0}
                        <span
                          class="rounded-full bg-warning/15 px-1.5 py-0.5 text-[10px] font-medium text-warning"
                        >
                          {row.pendingApprovalCount} Approval{row.pendingApprovalCount === 1
                            ? ''
                            : 's'}
                        </span>
                      {/if}
                      {#if row.primaryPullRequest}
                        <span
                          class="font-mono-tabular inline-flex items-center gap-0.5 text-[11px] font-medium {prColor}"
                          title="Pull Request #{row.primaryPullRequest
                            .number}: {getPullRequestGlanceLabel(row.primaryPullRequest.glance)}"
                        >
                          {#if prIcon === 'merged'}
                            <GitMerge class="h-3 w-3" />
                          {:else if prIcon === 'closed'}
                            <GitPullRequestClosed class="h-3 w-3" />
                          {:else if prIcon === 'draft'}
                            <GitPullRequestDraft class="h-3 w-3" />
                          {:else}
                            <GitPullRequest class="h-3 w-3" />
                          {/if}
                          <span>#{row.primaryPullRequest.number}</span>
                        </span>
                      {/if}
                    </span>
                  </button>

                  {#if row.childRows.length > 0}
                    <button
                      type="button"
                      onclick={(e) => toggleChildren(e, row)}
                      class="flex h-7 shrink-0 items-center gap-0.5 rounded-lg px-1.5 text-[10.5px] text-base-content/50 transition-colors hover:bg-base-300/75 hover:text-base-content"
                      title={childrenOpen ? 'Hide child Agents' : 'Show child Agents'}
                      aria-expanded={childrenOpen}
                    >
                      {#if childrenOpen}
                        <ChevronDown class="h-3 w-3" />
                      {:else}
                        <ChevronRight class="h-3 w-3" />
                      {/if}
                      <span class="font-mono-tabular">{row.childRows.length}</span>
                    </button>
                  {/if}
                </div>

                {#if row.childRows.length > 0 && childrenOpen}
                  <div class="ml-6 space-y-0.5 pr-2 pb-1">
                    {#each row.childRows as child (child.session.id)}
                      {@const childTabOpen = openTabSet.has(child.session.id)}
                      {@const childWorking = workingStatusForSession(
                        child.session,
                        child.pendingApprovalCount,
                      )}
                      <button
                        type="button"
                        onclick={() => openTab(child.session.id, child.primaryProjectId)}
                        data-testid="composer-tray-child-row"
                        data-session-id={child.session.id}
                        class="flex w-full items-center gap-2 rounded-lg px-2 py-1 text-left text-[12px] text-base-content/75 transition-colors hover:bg-base-300/60 hover:text-base-content"
                      >
                        <WorkingIndicator status={childWorking} variant="dot" size="xs" />
                        <span class="min-w-0 flex-1 truncate">{child.session.title}</span>
                        {#if childTabOpen}
                          <span
                            class="rounded bg-base-300/90 px-1 py-0.5 text-[9.5px] text-base-content/55"
                          >
                            Tab
                          </span>
                        {/if}
                      </button>
                    {/each}
                  </div>
                {/if}
              </div>
            {/each}
          {/each}
        </div>
      </div>
    {/if}

    <button
      type="button"
      onclick={() => (expanded = !expanded)}
      aria-expanded={expanded}
      data-testid="composer-sessions-pill"
      class="inline-flex items-center gap-2 rounded-full border px-3 py-1 text-[12px] font-medium leading-none transition-colors {pillToneClass(
        projection.chip.tone,
        expanded,
      )}"
    >
      <WorkingIndicator status={chipWorkingStatus} variant="dot" size="xs" />
      <span>Agents</span>
      <span class="font-mono-tabular text-[11px] opacity-75">{projection.chip.activeCount}</span>
    </button>
  </div>
{/if}
