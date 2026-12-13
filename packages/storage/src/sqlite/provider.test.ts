import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_APP_BASE_PROMPT } from '@singularity/contracts';
import type { StorageProvider } from '../repositories.js';
import { createSqliteStorageProvider } from './provider.js';

describe('SqliteStorageProvider', () => {
  let storage: StorageProvider;
  const now = '2026-12-13T12:00:00.000Z';

  beforeEach(async () => {
    storage = createSqliteStorageProvider({ dbPath: ':memory:' });
    await storage.migrate();
  });

  afterEach(async () => {
    await storage.close();
  });

  it('persists workspaces, provider profiles, bots, conversations, and searches messages via FTS5', async () => {
    await storage.repos.workspaces.upsert({
      id: 'ws_1',
      name: 'Default Workspace',
      rootPath: '/tmp/singularity',
      baseSystemPrompt: DEFAULT_APP_BASE_PROMPT,
      maxAutonomousHops: 6,
      isolationGlobalEnabled: true,
      settings: {
        keepDaemonOnQuit: true,
        launchAtLogin: false,
        webhookPort: 43020,
        tunnelProvider: 'none',
        tunnelConfig: {},
      },
      initialized: true,
      createdAt: now,
      updatedAt: now,
    });

    const ws = await storage.repos.workspaces.getDefault();
    expect(ws?.id).toBe('ws_1');

    await storage.repos.providerProfiles.upsert({
      id: 'prof_1',
      workspaceId: 'ws_1',
      driverId: 'agy',
      name: 'Antigravity Personal',
      commandOverride: null,
      args: ['acp', '--stdio'],
      defaultModel: null,
      envSecretRefs: {},
      capabilities: {
        supportsLoadSession: true,
        supportsSystemPrompt: 'append',
        supportsMcpStdio: true,
        supportsMcpHttp: false,
        supportsMultimodal: true,
        supportsModelSelection: true,
        supportsPermissionRequests: true,
      },
      authStatus: 'authenticated',
      createdAt: now,
      updatedAt: now,
    });

    await storage.repos.bots.upsert({
      id: 'bot_1',
      workspaceId: 'ws_1',
      slug: 'researcher',
      name: 'Researcher',
      description: 'Deep market and technical research',
      avatar: { kind: 'icon', value: 'search' },
      defaultProviderProfileId: 'prof_1',
      defaultModel: null,
      instructions: 'Cite primary sources.',
      overrideBasePrompt: false,
      autonomyPolicy: { mode: 'workspace_auto', rules: [] },
      isolationEnabled: true,
      mcpOverrides: {},
      skillOverrides: {},
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    const bot = await storage.repos.bots.getBySlug('ws_1', 'researcher');
    expect(bot?.name).toBe('Researcher');

    await storage.repos.conversations.upsert({
      id: 'conv_1',
      workspaceId: 'ws_1',
      kind: 'channel',
      title: 'launch',
      topic: 'Product launch coordination',
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: null,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    await storage.repos.messages.upsert({
      id: 'msg_1',
      workspaceId: 'ws_1',
      conversationId: 'conv_1',
      actor: { kind: 'bot', id: 'bot_1', displayName: 'Researcher' },
      turnId: 'turn_1',
      providerProfileId: 'prof_1',
      status: 'streaming',
      contentMd: 'Completed competitive pricing matrix for Singularity launch.',
      blocks: [],
      traceId: 'trace_1',
      hopCount: 0,
      parentDelegationId: null,
      createdAt: now,
      updatedAt: now,
    });

    const hits = await storage.repos.messages.search('ws_1', 'pricing');
    expect(hits).toHaveLength(1);
    expect(hits[0]?.messageId).toBe('msg_1');

    const interrupted = await storage.repos.messages.markInFlightInterrupted('ws_1');
    expect(interrupted).toBe(1);
    const updated = await storage.repos.messages.getById('msg_1');
    expect(updated?.status).toBe('interrupted');
  });
});
