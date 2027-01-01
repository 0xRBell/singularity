import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type {
  Approval,
  Bot,
  Conversation,
  Message,
  ProviderProfile,
  Workspace,
  WsEventEnvelope,
} from '@singularity/contracts';
import type {
  AcpSessionHandle,
  DetectionResult,
  ProviderDriver,
  SpawnSessionParams,
} from '@singularity/acp';
import { createSqliteStorageProvider, type StorageProvider } from '@singularity/storage';
import { ensureLocalDaemonToken, LocalTokenAuthStrategy } from './auth.js';
import type { ProviderRuntimeAdapter } from './routes/providers.js';
import { createDaemonApp, startDaemonServer, type RunningDaemon } from './server.js';

function createMockDriver(opts?: {
  id?: string;
  displayName?: string;
  onPrompt?: (
    text: string,
    params: SpawnSessionParams,
    turnId?: string,
    cancelSignal?: { cancelled: boolean; onCancel: (cb: () => void) => void },
  ) => Promise<void>;
  onSpawn?: (params: SpawnSessionParams) => void;
}): ProviderDriver {
  const id = opts?.id ?? 'mock-acp';
  return {
    id,
    displayName: opts?.displayName ?? 'Mock ACP Driver',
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
        models: ['mock-model-1'],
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
      opts?.onSpawn?.(params);
      let cancelCallbacks: Array<() => void> = [];
      const cancelSignal = {
        cancelled: false,
        onCancel: (cb: () => void) => {
          cancelCallbacks.push(cb);
        },
      };

      return {
        acpSessionId: `acp_sess_${id}`,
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
          if (opts?.onPrompt) {
            await opts.onPrompt(text, params, turnId, cancelSignal);
            return;
          }
          params.onEvent?.({
            type: 'message.delta',
            turnId: turnId ?? 't1',
            delta: `Echo: ${text}`,
          });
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

function createRuntimeAdapter(...drivers: ProviderDriver[]): ProviderRuntimeAdapter {
  return {
    listDrivers: () => drivers,
    getDriver: (id) => drivers.find((d) => d.id === id),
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
          new Error(`Timed out waiting for WS event; got: ${events.map((e) => e.type).join(', ')}`),
        );
      }
    }, 15);
  });
}

