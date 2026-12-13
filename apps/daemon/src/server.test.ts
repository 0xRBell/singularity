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
          new Error(
            `Timed out waiting for WS event; got: ${events.map((e) => e.type).join(', ')}`,
          ),
        );
      }
    }, 15);
  });
}

async function connectWs(
  url: string,
): Promise<{ ws: WebSocket; events: WsEventEnvelope[]; rawFrames: unknown[] }> {
  const events: WsEventEnvelope[] = [];
  const rawFrames: unknown[] = [];
  const ws = new WebSocket(url);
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

    const wsUrl = runningDaemon.url.replace('http://', 'ws://') + `/api/v1/ws?token=${token}`;
    const { ws, events } = await connectWs(wsUrl);

    // 5. Send message -> streaming + inline approval
    const sendRes = await fetch(
      `${runningDaemon.url}/api/v1/conversations/${conv.id}/messages`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ contentMd: 'Check files' }),
      },
    );
    expect(sendRes.status).toBe(201);
    const sendBody = (await sendRes.json()) as { queued: boolean; turnId: string };
    expect(sendBody.queued).toBe(false);

    const approvalCreatedEvent = await waitForWsEvent(
      events,
      (e) => e.type === 'approval.created',
    );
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
    const replay = await connectWs(`${wsUrl}&afterSeq=1`);
    await waitForWsEvent(replay.events, (e) => e.type === 'turn.completed');
    expect(replay.events.every((e) => e.seq > 1)).toBe(true);
    for (let i = 1; i < replay.events.length; i += 1) {
      expect(replay.events[i]!.seq).toBeGreaterThan(replay.events[i - 1]!.seq);
    }

    const futureReplay = await connectWs(`${wsUrl}&afterSeq=99999`);
    await new Promise((r) => setTimeout(r, 50));
    expect(futureReplay.rawFrames).toContainEqual(
      expect.objectContaining({ type: 'resync_required', reason: 'sequence_reset' }),
    );

    ws.close();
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

    const wsUrl = runningDaemon.url.replace('http://', 'ws://') + `/api/v1/ws?token=${token}`;
    const { ws, events } = await connectWs(wsUrl);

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
      (e) =>
        e.type === 'turn.failed' &&
        (e.payload as { turnId: string }).turnId === t3Res.turnId,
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
      (e) =>
        e.type === 'turn.completed' &&
        (e.payload as { turnId: string }).turnId === q2.turnId,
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
    const wsUrl = runningDaemon.url.replace('http://', 'ws://') + `/api/v1/ws?token=${token}`;
    const { ws, events } = await connectWs(wsUrl);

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
});
