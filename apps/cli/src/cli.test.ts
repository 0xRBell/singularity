import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { probeDaemonHealth, type SpawnImpl, type SpawnedProcessLike } from './daemon-control.js';
import { runCli } from './index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'singularity-cli-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeIo() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const outChunks: Buffer[] = [];
  const errChunks: Buffer[] = [];
  stdout.on('data', (chunk: Buffer) => outChunks.push(chunk));
  stderr.on('data', (chunk: Buffer) => errChunks.push(chunk));
  return {
    stdin,
    stdout,
    stderr,
    getStdout: () => Buffer.concat(outChunks).toString('utf8'),
    getStderr: () => Buffer.concat(errChunks).toString('utf8'),
  };
}

class FakeChildProcess extends EventEmitter implements SpawnedProcessLike {
  readonly pid = 42424;
  unrefCalled = false;
  killedSignals: Array<NodeJS.Signals | number | undefined> = [];

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killedSignals.push(signal);
    return true;
  }

  unref(): void {
    this.unrefCalled = true;
  }
}

interface MockDaemonServer {
  port: number;
  online: boolean;
  healthStatusOverride: number | null;
  shutdownCalls: number;
  lastShutdownAuth: string | undefined;
  bootstrapCodeResponse: { status: number; code?: string };
  lastBootstrapAuth: string | undefined;
  close: () => Promise<void>;
}

