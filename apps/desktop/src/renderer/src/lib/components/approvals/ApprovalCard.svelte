<script lang="ts">
  import type { Approval, ApprovalDecision } from '@singularity/contracts';
  import { AlertTriangle, Check, ShieldCheck, X } from '@lucide/svelte';
  import { approvalsStore } from '$lib/stores/approvals.svelte';
  import { workspaceStore } from '$lib/stores/workspace.svelte';
  import Badge from '$lib/components/ui/Badge.svelte';
  import Button from '$lib/components/ui/Button.svelte';

  interface Props {
    approval: Approval;
    inline?: boolean;
  }

  let { approval, inline = false }: Props = $props();

  let note = $state('');
  let showNote = $state(false);
  let errorMsg = $state<string | null>(null);

  let isResolving = $derived(Boolean(approvalsStore.resolvingIds[approval.id]));
  let bot = $derived(workspaceStore.bots.find((b) => b.id === approval.botId));

  const categoryLabels: Record<Approval['category'], string> = {
    shell: 'Shell Command',
    file_write: 'Write File',
    mcp_tool: 'MCP Tool',
    service_lifecycle: 'Service Action',
    connector_outbound: 'Connector Outbound',
    plugin_install: 'Plugin Install',
  };

  let payloadPreview = $derived.by(() => {
    const p = approval.payload;
    if (!p || Object.keys(p).length === 0) return null;
    if (typeof p.command === 'string') return p.command;
    if (typeof p.path === 'string' && typeof p.diff === 'string') {
      return `${p.path}\n${p.diff}`;
    }
    if (typeof p.path === 'string') return p.path;
    return JSON.stringify(p, null, 2);
  });

  async function handleResolve(decision: ApprovalDecision): Promise<void> {
    errorMsg = null;
    try {
      await approvalsStore.resolve(approval.id, decision, note.trim() || undefined);
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : 'Failed to resolve approval';
    }
  }
</script>

<div
  class="floating-panel rounded-2xl border bg-base-200/90 p-4 transition-all {approval.status === 'pending'
    ? 'border-warning/35'
    : 'border-base-content/8'} {inline ? 'mt-3' : ''}"
>
  <div class="flex items-start justify-between gap-3">
    <div class="flex min-w-0 items-start gap-2.5">
      <div
        class="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-xl {approval.status ===
        'pending'
          ? 'bg-warning/15 text-warning'
          : approval.status === 'approved'
            ? 'bg-success/15 text-success'
            : 'bg-error/15 text-error'}"
      >
        {#if approval.status === 'pending'}
          <AlertTriangle class="h-4 w-4" />
        {:else if approval.status === 'approved'}
          <ShieldCheck class="h-4 w-4" />
        {:else}
          <X class="h-4 w-4" />
        {/if}
      </div>

      <div class="min-w-0">
        <div class="flex flex-wrap items-center gap-1.5 text-[12px] font-medium text-base-content/65">
          <span>
            {approval.status === 'pending' ? 'Approval Required' : 'Approval'} ·
            {categoryLabels[approval.category] ?? approval.category}
          </span>
          {#if bot && !inline}
            <span class="font-mono-tabular text-[11px] text-base-content/45">@{bot.slug}</span>
          {/if}
        </div>
        <div class="mt-0.5 text-[14px] font-semibold text-base-content">{approval.title}</div>
      </div>
    </div>

    <div class="shrink-0">
      {#if approval.status === 'pending'}
        <Badge tone="warn">Pending</Badge>
      {:else if approval.status === 'approved'}
        <Badge tone="ok">Approved</Badge>
      {:else if approval.status === 'denied'}
        <Badge tone="err">Denied</Badge>
      {:else}
        <Badge tone="neutral">Expired</Badge>
      {/if}
    </div>
  </div>

  {#if payloadPreview}
    <pre
      class="font-mono-tabular mt-3 max-h-44 overflow-auto rounded-xl border border-base-content/7 bg-base-100/85 p-3 text-[11px] leading-relaxed whitespace-pre-wrap break-all text-base-content/85"
    >{payloadPreview}</pre>
  {/if}

  {#if errorMsg}
    <div class="mt-2.5 text-[12px] text-error">{errorMsg}</div>
  {/if}

  {#if approval.status === 'pending'}
    {#if showNote}
      <input
        type="text"
        bind:value={note}
        placeholder="Optional decision note..."
        class="input input-sm mt-3 w-full rounded-xl bg-base-100 text-[12px]"
      />
    {/if}

    <div class="mt-3.5 flex flex-wrap items-center justify-between gap-2">
      <div class="flex flex-wrap items-center gap-2">
        <Button
          variant="primary"
          size="sm"
          disabled={isResolving}
          onclick={() => handleResolve('approve_once')}
        >
          <Check class="h-3.5 w-3.5" />
          Approve Once
        </Button>
        <Button
          variant="secondary"
          size="sm"
          disabled={isResolving}
          onclick={() => handleResolve('approve_always')}
        >
          Approve Always
        </Button>
        <Button
          variant="danger"
          size="sm"
          disabled={isResolving}
          onclick={() => handleResolve('deny')}
        >
          <X class="h-3.5 w-3.5" />
          Deny
        </Button>
      </div>

      <button
        type="button"
        onclick={() => (showNote = !showNote)}
        class="btn btn-ghost btn-xs rounded-full text-[11px] text-base-content/55 hover:text-base-content"
      >
        {showNote ? 'Hide note' : 'Add note'}
      </button>
    </div>
  {:else if approval.resolutionNote}
    <div class="mt-2.5 text-[12px] text-base-content/55">
      Note: {approval.resolutionNote}
    </div>
  {/if}
</div>
