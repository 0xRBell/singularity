<script lang="ts">
  import {
    AlertTriangle,
    BookOpen,
    Check,
    FileText,
    KeyRound,
    Plug,
    ShieldCheck,
    Terminal,
    Webhook,
  } from '@lucide/svelte';
  import type { CapabilityReview } from '$lib/api/types';
  import { formatPluginFormatLabel, formatSourceKindLabel } from '$lib/plugins-helpers';
  import Badge from '$lib/components/ui/Badge.svelte';
  import Button from '$lib/components/ui/Button.svelte';

  interface Props {
    review: CapabilityReview;
    installing?: boolean;
    mode?: 'install' | 'user_layer';
    approveLabel?: string;
    cancelLabel?: string;
    subtitle?: string;
    onApprove: () => void;
    onCancel: () => void;
  }

  let {
    review,
    installing = false,
    mode = 'install',
    approveLabel,
    cancelLabel,
    subtitle,
    onApprove,
    onCancel,
  }: Props = $props();

  let isUserLayer = $derived(mode === 'user_layer');
  let resolvedApproveLabel = $derived(
    approveLabel ?? (isUserLayer ? 'Approve' : 'Approve & Install'),
  );
  let resolvedCancelLabel = $derived(cancelLabel ?? (isUserLayer ? 'Disable' : 'Cancel'));
  let busyApproveLabel = $derived(isUserLayer ? 'Saving...' : 'Installing...');

  let hasExecutables = $derived(
    review.executables.mcpCommands.length > 0 ||
      review.executables.hooks.length > 0 ||
      review.executables.connectors.length > 0 ||
      review.executables.drivers.length > 0,
  );
</script>

