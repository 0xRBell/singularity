<script lang="ts">
  import type { Bot, CodeSessionSummary, Conversation } from '@singularity/contracts';
  import { PanelRight, X } from '@lucide/svelte';
  import {
    projectChatCodeSessions,
    projectTreeChildCodeSessions,
    type ChatCodeSessionsChipTone,
  } from '$lib/chat-code-sessions';
  import { approvalsStore } from '$lib/stores/approvals.svelte';
  import { codeSessionsStore } from '$lib/stores/code-sessions.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import { deriveSessionsChipWorkingStatus } from '$lib/working-status';
  import WorkingIndicator from '$lib/components/ui/WorkingIndicator.svelte';
  import ConversationCodeSessionsPanel from '$lib/components/workbench/ConversationCodeSessionsPanel.svelte';

  interface Props {
    conversation?: Conversation | null;
    standaloneRoot?: CodeSessionSummary | null;
    bot?: Bot | null;
    directChatBotId?: string | null;
    parentConversationKind?: Conversation['kind'] | null;
    variant?: 'header' | 'thread';
  }

  let {
    conversation = null,
    standaloneRoot = null,
    bot = null,
    directChatBotId = null,
    parentConversationKind = null,
    variant = 'header',
  }: Props = $props();

  let sheetOpen = $state(false);
  let isNarrowViewport = $state(false);
  let triggerEl = $state<HTMLButtonElement | null>(null);
  let lastScopeId = '';

  let effectiveDirectBotId = $derived(
    directChatBotId ??
      (conversation?.kind === 'direct_chat'
        ? (bot?.id ?? conversation.defaultResponderBotId ?? null)
        : null),
  );
  let effectiveBot = $derived(
    bot ??
      (effectiveDirectBotId
        ? (workspaceStore.bots.find((b) => b.id === effectiveDirectBotId) ?? null)
        : null),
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
          conversationKind: conversation?.kind ?? 'channel',
          parentConversationKind,
          directChatBotId: effectiveDirectBotId,
          sessions: codeSessionsStore.sessions,
          approvals: approvalsStore.approvals,
          approvalsHydrated: approvalsStore.hydrated,
        }),
  );

  let chipWorkingStatus = $derived(
    deriveSessionsChipWorkingStatus({
      projection,
      streamingBySession: codeSessionsStore.streamingBySession,
      messagesBySession: codeSessionsStore.messagesBySession,
    }),
  );

  let modalOpen = $derived(
    uiStore.commandPaletteOpen || uiStore.newBotModalOpen || uiStore.newChannelModalOpen,
  );

  let desktopActive = $derived(
    uiStore.inspectorOpen &&
      (uiStore.activeView === 'code_session'
        ? uiStore.codeInspectorTab === 'sessions'
        : uiStore.inspectorTab === 'sessions' &&
          (variant === 'thread'
            ? uiStore.sessionsScopeConversationId === conversation?.id
            : !uiStore.sessionsScopeConversationId ||
              uiStore.sessionsScopeConversationId === conversation?.id)),
  );

  let expanded = $derived(isNarrowViewport ? sheetOpen : desktopActive);

  $effect(() => {
    const id = standaloneRoot?.id ?? conversation?.id ?? '';
    if (id !== lastScopeId) {
      lastScopeId = id;
      sheetOpen = false;
    }
  });

  $effect(() => {
    if (!projection.chip.visible && sheetOpen) {
      sheetOpen = false;
    }
  });

  $effect(() => {
    if (modalOpen && sheetOpen) {
      sheetOpen = false;
    }
  });

  $effect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia('(max-width: 639px)');
    const sync = () => {
      isNarrowViewport = mq.matches;
      if (!mq.matches && sheetOpen) {
        sheetOpen = false;
      }
    };
    sync();
    mq.addEventListener('change', sync);
    return () => {
      mq.removeEventListener('change', sync);
    };
  });

  const chipToneClasses: Record<ChatCodeSessionsChipTone, string> = {
    warn: 'border-warning/30 bg-warning/12 text-warning hover:bg-warning/18',
    accent: 'border-primary/25 bg-primary/10 text-primary hover:bg-primary/16',
    err: 'border-error/25 bg-error/10 text-error hover:bg-error/16',
    neutral:
      'border-base-content/10 bg-base-200/80 text-base-content/70 hover:bg-base-300/75 hover:text-base-content',
  };

  function handleToggle(): void {
    if (isNarrowViewport) {
      sheetOpen = !sheetOpen;
      return;
    }
    if (desktopActive) {
      uiStore.closeInspector();
    } else {
      uiStore.openSessionsInspector(variant === 'thread' && conversation ? conversation.id : null);
    }
  }

  function closeSheet(restoreFocus = false): void {
    sheetOpen = false;
    if (restoreFocus) {
      queueMicrotask(() => triggerEl?.focus());
    }
  }

  function handleWindowKeydown(e: KeyboardEvent): void {
    if (e.key === 'Escape' && sheetOpen && !modalOpen) {
      e.preventDefault();
      e.stopPropagation();
      closeSheet(true);
    }
  }
