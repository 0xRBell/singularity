<script lang="ts">
  import {
    extractFinalResponseMd,
    type Approval,
    type Conversation,
    type Message,
  } from '@singularity/contracts';
  import {
    ArrowUpRight,
    Check,
    Code2,
    Copy,
    GitBranch,
    MessageSquare,
    Play,
    RotateCcw,
    RotateCw,
  } from '@lucide/svelte';
  import { formatSessionRotationDivider } from '$lib/turn-timeline';
  import { buildReturnContextForConversation } from '$lib/workbench-state';
  import {
    isWakePromptContent,
    parseWakePromptContent,
    resolveWakeSessionIds,
    uniqueSessionIdForTitle,
  } from '$lib/code-session-wakes';
  import { codeSessionsStore } from '$lib/stores/code-sessions.svelte';
  import { conversationsStore } from '$lib/stores/conversations.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import ApprovalCard from '$lib/components/approvals/ApprovalCard.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';
  import BotAvatar from '$lib/components/ui/BotAvatar.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import ModelIcon from '$lib/components/ui/ModelIcon.svelte';
  import WorkingIndicator from '$lib/components/ui/WorkingIndicator.svelte';
  import { deriveTurnWorkingStatus } from '$lib/working-status';
  import AgentWakeCard from '$lib/components/code/AgentWakeCard.svelte';
  import DelegationCard from './DelegationCard.svelte';
  import MarkdownContent from './MarkdownContent.svelte';
  import MessageAttachments from './MessageAttachments.svelte';
  import TurnTimeline from './TurnTimeline.svelte';

  interface Props {
    message: Message;
    approvals: Approval[];
    isLast?: boolean;
    existingThread?: Conversation;
    onOpenThread?: (message: Message) => void;
    compact?: boolean;
  }

  let {
    message,
    approvals,
    isLast = false,
    existingThread,
    onOpenThread,
    compact = false,
  }: Props = $props();

  let activeRecoveryMode = $state<'resume' | 'retry' | null>(null);
  let resumeError = $state<string | null>(null);
  let copiedResponse = $state(false);
  let copyTimer: ReturnType<typeof setTimeout> | null = null;

  $effect(() => {
    return () => {
      if (copyTimer) {
        clearTimeout(copyTimer);
        copyTimer = null;
      }
    };
  });

  let isHighlighted = $derived(uiStore.highlightedMessageId === message.id);
  let interruptionReason = $derived(
    conversationsStore.interruptionReasonByMessage[message.id] ?? null,
  );

  let isHuman = $derived(message.actor.kind === 'human');
  let parsedWake = $derived.by(() => {
    if (!isWakePromptContent(message.contentMd)) return null;
    const parsed = parseWakePromptContent(
      message.contentMd,
      (id) => codeSessionsStore.getSession(id)?.title,
    );
    if (!parsed) return null;
    return resolveWakeSessionIds(
      parsed,
      (title) => uniqueSessionIdForTitle(codeSessionsStore.sessions, title),
      (id) => codeSessionsStore.getSession(id)?.title,
    );
  });
  let pendingApprovals = $derived(approvals.filter((a) => a.status === 'pending'));
  let isDelegatedTask = $derived(Boolean(message.parentDelegationId) && !message.turnId);
  let isDelegatedReply = $derived(Boolean(message.parentDelegationId) && Boolean(message.turnId));
  let bot = $derived(
    message.actor.kind === 'bot'
      ? workspaceStore.bots.find((b) => b.id === message.actor.id)
      : undefined,
  );
  let profile = $derived(
    message.providerProfileId
      ? workspaceStore.profiles.find((p) => p.id === message.providerProfileId)
      : undefined,
  );
  let modelLabel = $derived.by(() => {
    if (!message.model) return null;
    const match = profile?.modelCatalog?.models.find((m) => m.id === message.model);
    return match?.name ?? message.model;
  });
  let reasoningLabel = $derived.by(() => {
    if (!message.reasoningLevel) return null;
    const match = profile?.modelCatalog?.reasoningLevels.find(
      (r) => r.id === message.reasoningLevel,
    );
    return match?.name ?? message.reasoningLevel;
  });
  let handoffBlocks = $derived(message.blocks.filter((b) => b.kind === 'handoff'));
  let sessionRotationBlocks = $derived(message.blocks.filter((b) => b.kind === 'session_rotation'));
  let delegationBlocks = $derived(message.blocks.filter((b) => b.kind === 'delegation'));
  let codeSessionRefBlocks = $derived(message.blocks.filter((b) => b.kind === 'code_session_ref'));
  let timelineBlocks = $derived(
    message.blocks.filter(
      (b) =>
        b.kind !== 'handoff' &&
        b.kind !== 'session_rotation' &&
        b.kind !== 'delegation' &&
        b.kind !== 'code_session_ref',
    ),
  );
  let isRotationNoticeOnly = $derived(
    !isHuman &&
      sessionRotationBlocks.length > 0 &&
      message.contentMd.trim().length === 0 &&
      timelineBlocks.length === 0 &&
      delegationBlocks.length === 0 &&
      handoffBlocks.length === 0 &&
      pendingApprovals.length === 0,
  );

  async function openReferencedCodeSession(codeSessionId: string): Promise<void> {
    const existing = codeSessionsStore.getSession(codeSessionId);
    const projectId = existing?.mounts[0]?.worktree.projectId ?? null;
    const conv = conversationsStore.findById(message.conversationId) ?? null;
    const parentConv = conv?.parentConversationId
      ? (conversationsStore.findById(conv.parentConversationId) ?? null)
      : null;
    const directBotId =
      conv?.kind === 'direct_chat'
        ? conv.defaultResponderBotId
        : parentConv?.kind === 'direct_chat'
          ? parentConv.defaultResponderBotId
          : null;
    const directBot = directBotId
      ? (workspaceStore.bots.find((b) => b.id === directBotId) ?? null)
      : null;
    if (conv && conv.kind !== 'thread') {
      uiStore.openCodeSessionTab(codeSessionId, {
        conversationId: conv.id,
        botId: conv.kind === 'direct_chat' ? directBotId : null,
        projectId,
      });
    } else {
      const returnContext = buildReturnContextForConversation({
        conversation: conv,
        bot: directBot,
        parentConversation: parentConv,
      });
      uiStore.selectCodeSession(codeSessionId, projectId, { returnContext });
    }
    await codeSessionsStore.openSession(codeSessionId).catch(() => {});
  }
  let canResume = $derived(
    !isHuman &&
      Boolean(message.turnId) &&
      (message.status === 'interrupted' || message.status === 'failed'),
  );
  let finalResponseForCopy = $derived(extractFinalResponseMd(message.blocks, message.contentMd));
  let canCopyResponse = $derived(
    !isHuman && message.status !== 'streaming' && finalResponseForCopy.trim().length > 0,
  );

  let threadMessageCount = $derived(
    existingThread
      ? (conversationsStore.messagesByConversation[existingThread.id]?.length ?? 0)
      : 0,
  );

  let timeLabel = $derived.by(() => {
    const d = new Date(message.createdAt);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  });

  async function copyResponseText(): Promise<void> {
    const text = finalResponseForCopy;
    if (!text.trim()) return;
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (!ok) {
      try {
        const el = document.createElement('textarea');
        el.value = text;
        el.setAttribute('readonly', '');
        el.style.position = 'fixed';
        el.style.opacity = '0';
        document.body.appendChild(el);
        el.select();
        ok = document.execCommand('copy');
        document.body.removeChild(el);
      } catch {
        ok = false;
      }
    }
    if (ok) {
      copiedResponse = true;
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copiedResponse = false;
        copyTimer = null;
      }, 1500);
    }
  }

  async function handleRecovery(mode: 'resume' | 'retry'): Promise<void> {
    if (!message.turnId || activeRecoveryMode) return;
    activeRecoveryMode = mode;
    resumeError = null;
    try {
      await conversationsStore.resumeTurn(message.conversationId, message.turnId, mode);
    } catch (err) {
      resumeError =
        err instanceof Error
          ? err.message
          : mode === 'retry'
            ? 'Unable to retry turn'
            : 'Unable to resume turn';
    } finally {
      activeRecoveryMode = null;
    }
  }
