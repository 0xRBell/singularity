import {
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_MAX_MESSAGE_BYTES,
  ATTACHMENT_MAX_PER_MESSAGE,
  type Attachment,
} from '@singularity/contracts';

export type ComposerAttachmentStatus = 'uploading' | 'ready' | 'failed';

export interface ComposerAttachmentChip {
  localId: string;
  file: File;
  status: ComposerAttachmentStatus;
  attachment?: Attachment;
  previewUrl?: string;
  error?: string;
}

export function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function validateComposerFiles(
  existing: ComposerAttachmentChip[],
  incoming: File[],
): { accepted: File[]; error: string | null } {
  const remainingSlots = ATTACHMENT_MAX_PER_MESSAGE - existing.length;
  if (remainingSlots <= 0) {
    return { accepted: [], error: 'A message can include at most 8 Attachments' };
  }
  const accepted: File[] = [];
  let total =
    existing.reduce((sum, chip) => sum + (chip.attachment?.byteSize ?? chip.file.size), 0);
  for (const file of incoming.slice(0, remainingSlots)) {
    if (file.size > ATTACHMENT_MAX_BYTES) {
      return { accepted, error: `${file.name} exceeds the 10 MB limit` };
    }
    if (total + file.size > ATTACHMENT_MAX_MESSAGE_BYTES) {
      return { accepted, error: 'Attachments exceed the 25 MB per-message limit' };
    }
    accepted.push(file);
    total += file.size;
  }
  if (incoming.length > remainingSlots) {
    return { accepted, error: 'A message can include at most 8 Attachments' };
  }
  return { accepted, error: null };
}

export function composerAttachmentsReady(chips: ComposerAttachmentChip[]): boolean {
  return chips.every((chip) => chip.status === 'ready' && chip.attachment);
}

export function composerAttachmentIds(chips: ComposerAttachmentChip[]): string[] {
  return chips
    .map((chip) => chip.attachment?.id)
    .filter((id): id is string => Boolean(id));
}

export function canSendComposerPayload(text: string, chips: ComposerAttachmentChip[]): boolean {
  if (!composerAttachmentsReady(chips)) return false;
  return text.trim().length > 0 || composerAttachmentIds(chips).length > 0;
}

export function revokeComposerAttachmentPreviews(chips: readonly ComposerAttachmentChip[]): void {
  for (const chip of chips) {
    if (chip.previewUrl) {
      URL.revokeObjectURL(chip.previewUrl);
    }
  }
}