<div class="space-y-4 rounded-3xl bg-base-100 p-5 ring-1 ring-primary/25 shadow-sm">
  <div class="flex flex-wrap items-start justify-between gap-3">
    <div class="min-w-0">
      {#if subtitle}
        <div class="font-mono-tabular mb-1 truncate text-[11px] font-medium text-base-content/55">
          {subtitle}
        </div>
      {/if}
      <div class="flex flex-wrap items-center gap-2">
        <span class="text-[14px] font-semibold tracking-tight text-base-content">
          {review.name}
        </span>
        <span class="font-mono-tabular text-[11px] text-base-content/50">v{review.version}</span>
        <Badge tone="accent">{formatPluginFormatLabel(review.format)}</Badge>
        {#if isUserLayer}
          <Badge tone="neutral" class="border-info/25 bg-info/12 text-info">User (~/.agents)</Badge>
        {:else}
          <Badge tone="neutral">{formatSourceKindLabel(review.sourceKind)}</Badge>
        {/if}
      </div>
      {#if review.description}
        <p class="mt-1 text-[12px] leading-relaxed text-base-content/65">
          {review.description}
        </p>
      {/if}
      <div class="font-mono-tabular mt-1.5 truncate text-[11px] text-base-content/45">
        {review.pluginId} · {review.sourceUri}
      </div>
    </div>

    {#if review.requiresReview}
      <Badge tone="warn">
        <AlertTriangle class="h-3 w-3" />
        Capability Review Required
      </Badge>
    {:else}
      <Badge tone="ok">
        <ShieldCheck class="h-3 w-3" />
        Non-Executable Bundle
      </Badge>
    {/if}
  </div>

  {#if review.requiresReview}
    <div
      class="flex items-start gap-2.5 rounded-2xl bg-warning/10 px-3.5 py-2.5 text-[12px] text-base-content/80 ring-1 ring-warning/25"
    >
      <AlertTriangle class="mt-0.5 h-4 w-4 shrink-0 text-warning" />
      <span>
        {#if isUserLayer}
          Discovered in your read-only <span class="font-mono-tabular">~/.agents/</span> directory. Review
          every executable capability below before approving it to run. Editing the file on disk resets
          approval.
        {:else}
          This Plugin defines executable commands, hooks, connectors, or drivers. Review every
          capability below before approving installation.
        {/if}
      </span>
    </div>
  {/if}

  <div class="space-y-3">
    {#if review.executables.mcpCommands.length > 0}
      <div class="rounded-2xl bg-base-200/70 p-3.5 ring-1 ring-base-content/6">
        <div
          class="flex items-center gap-1.5 text-[11px] font-semibold tracking-wider text-base-content/50 uppercase"
        >
          <Plug class="h-3.5 w-3.5" />
          MCP Servers ({review.executables.mcpCommands.length})
        </div>
        <div class="mt-2 space-y-2">
          {#each review.executables.mcpCommands as cmd (cmd.id)}
            <div class="rounded-xl bg-base-100/80 px-3 py-2 text-[12px]">
              <div class="flex items-center gap-2">
                <span class="font-medium text-base-content">{cmd.name ?? cmd.id}</span>
                <Badge tone="neutral">{cmd.transport === 'http' ? 'HTTP' : 'stdio'}</Badge>
              </div>
              <div class="font-mono-tabular mt-1 break-all text-[11px] text-base-content/60">
                {#if cmd.transport === 'http'}
                  {cmd.url ?? 'HTTP endpoint'}
                {:else}
                  {[cmd.command, ...(cmd.args ?? [])].filter(Boolean).join(' ')}
                {/if}
              </div>
            </div>
          {/each}
        </div>
      </div>
    {/if}

    {#if review.executables.hooks.length > 0}
      <div class="rounded-2xl bg-base-200/70 p-3.5 ring-1 ring-base-content/6">
        <div
          class="flex items-center gap-1.5 text-[11px] font-semibold tracking-wider text-base-content/50 uppercase"
        >
          <Terminal class="h-3.5 w-3.5" />
          Lifecycle Hooks ({review.executables.hooks.length})
        </div>
        <div class="mt-2 space-y-2">
          {#each review.executables.hooks as hook, idx (`${hook.event}:${hook.command}:${idx}`)}
            <div class="rounded-xl bg-base-100/80 px-3 py-2 text-[12px]">
              <div class="flex flex-wrap items-center gap-2">
                <Badge tone="warn">{hook.event}</Badge>
                {#if hook.matcher}
                  <span class="font-mono-tabular text-[11px] text-base-content/65">
                    matcher: {hook.matcher}
                  </span>
                {/if}
                <span class="font-mono-tabular text-[11px] text-base-content/45">
                  timeout {hook.timeoutMs}ms
                </span>
              </div>
              <div class="font-mono-tabular mt-1 break-all text-[11px] text-base-content/65">
                {hook.command}
              </div>
            </div>
          {/each}
        </div>
      </div>
    {/if}

    {#if review.executables.connectors.length > 0}
      <div class="rounded-2xl bg-base-200/70 p-3.5 ring-1 ring-base-content/6">
        <div
          class="flex items-center gap-1.5 text-[11px] font-semibold tracking-wider text-base-content/50 uppercase"
        >
          <Webhook class="h-3.5 w-3.5" />
          Connectors ({review.executables.connectors.length})
        </div>
        <div class="mt-2 space-y-1.5">
          {#each review.executables.connectors as conn (conn.id)}
            <div
              class="flex items-center justify-between gap-2 rounded-xl bg-base-100/80 px-3 py-2 text-[12px]"
            >
              <span class="font-medium text-base-content">{conn.id}</span>
              <span class="font-mono-tabular truncate text-[11px] text-base-content/55">
                {conn.entry}
              </span>
            </div>
          {/each}
        </div>
      </div>
    {/if}

    {#if review.executables.drivers.length > 0}
      <div class="rounded-2xl bg-base-200/70 p-3.5 ring-1 ring-base-content/6">
        <div
          class="flex items-center gap-1.5 text-[11px] font-semibold tracking-wider text-base-content/50 uppercase"
        >
          <Terminal class="h-3.5 w-3.5" />
          Custom Drivers ({review.executables.drivers.length})
        </div>
        <div class="mt-2 flex flex-wrap gap-1.5">
          {#each review.executables.drivers as driver, idx (idx)}
            <Badge tone="neutral">
              {typeof driver.id === 'string' ? driver.id : `driver-${idx + 1}`}
            </Badge>
          {/each}
        </div>
      </div>
    {/if}

    {#if !hasExecutables}
      <div class="rounded-2xl bg-base-200/55 px-3.5 py-2.5 text-[12px] text-base-content/60">
        No executable MCP Servers, hooks, connectors, or drivers declared.
      </div>
    {/if}

    {#if review.requestedSecrets.length > 0}
      <div class="rounded-2xl bg-base-200/70 p-3.5 ring-1 ring-base-content/6">
        <div
          class="flex items-center gap-1.5 text-[11px] font-semibold tracking-wider text-base-content/50 uppercase"
        >
          <KeyRound class="h-3.5 w-3.5" />
          Requested Secrets ({review.requestedSecrets.length})
        </div>
        <div class="mt-2 space-y-1.5">
          {#each review.requestedSecrets as sec (sec.key)}
            <div
              class="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-base-100/80 px-3 py-2 text-[12px]"
            >
              <div class="min-w-0">
                <div class="flex items-center gap-2">
                  <span class="font-mono-tabular font-medium text-base-content">{sec.key}</span>
                  <span class="text-[11px] text-base-content/55">{sec.label}</span>
                  {#if sec.required}
                    <Badge tone="neutral">Required</Badge>
                  {/if}
                </div>
                {#if sec.description}
                  <div class="mt-0.5 text-[11px] text-base-content/50">{sec.description}</div>
                {/if}
              </div>
              {#if sec.hasValue}
                <Badge tone="ok"><Check class="h-3 w-3" /> Stored in Keychain</Badge>
              {:else}
                <Badge tone="warn">Missing</Badge>
              {/if}
            </div>
          {/each}
        </div>
      </div>
    {/if}

    {#if review.skills.length > 0 || review.hasAgentsRules}
      <div class="rounded-2xl bg-base-200/70 p-3.5 ring-1 ring-base-content/6">
        <div
          class="flex items-center gap-1.5 text-[11px] font-semibold tracking-wider text-base-content/50 uppercase"
        >
          <BookOpen class="h-3.5 w-3.5" />
          Skills &amp; Rules
        </div>
        <div class="mt-2 flex flex-wrap gap-1.5">
          {#each review.skills as skill (skill)}
            <Badge tone="neutral">{skill}</Badge>
          {/each}
          {#if review.hasAgentsRules}
            <Badge tone="accent">
              <FileText class="h-3 w-3" />
              AGENTS.md included
            </Badge>
          {/if}
        </div>
      </div>
    {/if}
  </div>

  <div class="flex items-center justify-end gap-2 border-t border-base-content/6 pt-3">
    <Button variant="ghost" size="sm" disabled={installing} onclick={onCancel}>
      {resolvedCancelLabel}
    </Button>
    <Button variant="primary" size="sm" disabled={installing} onclick={onApprove}>
      {installing ? busyApproveLabel : resolvedApproveLabel}
    </Button>
  </div>
</div>
