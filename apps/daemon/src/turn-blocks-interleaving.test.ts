import { execFile as nodeExecFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type {
  Bot,
  CodeMessage,
  Conversation,
  CreateCodeSessionResponse,
  Message,
  ProviderProfile,
  RegisterProjectResponse,
  SendCodeMessageResponse,
  Workspace,
  WsEventEnvelope,
} from '@singularity/contracts';
import {
  NoopIsolator,
  type AcpSessionHandle,
  type DetectionResult,
  type ProviderDriver,
  type SpawnSessionParams,
} from '@singularity/acp';
import { InMemorySecretStore } from '@singularity/plugins';
import { createSqliteStorageProvider, type StorageProvider } from '@singularity/storage';
import { ensureLocalDaemonToken, LocalTokenAuthStrategy } from './auth.js';
import { GitWorktreeService } from './code/git-worktree.js';
import type { ProviderRuntimeAdapter } from './routes/providers.js';
import { startDaemonServer, type RunningDaemon } from './server.js';

const execFileAsync = promisify(nodeExecFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const res = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return res.stdout.trim();
}

async function initTempGitRepo(baseDir: string, name: string): Promise<string> {
  const repoDir = path.join(baseDir, name);
  await fs.promises.mkdir(repoDir, { recursive: true });
  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'user.email', 'test@singularity.local']);
  await git(repoDir, ['config', 'user.name', 'Test User']);
  await fs.promises.writeFile(path.join(repoDir, 'README.md'), `# ${name}\n`, 'utf8');
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'initial commit']);
  return fs.promises.realpath(repoDir);
}

function createScriptedDriver(
  id: string,
  onPrompt: (
    text: string,
    params: SpawnSessionParams,
    turnId: string | undefined,
    cancelSignal: { cancelled: boolean; onCancel: (cb: () => void) => void },
  ) => Promise<void>,
): ProviderDriver {
  let seq = 0;
  return {
    id,
    displayName: `Scripted ${id}`,
    transport: 'acp-stdio',
    async detectInstallation(): Promise<DetectionResult> {
      return {
        driverId: id,
        installed: true,
        binaryPath: `/usr/local/bin/${id}`,
        version: '1.0.0',
      };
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
          supportsMcpHttp: false,
          supportsMultimodal: false,
          supportsModelSelection: false,
          supportsPermissionRequests: true,
        },
      };
    },
    async spawnSession(params: SpawnSessionParams): Promise<AcpSessionHandle> {
      let cancelCallbacks: Array<() => void> = [];
      const cancelSignal = {
        cancelled: false,
        onCancel: (cb: () => void) => {
          cancelCallbacks.push(cb);
        },
      };
      seq += 1;
      return {
        acpSessionId: `acp_${id}_${seq}`,
        capabilities: {
          supportsLoadSession: false,
          supportsSystemPrompt: 'append',
          supportsMcpStdio: true,
          supportsMcpHttp: false,
          supportsMultimodal: false,
          supportsModelSelection: false,
          supportsPermissionRequests: true,
        },
        async prompt(text: string, turnId?: string) {
          cancelSignal.cancelled = false;
          cancelCallbacks = [];
          await onPrompt(text, params, turnId, cancelSignal);
        },
        async cancel() {
          cancelSignal.cancelled = true;
          for (const cb of cancelCallbacks) cb();
        },
        async close() {},
      };
    },
    async resumeSession(params) {
      return this.spawnSession(params);
    },
  };
}

function waitForWsEvent(
  events: WsEventEnvelope[],
  predicate: (e: WsEventEnvelope) => boolean,
  timeoutMs = 3000,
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
          new Error(
            `Timed out waiting for WS event; got: ${events.map((e) => e.type).join(', ')}`,
          ),
        );
      }
    }, 15);
  });
}