async function connectWs(
  url: string,
  token: string,
): Promise<{ ws: WebSocket; events: WsEventEnvelope[]; rawFrames: unknown[] }> {
  const events: WsEventEnvelope[] = [];
  const rawFrames: unknown[] = [];
  const ws = new WebSocket(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  ws.on('message', (data) => {
    const parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
    rawFrames.push(parsed);
    if (typeof parsed.seq === 'number') {
      events.push(parsed as unknown as WsEventEnvelope);
    }
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  return { ws, events, rawFrames };
}

describe('Daemon Control Plane API', () => {
  let storage: StorageProvider;
  let tempDir: string;
  let runningDaemon: RunningDaemon | null = null;
  const token = 'test-local-token-0123456789abcdef0123456789abcdef';

  beforeEach(async () => {
    storage = createSqliteStorageProvider({ dbPath: ':memory:' });
    await storage.migrate();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'singularity-daemon-test-'));
  });

  afterEach(async () => {
    if (runningDaemon) {
      await runningDaemon.close();
      runningDaemon = null;
    }
    await storage.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('rejects unauthenticated requests, persists 0600 local token, and serves health', async () => {
    const tokenPath = path.join(tempDir, 'daemon.token');
    const created = ensureLocalDaemonToken(tokenPath);
    expect(created.length).toBe(64);
    expect(ensureLocalDaemonToken(tokenPath)).toBe(created);
    expect(fs.statSync(tokenPath).mode & 0o777).toBe(0o600);

    const app = createDaemonApp({
      port: 0,
      storage,
      auth: new LocalTokenAuthStrategy(token),
    });

    const unauth = await app.request('/api/v1/system/health');
    expect(unauth.status).toBe(401);

    const badBearer = await app.request('/api/v1/system/health', {
      headers: { Authorization: 'Bearer wrong-token' },
    });
    expect(badBearer.status).toBe(401);

    const notFound = await app.request('/api/v1/does-not-exist', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(notFound.status).toBe(404);
    expect((await notFound.json()) as { error: string }).toEqual({ error: 'Not found' });

    const authed = await app.request('/api/v1/system/health', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(authed.status).toBe(200);
    const body = (await authed.json()) as {
      ok: boolean;
      initialized: boolean;
      storageAdapter: string;
    };
    expect(body.ok).toBe(true);
    expect(body.initialized).toBe(false);
    expect(body.storageAdapter).toBe('sqlite');
  });

  it('deletes only an idle Channel and its Threads, messages, and members', async () => {
    const app = createDaemonApp({ port: 0, storage, auth: new LocalTokenAuthStrategy(token) });
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const init = await app.request('/api/v1/system/initialize', {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Delete test', rootPath: path.join(tempDir, 'workspace') }),
    });
    expect(init.status).toBe(200);
    const base = '/api/v1/conversations';
    const create = async (input: Record<string, string>) => {
      const res = await app.request(base, { method: 'POST', headers, body: JSON.stringify(input) });
      expect(res.status).toBe(201);
      return (await res.json()) as Conversation;
    };
    const channel = await create({ kind: 'channel', title: 'Temporary' });
    const sibling = await create({ kind: 'channel', title: 'Keep' });
    const thread = await create({ kind: 'thread', parentConversationId: channel.id });
    const nested = await create({ kind: 'thread', parentConversationId: thread.id });
    await storage.repos.conversations.upsert({ ...nested, archivedAt: nested.updatedAt });
    const direct = await storage.repos.conversations.upsert({
      ...channel,
      id: 'keep-direct',
      kind: 'direct_chat',
      title: 'Keep Direct Chat',
    });
    const send = async (conversationId: string) => {
      const res = await app.request(`${base}/${conversationId}/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ contentMd: 'deletecheck' }),
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as { userMessage: Message }).userMessage;
    };
    const parentMessage = await send(channel.id);
    const keptMessage = await send(sibling.id);
    const activeMessage = await send(thread.id);
    await storage.repos.messages.updateStatus(activeMessage.id, 'streaming');
    const remove = (id: string) => app.request(`${base}/${id}`, { method: 'DELETE', headers });
    expect((await app.request(`${base}/${channel.id}`, { method: 'DELETE' })).status).toBe(401);
    expect((await remove(thread.id)).status).toBe(400);
    expect((await remove(direct.id)).status).toBe(400);
    expect((await remove(channel.id)).status).toBe(409);
    expect(await storage.repos.messages.getById(parentMessage.id)).not.toBeNull();
    await storage.repos.messages.updateStatus(activeMessage.id, 'completed');

    const result = await remove(channel.id);
    expect(result.status).toBe(200);
    const body = (await result.json()) as { conversationIds: string[] };
    expect(new Set(body.conversationIds)).toEqual(new Set([channel.id, thread.id, nested.id]));
    expect((await remove(channel.id)).status).toBe(404);
    expect(await storage.repos.conversations.getById(nested.id)).toBeNull();
    expect(await storage.repos.conversations.listMembers(channel.id)).toEqual([]);
    expect(await storage.repos.messages.getById(parentMessage.id)).toBeNull();
    expect(await storage.repos.messages.getById(activeMessage.id)).toBeNull();
    expect(await storage.repos.conversations.getById(direct.id)).not.toBeNull();
    const listed = await app.request(`${base}?kind=channel`, { headers });
    expect(
      ((await listed.json()) as { conversations: Conversation[] }).conversations.map((c) => c.id),
    ).toEqual([sibling.id]);
    const hits = await storage.repos.messages.search(channel.workspaceId, 'deletecheck');
    expect(hits.map((hit) => hit.messageId)).toEqual([keptMessage.id]);
  });

  it('supports full onboarding -> workspace init -> bot -> direct chat streaming -> inline approval -> WS replay', async () => {
    const driver = createMockDriver({
      async onPrompt(text, params, turnId) {
        const tid = turnId ?? 't1';
        params.onEvent?.({
          type: 'thought.delta',
          turnId: tid,
          delta: 'Checking files...',
        });
        params.onEvent?.({
          type: 'message.delta',
          turnId: tid,
          delta: `Working on "${text}"... `,
        });

        const resolution = await params.onPermissionRequest?.({
          requestId: 'req_1',
          turnId: tid,
          acpSessionId: 'acp_sess_mock-acp',
          category: 'shell',
          title: 'Run shell command: ls -la',
          payload: { command: 'ls -la' },
          options: [],
        });

        if (resolution?.decision === 'deny') {
          params.onEvent?.({ type: 'message.delta', turnId: tid, delta: 'Denied.' });
        } else {
          params.onEvent?.({
            type: 'tool.started',
            turnId: tid,
            callId: 'call_ls',
            name: 'shell',
            input: { command: 'ls -la' },
          });
          params.onEvent?.({
            type: 'tool.completed',
            turnId: tid,
            callId: 'call_ls',
            status: 'completed',
            output: 'total 0',
          });
          params.onEvent?.({ type: 'message.delta', turnId: tid, delta: 'Done!' });
        }
      },
    });

    runningDaemon = await startDaemonServer({
      port: 0,
      storage,
      auth: new LocalTokenAuthStrategy(token),
      runtime: createRuntimeAdapter(driver),
    });

    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    // 1. Initialize workspace + verify settings & workspace endpoints
    const wsRoot = path.join(tempDir, 'workspace');
    const initRes = await fetch(`${runningDaemon.url}/api/v1/system/initialize`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Test Workspace', rootPath: wsRoot }),
    });
    expect(initRes.status).toBe(200);
    const workspace = (await initRes.json()) as Workspace;
    expect(workspace.initialized).toBe(true);
    expect(fs.existsSync(path.join(wsRoot, 'shared'))).toBe(true);
    expect(fs.existsSync(path.join(wsRoot, 'bots'))).toBe(true);
    expect(fs.existsSync(path.join(wsRoot, 'services'))).toBe(true);

    const wsGetRes = await fetch(`${runningDaemon.url}/api/v1/system/workspace`, { headers });
    expect(wsGetRes.status).toBe(200);
    expect(((await wsGetRes.json()) as Workspace).id).toBe(workspace.id);

    const patchSettingsRes = await fetch(`${runningDaemon.url}/api/v1/system/settings`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ maxAutonomousHops: 10, settings: { launchAtLogin: true } }),
    });
    expect(patchSettingsRes.status).toBe(200);
    const patchedWs = (await patchSettingsRes.json()) as Workspace;
    expect(patchedWs.maxAutonomousHops).toBe(10);
    expect(patchedWs.settings.launchAtLogin).toBe(true);

    // 2. List drivers, create + test + auth/start provider profile
    const driversRes = await fetch(`${runningDaemon.url}/api/v1/providers/drivers`, { headers });
    expect(driversRes.status).toBe(200);
    const driversBody = (await driversRes.json()) as {
      drivers: Array<{ id: string; detection: DetectionResult; authStatus: string }>;
    };
    expect(driversBody.drivers).toHaveLength(1);
    expect(driversBody.drivers[0]?.detection.installed).toBe(true);
    expect(driversBody.drivers[0]?.authStatus).toBe('unknown');

    const createProfileRes = await fetch(`${runningDaemon.url}/api/v1/providers/profiles`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ driverId: 'mock-acp', name: 'Mock Personal' }),
    });
    expect(createProfileRes.status).toBe(201);
    const profile = (await createProfileRes.json()) as ProviderProfile;

    const testProfileRes = await fetch(
      `${runningDaemon.url}/api/v1/providers/profiles/${profile.id}/test`,
      { method: 'POST', headers },
    );
    expect(testProfileRes.status).toBe(200);
    const testBody = (await testProfileRes.json()) as {
      ok: boolean;
      profile: ProviderProfile;
      latencyMs: number;
    };
    expect(testBody.ok).toBe(true);
    expect(testBody.profile.authStatus).toBe('authenticated');
    expect(typeof testBody.latencyMs).toBe('number');

    const authStartRes = await fetch(
      `${runningDaemon.url}/api/v1/providers/profiles/${profile.id}/auth/start`,
      { method: 'POST', headers },
    );
    expect(authStartRes.status).toBe(200);
    expect(((await authStartRes.json()) as { kind: string }).kind).toBe('acp-authenticate');

    // 3. Create Bot + duplicate slug check + cannot delete profile in use
    const createBotRes = await fetch(`${runningDaemon.url}/api/v1/bots`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        slug: 'builder',
        name: 'Builder',
        avatar: { kind: 'emoji', value: '🛠️' },
        defaultProviderProfileId: profile.id,
        autonomyPolicy: { mode: 'ask', rules: [] },
      }),
    });
    expect(createBotRes.status).toBe(201);
    const bot = (await createBotRes.json()) as Bot;
    expect(fs.existsSync(path.join(wsRoot, 'bots', 'builder', 'private'))).toBe(true);
    expect(fs.existsSync(path.join(wsRoot, 'bots', 'builder', 'memory'))).toBe(true);

    const dupBotRes = await fetch(`${runningDaemon.url}/api/v1/bots`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        slug: 'builder',
        name: 'Duplicate',
        avatar: { kind: 'emoji', value: '🤖' },
        defaultProviderProfileId: profile.id,
      }),
    });
    expect(dupBotRes.status).toBe(409);

    const deleteInUseProfile = await fetch(
      `${runningDaemon.url}/api/v1/providers/profiles/${profile.id}`,
      { method: 'DELETE', headers },
    );
    expect(deleteInUseProfile.status).toBe(409);

    // 4. Create Direct Chat & connect WS
    const createConvRes = await fetch(`${runningDaemon.url}/api/v1/conversations`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ kind: 'direct_chat', botId: bot.id }),
    });
    expect(createConvRes.status).toBe(201);
    const conv = (await createConvRes.json()) as Conversation;

    const reuseConvRes = await fetch(`${runningDaemon.url}/api/v1/conversations`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ kind: 'direct_chat', botId: bot.id }),
    });
    expect(reuseConvRes.status).toBe(200);
    expect(((await reuseConvRes.json()) as Conversation).id).toBe(conv.id);

    const wsUrl = runningDaemon.url.replace('http://', 'ws://') + '/api/v1/ws';
    const { ws, events } = await connectWs(wsUrl, token);

    // 5. Send message -> streaming + inline approval
    const sendRes = await fetch(`${runningDaemon.url}/api/v1/conversations/${conv.id}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ contentMd: 'Check files' }),
    });
    expect(sendRes.status).toBe(201);
    const sendBody = (await sendRes.json()) as { queued: boolean; turnId: string };
    expect(sendBody.queued).toBe(false);

    const approvalCreatedEvent = await waitForWsEvent(events, (e) => e.type === 'approval.created');
    const approvalPayload = approvalCreatedEvent.payload as { approval: Approval };
    expect(approvalPayload.approval.status).toBe('pending');

    const resolveRes = await fetch(
      `${runningDaemon.url}/api/v1/approvals/${approvalPayload.approval.id}/resolve`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'approve_once' }),
      },
    );
    expect(resolveRes.status).toBe(200);

    await waitForWsEvent(events, (e) => e.type === 'turn.completed');

    // Verify persisted messages + pagination field
    const msgsRes = await fetch(
      `${runningDaemon.url}/api/v1/conversations/${conv.id}/messages?limit=50`,
      { headers },
    );
    expect(msgsRes.status).toBe(200);
    const msgsBody = (await msgsRes.json()) as {
      messages: Message[];
      nextCursor: string | null;
    };
    expect(msgsBody.messages).toHaveLength(2);
    expect(msgsBody.nextCursor).toBeNull();
    expect(msgsBody.messages[1]?.status).toBe('completed');
    expect(msgsBody.messages[1]?.contentMd).toBe('Working on "Check files"... Done!');
    expect(msgsBody.messages[1]?.blocks.some((b) => b.kind === 'tool_call')).toBe(true);
    expect(msgsBody.messages[1]?.blocks.some((b) => b.kind === 'thought')).toBe(true);

    // 6. Test WS ?afterSeq replay ordering & sequence_reset
    // Token deltas stay live-only, so reconnecting from before the last delta
    // must resync instead of silently skipping streamed text.
    const missedDeltaReplay = await connectWs(`${wsUrl}?afterSeq=1`, token);
    await new Promise((r) => setTimeout(r, 50));
    expect(missedDeltaReplay.rawFrames).toContainEqual(
      expect.objectContaining({ type: 'resync_required', reason: 'replay_buffer_overflow' }),
    );

    const lastDelta = [...events].reverse().find((e) => e.type === 'turn.delta');
    expect(lastDelta).toBeDefined();
    const replay = await connectWs(`${wsUrl}?afterSeq=${lastDelta!.seq}`, token);
    await waitForWsEvent(replay.events, (e) => e.type === 'turn.completed');
    expect(replay.events.every((e) => e.seq > lastDelta!.seq)).toBe(true);
    expect(replay.events.some((e) => e.type === 'turn.delta')).toBe(false);
    for (let i = 1; i < replay.events.length; i += 1) {
      expect(replay.events[i]!.seq).toBeGreaterThan(replay.events[i - 1]!.seq);
    }

    const futureReplay = await connectWs(`${wsUrl}?afterSeq=99999`, token);
    await new Promise((r) => setTimeout(r, 50));
    expect(futureReplay.rawFrames).toContainEqual(
      expect.objectContaining({ type: 'resync_required', reason: 'sequence_reset' }),
    );

    ws.close();
    missedDeltaReplay.ws.close();
    replay.ws.close();
    futureReplay.ws.close();
  });

  it('supports cancel during pending approval (expiring approval), resume turn, error recovery, turn queue, and session handoff', async () => {
    const receivedPrompts: string[] = [];
    let attempt = 0;

    const driverA = createMockDriver({
      id: 'driver-a',
      displayName: 'Driver A',
      async onPrompt(text, params, turnId, cancelSignal) {
        receivedPrompts.push(`A:${text}`);
        attempt += 1;
        const tid = turnId ?? 't';

        if (attempt === 1) {
          // Turn 1: stream partial text then block on permission until cancelled
          params.onEvent?.({ type: 'message.delta', turnId: tid, delta: 'Partial ' });
          await params.onPermissionRequest?.({
            requestId: 'req_block',
            turnId: tid,
            acpSessionId: 'acp_sess_driver-a',
            category: 'shell',
            title: 'Slow command',
            payload: { command: 'sleep 10' },
            options: [],
          });
          if (cancelSignal?.cancelled) return;
          params.onEvent?.({ type: 'message.delta', turnId: tid, delta: 'Never reached' });
          return;
        }

        if (attempt === 2) {
          // Turn 2 (resume): complete cleanly
          params.onEvent?.({ type: 'message.delta', turnId: tid, delta: 'Resumed!' });
          return;
        }

        if (attempt === 3) {
          // Turn 3: simulate driver failure
          params.onEvent?.({ type: 'turn.failed', turnId: tid, error: 'Upstream 503' });
          return;
        }

        // Turn 4+: slow echo to test queue mode
        await new Promise((r) => setTimeout(r, 40));
        params.onEvent?.({ type: 'message.delta', turnId: tid, delta: `Reply:${text}` });
      },
    });

    const driverB = createMockDriver({
      id: 'driver-b',
      displayName: 'Driver B',
      async onPrompt(text, params, turnId) {
        receivedPrompts.push(`B:${text}`);
        params.onEvent?.({
          type: 'message.delta',
          turnId: turnId ?? 't',
          delta: 'From Driver B',
        });
      },
    });

    runningDaemon = await startDaemonServer({
      port: 0,
      storage,
      auth: new LocalTokenAuthStrategy(token),
      runtime: createRuntimeAdapter(driverA, driverB),
    });

    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    await fetch(`${runningDaemon.url}/api/v1/system/initialize`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ rootPath: path.join(tempDir, 'ws2') }),
    });

    const profA = (await (
      await fetch(`${runningDaemon.url}/api/v1/providers/profiles`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ driverId: 'driver-a', name: 'Profile A' }),
      })
    ).json()) as ProviderProfile;

    const profB = (await (
      await fetch(`${runningDaemon.url}/api/v1/providers/profiles`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ driverId: 'driver-b', name: 'Profile B' }),
      })
    ).json()) as ProviderProfile;

    const bot = (await (
      await fetch(`${runningDaemon.url}/api/v1/bots`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          slug: 'coder',
          name: 'Coder',
          avatar: { kind: 'emoji', value: '💻' },
          defaultProviderProfileId: profA.id,
          autonomyPolicy: { mode: 'ask', rules: [] },
        }),
      })
    ).json()) as Bot;

    const conv = (await (
      await fetch(`${runningDaemon.url}/api/v1/conversations`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ kind: 'direct_chat', botId: bot.id }),
      })
    ).json()) as Conversation;

    const wsUrl = runningDaemon.url.replace('http://', 'ws://') + '/api/v1/ws';
    const { ws, events } = await connectWs(wsUrl, token);

    // 1. Start Turn 1 -> blocks on approval -> cancelTurn expires approval & interrupts turn
    const t1Res = (await (
      await fetch(`${runningDaemon.url}/api/v1/conversations/${conv.id}/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ contentMd: 'Start long task' }),
      })
    ).json()) as { turnId: string; assistantMessage: Message };

    await waitForWsEvent(events, (e) => e.type === 'approval.created');

    const cancelRes = await fetch(
      `${runningDaemon.url}/api/v1/conversations/${conv.id}/turns/${t1Res.turnId}/cancel`,
      { method: 'POST', headers },
    );
    expect(cancelRes.status).toBe(200);

    await waitForWsEvent(events, (e) => e.type === 'turn.interrupted');
    const pendingAfterCancel = (await (
      await fetch(`${runningDaemon.url}/api/v1/approvals?status=pending`, { headers })
    ).json()) as { approvals: Approval[] };
    expect(pendingAfterCancel.approvals).toHaveLength(0);

    // 2. Resume Turn 1 -> completes with accumulated text
    const resumeRes = await fetch(
      `${runningDaemon.url}/api/v1/conversations/${conv.id}/turns/${t1Res.turnId}/resume`,
      { method: 'POST', headers },
    );
    expect(resumeRes.status).toBe(200);
    const resumeBody = (await resumeRes.json()) as { ok: boolean; turnId: string };
    expect(resumeBody.ok).toBe(true);

    await waitForWsEvent(
      events,
      (e) =>
        e.type === 'turn.completed' &&
        (e.payload as { turnId: string }).turnId === resumeBody.turnId,
    );

    const resumedMsg = await storage.repos.messages.getById(t1Res.assistantMessage.id);
    expect(resumedMsg?.status).toBe('completed');
    expect(resumedMsg?.contentMd).toBe('Partial Resumed!');

    // 3. Turn 3 emits turn.failed -> message marked failed & error broadcast
    const t3Res = (await (
      await fetch(`${runningDaemon.url}/api/v1/conversations/${conv.id}/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ contentMd: 'Trigger failure' }),
      })
    ).json()) as { turnId: string; assistantMessage: Message };

    const failEv = await waitForWsEvent(
      events,
      (e) => e.type === 'turn.failed' && (e.payload as { turnId: string }).turnId === t3Res.turnId,
    );
    expect((failEv.payload as { error: string }).error).toBe('Upstream 503');
    const failedMsg = await storage.repos.messages.getById(t3Res.assistantMessage.id);
    expect(failedMsg?.status).toBe('failed');

    // 4. Queue mode: send two messages back-to-back -> 2nd queued & runs after 1st
    const q1 = (await (
      await fetch(`${runningDaemon.url}/api/v1/conversations/${conv.id}/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ contentMd: 'First queued', mode: 'queue' }),
      })
    ).json()) as { turnId: string; queued: boolean };
    const q2 = (await (
      await fetch(`${runningDaemon.url}/api/v1/conversations/${conv.id}/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ contentMd: 'Second queued', mode: 'queue' }),
      })
    ).json()) as { turnId: string; queued: boolean };

    expect(q1.queued).toBe(false);
    expect(q2.queued).toBe(true);

    await waitForWsEvent(
      events,
      (e) => e.type === 'turn.completed' && (e.payload as { turnId: string }).turnId === q2.turnId,
    );

    // 5. Session Handoff: switch to Profile B -> emits session.handoff & sends context pack
    const handoffRes = (await (
      await fetch(`${runningDaemon.url}/api/v1/conversations/${conv.id}/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          contentMd: 'Continue on B',
          providerProfileId: profB.id,
        }),
      })
    ).json()) as { turnId: string; assistantMessage: Message };

    const handoffEv = await waitForWsEvent(events, (e) => e.type === 'session.handoff');
    expect(handoffEv.payload).toMatchObject({
      conversationId: conv.id,
      fromProviderProfileId: profA.id,
      toProviderProfileId: profB.id,
      toProviderProfileName: 'Profile B',
    });

    await waitForWsEvent(
      events,
      (e) =>
        e.type === 'turn.completed' &&
        (e.payload as { turnId: string }).turnId === handoffRes.turnId,
    );

    const lastBPrompt = receivedPrompts.find((p) => p.startsWith('B:'));
    expect(lastBPrompt).toContain('<session_handoff');
    expect(lastBPrompt).toContain('Continue on B');

    const handoffMsg = await storage.repos.messages.getById(handoffRes.assistantMessage.id);
    expect(handoffMsg?.blocks.some((b) => b.kind === 'handoff')).toBe(true);

    ws.close();
  });

  it('paginates same-millisecond messages deterministically via beforeId cursor and enforces workspace_auto file_write boundaries through TurnOrchestrator', async () => {
    const wsRoot = path.join(tempDir, 'ws3');
    const insideFile = path.join(wsRoot, 'bots', 'auto-bot', 'ok.txt');
    const outsideFile = path.join(tempDir, 'outside.txt');
    const decisions: Array<{ path: string; decision: string | undefined }> = [];

    const driver = createMockDriver({
      id: 'acp-perm',
      async onPrompt(_text, params, turnId) {
        const tid = turnId ?? 't1';
        const r1 = await params.onPermissionRequest?.({
          requestId: 'p1',
          turnId: tid,
          acpSessionId: 'acp_sess_acp-perm',
          category: 'file_write',
          title: 'Write inside bot home',
          payload: { locations: [{ path: insideFile }] },
          options: [],
        });
        decisions.push({ path: insideFile, decision: r1?.decision });

        const r2 = await params.onPermissionRequest?.({
          requestId: 'p2',
          turnId: tid,
          acpSessionId: 'acp_sess_acp-perm',
          category: 'file_write',
          title: 'Write outside workspace',
          payload: { locations: [{ path: outsideFile }] },
          options: [],
        });
        decisions.push({ path: outsideFile, decision: r2?.decision });
      },
    });

    runningDaemon = await startDaemonServer({
      port: 0,
      storage,
      auth: new LocalTokenAuthStrategy(token),
      runtime: createRuntimeAdapter(driver),
    });

    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    const workspace = (await (
      await fetch(`${runningDaemon.url}/api/v1/system/initialize`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ rootPath: wsRoot }),
      })
    ).json()) as Workspace;

    const prof = (await (
      await fetch(`${runningDaemon.url}/api/v1/providers/profiles`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ driverId: 'acp-perm', name: 'Perm Profile' }),
      })
    ).json()) as ProviderProfile;

    const bot = (await (
      await fetch(`${runningDaemon.url}/api/v1/bots`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          slug: 'auto-bot',
          name: 'Auto Bot',
          avatar: { kind: 'emoji', value: '🤖' },
          defaultProviderProfileId: prof.id,
          autonomyPolicy: { mode: 'workspace_auto', rules: [] },
        }),
      })
    ).json()) as Bot;

    const conv = (await (
      await fetch(`${runningDaemon.url}/api/v1/conversations`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ kind: 'direct_chat', botId: bot.id }),
      })
    ).json()) as Conversation;

    // 1. Seed 5 messages with the EXACT same millisecond timestamp and paginate with limit=2
    const sameTs = '2026-12-13T12:00:00.000Z';
    for (let i = 1; i <= 5; i += 1) {
      await storage.repos.messages.upsert({
        id: `msg_same_${i}`,
        workspaceId: workspace.id,
        conversationId: conv.id,
        actor: { kind: 'human', id: 'local-owner' },
        turnId: null,
        providerProfileId: null,
        status: 'completed',
        contentMd: `Message ${i}`,
        blocks: [],
        traceId: null,
        hopCount: 0,
        parentDelegationId: null,
        createdAt: sameTs,
        updatedAt: sameTs,
      });
    }

    const page1 = (await (
      await fetch(`${runningDaemon.url}/api/v1/conversations/${conv.id}/messages?limit=2`, {
        headers,
      })
    ).json()) as { messages: Message[]; nextCursor: string | null };
    expect(page1.messages.map((m) => m.id)).toEqual(['msg_same_4', 'msg_same_5']);
    expect(page1.nextCursor).toBe('msg_same_4');

    const page2 = (await (
      await fetch(
        `${runningDaemon.url}/api/v1/conversations/${conv.id}/messages?limit=2&cursor=${page1.nextCursor}`,
        { headers },
      )
    ).json()) as { messages: Message[]; nextCursor: string | null };
    expect(page2.messages.map((m) => m.id)).toEqual(['msg_same_2', 'msg_same_3']);
    expect(page2.nextCursor).toBe('msg_same_2');

    const page3 = (await (
      await fetch(
        `${runningDaemon.url}/api/v1/conversations/${conv.id}/messages?limit=2&cursor=${page2.nextCursor}`,
        { headers },
      )
    ).json()) as { messages: Message[]; nextCursor: string | null };
    expect(page3.messages.map((m) => m.id)).toEqual(['msg_same_1']);
    expect(page3.nextCursor).toBeNull();

    // 2. Verify workspace_auto auto-approves inside bot home and prompts for outside workspace
    const wsUrl = runningDaemon.url.replace('http://', 'ws://') + '/api/v1/ws';
    const { ws, events } = await connectWs(wsUrl, token);

    await fetch(`${runningDaemon.url}/api/v1/conversations/${conv.id}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ contentMd: 'Write two files' }),
    });

    const apprEv = await waitForWsEvent(events, (e) => e.type === 'approval.created');
    const approval = (apprEv.payload as { approval: Approval }).approval;
    expect(approval.title).toBe('Write outside workspace');
    expect(approval.payload.outsideWorkspace).toBe(true);
    expect(approval.payload.path).toBe(outsideFile);

    await fetch(`${runningDaemon.url}/api/v1/approvals/${approval.id}/resolve`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ decision: 'approve_always' }),
    });

    await waitForWsEvent(events, (e) => e.type === 'turn.completed');

    expect(decisions).toEqual([
      { path: insideFile, decision: 'approve_once' },
      { path: outsideFile, decision: 'approve_always' },
    ]);

    const updatedBot = await storage.repos.bots.getById(bot.id);
    expect(
      updatedBot?.autonomyPolicy.rules.some(
        (r) => r.category === 'path_glob' && r.pattern === outsideFile,
      ),
    ).toBe(true);

    ws.close();
  });

  it('prevents duplicate built-in driver profiles, routes models + reasoning across providers, enforces overrideBasePrompt on Bot edit, and orders approvals chronologically', async () => {
    const token = 'test-fixes-token';
    const spawnLog: Array<{
      driverId: string;
      model?: string;
      reasoningLevel?: string;
      systemPromptMode?: string;
      systemPromptText?: string;
    }> = [];
    const resumedSessionIds: string[] = [];

    const makeMockModelDriver = (
      id: string,
      displayName: string,
      models: Array<{ id: string; name: string }>,
      reasoningLevels: Array<{ id: string; name: string }> = [],
    ): ProviderDriver => ({
      id,
      displayName,
      transport: id === 'custom-acp' ? 'custom' : 'acp-stdio',
      detectInstallation: async () => ({ driverId: id, installed: true }),
      checkAuth: async () => 'authenticated',
      buildAuthFlow: () => ({ kind: 'acp-authenticate' }),
      testConnection: async () => ({
        ok: true,
        capabilities: {
          supportsLoadSession: true,
          supportsSystemPrompt: 'override',
          supportsMcpStdio: true,
          supportsMcpHttp: false,
          supportsMultimodal: false,
          supportsModelSelection: models.length > 0,
          supportsReasoningSelection: reasoningLevels.length > 0,
          supportsPermissionRequests: true,
        },
        authStatus: 'authenticated',
        authMethods: [],
        models: models.map((m) => m.id),
        modelCatalog: {
          modelConfigId: 'model',
          currentModelId: models[0]?.id ?? null,
          models,
          reasoningConfigId: reasoningLevels.length > 0 ? 'thought_level' : null,
          reasoningLabel: reasoningLevels.length > 0 ? 'Reasoning Effort' : null,
          currentReasoningLevel: reasoningLevels[0]?.id ?? null,
          reasoningLevels,
          probedAt: new Date().toISOString(),
        },
        latencyMs: 5,
      }),
      spawnSession: async (params: SpawnSessionParams): Promise<AcpSessionHandle> => {
        spawnLog.push({
          driverId: id,
          model: params.model,
          reasoningLevel: params.reasoningLevel,
          systemPromptMode: params.systemPrompt?.mode,
          systemPromptText: params.systemPrompt?.text,
        });
        let activeModel = params.model ?? models[0]?.id ?? null;
        let activeReasoningLevel = params.reasoningLevel ?? reasoningLevels[0]?.id ?? null;
        return {
          acpSessionId: `sess_${id}_${spawnLog.length}`,
          capabilities: {
            supportsLoadSession: true,
            supportsSystemPrompt: 'override',
            supportsMcpStdio: true,
            supportsMcpHttp: false,
            supportsMultimodal: false,
            supportsModelSelection: true,
            supportsReasoningSelection: reasoningLevels.length > 0,
            supportsPermissionRequests: true,
          },
          get activeModel() {
            return activeModel;
          },
          get activeReasoningLevel() {
            return activeReasoningLevel;
          },
          setModel: async (nextModel) => {
            activeModel = nextModel;
            return true;
          },
          setReasoningLevel: async (nextLevel) => {
            activeReasoningLevel = nextLevel;
            return true;
          },
          prompt: async (_text, turnId) => {
            const tid = turnId ?? 't';
            params.onEvent?.({ type: 'turn.started', turnId: tid, acpSessionId: `sess_${id}` });
            params.onEvent?.({
              type: 'message.delta',
              turnId: tid,
              delta: `driver=${id};model=${activeModel};reasoning=${activeReasoningLevel};spMode=${params.systemPrompt?.mode}`,
            });
            params.onEvent?.({ type: 'turn.completed', turnId: tid });
          },
          cancel: async () => {},
          close: async () => {},
        };
      },
      resumeSession: async (params) => {
        resumedSessionIds.push(params.acpSessionId);
        return makeMockModelDriver(id, displayName, models, reasoningLevels).spawnSession(params);
      },
    });

    const driverA = makeMockModelDriver(
      'agy',
      'Antigravity (agy)',
      [
        { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
        { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
      ],
      [
        { id: 'low', name: 'Low' },
        { id: 'high', name: 'High' },
      ],
    );
    const driverB = makeMockModelDriver(
      'claude-acp',
      'Claude Code',
      [{ id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' }],
      [{ id: 'max', name: 'Max' }],
    );
    const customDriver = makeMockModelDriver('custom-acp', 'Custom ACP', []);

    const runtime: ProviderRuntimeAdapter = {
      listDrivers: () => [driverA, driverB, customDriver],
      getDriver: (driverId) => [driverA, driverB, customDriver].find((d) => d.id === driverId),
    };

    runningDaemon = await startDaemonServer({
      port: 0,
      storage,
      auth: new LocalTokenAuthStrategy(token),
      runtime,
      appInternalRoot: path.join(tempDir, '.singularity-fixes'),
    });

    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    const wsInit = (await (
      await fetch(`${runningDaemon.url}/api/v1/system/initialize`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          rootPath: path.join(tempDir, 'ws-fixes'),
          baseSystemPrompt: 'UNIQUE_APP_BASE_PROMPT_SENTINEL',
        }),
      })
    ).json()) as { id: string };

    // 1. Built-in drivers reject duplicate profiles (409), while custom-acp allows multiple
    const profA = (await (
      await fetch(`${runningDaemon.url}/api/v1/providers/profiles`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ driverId: 'agy', name: 'Antigravity' }),
      })
    ).json()) as ProviderProfile;

    const dupRes = await fetch(`${runningDaemon.url}/api/v1/providers/profiles`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ driverId: 'agy', name: 'Antigravity Duplicate' }),
    });
    expect(dupRes.status).toBe(409);

    const profB = (await (
      await fetch(`${runningDaemon.url}/api/v1/providers/profiles`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ driverId: 'claude-acp', name: 'Claude Code' }),
      })
    ).json()) as ProviderProfile;

    const custom1 = await fetch(`${runningDaemon.url}/api/v1/providers/profiles`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        driverId: 'custom-acp',
        name: 'Custom 1',
        commandOverride: '/bin/echo',
      }),
    });
    const custom2 = await fetch(`${runningDaemon.url}/api/v1/providers/profiles`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        driverId: 'custom-acp',
        name: 'Custom 2',
        commandOverride: '/bin/echo',
        providerDirs: ['~/.custom-acp-state', '/tmp/custom-acp-dir'],
      }),
    });
    expect(custom1.status).toBe(201);
    expect(custom2.status).toBe(201);
    const custom2Body = (await custom2.json()) as ProviderProfile;
    expect(custom2Body.providerDirs).toEqual(['~/.custom-acp-state', '/tmp/custom-acp-dir']);

    // Drivers endpoint reports defaultProviderDirs
    const driversPayload = (await (
      await fetch(`${runningDaemon.url}/api/v1/providers/drivers`, { headers })
    ).json()) as { drivers: Array<{ id: string; defaultProviderDirs?: string[] }> };
    expect(driversPayload.drivers.every((d) => Array.isArray(d.defaultProviderDirs))).toBe(true);

    // PATCH validates providerDirs and allows setting custom dirs or resetting to null
    const badSshPatch = await fetch(`${runningDaemon.url}/api/v1/providers/profiles/${profA.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ providerDirs: ['~/.ssh'] }),
    });
    expect(badSshPatch.status).toBe(400);

    const badRelativePatch = await fetch(
      `${runningDaemon.url}/api/v1/providers/profiles/${profA.id}`,
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ providerDirs: ['relative/dir'] }),
      },
    );
    expect(badRelativePatch.status).toBe(400);

    const okDirsPatch = await fetch(`${runningDaemon.url}/api/v1/providers/profiles/${profA.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ providerDirs: ['~/.gemini', '/tmp/alt-gemini'] }),
    });
    expect(okDirsPatch.status).toBe(200);
    expect(((await okDirsPatch.json()) as ProviderProfile).providerDirs).toEqual([
      '~/.gemini',
      '/tmp/alt-gemini',
    ]);

    const resetDirsPatch = await fetch(
      `${runningDaemon.url}/api/v1/providers/profiles/${profA.id}`,
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ providerDirs: null }),
      },
    );
    expect(resetDirsPatch.status).toBe(200);
    expect(((await resetDirsPatch.json()) as ProviderProfile).providerDirs).toBeNull();

    // 2. Refresh models populates modelCatalog for all connected providers
    const refreshRes = (await (
      await fetch(`${runningDaemon.url}/api/v1/providers/refresh-models`, {
        method: 'POST',
        headers,
      })
    ).json()) as { profiles: ProviderProfile[] };
    const refreshedA = refreshRes.profiles.find((p) => p.id === profA.id);
    const refreshedB = refreshRes.profiles.find((p) => p.id === profB.id);
    expect(refreshedA?.modelCatalog?.models.map((m) => m.id)).toEqual([
      'gemini-2.5-pro',
      'gemini-2.5-flash',
    ]);
    expect(refreshedA?.modelCatalog?.reasoningLevels.map((r) => r.id)).toEqual(['low', 'high']);
    expect(refreshedB?.modelCatalog?.models.map((m) => m.id)).toEqual(['claude-sonnet-4-5']);

    // 3. Create Bot, send turn on profA with model+reasoning, then switch to profB model
    const bot = (await (
      await fetch(`${runningDaemon.url}/api/v1/bots`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          slug: 'planner',
          name: 'Planner',
          avatar: { kind: 'emoji', value: '🧭' },
          defaultProviderProfileId: profA.id,
          instructions: 'BOT_SPECIFIC_INSTRUCTIONS',
          overrideBasePrompt: false,
        }),
      })
    ).json()) as Bot;

    const conv = (await (
      await fetch(`${runningDaemon.url}/api/v1/conversations`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ kind: 'direct_chat', botId: bot.id }),
      })
    ).json()) as Conversation;

    const wsUrl = runningDaemon.url.replace('http://', 'ws://') + '/api/v1/ws';
    const { ws, events } = await connectWs(wsUrl, token);

    await fetch(`${runningDaemon.url}/api/v1/conversations/${conv.id}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        contentMd: 'First turn',
        providerProfileId: profA.id,
        model: 'gemini-2.5-flash',
        reasoningLevel: 'high',
      }),
    });
    const completed1 = await waitForWsEvent(events, (e) => e.type === 'turn.completed');
    const msg1 = (completed1.payload as { message: Message }).message;
    expect(msg1.providerProfileId).toBe(profA.id);
    expect(msg1.model).toBe('gemini-2.5-flash');
    expect(msg1.reasoningLevel).toBe('high');
    expect(msg1.contentMd).toBe('driver=agy;model=gemini-2.5-flash;reasoning=high;spMode=append');
    expect(spawnLog[0]?.systemPromptText).toContain('UNIQUE_APP_BASE_PROMPT_SENTINEL');
    expect(spawnLog[0]?.systemPromptText).toContain('BOT_SPECIFIC_INSTRUCTIONS');

    // Switch to Claude Code model via cross-provider routing
    events.length = 0;
    await fetch(`${runningDaemon.url}/api/v1/conversations/${conv.id}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        contentMd: 'Second turn on Claude',
        providerProfileId: profB.id,
        model: 'claude-sonnet-4-5',
        reasoningLevel: 'max',
      }),
    });
    const completed2 = await waitForWsEvent(events, (e) => e.type === 'turn.completed');
    const msg2 = (completed2.payload as { message: Message }).message;
    expect(msg2.providerProfileId).toBe(profB.id);
    expect(msg2.model).toBe('claude-sonnet-4-5');
    expect(msg2.reasoningLevel).toBe('max');
    expect(msg2.contentMd).toBe(
      'driver=claude-acp;model=claude-sonnet-4-5;reasoning=max;spMode=append',
    );

    // 4. Edit Bot to enable overrideBasePrompt -> must NOT resume old session, must pass mode='override' and omit App Base Prompt
    const patchRes = await fetch(`${runningDaemon.url}/api/v1/bots/${bot.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        name: 'Planner Pro',
        overrideBasePrompt: true,
        instructions: 'OVERRIDE_ONLY_INSTRUCTIONS',
      }),
    });
    expect(patchRes.status).toBe(200);
    const updatedBot = (await patchRes.json()) as Bot;
    expect(updatedBot.name).toBe('Planner Pro');
    expect(updatedBot.overrideBasePrompt).toBe(true);

    const updatedConv = (await (
      await fetch(`${runningDaemon.url}/api/v1/conversations/${conv.id}`, { headers })
    ).json()) as Conversation;
    expect(updatedConv.title).toBe('Planner Pro');

    events.length = 0;
    await fetch(`${runningDaemon.url}/api/v1/conversations/${conv.id}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        contentMd: 'Third turn after override',
        providerProfileId: profB.id,
        model: 'claude-sonnet-4-5',
      }),
    });
    const completed3 = await waitForWsEvent(events, (e) => e.type === 'turn.completed');
    const msg3 = (completed3.payload as { message: Message }).message;
    expect(msg3.contentMd).toContain('spMode=override');
    expect(resumedSessionIds).toHaveLength(0);
    const lastSpawn = spawnLog[spawnLog.length - 1];
    expect(lastSpawn?.systemPromptMode).toBe('override');
    expect(lastSpawn?.systemPromptText).not.toContain('UNIQUE_APP_BASE_PROMPT_SENTINEL');
    expect(lastSpawn?.systemPromptText).toContain('OVERRIDE_ONLY_INSTRUCTIONS');

    // 5. Verify approvals list returns chronological ascending order (oldest first, newest at bottom)
    await storage.repos.approvals.upsert({
      id: 'appr_first',
      workspaceId: wsInit.id,
      botId: bot.id,
      codeSessionId: null,
      conversationId: conv.id,
      messageId: msg3.id,
      routineRunId: null,
      category: 'shell',
      title: 'First command',
      payload: { command: 'echo 1' },
      status: 'pending',
      resolvedByActorId: null,
      resolutionNote: null,
      createdAt: '2026-12-14T10:00:00.000Z',
      resolvedAt: null,
    });
    await storage.repos.approvals.upsert({
      id: 'appr_second',
      workspaceId: wsInit.id,
      botId: bot.id,
      codeSessionId: null,
      conversationId: conv.id,
      messageId: msg3.id,
      routineRunId: null,
      category: 'shell',
      title: 'Second command',
      payload: { command: 'echo 2' },
      status: 'pending',
      resolvedByActorId: null,
      resolutionNote: null,
      createdAt: '2026-12-14T10:00:05.000Z',
      resolvedAt: null,
    });

    const apprList = (await (
      await fetch(`${runningDaemon.url}/api/v1/approvals`, { headers })
    ).json()) as { approvals: Approval[] };
    expect(apprList.approvals.map((a) => a.id)).toEqual(['appr_first', 'appr_second']);

    ws.close();
  });
});