</script>

<article
  data-message-id={message.id}
  class="group rounded-2xl transition-all duration-300 {compact
    ? 'py-2'
    : isHuman
      ? 'pt-4 pb-2'
      : 'py-3.5'} {isLast ? 'pb-4' : ''} {isHighlighted
    ? 'bg-primary/8 px-3 ring-1 ring-primary/45'
    : ''}"
>
  {#each handoffBlocks as handoff (`${handoff.fromProviderProfileId ?? 'none'}:${handoff.toProviderProfileId}:${handoff.toProviderProfileName}`)}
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

  {#each sessionRotationBlocks as rotation, idx (`${rotation.botId}:${rotation.reason}:${rotation.archivePath ?? idx}`)}
    {@const info = formatSessionRotationDivider(rotation)}
    <div class="my-4 flex items-center gap-3" data-testid="session-rotation-divider">
      <div class="h-px flex-1 bg-base-content/8"></div>
      <span
        class="inline-flex max-w-full items-center gap-1.5 rounded-full bg-base-200/80 px-3 py-0.5 text-[11px] text-base-content/55 ring-1 ring-base-content/6"
        title={info.title}
      >
        <RotateCw class="h-3 w-3 shrink-0 text-base-content/45" />
        <span class="truncate">{info.label}</span>
        {#if info.caption}
          <span class="font-mono-tabular shrink-0 text-base-content/40">· {info.caption}</span>
        {/if}
      </span>
      <div class="h-px flex-1 bg-base-content/8"></div>
    </div>
  {/each}

  {#if isRotationNoticeOnly}
    <!-- Pure session rotation divider message; no Bot avatar/body needed -->
  {:else if parsedWake}
    <AgentWakeCard
      wake={parsedWake}
      createdAt={message.createdAt}
      onOpenAgent={(id) => void openReferencedCodeSession(id)}
    />
  {:else if isHuman}
    <div class="flex flex-col items-end">
      {#if codeSessionRefBlocks.length > 0}
        <div class="mb-1.5 flex max-w-[80%] flex-wrap justify-end gap-1.5">
          {#each codeSessionRefBlocks as ref (ref.codeSessionId)}
            <button
              type="button"
              onclick={() => openReferencedCodeSession(ref.codeSessionId)}
              class="group/ref inline-flex max-w-full items-center gap-1.5 rounded-xl border border-base-content/8 bg-base-200/85 px-2.5 py-1 text-left text-[11.5px] text-base-content/80 transition-colors hover:border-primary/35 hover:bg-base-200 hover:text-base-content"
              title="Open Agent"
              data-testid="message-code-session-ref"
            >
              <Code2 class="h-3 w-3 shrink-0 text-primary/80" />
              <span class="truncate font-medium">{ref.title}</span>
              {#if ref.branch}
                <span
                  class="font-mono-tabular inline-flex items-center gap-0.5 truncate text-[10.5px] text-base-content/45"
                >
                  <GitBranch class="h-2.5 w-2.5 shrink-0" />
                  <span class="truncate">{ref.branch}</span>
                </span>
              {/if}
              <ArrowUpRight
                class="h-3 w-3 shrink-0 text-base-content/40 transition-colors group-hover/ref:text-primary"
              />
            </button>
          {/each}
        </div>
      {/if}
      {#if message.contentMd.trim().length > 0}
        <div
          class="human-bubble {compact
            ? 'max-w-[92%] px-3.5 py-2 text-[13px]'
            : 'max-w-[80%] px-4 py-2.5 text-[14px]'} rounded-2xl leading-relaxed text-base-content select-text"
        >
          <MarkdownContent content={message.contentMd} />
        </div>
      {/if}
      <MessageAttachments attachments={message.attachments ?? []} />
      <div class="mt-1 flex items-center gap-2 px-1">
        {#if onOpenThread}
          <button
            type="button"
            onclick={() => onOpenThread(message)}
            class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] transition-opacity {existingThread
              ? 'bg-base-200/90 text-primary opacity-100 hover:bg-base-300/70'
              : 'text-base-content/45 opacity-0 group-hover:opacity-100 hover:bg-base-200 hover:text-base-content'}"
          >
            <MessageSquare class="h-3 w-3" />
            {#if existingThread}
              <span>
                {threadMessageCount > 0 ? `${threadMessageCount} replies` : 'Open Thread'}
              </span>
            {:else}
              <span>Reply in Thread</span>
            {/if}
          </button>
        {/if}
        {#if timeLabel}
          <span
            class="font-mono-tabular text-[10px] text-base-content/35 transition-opacity {existingThread
              ? 'opacity-100'
              : 'opacity-0 group-hover:opacity-100'}"
          >
            {timeLabel}
          </span>
        {/if}
      </div>
    </div>
  {:else}
    <div class="flex items-start {compact ? 'gap-2.5' : 'gap-3.5'}">
      <BotAvatar
        avatar={bot?.avatar}
        name={bot?.name ?? message.actor.displayName ?? 'Bot'}
        seed={bot?.id ?? message.actor.id}
        working={message.status === 'streaming'}
        size={compact ? 'sm' : 'md'}
        framed={true}
        showStatusBadge={false}
        class="mt-0.5"
      />

      <div class="min-w-0 flex-1 select-text">
        <div class="flex flex-wrap items-center gap-x-2 gap-y-1 select-none">
          <span class="text-[13px] font-semibold text-base-content">
            {#if bot}
              {bot.name}
            {:else}
              {message.actor.displayName ?? message.actor.id}
            {/if}
          </span>

          {#if isDelegatedTask}
            <Badge tone="accent">Delegated task</Badge>
          {:else if isDelegatedReply}
            <Badge tone="neutral">Delegated reply</Badge>
          {/if}

          {#if profile || modelLabel}
            <span class="inline-flex items-center gap-1 text-[11.5px] text-base-content/42">
              <ModelIcon
                modelId={message.model}
                modelName={modelLabel}
                driverId={profile?.driverId}
                profileName={profile?.name}
                class="h-3 w-3 opacity-75"
              />
              <span>
                {modelLabel ?? profile?.name}{#if reasoningLabel}
                  · {reasoningLabel}{/if}
              </span>
            </span>
          {/if}

          {#if timeLabel}
            <span class="font-mono-tabular text-[11px] text-base-content/32">
              {timeLabel}
            </span>
          {/if}

          {#if message.status === 'streaming'}
            <WorkingIndicator
              status={deriveTurnWorkingStatus({
                blocks: timelineBlocks,
                contentMd: message.contentMd,
                status: message.status,
                pendingApprovalCount: pendingApprovals.length,
                startedAt: message.createdAt,
              })}
              variant="dot"
              size="xs"
            />
          {/if}

          {#if onOpenThread}
            <button
              type="button"
              onclick={() => onOpenThread(message)}
              class="ml-auto inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] transition-opacity {existingThread
                ? 'bg-base-200/90 text-primary opacity-100 hover:bg-base-300/70'
                : 'text-base-content/45 opacity-0 group-hover:opacity-100 hover:bg-base-200 hover:text-base-content'}"
            >
              <MessageSquare class="h-3 w-3" />
              {#if existingThread}
                <span>
                  {threadMessageCount > 0 ? `${threadMessageCount} replies` : 'Open Thread'}
                </span>
              {:else}
                <span>Reply in Thread</span>
              {/if}
            </button>
          {/if}
        </div>

        {#snippet recoveryButtons()}
          {#if canResume}
            <Button
              variant="secondary"
              size="xs"
              disabled={activeRecoveryMode !== null}
              onclick={() => handleRecovery('resume')}
            >
              <Play class="h-3 w-3" />
              {activeRecoveryMode === 'resume' ? 'Resuming...' : 'Resume'}
            </Button>
            <Button
              variant="ghost"
              size="xs"
              disabled={activeRecoveryMode !== null}
              onclick={() => handleRecovery('retry')}
            >
              <RotateCcw class="h-3 w-3" />
              {activeRecoveryMode === 'retry' ? 'Retrying...' : 'Retry Turn'}
            </Button>
          {/if}
        {/snippet}

        {#each delegationBlocks as delegation (delegation.delegationId)}
          <DelegationCard {delegation} />
        {/each}

        <TurnTimeline
          blocks={timelineBlocks}
          contentMd={message.contentMd}
          status={message.status}
          {compact}
          {interruptionReason}
          pendingApprovalCount={message.status === 'streaming' ? pendingApprovals.length : 0}
          startedAt={message.status === 'streaming' ? message.createdAt : null}
          announce={isLast && message.status === 'streaming'}
          resetKey={`${message.id}:${message.turnId ?? ''}`}
          interruptedActions={canResume ? recoveryButtons : undefined}
          errorActions={canResume ? recoveryButtons : undefined}
        />

        {#if resumeError}
          <div class="mt-1.5 text-[11px] text-error">{resumeError}</div>
        {/if}

        {#if canCopyResponse}
          <div class="mt-1.5 flex items-center gap-1.5 select-none">
            <button
              type="button"
              onclick={copyResponseText}
              data-testid="copy-response-btn"
              class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] transition-opacity {copiedResponse
                ? 'bg-success/12 text-success opacity-100'
                : 'text-base-content/45 opacity-0 group-hover:opacity-100 hover:bg-base-200 hover:text-base-content focus-visible:opacity-100'}"
              title={copiedResponse ? 'Copied response' : 'Copy response'}
              aria-label={copiedResponse ? 'Copied response' : 'Copy response'}
            >
              {#if copiedResponse}
                <Check class="h-3 w-3" />
                <span>Copied</span>
              {:else}
                <Copy class="h-3 w-3" />
                <span>Copy</span>
              {/if}
            </button>
          </div>
        {/if}

        {#each pendingApprovals as approval (approval.id)}
          <ApprovalCard {approval} inline={true} />
        {/each}
      </div>
    </div>
  {/if}
</article>
