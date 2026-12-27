import { describe, expect, it } from 'vitest';
import {
  canSendComposerPayload,
  composerAttachmentsReady,
  validateComposerFiles,
  type ComposerAttachmentChip,
} from './attachments';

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

  it('allows attachment-only sends once ready and blocks when failed or empty', () => {
    const readyChip = chip({
      file: new File(['ok'], 'notes.md'),
      status: 'ready',
      attachment: {
        id: 'att_1',
        workspaceId: 'ws_1',
        conversationId: null,
        codeSessionId: 'cs_1',
        messageId: null,
        filename: 'notes.md',
        mimeType: 'text/markdown',
        kind: 'text',
        byteSize: 2,
        createdAt: '2026-01-01T00:00:00.000Z',
        expiresAt: '2026-01-02T00:00:00.000Z',
      },
    });
    const failedChip = chip({
      localId: 'chip_2',
      file: new File(['bad'], 'bad.png'),
      status: 'failed',
      error: 'Upload failed',
    });

    expect(canSendComposerPayload('', [])).toBe(false);
    expect(canSendComposerPayload('   ', [readyChip])).toBe(true);
    expect(canSendComposerPayload('hello', [readyChip, failedChip])).toBe(false);
  });
});
