import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Conversation, ProviderProfile } from '@singularity/contracts';
import { createSqliteStorageProvider, type StorageProvider } from '@singularity/storage';
import { buildAttachmentDeliveryPlan } from './delivery.js';
import type { ImageProcessor } from './image-processor.js';

const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

describe('Attachment delivery plan', () => {
  let storage: StorageProvider;
  let tempDir: string;

  beforeEach(async () => {
    storage = createSqliteStorageProvider({ dbPath: ':memory:' });
    await storage.migrate();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'singularity-delivery-'));
  });

  afterEach(async () => {
    await storage.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('emits resource links and omits image pixels when multimodal is off', async () => {
    const now = new Date().toISOString();
    const conversation: Conversation = {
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
    };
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
    await storage.repos.conversations.upsert(conversation);
    await storage.repos.messages.upsert({
      id: 'msg_1',
      workspaceId: 'ws_1',
      conversationId: 'conv_1',
      actor: { kind: 'human', id: 'human_local' },
      turnId: null,
      providerProfileId: null,
      status: 'completed',
      contentMd: '',
      blocks: [],
      attachments: [],
      traceId: null,
      hopCount: 0,
      parentDelegationId: null,
      createdAt: now,
      updatedAt: now,
    });
    const dir = path.join(tempDir, 'conversations', 'conv_1', 'attachments', 'att_1');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'shot.png'), PNG);
    await storage.repos.attachments.insertStaged({
      id: 'att_1',
      workspaceId: 'ws_1',
      conversationId: 'conv_1',
      messageId: null,
      filename: 'shot.png',
      mimeType: 'image/png',
      kind: 'image',
      byteSize: PNG.length,
      relativePath: 'conversations/conv_1/attachments/att_1/shot.png',
      createdAt: now,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    await storage.repos.attachments.bindToMessage({
      workspaceId: 'ws_1',
      conversationId: 'conv_1',
      messageId: 'msg_1',
      attachmentIds: ['att_1'],
      nowIso: now,
    });

    const processor: ImageProcessor = {
      async convertHeicToJpeg(input) {
        return input;
      },
      async resizeForDelivery(input, mimeType) {
        return { bytes: input, mimeType };
      },
    };
    const profile = {
      id: 'prof_1',
      capabilities: { supportsMultimodal: false },
    } as ProviderProfile;

    const plan = await buildAttachmentDeliveryPlan({
      storage,
      imageProcessor: processor,
      workspaceRoot: tempDir,
      botId: 'bot_1',
      conversation,
      profile,
    });
    expect(plan.promptBlocks.some((block) => block.type === 'resource_link')).toBe(true);
    expect(plan.promptBlocks.some((block) => block.type === 'image')).toBe(false);
    expect(
      plan.promptBlocks.some(
        (block) => block.type === 'text' && block.text.includes('Image pixels were omitted'),
      ),
    ).toBe(true);
  });
});
