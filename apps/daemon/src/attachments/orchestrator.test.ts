import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type {
  Bot,
  Conversation,
  Message,
  ProviderProfile,
  WsEventEnvelope,
} from '@singularity/contracts';
import {
  promptContentToText,
  type AcpSessionHandle,
  type DetectionResult,
  type PromptContentBlock,
  type ProviderDriver,
  type SpawnSessionParams,
} from '@singularity/acp';
import { createSqliteStorageProvider, type StorageProvider } from '@singularity/storage';
import { LocalTokenAuthStrategy } from '../auth.js';
import type { ProviderRuntimeAdapter } from '../routes/providers.js';
import { startDaemonServer, type RunningDaemon } from '../server.js';

const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

type CapturedPrompt = {
  botId?: string;
  cwd: string;
  content: string | PromptContentBlock[];
  isolationPolicy?: SpawnSessionParams['isolationPolicy'];
};

function createCapturingDriver(opts: {
  id?: string;
  onPrompt?: (
    content: string | PromptContentBlock[],
    params: SpawnSessionParams,
    turnId: string,
  ) => Promise<void>;
}): { driver: ProviderDriver; prompts: CapturedPrompt[] } {
  const id = opts.id ?? 'mock-attachments';
  const prompts: CapturedPrompt[] = [];
  const driver: ProviderDriver = {
    id,
    displayName: 'Mock Attachments Driver',
    transport: 'acp-stdio',
    async detectInstallation(): Promise<DetectionResult> {
      return { driverId: id, installed: true, binaryPath: '/bin/mock', version: '1.0.0' };
    },
    async checkAuth() {
      return 'authenticated';
    },
    buildAuthFlow() {
      return { kind: 'acp-authenticate' };
    },
    async testConnection() {
      return {
        ok: true,
        authStatus: 'authenticated',
        authMethods: [],
        models: ['mock-model-1'],
        latencyMs: 5,
        capabilities: {
          supportsLoadSession: false,
          supportsSystemPrompt: 'append',
          supportsMcpStdio: true,
          supportsMcpHttp: true,
          supportsMultimodal: false,
          supportsModelSelection: false,
          supportsPermissionRequests: true,
        },
      };
    },
    async spawnSession(params: SpawnSessionParams): Promise<AcpSessionHandle> {
      return {
        acpSessionId: `acp_${id}_${prompts.length}`,
        capabilities: {
          supportsLoadSession: false,
          supportsSystemPrompt: 'append',
          supportsMcpStdio: true,
          supportsMcpHttp: true,
          supportsMultimodal: false,
          supportsModelSelection: false,
          supportsPermissionRequests: true,
        },
        async prompt(content: string | PromptContentBlock[], turnId?: string) {
          prompts.push({
            botId: params.botId ?? undefined,
            cwd: params.cwd,
            content,
            isolationPolicy: params.isolationPolicy,
          });
          if (opts.onPrompt) {
            await opts.onPrompt(content, params, turnId ?? 'turn');
            return;
          }
          params.onEvent?.({
            type: 'message.delta',
            turnId: turnId ?? 'turn',
            delta: `Echo: ${promptContentToText(content)}`,
          });
          params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 'turn' });
        },
        async cancel() {},
        async close() {},
      };
    },
    async resumeSession(params) {
      return this.spawnSession(params);
    },
  };
  return { driver, prompts };
}

function createRuntime(driver: ProviderDriver): ProviderRuntimeAdapter {
  return {
    listDrivers: () => [driver],
    getDriver: (id) => (id === driver.id ? driver : undefined),
  };
}

