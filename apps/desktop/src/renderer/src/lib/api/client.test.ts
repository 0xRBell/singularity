import { describe, expect, it, vi } from 'vitest';
import type { Approval, Workspace, WsEventEnvelope } from '@singularity/contracts';
import {
  DaemonApiError,
  DaemonClient,
  resolveBrowserDaemonConfig,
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
  it('injects Bearer token and parses DaemonApiError', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({ error: 'Unauthorized', code: 'auth_failed' }, 401),
    );

    const client = new DaemonClient({
      fetchImpl: fetchMock,
      configProvider: async () => ({
        url: 'http://127.0.0.1:43010',
        token: 'secret-token',
        defaultWorkspacePath: '/tmp/ws',
      }),
    });

    await expect(client.getHealth()).rejects.toThrowError(DaemonApiError);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('http://127.0.0.1:43010/api/v1/system/health');
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer secret-token');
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
      fetchImpl: fetchMock,
      configProvider: async () => ({
        url: 'http://127.0.0.1:43010',
        token: 'tok',
        defaultWorkspacePath: '/tmp/ws',
      }),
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
      fetchImpl: fetchMock,
      configProvider: async () => ({
        url: 'http://127.0.0.1:43010',
        token: 'tok',
        defaultWorkspacePath: '/tmp/ws',
      }),
    });

    const resolved = await client.resolveApproval('appr_1', { decision: 'approve_once' });
    expect(resolved.id).toBe('appr_1');
    expect(resolved.status).toBe('approved');
  });
});

describe('DaemonClient WebSocket', () => {
  it('filters pong, deduplicates seq, handles resync_required and daemon restart', async () => {
    const sockets: FakeWebSocket[] = [];
    const client = new DaemonClient({
      heartbeatIntervalMs: 0,
      configProvider: async () => ({
        url: 'http://127.0.0.1:43010',
        token: 'ws-secret',
        defaultWorkspacePath: '/tmp/ws',
      }),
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
    expect(sockets[0]!.url).toBe('ws://127.0.0.1:43010/api/v1/ws?token=ws-secret');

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
  });
});

describe('resolveBrowserDaemonConfig', () => {
  it('reads ?token and ?daemonUrl from query, saves to sessionStorage, and strips token from URL', () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    };
    const replacedUrls: string[] = [];
    const historyObj = {
      replaceState: (_data: unknown, _unused: string, url?: string | URL | null) => {
        if (url != null) replacedUrls.push(String(url));
      },
    };

    const cfg = resolveBrowserDaemonConfig(
      {
        pathname: '/',
        search: '?token=abc123&daemonUrl=http%3A%2F%2F127.0.0.1%3A44000&view=chat',
        hash: '#top',
      },
      storage,
      historyObj,
    );

    expect(cfg).toEqual({
      url: 'http://127.0.0.1:44000',
      token: 'abc123',
      defaultWorkspacePath: '~/Singularity',
    });
    expect(store.get('singularity.daemonToken')).toBe('abc123');
    expect(replacedUrls).toEqual(['/?daemonUrl=http%3A%2F%2F127.0.0.1%3A44000&view=chat#top']);

    // Subsequent call without query params restores from sessionStorage
    const restored = resolveBrowserDaemonConfig(
      { pathname: '/', search: '', hash: '' },
      storage,
      historyObj,
    );
    expect(restored.token).toBe('abc123');
    expect(restored.url).toBe('http://127.0.0.1:44000');
  });

  it('falls back to VITE env vars and defaults to http://127.0.0.1:43010', () => {
    const fromEnv = resolveBrowserDaemonConfig(
      { pathname: '/', search: '', hash: '' },
      null,
      null,
      { VITE_DAEMON_TOKEN: 'env-tok', VITE_DAEMON_URL: 'http://127.0.0.1:45555' },
    );
    expect(fromEnv.token).toBe('env-tok');
    expect(fromEnv.url).toBe('http://127.0.0.1:45555');

    const fallback = resolveBrowserDaemonConfig({ pathname: '/', search: '', hash: '' }, null, null);
    expect(fallback.token).toBeNull();
    expect(fallback.url).toBe('http://127.0.0.1:43010');
  });
});
