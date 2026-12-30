import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const ATTACHMENT_DELIVERY_MAX_EDGE = 2048;
export const ATTACHMENT_DELIVERY_MAX_BYTES = 4 * 1024 * 1024;

export interface ImageProcessor {
  convertHeicToJpeg(input: Buffer): Promise<Buffer>;
  resizeForDelivery(input: Buffer, mimeType: string): Promise<{ bytes: Buffer; mimeType: string }>;
}

export class UnsupportedImageProcessor implements ImageProcessor {
  async convertHeicToJpeg(): Promise<Buffer> {
    throw new Error('HEIC conversion is unavailable on this host');
  }

  async resizeForDelivery(
    input: Buffer,
    mimeType: string,
  ): Promise<{ bytes: Buffer; mimeType: string }> {
    return { bytes: input, mimeType };
  }
}

async function withTempFile(
  bytes: Buffer,
  ext: string,
  fn: (filePath: string) => Promise<void>,
): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'singularity-att-'));
  const filePath = path.join(dir, `image.${ext}`);
  try {
    await fs.writeFile(filePath, bytes);
    await fn(filePath);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

export class SipsImageProcessor implements ImageProcessor {
  async convertHeicToJpeg(input: Buffer): Promise<Buffer> {
    let output: Buffer | null = null;
    await withTempFile(input, 'heic', async (inputPath) => {
      const outputPath = `${inputPath}.jpg`;
      await execFileAsync('/usr/bin/sips', [
        '-s',
        'format',
        'jpeg',
        inputPath,
        '--out',
        outputPath,
      ]);
      output = await fs.readFile(outputPath);
    });
    if (!output) {
      throw new Error('HEIC conversion produced no output');
    }
    return output;
  }

  async resizeForDelivery(
    input: Buffer,
    mimeType: string,
  ): Promise<{ bytes: Buffer; mimeType: string }> {
    if (input.length <= ATTACHMENT_DELIVERY_MAX_BYTES) {
      const size = readImageSize(input);
      if (!size || Math.max(size.width, size.height) <= ATTACHMENT_DELIVERY_MAX_EDGE) {
        return { bytes: input, mimeType };
      }
    }

    let output: Buffer | null = null;
    const ext = mimeType === 'image/png' ? 'png' : mimeType === 'image/webp' ? 'webp' : 'jpg';
    await withTempFile(input, ext, async (inputPath) => {
      const outputPath = `${inputPath}.delivery.jpg`;
      await execFileAsync('/usr/bin/sips', [
        '-Z',
        String(ATTACHMENT_DELIVERY_MAX_EDGE),
        '-s',
        'format',
        'jpeg',
        '-s',
        'formatOptions',
        '80',
        inputPath,
        '--out',
        outputPath,
      ]);
      output = await fs.readFile(outputPath);
      if (output.length > ATTACHMENT_DELIVERY_MAX_BYTES) {
        await execFileAsync('/usr/bin/sips', [
          '-s',
          'format',
          'jpeg',
          '-s',
          'formatOptions',
          '60',
          outputPath,
          '--out',
          outputPath,
        ]);
        output = await fs.readFile(outputPath);
      }
    });
    if (!output) {
      throw new Error('Image delivery resize produced no output');
    }
    return { bytes: output, mimeType: 'image/jpeg' };
  }
}

export function createDefaultImageProcessor(): ImageProcessor {
  return process.platform === 'darwin' ? new SipsImageProcessor() : new UnsupportedImageProcessor();
}

export function readImageSize(buf: Buffer): { width: number; height: number } | null {
  if (
    buf.length >= 24 &&
    buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf.length >= 10 && buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) break;
      const marker = buf[offset + 1];
      const length = buf.readUInt16BE(offset + 2);
      if (marker !== undefined && marker >= 0xc0 && marker <= 0xc3) {
        return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
      }
      offset += 2 + length;
    }
  }
  if (
    buf.length >= 10 &&
    (buf.subarray(0, 6).toString('ascii') === 'GIF87a' ||
      buf.subarray(0, 6).toString('ascii') === 'GIF89a')
  ) {
    return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  return null;
}
