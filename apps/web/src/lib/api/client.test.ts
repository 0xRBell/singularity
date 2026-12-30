import { describe, expect, it, vi } from 'vitest';
import type { Approval, Workspace, WsEventEnvelope } from '@singularity/contracts';
import {
  DaemonApiError,
  DaemonClient,
  extractAgentDeepLinkFromLocation,
  extractBootstrapCodeFromHash,
  type WebSocketLike,
} from './client';

class FakeWebSocket implements WebSocketLike {
  readyState = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  sent: string[] = [];

  constructor(public readonly url: string) {}

  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  emitMessage(data: unknown): void {
    this.onmessage?.({ data: typeof data === 'string' ? data : JSON.stringify(data) });
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.({});
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('DaemonClient REST', () => {
  it('uses same-origin relative URLs and credentials: same-origin by default without Authorization header', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({
        ok: true,
        version: '0.1.0',
        uptimeSec: 12,
        initialized: true,
        workspaceId: 'ws_1',
        storageAdapter: 'sqlite',
      }),
    );

    const client = new DaemonClient({ fetchImpl: fetchMock });
    const health = await client.getHealth();
    expect(health.ok).toBe(true);

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/v1/system/health');
    expect(init?.credentials).toBe('same-origin');
    expect(new Headers(init?.headers).get('Authorization')).toBeNull();
  });

  it('supports optional baseUrl, defaultHeaders, and emits onUnauthorized on non-auth 401 before throwing', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: 'Unauthorized', code: 'auth_failed' }, 401));

    const client = new DaemonClient({
      baseUrl: 'http://127.0.0.1:43010',
      defaultHeaders: { 'X-Test-Client': 'unit' },
      fetchImpl: fetchMock,
    });

    const events: string[] = [];
    const seenErrors: DaemonApiError[] = [];
    const off = client.onUnauthorized((err) => {
      events.push('unauthorized');
      seenErrors.push(err);
    });

    try {
      await client.getHealth();
      throw new Error('Expected getHealth to throw');
    } catch (err) {
      events.push('caught');
      expect(err).toBeInstanceOf(DaemonApiError);
      expect((err as DaemonApiError).status).toBe(401);
      expect((err as DaemonApiError).code).toBe('auth_failed');
    }

    expect(events).toEqual(['unauthorized', 'caught']);
    expect(seenErrors).toHaveLength(1);
    expect(seenErrors[0]?.status).toBe(401);

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('http://127.0.0.1:43010/api/v1/system/health');
    expect(init?.credentials).toBe('same-origin');
    expect(new Headers(init?.headers).get('X-Test-Client')).toBe('unit');

    off();
  });

  it('calls auth session, bootstrap exchange, status, and logout endpoints without emitting onUnauthorized on auth 401', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: 'Invalid authentication token' }, 401))
      .mockResolvedValueOnce(jsonResponse({ ok: true, expiresAt: '2027-01-28T00:00:00.000Z' }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, expiresAt: '2027-01-28T00:00:00.000Z' }))
      .mockResolvedValueOnce(
        jsonResponse({
          authenticated: true,
          mode: 'cookie',
          actor: { kind: 'human', id: 'human_local' },
          workspaceId: 'ws_1',
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ ok: true }));

    const client = new DaemonClient({ fetchImpl: fetchMock });
    const unauthorizedListener = vi.fn();
    client.onUnauthorized(unauthorizedListener);

    await expect(client.createAuthSession('wrong-token')).rejects.toThrowError(DaemonApiError);
    expect(unauthorizedListener).not.toHaveBeenCalled();

    const created = await client.createAuthSession('valid-token');
    expect(created).toEqual({ ok: true, expiresAt: '2027-01-28T00:00:00.000Z' });
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/v1/auth/session');
    expect(fetchMock.mock.calls[1]?.[1]?.method).toBe('POST');
    expect(fetchMock.mock.calls[1]?.[1]?.credentials).toBe('same-origin');
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({
      token: 'valid-token',
    });

    const exchanged = await client.exchangeBootstrapCode('bstrap_abc123');
    expect(exchanged.ok).toBe(true);
    expect(fetchMock.mock.calls[2]?.[0]).toBe('/api/v1/auth/exchange');
    expect(fetchMock.mock.calls[2]?.[1]?.method).toBe('POST');
    expect(fetchMock.mock.calls[2]?.[1]?.credentials).toBe('same-origin');
    expect(JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body))).toEqual({
      code: 'bstrap_abc123',
    });

    const status = await client.getAuthStatus();
    expect(status.mode).toBe('cookie');
    expect(fetchMock.mock.calls[3]?.[0]).toBe('/api/v1/auth/status');
    expect(fetchMock.mock.calls[3]?.[1]?.credentials).toBe('same-origin');

    const logout = await client.logoutAuthSession();
    expect(logout).toEqual({ ok: true });
    expect(fetchMock.mock.calls[4]?.[0]).toBe('/api/v1/auth/logout');
    expect(fetchMock.mock.calls[4]?.[1]?.method).toBe('POST');
    expect(fetchMock.mock.calls[4]?.[1]?.credentials).toBe('same-origin');
  });

  it('aligns getWorkspace, getSettings, and updateSettings with daemon Workspace responses', async () => {
    const workspace: Workspace = {
      id: 'ws_1',
      name: 'Singularity',
      rootPath: '/tmp/Singularity',
      baseSystemPrompt: 'Base prompt',
      maxAutonomousHops: 6,
      isolationGlobalEnabled: true,
      settings: {
        keepDaemonOnQuit: true,
        launchAtLogin: true,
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
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(workspace))
      .mockResolvedValueOnce(jsonResponse(workspace));

    const client = new DaemonClient({
      baseUrl: 'http://127.0.0.1:43010',
      fetchImpl: fetchMock,
    });

    const settings = await client.getSettings();
    expect(settings.launchAtLogin).toBe(true);

    const updated = await client.updateSettings({ launchAtLogin: false });
    expect(updated.keepDaemonOnQuit).toBe(true);

    const [, patchInit] = fetchMock.mock.calls[1]!;
    expect(patchInit?.method).toBe('PATCH');
    expect(JSON.parse(String(patchInit?.body))).toEqual({
      settings: { launchAtLogin: false },
    });
  });

  it('unwraps { approval } from POST /approvals/:id/resolve', async () => {
    const approval: Approval = {
      id: 'appr_1',
      workspaceId: 'ws_1',
      botId: 'bot_1',
      codeSessionId: null,
      conversationId: 'conv_1',
      messageId: 'msg_1',
      routineRunId: null,
      category: 'shell',
      title: 'Run tests',
      payload: { command: 'pnpm test' },
      status: 'approved',
      resolvedByActorId: 'human_local',
      resolutionNote: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      resolvedAt: '2026-01-01T00:00:05.000Z',
    };

    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(jsonResponse({ approval }));
    const client = new DaemonClient({
      baseUrl: 'http://127.0.0.1:43010',
      fetchImpl: fetchMock,
    });

    const resolved = await client.resolveApproval('appr_1', { decision: 'approve_once' });
    expect(resolved.id).toBe('appr_1');
    expect(resolved.status).toBe('approved');
  });

  it('handles Phase 3 Plugin, MCP Server, Skill, Rules, and Secrets endpoints', async () => {
    const plugin = {
      id: 'plg_1',
      workspaceId: 'ws_1',
      pluginId: 'acme.github',
      sourceKind: 'local' as const,
      sourceUri: '/tmp/plugin',
      version: '1.0.0',
      enabled: true,
      manifest: {
        id: 'acme.github',
        name: 'GitHub Workbench',
        version: '1.0.0',
        description: 'GitHub tools',
        secrets: [],
        contributes: { mcpServers: [], skills: [], hooks: [], drivers: [], connectors: [] },
      },
      installPath: '/tmp/plugin',
      installedAt: '2026-01-01T00:00:00.000Z',
    };
    const review = {
      pluginId: 'acme.github',
      name: 'GitHub Workbench',
      version: '1.0.0',
      description: 'GitHub tools',
      sourceKind: 'local' as const,
      sourceUri: '/tmp/plugin',
      format: 'native' as const,
      requiresReview: true,
      executables: { mcpCommands: [], hooks: [], connectors: [], drivers: [] },
      requestedSecrets: [],
      skills: [],
      hasAgentsRules: false,
      manifest: plugin.manifest,
    };
    const mcpServer = {
      id: 'mcp_1',
      workspaceId: 'ws_1',
      pluginId: null,
      name: 'GitHub',
      config: {
        id: 'github',
        transport: 'stdio' as const,
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github'],
        env: {},
      },
      enabled: true,
      lastHealth: { ok: true, checkedAt: '2026-01-01T00:00:00.000Z', toolCount: 5 },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const skill = {
      name: 'pr-review',
      description: 'Review PRs',
      path: '/tmp/Singularity/shared/skills/pr-review/SKILL.md',
      sourceLayer: 'workspace' as const,
      enabled: true,
    };
    const rulesDoc = {
      scope: 'workspace' as const,
      path: '/tmp/Singularity/AGENTS.md',
      exists: true,
      content: '# Rules',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const secretMeta = {
      ref: 'GITHUB_TOKEN',
      hasValue: true,
      updatedAt: '2026-01-01T00:00:00.000Z',
      usedBy: [{ kind: 'plugin' as const, id: 'acme.github', name: 'GitHub Workbench' }],
    };

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ plugins: [plugin] }))
      .mockResolvedValueOnce(jsonResponse({ review }))
      .mockResolvedValueOnce(jsonResponse({ plugin, review }))
      .mockResolvedValueOnce(jsonResponse({ catalog: { name: 'Official', plugins: [] } }))
      .mockResolvedValueOnce(jsonResponse({ plugin: { ...plugin, enabled: false } }))
      .mockResolvedValueOnce(jsonResponse({ plugin, review }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({ mcpServers: [mcpServer] }))
      .mockResolvedValueOnce(jsonResponse({ imported: [mcpServer] }))
      .mockResolvedValueOnce(jsonResponse({ mcpServer, health: mcpServer.lastHealth }))
      .mockResolvedValueOnce(jsonResponse({ skills: [skill] }))
      .mockResolvedValueOnce(jsonResponse({ rules: rulesDoc }))
      .mockResolvedValueOnce(jsonResponse({ rules: { ...rulesDoc, content: '# Updated' } }))
      .mockResolvedValueOnce(jsonResponse({ secrets: [secretMeta] }))
      .mockResolvedValueOnce(jsonResponse({ secret: secretMeta }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }));

    const client = new DaemonClient({
      baseUrl: 'http://127.0.0.1:43010',
      fetchImpl: fetchMock,
    });

    expect(await client.listPlugins()).toHaveLength(1);
    expect(
      (await client.previewPlugin({ sourceKind: 'local', sourceUri: '/tmp/plugin' })).pluginId,
    ).toBe('acme.github');
    expect(
      (
        await client.installPlugin({
          sourceKind: 'local',
          sourceUri: '/tmp/plugin',
          approvedCapabilities: true,
        })
      ).plugin.id,
    ).toBe('plg_1');
    expect(
      (await client.fetchPluginCatalog({ sourceUri: 'https://example.com/cat.json' })).name,
    ).toBe('Official');
    expect((await client.updatePlugin('plg_1', { enabled: false })).enabled).toBe(false);
    expect((await client.refreshPlugin('plg_1')).plugin.version).toBe('1.0.0');
    expect((await client.uninstallPlugin('plg_1')).ok).toBe(true);

    expect(await client.listMcpServers()).toHaveLength(1);
    expect(
      await client.importMcpServers({
        mcpServers: {
          github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] },
        },
      }),
    ).toHaveLength(1);
    const tested = await client.testMcpServer('mcp_1');
    expect(tested.health.ok).toBe(true);
    expect(tested.health.toolCount).toBe(5);

    const skills = await client.listSkills({ botId: 'bot_1', includeShadowed: true });
    expect(skills[0]!.name).toBe('pr-review');
    expect(String(fetchMock.mock.calls[10]![0])).toContain(
      '/api/v1/skills?botId=bot_1&includeShadowed=true',
    );

    const rules = await client.getRules();
    expect(rules.rules.content).toBe('# Rules');
    const savedRules = await client.updateRules({ scope: 'workspace', content: '# Updated' });
    expect(savedRules.content).toBe('# Updated');

    expect(await client.listSecrets()).toHaveLength(1);
    const savedSecret = await client.setSecret('GITHUB_TOKEN', { value: 'ghp_test' });
    expect(savedSecret.hasValue).toBe(true);
    expect((await client.deleteSecret('GITHUB_TOKEN')).ok).toBe(true);
  });

  it('handles Phase 4 Routines and Services REST endpoints', async () => {
    const routine = {
      id: 'rtn_1',
      workspaceId: 'ws_1',
      name: 'Morning Check',
      enabled: true,
      trigger: {
        kind: 'cron' as const,
        expression: '*/15 * * * *',
        timezone: 'UTC',
        overlapPolicy: 'skip' as const,
      },
      preCheck: null,
      target: {
        kind: 'bot' as const,
        botId: 'bot_1',
        destination: { kind: 'run_log' as const },
        promptTemplate: 'Check status',
      },
      overlapPolicy: 'skip' as const,
      retryPolicy: { maxRetries: 0, backoffBaseMs: 1000, maxBackoffMs: 60_000 },
      unattendedApprovalMode: 'pause_and_notify' as const,
      approvalTimeoutMs: null,
      scopedAllowlist: [],
      lastRunAt: null,
      nextRunAt: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const run = {
      id: 'run_1',
      workspaceId: 'ws_1',
      routineId: 'rtn_1',
      status: 'succeeded' as const,
      resultConversationId: null,
      resultMessageId: null,
      error: null,
      attempt: 1,
      durationMs: 120,
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: '2026-01-01T00:00:00.120Z',
    };
    const service = {
      id: 'svc_1',
      workspaceId: 'ws_1',
      slug: 'rss-watcher',
      name: 'RSS Watcher',
      description: 'Watches feeds',
      runtime: 'node' as const,
      manifestPath: 'services/rss-watcher/service.json',
      autostart: false,
      assignedPort: 43100,
      desiredState: 'stopped' as const,
      runtimeStatus: 'stopped' as const,
      pid: null,
      lastHealthAt: null,
      restartCount: 0,
      lastError: null,
      createdBy: { kind: 'human' as const, id: 'human_local' },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const manifest = {
      id: 'rss-watcher',
      name: 'RSS Watcher',
      description: 'Watches feeds',
      runtime: 'node' as const,
      command: 'node',
      args: ['index.js'],
      autostart: false,
      portMode: 'auto' as const,
      restartPolicy: { maxRestarts: 5, windowMs: 60_000, backoffBaseMs: 1000 },
      secrets: [],
    };

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ routines: [routine] }))
      .mockResolvedValueOnce(jsonResponse({ run }))
      .mockResolvedValueOnce(jsonResponse({ runs: [run] }))
      .mockResolvedValueOnce(jsonResponse({ services: [service] }))
      .mockResolvedValueOnce(jsonResponse({ service, manifest }))
      .mockResolvedValueOnce(jsonResponse({ ...service, runtimeStatus: 'running' }))
      .mockResolvedValueOnce(
        jsonResponse({
          serviceId: 'svc_1',
          entries: [{ seq: 1, ts: '2026-01-01T00:00:00.000Z', stream: 'stdout', line: 'ready' }],
          totalBuffered: 1,
        }),
      );

    const client = new DaemonClient({
      baseUrl: 'http://127.0.0.1:43010',
      fetchImpl: fetchMock,
    });

    expect(await client.listRoutines()).toHaveLength(1);
    expect((await client.triggerRoutine('rtn_1')).id).toBe('run_1');
    expect(await client.listRoutineRuns('rtn_1', 25)).toHaveLength(1);
    expect(await client.listServices()).toHaveLength(1);
    expect((await client.getServiceDetail('svc_1')).manifest?.id).toBe('rss-watcher');
    expect((await client.startService('svc_1')).runtimeStatus).toBe('running');
    const logs = await client.getServiceLogs('svc_1', 100);
    expect(logs.entries).toHaveLength(1);
    expect(logs.entries[0]!.line).toBe('ready');
  });

  it('handles Phase 5 global search and resume/retry turn endpoints', async () => {
    const searchPayload = {
      query: 'pricing',
      messages: [
        {
          messageId: 'm1',
          conversationId: 'c1',
          conversationTitle: 'launch',
          conversationKind: 'channel' as const,
          actor: { kind: 'bot' as const, id: 'b1', displayName: 'Researcher' },
          snippet: 'Found [[pricing]] tiers',
          createdAt: '2026-12-14T00:00:00.000Z',
        },
      ],
      bots: [],
      conversations: [],
      routines: [],
      services: [],
      files: [
        {
          name: 'pricing.md',
          path: 'shared/pricing.md',
          badge: 'shared' as const,
          isPrivate: false,
        },
      ],
    };

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(searchPayload))
      .mockResolvedValueOnce(jsonResponse({ ok: true, mode: 'retry', turnId: 'turn_new' }));

    const client = new DaemonClient({
      baseUrl: 'http://127.0.0.1:43010',
      fetchImpl: fetchMock,
    });

    const searchRes = await client.search('pricing', { limit: 12 });
    expect(searchRes.messages).toHaveLength(1);
    expect(searchRes.files[0]?.path).toBe('shared/pricing.md');
    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      'http://127.0.0.1:43010/api/v1/search?q=pricing&limit=12',
    );

    const retryRes = await client.resumeTurn('c1', 'turn_old', {
      mode: 'retry',
      providerProfileId: 'prof_2',
    });
    expect(retryRes.ok).toBe(true);
    expect(retryRes.turnId).toBe('turn_new');
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1]?.body))).toEqual({
      mode: 'retry',
      providerProfileId: 'prof_2',
    });
  });
});

