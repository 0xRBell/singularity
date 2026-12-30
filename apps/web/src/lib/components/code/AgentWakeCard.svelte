<script lang="ts">
  import {
    AlertCircle,
    ArrowUpRight,
    Bell,
    Check,
    ChevronDown,
    ChevronUp,
    GitBranch,
    GitPullRequest,
    MessageSquare,
  } from '@lucide/svelte';
  import {
    normalizeWakeSummaryMarkdown,
    shouldCollapseWakeSummary,
    type AgentWakeEntryKind,
    type ParsedAgentWakeMessage,
  } from '$lib/code-session-wakes';
  import { desktopBridge } from '$lib/desktop-bridge';
  import MarkdownContent from '$lib/components/chat/MarkdownContent.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';

  interface Props {
    wake: ParsedAgentWakeMessage;
    createdAt: string;
    onOpenAgent?: (sessionId: string) => void;
  }

  let { wake, createdAt, onOpenAgent }: Props = $props();

  let expandedByIndex = $state<Record<number, boolean>>({});

  let headerLabel = $derived(
    wake.entries.length === 1
      ? 'Agent update'
      : wake.entries.length > 1
        ? `${wake.entries.length} Agent updates`
        : 'Agent update',
  );

  function formatTime(iso: string): string {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function statusTone(kind: AgentWakeEntryKind): 'ok' | 'err' | 'accent' {
    if (kind === 'failed') return 'err';
    if (kind === 'message') return 'accent';
    return 'ok';
  }

  function statusLabel(kind: AgentWakeEntryKind): string {
    if (kind === 'failed') return 'Failed';
    if (kind === 'message') return 'Message';
    return 'Completed';
  }

  function toggleExpanded(index: number): void {
    expandedByIndex = {
      ...expandedByIndex,
      [index]: !expandedByIndex[index],
    };
  }

  function handleExternalLink(e: MouseEvent, href: string): void {
    if (desktopBridge.isDesktop) {
      e.preventDefault();
      void desktopBridge.openExternal(href);
    }
  }
</script>

<div
  data-testid="agent-wake-card"
  class="overflow-hidden rounded-2xl border border-base-content/8 bg-base-200/80 select-text"
>
  <div
    class="flex items-center justify-between gap-2 border-b border-base-content/6 bg-base-300/25 px-3.5 py-2 select-none"
  >
    <div class="flex min-w-0 items-center gap-1.5 text-[11.5px] font-medium text-base-content/60">
      <Bell class="h-3.5 w-3.5 shrink-0 text-base-content/45" strokeWidth={1.6} />
      <span>{headerLabel}</span>
    </div>
    {#if createdAt}
      <span class="font-mono-tabular shrink-0 text-[10.5px] text-base-content/38">
        {formatTime(createdAt)}
      </span>
    {/if}
  </div>

  {#if wake.entries.length > 0}
    <div class="divide-y divide-base-content/6">
      {#each wake.entries as entry, idx (`${entry.sourceSessionId ?? 'wake'}:${entry.kind}:${idx}`)}
        {@const normalizedSummary = normalizeWakeSummaryMarkdown(entry.summary)}
        {@const collapsible = shouldCollapseWakeSummary(normalizedSummary)}
        {@const expanded = Boolean(expandedByIndex[idx])}
        <div class="space-y-1.5 px-3.5 py-2.5" data-testid="agent-wake-entry">
          <div class="flex flex-wrap items-center gap-1.5">
            <Badge tone={statusTone(entry.kind)} class="px-2 py-0.5 text-[10.5px]">
              {#if entry.kind === 'failed'}
                <AlertCircle class="h-3 w-3 shrink-0" strokeWidth={1.75} />
              {:else if entry.kind === 'message'}
                <MessageSquare class="h-3 w-3 shrink-0" strokeWidth={1.75} />
              {:else}
                <Check class="h-3 w-3 shrink-0" strokeWidth={2} />
              {/if}
              <span>{statusLabel(entry.kind)}</span>
            </Badge>

            {#if entry.sourceSessionId && onOpenAgent}
              <button
                type="button"
                onclick={() => entry.sourceSessionId && onOpenAgent(entry.sourceSessionId)}
                title={entry.title}
                data-session-id={entry.sourceSessionId}
                data-testid="agent-wake-title-chip"
                class="inline-flex max-w-full items-center gap-1 rounded-full border border-base-content/10 bg-base-100/80 px-2.5 py-0.5 text-[12px] font-medium text-base-content transition-colors hover:border-primary/35 hover:bg-primary/8 hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary"
              >
                <span class="truncate {entry.isFallbackId ? 'font-mono-tabular text-[11px]' : ''}">
                  {entry.title}
                </span>
                <ArrowUpRight class="h-3 w-3 shrink-0 opacity-50" />
              </button>
            {:else}
              <span
                class="inline-flex max-w-full items-center rounded-full border border-base-content/8 bg-base-100/70 px-2.5 py-0.5 text-[12px] font-medium text-base-content/85"
                title={entry.title}
                data-session-id={entry.sourceSessionId ?? undefined}
              >
                <span class="truncate {entry.isFallbackId ? 'font-mono-tabular text-[11px]' : ''}">
                  {entry.title}
                </span>
              </span>
            {/if}

            {#if entry.branch}
              <span
                class="font-mono-tabular inline-flex max-w-[240px] items-center gap-1 rounded-md border border-base-content/8 bg-base-100/60 px-1.5 py-0.5 text-[11px] text-base-content/60"
                title={entry.branch}
                data-testid="agent-wake-branch-chip"
              >
                <GitBranch class="h-3 w-3 shrink-0 opacity-65" />
                <span class="truncate">{entry.branch}</span>
              </span>
            {/if}

            {#each entry.pullRequests as pr, prIdx (`${pr.url}:${prIdx}`)}
              <a
                href={pr.url}
                target="_blank"
                rel="noopener noreferrer"
                onclick={(e) => handleExternalLink(e, pr.url)}
                title={pr.url}
                data-testid="agent-wake-pr-chip"
                class="font-mono-tabular inline-flex items-center gap-1 rounded-md border border-base-content/10 bg-base-100/75 px-1.5 py-0.5 text-[11px] font-medium text-base-content/75 no-underline transition-colors hover:border-primary/35 hover:bg-primary/10 hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary"
              >
                <GitPullRequest class="h-3 w-3 shrink-0 opacity-75" />
                <span>{pr.label}</span>
              </a>
            {/each}
          </div>

          {#if entry.commitSummary || entry.diffStat || entry.checklistProgress}
            <div
              class="font-mono-tabular flex flex-wrap items-center gap-x-2.5 gap-y-0.5 pl-0.5 text-[11px] text-base-content/48"
            >
              {#if entry.commitSummary}
                <span>{entry.commitSummary}</span>
              {/if}
              {#if entry.diffStat}
                <span>{entry.diffStat}</span>
              {/if}
              {#if entry.checklistProgress}
                <span>Checklist {entry.checklistProgress}</span>
              {/if}
            </div>
          {/if}

          {#if normalizedSummary}
            <div class="pl-0.5">
              <div
                class="wake-summary-prose [&>div]:space-y-1.5 [&>div]:text-[12.5px] [&>div]:leading-[1.52] [&>div]:text-base-content/72 {collapsible &&
                !expanded
                  ? 'max-h-[4.8rem] overflow-hidden'
                  : ''}"
              >
                <MarkdownContent content={normalizedSummary} />
              </div>

              {#if collapsible}
                <button
                  type="button"
                  onclick={() => toggleExpanded(idx)}
                  aria-expanded={expanded}
                  class="mt-1 inline-flex items-center gap-1 rounded-md px-1 py-0.5 text-[11px] font-medium text-base-content/50 transition-colors hover:bg-base-content/6 hover:text-base-content focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary"
                >
                  {#if expanded}
                    <ChevronUp class="h-3 w-3" />
                    <span>Show less</span>
                  {:else}
                    <ChevronDown class="h-3 w-3" />
                    <span>Show more</span>
                  {/if}
                </button>
              {/if}
            </div>
          {/if}
        </div>
      {/each}
    </div>
  {:else if wake.rawFallback}
    <div
      class="px-3.5 py-2.5 [&>div]:space-y-1.5 [&>div]:text-[12.5px] [&>div]:leading-[1.52] [&>div]:text-base-content/72"
    >
      <MarkdownContent content={normalizeWakeSummaryMarkdown(wake.rawFallback)} />
    </div>
  {/if}

  {#if wake.stillRunning.length > 0}
    <div
      data-testid="agent-wake-still-running"
      class="flex flex-wrap items-center gap-1.5 border-t border-base-content/6 bg-base-300/20 px-3.5 py-2 text-[11.5px] text-base-content/55"
    >
      <span class="inline-flex items-center gap-1.5 font-medium text-base-content/50">
        <span class="h-1.5 w-1.5 rounded-full bg-primary/70" aria-hidden="true"></span>
        Still running:
      </span>
      {#each wake.stillRunning as item, idx (item.sessionId ?? `${item.title}-${idx}`)}
        {#if item.sessionId && onOpenAgent}
          <button
            type="button"
            onclick={() => item.sessionId && onOpenAgent(item.sessionId)}
            title={item.title}
            data-session-id={item.sessionId}
            class="inline-flex max-w-[200px] items-center gap-1 rounded-full border border-base-content/8 bg-base-100/70 px-2 py-0.5 text-[11px] font-medium text-base-content/75 transition-colors hover:border-primary/35 hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary"
          >
            <span class="truncate">{item.title}</span>
          </button>
        {:else}
          <span
            class="inline-flex max-w-[200px] items-center rounded-full border border-base-content/8 bg-base-100/60 px-2 py-0.5 text-[11px] text-base-content/70"
            title={item.title}
            data-session-id={item.sessionId ?? undefined}
          >
            <span class="truncate">{item.title}</span>
          </span>
        {/if}
      {/each}
    </div>
  {/if}
</div>
