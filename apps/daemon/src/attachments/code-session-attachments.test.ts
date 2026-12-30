import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CodeMessage, ProviderProfile } from '@singularity/contracts';
import {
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

interface CapturedCodePrompt {
  content: string | PromptContentBlock[];
  isolationPolicy?: SpawnSessionParams['isolationPolicy'];
}

function createMockCodeDriver(id = 'mock-code-attachments'): {
  driver: ProviderDriver;
  prompts: CapturedCodePrompt[];
} {
  const prompts: CapturedCodePrompt[] = [];
  const driver: ProviderDriver = {
    id,
    displayName: 'Mock Code Driver',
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
        models: ['mock-model'],
        latencyMs: 5,
        capabilities: {
          supportsLoadSession: false,
          supportsSystemPrompt: 'append',
          supportsMcpStdio: true,
          supportsMcpHttp: true,
          supportsMultimodal: true,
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
          supportsMultimodal: true,
          supportsModelSelection: false,
          supportsPermissionRequests: true,
        },
        async prompt(content: string | PromptContentBlock[], turnId?: string) {
          prompts.push({
            content,
            isolationPolicy: params.isolationPolicy,
          });
          params.onEvent?.({ type: 'message.delta', turnId: turnId ?? 't1', delta: 'Received!' });
          params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't1' });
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

async function waitFor<T>(fn: () => Promise<T | null> | T | null, timeoutMs = 4000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = await fn();
    if (res) return res;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for condition');
}

describe('Code Session Attachments end-to-end', () => {
  let storage: StorageProvider;
  let tempDir: string;
  let running: RunningDaemon | null = null;
  const token = 'code-attachment-test-token-0123456789abcdef0123456789abcdef';

  beforeEach(async () => {
    storage = createSqliteStorageProvider({ dbPath: ':memory:' });
    await storage.migrate();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'singularity-cs-att-'));
  });

  afterEach(async () => {
    if (running) {
      await running.close();
      running = null;
    }
    await storage.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  async function boot(supportsMultimodal = true) {
    const mock = createMockCodeDriver();
    const runtime: ProviderRuntimeAdapter = {
      listDrivers: () => [mock.driver],
      getDriver: (id) => (id === mock.driver.id ? mock.driver : undefined),
    };
    running = await startDaemonServer({
      port: 0,
      storage,
      auth: new LocalTokenAuthStrategy(token),
      runtime,
      appInternalRoot: path.join(tempDir, '.singularity'),
    });
    const wsRoot = path.join(tempDir, 'ws');
    const wsRes = (await (
      await fetch(`${running.url}/api/v1/system/initialize`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'QA', rootPath: wsRoot }),
      })
    ).json()) as { id: string };

    const now = new Date().toISOString();
    const profile: ProviderProfile = {
      id: 'prof_code_att',
      workspaceId: wsRes.id,
      name: 'Mock Multimodal',
      driverId: mock.driver.id,
      commandOverride: null,
      args: [],
      defaultModel: 'mock-model',
      defaultReasoningLevel: null,
      childDefaultModel: null,
      childDefaultReasoningLevel: null,
      authStatus: 'authenticated',
      capabilities: {
        supportsLoadSession: false,
        supportsSystemPrompt: 'append',
        supportsMcpStdio: true,
        supportsMcpHttp: true,
        supportsMultimodal,
        supportsModelSelection: false,
        supportsPermissionRequests: true,
      },
      envSecretRefs: {},
      createdAt: now,
      updatedAt: now,
    };
    await storage.repos.providerProfiles.upsert(profile);
    return { wsRoot, workspaceId: wsRes.id, profile, prompts: mock.prompts };
  }

  it('stages draft attachments, creates a session with attachment-only prompt, delivers multimodal ACP blocks, and cleans up on delete', async () => {
    const { wsRoot, prompts } = await boot(true);

    // Reject spoofed SVG on draft upload
    const spoofForm = new FormData();
    spoofForm.set('file', new File([Buffer.from('<svg></svg>')], 'bad.png', { type: 'image/png' }));
    const spoofRes = await fetch(
      `${running!.url}/api/v1/code-sessions/drafts/draft_abc123/attachments`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: spoofForm,
      },
    );
    expect(spoofRes.status).toBe(415);

    // Upload valid PNG to draft
    const form = new FormData();
    form.set('file', new File([PNG], 'ui-bug.png', { type: 'image/png' }));
    const uploadRes = await fetch(
      `${running!.url}/api/v1/code-sessions/drafts/draft_abc123/attachments`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: form,
      },
    );
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as { attachment: { id: string; filename: string } };
    expect(uploaded.attachment.filename).toBe('ui-bug.png');

    // Download staged draft attachment via unified GET /attachments/:id
    const dlBefore = await fetch(`${running!.url}/api/v1/attachments/${uploaded.attachment.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(dlBefore.status).toBe(200);
    expect(dlBefore.headers.get('content-type')).toBe('image/png');

    // Create Code Session with attachment-only opening prompt
    const createRes = await fetch(`${running!.url}/api/v1/code-sessions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: '',
        attachmentDraftId: 'draft_abc123',
        attachmentIds: [uploaded.attachment.id],
        createWorktree: false,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      codeSession: { id: string; title: string };
      userMessage: CodeMessage;
    };
    expect(created.codeSession.title).toBe('ui-bug.png');
    expect(created.userMessage.attachments?.map((a) => a.id)).toEqual([uploaded.attachment.id]);

    // Wait for ACP turn to receive multimodal prompt blocks
    const captured = await waitFor(() => (prompts.length > 0 ? prompts[0]! : null));
    expect(Array.isArray(captured.content)).toBe(true);
    const blocks = captured.content as PromptContentBlock[];
    expect(blocks.some((b) => b.type === 'resource_link' && b.name === 'ui-bug.png')).toBe(true);
    expect(blocks.some((b) => b.type === 'image' && b.mimeType === 'image/png')).toBe(true);
    expect(captured.isolationPolicy?.conversationReadPaths).toContain(
      path.join(wsRoot, 'code-sessions', created.codeSession.id, 'attachments'),
    );

    // Persisted messages hydrate attachments
    const msgsRes = await fetch(
      `${running!.url}/api/v1/code-sessions/${created.codeSession.id}/messages`,
      {
        headers: { Authorization: `Bearer ${token}` },
      },
    );
    const msgsBody = (await msgsRes.json()) as { messages: CodeMessage[] };
    const humanMsg = msgsBody.messages.find((m) => m.id === created.userMessage.id);
    expect(humanMsg?.attachments?.map((a) => a.filename)).toEqual(['ui-bug.png']);

    // File was moved into session-scoped directory and still downloads via GET /attachments/:id
    const movedFile = path.join(
      wsRoot,
      'code-sessions',
      created.codeSession.id,
      'attachments',
      uploaded.attachment.id,
      'ui-bug.png',
    );
    expect(fs.existsSync(movedFile)).toBe(true);
    const dlAfter = await fetch(`${running!.url}/api/v1/attachments/${uploaded.attachment.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(dlAfter.status).toBe(200);

    // Wait for turn to finish before deleting session
    await waitFor(async () => {
      const detail = (await (
        await fetch(`${running!.url}/api/v1/code-sessions/${created.codeSession.id}`, {
          headers: { Authorization: `Bearer ${token}` },
        })
      ).json()) as { runtimeState: string };
      return detail.runtimeState === 'idle' ? true : null;
    });

    // Deleting Code Session cleans up DB rows and on-disk directory
    const delRes = await fetch(`${running!.url}/api/v1/code-sessions/${created.codeSession.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(delRes.status).toBe(200);
    expect(fs.existsSync(path.join(wsRoot, 'code-sessions', created.codeSession.id))).toBe(false);
    expect(await storage.repos.attachments.getById(uploaded.attachment.id)).toBeNull();
  });

  it('uploads, stages, binds on send, rejects re-bind and cross-session bind, and omits image pixels for non-multimodal providers', async () => {
    const { prompts } = await boot(false);

    // Create two sessions
    const createA = (await (
      await fetch(`${running!.url}/api/v1/code-sessions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'init A', createWorktree: false }),
      })
    ).json()) as { codeSession: { id: string } };

    const createB = (await (
      await fetch(`${running!.url}/api/v1/code-sessions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'init B', createWorktree: false }),
      })
    ).json()) as { codeSession: { id: string } };

    // Wait for initial turns to settle
    await waitFor(async () => {
      const [a, b] = await Promise.all([
        fetch(`${running!.url}/api/v1/code-sessions/${createA.codeSession.id}`, {
          headers: { Authorization: `Bearer ${token}` },
        }).then((r) => r.json() as Promise<{ runtimeState: string }>),
        fetch(`${running!.url}/api/v1/code-sessions/${createB.codeSession.id}`, {
          headers: { Authorization: `Bearer ${token}` },
        }).then((r) => r.json() as Promise<{ runtimeState: string }>),
      ]);
      return a.runtimeState === 'idle' && b.runtimeState === 'idle' ? true : null;
    });

    // Upload image to session A
    const form = new FormData();
    form.set('file', new File([PNG], 'screen.png', { type: 'image/png' }));
    const up = await fetch(
      `${running!.url}/api/v1/code-sessions/${createA.codeSession.id}/attachments`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: form,
      },
    );
    expect(up.status).toBe(201);
    const { attachment } = (await up.json()) as { attachment: { id: string } };

    // Cross-session bind into session B is rejected (400)
    const crossBind = await fetch(
      `${running!.url}/api/v1/code-sessions/${createB.codeSession.id}/messages`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ contentMd: 'steal', attachmentIds: [attachment.id] }),
      },
    );
    expect(crossBind.status).toBe(400);

    // Valid send in session A binds attachment and delivers resource_link without image pixels
    const beforeCount = prompts.length;
    const sendA = await fetch(
      `${running!.url}/api/v1/code-sessions/${createA.codeSession.id}/messages`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ contentMd: 'inspect this', attachmentIds: [attachment.id] }),
      },
    );
    expect(sendA.status).toBe(202);
    const captured = await waitFor(() =>
      prompts.length > beforeCount ? prompts[prompts.length - 1]! : null,
    );
    const blocks = captured.content as PromptContentBlock[];
    expect(blocks.some((b) => b.type === 'resource_link' && b.name === 'screen.png')).toBe(true);
    expect(blocks.some((b) => b.type === 'image')).toBe(false);
    expect(
      blocks.some((b) => b.type === 'text' && b.text.includes('Image pixels were omitted')),
    ).toBe(true);

    // Wait for session A to go idle then verify re-binding returns 409 and bound delete returns 409
    await waitFor(async () => {
      const a = (await (
        await fetch(`${running!.url}/api/v1/code-sessions/${createA.codeSession.id}`, {
          headers: { Authorization: `Bearer ${token}` },
        })
      ).json()) as { runtimeState: string };
      return a.runtimeState === 'idle' ? true : null;
    });

    const rebind = await fetch(
      `${running!.url}/api/v1/code-sessions/${createA.codeSession.id}/messages`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ contentMd: 'again', attachmentIds: [attachment.id] }),
      },
    );
    expect(rebind.status).toBe(409);

    const delBound = await fetch(
      `${running!.url}/api/v1/code-sessions/${createA.codeSession.id}/attachments/${attachment.id}`,
      { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } },
    );
    expect(delBound.status).toBe(409);
  });
});