async function startMockDaemonServer(initialOnline = true): Promise<MockDaemonServer> {
  const state: MockDaemonServer = {
    port: 0,
    online: initialOnline,
    healthStatusOverride: null,
    shutdownCalls: 0,
    lastShutdownAuth: undefined,
    bootstrapCodeResponse: { status: 200, code: 'boot-code-777' },
    lastBootstrapAuth: undefined,
    close: async () => undefined,
  };

  const server = http.createServer((req, res) => {
    if (req.url === '/api/v1/system/health' && req.method === 'GET') {
      if (state.healthStatusOverride !== null) {
        res.writeHead(state.healthStatusOverride, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }
      if (!state.online) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          version: '0.1.0',
          uptimeSec: 42,
          initialized: true,
          workspaceId: 'default',
          storageAdapter: 'sqlite',
        }),
      );
      return;
    }

    if (req.url === '/api/v1/system/shutdown' && req.method === 'POST') {
      state.shutdownCalls += 1;
      state.lastShutdownAuth = req.headers.authorization;
      state.online = false;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.url === '/api/v1/auth/bootstrap-code' && req.method === 'POST') {
      state.lastBootstrapAuth = req.headers.authorization;
      if (state.bootstrapCodeResponse.status === 200) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: state.bootstrapCodeResponse.code }));
      } else {
        res.writeHead(state.bootstrapCodeResponse.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
      }
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected TCP address');
  }
  state.port = address.port;
  state.close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return state;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('singularity CLI daemon control & commands', () => {
  it('prints help and version cleanly, and rejects unknown commands', async () => {
    const ioHelp = makeIo();
    expect(await runCli(['--help'], ioHelp)).toBe(0);
    expect(ioHelp.getStdout()).toContain('Singularity CLI');

    const ioVer = makeIo();
    expect(await runCli(['--version'], { ...ioVer, version: '9.8.7' })).toBe(0);
    expect(ioVer.getStdout().trim()).toBe('9.8.7');

    const ioUnknown = makeIo();
    expect(await runCli(['bogus'], ioUnknown)).toBe(1);
    expect(ioUnknown.getStderr()).toContain('Unknown command "bogus"');
  });

  it('start exits 0 when already running and serve exits 1 without EADDRINUSE', async () => {
    const home = makeTempDir();
    const mock = await startMockDaemonServer(true);

    try {
      const startIo = makeIo();
      const startCode = await runCli(['start', '--port', String(mock.port)], {
        ...startIo,
        daemonDeps: { env: { ...process.env, SINGULARITY_HOME: home } },
      });
      expect(startCode).toBe(0);
      expect(startIo.getStdout()).toContain('already running');
      expect(startIo.getStdout()).toContain(`http://127.0.0.1:${mock.port}`);

      const serveIo = makeIo();
      const serveCode = await runCli(['serve', '--port', String(mock.port)], {
        ...serveIo,
        daemonDeps: { env: { ...process.env, SINGULARITY_HOME: home } },
      });
      expect(serveCode).toBe(1);
      expect(serveIo.getStderr()).toContain(`http://127.0.0.1:${mock.port}`);
      expect(serveIo.getStderr()).not.toContain('EADDRINUSE');
    } finally {
      await mock.close();
    }
  });

  it('start spawns detached daemon with 0600 log file, unrefs child, and polls health', async () => {
    const home = makeTempDir();
    const entryDir = makeTempDir('singularity-daemon-entry-');
    const fakeEntry = path.join(entryDir, 'index.js');
    fs.writeFileSync(fakeEntry, '// fake daemon entry\n', 'utf8');

    const mock = await startMockDaemonServer(false);
    const spawnedChildren: FakeChildProcess[] = [];
    const spawnCalls: Array<{ cmd: string; args: string[]; detached?: boolean }> = [];

    const spawnImpl: SpawnImpl = (cmd, args, opts) => {
      spawnCalls.push({ cmd, args, detached: opts.detached });
      const child = new FakeChildProcess();
      spawnedChildren.push(child);
      // Become healthy on the next poll
      setTimeout(() => {
        mock.online = true;
      }, 15);
      return child;
    };

    try {
      const io = makeIo();
      const code = await runCli(['start', '--port', String(mock.port)], {
        ...io,
        daemonDeps: {
          env: { ...process.env, SINGULARITY_HOME: home, SINGULARITY_DAEMON_ENTRY: fakeEntry },
          spawnImpl,
          startupPollAttempts: 20,
          startupPollIntervalMs: 10,
        },
      });

      expect(code).toBe(0);
      expect(spawnCalls).toHaveLength(1);
      expect(spawnCalls[0]?.detached).toBe(true);
      expect(spawnCalls[0]?.args).toEqual([
        fakeEntry,
        '--host',
        '127.0.0.1',
        '--port',
        String(mock.port),
      ]);
      expect(spawnedChildren[0]?.unrefCalled).toBe(true);
      expect(io.getStdout()).toContain('Singularity daemon started');
      expect(io.getStdout()).toContain(`http://127.0.0.1:${mock.port}/mcp`);

      const logStat = fs.statSync(path.join(home, 'logs', 'daemon.log'));
      expect(logStat.mode & 0o777).toBe(0o600);
    } finally {
      await mock.close();
    }
  });

  it('serve spawns daemon in foreground with inherited stdio and forwards flags', async () => {
    const home = makeTempDir();
    const entryDir = makeTempDir('singularity-daemon-serve-');
    const fakeEntry = path.join(entryDir, 'index.js');
    fs.writeFileSync(fakeEntry, '// fake daemon entry\n', 'utf8');

    const mock = await startMockDaemonServer(false);
    let capturedArgs: string[] = [];
    let capturedStdio: unknown;

    const spawnImpl: SpawnImpl = (_cmd, args, opts) => {
      capturedArgs = args;
      capturedStdio = opts.stdio;
      const child = new FakeChildProcess();
      setTimeout(() => {
        child.emit('exit', 0, null);
      }, 10);
      return child;
    };

    try {
      const io = makeIo();
      const code = await runCli(
        [
          'serve',
          '--port',
          String(mock.port),
          '--open',
          '--allow-non-loopback',
          '--web-dir',
          '/tmp/web',
        ],
        {
          ...io,
          daemonDeps: {
            env: { ...process.env, SINGULARITY_HOME: home, SINGULARITY_DAEMON_ENTRY: fakeEntry },
            spawnImpl,
          },
        },
      );

      expect(code).toBe(0);
      expect(capturedStdio).toBe('inherit');
      expect(capturedArgs).toEqual([
        fakeEntry,
        '--host',
        '127.0.0.1',
        '--port',
        String(mock.port),
        '--open',
        '--allow-non-loopback',
        '--web-dir',
        '/tmp/web',
      ]);

      // Also verify SIGINT forwarding to foreground child
      let spawnedChild: FakeChildProcess | null = null;
      const sigintSpawn: SpawnImpl = () => {
        const child = new FakeChildProcess();
        spawnedChild = child;
        setTimeout(() => {
          process.emit('SIGINT');
          child.emit('exit', null, 'SIGINT');
        }, 10);
        return child;
      };

      const sigintIo = makeIo();
      const sigintCode = await runCli(['serve', '--port', String(mock.port)], {
        ...sigintIo,
        daemonDeps: {
          env: { ...process.env, SINGULARITY_HOME: home, SINGULARITY_DAEMON_ENTRY: fakeEntry },
          spawnImpl: sigintSpawn,
        },
      });
      expect(sigintCode).toBe(0);
      expect(spawnedChild).not.toBeNull();
      expect((spawnedChild as unknown as FakeChildProcess).killedSignals).toEqual(['SIGINT']);
    } finally {
      await mock.close();
    }
  });

  it('stop handles already-offline and active daemon shutdown with Bearer token, and restart reboots', async () => {
    const home = makeTempDir();
    fs.writeFileSync(path.join(home, 'daemon.token'), 'stop-token-xyz\n', 'utf8');
    const entryDir = makeTempDir('singularity-daemon-restart-');
    const fakeEntry = path.join(entryDir, 'index.js');
    fs.writeFileSync(fakeEntry, '// fake daemon entry\n', 'utf8');

    const mock = await startMockDaemonServer(false);

    try {
      // Stop when already offline
      const offlineStopIo = makeIo();
      const offlineStopCode = await runCli(['stop', '--port', String(mock.port)], {
        ...offlineStopIo,
        daemonDeps: { env: { ...process.env, SINGULARITY_HOME: home } },
      });
      expect(offlineStopCode).toBe(0);
      expect(offlineStopIo.getStdout()).toContain('Daemon is not running');

      // Stop when online
      mock.online = true;
      const onlineStopIo = makeIo();
      const onlineStopCode = await runCli(['stop', '--port', String(mock.port)], {
        ...onlineStopIo,
        daemonDeps: {
          env: { ...process.env, SINGULARITY_HOME: home },
          shutdownPollAttempts: 10,
          shutdownPollIntervalMs: 5,
        },
      });
      expect(onlineStopCode).toBe(0);
      expect(mock.shutdownCalls).toBe(1);
      expect(mock.lastShutdownAuth).toBe('Bearer stop-token-xyz');
      expect(onlineStopIo.getStdout()).toContain('Stopped Singularity daemon');

      // Restart when online
      mock.online = true;
      const restartIo = makeIo();
      const spawnImpl: SpawnImpl = () => {
        const child = new FakeChildProcess();
        mock.online = true;
        return child;
      };
      const restartCode = await runCli(['restart', '--port', String(mock.port)], {
        ...restartIo,
        daemonDeps: {
          env: { ...process.env, SINGULARITY_HOME: home, SINGULARITY_DAEMON_ENTRY: fakeEntry },
          spawnImpl,
          shutdownPollAttempts: 10,
          shutdownPollIntervalMs: 5,
          startupPollAttempts: 10,
          startupPollIntervalMs: 5,
        },
      });
      expect(restartCode).toBe(0);
      expect(mock.shutdownCalls).toBe(2);
      expect(restartIo.getStdout()).toContain('Singularity daemon restarted');
    } finally {
      await mock.close();
    }
  });

  it('status reports human-readable and --json output and exits 1 when offline', async () => {
    const home = makeTempDir();
    const mock = await startMockDaemonServer(true);

    try {
      const onlineIo = makeIo();
      const onlineCode = await runCli(['status', '--port', String(mock.port), '--json'], {
        ...onlineIo,
        daemonDeps: { env: { ...process.env, SINGULARITY_HOME: home } },
      });
      expect(onlineCode).toBe(0);
      const onlineJson = JSON.parse(onlineIo.getStdout()) as Record<string, unknown>;
      expect(onlineJson).toMatchObject({
        online: true,
        url: `http://127.0.0.1:${mock.port}`,
        mcpUrl: `http://127.0.0.1:${mock.port}/mcp`,
        version: '0.1.0',
        uptimeSec: 42,
        storageAdapter: 'sqlite',
      });

      mock.online = false;
      const offlineIo = makeIo();
      const offlineCode = await runCli(['status', '--port', String(mock.port), '--json'], {
        ...offlineIo,
        daemonDeps: { env: { ...process.env, SINGULARITY_HOME: home } },
      });
      expect(offlineCode).toBe(1);
      const offlineJson = JSON.parse(offlineIo.getStdout()) as Record<string, unknown>;
      expect(offlineJson.online).toBe(false);

      const humanIo = makeIo();
      const humanCode = await runCli(['status', '--port', String(mock.port)], {
        ...humanIo,
        daemonDeps: { env: { ...process.env, SINGULARITY_HOME: home } },
      });
      expect(humanCode).toBe(1);
      expect(humanIo.getStdout()).toContain('offline');
    } finally {
      await mock.close();
    }
  });

  it('open fails when offline and opens /#code=... (or fallback /) when online', async () => {
    const home = makeTempDir();
    fs.writeFileSync(path.join(home, 'daemon.token'), 'open-token-abc\n', 'utf8');
    const mock = await startMockDaemonServer(false);
    const openedArgs: string[][] = [];

    const spawnOpener: SpawnImpl = (cmd, args) => {
      openedArgs.push([cmd, ...args]);
      return new FakeChildProcess();
    };

    try {
      const offlineIo = makeIo();
      const offlineCode = await runCli(['open', '--port', String(mock.port)], {
        ...offlineIo,
        daemonDeps: {
          env: { ...process.env, SINGULARITY_HOME: home },
          spawnImpl: spawnOpener,
        },
      });
      expect(offlineCode).toBe(1);
      expect(offlineIo.getStderr().trim()).toBe('Run "singularity start" first');

      mock.online = true;
      const onlineIo = makeIo();
      const onlineCode = await runCli(['open', '--port', String(mock.port)], {
        ...onlineIo,
        daemonDeps: {
          env: { ...process.env, SINGULARITY_HOME: home },
          spawnImpl: spawnOpener,
          platform: 'darwin',
        },
      });
      expect(onlineCode).toBe(0);
      expect(mock.lastBootstrapAuth).toBe('Bearer open-token-abc');
      expect(openedArgs[0]).toEqual(['open', `http://127.0.0.1:${mock.port}/#code=boot-code-777`]);

      // Fallback when bootstrap-code returns non-200
      mock.bootstrapCodeResponse = { status: 404 };
      const fallbackIo = makeIo();
      const fallbackCode = await runCli(['open', '--port', String(mock.port)], {
        ...fallbackIo,
        daemonDeps: {
          env: { ...process.env, SINGULARITY_HOME: home },
          spawnImpl: spawnOpener,
          platform: 'linux',
        },
      });
      expect(fallbackCode).toBe(0);
      expect(openedArgs[1]).toEqual(['xdg-open', `http://127.0.0.1:${mock.port}/`]);
    } finally {
      await mock.close();
    }
  });

  it('mcp-config prints claude, cursor, codex TOML, and redacted/raw http snippets', async () => {
    const home = makeTempDir();
    fs.writeFileSync(path.join(home, 'daemon.token'), 'raw-secret-token-999\n', 'utf8');

    const claudeIo = makeIo();
    expect(
      await runCli(['mcp-config'], {
        ...claudeIo,
        daemonDeps: { env: { ...process.env, SINGULARITY_HOME: home } },
      }),
    ).toBe(0);
    expect(JSON.parse(claudeIo.getStdout())).toEqual({
      mcpServers: {
        singularity: {
          command: 'singularity',
          args: ['stdio'],
        },
      },
    });

    const cursorIo = makeIo();
    expect(
      await runCli(['mcp-config', '--format', 'cursor'], {
        ...cursorIo,
        daemonDeps: { env: { ...process.env, SINGULARITY_HOME: home } },
      }),
    ).toBe(0);
    expect(JSON.parse(cursorIo.getStdout())).toEqual({
      mcpServers: {
        singularity: {
          command: 'singularity',
          args: ['stdio'],
        },
      },
    });

    const codexIo = makeIo();
    expect(
      await runCli(['mcp-config', '--format', 'codex'], {
        ...codexIo,
        daemonDeps: { env: { ...process.env, SINGULARITY_HOME: home } },
      }),
    ).toBe(0);
    expect(codexIo.getStdout()).toContain('[mcp_servers.singularity]');
    expect(codexIo.getStdout()).toContain('command = "singularity"');
    expect(codexIo.getStdout()).toContain('args = ["stdio"]');

    const httpRedactedIo = makeIo();
    expect(
      await runCli(['mcp-config', '--format', 'http', '--port', '43123'], {
        ...httpRedactedIo,
        daemonDeps: { env: { ...process.env, SINGULARITY_HOME: home } },
      }),
    ).toBe(0);
    expect(httpRedactedIo.getStdout()).not.toContain('raw-secret-token-999');
    expect(JSON.parse(httpRedactedIo.getStdout())).toEqual({
      mcpServers: {
        singularity: {
          type: 'http',
          url: 'http://127.0.0.1:43123/mcp',
          headers: {
            Authorization: 'Bearer <YOUR_SINGULARITY_DAEMON_TOKEN>',
          },
        },
      },
    });

    const httpTokenIo = makeIo();
    expect(
      await runCli(['mcp-config', '--format', 'http', '--port', '43123', '--include-token'], {
        ...httpTokenIo,
        daemonDeps: { env: { ...process.env, SINGULARITY_HOME: home } },
      }),
    ).toBe(0);
    expect(JSON.parse(httpTokenIo.getStdout())).toEqual({
      mcpServers: {
        singularity: {
          type: 'http',
          url: 'http://127.0.0.1:43123/mcp',
          headers: {
            Authorization: 'Bearer raw-secret-token-999',
          },
        },
      },
    });

    const badFormatIo = makeIo();
    expect(
      await runCli(['mcp-config', '--format', 'yaml'], {
        ...badFormatIo,
        daemonDeps: { env: { ...process.env, SINGULARITY_HOME: home } },
      }),
    ).toBe(1);
    expect(badFormatIo.getStderr()).toContain('Unsupported --format');
  });

  it('logs tails daemon.log, handles missing log file, and follows appended output until aborted', async () => {
    const home = makeTempDir();

    // Missing log file
    const missingIo = makeIo();
    expect(
      await runCli(['logs'], {
        ...missingIo,
        daemonDeps: { env: { ...process.env, SINGULARITY_HOME: home } },
      }),
    ).toBe(0);
    expect(missingIo.getStdout()).toContain('No daemon log file found');

    // Tail last N lines
    const logPath = path.join(home, 'logs', 'daemon.log');
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.writeFileSync(logPath, 'line1\nline2\nline3\nline4\n', 'utf8');

    const tailIo = makeIo();
    expect(
      await runCli(['logs', '-n', '2'], {
        ...tailIo,
        daemonDeps: { env: { ...process.env, SINGULARITY_HOME: home } },
      }),
    ).toBe(0);
    expect(tailIo.getStdout()).toBe('line3\nline4\n');

    // Follow appended bytes
    const followIo = makeIo();
    const controller = new AbortController();
    const followPromise = runCli(['logs', '-n', '1', '-f'], {
      ...followIo,
      logFollowSignal: controller.signal,
      daemonDeps: {
        env: { ...process.env, SINGULARITY_HOME: home },
        logFollowPollIntervalMs: 10,
      },
    });

    setTimeout(() => {
      fs.appendFileSync(logPath, 'line5\n', 'utf8');
    }, 20);

    const deadline = Date.now() + 2_000;
    while (!followIo.getStdout().includes('line5\n') && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    controller.abort();

    expect(await followPromise).toBe(0);
    expect(followIo.getStdout()).toBe('line4\nline5\n');
  });

  it('distinguishes HTTP 401/403 token mismatch from offline across probeDaemonHealth, start, serve, stop, restart, open, and status without spawning a duplicate daemon', async () => {
    const home = makeTempDir();
    const entryDir = makeTempDir('singularity-daemon-auth-');
    const fakeEntry = path.join(entryDir, 'index.js');
    fs.writeFileSync(fakeEntry, '// fake daemon entry\n', 'utf8');

    const mock = await startMockDaemonServer(true);
    mock.healthStatusOverride = 401;
    const spawnImpl = vi.fn<SpawnImpl>();
    const url = `http://127.0.0.1:${mock.port}`;
    const expectedMessage = `A Singularity daemon is already running at ${url}, but local authentication failed (HTTP 401). Check ~/.singularity/daemon.token or SINGULARITY_HOME.`;

    try {
      // 1. probeDaemonHealth distinguishes 401/403 from offline
      const probe401 = await probeDaemonHealth({ url, singularityHome: home });
      expect(probe401).toEqual({
        online: false,
        authMismatch: true,
        status: 401,
        error: expectedMessage,
      });

      mock.healthStatusOverride = 403;
      const probe403 = await probeDaemonHealth({ url, singularityHome: home });
      expect(probe403).toEqual({
        online: false,
        authMismatch: true,
        status: 403,
        error: `A Singularity daemon is already running at ${url}, but local authentication failed (HTTP 403). Check ~/.singularity/daemon.token or SINGULARITY_HOME.`,
      });

      // Reset to 401 for CLI commands
      mock.healthStatusOverride = 401;
      const daemonDeps = {
        env: { ...process.env, SINGULARITY_HOME: home, SINGULARITY_DAEMON_ENTRY: fakeEntry },
        spawnImpl,
      };

      // 2. start fails with auth mismatch and NEVER spawns
      const startIo = makeIo();
      const startCode = await runCli(['start', '--port', String(mock.port)], {
        ...startIo,
        daemonDeps,
      });
      expect(startCode).toBe(1);
      expect(startIo.getStderr().trim()).toBe(expectedMessage);
      expect(spawnImpl).not.toHaveBeenCalled();

      // 3. serve fails with auth mismatch and NEVER spawns
      const serveIo = makeIo();
      const serveCode = await runCli(['serve', '--port', String(mock.port)], {
        ...serveIo,
        daemonDeps,
      });
      expect(serveCode).toBe(1);
      expect(serveIo.getStderr().trim()).toBe(expectedMessage);
      expect(spawnImpl).not.toHaveBeenCalled();

      // 4. stop fails with auth mismatch (does not misreport offline)
      const stopIo = makeIo();
      const stopCode = await runCli(['stop', '--port', String(mock.port)], {
        ...stopIo,
        daemonDeps,
      });
      expect(stopCode).toBe(1);
      expect(stopIo.getStderr().trim()).toBe(expectedMessage);
      expect(stopIo.getStdout()).toBe('');

      // 5. restart fails with auth mismatch and NEVER spawns
      const restartIo = makeIo();
      const restartCode = await runCli(['restart', '--port', String(mock.port)], {
        ...restartIo,
        daemonDeps,
      });
      expect(restartCode).toBe(1);
      expect(restartIo.getStderr().trim()).toBe(expectedMessage);
      expect(spawnImpl).not.toHaveBeenCalled();

      // 6. open fails with auth mismatch (does not misreport offline and never spawns browser)
      const openIo = makeIo();
      const openCode = await runCli(['open', '--port', String(mock.port)], {
        ...openIo,
        daemonDeps,
      });
      expect(openCode).toBe(1);
      expect(openIo.getStderr().trim()).toBe(expectedMessage);
      expect(spawnImpl).not.toHaveBeenCalled();

      // 7. status (human + --json) fails with auth mismatch
      const statusHumanIo = makeIo();
      const statusHumanCode = await runCli(['status', '--port', String(mock.port)], {
        ...statusHumanIo,
        daemonDeps,
      });
      expect(statusHumanCode).toBe(1);
      expect(statusHumanIo.getStderr().trim()).toBe(expectedMessage);
      expect(statusHumanIo.getStdout()).not.toContain('offline');

      const statusJsonIo = makeIo();
      const statusJsonCode = await runCli(['status', '--port', String(mock.port), '--json'], {
        ...statusJsonIo,
        daemonDeps,
      });
      expect(statusJsonCode).toBe(1);
      expect(JSON.parse(statusJsonIo.getStdout())).toEqual({
        online: false,
        authMismatch: true,
        status: 401,
        url,
        mcpUrl: `${url}/mcp`,
        error: expectedMessage,
      });

      // 8. Verify non-auth failure still reports authMismatch: false
      mock.healthStatusOverride = null;
      mock.online = false;
      const probeOffline = await probeDaemonHealth({ url, singularityHome: home });
      expect(probeOffline).toMatchObject({
        online: false,
        authMismatch: false,
      });
    } finally {
      await mock.close();
    }
  });
});
