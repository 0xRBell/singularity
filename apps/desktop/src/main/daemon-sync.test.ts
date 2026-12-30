import { afterEach, describe, expect, it, vi } from 'vitest';
import { DaemonSyncClient, type MainWebSocketLike } from './daemon-sync';
import type { TrayStateSnapshot } from './tray-model';

interface FakeWs extends MainWebSocketLike {
  url: string;
  headers: Record<string, string>;
  sent: string[];
  closed: boolean;
  emitOpen(): void;
  emitMessage(payload: unknown): void;
  emitError(err: Error): void;
  emitClose(code?: number): void;
}

function createFakeWs(url: string, headers: Record<string, string>): FakeWs {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  let readyState = 0;

  const emit = (event: string, ...args: unknown[]) => {
    for (const fn of [...(listeners.get(event) ?? [])]) {
      fn(...args);
    }
  };

  const ws: FakeWs = {
    url,
    headers,
    sent: [],
    closed: false,
    get readyState() {
      return readyState;
    },
    send(data: string) {
      ws.sent.push(data);
    },
    close() {
      ws.closed = true;
      readyState = 3;
    },
    on(event: string, listener: (...args: never[]) => void) {
      const list = listeners.get(event) ?? [];
      list.push(listener as (...args: unknown[]) => void);
      listeners.set(event, list);
      return ws;
    },
    emitOpen() {
      readyState = 1;
      emit('open');
    },
    emitMessage(payload: unknown) {
      const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
      emit('message', Buffer.from(raw, 'utf8'));
    },
    emitError(err: Error) {
      emit('error', err);
    },
    emitClose(code = 1006) {
      readyState = 3;
      emit('close', code, Buffer.alloc(0));
    },
  };

  return ws;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('DaemonSyncClient', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('hydrates initial tray snapshot and applies live WS events with zero BrowserWindow', async () => {
    const sockets: FakeWs[] = [];
    const patches: Array<Partial<TrayStateSnapshot>> = [];
    const keepDaemonChanges: boolean[] = [];

    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/api/v1/approvals?status=pending')) {
        return jsonResponse({
          approvals: [{ id: 'apr_1', status: 'pending' }],
        });
      }
      if (url.endsWith('/api/v1/routines')) {
        return jsonResponse({
          routines: [
            { id: 'rtn_1', enabled: true },
            { id: 'rtn_2', enabled: false },
          ],
        });
      }
      if (url.endsWith('/api/v1/services')) {
        return jsonResponse({
          services: [
            { id: 'svc_1', name: 'API Proxy', runtimeStatus: 'running', assignedPort: 43101 },
            { id: 'svc_2', name: 'Indexer', runtimeStatus: 'stopped', assignedPort: null },
          ],
        });
      }
      if (url.endsWith('/api/v1/system/workspace')) {
        return jsonResponse({
          id: 'ws_default',
          name: 'Singularity',
          rootPath: '/tmp/workspace',
          settings: { keepDaemonOnQuit: true },
        });
      }
      return new Response('Not found', { status: 404 });
    });

    const client = new DaemonSyncClient({
      baseUrl: 'http://127.0.0.1:43010',
      readToken: () => 'tok_initial_secret',
      onStateChange: (patch) => patches.push(patch),
      onKeepDaemonOnQuitChange: (keep) => keepDaemonChanges.push(keep),
      fetchImpl: fetchMock,
      webSocketFactory: (url, headers) => {
        const ws = createFakeWs(url, headers);
        sockets.push(ws);
        return ws;
      },
    });

    client.start();
    await vi.waitFor(() => expect(patches.length).toBeGreaterThanOrEqual(1));

    expect(sockets).toHaveLength(1);
    const ws = sockets[0]!;
    expect(ws.url).toBe('ws://127.0.0.1:43010/api/v1/ws');
    expect(ws.url).not.toContain('token=');
    expect(ws.headers).toEqual({ Authorization: 'Bearer tok_initial_secret' });

    expect(patches[0]).toEqual({
      daemonOnline: true,
      pendingApprovals: 1,
      enabledRoutines: 1,
      totalRoutines: 2,
      runningServices: 1,
      crashedServices: 0,
      totalServices: 2,
      keepDaemonOnQuit: true,
      services: [
        { id: 'svc_1', name: 'API Proxy', runtimeStatus: 'running', assignedPort: 43101 },
        { id: 'svc_2', name: 'Indexer', runtimeStatus: 'stopped', assignedPort: null },
      ],
    });
    expect(keepDaemonChanges).toEqual([true]);

    ws.emitOpen();

    // Live approval.created
    ws.emitMessage({
      seq: 1,
      type: 'approval.created',
      payload: { approval: { id: 'apr_2', status: 'pending' } },
    });
    expect(patches.at(-1)?.pendingApprovals).toBe(2);

    // Live approval.resolved
    ws.emitMessage({
      seq: 2,
      type: 'approval.resolved',
      payload: { approval: { id: 'apr_1', status: 'approved' } },
    });
    expect(patches.at(-1)?.pendingApprovals).toBe(1);

    // Live routine.upserted (enable rtn_2, then add rtn_3)
    ws.emitMessage({
      seq: 3,
      type: 'routine.upserted',
      payload: { routine: { id: 'rtn_2', enabled: true } },
    });
    expect(patches.at(-1)).toMatchObject({ enabledRoutines: 2, totalRoutines: 2 });

    ws.emitMessage({
      seq: 4,
      type: 'routine.deleted',
      payload: { routineId: 'rtn_1' },
    });
    expect(patches.at(-1)).toMatchObject({ enabledRoutines: 1, totalRoutines: 1 });

    // Live service.status_changed (svc_1 crashes)
    ws.emitMessage({
      seq: 5,
      type: 'service.status_changed',
      payload: {
        serviceId: 'svc_1',
        service: { id: 'svc_1', name: 'API Proxy', runtimeStatus: 'crashed', assignedPort: 43101 },
      },
    });
    expect(patches.at(-1)).toMatchObject({
      runningServices: 0,
      crashedServices: 1,
      totalServices: 2,
    });

    // Live workspace.settings_updated toggles keepDaemonOnQuit
    ws.emitMessage({
      seq: 6,
      type: 'workspace.settings_updated',
      payload: {
        workspace: {
          id: 'ws_default',
          settings: { keepDaemonOnQuit: false },
        },
      },
    });
    expect(patches.at(-1)?.keepDaemonOnQuit).toBe(false);
    expect(keepDaemonChanges).toEqual([true, false]);

    client.stop();
  });

  it('executes stopAll() via POST /api/v1/system/stop-all with Authorization Bearer', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        ok: true,
        cancelledCount: 3,
        stoppedBotTurns: 2,
        stoppedCodeSessionTurns: 1,
      }),
    );

    const client = new DaemonSyncClient({
      baseUrl: 'http://127.0.0.1:43010',
      readToken: () => 'tok_stop_all',
      onStateChange: () => {},
      fetchImpl: fetchMock,
    });

    const result = await client.stopAll();
    expect(result).toEqual({
      ok: true,
      cancelledCount: 3,
      stoppedBotTurns: 2,
      stoppedCodeSessionTurns: 1,
    });
    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:43010/api/v1/system/stop-all', {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_stop_all' },
    });
  });

  it('re-reads a rotated daemon.token on reconnect without ?token= and invokes onAuthRotated', async () => {
    vi.useFakeTimers();

    let currentToken = 'tok_v1';
    const sockets: FakeWs[] = [];
    const patches: Array<Partial<TrayStateSnapshot>> = [];
    const onAuthRotated = vi.fn();

    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
      if (auth !== `Bearer ${currentToken}`) {
        return new Response('Unauthorized', { status: 401 });
      }
      const url = String(input);
      if (url.endsWith('/api/v1/approvals?status=pending')) return jsonResponse({ approvals: [] });
      if (url.endsWith('/api/v1/routines')) return jsonResponse({ routines: [] });
      if (url.endsWith('/api/v1/services')) return jsonResponse({ services: [] });
      if (url.endsWith('/api/v1/system/workspace')) {
        return jsonResponse({ id: 'ws_1', settings: { keepDaemonOnQuit: true } });
      }
      return new Response('Not found', { status: 404 });
    });

    const client = new DaemonSyncClient({
      baseUrl: 'http://127.0.0.1:43010',
      readToken: () => currentToken,
      onStateChange: (patch) => patches.push(patch),
      onAuthRotated,
      fetchImpl: fetchMock,
      webSocketFactory: (url, headers) => {
        const ws = createFakeWs(url, headers);
        sockets.push(ws);
        return ws;
      },
      reconnectBaseDelayMs: 500,
    });

    client.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(sockets).toHaveLength(1);
    sockets[0]!.emitOpen();
    sockets[0]!.emitMessage({
      seq: 7,
      type: 'approval.created',
      payload: { approval: { id: 'apr_7', status: 'pending' } },
    });
    expect(onAuthRotated).not.toHaveBeenCalled();

    // Simulate daemon restart with rotated token
    currentToken = 'tok_v2_rotated';
    sockets[0]!.emitError(new Error('Unexpected server response: 401'));
    sockets[0]!.emitClose(1006);

    expect(patches.at(-1)).toEqual({ daemonOnline: false });

    await vi.advanceTimersByTimeAsync(500);
    expect(sockets).toHaveLength(2);
    expect(sockets[1]!.url).toBe('ws://127.0.0.1:43010/api/v1/ws?afterSeq=7');
    expect(sockets[1]!.url).not.toContain('token=');
    expect(sockets[1]!.headers).toEqual({ Authorization: 'Bearer tok_v2_rotated' });

    sockets[1]!.emitOpen();
    await vi.advanceTimersByTimeAsync(0);

    expect(onAuthRotated).toHaveBeenCalledTimes(1);
    expect(patches.at(-1)?.daemonOnline).toBe(true);

    client.stop();
  });

  it('handles 404 uninitialized workspace gracefully, sends ping heartbeats, and re-hydrates on resync_required', async () => {
    vi.useFakeTimers();

    const sockets: FakeWs[] = [];
    const patches: Array<Partial<TrayStateSnapshot>> = [];
    let approvalCount = 0;

    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/api/v1/approvals?status=pending')) {
        return jsonResponse({
          approvals: Array.from({ length: approvalCount }, (_, i) => ({
            id: `apr_${i}`,
            status: 'pending',
          })),
        });
      }
      if (url.endsWith('/api/v1/routines')) return jsonResponse({ routines: [] });
      if (url.endsWith('/api/v1/services')) return jsonResponse({ services: [] });
      if (url.endsWith('/api/v1/system/workspace')) {
        return jsonResponse({ error: 'Workspace not initialized' }, 404);
      }
      return new Response('Not found', { status: 404 });
    });

    const client = new DaemonSyncClient({
      baseUrl: 'http://127.0.0.1:43010',
      readToken: () => 'tok_init',
      onStateChange: (patch) => patches.push(patch),
      fetchImpl: fetchMock,
      webSocketFactory: (url, headers) => {
        const ws = createFakeWs(url, headers);
        sockets.push(ws);
        return ws;
      },
      heartbeatIntervalMs: 1000,
    });

    client.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(patches).toHaveLength(1);
    expect(patches[0]).toMatchObject({
      daemonOnline: true,
      pendingApprovals: 0,
      keepDaemonOnQuit: true,
    });

    const ws = sockets[0]!;
    ws.emitOpen();

    await vi.advanceTimersByTimeAsync(1000);
    expect(ws.sent).toContain(JSON.stringify({ type: 'ping' }));

    // Trigger resync_required after state changed server-side
    approvalCount = 3;
    ws.emitMessage({ type: 'resync_required', reason: 'sequence_reset', latestSeq: 0 });
    await vi.advanceTimersByTimeAsync(0);

    expect(patches.at(-1)?.pendingApprovals).toBe(3);

    client.stop();
  });

  it('re-hydrates on sequence reset and stops cleanly without scheduling reconnects', async () => {
    vi.useFakeTimers();

    const sockets: FakeWs[] = [];
    const patches: Array<Partial<TrayStateSnapshot>> = [];
    let hydrateCalls = 0;

    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/api/v1/approvals?status=pending')) {
        hydrateCalls += 1;
        return jsonResponse({ approvals: [] });
      }
      if (url.endsWith('/api/v1/routines')) return jsonResponse({ routines: [] });
      if (url.endsWith('/api/v1/services')) return jsonResponse({ services: [] });
      if (url.endsWith('/api/v1/system/workspace')) {
        return jsonResponse({ id: 'ws_1', settings: { keepDaemonOnQuit: true } });
      }
      return new Response('Not found', { status: 404 });
    });

    const client = new DaemonSyncClient({
      baseUrl: 'http://127.0.0.1:43010',
      readToken: () => 'tok_seq',
      onStateChange: (patch) => patches.push(patch),
      fetchImpl: fetchMock,
      webSocketFactory: (url, headers) => {
        const ws = createFakeWs(url, headers);
        sockets.push(ws);
        return ws;
      },
      reconnectBaseDelayMs: 250,
    });

    client.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(hydrateCalls).toBe(1);

    const ws = sockets[0]!;
    ws.emitOpen();
    ws.emitMessage({
      seq: 10,
      type: 'approval.created',
      payload: { approval: { id: 'apr_10', status: 'pending' } },
    });
    expect(hydrateCalls).toBe(1);

    // Lower seq signals daemon restarted and reset sequence numbers
    ws.emitMessage({
      seq: 2,
      type: 'approval.created',
      payload: { approval: { id: 'apr_2', status: 'pending' } },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(hydrateCalls).toBe(2);

    // Stopping closes active WS and suppresses further reconnects
    client.stop();
    expect(ws.closed).toBe(true);
    ws.emitClose(1000);
    await vi.advanceTimersByTimeAsync(5000);
    expect(sockets).toHaveLength(1);
  });
});
