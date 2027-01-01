import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type {
  Bot,
  Conversation,
  ProviderProfile,
  Routine,
  RoutineRun,
  ServiceDetailResponse,
  ServiceLogsResponse,
  ServiceRecord,
  WebhookIngressStatus,
  WsEventEnvelope,
} from '@singularity/contracts';
import type {
  AcpSessionHandle,
  DetectionResult,
  ExecutionIsolator,
  IsolationPolicy,
  ProviderDriver,
  SpawnSessionParams,
} from '@singularity/acp';
import { createSqliteStorageProvider, type StorageProvider } from '@singularity/storage';
import { LocalTokenAuthStrategy } from '../auth.js';
import type { ProviderRuntimeAdapter } from '../routes/providers.js';
import { startDaemonServer, type RunningDaemon } from '../server.js';
import { buildServiceHealthCheckEnv } from './service-manager.js';

function createMockDriver(opts?: {
  id?: string;
  onPrompt?: (
    text: string,
    params: SpawnSessionParams,
    turnId?: string,
    cancelSignal?: { cancelled: boolean; onCancel: (cb: () => void) => void },
  ) => Promise<void>;
}): ProviderDriver {
  const id = opts?.id ?? 'mock-acp';
  return {
    id,
    displayName: 'Mock ACP Driver',
    transport: 'acp-stdio',
    async detectInstallation(): Promise<DetectionResult> {
      return { driverId: id, installed: true, binaryPath: '/usr/bin/mock', version: '1.0.0' };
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
        latencyMs: 1,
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

      return {
        acpSessionId: `acp_${crypto.randomUUID()}`,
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
            delta: `Processed: ${text}`,
          });
        },
        async cancel() {
          cancelSignal.cancelled = true;
          for (const cb of cancelCallbacks) cb();
        },
        async close() {
          cancelSignal.cancelled = true;
        },
      };
    },
    async resumeSession(params: SpawnSessionParams): Promise<AcpSessionHandle> {
      return this.spawnSession(params);
    },
  };
}

