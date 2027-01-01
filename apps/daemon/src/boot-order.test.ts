import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import {
  ProviderModelCatalogSchema,
  WorkspaceSettingsSchema,
  type Message,
  type Workspace,
} from '@singularity/contracts';
import {
  createSqliteStorageProvider,
  initWorkspaceFilesystem,
  type StorageProvider,
} from '@singularity/storage';
import { LocalTokenAuthStrategy } from './auth.js';
import { bootDaemonRuntime } from './index.js';
import type { RunningDaemon } from './server.js';

async function reservePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
  return port;
}

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port }, () => {
      socket.end();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for boot recovery to start');
}

describe('daemon boot order', () => {
  let storage: StorageProvider;
  let tmpDir: string;
  let workspace: Workspace;
  let daemon: RunningDaemon | null = null;
  const token = 'boot-order-test-token-0123456789abcdef01234567';

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'singularity-boot-order-'));
    const workspaceRoot = path.join(tmpDir, 'workspace');
    await initWorkspaceFilesystem(workspaceRoot);
    storage = createSqliteStorageProvider({ dbPath: path.join(tmpDir, 'singularity.db') });
    await storage.migrate();

    const now = '2026-12-31T12:00:00.000Z';
    workspace = await storage.repos.workspaces.upsert({
      id: 'ws_boot',
      name: 'Boot Workspace',
      rootPath: workspaceRoot,
      baseSystemPrompt: 'Base',
      maxAutonomousHops: 6,
      isolationGlobalEnabled: true,
      settings: WorkspaceSettingsSchema.parse({}),
      initialized: true,
      createdAt: now,
      updatedAt: now,
    });

    await storage.repos.providerProfiles.upsert({
      id: 'prof_boot',
      workspaceId: workspace.id,
      driverId: 'agy',
      name: 'Antigravity',
      commandOverride: null,
      args: ['acp', '--stdio'],
      defaultModel: null,
      defaultReasoningLevel: null,
      envSecretRefs: {},
      capabilities: {
        supportsLoadSession: true,
        supportsSystemPrompt: 'append',
        supportsMcpStdio: true,
        supportsMcpHttp: false,
        supportsMultimodal: false,
        supportsModelSelection: false,
        supportsReasoningSelection: false,
        supportsPermissionRequests: true,
      },
      modelCatalog: ProviderModelCatalogSchema.parse({ models: [] }),
      authStatus: 'authenticated',
      createdAt: now,
      updatedAt: now,
    });

    await storage.repos.bots.upsert({
      id: 'bot_boot',
      workspaceId: workspace.id,
      slug: 'researcher',
      name: 'Researcher',
      description: 'Researcher bot',
      avatar: { kind: 'emoji', value: '🔬' },
      defaultProviderProfileId: 'prof_boot',
      defaultModel: null,
      defaultReasoningLevel: null,
      instructions: '',
      overrideBasePrompt: false,
      autonomyPolicy: { mode: 'workspace_auto', rules: [] },
      isolationEnabled: true,
      mcpOverrides: {},
      skillOverrides: {},
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    await storage.repos.conversations.upsert({
      id: 'conv_boot',
      workspaceId: workspace.id,
      kind: 'direct_chat',
      title: 'Researcher',
      topic: '',
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: 'bot_boot',
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    await storage.repos.messages.upsert({
      id: 'msg_streaming',
      workspaceId: workspace.id,
      conversationId: 'conv_boot',
      actor: { kind: 'bot', id: 'bot_boot' },
      turnId: 'turn_crashed',
      providerProfileId: 'prof_boot',
      status: 'streaming',
      contentMd: 'Half-streamed answer before restart',
      blocks: [{ kind: 'thought', text: 'Working...' }],
      traceId: null,
      hopCount: 0,
      parentDelegationId: null,
      createdAt: now,
      updatedAt: now,
    });

    await storage.repos.memoryGardenRuns.upsert({
      id: 'mg_running',
      workspaceId: workspace.id,
      botId: 'bot_boot',
      trigger: 'scheduled',
      status: 'running',
      summary: '',
      filesUpdated: 0,
      filesArchived: 0,
      contradictionsFlagged: 0,
      error: null,
      startedAt: now,
      finishedAt: null,
    });
  });

  afterEach(async () => {
    if (daemon) {
      await daemon.close();
      daemon = null;
    }
    await storage.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('finishes boot recovery before HTTP, WebSocket, webhook, or Memory Gardener accept work', async () => {
    const controlPort = await reservePort();
    const webhookPort = await reservePort();

    let releaseRecovery: (() => void) | undefined;
    const recoveryGate = new Promise<void>((resolve) => {
      releaseRecovery = resolve;
    });
    let recoveryStarted = false;
    const originalMark = storage.repos.messages.markInFlightInterrupted.bind(
      storage.repos.messages,
    );
    storage.repos.messages.markInFlightInterrupted = async (workspaceId: string) => {
      recoveryStarted = true;
      await recoveryGate;
      return originalMark(workspaceId);
    };

    const bootPromise = bootDaemonRuntime({
      storage,
      workspace,
      server: {
        host: '127.0.0.1',
        port: controlPort,
        webhookPort,
        storage,
        auth: new LocalTokenAuthStrategy(token, workspace.id),
        secretStoreBackend: 'memory',
        appInternalRoot: path.join(tmpDir, '.singularity'),
        webDir: null,
      },
    });

    await waitFor(() => recoveryStarted);

    expect(await canConnect(controlPort)).toBe(false);
    expect(await canConnect(webhookPort)).toBe(false);
    expect((await storage.repos.messages.getById('msg_streaming'))?.status).toBe('streaming');
    expect((await storage.repos.memoryGardenRuns.getById('mg_running'))?.status).toBe('running');

    const wsFailed = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${controlPort}/api/v1/ws`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const timer = setTimeout(() => {
        ws.terminate();
        resolve(true);
      }, 1000);
      ws.once('open', () => {
        clearTimeout(timer);
        ws.close();
        resolve(false);
      });
      ws.once('error', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    expect(wsFailed).toBe(true);

    releaseRecovery?.();
    const booted = await bootPromise;
    daemon = booted.daemon;

    expect(booted.recovery?.interruptedMessages).toBe(1);
    expect(daemon.port).toBe(controlPort);
    expect(daemon.webhookPort).toBe(webhookPort);

    const messagesRes = await fetch(`${daemon.url}/api/v1/conversations/conv_boot/messages`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(messagesRes.status).toBe(200);
    const body = (await messagesRes.json()) as { messages: Message[] };
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0]?.id).toBe('msg_streaming');
    expect(body.messages[0]?.status).toBe('interrupted');
    expect(body.messages[0]?.contentMd).toBe('Half-streamed answer before restart');

    const webhookHealth = await fetch(`http://127.0.0.1:${webhookPort}/health`);
    expect(webhookHealth.status).toBe(200);

    const gardenRun = await storage.repos.memoryGardenRuns.getById('mg_running');
    expect(gardenRun?.status).toBe('failed');
    expect(gardenRun?.error).toBe('Interrupted by daemon restart');
  });
});
