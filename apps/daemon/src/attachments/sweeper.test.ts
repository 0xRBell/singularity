import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSqliteStorageProvider, type StorageProvider } from '@singularity/storage';
import { AttachmentSweeper } from './sweeper.js';

describe('AttachmentSweeper', () => {
  let storage: StorageProvider;
  let tempDir: string;

  beforeEach(async () => {
    storage = createSqliteStorageProvider({ dbPath: ':memory:' });
    await storage.migrate();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'singularity-sweeper-'));
  });

  afterEach(async () => {
    await storage.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('deletes expired staged Attachments and their directories', async () => {
    const now = new Date().toISOString();
    await storage.repos.workspaces.upsert({
      id: 'ws_1',
      name: 'QA',
      rootPath: tempDir,
      baseSystemPrompt: '',
      initialized: true,
      isolationGlobalEnabled: false,
      maxAutonomousHops: 6,
      settings: {
        keepDaemonOnQuit: true,
        launchAtLogin: false,
        webhookPort: 43020,
        tunnelProvider: 'none',
        tunnelConfig: {},
        userAgentsEnabled: true,
        codeSpawnPause: 8,
        botAutonomousCycleLimit: 6,
        autoVacuumMergedPullRequests: true,
        agentIdleVacuumHours: 24,
      },
      createdAt: now,
      updatedAt: now,
    });
    await storage.repos.conversations.upsert({
      id: 'conv_1',
      workspaceId: 'ws_1',
      kind: 'channel',
      title: 'files',
      topic: '',
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: null,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    const dir = path.join(tempDir, 'conversations', 'conv_1', 'attachments', 'att_old');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'old.txt'), 'expired');
    await storage.repos.attachments.insertStaged({
      id: 'att_old',
      workspaceId: 'ws_1',
      conversationId: 'conv_1',
      messageId: null,
      filename: 'old.txt',
      mimeType: 'text/plain',
      kind: 'text',
      byteSize: 7,
      relativePath: 'conversations/conv_1/attachments/att_old/old.txt',
      createdAt: now,
      expiresAt: '2000-01-01T00:00:00.000Z',
    });

    const removed = await new AttachmentSweeper(storage).sweep();
    expect(removed).toBe(1);
    expect(await storage.repos.attachments.getById('att_old')).toBeNull();
    expect(fs.existsSync(dir)).toBe(false);
  });
});
