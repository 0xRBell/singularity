import { describe, expect, it } from 'vitest';
import {
  AttachmentValidationError,
  sanitizeAttachmentFilename,
  validateAttachmentPayload,
} from './payload-validator.js';

const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

describe('Attachment payload validation', () => {
  it('accepts PNG magic bytes even when the extension is wrong', () => {
    const result = validateAttachmentPayload(PNG, 'notes.txt');
    expect(result).toMatchObject({ kind: 'image', mimeType: 'image/png' });
  });

  it('rejects SVG, ZIP, and spoofed executables', () => {
    expect(() =>
      validateAttachmentPayload(
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
        'icon.png',
      ),
    ).toThrow(AttachmentValidationError);
    expect(() =>
      validateAttachmentPayload(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00]), 'archive.png'),
    ).toThrow(/not allowed/);
    expect(() =>
      validateAttachmentPayload(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00]), 'tool.txt'),
    ).toThrow(/not allowed/);
  });

  it('accepts UTF-8 markdown and sanitizes filenames', () => {
    const result = validateAttachmentPayload(Buffer.from('# Notes\n'), 'notes.md');
    expect(result).toMatchObject({ kind: 'text', mimeType: 'text/markdown' });
    expect(sanitizeAttachmentFilename('../etc/passwd', 'txt')).toBe('passwd');
    expect(sanitizeAttachmentFilename('..', 'png')).toBe('attachment.png');
  });
});
