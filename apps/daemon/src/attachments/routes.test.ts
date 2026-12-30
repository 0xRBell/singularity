import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSqliteStorageProvider, type StorageProvider } from '@singularity/storage';
import { LocalTokenAuthStrategy } from '../auth.js';
import { startDaemonServer, type RunningDaemon } from '../server.js';
import type { ImageProcessor } from './image-processor.js';

const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

describe('Attachment routes', () => {
  let storage: StorageProvider;
  let tempDir: string;
  let running: RunningDaemon | null = null;
  const token = 'attachment-test-token-0123456789abcdef0123456789abcdef';

  beforeEach(async () => {
    storage = createSqliteStorageProvider({ dbPath: ':memory:' });
    await storage.migrate();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'singularity-att-routes-'));
  });

  afterEach(async () => {
    if (running) {
      await running.close();
      running = null;
    }
    await storage.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  async function boot(imageProcessor?: ImageProcessor) {
    running = await startDaemonServer({
      port: 0,
      storage,
      auth: new LocalTokenAuthStrategy(token),
      imageProcessor,
    });
    const wsRoot = path.join(tempDir, 'ws');
    await fetch(`${running.url}/api/v1/system/initialize`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'QA', rootPath: wsRoot }),
    });
    const conv = (await (
      await fetch(`${running.url}/api/v1/conversations`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'channel', title: 'files' }),
      })
    ).json()) as { id: string };
    return { conversationId: conv.id, wsRoot };
  }

  it('uploads, downloads, rejects spoofed files, and deletes staged Attachments', async () => {
    const { conversationId } = await boot();
    const form = new FormData();
    form.set('file', new File([PNG], 'shot.png', { type: 'image/png' }));
    const uploaded = await fetch(
      `${running!.url}/api/v1/conversations/${conversationId}/attachments`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: form,
      },
    );
    expect(uploaded.status).toBe(201);
    const body = (await uploaded.json()) as { attachment: { id: string; filename: string } };

    const download = await fetch(`${running!.url}/api/v1/attachments/${body.attachment.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(download.status).toBe(200);
    expect(download.headers.get('x-content-type-options')).toBe('nosniff');

    const spoof = new FormData();
    spoof.set('file', new File([Buffer.from('<svg></svg>')], 'shot.png', { type: 'image/png' }));
    const rejected = await fetch(
      `${running!.url}/api/v1/conversations/${conversationId}/attachments`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: spoof,
      },
    );
    expect(rejected.status).toBe(415);

    const deleted = await fetch(
      `${running!.url}/api/v1/conversations/${conversationId}/attachments/${body.attachment.id}`,
      { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } },
    );
    expect(deleted.status).toBe(200);
  });

  it('rejects HEIC on hosts without a converter and converts when a processor is configured', async () => {
    const heic = Buffer.alloc(16);
    heic.write('xxxxftypheic', 0, 'ascii');
    const { conversationId } = await boot();
    const form = new FormData();
    form.set('file', new File([heic], 'photo.heic', { type: 'image/heic' }));
    const rejected = await fetch(
      `${running!.url}/api/v1/conversations/${conversationId}/attachments`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: form,
      },
    );
    expect(rejected.status).toBe(415);

    await running!.close();
    running = null;
    const converter: ImageProcessor = {
      async convertHeicToJpeg() {
        return PNG;
      },
      async resizeForDelivery(input, mimeType) {
        return { bytes: input, mimeType };
      },
    };
    const second = await boot(converter);
    const convertedForm = new FormData();
    convertedForm.set('file', new File([heic], 'photo.heic', { type: 'image/heic' }));
    const converted = await fetch(
      `${running!.url}/api/v1/conversations/${second.conversationId}/attachments`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: convertedForm,
      },
    );
    expect(converted.status).toBe(201);
    const payload = (await converted.json()) as {
      attachment: { mimeType: string; filename: string };
    };
    expect(payload.attachment.mimeType).toBe('image/jpeg');
    expect(payload.attachment.filename.endsWith('.jpg')).toBe(true);
  });

  it('binds uploaded Attachments on send and rejects a second bind', async () => {
    const { conversationId } = await boot();
    const form = new FormData();
    form.set('file', new File([PNG], 'shot.png', { type: 'image/png' }));
    const uploaded = await fetch(
      `${running!.url}/api/v1/conversations/${conversationId}/attachments`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: form,
      },
    );
    const body = (await uploaded.json()) as { attachment: { id: string } };
    const sent = await fetch(`${running!.url}/api/v1/conversations/${conversationId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ contentMd: '', attachmentIds: [body.attachment.id] }),
    });
    expect(sent.status).toBe(201);
    const sentBody = (await sent.json()) as {
      userMessage: { attachments?: Array<{ id: string }> };
    };
    expect(sentBody.userMessage.attachments?.[0]?.id).toBe(body.attachment.id);

    const rebound = await fetch(`${running!.url}/api/v1/conversations/${conversationId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ contentMd: 'again', attachmentIds: [body.attachment.id] }),
    });
    expect(rebound.status).toBe(409);
  });
});
