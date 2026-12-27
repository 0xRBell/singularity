<script lang="ts">
  import { AlertCircle, FileText, RotateCcw, X } from '@lucide/svelte';
  import { formatAttachmentSize, type ComposerAttachmentChip } from '$lib/attachments';

  interface Props {
    chips: readonly ComposerAttachmentChip[];
    error?: string | null;
    compact?: boolean;
    onRetry: (localId: string) => void;
    onDismiss: (localId: string) => void;
    onDismissError?: () => void;
  }

  let {
    chips,
    error = null,
    compact = false,
    onRetry,
    onDismiss,
    onDismissError,
  }: Props = $props();
</script>

{#if error}
  <div
    role="alert"
    class="mb-2 flex items-center justify-between gap-2 rounded-xl border border-error/25 bg-error/8 px-2.5 py-1.5 text-[11.5px] text-error"
  >
    <span class="flex min-w-0 items-center gap-1.5">
      <AlertCircle class="h-3.5 w-3.5 shrink-0" />
      <span class="truncate">{error}</span>
    </span>
    {#if onDismissError}
      <button
        type="button"
        onclick={onDismissError}
        class="flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-error/70 transition-colors hover:bg-error/15 hover:text-error"
        aria-label="Dismiss attachment error"
      >
        <X class="h-3 w-3" />
      </button>
    {/if}
  </div>
{/if}

{#if chips.length > 0}
  <div
    class="{compact ? 'mb-2 gap-1' : 'mb-2.5 gap-1.5'} flex flex-wrap items-center"
    data-testid="composer-attachment-chips"
  >
    {#each chips as chip (chip.localId)}
      {@const sizeBytes = chip.attachment?.byteSize ?? chip.file.size}
      {@const isFailed = chip.status === 'failed'}
      <div
        class="inline-flex max-w-full items-center gap-1.5 rounded-xl border px-2 py-1 {compact
          ? 'text-[11px]'
          : 'text-[11.5px]'} {isFailed
          ? 'border-error/35 bg-error/8 text-base-content'
          : 'border-base-content/10 bg-base-100/90 text-base-content/90'}"
        title={chip.error ?? `${chip.file.name} (${formatAttachmentSize(sizeBytes)})`}
      >
        {#if chip.previewUrl}
          <img
            src={chip.previewUrl}
            alt=""
            class="{compact ? 'h-5 w-5' : 'h-7 w-7'} shrink-0 rounded-md object-cover"
          />
        {:else}
          <FileText class="h-3.5 w-3.5 shrink-0 text-base-content/50" />
        {/if}

        <span class="{compact ? 'max-w-[110px]' : 'max-w-[150px]'} truncate font-medium">
          {chip.file.name}
        </span>
        <span class="font-mono-tabular shrink-0 text-[10px] text-base-content/45">
          {formatAttachmentSize(sizeBytes)}
        </span>

        {#if chip.status === 'uploading'}
          <span
            class="loading loading-spinner loading-xs shrink-0 text-primary"
            aria-label="Uploading"
          ></span>
        {:else if isFailed}
          <button
            type="button"
            onclick={() => onRetry(chip.localId)}
            class="inline-flex shrink-0 items-center gap-0.5 rounded-md px-1 py-0.5 text-[10.5px] font-medium text-error transition-colors hover:bg-error/15"
            title={chip.error ?? 'Retry upload'}
          >
            <RotateCcw class="h-2.5 w-2.5" />
            <span>Retry</span>
          </button>
        {/if}

        <button
          type="button"
          onclick={() => onDismiss(chip.localId)}
          class="flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-base-content/50 transition-colors hover:bg-base-300/80 hover:text-base-content"
          aria-label="Dismiss {chip.file.name}"
          title="Dismiss"
        >
          <X class="h-2.5 w-2.5" />
        </button>
      </div>
    {/each}
  </div>
{/if}
