<script lang="ts">
  import { untrack } from 'svelte';
  import type { Attachment } from '@singularity/contracts';
  import { daemonClient } from '$lib/api/client';
  import { formatAttachmentSize } from '$lib/attachments';
  import { desktopBridge } from '$lib/desktop-bridge';
  import AttachmentLightbox from './AttachmentLightbox.svelte';

  interface Props {
    attachments: Attachment[];
  }

  let { attachments }: Props = $props();
  let blobUrls = $state<Record<string, string>>({});
  let lightbox = $state<{ src: string; filename: string } | null>(null);
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- non-reactive blob URL cleanup cache; UI reactivity uses blobUrls $state
  const objectUrls = new Map<string, string>();

  $effect(() => {
    const pending = attachments.filter((attachment) => attachment.kind === 'image');
    let cancelled = false;
    void (async () => {
      for (const attachment of pending) {
        if (untrack(() => objectUrls.has(attachment.id))) continue;
        try {
          const url = await daemonClient.getAttachmentBlobUrl(attachment.id);
          if (cancelled) {
            URL.revokeObjectURL(url);
            continue;
          }
          objectUrls.set(attachment.id, url);
          blobUrls = { ...untrack(() => blobUrls), [attachment.id]: url };
        } catch {
          // Preview stays empty if the authenticated fetch fails.
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  });

  $effect(() => {
    return () => {
      for (const url of objectUrls.values()) URL.revokeObjectURL(url);
      objectUrls.clear();
    };
  });

  async function openNonImage(attachment: Attachment): Promise<void> {
    await desktopBridge.openAttachment(attachment.id, attachment.filename, () =>
      daemonClient.getAttachmentBlobUrl(attachment.id),
    );
  }
</script>

{#if attachments.length > 0}
  <div
    class="mt-1.5 flex max-w-[80%] flex-wrap justify-end gap-1.5"
    data-testid="message-attachments"
  >
    {#each attachments as attachment (attachment.id)}
      {#if attachment.kind === 'image'}
        <button
          type="button"
          class="overflow-hidden rounded-xl border border-base-content/10 bg-base-200"
          onclick={() => {
            const src = blobUrls[attachment.id];
            if (src) lightbox = { src, filename: attachment.filename };
          }}
        >
          {#if blobUrls[attachment.id]}
            <img
              src={blobUrls[attachment.id]}
              alt={attachment.filename}
              class="max-h-40 max-w-[220px] object-cover"
            />
          {:else}
            <span class="block px-3 py-6 text-[11px] text-base-content/50">
              {attachment.filename}
            </span>
          {/if}
        </button>
      {:else}
        <button
          type="button"
          class="inline-flex max-w-full items-center gap-1.5 rounded-xl border border-base-content/10 bg-base-200/90 px-2.5 py-1 text-left text-[12px] text-base-content/80 hover:border-base-content/20"
          onclick={() => void openNonImage(attachment)}
        >
          <span class="truncate font-medium">{attachment.filename}</span>
          <span class="font-mono-tabular text-[10.5px] text-base-content/45">
            {formatAttachmentSize(attachment.byteSize)}
          </span>
        </button>
      {/if}
    {/each}
  </div>
{/if}

{#if lightbox}
  <AttachmentLightbox
    src={lightbox.src}
    filename={lightbox.filename}
    onClose={() => (lightbox = null)}
  />
{/if}
