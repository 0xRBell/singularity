import { describe, expect, it, vi } from 'vitest';
import {
  DaemonLifecycleManager,
  resolveDaemonPort,
  resolveDaemonRuntime,
  type SpawnedProcessLike,
} from './daemon-lifecycle';

function createFakeProcess(pid = 12345): SpawnedProcessLike & {
  killCalls: Array<NodeJS.Signals | number | undefined>;
  unrefCount: number;
  emitExit: () => void;
} {
  let exitListener: ((code: number | null, signal: NodeJS.Signals | null) => void) | null = null;
  const proc = {
    pid,
    killCalls: [] as Array<NodeJS.Signals | number | undefined>,
    unrefCount: 0,
    kill(signal?: NodeJS.Signals | number): boolean {
      proc.killCalls.push(signal);
      return true;
    },
    unref(): void {
      proc.unrefCount += 1;
    },
    on(event: string, listener: (...args: never[]) => void) {
      if (event === 'exit') {
        exitListener = listener as unknown as (
          code: number | null,
          signal: NodeJS.Signals | null,
        ) => void;
      }
      return proc;
    },
    emitExit() {
      exitListener?.(0, null);
    },
  };
  return proc;
}

describe('DaemonLifecycleManager', () => {
  it('validates port resolution and falls back to 43010', () => {
    expect(resolveDaemonPort({ SINGULARITY_PORT: '44123' })).toBe(44123);
    expect(resolveDaemonPort({ SINGULARITY_PORT: '80' })).toBe(43010);
    expect(resolveDaemonPort({ SINGULARITY_PORT: 'not-a-port' })).toBe(43010);
  });

  it('attaches to an already running external daemon with Bearer token without spawning', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}', { status: 200 }));
    const spawnMock = vi.fn();

    const manager = new DaemonLifecycleManager({
      port: 43010,
      singularityHome: '/fake/home',
      fetchImpl: fetchMock,
      spawnImpl: spawnMock,
      daemonEntryCandidates: ['/fake/daemon/index.js'],
      existsSync: (p) => p === '/fake/daemon/index.js' || p === '/fake/home/daemon.token',
      readFileSync: () => 'tok_local_123\n',
    });

    const status = await manager.ensureRunning();
    expect(status.online).toBe(true);
    expect(status.mode).toBe('external');
    expect(spawnMock).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:43010/api/v1/system/health',
      expect.objectContaining({
        headers: { Authorization: 'Bearer tok_local_123' },
      }),
    );
    expect(manager.handleAppQuit(false)).toBe('external');
  });

  it('spawns managed daemon when offline and respects keepDaemonOnQuit on quit', async () => {
    const fakeProc = createFakeProcess(54321);
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new Error('ECONNREFUSED')) // initial check
      .mockResolvedValueOnce(new Response('{}', { status: 200 })); // poll check after spawn

    const spawnMock = vi.fn().mockReturnValue(fakeProc);

    const manager = new DaemonLifecycleManager({
      port: 43010,
      fetchImpl: fetchMock,
      spawnImpl: spawnMock,
      existsSync: (p) => p === '/fake/daemon/dist/index.js',
      daemonEntryCandidates: ['/missing.js', '/fake/daemon/dist/index.js'],
      sleepImpl: async () => {},
      startupPollAttempts: 3,
    });

    const status = await manager.ensureRunning();
    expect(status.online).toBe(true);
    expect(status.mode).toBe('managed');
    expect(status.pid).toBe(54321);
    expect(spawnMock).toHaveBeenCalledTimes(1);

    // When keepDaemonOnQuit is true, detaches instead of killing
    expect(manager.handleAppQuit(true)).toBe('detached');
    expect(fakeProc.unrefCount).toBe(1);
    expect(fakeProc.killCalls).toHaveLength(0);

    // When keepDaemonOnQuit is false, terminates cleanly with SIGTERM
    expect(manager.handleAppQuit(false)).toBe('stopped');
    expect(fakeProc.killCalls).toEqual(['SIGTERM']);
    expect(manager.getStatus().online).toBe(false);
  });

  it('handles missing daemon entry gracefully without throwing', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(new Error('ECONNREFUSED'));
    const manager = new DaemonLifecycleManager({
      port: 43010,
      fetchImpl: fetchMock,
      existsSync: () => false,
      daemonEntryCandidates: ['/missing/index.js'],
    });

    const status = await manager.ensureRunning();
    expect(status.online).toBe(false);
    expect(status.mode).toBe('offline');
    expect(status.lastError).toContain('entrypoint not found');
  });

  it('prefers real Node on PATH inside Electron to avoid better-sqlite3 ABI mismatch and falls back to ELECTRON_RUN_AS_NODE', () => {
    const withPathNode = resolveDaemonRuntime({
      isElectronRuntime: true,
      processExecPath: '/Applications/Singularity.app/Contents/MacOS/Singularity',
      env: { PATH: '/Users/dev/.local/share/mise/installs/node/22.14.0/bin:/usr/bin' },
      existsSync: (p) => p === '/Users/dev/.local/share/mise/installs/node/22.14.0/bin/node',
      platform: 'darwin',
    });
    expect(withPathNode).toEqual({
      executable: '/Users/dev/.local/share/mise/installs/node/22.14.0/bin/node',
      useElectronRunAsNode: false,
    });

    const fallbackElectron = resolveDaemonRuntime({
      isElectronRuntime: true,
      processExecPath: '/Applications/Singularity.app/Contents/MacOS/Singularity',
      env: { PATH: '/usr/bin' },
      existsSync: () => false,
      platform: 'darwin',
    });
    expect(fallbackElectron).toEqual({
      executable: '/Applications/Singularity.app/Contents/MacOS/Singularity',
      useElectronRunAsNode: true,
    });
  });

  it('aborts startup polling immediately if spawned daemon exits early', async () => {
    const fakeProc = createFakeProcess(9999);
    let sleepCalls = 0;
    const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(new Error('ECONNREFUSED'));
    const spawnMock = vi.fn().mockImplementation(() => {
      queueMicrotask(() => fakeProc.emitExit());
      return fakeProc;
    });

    const manager = new DaemonLifecycleManager({
      port: 43010,
      isElectronRuntime: true,
      env: { PATH: '/opt/node/bin' },
      fetchImpl: fetchMock,
      spawnImpl: spawnMock,
      existsSync: (p) => p === '/fake/daemon/dist/index.js' || p === '/opt/node/bin/node',
      daemonEntryCandidates: ['/fake/daemon/dist/index.js'],
      sleepImpl: async () => {
        sleepCalls += 1;
      },
      startupPollAttempts: 20,
    });

    const status = await manager.ensureRunning();
    expect(status.online).toBe(false);
    expect(status.mode).toBe('error');
    expect(status.lastError).toContain('exited unexpectedly');
    expect(sleepCalls).toBeLessThan(3);
    expect(spawnMock).toHaveBeenCalledWith(
      '/opt/node/bin/node',
      ['/fake/daemon/dist/index.js'],
      expect.objectContaining({
        env: expect.not.objectContaining({ ELECTRON_RUN_AS_NODE: '1' }),
      }),
    );
  });

  it('automatically restarts a stale external daemon when local daemon entry is newer', async () => {
    const fakeProc = createFakeProcess(77777);
    const fetchMock = vi
      .fn<typeof fetch>()
      // Initial health check reports older buildMtimeMs
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, buildMtimeMs: 1000 }), { status: 200 }),
      )
      // Shutdown request succeeds
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }))
      // Poll confirms old daemon went offline
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      // Double-check before spawning confirms offline
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      // Startup poll confirms new managed daemon is healthy
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, buildMtimeMs: 9000 }), { status: 200 }),
      );

    const spawnMock = vi.fn().mockReturnValue(fakeProc);

    const manager = new DaemonLifecycleManager({
      port: 43010,
      singularityHome: '/fake/home',
      fetchImpl: fetchMock,
      spawnImpl: spawnMock,
      existsSync: (p) => p === '/fake/daemon/index.js' || p === '/fake/home/daemon.token',
      readFileSync: () => 'tok_local_123\n',
      statMtimeMs: () => 9000,
      daemonEntryCandidates: ['/fake/daemon/index.js'],
      sleepImpl: async () => {},
      startupPollAttempts: 3,
    });

    const status = await manager.ensureRunning();
    expect(status.online).toBe(true);
    expect(status.mode).toBe('managed');
    expect(status.pid).toBe(77777);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:43010/api/v1/system/shutdown',
      expect.objectContaining({
        method: 'POST',
        headers: { Authorization: 'Bearer tok_local_123' },
      }),
    );
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it('restart() shuts down a detached external daemon via HTTP before respawning', async () => {
    const fakeProc = createFakeProcess(88888);
    const fetchMock = vi
      .fn<typeof fetch>()
      // shutdown request
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }))
      // poll offline
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      // ensureRunning initial health offline
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      // ensureRunning post-spawn health online
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, buildMtimeMs: 5000 }), { status: 200 }),
      );
    const spawnMock = vi.fn().mockReturnValue(fakeProc);

    const manager = new DaemonLifecycleManager({
      port: 43010,
      singularityHome: '/fake/home',
      fetchImpl: fetchMock,
      spawnImpl: spawnMock,
      existsSync: (p) => p === '/fake/daemon/index.js' || p === '/fake/home/daemon.token',
      readFileSync: () => 'tok_local_123\n',
      statMtimeMs: () => 5000,
      daemonEntryCandidates: ['/fake/daemon/index.js'],
      sleepImpl: async () => {},
      startupPollAttempts: 3,
    });

    const status = await manager.restart();
    expect(status.online).toBe(true);
    expect(status.mode).toBe('managed');
    expect(status.pid).toBe(88888);
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });
});
