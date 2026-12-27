import { describe, expect, it } from 'vitest';
import { composerAttachmentsReady, validateComposerFiles, type ComposerAttachmentChip } from './attachments';

function chip(partial: Partial<ComposerAttachmentChip> & { file: File }): ComposerAttachmentChip {
  return {
    localId: partial.localId ?? 'chip_1',
    status: partial.status ?? 'ready',
    file: partial.file,
    attachment: partial.attachment,
  };
}

describe('composer attachment helpers', () => {
  it('rejects oversized files and blocks send while chips are uploading', () => {
    const huge = new File([new Uint8Array(10 * 1024 * 1024 + 1)], 'big.png', { type: 'image/png' });
    expect(validateComposerFiles([], [huge]).error).toMatch(/10 MB/);
    expect(
      composerAttachmentsReady([
        chip({ file: new File(['ok'], 'notes.md'), status: 'uploading' }),
      ]),
    ).toBe(false);
  });
});