</script>

<svelte:window onkeydown={handleWindowKeydown} />

{#if projection.chip.visible}
  <div class="relative {variant === 'thread' ? 'shrink-0' : 'min-w-0 max-w-full shrink'}">
    <button
      bind:this={triggerEl}
      type="button"
      onclick={handleToggle}
      aria-expanded={expanded}
      aria-label={projection.chip.ariaLabel}
      title={projection.chip.label}
      data-testid="conversation-sessions-chip"
      class="inline-flex max-w-full items-center justify-center rounded-full border font-medium leading-none whitespace-nowrap transition-colors max-sm:h-8 max-sm:min-w-[44px] {variant ===
      'thread'
        ? 'shrink-0 gap-1 px-2 py-1 text-[11px] max-sm:px-2.5'
        : 'min-w-0 gap-1.5 px-2.5 py-1 text-[11.5px] max-sm:px-2.5'} {chipToneClasses[
        projection.chip.tone
      ]}"
    >
      <WorkingIndicator status={chipWorkingStatus} variant="dot" size="xs" />
      {#if variant === 'thread' || isNarrowViewport}
        <span class="font-mono-tabular">{projection.chip.threadCountLabel}</span>
      {:else}
        <span class="min-w-0 truncate tabular-nums">{projection.chip.label}</span>
      {/if}
      <PanelRight class="h-3 w-3 shrink-0 opacity-70" aria-hidden="true" />
    </button>

    {#if isNarrowViewport && sheetOpen}
      <!-- svelte-ignore a11y_click_events_have_key_events -->
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div
        class="fixed inset-0 z-40 bg-black/35"
        aria-hidden="true"
        onclick={() => closeSheet(false)}
      ></div>

      <div
        role="dialog"
        aria-modal="true"
        aria-label="Agents"
        data-testid="conversation-sessions-sheet"
        class="floating-panel fixed inset-x-0 bottom-0 z-50 flex max-h-[70dvh] flex-col overflow-hidden rounded-t-2xl border-t border-base-content/10 bg-base-200/98 backdrop-blur-md"
      >
        <div
          class="flex shrink-0 items-center justify-between gap-2 border-b border-base-content/7 px-3.5 py-2"
        >
          <span class="text-[11px] font-semibold tracking-wider text-base-content/50 uppercase">
            Agents
          </span>
          <div class="flex items-center gap-2">
            <span class="font-mono-tabular text-[11px] font-medium text-base-content/55">
              {projection.chip.activeCount}
            </span>
            <button
              type="button"
              onclick={() => closeSheet(true)}
              aria-label="Close Agents"
              class="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg text-base-content/55 hover:bg-base-300/70 hover:text-base-content"
            >
              <X class="h-4 w-4" />
            </button>
          </div>
        </div>

        <ConversationCodeSessionsPanel
          {conversation}
          {standaloneRoot}
          bot={effectiveBot}
          {parentConversationKind}
          compactSheet={true}
          onNavigate={() => closeSheet(false)}
        />
      </div>
    {/if}
  </div>
{/if}