describe('DaemonClient WebSocket', () => {
  it('connects without ?token=, appends only afterSeq on reconnect, filters pong, deduplicates seq, and handles resync/restart', async () => {
    const sockets: FakeWebSocket[] = [];
    const client = new DaemonClient({
      baseUrl: 'http://127.0.0.1:43010',
      heartbeatIntervalMs: 0,
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    const received: WsEventEnvelope[] = [];
    const resyncs: Array<{ reason: string; latestSeq?: number }> = [];
    client.onEvent((e) => received.push(e));
    client.onResyncRequired((n) => resyncs.push(n));

    await client.connectWs();
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.url).toBe('ws://127.0.0.1:43010/api/v1/ws');
    expect(sockets[0]!.url).not.toContain('token=');

    sockets[0]!.open();
    sockets[0]!.emitMessage({ type: 'pong', ts: '2026-01-01T00:00:00.000Z' });
    expect(received).toHaveLength(0);

    const ev5: WsEventEnvelope = {
      seq: 5,
      ts: '2026-01-01T00:00:01.000Z',
      workspaceId: 'ws_1',
      type: 'bot.status_changed',
      payload: { botId: 'bot_1', status: 'thinking' },
    };
    sockets[0]!.emitMessage(ev5);
    sockets[0]!.emitMessage(ev5); // duplicate seq should be ignored
    expect(received).toHaveLength(1);
    expect(client.getLastSeq()).toBe(5);

    // Overflow notice
    sockets[0]!.emitMessage({
      type: 'resync_required',
      reason: 'replay_buffer_overflow',
      latestSeq: 2500,
    });
    expect(resyncs).toEqual([{ reason: 'replay_buffer_overflow', latestSeq: 2500 }]);
    expect(client.getLastSeq()).toBe(2500);

    // Daemon restart (seq resets to 1 < 2500)
    sockets[0]!.emitMessage({
      seq: 1,
      ts: '2026-01-01T00:01:00.000Z',
      workspaceId: 'ws_1',
      type: 'bot.status_changed',
      payload: { botId: 'bot_1', status: 'idle' },
    });
    expect(resyncs).toHaveLength(2);
    expect(resyncs[1]!.reason).toBe('daemon_restarted');
    expect(client.getLastSeq()).toBe(1);
    expect(received).toHaveLength(2);

    client.disconnectWs();

    // Reconnecting after receiving seq 1 includes only afterSeq and zero token query params
    await client.connectWs();
    expect(sockets).toHaveLength(2);
    expect(sockets[1]!.url).toBe('ws://127.0.0.1:43010/api/v1/ws?afterSeq=1');
    expect(sockets[1]!.url).not.toContain('token=');

    client.disconnectWs();
  });

  it('uses wss: when baseUrl is https:', async () => {
    const sockets: FakeWebSocket[] = [];
    const client = new DaemonClient({
      baseUrl: 'https://singularity.local:8443',
      heartbeatIntervalMs: 0,
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    await client.connectWs();
    expect(sockets[0]!.url).toBe('wss://singularity.local:8443/api/v1/ws');
    client.disconnectWs();
  });

  it('emits onReconnectAttempt on every WS reconnect cycle even while wsState stays reconnecting', async () => {
    vi.useFakeTimers();
    try {
      const sockets: FakeWebSocket[] = [];
      const client = new DaemonClient({
        baseUrl: 'http://127.0.0.1:43010',
        heartbeatIntervalMs: 0,
        webSocketFactory: (url) => {
          const ws = new FakeWebSocket(url);
          sockets.push(ws);
          return ws;
        },
      });

      const attempts: number[] = [];
      const states: string[] = [];
      client.onReconnectAttempt((n) => attempts.push(n));
      client.onStateChange((s) => states.push(s));

      await client.connectWs();
      sockets[0]!.close(); // 1st failure -> schedules attempt 1
      await vi.advanceTimersByTimeAsync(500);
      sockets[1]!.close(); // 2nd failure -> schedules attempt 2
      await vi.advanceTimersByTimeAsync(1000);
      sockets[2]!.close(); // 3rd failure -> schedules attempt 3

      expect(attempts).toEqual([1, 2, 3]);
      expect(states.filter((s) => s === 'reconnecting')).toHaveLength(1);
      client.disconnectWs();
    } finally {
      vi.useRealTimers();
    }
  });

  it('derives ws: or wss: from window.location when baseUrl is empty', async () => {
    const sockets: FakeWebSocket[] = [];
    vi.stubGlobal('window', {
      location: { protocol: 'https:', host: 'workstation.local:43010' },
    });
    try {
      const client = new DaemonClient({
        heartbeatIntervalMs: 0,
        webSocketFactory: (url) => {
          const ws = new FakeWebSocket(url);
          sockets.push(ws);
          return ws;
        },
      });
      await client.connectWs();
      expect(sockets[0]!.url).toBe('wss://workstation.local:43010/api/v1/ws');
      expect(sockets[0]!.url).not.toContain('token=');
      client.disconnectWs();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('extractBootstrapCodeFromHash', () => {
  it('extracts #code=<otp> and immediately strips it via history.replaceState', () => {
    const replacedUrls: string[] = [];
    const historyObj = {
      replaceState: (_data: unknown, _unused: string, url?: string | URL | null) => {
        if (url != null) replacedUrls.push(String(url));
      },
    };

    const code = extractBootstrapCodeFromHash(
      {
        pathname: '/settings',
        search: '?tab=general',
        hash: '#code=bstrap_deadbeef1234',
      },
      historyObj,
    );

    expect(code).toBe('bstrap_deadbeef1234');
    expect(replacedUrls).toEqual(['/settings?tab=general']);
  });

  it('extracts code from multi-param hash and preserves remaining hash params', () => {
    const replacedUrls: string[] = [];
    const historyObj = {
      replaceState: (_data: unknown, _unused: string, url?: string | URL | null) => {
        if (url != null) replacedUrls.push(String(url));
      },
    };

    const code = extractBootstrapCodeFromHash(
      {
        pathname: '/',
        search: '',
        hash: '#foo=1&code=%20bstrap_xyz%20&bar=2',
      },
      historyObj,
    );

    expect(code).toBe('bstrap_xyz');
    expect(replacedUrls).toEqual(['/#foo=1&bar=2']);
  });

  it('returns null without mutating history when hash has no code parameter or location is missing', () => {
    const replaceState = vi.fn();
    expect(extractBootstrapCodeFromHash(null, { replaceState })).toBeNull();
    expect(
      extractBootstrapCodeFromHash({ pathname: '/', search: '', hash: '' }, { replaceState }),
    ).toBeNull();
    expect(
      extractBootstrapCodeFromHash({ pathname: '/', search: '', hash: '#top' }, { replaceState }),
    ).toBeNull();
    expect(replaceState).not.toHaveBeenCalled();

    // Empty code= parameter is stripped and returns null
    expect(
      extractBootstrapCodeFromHash({ pathname: '/', search: '', hash: '#code=' }, { replaceState }),
    ).toBeNull();
    expect(replaceState).toHaveBeenCalledWith({}, '', '/');
  });
});

describe('extractAgentDeepLinkFromLocation', () => {
  it('extracts ?agent=<id> matching AgentRunManager.buildDashboardUrl and strips only agent param', () => {
    const replacedUrls: string[] = [];
    const historyObj = {
      replaceState: (_data: unknown, _unused: string, url?: string | URL | null) => {
        if (url != null) replacedUrls.push(String(url));
      },
    };

    const agentId = extractAgentDeepLinkFromLocation(
      {
        pathname: '/',
        search: '?agent=cs_harness_123',
        hash: '',
      },
      historyObj,
    );
    expect(agentId).toBe('cs_harness_123');
    expect(replacedUrls).toEqual(['/']);
  });

  it('preserves unrelated query params and hash fragments (including #code=)', () => {
    const replacedUrls: string[] = [];
    const historyObj = {
      replaceState: (_data: unknown, _unused: string, url?: string | URL | null) => {
        if (url != null) replacedUrls.push(String(url));
      },
    };

    const agentId = extractAgentDeepLinkFromLocation(
      {
        pathname: '/',
        search: '?foo=1&agent=cs_abc&bar=2',
        hash: '#section=top',
      },
      historyObj,
    );
    expect(agentId).toBe('cs_abc');
    expect(replacedUrls).toEqual(['/?foo=1&bar=2#section=top']);
  });

  it('supports #agent=<id> fallback and returns null when absent or empty', () => {
    const replacedUrls: string[] = [];
    const historyObj = {
      replaceState: (_data: unknown, _unused: string, url?: string | URL | null) => {
        if (url != null) replacedUrls.push(String(url));
      },
    };

    expect(
      extractAgentDeepLinkFromLocation(
        { pathname: '/', search: '', hash: '#agent=cs_hash_9' },
        historyObj,
      ),
    ).toBe('cs_hash_9');
    expect(replacedUrls).toEqual(['/']);

    const replaceState = vi.fn();
    expect(extractAgentDeepLinkFromLocation(null, { replaceState })).toBeNull();
    expect(
      extractAgentDeepLinkFromLocation({ pathname: '/', search: '', hash: '' }, { replaceState }),
    ).toBeNull();
    expect(replaceState).not.toHaveBeenCalled();

    expect(
      extractAgentDeepLinkFromLocation(
        { pathname: '/', search: '?agent=%20', hash: '' },
        { replaceState },
      ),
    ).toBeNull();
    expect(replaceState).toHaveBeenCalledWith({}, '', '/');
  });
});

describe('DaemonClient Projects & Code Sessions', () => {
  const baseUrl = 'http://127.0.0.1:43010';

  it('preserves full JSON error body on DaemonApiError.data for 409 conflicts', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse(
        {
          error: 'Dirty managed worktrees',
          code: 'DIRTY_WORKTREES',
          dirtyWorktrees: [{ worktreeId: 'wt_1', projectName: 'singularity' }],
        },
        409,
      ),
    );
    const client = new DaemonClient({ fetchImpl: fetchMock, baseUrl });

    let caught: unknown;
    try {
      await client.archiveCodeSession('cs_1');
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(DaemonApiError);
    const apiErr = caught as DaemonApiError;
    expect(apiErr.status).toBe(409);
    expect(apiErr.code).toBe('DIRTY_WORKTREES');
    expect(apiErr.data?.dirtyWorktrees).toEqual([
      { worktreeId: 'wt_1', projectName: 'singularity' },
    ]);
  });

  it('calls Project and Code Session routes under /api/v1', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ projects: [] }))
      .mockResolvedValueOnce(
        jsonResponse({
          branches: ['main', 'feat/x'],
          currentBranch: 'main',
          defaultBranch: 'main',
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ codeSessions: [] }))
      .mockResolvedValueOnce(jsonResponse({ entries: [] }))
      .mockResolvedValueOnce(
        jsonResponse({
          branch: 'main',
          headSha: 'abc1234',
          staged: '',
          unstaged: '',
          untracked: [],
          summary: { filesChanged: 0, insertions: 0, deletions: 0 },
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ worktrees: {}, ghAvailable: false }));

    const client = new DaemonClient({ fetchImpl: fetchMock, baseUrl });
    await client.listProjects();
    const branchesRes = await client.listProjectBranches('proj_1');
    await client.listCodeSessions({ status: 'all', projectId: 'proj_1' });
    await client.listWorktreeFiles('cs_1', 'wt_1', 'src/lib');
    await client.getWorktreeDiff('cs_1', 'wt_1');
    const pr = await client.getCodeSessionPrStatus('cs_1', { refresh: true });

    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://127.0.0.1:43010/api/v1/projects');
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      'http://127.0.0.1:43010/api/v1/projects/proj_1/branches',
    );
    expect(branchesRes.branches).toEqual(['main', 'feat/x']);
    expect(fetchMock.mock.calls[2]?.[0]).toBe(
      'http://127.0.0.1:43010/api/v1/code-sessions?status=all&projectId=proj_1',
    );
    expect(fetchMock.mock.calls[3]?.[0]).toBe(
      'http://127.0.0.1:43010/api/v1/code-sessions/cs_1/worktrees/wt_1/files?path=src%2Flib',
    );
    expect(fetchMock.mock.calls[4]?.[0]).toBe(
      'http://127.0.0.1:43010/api/v1/code-sessions/cs_1/worktrees/wt_1/diff',
    );
    expect(fetchMock.mock.calls[5]?.[0]).toBe(
      'http://127.0.0.1:43010/api/v1/code-sessions/cs_1/pr-status?refresh=1',
    );
    expect(pr.ghAvailable).toBe(false);
  });

  it('calls Code Session tree, manual child, and stop-children endpoints', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ root: { id: 'cs_1', children: [] } }))
      .mockResolvedValueOnce(
        jsonResponse({ child: { id: 'cs_child' }, mounts: [], turnId: 'turn_1' }),
      )
      .mockResolvedValueOnce(jsonResponse({ stoppedSessionIds: ['cs_child'] }));
    const client = new DaemonClient({ fetchImpl: fetchMock, baseUrl });
    await client.getCodeSessionTree('cs_1');
    await client.spawnManualChild('cs_1', {
      title: 'api',
      brief: {
        goal: 'Build API',
        owns: ['src/api'],
        constraints: [],
        acceptanceCheck: 'tests pass',
        sharedDecisions: [],
      },
    });
    await client.stopCodeSessionChildren('cs_1');
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'http://127.0.0.1:43010/api/v1/code-sessions/cs_1/tree',
    );
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      'http://127.0.0.1:43010/api/v1/code-sessions/cs_1/children',
    );
    expect(fetchMock.mock.calls[2]?.[0]).toBe(
      'http://127.0.0.1:43010/api/v1/code-sessions/cs_1/stop-children',
    );
  });

  it('patches Workspace codeSpawnPause and Provider Profile child defaults', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          id: 'ws_1',
          name: 'Singularity',
          rootPath: '/tmp/Singularity',
          baseSystemPrompt: 'Base prompt',
          maxAutonomousHops: 6,
          isolationGlobalEnabled: true,
          settings: {
            keepDaemonOnQuit: true,
            launchAtLogin: true,
            webhookPort: 43020,
            tunnelProvider: 'none',
            tunnelConfig: {},
            userAgentsEnabled: true,
            codeSpawnPause: 12,
            botAutonomousCycleLimit: 6,
            autoVacuumMergedPullRequests: true,
            agentIdleVacuumHours: 24,
          },
          initialized: true,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          id: 'prof_1',
          workspaceId: 'ws_1',
          driverId: 'claude',
          name: 'Claude',
          commandOverride: null,
          args: [],
          defaultModel: 'claude-sonnet-4',
          defaultReasoningLevel: 'medium',
          childDefaultModel: 'claude-haiku-4',
          childDefaultReasoningLevel: 'low',
          envSecretRefs: {},
          capabilities: {},
          authStatus: 'unknown',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        }),
      );
    const client = new DaemonClient({ fetchImpl: fetchMock, baseUrl });
    const settings = await client.updateSettings({ codeSpawnPause: 12 });
    expect(settings.codeSpawnPause).toBe(12);
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      settings: { codeSpawnPause: 12 },
    });

    const profile = await client.updateProviderProfile('prof_1', {
      childDefaultModel: 'claude-haiku-4',
      childDefaultReasoningLevel: 'low',
    });
    expect(profile.childDefaultModel).toBe('claude-haiku-4');
    expect(profile.childDefaultReasoningLevel).toBe('low');
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      'http://127.0.0.1:43010/api/v1/providers/profiles/prof_1',
    );
  });

  it('calls Pull Request binding refresh, bind, unbind, pin, and unpin endpoints', async () => {
    const emptyAssoc = {
      pullRequestBindings: [],
      pinnedPullRequest: null,
      primaryPullRequest: null,
    };
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse(emptyAssoc))
      .mockResolvedValueOnce(jsonResponse(emptyAssoc))
      .mockResolvedValueOnce(jsonResponse(emptyAssoc))
      .mockResolvedValueOnce(jsonResponse(emptyAssoc));

    const client = new DaemonClient({ fetchImpl: fetchMock, baseUrl });

    const refreshRes = await client.refreshCodeSessionPullRequests({ refresh: true });
    expect(refreshRes).toEqual({ ok: true });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'http://127.0.0.1:43010/api/v1/code-sessions/pull-requests/refresh',
    );
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe('POST');
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ refresh: true });

    await client.bindCodeSessionPullRequest('cs_1', '0xRBell/singularity#42');
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      'http://127.0.0.1:43010/api/v1/code-sessions/cs_1/pull-requests/bind',
    );
    expect(fetchMock.mock.calls[1]?.[1]?.method).toBe('POST');
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({
      ref: '0xRBell/singularity#42',
    });

    const id = { host: 'github.com', owner: '0xrbell', repo: 'singularity', number: 42 };
    await client.unbindCodeSessionPullRequest('cs_1', id);
    expect(fetchMock.mock.calls[2]?.[0]).toBe(
      'http://127.0.0.1:43010/api/v1/code-sessions/cs_1/pull-requests/unbind',
    );
    expect(fetchMock.mock.calls[2]?.[1]?.method).toBe('POST');
    expect(JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body))).toEqual(id);

    await client.pinCodeSessionPullRequest('cs_1', id);
    expect(fetchMock.mock.calls[3]?.[0]).toBe(
      'http://127.0.0.1:43010/api/v1/code-sessions/cs_1/pull-requests/pin',
    );
    expect(fetchMock.mock.calls[3]?.[1]?.method).toBe('POST');
    expect(JSON.parse(String(fetchMock.mock.calls[3]?.[1]?.body))).toEqual(id);

    await client.unpinCodeSessionPullRequest('cs_1');
    expect(fetchMock.mock.calls[4]?.[0]).toBe(
      'http://127.0.0.1:43010/api/v1/code-sessions/cs_1/pull-requests/unpin',
    );
    expect(fetchMock.mock.calls[4]?.[1]?.method).toBe('POST');
  });
});

