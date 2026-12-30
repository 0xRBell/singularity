<script lang="ts">
  interface Props {
    src: string;
    filename: string;
    onClose: () => void;
  }

  let { src, filename, onClose }: Props = $props();

  function handleKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
    }
  }
</script>

<svelte:window onkeydown={handleKeydown} />

<div
  class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-6"
  role="dialog"
  aria-modal="true"
  aria-label={filename}
  data-testid="attachment-lightbox"
>
  <button
    type="button"
    class="absolute inset-0 cursor-default"
    aria-label="Close image preview"
    onclick={onClose}
  ></button>
  <div class="relative z-10 flex max-h-full max-w-5xl flex-col gap-3">
    <div
      class="flex items-center justify-between gap-3 rounded-xl border border-base-content/10 bg-base-100 px-3 py-2"
    >
      <span class="truncate text-[13px] text-base-content">{filename}</span>
      <div class="flex items-center gap-2">
        <a
          href={src}
          download={filename}
          class="rounded-lg px-2 py-1 text-[12px] text-base-content/70 hover:bg-base-200 hover:text-base-content"
        >
          Download
        </a>
        <button
          type="button"
          class="rounded-lg px-2 py-1 text-[12px] text-base-content/70 hover:bg-base-200 hover:text-base-content"
          onclick={onClose}
        >
          Close
        </button>
      </div>
    </div>
    <img
      {src}
      alt={filename}
      class="max-h-[80vh] max-w-full rounded-xl border border-base-content/10 bg-base-100 object-contain"
    />
  </div>
</div>