async function connectWs(
  baseUrl: string,
  token: string,
): Promise<{ ws: WebSocket; events: WsEventEnvelope[] }> {
  const events: WsEventEnvelope[] = [];
  const ws = new WebSocket(`${baseUrl.replace(/^http/, 'ws')}/api/v1/ws`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  ws.on('message', (data) => {
    const parsed = JSON.parse(String(data)) as WsEventEnvelope | { type: string };
    if ('seq' in parsed) {
      events.push(parsed as WsEventEnvelope);
    }
  });
  return { ws, events };
}

describe('Milestone 2 — Daemon Interleaving, Finalization & Resume', () => {
  let tmpDir: string;
  let storage: StorageProvider;
  let daemon: RunningDaemon;
  let token: string;
  let baseUrl: string;
  let wsConn: { ws: WebSocket; events: WsEventEnvelope[] } | null = null;
  let promptHandler: (
    text: string,
    params: SpawnSessionParams,
    turnId: string | undefined,
    cancelSignal: { cancelled: boolean; onCancel: (cb: () => void) => void },
  ) => Promise<void>;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'singularity-m2-'));
    storage = createSqliteStorageProvider({ dbPath: path.join(tmpDir, 'singularity.db') });
    await storage.migrate();
    token = ensureLocalDaemonToken(path.join(tmpDir, 'daemon.token'));

    promptHandler = async (_text, params, turnId) => {
      params.onEvent?.({ type: 'message.delta', turnId: turnId ?? 't', delta: 'ok' });
      params.onEvent?.({ type: 'turn.completed', turnId: turnId ?? 't' });
    };

    const driver = createScriptedDriver('mock-acp', (text, params, turnId, cancelSignal) =>
      promptHandler(text, params, turnId, cancelSignal),
    );
    const runtime: ProviderRuntimeAdapter = {
      listDrivers: () => [driver],
      getDriver: (id) => (id === driver.id ? driver : undefined),
    };
    const secretStore = new InMemorySecretStore();
    await secretStore.set('secret:api_key', 'sk-super-secret-value-999');

    daemon = await startDaemonServer({
      host: '127.0.0.1',
      port: 0,
      storage,
      auth: new LocalTokenAuthStrategy(token),
      runtime,
      secretStore,
      isolator: new NoopIsolator(),
      appInternalRoot: path.join(tmpDir, 'internal'),
      gitWorktree: new GitWorktreeService(),
    });
    baseUrl = `http://127.0.0.1:${daemon.port}`;
  });

  afterEach(async () => {
    wsConn?.ws.close();
    wsConn = null;
    await daemon.close();
    await storage.close();
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  async function api<T>(method: string, route: string, body?: unknown): Promise<T> {
    const res = await fetch(`${baseUrl}${route}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${route}: ${text}`);
    }
    return JSON.parse(text) as T;
  }

  async function setupWorkspaceBotAndChat(): Promise<{
    workspace: Workspace;
    profile: ProviderProfile;
    bot: Bot;
    conversation: Conversation;
  }> {
    const wsRoot = path.join(tmpDir, 'workspace');
    await fs.promises.mkdir(wsRoot, { recursive: true });
    const workspace = await api<Workspace>('POST', '/api/v1/system/initialize', {
      name: 'M2 Test Workspace',
      rootPath: wsRoot,
    });
    await api('PUT', '/api/v1/secrets/API_KEY', { value: 'sk-super-secret-value-999' });
    wsConn = await connectWs(baseUrl, token);
    const profile = await api<ProviderProfile>('POST', '/api/v1/providers/profiles', {
      driverId: 'mock-acp',
      name: 'Mock Provider',
    });
    const bot = await api<Bot>('POST', '/api/v1/bots', {
      name: 'Engineer',
      slug: 'engineer',
      avatar: { kind: 'emoji', value: '🛠️' },
      defaultProviderProfileId: profile.id,
      autonomyPolicy: { mode: 'ask', rules: [] },
    });
    const conversation = await api<Conversation>('POST', '/api/v1/conversations', {
      kind: 'direct_chat',
      title: 'Engineer',
      defaultResponderBotId: bot.id,
    });
    return { workspace, profile, bot, conversation };
  }

  it('persists chronological text + tool_call + text blocks with readable contentMd in Bot turns', async () => {
    const { conversation } = await setupWorkspaceBotAndChat();
    promptHandler = async (_text, params, turnId) => {
      const tid = turnId ?? 't1';
      params.onEvent?.({ type: 'message.delta', turnId: tid, delta: 'Checking ' });
      params.onEvent?.({ type: 'message.delta', turnId: tid, delta: 'the logs.' });
      params.onEvent?.({
        type: 'tool.started',
        turnId: tid,
        callId: 'call_1',
        name: 'read_file',
        input: { path: 'app.log' },
      });
      params.onEvent?.({
        type: 'tool.completed',
        turnId: tid,
        callId: 'call_1',
        status: 'completed',
        output: 'clean',
      });
      params.onEvent?.({ type: 'message.delta', turnId: tid, delta: 'Everything looks healthy.' });
      params.onEvent?.({ type: 'turn.completed', turnId: tid });
    };

    const sendRes = await api<{ assistantMessage: Message; turnId: string }>(
      'POST',
      `/api/v1/conversations/${conversation.id}/messages`,
      { contentMd: 'Check the logs' },
    );

    await waitForWsEvent(
      wsConn!.events,
      (e) =>
        e.type === 'turn.completed' &&
        (e.payload as { turnId?: string }).turnId === sendRes.turnId,
    );

    const persisted = await storage.repos.messages.getById(sendRes.assistantMessage.id);
    expect(persisted?.status).toBe('completed');
    expect(persisted?.contentMd).toBe('Checking the logs.\n\nEverything looks healthy.');
    expect(persisted?.blocks).toEqual([
      { kind: 'text', text: 'Checking the logs.' },
      {
        kind: 'tool_call',
        callId: 'call_1',
        name: 'read_file',
        input: { path: 'app.log' },
        status: 'completed',
        output: 'clean',
      },
      { kind: 'text', text: 'Everything looks healthy.' },
    ]);
  });

  it('finalizes in-flight tool_calls to cancelled and broadcasts message snapshot when Bot turn is cancelled mid-tool', async () => {
    const { conversation } = await setupWorkspaceBotAndChat();

    let toolStartedResolve!: () => void;
    const toolStarted = new Promise<void>((r) => {
      toolStartedResolve = r;
    });

    promptHandler = async (_text, params, turnId, cancelSignal) => {
      const tid = turnId ?? 't1';
      params.onEvent?.({ type: 'message.delta', turnId: tid, delta: 'Starting work.' });
      params.onEvent?.({
        type: 'tool.started',
        turnId: tid,
        callId: 'call_done',
        name: 'read_file',
      });
      params.onEvent?.({
        type: 'tool.completed',
        turnId: tid,
        callId: 'call_done',
        status: 'completed',
        output: 'ok',
      });
      params.onEvent?.({
        type: 'tool.started',
        turnId: tid,
        callId: 'call_inflight',
        name: 'run_shell',
      });
      toolStartedResolve();

      await new Promise<void>((resolve) => {
        if (cancelSignal.cancelled) return resolve();
        cancelSignal.onCancel(resolve);
      });
      params.onEvent?.({ type: 'turn.interrupted', turnId: tid, reason: 'cancelled' });
    };

    const sendRes = await api<{ assistantMessage: Message; turnId: string }>(
      'POST',
      `/api/v1/conversations/${conversation.id}/messages`,
      { contentMd: 'Do slow work' },
    );

    await toolStarted;
    await api('POST', `/api/v1/conversations/${conversation.id}/turns/${sendRes.turnId}/cancel`);

    const interruptedEv = await waitForWsEvent(
      wsConn!.events,
      (e) =>
        e.type === 'turn.interrupted' &&
        (e.payload as { turnId?: string }).turnId === sendRes.turnId,
    );
    const payload = interruptedEv.payload as { message?: Message };
    expect(payload.message).toBeDefined();
    expect(payload.message?.status).toBe('interrupted');
    expect(payload.message?.blocks).toEqual([
      { kind: 'text', text: 'Starting work.' },
      { kind: 'tool_call', callId: 'call_done', name: 'read_file', status: 'completed', output: 'ok' },
      { kind: 'tool_call', callId: 'call_inflight', name: 'run_shell', status: 'cancelled' },
    ]);

    const persisted = await storage.repos.messages.getById(sendRes.assistantMessage.id);
    expect(persisted?.status).toBe('interrupted');
    expect(persisted?.blocks).toEqual(payload.message?.blocks);
  });

  it('finalizes in-flight tool_calls to failed, appends redacted error block without mutating contentMd, and strips error block on Resume', async () => {
    const { conversation } = await setupWorkspaceBotAndChat();

    let callCount = 0;
    promptHandler = async (_text, params, turnId) => {
      callCount += 1;
      const tid = turnId ?? 't1';
      if (callCount === 1) {
        params.onEvent?.({ type: 'message.delta', turnId: tid, delta: 'Partial progress.' });
        params.onEvent?.({
          type: 'tool.started',
          turnId: tid,
          callId: 'call_fail',
          name: 'fetch_api',
        });
        params.onEvent?.({
          type: 'turn.failed',
          turnId: tid,
          error: 'Upstream auth failed with token sk-super-secret-value-999',
        });
        return;
      }
      params.onEvent?.({ type: 'message.delta', turnId: tid, delta: 'Finished cleanly.' });
      params.onEvent?.({ type: 'turn.completed', turnId: tid });
    };

    const sendRes = await api<{ assistantMessage: Message; turnId: string }>(
      'POST',
      `/api/v1/conversations/${conversation.id}/messages`,
      { contentMd: 'Call upstream' },
    );

    const failedEv = await waitForWsEvent(
      wsConn!.events,
      (e) =>
        e.type === 'turn.failed' &&
        (e.payload as { turnId?: string }).turnId === sendRes.turnId,
    );
    const failedPayload = failedEv.payload as { error: string; message?: Message };
    expect(failedPayload.error).not.toContain('sk-super-secret-value-999');
    expect(failedPayload.message).toBeDefined();
    expect(failedPayload.message?.status).toBe('failed');
    expect(failedPayload.message?.contentMd).toBe('Partial progress.');
    expect(failedPayload.message?.contentMd).not.toContain('Error:');
    expect(failedPayload.message?.blocks).toEqual([
      { kind: 'text', text: 'Partial progress.' },
      { kind: 'tool_call', callId: 'call_fail', name: 'fetch_api', status: 'failed' },
      { kind: 'error', message: failedPayload.error },
    ]);

    const persistedFailed = await storage.repos.messages.getById(sendRes.assistantMessage.id);
    expect(persistedFailed?.contentMd).toBe('Partial progress.');
    expect(persistedFailed?.blocks).toEqual(failedPayload.message?.blocks);

    // Resume the failed turn: trailing error block must be stripped
    const resumeRes = await api<{ assistantMessage: Message; turnId: string }>(
      'POST',
      `/api/v1/conversations/${conversation.id}/turns/${sendRes.turnId}/resume`,
      { mode: 'resume' },
    );

    await waitForWsEvent(
      wsConn!.events,
      (e) =>
        e.type === 'turn.completed' &&
        (e.payload as { turnId?: string }).turnId === resumeRes.turnId,
    );

    const persistedResumed = await storage.repos.messages.getById(sendRes.assistantMessage.id);
    expect(persistedResumed?.status).toBe('completed');
    expect(persistedResumed?.blocks.some((b) => b.kind === 'error')).toBe(false);
    expect(persistedResumed?.blocks).toEqual([
      { kind: 'text', text: 'Partial progress.' },
      { kind: 'tool_call', callId: 'call_fail', name: 'fetch_api', status: 'failed' },
      { kind: 'text', text: 'Finished cleanly.' },
    ]);
    expect(persistedResumed?.contentMd).toBe('Partial progress.\n\nFinished cleanly.');
  });

  it('persists interleaved blocks and finalizes cancel/fail mid-tool with message snapshots in Code Sessions', async () => {
    const { profile } = await setupWorkspaceBotAndChat();
    const repoPath = await initTempGitRepo(tmpDir, 'demo-repo');
    const reg = await api<RegisterProjectResponse>('POST', '/api/v1/projects', {
      name: 'Demo Repo',
      path: repoPath,
    });
    // 1. Interleaved text + tool_call + text completion on initial Code Session turn
    promptHandler = async (_text, params, turnId) => {
      const tid = turnId ?? 'ct1';
      params.onEvent?.({ type: 'message.delta', turnId: tid, delta: 'Reading README.' });
      params.onEvent?.({
        type: 'tool.started',
        turnId: tid,
        callId: 'c_call_1',
        name: 'read_file',
      });
      params.onEvent?.({
        type: 'tool.completed',
        turnId: tid,
        callId: 'c_call_1',
        status: 'completed',
        output: '# demo-repo',
      });
      params.onEvent?.({ type: 'message.delta', turnId: tid, delta: 'All set.' });
      params.onEvent?.({ type: 'turn.completed', turnId: tid });
    };

    const created = await api<CreateCodeSessionResponse>('POST', '/api/v1/code-sessions', {
      title: 'M2 Code Session',
      projectId: reg.project.id,
      providerProfileId: profile.id,
      prompt: 'Inspect repo',
    });
    const csId = created.codeSession.id;

    await waitForWsEvent(
      wsConn!.events,
      (e) =>
        e.type === 'code_session.turn_completed' &&
        (e.payload as { turnId?: string }).turnId === created.turnId,
    );
    const msg1 = await storage.repos.codeMessages.getByTurnId(csId, created.turnId);
    expect(msg1?.contentMd).toBe('Reading README.\n\nAll set.');
    expect(msg1?.blocks).toEqual([
      { kind: 'text', text: 'Reading README.' },
      {
        kind: 'tool_call',
        callId: 'c_call_1',
        name: 'read_file',
        status: 'completed',
        output: '# demo-repo',
      },
      { kind: 'text', text: 'All set.' },
    ]);

    // 2. Cancel mid-tool
    let csToolStartedResolve!: () => void;
    const csToolStarted = new Promise<void>((r) => {
      csToolStartedResolve = r;
    });
    promptHandler = async (_text, params, turnId, cancelSignal) => {
      const tid = turnId ?? 'ct2';
      params.onEvent?.({ type: 'message.delta', turnId: tid, delta: 'Running build.' });
      params.onEvent?.({
        type: 'tool.started',
        turnId: tid,
        callId: 'c_call_cancel',
        name: 'shell',
      });
      csToolStartedResolve();
      await new Promise<void>((resolve) => {
        if (cancelSignal.cancelled) return resolve();
        cancelSignal.onCancel(resolve);
      });
      params.onEvent?.({ type: 'turn.interrupted', turnId: tid, reason: 'cancelled' });
    };

    const send2 = await api<SendCodeMessageResponse>(
      'POST',
      `/api/v1/code-sessions/${csId}/messages`,
      { contentMd: 'Run build' },
    );
    await csToolStarted;
    await api('POST', `/api/v1/code-sessions/${csId}/stop`);

    const csInterrupted = await waitForWsEvent(
      wsConn!.events,
      (e) =>
        e.type === 'code_session.turn_interrupted' &&
        (e.payload as { turnId?: string }).turnId === send2.turnId,
    );
    const csInterruptedPayload = csInterrupted.payload as { message?: CodeMessage };
    expect(csInterruptedPayload.message?.status).toBe('interrupted');
    expect(csInterruptedPayload.message?.blocks).toEqual([
      { kind: 'text', text: 'Running build.' },
      { kind: 'tool_call', callId: 'c_call_cancel', name: 'shell', status: 'cancelled' },
    ]);

    // Wait briefly for code session turn finally block to release locks
    await new Promise((r) => setTimeout(r, 50));

    // 3. Fail mid-tool
    promptHandler = async (_text, params, turnId) => {
      const tid = turnId ?? 'ct3';
      params.onEvent?.({ type: 'message.delta', turnId: tid, delta: 'Applying patch.' });
      params.onEvent?.({
        type: 'tool.started',
        turnId: tid,
        callId: 'c_call_fail',
        name: 'edit_file',
      });
      params.onEvent?.({
        type: 'turn.failed',
        turnId: tid,
        error: 'Disk full with key sk-super-secret-value-999',
      });
    };

    const send3 = await api<SendCodeMessageResponse>(
      'POST',
      `/api/v1/code-sessions/${csId}/messages`,
      { contentMd: 'Apply patch' },
    );
    const csFailed = await waitForWsEvent(
      wsConn!.events,
      (e) =>
        e.type === 'code_session.turn_failed' &&
        (e.payload as { turnId?: string }).turnId === send3.turnId,
    );
    const csFailedPayload = csFailed.payload as { error: string; message?: CodeMessage };
    expect(csFailedPayload.error).not.toContain('sk-super-secret-value-999');
    expect(csFailedPayload.message?.status).toBe('failed');
    expect(csFailedPayload.message?.contentMd).toBe('Applying patch.');
    expect(csFailedPayload.message?.contentMd).not.toContain('Error:');
    expect(csFailedPayload.message?.blocks).toEqual([
      { kind: 'text', text: 'Applying patch.' },
      { kind: 'tool_call', callId: 'c_call_fail', name: 'edit_file', status: 'failed' },
      { kind: 'error', message: csFailedPayload.error },
    ]);

    const persistedCsFailed = await storage.repos.codeMessages.getByTurnId(csId, send3.turnId);
    expect(persistedCsFailed?.contentMd).toBe('Applying patch.');
    expect(persistedCsFailed?.blocks).toEqual(csFailedPayload.message?.blocks);
  });

  it('resets contentMd and blocks cleanly when retrying a failed turn via mode: retry', async () => {
    const { conversation } = await setupWorkspaceBotAndChat();

    let callCount = 0;
    promptHandler = async (_text, params, turnId) => {
      callCount += 1;
      const tid = turnId ?? 't1';
      if (callCount === 1) {
        params.onEvent?.({ type: 'message.delta', turnId: tid, delta: 'Stale partial output.' });
        params.onEvent?.({
          type: 'tool.started',
          turnId: tid,
          callId: 'call_stale',
          name: 'read_file',
        });
        params.onEvent?.({
          type: 'turn.failed',
          turnId: tid,
          error: 'Temporary outage',
        });
        return;
      }
      params.onEvent?.({ type: 'message.delta', turnId: tid, delta: 'Fresh retry output.' });
      params.onEvent?.({ type: 'turn.completed', turnId: tid });
    };

    const sendRes = await api<{ assistantMessage: Message; turnId: string }>(
      'POST',
      `/api/v1/conversations/${conversation.id}/messages`,
      { contentMd: 'Run flaky task' },
    );

    await waitForWsEvent(
      wsConn!.events,
      (e) =>
        e.type === 'turn.failed' &&
        (e.payload as { turnId?: string }).turnId === sendRes.turnId,
    );

    const retryRes = await api<{ assistantMessage: Message; turnId: string }>(
      'POST',
      `/api/v1/conversations/${conversation.id}/turns/${sendRes.turnId}/resume`,
      { mode: 'retry' },
    );

    expect(retryRes.assistantMessage.id).toBe(sendRes.assistantMessage.id);
    expect(retryRes.assistantMessage.contentMd).toBe('');
    expect(retryRes.assistantMessage.blocks).toEqual([]);

    await waitForWsEvent(
      wsConn!.events,
      (e) =>
        e.type === 'turn.completed' &&
        (e.payload as { turnId?: string }).turnId === retryRes.turnId,
    );

    const persistedRetried = await storage.repos.messages.getById(sendRes.assistantMessage.id);
    expect(persistedRetried?.status).toBe('completed');
    expect(persistedRetried?.contentMd).toBe('Fresh retry output.');
    expect(persistedRetried?.blocks).toEqual([{ kind: 'text', text: 'Fresh retry output.' }]);
  });

  it('redacts secrets in the parent delegation block summary when a delegated turn throws', async () => {
    const { workspace, profile, conversation } = await setupWorkspaceBotAndChat();
    const reviewer = await api<Bot>('POST', '/api/v1/bots', {
      name: 'Reviewer',
      slug: 'reviewer',
      avatar: { kind: 'emoji', value: '🔍' },
      defaultProviderProfileId: profile.id,
      autonomyPolicy: { mode: 'ask', rules: [] },
    });

    const callDelegate = async (
      params: SpawnSessionParams,
      botSlug: string,
      task: string,
    ): Promise<{ status: string; error?: string; summary?: string }> => {
      const harnessCfg = params.mcpServers.find((m) => m.name === 'singularity-harness');
      if (harnessCfg?.transport !== 'http') {
        throw new Error('Missing singularity-harness HTTP MCP server');
      }
      const res = (await (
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
            params: { name: 'delegate_to_bot', arguments: { botSlug, task } },
          }),
        })
      ).json()) as { result: { content: Array<{ text: string }> } };
      return JSON.parse(res.result.content[0]!.text) as {
        status: string;
        error?: string;
        summary?: string;
      };
    };

    promptHandler = async (text, params, turnId) => {
      const tid = turnId ?? 't1';
      if (text.includes('START_DELEGATION_SECRET_TEST')) {
        const res = await callDelegate(params, 'reviewer', 'Ask engineer to verify secret');
        params.onEvent?.({
          type: 'message.delta',
          turnId: tid,
          delta: `Engineer done: ${res.status}`,
        });
        params.onEvent?.({ type: 'turn.completed', turnId: tid });
        return;
      }

      if (text.includes('Ask engineer to verify secret')) {
        // Cyclic delegation back to engineer exercises the isolated fallback catch path
        const res = await callDelegate(params, 'engineer', 'TRIGGER_SECRET_THROW');
        params.onEvent?.({
          type: 'message.delta',
          turnId: tid,
          delta: `Reviewer observed: ${res.status}`,
        });
        params.onEvent?.({ type: 'turn.completed', turnId: tid });
        return;
      }

      if (text.includes('TRIGGER_SECRET_THROW')) {
        throw new Error('Upstream rejected credential sk-super-secret-value-999');
      }

      params.onEvent?.({ type: 'turn.completed', turnId: tid });
    };

    const sendRes = await api<{ assistantMessage: Message; turnId: string }>(
      'POST',
      `/api/v1/conversations/${conversation.id}/messages`,
      { contentMd: 'START_DELEGATION_SECRET_TEST' },
    );

    await waitForWsEvent(
      wsConn!.events,
      (e) =>
        e.type === 'turn.completed' &&
        (e.payload as { turnId?: string }).turnId === sendRes.turnId,
    );

    const reviewerDm = await storage.repos.conversations.findDirectChat(
      workspace.id,
      reviewer.id,
    );
    expect(reviewerDm).not.toBeNull();

    const reviewerMsgs = await storage.repos.messages.listByConversation(reviewerDm!.id);
    const reviewerReply = reviewerMsgs.find(
      (m) => m.actor.kind === 'bot' && m.actor.id === reviewer.id,
    );
    expect(reviewerReply).toBeDefined();

    const delegationBlock = reviewerReply?.blocks.find((b) => b.kind === 'delegation');
    expect(delegationBlock).toBeDefined();
    expect(delegationBlock?.kind === 'delegation' && delegationBlock.status).toBe('failed');
    if (delegationBlock?.kind === 'delegation') {
      expect(delegationBlock.summary).toBeDefined();
      expect(delegationBlock.summary).toContain('Error:');
      expect(delegationBlock.summary).not.toContain('sk-super-secret-value-999');
    }
  });
});