describe('DaemonClient User Layer', () => {
  const baseUrl = 'http://127.0.0.1:43010';

  const digestA = 'a'.repeat(64);
  const digestB = 'b'.repeat(64);

  const sampleItem = {
    itemKey: 'mcp:github',
    kind: 'mcp' as const,
    name: 'github',
    sourcePath: '/Users/dev/.agents/.mcp.json',
    digest: digestA,
    status: 'pending_review' as const,
    enabled: true,
    approvedDigest: null,
    approvedAt: null,
    review: {
      pluginId: 'user-layer-mcp-github',
      name: 'github',
      version: '0.0.0',
      description: 'User Layer MCP server',
      sourceKind: 'local' as const,
      sourceUri: '/Users/dev/.agents/.mcp.json',
      format: 'agents-compat' as const,
      requiresReview: true,
      executables: {
        mcpCommands: [
          {
            id: 'github',
            transport: 'stdio' as const,
            command: 'npx',
            args: ['-y', '@modelcontextprotocol/server-github'],
          },
        ],
        hooks: [],
        connectors: [],
        drivers: [],
      },
      requestedSecrets: [],
      skills: [],
      hasAgentsRules: false,
      manifest: {
        id: 'user-layer-mcp-github',
        name: 'github',
        version: '0.0.0',
        description: '',
        secrets: [],
        contributes: { mcpServers: [], skills: [], hooks: [], drivers: [], connectors: [] },
      },
    },
  };

  const sampleSummary = {
    enabled: true,
    rootPath: '/Users/dev/.agents',
    exists: true,
    scannedAt: '2026-12-21T00:00:00.000Z',
    skillCount: 2,
    rules: {
      exists: true,
      fileCount: 1,
      byteSize: 120,
      truncated: false,
      sources: [{ path: '/Users/dev/.agents/AGENTS.md', label: 'AGENTS.md', byteSize: 120 }],
    },
    executables: [sampleItem],
    warnings: [],
  };

  it('calls getUserLayer, rescanUserLayer, approveUserLayerItem, updateUserLayerItem, and getRules({ scope: user })', async () => {
    const approvedItem = { ...sampleItem, status: 'approved' as const, approvedDigest: digestA };
    const approvedSummary = { ...sampleSummary, executables: [approvedItem] };
    const disabledItem = { ...approvedItem, status: 'disabled' as const, enabled: false };
    const disabledSummary = { ...sampleSummary, executables: [disabledItem] };
    const userRulesDoc = {
      scope: 'user' as const,
      path: '/Users/dev/.agents',
      exists: true,
      content: '# User Rules',
      updatedAt: '2026-12-21T00:00:00.000Z',
      readOnly: true,
      truncated: true,
      sources: [{ path: '/Users/dev/.agents/AGENTS.md', label: 'AGENTS.md', byteSize: 120 }],
    };

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ userLayer: sampleSummary }))
      .mockResolvedValueOnce(jsonResponse({ userLayer: sampleSummary }))
      .mockResolvedValueOnce(jsonResponse({ item: approvedItem, userLayer: approvedSummary }))
      .mockResolvedValueOnce(jsonResponse({ item: disabledItem, userLayer: disabledSummary }))
      .mockResolvedValueOnce(jsonResponse({ rules: userRulesDoc }));

    const client = new DaemonClient({ fetchImpl: fetchMock, baseUrl });

    const summary = await client.getUserLayer();
    expect(summary.skillCount).toBe(2);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://127.0.0.1:43010/api/v1/user-layer');

    const rescanned = await client.rescanUserLayer();
    expect(rescanned.exists).toBe(true);
    expect(fetchMock.mock.calls[1]?.[0]).toBe('http://127.0.0.1:43010/api/v1/user-layer/rescan');
    expect(fetchMock.mock.calls[1]?.[1]?.method).toBe('POST');

    const approved = await client.approveUserLayerItem('mcp:github', {
      digest: digestA,
      enabled: true,
    });
    expect(approved.item.status).toBe('approved');
    expect(fetchMock.mock.calls[2]?.[0]).toBe(
      'http://127.0.0.1:43010/api/v1/user-layer/items/mcp%3Agithub/approve',
    );
    expect(JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body))).toEqual({
      digest: digestA,
      enabled: true,
    });

    const updated = await client.updateUserLayerItem('hooks:root', { enabled: false });
    expect(updated.item.enabled).toBe(false);
    expect(fetchMock.mock.calls[3]?.[0]).toBe(
      'http://127.0.0.1:43010/api/v1/user-layer/items/hooks%3Aroot',
    );
    expect(fetchMock.mock.calls[3]?.[1]?.method).toBe('PATCH');

    const rulesRes = await client.getRules({ scope: 'user' });
    expect(fetchMock.mock.calls[4]?.[0]).toBe('http://127.0.0.1:43010/api/v1/rules?scope=user');
    expect(rulesRes.rules.scope).toBe('user');
    expect(rulesRes.rules.readOnly).toBe(true);
    expect(rulesRes.rules.truncated).toBe(true);
    expect(rulesRes.rules.sources).toHaveLength(1);
  });

  it('preserves DIGEST_MISMATCH item and userLayer on 409 conflict', async () => {
    const latestItem = { ...sampleItem, digest: digestB };
    const latestSummary = { ...sampleSummary, executables: [latestItem] };
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse(
        {
          error: 'User Layer item digest does not match current file contents on disk',
          code: 'DIGEST_MISMATCH',
          item: latestItem,
          userLayer: latestSummary,
        },
        409,
      ),
    );

    const client = new DaemonClient({ fetchImpl: fetchMock, baseUrl });

    let caught: unknown;
    try {
      await client.approveUserLayerItem('mcp:github', { digest: digestA });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(DaemonApiError);
    const apiErr = caught as DaemonApiError;
    expect(apiErr.status).toBe(409);
    expect(apiErr.code).toBe('DIGEST_MISMATCH');
    expect((apiErr.data?.item as { digest: string }).digest).toBe(digestB);
    expect((apiErr.data?.userLayer as { executables: unknown[] }).executables).toHaveLength(1);
  });
});

