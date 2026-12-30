import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type {
  Bot,
  Conversation,
  GlobalSearchResponse,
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
import {
  createSqliteStorageProvider,
  writeWorkspaceFile,
  type StorageProvider,
} from '@singularity/storage';
import { LocalTokenAuthStrategy } from './auth.js';
import { runBootCrashRecovery } from './recovery.js';
import type { ProviderRuntimeAdapter } from './routes/providers.js';
import { startDaemonServer, type RunningDaemon } from './server.js';

function createMockDriver(opts: {
  id: string;
  displayName?: string;
  onSpawn?: (params: SpawnSessionParams) => void;
  onPrompt: (text: string, params: SpawnSessionParams, turnId?: string) => Promise<void>;
}): ProviderDriver {
  return {
    id: opts.id,
    displayName: opts.displayName ?? opts.id,
    transport: 'acp-stdio',
    async detectInstallation(): Promise<DetectionResult> {
      return {
        driverId: opts.id,
        installed: true,
        binaryPath: `/usr/local/bin/${opts.id}`,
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
        latencyMs: 3,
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
      opts.onSpawn?.(params);
      return {
        acpSessionId: `acp_${opts.id}_${Math.random().toString(36).slice(2, 8)}`,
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
          await opts.onPrompt(text, params, turnId);
        },
        async cancel() {},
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

describe('Phase 5 — Global FTS5 Search, Boot Crash Recovery & Resume/Retry Turns', () => {
  let storage: StorageProvider;
  let tempDir: string;
  let runningDaemon: RunningDaemon | null = null;
  const token = 'phase5-test-token-0123456789abcdef0123456789abcdef';
  const authHeaders = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };

  beforeEach(async () => {
    storage = createSqliteStorageProvider({ dbPath: ':memory:' });
    await storage.migrate();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'singularity-phase5-'));
  });

  afterEach(async () => {
    if (runningDaemon) {
      await runningDaemon.close();
      runningDaemon = null;
    }
    await storage.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('serves unified GET /api/v1/search across FTS5 messages, Bots, Conversations, Routines, Services, and Workspace Files', async () => {
    const driver = createMockDriver({
      id: 'search-driver',
      async onPrompt(text, params, turnId) {
        params.onEvent?.({
          type: 'message.delta',
          turnId: turnId ?? 't',
          delta: `Summary of competitor pricing for ${text}`,
        });
      },
    });

    runningDaemon = await startDaemonServer({
      port: 0,
      storage,
      auth: new LocalTokenAuthStrategy(token),
      runtime: createRuntimeAdapter(driver),
    });

    // Reject unauthenticated search
    const unauth = await fetch(`${runningDaemon.url}/api/v1/search?q=pricing`);
    expect(unauth.status).toBe(401);

    const wsRoot = path.join(tempDir, 'ws-search');
    const ws = (await (
      await fetch(`${runningDaemon.url}/api/v1/system/initialize`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ name: 'Singularity QA', rootPath: wsRoot }),
      })
    ).json()) as Workspace;

    const prof = (await (
      await fetch(`${runningDaemon.url}/api/v1/providers/profiles`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ driverId: 'search-driver', name: 'Search Driver' }),
      })
    ).json()) as ProviderProfile;

    const bot = (await (
      await fetch(`${runningDaemon.url}/api/v1/bots`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          slug: 'pricing-analyst',
          name: 'Pricing Analyst',
          description: 'Tracks competitor pricing and packaging',
          avatar: { kind: 'emoji', value: '📊' },
          defaultProviderProfileId: prof.id,
        }),
      })
    ).json()) as Bot;

    const channel = (await (
      await fetch(`${runningDaemon.url}/api/v1/conversations`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          kind: 'channel',
          title: 'pricing-launch',
          topic: 'Launch pricing strategy',
          memberBotIds: [bot.id],
        }),
      })
    ).json()) as Conversation;

    const now = new Date().toISOString();

    // Seed an active message and an archived conversation message
    await storage.repos.messages.upsert({
      id: 'msg_searchable',
      workspaceId: ws.id,
      conversationId: channel.id,
      actor: { kind: 'bot', id: bot.id, displayName: bot.name },
      turnId: 'turn_search_1',
      providerProfileId: prof.id,
      status: 'completed',
      contentMd: 'Published Q4 competitor pricing tiers and Enterprise discount schedule.',
      blocks: [],
      traceId: null,
      hopCount: 0,
      parentDelegationId: null,
      createdAt: now,
      updatedAt: now,
    });

    await storage.repos.conversations.upsert({
      id: 'conv_archived',
      workspaceId: ws.id,
      kind: 'channel',
      title: 'pricing-archived',
      topic: 'Old pricing notes',
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: null,
      archivedAt: now,
      createdAt: now,
      updatedAt: now,
    });
    await storage.repos.messages.upsert({
      id: 'msg_archived',
      workspaceId: ws.id,
      conversationId: 'conv_archived',
      actor: { kind: 'human', id: 'local-owner' },
      turnId: null,
      providerProfileId: null,
      status: 'completed',
      contentMd: 'Archived pricing data that must never appear in search.',
      blocks: [],
      traceId: null,
      hopCount: 0,
      parentDelegationId: null,
      createdAt: now,
      updatedAt: now,
    });

    // Seed a matching Routine and Service
    await storage.repos.routines.upsert({
      id: 'rtn_pricing',
      workspaceId: ws.id,
      name: 'Daily Pricing Monitor',
      enabled: true,
      trigger: { kind: 'cron', expression: '0 9 * * *', timezone: 'UTC', overlapPolicy: 'skip' },
      preCheck: null,
      target: {
        kind: 'bot',
        botId: bot.id,
        destination: { kind: 'channel', id: channel.id },
        promptTemplate: 'Check pricing changes',
      },
      overlapPolicy: 'skip',
      retryPolicy: { maxRetries: 0, backoffBaseMs: 1000, maxBackoffMs: 60_000 },
      unattendedApprovalMode: 'pause_and_notify',
      approvalTimeoutMs: null,
      scopedAllowlist: [],
      lastRunAt: null,
      nextRunAt: null,
      createdAt: now,
      updatedAt: now,
    });

    await storage.repos.services.upsert({
      id: 'svc_pricing',
      workspaceId: ws.id,
      slug: 'pricing-scraper',
      name: 'Pricing Scraper',
      description: 'Monitors public pricing pages',
      runtime: 'node',
      manifestPath: 'services/pricing-scraper/service.json',
      autostart: false,
      assignedPort: 43120,
      desiredState: 'stopped',
      runtimeStatus: 'running',
      pid: 9999,
      lastHealthAt: now,
      restartCount: 0,
      lastError: null,
      createdBy: { kind: 'human', id: 'local-owner' },
      createdAt: now,
      updatedAt: now,
    });

    // Seed workspace files (shared + private)
    await writeWorkspaceFile(wsRoot, 'shared/pricing-matrix.md', '# Pricing Matrix\n');
    await writeWorkspaceFile(
      wsRoot,
      'bots/pricing-analyst/private/pricing-notes.md',
      '# Private\n',
    );

    // Empty query returns empty messages/files while surfacing active entities for quick-jump
    const emptyRes = (await (
      await fetch(`${runningDaemon.url}/api/v1/search?q=   `, { headers: authHeaders })
    ).json()) as GlobalSearchResponse;
    expect(emptyRes.messages).toEqual([]);
    expect(emptyRes.files).toEqual([]);
    expect(emptyRes.bots.map((b) => b.slug)).toEqual(['pricing-analyst']);

    // Prefix search "pricin" matches across ALL 6 entity categories & excludes archived conversation
    const searchRes = (await (
      await fetch(`${runningDaemon.url}/api/v1/search?q=pricin&limit=10`, { headers: authHeaders })
    ).json()) as GlobalSearchResponse;

    expect(searchRes.query).toBe('pricin');
    expect(searchRes.messages).toHaveLength(1);
    expect(searchRes.messages[0]).toMatchObject({
      messageId: 'msg_searchable',
      conversationId: channel.id,
      conversationTitle: 'pricing-launch',
      conversationKind: 'channel',
    });
    expect(searchRes.messages[0]!.snippet).toContain('[[pricing]]');
    expect(searchRes.bots.map((b) => b.slug)).toEqual(['pricing-analyst']);
    expect(searchRes.conversations.map((c) => c.title)).toEqual(['pricing-launch']);
    expect(searchRes.routines.map((r) => r.name)).toEqual(['Daily Pricing Monitor']);
    expect(searchRes.services.map((s) => s.slug)).toEqual(['pricing-scraper']);
    expect(searchRes.files.map((f) => f.path)).toContain('shared/pricing-matrix.md');
    expect(searchRes.files.find((f) => f.path.includes('private/'))?.isPrivate).toBe(true);

    // Punctuation-only query returns 200 with empty hits (no FTS5 error)
    const punctRes = await fetch(
      `${runningDaemon.url}/api/v1/search?q=${encodeURIComponent('*** "" ()')}`,
      {
        headers: authHeaders,
      },
    );
    expect(punctRes.status).toBe(200);
    expect(((await punctRes.json()) as GlobalSearchResponse).messages).toEqual([]);
  });

  it('reconciles all in-flight state on daemon boot crash recovery and records an audit log entry', async () => {
    const now = '2026-12-14T10:00:00.000Z';
    await storage.repos.workspaces.upsert({
      id: 'ws_crash',
      name: 'Crash WS',
      rootPath: path.join(tempDir, 'ws-crash'),
      baseSystemPrompt: 'Base',
      maxAutonomousHops: 6,
      isolationGlobalEnabled: true,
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
      initialized: true,
      createdAt: now,
      updatedAt: now,
    });

    await storage.repos.providerProfiles.upsert({
      id: 'prof_1',
      workspaceId: 'ws_crash',
      driverId: 'agy',
      name: 'Antigravity',
      commandOverride: null,
      args: ['acp', '--stdio'],
      defaultModel: null,
      envSecretRefs: {},
      capabilities: {
        supportsLoadSession: true,
        supportsSystemPrompt: 'append',
        supportsMcpStdio: true,
        supportsMcpHttp: false,
        supportsMultimodal: false,
        supportsModelSelection: false,
        supportsPermissionRequests: true,
      },
      authStatus: 'authenticated',
      createdAt: now,
      updatedAt: now,
    });

    await storage.repos.bots.upsert({
      id: 'bot_1',
      workspaceId: 'ws_crash',
      slug: 'researcher',
      name: 'Researcher',
      description: 'Researcher bot',
      avatar: { kind: 'emoji', value: '🔬' },
      defaultProviderProfileId: 'prof_1',
      defaultModel: null,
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
      id: 'conv_1',
      workspaceId: 'ws_crash',
      kind: 'direct_chat',
      title: 'Bot',
      topic: '',
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: 'bot_1',
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    await storage.repos.messages.upsert({
      id: 'msg_inflight',
      workspaceId: 'ws_crash',
      conversationId: 'conv_1',
      actor: { kind: 'bot', id: 'bot_1' },
      turnId: 'turn_crashed',
      providerProfileId: 'prof_1',
      status: 'streaming',
      contentMd: 'Half-streamed answer before SIGKILL',
      blocks: [{ kind: 'thought', text: 'Working...' }],
      traceId: null,
      hopCount: 0,
      parentDelegationId: null,
      createdAt: now,
      updatedAt: now,
    });

    await storage.repos.sessions.upsert({
      id: 'sess_warm',
      workspaceId: 'ws_crash',
      botId: 'bot_1',
      contextType: 'direct_chat',
      contextId: 'conv_1',
      providerProfileId: 'prof_1',
      acpSessionId: 'acp_live_99',
      state: 'warm',
      lastActiveAt: now,
      createdAt: now,
    });

    await storage.repos.routines.upsert({
      id: 'rtn_1',
      workspaceId: 'ws_crash',
      name: 'Monitor',
      enabled: true,
      trigger: { kind: 'interval', intervalMs: 60_000, overlapPolicy: 'skip' },
      preCheck: null,
      target: {
        kind: 'bot',
        botId: 'bot_1',
        destination: { kind: 'run_log' },
        promptTemplate: 'Run check',
      },
      overlapPolicy: 'skip',
      retryPolicy: { maxRetries: 0, backoffBaseMs: 1000, maxBackoffMs: 60_000 },
      unattendedApprovalMode: 'pause_and_notify',
      approvalTimeoutMs: null,
      scopedAllowlist: [],
      lastRunAt: null,
      nextRunAt: null,
      createdAt: now,
      updatedAt: now,
    });

    await storage.repos.routines.upsertRun({
      id: 'run_inflight',
      workspaceId: 'ws_crash',
      routineId: 'rtn_1',
      status: 'waiting_approval',
      resultConversationId: null,
      resultMessageId: null,
      error: null,
      attempt: 1,
      durationMs: null,
      startedAt: now,
      finishedAt: null,
    });

    await storage.repos.approvals.upsert({
      id: 'appr_orphan',
      workspaceId: 'ws_crash',
      botId: 'bot_1',
      codeSessionId: null,
      conversationId: 'conv_1',
      messageId: 'msg_inflight',
      routineRunId: 'run_inflight',
      category: 'shell',
      title: 'Run deploy script',
      payload: { command: 'npm run deploy' },
      status: 'pending',
      resolvedByActorId: null,
      resolutionNote: null,
      createdAt: now,
      resolvedAt: null,
    });

    await storage.repos.services.upsert({
      id: 'svc_stale',
      workspaceId: 'ws_crash',
      slug: 'feed-worker',
      name: 'Feed Worker',
      description: 'Worker',
      runtime: 'node',
      manifestPath: 'services/feed-worker/service.json',
      autostart: true,
      assignedPort: 43101,
      desiredState: 'running',
      runtimeStatus: 'running',
      pid: 55555,
      lastHealthAt: now,
      restartCount: 0,
      lastError: null,
      createdBy: { kind: 'human', id: 'local-owner' },
      createdAt: now,
      updatedAt: now,
    });

    const summary = await runBootCrashRecovery({
      storage,
      workspaceId: 'ws_crash',
    });

    expect(summary).toEqual({
      workspaceId: 'ws_crash',
      interruptedMessages: 1,
      interruptedCodeMessages: 0,
      interruptedAgentRuns: 0,
      releasedWriterLocks: 0,
      parkedSessions: 1,
      parkedCodeSessions: 0,
      interruptedRoutineRuns: 1,
      expiredApprovals: 1,
      resetServices: 1,
      recoveredChecklists: 0,
    });

    const msg = await storage.repos.messages.getById('msg_inflight');
    expect(msg?.status).toBe('interrupted');
    expect(msg?.contentMd).toBe('Half-streamed answer before SIGKILL');

    const sess = await storage.repos.sessions.getByKey(
      'ws_crash',
      'bot_1',
      'direct_chat',
      'conv_1',
    );
    expect(sess?.state).toBe('parked');
    expect(sess?.acpSessionId).toBe('acp_live_99');

    const run = await storage.repos.routines.getRunById('run_inflight');
    expect(run?.status).toBe('interrupted');

    const appr = await storage.repos.approvals.getById('appr_orphan');
    expect(appr?.status).toBe('expired');

    const svc = await storage.repos.services.getById('svc_stale');
    expect(svc?.runtimeStatus).toBe('stopped');
    expect(svc?.pid).toBeNull();

    const audits = await storage.repos.auditLogs.listRecent('ws_crash');
    expect(audits).toHaveLength(1);
    expect(audits[0]?.action).toBe('daemon.boot_recovery');

    // Second run with nothing left to recover is a clean no-op (no duplicate audit entry)
    const secondSummary = await runBootCrashRecovery({
      storage,
      workspaceId: 'ws_crash',
    });
    expect(secondSummary).toEqual({
      workspaceId: 'ws_crash',
      interruptedMessages: 0,
      interruptedCodeMessages: 0,
      interruptedAgentRuns: 0,
      releasedWriterLocks: 0,
      parkedSessions: 0,
      parkedCodeSessions: 0,
      interruptedRoutineRuns: 0,
      expiredApprovals: 0,
      resetServices: 0,
      recoveredChecklists: 0,
    });
    expect(await storage.repos.auditLogs.listRecent('ws_crash')).toHaveLength(1);
  });

  it('handles unexpected ACP subprocess crash -> interrupted (preserving partial output), Resume with <partial_output> + DB turnId update, and Retry Turn on fresh session', async () => {
    const promptsA: string[] = [];
    const promptsB: string[] = [];
    let spawnCountA = 0;
    let callNumA = 0;

    const driverA = createMockDriver({
      id: 'crash-driver-a',
      displayName: 'Driver A',
      onSpawn() {
        spawnCountA += 1;
      },
      async onPrompt(text, params, turnId) {
        promptsA.push(text);
        callNumA += 1;
        const tid = turnId ?? 't';

        if (callNumA === 1) {
          // Stream partial output then crash unexpectedly
          params.onEvent?.({ type: 'message.delta', turnId: tid, delta: 'Step 1 complete. ' });
          throw new Error('ACP process exited unexpectedly with code 137');
        }

        if (callNumA === 2) {
          // First resume also gets interrupted so we can test second resume with updated turnId!
          params.onEvent?.({ type: 'message.delta', turnId: tid, delta: 'Step 2 complete. ' });
          throw new Error('ACP process exited unexpectedly with code 143');
        }

        if (callNumA === 3) {
          // Second resume succeeds cleanly
          params.onEvent?.({ type: 'message.delta', turnId: tid, delta: 'Step 3 finished!' });
          return;
        }

        // Subsequent turn crashes so we can test mode: 'retry'
        params.onEvent?.({ type: 'message.delta', turnId: tid, delta: 'Bad partial draft' });
        throw new Error('ACP process exited unexpectedly with code 1');
      },
    });

    const driverB = createMockDriver({
      id: 'fresh-driver-b',
      displayName: 'Driver B',
      async onPrompt(text, params, turnId) {
        promptsB.push(text);
        params.onEvent?.({
          type: 'message.delta',
          turnId: turnId ?? 't',
          delta: 'Clean retried response from B',
        });
      },
    });

    runningDaemon = await startDaemonServer({
      port: 0,
      storage,
      auth: new LocalTokenAuthStrategy(token),
      runtime: createRuntimeAdapter(driverA, driverB),
    });

    await fetch(`${runningDaemon.url}/api/v1/system/initialize`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ rootPath: path.join(tempDir, 'ws-resume') }),
    });

    const profA = (await (
      await fetch(`${runningDaemon.url}/api/v1/providers/profiles`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ driverId: 'crash-driver-a', name: 'Profile A' }),
      })
    ).json()) as ProviderProfile;

    const profB = (await (
      await fetch(`${runningDaemon.url}/api/v1/providers/profiles`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ driverId: 'fresh-driver-b', name: 'Profile B' }),
      })
    ).json()) as ProviderProfile;

    const bot = (await (
      await fetch(`${runningDaemon.url}/api/v1/bots`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          slug: 'architect',
          name: 'Architect',
          avatar: { kind: 'emoji', value: '🏗️' },
          defaultProviderProfileId: profA.id,
        }),
      })
    ).json()) as Bot;

    const conv = (await (
      await fetch(`${runningDaemon.url}/api/v1/conversations`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ kind: 'direct_chat', botId: bot.id }),
      })
    ).json()) as Conversation;

    const wsUrl = runningDaemon.url.replace('http://', 'ws://') + '/api/v1/ws';
    const { ws, events } = await connectWs(wsUrl, token);

    // 1. Turn 1 crashes mid-stream -> must become 'interrupted' with preserved partial text & reason
    const t1 = (await (
      await fetch(`${runningDaemon.url}/api/v1/conversations/${conv.id}/messages`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ contentMd: 'Write three deployment steps' }),
      })
    ).json()) as { turnId: string; assistantMessage: Message };

    const int1 = await waitForWsEvent(
      events,
      (e) =>
        e.type === 'turn.interrupted' && (e.payload as { turnId: string }).turnId === t1.turnId,
    );
    expect((int1.payload as { reason?: string }).reason).toContain(
      'ACP process exited unexpectedly',
    );

    const msgAfterCrash1 = await storage.repos.messages.getById(t1.assistantMessage.id);
    expect(msgAfterCrash1?.status).toBe('interrupted');
    expect(msgAfterCrash1?.contentMd).toBe('Step 1 complete. ');

    // 2. Resume #1 (mode: 'resume') -> passes <partial_output>, updates turnId in SQLite, crashes again
    const resume1Res = await fetch(
      `${runningDaemon.url}/api/v1/conversations/${conv.id}/turns/${t1.turnId}/resume`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ mode: 'resume' }),
      },
    );
    expect(resume1Res.status).toBe(200);
    const resume1 = (await resume1Res.json()) as { ok: boolean; mode: string; turnId: string };
    expect(resume1.mode).toBe('resume');
    expect(resume1.turnId).not.toBe(t1.turnId);

    await waitForWsEvent(
      events,
      (e) =>
        e.type === 'turn.interrupted' &&
        (e.payload as { turnId: string }).turnId === resume1.turnId,
    );

    // Prompt sent to Driver A after crash eviction must include <partial_output>
    expect(promptsA[1]).toContain('<partial_output>');
    expect(promptsA[1]).toContain('Step 1 complete.');

    // DB must store the NEW turnId so we can resume a second time using resume1.turnId!
    const msgAfterCrash2 = await storage.repos.messages.getById(t1.assistantMessage.id);
    expect(msgAfterCrash2?.turnId).toBe(resume1.turnId);
    expect(msgAfterCrash2?.contentMd).toBe('Step 1 complete. Step 2 complete. ');

    // 3. Resume #2 using resume1.turnId -> completes cleanly!
    const resume2Res = await fetch(
      `${runningDaemon.url}/api/v1/conversations/${conv.id}/turns/${resume1.turnId}/resume`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ mode: 'resume' }),
      },
    );
    expect(resume2Res.status).toBe(200);
    const resume2 = (await resume2Res.json()) as { ok: boolean; turnId: string };

    await waitForWsEvent(
      events,
      (e) =>
        e.type === 'turn.completed' && (e.payload as { turnId: string }).turnId === resume2.turnId,
    );

    const completedMsg = await storage.repos.messages.getById(t1.assistantMessage.id);
    expect(completedMsg?.status).toBe('completed');
    expect(completedMsg?.contentMd).toBe('Step 1 complete. Step 2 complete. Step 3 finished!');
    expect(spawnCountA).toBe(3);

    // 4. Turn 4 crashes -> Retry Turn (mode: 'retry') switching to Profile B resets partial output
    const t4 = (await (
      await fetch(`${runningDaemon.url}/api/v1/conversations/${conv.id}/messages`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ contentMd: 'Generate fresh checklist' }),
      })
    ).json()) as { turnId: string; assistantMessage: Message };

    await waitForWsEvent(
      events,
      (e) =>
        e.type === 'turn.interrupted' && (e.payload as { turnId: string }).turnId === t4.turnId,
    );

    const retryRes = await fetch(
      `${runningDaemon.url}/api/v1/conversations/${conv.id}/turns/${t4.turnId}/resume`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ mode: 'retry', providerProfileId: profB.id }),
      },
    );
    expect(retryRes.status).toBe(200);
    const retryBody = (await retryRes.json()) as { ok: boolean; mode: string; turnId: string };
    expect(retryBody.mode).toBe('retry');

    await waitForWsEvent(
      events,
      (e) =>
        e.type === 'turn.completed' &&
        (e.payload as { turnId: string }).turnId === retryBody.turnId,
    );

    const retriedMsg = await storage.repos.messages.getById(t4.assistantMessage.id);
    expect(retriedMsg?.status).toBe('completed');
    expect(retriedMsg?.providerProfileId).toBe(profB.id);
    // Partial bad draft was discarded cleanly!
    expect(retriedMsg?.contentMd).toBe('Clean retried response from B');
    expect(promptsB[0]).toContain('Generate fresh checklist');

    ws.close();
  });
});
