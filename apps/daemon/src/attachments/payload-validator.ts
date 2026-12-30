import path from 'node:path';
import type { AttachmentKind } from '@singularity/contracts';

export interface ValidatedAttachmentPayload {
  kind: AttachmentKind;
  mimeType: string;
  extension: string;
  needsHeicConversion: boolean;
}

export class AttachmentValidationError extends Error {
  readonly status: 413 | 415;

  constructor(message: string, status: 413 | 415) {
    super(message);
    this.name = 'AttachmentValidationError';
    this.status = status;
  }
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff]);
const GIF87 = Buffer.from('GIF87a');
const GIF89 = Buffer.from('GIF89a');
const PDF = Buffer.from('%PDF-');
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const ZIP_EMPTY = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
const OLE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0]);
const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
const MZ = Buffer.from([0x4d, 0x5a]);
const GZIP = Buffer.from([0x1f, 0x8b]);
const HEIC_BRANDS = new Set(['heic', 'heif', 'mif1', 'msf1', 'heix', 'hevc', 'hevx']);

function startsWith(buf: Buffer, magic: Buffer): boolean {
  return buf.length >= magic.length && buf.subarray(0, magic.length).equals(magic);
}

function isWebp(buf: Buffer): boolean {
  return (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  );
}

function heicBrand(buf: Buffer): string | null {
  if (buf.length < 12) return null;
  if (buf.subarray(4, 8).toString('ascii') !== 'ftyp') return null;
  return buf.subarray(8, 12).toString('ascii').replace(/\0/g, '').trim().toLowerCase();
}

function looksLikeSvg(text: string): boolean {
  const trimmed = text
    .replace(/^\uFEFF/, '')
    .trimStart()
    .slice(0, 512)
    .toLowerCase();
  return (
    trimmed.startsWith('<svg') || trimmed.includes('<svg') || trimmed.includes('image/svg+xml')
  );
}

function decodeUtf8Strict(buf: Buffer): string | null {
  if (buf.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return null;
  }
}

function textMimeFromName(filename: string): { mimeType: string; extension: string } {
  const ext = path.extname(filename).toLowerCase();
  switch (ext) {
    case '.md':
    case '.markdown':
      return { mimeType: 'text/markdown', extension: ext.slice(1) || 'md' };
    case '.csv':
      return { mimeType: 'text/csv', extension: 'csv' };
    case '.json':
      return { mimeType: 'application/json', extension: 'json' };
    case '.yml':
    case '.yaml':
      return { mimeType: 'text/yaml', extension: ext.slice(1) };
    case '.log':
      return { mimeType: 'text/plain', extension: 'log' };
    default:
      return { mimeType: 'text/plain', extension: ext ? ext.slice(1) : 'txt' };
  }
}

export function sanitizeAttachmentFilename(originalName: string, fallbackExt: string): string {
  const base = path.basename(originalName.replace(/\\/g, '/'));
  const cleaned = base
    // eslint-disable-next-line no-control-regex -- intentionally strips ASCII control characters from uploaded filenames
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"|?*]/g, '_')
    .replace(/^\.+$/, '')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return `attachment.${fallbackExt}`;
  }
  return cleaned.slice(0, 180);
}

export function validateAttachmentPayload(
  bytes: Buffer,
  originalFilename: string,
): ValidatedAttachmentPayload {
  if (bytes.length === 0) {
    throw new AttachmentValidationError('Attachment is empty', 415);
  }

  if (startsWith(bytes, PNG)) {
    return { kind: 'image', mimeType: 'image/png', extension: 'png', needsHeicConversion: false };
  }
  if (startsWith(bytes, JPEG)) {
    return { kind: 'image', mimeType: 'image/jpeg', extension: 'jpg', needsHeicConversion: false };
  }
  if (startsWith(bytes, GIF87) || startsWith(bytes, GIF89)) {
    return { kind: 'image', mimeType: 'image/gif', extension: 'gif', needsHeicConversion: false };
  }
  if (isWebp(bytes)) {
    return { kind: 'image', mimeType: 'image/webp', extension: 'webp', needsHeicConversion: false };
  }
  const brand = heicBrand(bytes);
  if (brand && HEIC_BRANDS.has(brand)) {
    return { kind: 'image', mimeType: 'image/heic', extension: 'heic', needsHeicConversion: true };
  }
  if (startsWith(bytes, PDF)) {
    return {
      kind: 'pdf',
      mimeType: 'application/pdf',
      extension: 'pdf',
      needsHeicConversion: false,
    };
  }

  if (
    startsWith(bytes, ZIP) ||
    startsWith(bytes, ZIP_EMPTY) ||
    startsWith(bytes, OLE) ||
    startsWith(bytes, ELF) ||
    startsWith(bytes, MZ) ||
    startsWith(bytes, GZIP)
  ) {
    throw new AttachmentValidationError('This file type is not allowed as an Attachment', 415);
  }

  const text = decodeUtf8Strict(bytes);
  if (text === null) {
    throw new AttachmentValidationError(
      'Attachment must be a supported image, PDF, or UTF-8 text',
      415,
    );
  }
  if (looksLikeSvg(text)) {
    throw new AttachmentValidationError('SVG Attachments are not allowed', 415);
  }

  const named = textMimeFromName(originalFilename);
  return {
    kind: 'text',
    mimeType: named.mimeType,
    extension: named.extension,
    needsHeicConversion: false,
  };
}