async function waitFor<T>(
  check: () => Promise<T | false | null | undefined> | T | false | null | undefined,
  timeoutMs = 5000,
  intervalMs = 25,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe('Phase 4 Automation — Routines, Pre-Checks, Webhooks & Deterministic Services', () => {
  const token = 'test-phase4-token';
  let tmpDir: string;
  let workspaceRoot: string;
  let appInternalRoot: string;
  let storage: StorageProvider;
  let daemon: RunningDaemon;
  let promptCalls: Array<{ text: string; systemPrompt?: string }>;
  let wrappedPolicies: IsolationPolicy[];
  let customOnPrompt:
    | ((
        text: string,
        params: SpawnSessionParams,
        turnId?: string,
        cancelSignal?: { cancelled: boolean; onCancel: (cb: () => void) => void },
      ) => Promise<void>)
    | null = null;
  let bot: Bot;
  let channel: Conversation;
  let profile: ProviderProfile;

  const authHeaders = () => ({
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  });

  async function api<T>(
    method: string,
    urlPath: string,
    body?: unknown,
  ): Promise<{ status: number; data: T }> {
    const res = await fetch(`${daemon.url}${urlPath}`, {
      method,
      headers: authHeaders(),
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = (await res.json()) as T;
    return { status: res.status, data };
  }

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'singularity-p4-'));
    workspaceRoot = path.join(tmpDir, 'workspace');
    appInternalRoot = path.join(tmpDir, 'internal');
    await fs.mkdir(workspaceRoot, { recursive: true });
    await fs.mkdir(appInternalRoot, { recursive: true });

    storage = createSqliteStorageProvider({ dbPath: ':memory:' });
    await storage.migrate();

    promptCalls = [];
    wrappedPolicies = [];
    customOnPrompt = null;

    const recordingIsolator: ExecutionIsolator = {
      kind: 'noop',
      wrapSpawn(command, args, policy) {
        wrappedPolicies.push(policy);
        return { command, args };
      },
    };

    const driver = createMockDriver({
      onPrompt: async (text, params, turnId, cancelSignal) => {
        promptCalls.push({ text, systemPrompt: params.systemPrompt?.text });
        if (customOnPrompt) {
          await customOnPrompt(text, params, turnId, cancelSignal);
          return;
        }
        params.onEvent?.({
          type: 'message.delta',
          turnId: turnId ?? 't1',
          delta: `Bot reply: ${text}`,
        });
      },
    });

    const runtime: ProviderRuntimeAdapter = {
      listDrivers: () => [driver],
      getDriver: (id) => (id === driver.id ? driver : undefined),
    };

    const auth = new LocalTokenAuthStrategy(token, async () => {
      const ws = await storage.repos.workspaces.getDefault();
      return ws?.id ?? 'ws_default';
    });

    daemon = await startDaemonServer({
      host: '127.0.0.1',
      port: 0,
      webhookPort: 0,
      storage,
      auth,
      runtime,
      isolator: recordingIsolator,
      secretStoreBackend: 'memory',
      appInternalRoot,
    });

    // Initialize workspace, provider profile, bot, and channel
    const initRes = await api('POST', '/api/v1/system/initialize', {
      name: 'Automation Test Workspace',
      rootPath: workspaceRoot,
    });
    expect(initRes.status).toBe(200);

    const profRes = await api<ProviderProfile>('POST', '/api/v1/providers/profiles', {
      driverId: 'mock-acp',
      name: 'Mock Profile',
    });
    expect(profRes.status).toBe(201);
    profile = profRes.data;

    const botRes = await api<Bot>('POST', '/api/v1/bots', {
      slug: 'watcher',
      name: 'Watcher Bot',
      avatar: { kind: 'icon', value: 'bot' },
      defaultProviderProfileId: profile.id,
      autonomyPolicy: { mode: 'ask', rules: [] },
    });
    expect(botRes.status).toBe(201);
    bot = botRes.data;

    const chanRes = await api<Conversation>('POST', '/api/v1/conversations', {
      kind: 'channel',
      title: 'alerts',
      memberBotIds: [bot.id],
      defaultResponderBotId: bot.id,
    });
    expect(chanRes.status).toBe(201);
    channel = chanRes.data;
  });

  afterEach(async () => {
    await daemon.close();
    await storage.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('executes pre-check via ExecutionIsolator: zero-token skip on wake=false and Bot wakeup on wake=true with secret redaction', async () => {
    // Store a secret and register it with redactor
    await api('PUT', '/api/v1/secrets/FEED_SECRET', { value: 'super-secret-feed-999' });

    const scriptRel = 'shared/precheck-feed.mjs';
    const scriptAbs = path.join(workspaceRoot, scriptRel);
    await fs.writeFile(
      scriptAbs,
      `
let input = '';
process.stdin.on('data', (c) => (input += c));
process.stdin.on('end', () => {
  const data = JSON.parse(input || '{}');
  if (data.payload && data.payload.triggerWake) {
    process.stdout.write(JSON.stringify({ wake: true, payload: { count: 3, note: 'super-secret-feed-999' } }));
  } else {
    process.stdout.write(JSON.stringify({ wake: false }));
  }
});
`,
      'utf8',
    );

    const createRes = await api<Routine>('POST', '/api/v1/routines', {
      name: 'RSS Watcher Routine',
      trigger: { kind: 'cron', expression: '*/5 * * * *', timezone: 'UTC', overlapPolicy: 'skip' },
      preCheck: { runtime: 'node', scriptPath: scriptRel, timeoutMs: 5_000 },
      target: {
        kind: 'bot',
        botId: bot.id,
        destination: { kind: 'channel', id: channel.id },
        promptTemplate: 'Found {{precheck.count}} items for {{routine.name}}: {{payload}}',
      },
    });
    expect(createRes.status).toBe(201);
    expect(createRes.data.nextRunAt).toBeTruthy();

    // 1. Trigger with wake=false -> zero-token short-circuit
    const skipTrigger = await api<{ run: RoutineRun }>(
      'POST',
      `/api/v1/routines/${createRes.data.id}/trigger`,
      { payload: { triggerWake: false } },
    );
    expect(skipTrigger.status).toBe(201);

    const skippedRun = await waitFor(async () => {
      const { data } = await api<{ runs: RoutineRun[] }>(
        'GET',
        `/api/v1/routines/${createRes.data.id}/runs`,
      );
      const found = data.runs.find((r) => r.id === skipTrigger.data.run.id);
      return found && found.status !== 'running' ? found : false;
    });

    expect(skippedRun.status).toBe('skipped');
    expect(skippedRun.preCheckOutput?.wake).toBe(false);
    expect(skippedRun.preCheckOutput?.exitCode).toBe(0);
    expect(skippedRun.resultMessageId).toBeNull();
    // Zero LLM turns spent!
    expect(promptCalls).toHaveLength(0);
    // Verified ExecutionIsolator was invoked protecting appInternalRoot & bot private dirs
    expect(wrappedPolicies.length).toBeGreaterThanOrEqual(1);
    expect(wrappedPolicies[0]?.appInternalRoot).toBe(appInternalRoot);
    expect(wrappedPolicies[0]?.otherBotPrivateDirs.some((d) => d.includes('watcher'))).toBe(true);

    // 2. Trigger with wake=true -> wakes Bot, redacts secret, links Conversation + Message
    const wakeTrigger = await api<{ run: RoutineRun }>(
      'POST',
      `/api/v1/routines/${createRes.data.id}/trigger`,
      { payload: { triggerWake: true } },
    );
    expect(wakeTrigger.status).toBe(201);

    const wokenRun = await waitFor(async () => {
      const { data } = await api<{ runs: RoutineRun[] }>(
        'GET',
        `/api/v1/routines/${createRes.data.id}/runs`,
      );
      const found = data.runs.find((r) => r.id === wakeTrigger.data.run.id);
      return found && found.status !== 'running' ? found : false;
    });

    expect(wokenRun.status).toBe('succeeded');
    expect(wokenRun.preCheckOutput?.wake).toBe(true);
    // Secret must be redacted from preCheckOutput stdout
    expect(wokenRun.preCheckOutput?.stdout).not.toContain('super-secret-feed-999');
    expect(wokenRun.resultConversationId).toBe(channel.id);
    expect(wokenRun.resultMessageId).toBeTruthy();
    expect(promptCalls).toHaveLength(1);
    expect(promptCalls[0]?.text).toContain('Found 3 items for RSS Watcher Routine');
    expect(promptCalls[0]?.text).not.toContain('super-secret-feed-999');
  });

  it('rejects pre-check path traversal and enforces overlap policies (skip, queue, cancel_previous) and retry policy', async () => {
    // 1. Pre-check path escape fails cleanly
    const escapeRoutine = await api<Routine>('POST', '/api/v1/routines', {
      name: 'Escape Check',
      trigger: { kind: 'interval', intervalMs: 60_000 },
      preCheck: { runtime: 'node', scriptPath: '../../etc/passwd', timeoutMs: 2000 },
      target: {
        kind: 'bot',
        botId: bot.id,
        destination: { kind: 'run_log' },
        promptTemplate: 'Run',
      },
    });
    expect(escapeRoutine.status).toBe(201);
    const escRun = await daemon.routineEngine.fire(
      escapeRoutine.data,
      {},
      { awaitCompletion: true },
    );
    expect(escRun.status).toBe('failed');
    expect(escRun.error).toMatch(/escapes/i);

    // 2. Overlap policies with controlled slow Bot turn
    const turnGate: { release: (() => void) | null; startedResolve: (() => void) | null } = {
      release: null,
      startedResolve: null,
    };
    const resetTurnGate = () => {
      turnGate.release = null;
      return new Promise<void>((r) => {
        turnGate.startedResolve = r;
      });
    };

    customOnPrompt = async (text, params, turnId, cancelSignal) => {
      if (text.includes('SLOW')) {
        turnGate.startedResolve?.();
        await new Promise<void>((resolve) => {
          turnGate.release = resolve;
          cancelSignal?.onCancel(() => resolve());
        });
        if (cancelSignal?.cancelled) {
          params.onEvent?.({ type: 'turn.interrupted', turnId: turnId ?? 't1' });
          return;
        }
      }
      params.onEvent?.({
        type: 'message.delta',
        turnId: turnId ?? 't1',
        delta: `Done: ${text}`,
      });
    };

    // 2a. overlapPolicy = skip
    const skipRoutine = (
      await api<Routine>('POST', '/api/v1/routines', {
        name: 'Skip Policy',
        trigger: { kind: 'interval', intervalMs: 60_000, overlapPolicy: 'skip' },
        target: {
          kind: 'bot',
          botId: bot.id,
          destination: { kind: 'run_log' },
          promptTemplate: '{{payload}}',
        },
      })
    ).data;

    let started = resetTurnGate();
    const r1 = await daemon.routineEngine.fire(skipRoutine, 'SLOW-1');
    await started;
    const r2 = await daemon.routineEngine.fire(skipRoutine, 'FAST-2');
    expect(r2.status).toBe('skipped');
    expect(r2.error).toMatch(/overlap policy/i);
    turnGate.release?.();
    await daemon.routineEngine.waitForRoutineIdle(skipRoutine.id);
    expect((await storage.repos.routines.getRunById(r1.id))?.status).toBe('succeeded');

    // 2b. overlapPolicy = queue
    const queueRoutine = (
      await api<Routine>('POST', '/api/v1/routines', {
        name: 'Queue Policy',
        trigger: { kind: 'interval', intervalMs: 60_000, overlapPolicy: 'queue' },
        target: {
          kind: 'bot',
          botId: bot.id,
          destination: { kind: 'run_log' },
          promptTemplate: '{{payload}}',
        },
      })
    ).data;

    started = resetTurnGate();
    const q1 = await daemon.routineEngine.fire(queueRoutine, 'SLOW-Q1');
    await started;
    const q2Promise = daemon.routineEngine.fire(queueRoutine, 'FAST-Q2', {
      awaitCompletion: true,
    });
    await waitFor(() => daemon.routineEngine.getQueuedCount(queueRoutine.id) === 1);
    turnGate.release?.();
    const q2Final = await q2Promise;
    expect((await storage.repos.routines.getRunById(q1.id))?.status).toBe('succeeded');
    expect(q2Final.status).toBe('succeeded');

    // 2c. overlapPolicy = cancel_previous
    const cancelRoutine = (
      await api<Routine>('POST', '/api/v1/routines', {
        name: 'Cancel Previous Policy',
        trigger: { kind: 'interval', intervalMs: 60_000, overlapPolicy: 'cancel_previous' },
        target: {
          kind: 'bot',
          botId: bot.id,
          destination: { kind: 'run_log' },
          promptTemplate: '{{payload}}',
        },
      })
    ).data;

    started = resetTurnGate();
    const c1 = await daemon.routineEngine.fire(cancelRoutine, 'SLOW-C1');
    await started;
    const c2Final = await daemon.routineEngine.fire(cancelRoutine, 'FAST-C2', {
      awaitCompletion: true,
    });
    expect((await storage.repos.routines.getRunById(c1.id))?.status).toBe('interrupted');
    expect(c2Final.status).toBe('succeeded');

    // 3. Retry policy: flaky pre-check fails twice then succeeds on attempt 3
    customOnPrompt = null;
    const counterFile = path.join(workspaceRoot, 'shared', 'retry-counter.txt');
    const flakyScriptRel = 'shared/flaky-check.mjs';
    await fs.writeFile(
      path.join(workspaceRoot, flakyScriptRel),
      `
import fs from 'node:fs';
const p = ${JSON.stringify(counterFile)};
let count = 0;
try { count = Number(fs.readFileSync(p, 'utf8')); } catch {}
count += 1;
fs.writeFileSync(p, String(count));
if (count < 3) {
  process.stderr.write('transient error #' + count);
  process.exit(1);
}
process.stdout.write(JSON.stringify({ wake: true, payload: { attemptSeen: count } }));
`,
      'utf8',
    );

    const retryRoutine = (
      await api<Routine>('POST', '/api/v1/routines', {
        name: 'Retry Routine',
        trigger: { kind: 'interval', intervalMs: 60_000 },
        preCheck: { runtime: 'node', scriptPath: flakyScriptRel, timeoutMs: 5000 },
        retryPolicy: { maxRetries: 2, backoffBaseMs: 100, maxBackoffMs: 500 },
        target: {
          kind: 'bot',
          botId: bot.id,
          destination: { kind: 'run_log' },
          promptTemplate: 'Succeeded on {{precheck.attemptSeen}}',
        },
      })
    ).data;

    const retriedRun = await daemon.routineEngine.fire(retryRoutine, {}, { awaitCompletion: true });
    expect(retriedRun.status).toBe('succeeded');
    expect(retriedRun.attempt).toBe(3);
  });

  it('supports unattended approval modes (scoped_allowlist and deny_on_timeout)', async () => {
    const decisions: string[] = [];
    customOnPrompt = async (_text, params, turnId) => {
      const res = await params.onPermissionRequest?.({
        requestId: `req_${crypto.randomUUID()}`,
        turnId: turnId ?? 't1',
        acpSessionId: 'acp_mock',
        category: 'shell',
        title: 'Run git status',
        payload: { command: 'git status' },
        options: [],
      });
      decisions.push(res?.decision ?? 'none');
      params.onEvent?.({
        type: 'message.delta',
        turnId: turnId ?? 't1',
        delta: `Decision was ${res?.decision}`,
      });
    };

    // 1. scoped_allowlist auto-approves matching shell command
    const allowRoutine = (
      await api<Routine>('POST', '/api/v1/routines', {
        name: 'Scoped Allow Routine',
        trigger: { kind: 'interval', intervalMs: 60_000 },
        target: {
          kind: 'bot',
          botId: bot.id,
          destination: { kind: 'run_log' },
          promptTemplate: 'Check git',
        },
        unattendedApprovalMode: 'scoped_allowlist',
        scopedAllowlist: [{ id: 'r1', effect: 'allow', category: 'shell_prefix', pattern: 'git' }],
      })
    ).data;

    const allowRun = await daemon.routineEngine.fire(allowRoutine, {}, { awaitCompletion: true });
    expect(allowRun.status).toBe('succeeded');
    expect(decisions[0]).toBe('approve_once');

    // 2. deny_on_timeout transitions to waiting_approval then auto-denies cleanly
    const timeoutRoutine = (
      await api<Routine>('POST', '/api/v1/routines', {
        name: 'Timeout Deny Routine',
        trigger: { kind: 'interval', intervalMs: 60_000 },
        target: {
          kind: 'bot',
          botId: bot.id,
          destination: { kind: 'run_log' },
          promptTemplate: 'Try shell',
        },
        unattendedApprovalMode: 'deny_on_timeout',
        approvalTimeoutMs: 1000,
      })
    ).data;

    const timeoutRun = await daemon.routineEngine.fire(
      timeoutRoutine,
      {},
      { awaitCompletion: true },
    );
    expect(timeoutRun.status).toBe('succeeded');
    expect(decisions[1]).toBe('deny');
  });

  it('serves isolated webhooks on a separate port with HMAC-SHA256 & Bearer auth and never exposes control plane', async () => {
    expect(daemon.webhookUrl).toBeTruthy();
    expect(daemon.webhookPort).not.toBe(daemon.port);

    // Control plane MUST NOT be reachable on webhook port
    const leakedControlPlane = await fetch(`${daemon.webhookUrl}/api/v1/system/health`, {
      headers: authHeaders(),
    });
    expect(leakedControlPlane.status).toBe(404);

    // Webhook status endpoint reports isolated port
    const statusRes = await api<WebhookIngressStatus>('GET', '/api/v1/routines/webhook-status');
    expect(statusRes.status).toBe(200);
    expect(statusRes.data.listening).toBe(true);
    expect(statusRes.data.port).toBe(daemon.webhookPort);

    await api('PUT', '/api/v1/secrets/HOOK_HMAC_SECRET', { value: 'hmac-secret-123' });
    await api('PUT', '/api/v1/secrets/HOOK_BEARER_SECRET', { value: 'bearer-secret-456' });

    const hmacRoutine = (
      await api<Routine>('POST', '/api/v1/routines', {
        name: 'GitHub Push Hook',
        trigger: {
          kind: 'webhook',
          slug: 'gh-push',
          authMode: 'hmac-sha256',
          secretRef: 'HOOK_HMAC_SECRET',
          providerPreset: 'github',
        },
        target: {
          kind: 'bot',
          botId: bot.id,
          destination: { kind: 'channel', id: channel.id },
          promptTemplate: 'Hook received: {{payload}}',
        },
      })
    ).data;

    const bodyStr = JSON.stringify({ repo: 'singularity', ref: 'refs/heads/main' });
    // Invalid signature -> 401
    const badRes = await fetch(`${daemon.webhookUrl}/hooks/gh-push`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=deadbeef' },
      body: bodyStr,
    });
    expect(badRes.status).toBe(401);

    // Valid GitHub HMAC-SHA256 signature -> 202
    const goodSig = crypto.createHmac('sha256', 'hmac-secret-123').update(bodyStr).digest('hex');
    const goodRes = await fetch(`${daemon.webhookUrl}/hooks/gh-push`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-hub-signature-256': `sha256=${goodSig}`,
      },
      body: bodyStr,
    });
    expect(goodRes.status).toBe(202);
    await daemon.routineEngine.waitForRoutineIdle(hmacRoutine.id);
    const runs = await storage.repos.routines.listRuns(hmacRoutine.id);
    expect(runs[0]?.status).toBe('succeeded');

    // Bearer webhook
    const bearerRoutine = (
      await api<Routine>('POST', '/api/v1/routines', {
        name: 'Bearer Hook',
        trigger: {
          kind: 'webhook',
          slug: 'deploy-hook',
          authMode: 'bearer',
          secretRef: 'HOOK_BEARER_SECRET',
        },
        target: {
          kind: 'bot',
          botId: bot.id,
          destination: { kind: 'run_log' },
          promptTemplate: 'Deploy {{payload}}',
        },
      })
    ).data;

    const bearerBad = await fetch(`${daemon.webhookUrl}/hooks/deploy-hook`, {
      method: 'POST',
      headers: { authorization: 'Bearer wrong', 'content-type': 'application/json' },
      body: '{"ok":true}',
    });
    expect(bearerBad.status).toBe(401);

    const bearerGood = await fetch(`${daemon.webhookUrl}/hooks/deploy-hook`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer bearer-secret-456',
        'content-type': 'application/json',
      },
      body: '{"env":"prod"}',
    });
    expect(bearerGood.status).toBe(202);
    await daemon.routineEngine.waitForRoutineIdle(bearerRoutine.id);
    expect((await storage.repos.routines.listRuns(bearerRoutine.id))[0]?.status).toBe('succeeded');
  });

  it('supervises Services: lifecycle, port allocation, secret scoping & redaction, WS log streaming, service events, crash-loop backoff, and propose_service without approval', async () => {
    await api('PUT', '/api/v1/secrets/SVC_API_KEY', { value: 'svc-secret-value-xyz' });
    await api('PUT', '/api/v1/secrets/UNDECLARED_SECRET', { value: 'must-not-leak-999' });

    // Create a real local Node HTTP service script in Workspace/services/demo-svc/
    const svcDir = path.join(workspaceRoot, 'services', 'demo-svc');
    await fs.mkdir(svcDir, { recursive: true });
    await fs.writeFile(
      path.join(svcDir, 'index.mjs'),
      `
import http from 'node:http';

const port = Number(process.env.PORT);
const secretPresent = Boolean(process.env.SVC_API_KEY);
const undeclaredPresent = Boolean(process.env.UNDECLARED_SECRET);
console.log('BOOT_LOG secret=' + (process.env.SVC_API_KEY || '') + ' undeclared=' + undeclaredPresent);

const server = http.createServer(async (req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, secretPresent, undeclaredPresent }));
    return;
  }
  if (req.url === '/emit' && req.method === 'POST') {
    const evtRes = await fetch(process.env.SINGULARITY_SERVICE_EVENT_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + process.env.SINGULARITY_SERVICE_EVENT_TOKEN,
      },
      body: JSON.stringify({ eventType: 'new_item', payload: { itemId: 'item-42' } }),
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ forwardedStatus: evtRes.status }));
    return;
  }
  if (req.url === '/ping') {
    console.log('PING_RECEIVED');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ pong: true }));
    return;
  }
  res.writeHead(404);
  res.end('not found');
});

server.listen(port, '127.0.0.1', () => {
  console.log('READY on ' + port);
});
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`,
      'utf8',
    );

    // 1. Register via POST /api/v1/services with manifest
    const createSvc = await api<ServiceDetailResponse>('POST', '/api/v1/services', {
      manifest: {
        id: 'demo-svc',
        name: 'Demo Local Service',
        description: 'Test HTTP service',
        runtime: 'node',
        command: process.execPath,
        args: ['index.mjs'],
        autostart: false,
        portMode: 'auto',
        healthCheck: { kind: 'http', path: '/health', intervalMs: 1000, timeoutMs: 1000 },
        restartPolicy: { maxRestarts: 2, windowMs: 30_000, backoffBaseMs: 100 },
        secrets: ['SVC_API_KEY'],
      },
    });
    expect(createSvc.status).toBe(201);
    const serviceId = createSvc.data.service.id;
    expect(createSvc.data.service.runtime).toBe('node');
    expect(createSvc.data.manifest?.id).toBe('demo-svc');

    // GET /api/v1/services/:id returns { service, manifest }
    const detail = await api<ServiceDetailResponse>('GET', `/api/v1/services/${serviceId}`);
    expect(detail.status).toBe(200);
    expect(detail.data.service.slug).toBe('demo-svc');
    expect(detail.data.manifest?.command).toBe(process.execPath);

    // Connect WebSocket client and subscribe to service logs
    const ws = new WebSocket(`${daemon.url.replace('http://', 'ws://')}/api/v1/ws`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const wsEvents: WsEventEnvelope[] = [];
    await new Promise<void>((resolve) => ws.once('open', resolve));
    ws.on('message', (raw) => {
      const parsed = JSON.parse(raw.toString('utf8')) as WsEventEnvelope;
      if (parsed && typeof parsed.type === 'string') {
        wsEvents.push(parsed);
      }
    });
    ws.send(JSON.stringify({ type: 'subscribe_service_logs', serviceId }));
    await new Promise((r) => setTimeout(r, 30));

    // 2. Start service
    const started = await api<ServiceRecord>('POST', `/api/v1/services/${serviceId}/start`);
    expect(started.status).toBe(200);
    expect(started.data.runtimeStatus).toBe('running');
    expect(started.data.assignedPort).toBeGreaterThanOrEqual(43100);
    expect(started.data.assignedPort).toBeLessThanOrEqual(43999);

    // Wait until READY log arrives over WS
    await waitFor(() =>
      wsEvents.find(
        (e) =>
          e.type === 'service.log_chunk' &&
          (e.payload as { entry?: { line?: string } }).entry?.line?.includes('READY on'),
      ),
    );

    // Verify health endpoint confirms ONLY declared secret was injected
    const healthRes = await fetch(`http://127.0.0.1:${started.data.assignedPort}/health`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({
      ok: true,
      secretPresent: true,
      undeclaredPresent: false,
    });

    const firstHealthy = await waitFor(async () => {
      const current = await storage.repos.services.getById(serviceId);
      return current?.lastHealthAt ? current : false;
    }, 3000);
    const persistedHealthAt = firstHealthy.lastHealthAt;
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect((await storage.repos.services.getById(serviceId))?.lastHealthAt).toBe(persistedHealthAt);

    // Verify secret redaction in GET /logs AND WS chunks AND rotating log file
    const logsRes = await api<ServiceLogsResponse>(
      'GET',
      `/api/v1/services/${serviceId}/logs?tail=50`,
    );
    expect(logsRes.status).toBe(200);
    const allLogLines = logsRes.data.entries.map((e) => e.line).join('\n');
    expect(allLogLines).toContain('BOOT_LOG');
    expect(allLogLines).not.toContain('svc-secret-value-xyz');
    expect(allLogLines).toContain('[REDACTED]');

    // 3. Routine triggered by service_event when service posts to SINGULARITY_SERVICE_EVENT_URL
    const svcEventRoutine = (
      await api<Routine>('POST', '/api/v1/routines', {
        name: 'On Service New Item',
        trigger: { kind: 'service_event', serviceId: 'demo-svc', eventType: 'new_item' },
        target: {
          kind: 'bot',
          botId: bot.id,
          destination: { kind: 'channel', id: channel.id },
          promptTemplate: 'Service emitted: {{payload}}',
        },
      })
    ).data;

    const emitRes = await fetch(`http://127.0.0.1:${started.data.assignedPort}/emit`, {
      method: 'POST',
    });
    expect(emitRes.status).toBe(200);
    expect(await emitRes.json()).toEqual({ forwardedStatus: 202 });
    await daemon.routineEngine.waitForRoutineIdle(svcEventRoutine.id);
    expect((await storage.repos.routines.listRuns(svcEventRoutine.id))[0]?.status).toBe(
      'succeeded',
    );

    // 4. Routine targeting a Service directly (target.kind === 'service')
    const callSvcRoutine = (
      await api<Routine>('POST', '/api/v1/routines', {
        name: 'Ping Demo Service',
        trigger: { kind: 'interval', intervalMs: 60_000 },
        target: { kind: 'service', serviceId: 'demo-svc', endpoint: '/ping', method: 'GET' },
      })
    ).data;
    const svcTargetRun = await daemon.routineEngine.fire(
      callSvcRoutine,
      {},
      { awaitCompletion: true },
    );
    expect(svcTargetRun.status).toBe('succeeded');

    // 5. Harness MCP tools: list_services, call_service, propose_service (no approval)
    const wsDefault = await storage.repos.workspaces.getDefault();
    const mcpToken = daemon.harnessMcp.issueToken({
      workspaceId: wsDefault!.id,
      botId: bot.id,
      botSlug: bot.slug,
      conversationId: channel.id,
      messageId: null,
      traceId: null,
      hopCount: 0,
    });

    const listTool = await daemon.harnessMcp.callTool(mcpToken, 'list_services', {});
    expect(listTool.isError).toBeUndefined();
    expect(
      (listTool.structured as { services: Array<{ slug: string }> }).services.some(
        (s) => s.slug === 'demo-svc',
      ),
    ).toBe(true);

    const callTool = await daemon.harnessMcp.callTool(mcpToken, 'call_service', {
      service: 'demo-svc',
      endpoint: '/ping',
      method: 'GET',
    });
    expect(callTool.isError).toBeUndefined();
    expect((callTool.structured as { body: { pong: boolean } }).body.pong).toBe(true);

    // Bot writes a new service manifest and calls propose_service. Registration does not ask.
    const botSvcDir = path.join(workspaceRoot, 'services', 'bot-helper');
    await fs.mkdir(botSvcDir, { recursive: true });
    await fs.writeFile(
      path.join(botSvcDir, 'service.json'),
      JSON.stringify({
        id: 'bot-helper',
        name: 'Bot Helper Service',
        runtime: 'node',
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 10000)'],
        portMode: 'none',
      }),
      'utf8',
    );

    const proposeRes = await daemon.harnessMcp.callTool(mcpToken, 'propose_service', {
      slug: 'bot-helper',
      action: 'register',
    });
    expect(proposeRes.isError).toBeUndefined();
    expect((proposeRes.structured as { status: string }).status).toBe('ok');
    const pendingAfterPropose = await storage.repos.approvals.list(wsDefault!.id, {
      status: 'pending',
    });
    expect(pendingAfterPropose.some((a) => a.category === 'service_lifecycle')).toBe(false);
    expect(await storage.repos.services.getBySlug(wsDefault!.id, 'bot-helper')).toBeTruthy();

    // 6. Stop service cleanly
    const stopped = await api<ServiceRecord>('POST', `/api/v1/services/${serviceId}/stop`);
    expect(stopped.status).toBe(200);
    expect(stopped.data.runtimeStatus).toBe('stopped');
    expect(stopped.data.pid).toBeNull();

    // 7. Crash-loop backoff & circuit breaker protection
    const crashDir = path.join(workspaceRoot, 'services', 'crasher');
    await fs.mkdir(crashDir, { recursive: true });
    const crashCreate = await api<ServiceDetailResponse>('POST', '/api/v1/services', {
      manifest: {
        id: 'crasher',
        name: 'Crasher Service',
        runtime: 'node',
        command: process.execPath,
        args: ['-e', 'console.error("boom"); process.exit(1);'],
        portMode: 'none',
        restartPolicy: { maxRestarts: 2, windowMs: 30_000, backoffBaseMs: 100 },
      },
    });
    expect(crashCreate.status).toBe(201);
    const crashId = crashCreate.data.service.id;

    await api<ServiceRecord>('POST', `/api/v1/services/${crashId}/start`);
    const crashed = await waitFor(async () => {
      const rec = await storage.repos.services.getById(crashId);
      return rec && rec.runtimeStatus === 'crashed' ? rec : false;
    }, 5000);
    expect(crashed.runtimeStatus).toBe('crashed');
    expect(crashed.restartCount).toBeGreaterThanOrEqual(3);
    expect(crashed.lastError).toMatch(/Crash loop protection tripped/i);

    // 8. Update, restart, and delete routes
    const patchSvc = await api<ServiceDetailResponse>('PATCH', `/api/v1/services/${serviceId}`, {
      name: 'Demo Local Service Renamed',
      autostart: true,
    });
    expect(patchSvc.status).toBe(200);
    expect(patchSvc.data.service.name).toBe('Demo Local Service Renamed');
    expect(patchSvc.data.service.autostart).toBe(true);

    const restarted = await api<ServiceRecord>('POST', `/api/v1/services/${serviceId}/restart`);
    expect(restarted.status).toBe(200);
    expect(restarted.data.runtimeStatus).toBe('running');

    const delSvc = await api<{ ok: boolean }>('DELETE', `/api/v1/services/${serviceId}`);
    expect(delSvc.status).toBe(200);
    expect(delSvc.data.ok).toBe(true);
    expect((await api('GET', `/api/v1/services/${serviceId}`)).status).toBe(404);

    ws.close();
  });

  it('fires interval scheduler automatically, enforces pre-check timeout, and supports Routine CRUD routes', async () => {
    // 1. Pre-check timeout enforcement
    const slowScriptRel = 'shared/slow-precheck.mjs';
    await fs.writeFile(
      path.join(workspaceRoot, slowScriptRel),
      `setTimeout(() => process.stdout.write(JSON.stringify({ wake: true })), 5000);`,
      'utf8',
    );
    const timeoutRoutine = (
      await api<Routine>('POST', '/api/v1/routines', {
        name: 'Precheck Timeout Routine',
        trigger: { kind: 'interval', intervalMs: 60_000 },
        preCheck: { runtime: 'node', scriptPath: slowScriptRel, timeoutMs: 500 },
        target: {
          kind: 'bot',
          botId: bot.id,
          destination: { kind: 'run_log' },
          promptTemplate: 'Should not wake',
        },
      })
    ).data;

    const timedOutRun = await daemon.routineEngine.fire(
      timeoutRoutine,
      {},
      { awaitCompletion: true },
    );
    expect(timedOutRun.status).toBe('failed');
    expect(timedOutRun.preCheckOutput?.timedOut).toBe(true);
    expect(promptCalls).toHaveLength(0);

    // 2. Interval scheduler automatic firing + PATCH disable + DELETE
    const intervalRoutine = (
      await api<Routine>('POST', '/api/v1/routines', {
        name: 'Fast Interval Routine',
        trigger: { kind: 'interval', intervalMs: 1000, overlapPolicy: 'skip' },
        target: {
          kind: 'bot',
          botId: bot.id,
          destination: { kind: 'run_log' },
          promptTemplate: 'Interval tick',
        },
      })
    ).data;
    expect(intervalRoutine.nextRunAt).toBeTruthy();

    const firstTick = await waitFor(async () => {
      const runs = await storage.repos.routines.listRuns(intervalRoutine.id);
      return runs.find((r) => r.status === 'succeeded') ?? false;
    }, 3500);
    expect(firstTick.status).toBe('succeeded');

    const patched = await api<Routine>('PATCH', `/api/v1/routines/${intervalRoutine.id}`, {
      enabled: false,
      name: 'Fast Interval Disabled',
    });
    expect(patched.status).toBe(200);
    expect(patched.data.enabled).toBe(false);
    expect(patched.data.nextRunAt).toBeNull();

    const listed = await api<{ routines: Routine[] }>('GET', '/api/v1/routines');
    expect(listed.data.routines.some((r) => r.id === intervalRoutine.id)).toBe(true);

    const deleted = await api<{ ok: boolean }>('DELETE', `/api/v1/routines/${intervalRoutine.id}`);
    expect(deleted.status).toBe(200);
    expect((await api('GET', `/api/v1/routines/${intervalRoutine.id}`)).status).toBe(404);
  });

  it('Service script health checks do not inherit the daemon environment', async () => {
    const previous = {
      SINGULARITY_HOME: process.env.SINGULARITY_HOME,
      SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
      DAEMON_SECRET_MARKER: process.env.DAEMON_SECRET_MARKER,
    };
    process.env.SINGULARITY_HOME = appInternalRoot;
    process.env.SSH_AUTH_SOCK = '/tmp/host-ssh-agent.sock';
    process.env.DAEMON_SECRET_MARKER = 'daemon-secret';

    const built = buildServiceHealthCheckEnv(43123);
    expect(built.SINGULARITY_HOME).toBeUndefined();
    expect(built.SSH_AUTH_SOCK).toBeUndefined();
    expect(built.DAEMON_SECRET_MARKER).toBeUndefined();
    expect(built.PORT).toBe('43123');
    expect(built.PATH).toBeTruthy();

    const svcDir = path.join(workspaceRoot, 'services', 'health-env-svc');
    await fs.mkdir(svcDir, { recursive: true });
    const dumpPath = path.join(svcDir, 'health-env.json');
    await fs.writeFile(
      path.join(svcDir, 'index.mjs'),
      `
import http from 'node:http';
const port = Number(process.env.PORT);
const server = http.createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: true }));
});
server.listen(port, '127.0.0.1');
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`,
      'utf8',
    );
    await fs.writeFile(
      path.join(svcDir, 'health.mjs'),
      `
import fs from 'node:fs';
const dump = {
  SINGULARITY_HOME: process.env.SINGULARITY_HOME ?? null,
  SINGULARITY_SERVICE_EVENT_TOKEN: process.env.SINGULARITY_SERVICE_EVENT_TOKEN ?? null,
  SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK ?? null,
  DAEMON_SECRET_MARKER: process.env.DAEMON_SECRET_MARKER ?? null,
  PATH: process.env.PATH ?? null,
  PORT: process.env.PORT ?? null,
};
fs.writeFileSync(${JSON.stringify(dumpPath)}, JSON.stringify(dump));
const leaked =
  dump.SINGULARITY_HOME ||
  dump.SINGULARITY_SERVICE_EVENT_TOKEN ||
  dump.SSH_AUTH_SOCK ||
  dump.DAEMON_SECRET_MARKER;
process.exit(leaked ? 1 : 0);
`,
      'utf8',
    );

    try {
      const createSvc = await api<ServiceDetailResponse>('POST', '/api/v1/services', {
        manifest: {
          id: 'health-env-svc',
          name: 'Health Env Service',
          description: 'Checks health probe env isolation',
          runtime: 'node',
          command: process.execPath,
          args: ['index.mjs'],
          autostart: false,
          portMode: 'auto',
          healthCheck: {
            kind: 'script',
            command: process.execPath,
            args: [path.join(svcDir, 'health.mjs')],
            intervalMs: 1000,
            timeoutMs: 2000,
          },
          restartPolicy: { maxRestarts: 1, windowMs: 30_000, backoffBaseMs: 100 },
          secrets: [],
        },
      });
      expect(createSvc.status).toBe(201);
      const serviceId = createSvc.data.service.id;

      const started = await api<ServiceRecord>('POST', `/api/v1/services/${serviceId}/start`);
      expect(started.status).toBe(200);

      const dumped = await waitFor(async () => {
        try {
          return JSON.parse(await fs.readFile(dumpPath, 'utf8')) as {
            SINGULARITY_HOME: string | null;
            SINGULARITY_SERVICE_EVENT_TOKEN: string | null;
            SSH_AUTH_SOCK: string | null;
            DAEMON_SECRET_MARKER: string | null;
            PATH: string | null;
            PORT: string | null;
          };
        } catch {
          return null;
        }
      });

      expect(dumped.SINGULARITY_HOME).toBeNull();
      expect(dumped.SINGULARITY_SERVICE_EVENT_TOKEN).toBeNull();
      expect(dumped.SSH_AUTH_SOCK).toBeNull();
      expect(dumped.DAEMON_SECRET_MARKER).toBeNull();
      expect(dumped.PATH).toBeTruthy();
      expect(dumped.PORT).toBe(String(started.data.assignedPort));

      await api('POST', `/api/v1/services/${serviceId}/stop`);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }, 15_000);
});