describe('DaemonClient Checklists', () => {
  const baseUrl = 'http://127.0.0.1:43010';

  it('calls DELETE /api/v1/conversations/:id/checklist and DELETE /api/v1/code-sessions/:id/checklist', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ conversationId: 'conv_1', checklist: null }))
      .mockResolvedValueOnce(jsonResponse({ codeSessionId: 'cs_1', checklist: null }));

    const client = new DaemonClient({ fetchImpl: fetchMock, baseUrl });

    const convRes = await client.dismissConversationChecklist('conv_1');
    expect(convRes).toEqual({ conversationId: 'conv_1', checklist: null });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'http://127.0.0.1:43010/api/v1/conversations/conv_1/checklist',
    );
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe('DELETE');

    const csRes = await client.dismissCodeSessionChecklist('cs_1');
    expect(csRes).toEqual({ codeSessionId: 'cs_1', checklist: null });
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      'http://127.0.0.1:43010/api/v1/code-sessions/cs_1/checklist',
    );
    expect(fetchMock.mock.calls[1]?.[1]?.method).toBe('DELETE');
  });
});

describe('DaemonClient Bot Autonomous Cycles & Implementor Defaults', () => {
  const baseUrl = 'http://127.0.0.1:43010';

  it('calls GET /bot-cycles, POST /continue, POST /dismiss, and sends Bot implementor defaults', async () => {
    const pausedCycle = {
      conversationId: 'conv_1',
      botId: 'bot_em',
      botSlug: 'em',
      cycleCount: 6,
      cycleLimit: 6,
      pendingWakeCount: 2,
      sessionTitles: ['Fix auth', 'Add tests'],
    };
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ pausedCycles: [pausedCycle] }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, deliveredCount: 2 }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, dismissedCount: 2 }))
      .mockResolvedValueOnce(
        jsonResponse({
          id: 'bot_em',
          workspaceId: 'ws_1',
          slug: 'em',
          name: 'Engineering Manager',
          description: '',
          avatar: { kind: 'horizon', value: 'classic' },
          defaultProviderProfileId: 'prof_1',
          defaultModel: null,
          defaultReasoningLevel: null,
          defaultCodeProviderProfileId: 'prof_codex',
          defaultCodeModel: 'gpt-5-codex',
          defaultCodeReasoningLevel: 'high',
          instructions: '',
          overrideBasePrompt: false,
          autonomyPolicy: { mode: 'workspace_auto', rules: [] },
          isolationEnabled: true,
          mcpOverrides: {},
          skillOverrides: {},
          archivedAt: null,
          createdAt: '2026-12-26T00:00:00.000Z',
          updatedAt: '2026-12-26T00:00:00.000Z',
        }),
      );

    const client = new DaemonClient({ fetchImpl: fetchMock, baseUrl });

    const cycles = await client.listBotCycles('conv_1');
    expect(cycles).toEqual([pausedCycle]);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'http://127.0.0.1:43010/api/v1/conversations/conv_1/bot-cycles',
    );

    const resumed = await client.continueBotCycle('conv_1', 'bot_em');
    expect(resumed).toEqual({ ok: true, deliveredCount: 2 });
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      'http://127.0.0.1:43010/api/v1/conversations/conv_1/bot-cycles/bot_em/continue',
    );
    expect(fetchMock.mock.calls[1]?.[1]?.method).toBe('POST');

    const dismissed = await client.dismissBotCycle('conv_1', 'bot_em');
    expect(dismissed).toEqual({ ok: true, dismissedCount: 2 });
    expect(fetchMock.mock.calls[2]?.[0]).toBe(
      'http://127.0.0.1:43010/api/v1/conversations/conv_1/bot-cycles/bot_em/dismiss',
    );
    expect(fetchMock.mock.calls[2]?.[1]?.method).toBe('POST');

    const updatedBot = await client.updateBot('bot_em', {
      defaultCodeProviderProfileId: 'prof_codex',
      defaultCodeModel: 'gpt-5-codex',
      defaultCodeReasoningLevel: 'high',
    });
    expect(updatedBot.defaultCodeProviderProfileId).toBe('prof_codex');
    expect(updatedBot.defaultCodeModel).toBe('gpt-5-codex');
    expect(updatedBot.defaultCodeReasoningLevel).toBe('high');
    expect(JSON.parse(String(fetchMock.mock.calls[3]?.[1]?.body))).toEqual({
      defaultCodeProviderProfileId: 'prof_codex',
      defaultCodeModel: 'gpt-5-codex',
      defaultCodeReasoningLevel: 'high',
    });
  });

  it('uploads and deletes staged Code Session and draft Attachments', async () => {
    const sampleAttachment = {
      id: 'att_cs_1',
      workspaceId: 'ws_1',
      conversationId: null,
      codeSessionId: 'cs_1',
      messageId: null,
      filename: 'spec.md',
      mimeType: 'text/markdown',
      kind: 'text' as const,
      byteSize: 12,
      createdAt: '2026-12-27T00:00:00.000Z',
      expiresAt: '2026-12-28T00:00:00.000Z',
    };
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ attachment: sampleAttachment }, 201))
      .mockResolvedValueOnce(jsonResponse({ deleted: true }))
      .mockResolvedValueOnce(
        jsonResponse({ attachment: { ...sampleAttachment, codeSessionId: null } }, 201),
      )
      .mockResolvedValueOnce(jsonResponse({ deleted: true }));

    const client = new DaemonClient({ fetchImpl: fetchMock, baseUrl });
    const file = new File(['hello world!'], 'spec.md', { type: 'text/markdown' });

    const uploaded = await client.uploadCodeSessionAttachment('cs_1', file);
    expect(uploaded.id).toBe('att_cs_1');
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'http://127.0.0.1:43010/api/v1/code-sessions/cs_1/attachments',
    );
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe('POST');
    expect(fetchMock.mock.calls[0]?.[1]?.credentials).toBe('same-origin');

    expect(await client.deleteStagedCodeSessionAttachment('cs_1', 'att_cs_1')).toEqual({
      deleted: true,
    });
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      'http://127.0.0.1:43010/api/v1/code-sessions/cs_1/attachments/att_cs_1',
    );
    expect(fetchMock.mock.calls[1]?.[1]?.method).toBe('DELETE');

    const draftUploaded = await client.uploadCodeSessionDraftAttachment('draft_1', file);
    expect(draftUploaded.id).toBe('att_cs_1');
    expect(fetchMock.mock.calls[2]?.[0]).toBe(
      'http://127.0.0.1:43010/api/v1/code-sessions/drafts/draft_1/attachments',
    );

    expect(await client.deleteStagedCodeSessionDraftAttachment('draft_1', 'att_cs_1')).toEqual({
      deleted: true,
    });
    expect(fetchMock.mock.calls[3]?.[0]).toBe(
      'http://127.0.0.1:43010/api/v1/code-sessions/drafts/draft_1/attachments/att_cs_1',
    );
  });

  it('calls session rotation and Bot memory API endpoints cleanly', async () => {
    const memoryOverview = {
      indexPath: 'MEMORY.md',
      indexContent: '# Memory\n- Prefer pnpm',
      indexChars: 23,
      indexMaxChars: 6000,
      activeFiles: ['MEMORY.md', 'preferences.md'],
      activeFilesCap: 30,
      archiveFiles: ['archive/2026-01-01-old.md'],
      budgetPressure: false,
      memorySettings: {
        rotationOverride: null,
        gardening: {
          enabled: true,
          cron: '0 3 * * 0',
          notifyOnContradictions: true,
        },
      },
      lastGardenedAt: '2026-12-26T03:00:00.000Z',
      lastGardenSummary: 'Consolidated 2 notes.',
      recentRuns: [],
    };

    const gardenRun = {
      id: 'mg_1',
      workspaceId: 'ws_1',
      botId: 'bot_1',
      trigger: 'manual' as const,
      status: 'completed' as const,
      summary: 'Pruned stale notes',
      filesUpdated: 1,
      filesArchived: 1,
      contradictionsFlagged: 0,
      error: null,
      startedAt: '2026-12-27T01:00:00.000Z',
      finishedAt: '2026-12-27T01:00:05.000Z',
    };

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          rotated: [
            {
              botId: 'bot_1',
              botSlug: 'atlas',
              distilled: true,
              archivePath: 'bots/atlas/memory/archive/handoff-conv_1.md',
            },
          ],
        }),
      )
      .mockResolvedValueOnce(jsonResponse(memoryOverview))
      .mockResolvedValueOnce(
        jsonResponse({
          path: 'preferences.md',
          content: '# Preferences',
          byteSize: 13,
          updatedAt: '2026-12-27T00:00:00.000Z',
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          path: 'preferences.md',
          byteSize: 24,
          updatedAt: '2026-12-27T00:05:00.000Z',
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          ok: true,
          archivedPath: 'archive/2026-12-27-preferences.md',
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ run: gardenRun }));

    const client = new DaemonClient({ fetchImpl: fetchMock, baseUrl });

    const rotated = await client.rotateConversationSession('conv_1', {
      botId: 'bot_1',
      skipDistillation: false,
    });
    expect(rotated.rotated).toHaveLength(1);
    expect(rotated.rotated[0]?.distilled).toBe(true);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'http://127.0.0.1:43010/api/v1/conversations/conv_1/rotate-session',
    );
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe('POST');
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      botId: 'bot_1',
      skipDistillation: false,
    });

    const overview = await client.getBotMemory('bot_1', { includeArchive: true });
    expect(overview.indexChars).toBe(23);
    expect(overview.archiveFiles).toEqual(['archive/2026-01-01-old.md']);
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      'http://127.0.0.1:43010/api/v1/bots/bot_1/memory?includeArchive=true',
    );

    const file = await client.getBotMemoryFile('bot_1', 'preferences.md');
    expect(file.content).toBe('# Preferences');
    expect(fetchMock.mock.calls[2]?.[0]).toBe(
      'http://127.0.0.1:43010/api/v1/bots/bot_1/memory/file?path=preferences.md',
    );

    const putRes = await client.putBotMemoryFile('bot_1', {
      path: 'preferences.md',
      content: '# Preferences\n- Concise',
    });
    expect(putRes.byteSize).toBe(24);
    expect(fetchMock.mock.calls[3]?.[0]).toBe(
      'http://127.0.0.1:43010/api/v1/bots/bot_1/memory/file',
    );
    expect(fetchMock.mock.calls[3]?.[1]?.method).toBe('PUT');
    expect(JSON.parse(String(fetchMock.mock.calls[3]?.[1]?.body))).toEqual({
      path: 'preferences.md',
      content: '# Preferences\n- Concise',
    });

    const delRes = await client.deleteBotMemoryFile('bot_1', 'preferences.md', {
      archive: true,
    });
    expect(delRes.archivedPath).toBe('archive/2026-12-27-preferences.md');
    expect(fetchMock.mock.calls[4]?.[0]).toBe(
      'http://127.0.0.1:43010/api/v1/bots/bot_1/memory/file?path=preferences.md&archive=true',
    );
    expect(fetchMock.mock.calls[4]?.[1]?.method).toBe('DELETE');

    const gardenRes = await client.triggerBotMemoryGarden('bot_1');
    expect(gardenRes.run.id).toBe('mg_1');
    expect(fetchMock.mock.calls[5]?.[0]).toBe(
      'http://127.0.0.1:43010/api/v1/bots/bot_1/memory/garden',
    );
    expect(fetchMock.mock.calls[5]?.[1]?.method).toBe('POST');
  });

  it('calls Harness origin filter, Agent Runs list, and MCP config routes under /api/v1', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ codeSessions: [] }))
      .mockResolvedValueOnce(
        jsonResponse({
          runs: [
            {
              id: 'run_1',
              workspaceId: 'ws_1',
              codeSessionId: 'cs_h1',
              turnId: 'turn_1',
              initiatorKind: 'harness',
              initiatorId: 'claude-code',
              status: 'completed',
              output: 'ok',
              stopReason: 'end_turn',
              error: null,
              durationMs: 1200,
              toolCallCount: 2,
              startedAt: '2026-12-30T10:00:00.000Z',
              completedAt: '2026-12-30T10:00:01.200Z',
              updatedAt: '2026-12-30T10:00:01.200Z',
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          daemonUrl: 'http://127.0.0.1:43010',
          mcpUrl: 'http://127.0.0.1:43010/mcp',
          stdioCommand: 'singularity stdio',
          snippets: {
            claudeDesktop: '{}',
            cursor: '{}',
            codex: '',
            streamableHttp: '{}',
          },
        }),
      );

    const client = new DaemonClient({ fetchImpl: fetchMock, baseUrl });

    const sessions = await client.listCodeSessions({ status: 'all', origin: 'harness' });
    expect(sessions).toEqual([]);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'http://127.0.0.1:43010/api/v1/code-sessions?status=all&origin=harness',
    );

    const runs = await client.listCodeSessionRuns('cs_h1', { limit: 25 });
    expect(runs).toHaveLength(1);
    expect(runs[0]?.id).toBe('run_1');
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      'http://127.0.0.1:43010/api/v1/code-sessions/cs_h1/runs?limit=25',
    );

    const mcpConfig = await client.getMcpConfig();
    expect(mcpConfig.mcpUrl).toBe('http://127.0.0.1:43010/mcp');
    expect(fetchMock.mock.calls[2]?.[0]).toBe('http://127.0.0.1:43010/api/v1/system/mcp-config');
  });
});