async function connectWs(
  url: string,
  token: string,
): Promise<{ ws: WebSocket; events: WsEventEnvelope[] }> {
  const events: WsEventEnvelope[] = [];
  const ws = new WebSocket(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  ws.on('message', (data) => {
    const parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
    if (typeof parsed.seq === 'number') {
      events.push(parsed as unknown as WsEventEnvelope);
    }
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  return { ws, events };
}

function waitForWsEvent(
  events: WsEventEnvelope[],
  predicate: (e: WsEventEnvelope) => boolean,
  timeoutMs = 4000,
): Promise<WsEventEnvelope> {
  const existing = events.find(predicate);
  if (existing) return Promise.resolve(existing);
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const timer = setInterval(() => {
      const match = events.find(predicate);
      if (match) {
        clearInterval(timer);
        resolve(match);
      } else if (Date.now() - start > timeoutMs) {
        clearInterval(timer);
        reject(
          new Error(`Timed out waiting for WS event; got: ${events.map((e) => e.type).join(', ')}`),
        );
      }
    }, 15);
  });
}

function promptBlocks(content: string | PromptContentBlock[]): PromptContentBlock[] {
  return typeof content === 'string' ? [{ type: 'text', text: content }] : content;
}

describe('Attachment orchestrator delivery', () => {
  let storage: StorageProvider;
  let tempDir: string;
  let daemon: RunningDaemon | null = null;
  const token = 'attachment-orch-token-0123456789abcdef0123456789abcdef';
  const authHeaders = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };

  beforeEach(async () => {
    storage = createSqliteStorageProvider({ dbPath: ':memory:' });
    await storage.migrate();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'singularity-att-orch-'));
  });

  afterEach(async () => {
    if (daemon) {
      await daemon.close();
      daemon = null;
    }
    await storage.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  async function boot(driver: ProviderDriver) {
    daemon = await startDaemonServer({
      port: 0,
      storage,
      auth: new LocalTokenAuthStrategy(token),
      runtime: createRuntime(driver),
      appInternalRoot: path.join(tempDir, '.singularity'),
    });
    const wsRoot = path.join(tempDir, 'Singularity');
    await fetch(`${daemon.url}/api/v1/system/initialize`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ name: 'Attachments WS', rootPath: wsRoot }),
    });
    const profile = (await (
      await fetch(`${daemon.url}/api/v1/providers/profiles`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ driverId: driver.id, name: 'Attachments Profile' }),
      })
    ).json()) as ProviderProfile;
    const createBot = async (slug: string, name: string) =>
      (await (
        await fetch(`${daemon!.url}/api/v1/bots`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            slug,
            name,
            avatar: { kind: 'emoji', value: '🤖' },
            defaultProviderProfileId: profile.id,
          }),
        })
      ).json()) as Bot;
    return { wsRoot, profile, createBot };
  }

  async function uploadPng(conversationId: string, filename = 'shot.png') {
    const form = new FormData();
    form.set('file', new File([PNG], filename, { type: 'image/png' }));
    const uploaded = await fetch(
      `${daemon!.url}/api/v1/conversations/${conversationId}/attachments`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: form,
      },
    );
    expect(uploaded.status).toBe(201);
    return ((await uploaded.json()) as { attachment: { id: string; filename: string } }).attachment;
  }

  it('delivers unseen Channel Attachments on a later @Bot mention and omits image pixels when multimodal is off', async () => {
    const { driver, prompts } = createCapturingDriver({});
    const { createBot } = await boot(driver);
    const alpha = await createBot('alpha', 'Alpha');
    const channel = (await (
      await fetch(`${daemon!.url}/api/v1/conversations`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          kind: 'channel',
          title: 'files',
          memberBotIds: [alpha.id],
        }),
      })
    ).json()) as Conversation;

    const attachment = await uploadPng(channel.id);
    const silent = await fetch(`${daemon!.url}/api/v1/conversations/${channel.id}/messages`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ contentMd: '', attachmentIds: [attachment.id] }),
    });
    expect(silent.status).toBe(201);
    expect(prompts).toHaveLength(0);

    const wsUrl = daemon!.url.replace('http://', 'ws://') + '/api/v1/ws';
    const { ws, events } = await connectWs(wsUrl, token);
    const mentioned = (await (
      await fetch(`${daemon!.url}/api/v1/conversations/${channel.id}/messages`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ contentMd: '@alpha please review' }),
      })
    ).json()) as { turnId: string };
    await waitForWsEvent(
      events,
      (e) =>
        e.type === 'turn.completed' &&
        (e.payload as { turnId: string }).turnId === mentioned.turnId,
    );
    ws.close();

    expect(prompts).toHaveLength(1);
    const blocks = promptBlocks(prompts[0]!.content);
    expect(
      blocks.some((block) => block.type === 'resource_link' && block.name === 'shot.png'),
    ).toBe(true);
    expect(blocks.some((block) => block.type === 'image')).toBe(false);
    expect(
      blocks.some(
        (block) => block.type === 'text' && block.text.includes('Image pixels were omitted'),
      ),
    ).toBe(true);
    expect(await storage.repos.attachments.listUnseenForBot(alpha.id, [channel.id])).toHaveLength(
      0,
    );
  });

  it('does not mark Attachments delivered after a failed turn so Retry re-delivers them', async () => {
    let failNext = true;
    const { driver, prompts } = createCapturingDriver({
      async onPrompt(content, params, turnId) {
        if (failNext) {
          failNext = false;
          params.onEvent?.({ type: 'turn.failed', turnId, error: 'provider down' });
          return;
        }
        params.onEvent?.({
          type: 'message.delta',
          turnId,
          delta: `Echo: ${promptContentToText(content)}`,
        });
        params.onEvent?.({ type: 'turn.completed', turnId });
      },
    });
    const { createBot } = await boot(driver);
    const alpha = await createBot('alpha', 'Alpha');
    const dm = (await (
      await fetch(`${daemon!.url}/api/v1/conversations`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ kind: 'direct_chat', botId: alpha.id }),
      })
    ).json()) as Conversation;

    const attachment = await uploadPng(dm.id);
    const wsUrl = daemon!.url.replace('http://', 'ws://') + '/api/v1/ws';
    const { ws, events } = await connectWs(wsUrl, token);
    const sent = (await (
      await fetch(`${daemon!.url}/api/v1/conversations/${dm.id}/messages`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ contentMd: 'see file', attachmentIds: [attachment.id] }),
      })
    ).json()) as { turnId: string; assistantMessage: Message };
    await waitForWsEvent(
      events,
      (e) => e.type === 'turn.failed' && (e.payload as { turnId: string }).turnId === sent.turnId,
    );
    expect(await storage.repos.attachments.listUnseenForBot(alpha.id, [dm.id])).toHaveLength(1);

    const retry = (await (
      await fetch(`${daemon!.url}/api/v1/conversations/${dm.id}/turns/${sent.turnId}/resume`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ mode: 'retry' }),
      })
    ).json()) as { turnId: string };
    await waitForWsEvent(
      events,
      (e) =>
        e.type === 'turn.completed' && (e.payload as { turnId: string }).turnId === retry.turnId,
    );
    ws.close();

    expect(prompts.length).toBeGreaterThanOrEqual(2);
    const retryBlocks = promptBlocks(prompts[prompts.length - 1]!.content);
    expect(retryBlocks.some((block) => block.type === 'resource_link')).toBe(true);
    expect(await storage.repos.attachments.listUnseenForBot(alpha.id, [dm.id])).toHaveLength(0);
  });

  it('grants delegate_to_bot read access only to forwarded Attachment files', async () => {
    const { driver, prompts } = createCapturingDriver({
      async onPrompt(content, params, turnId) {
        const text = promptContentToText(content);
        const harnessCfg = params.mcpServers.find((m) => m.name === 'singularity-harness');
        if (
          params.cwd.endsWith('/alpha') &&
          text.includes('DELEGATE_FILE') &&
          harnessCfg?.transport === 'http'
        ) {
          await fetch(harnessCfg.url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: harnessCfg.headers.Authorization!,
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: {
                name: 'delegate_to_bot',
                arguments: { botSlug: 'beta', task: 'Inspect the attached file' },
              },
            }),
          });
        }
        params.onEvent?.({
          type: 'message.delta',
          turnId,
          delta: `Echo: ${text}`,
        });
        params.onEvent?.({ type: 'turn.completed', turnId });
      },
    });
    const { createBot } = await boot(driver);
    const alpha = await createBot('alpha', 'Alpha');
    await createBot('beta', 'Beta');
    const dm = (await (
      await fetch(`${daemon!.url}/api/v1/conversations`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ kind: 'direct_chat', botId: alpha.id }),
      })
    ).json()) as Conversation;
    const attachment = await uploadPng(dm.id, 'notes.png');

    const wsUrl = daemon!.url.replace('http://', 'ws://') + '/api/v1/ws';
    const { ws, events } = await connectWs(wsUrl, token);
    const sent = (await (
      await fetch(`${daemon!.url}/api/v1/conversations/${dm.id}/messages`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ contentMd: 'DELEGATE_FILE', attachmentIds: [attachment.id] }),
      })
    ).json()) as { turnId: string };
    await waitForWsEvent(
      events,
      (e) =>
        e.type === 'turn.completed' && (e.payload as { turnId: string }).turnId === sent.turnId,
    );
    ws.close();

    const betaPrompt = prompts.find((item) => item.cwd.endsWith('/beta'));
    expect(betaPrompt).toBeTruthy();
    const blocks = promptBlocks(betaPrompt!.content);
    expect(
      blocks.some((block) => block.type === 'resource_link' && block.name === 'notes.png'),
    ).toBe(true);
    const grants = betaPrompt!.isolationPolicy?.conversationReadPaths ?? [];
    expect(grants.some((grant) => grant.endsWith(`/attachments/${attachment.id}/notes.png`))).toBe(
      true,
    );
    expect(grants.some((grant) => grant.endsWith(`/conversations/${dm.id}`))).toBe(false);
  });
});
