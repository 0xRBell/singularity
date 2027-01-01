import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SpawnImpl } from './daemon-control.js';
import { resolveStdioTarget, runCli } from './index.js';
import {
  assertStdioDaemonTokenTarget,
  formatNonLoopbackDaemonTokenError,
  runStdioBridge,
} from './stdio-bridge.js';

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'singularity-cli-stdio-'));
  tempDirs.push(dir);
  return dir;
}

function makeIoStreams(
  lines: string[],
  endStdin = true,
): {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  getStdout: () => string;
  getStderr: () => string;
  getOutputMessages: () => Array<Record<string, unknown>>;
} {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const outChunks: Buffer[] = [];
  const errChunks: Buffer[] = [];
  stdout.on('data', (chunk: Buffer) => outChunks.push(chunk));
  stderr.on('data', (chunk: Buffer) => errChunks.push(chunk));

  for (const line of lines) {
    stdin.write(`${line}\n`);
  }
  if (endStdin) {
    stdin.end();
  }

  return {
    stdin,
    stdout,
    stderr,
    getStdout: () => Buffer.concat(outChunks).toString('utf8'),
    getStderr: () => Buffer.concat(errChunks).toString('utf8'),
    getOutputMessages: () => {
      const raw = Buffer.concat(outChunks).toString('utf8').trim();
      if (!raw) return [];
      return raw.split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    },
  };
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3_000,
  intervalMs = 10,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('stdio-bridge', () => {
  it('attaches daemon.token Bearer header and persists Mcp-Session-Id across JSON and SSE responses', async () => {
    const home = makeTempHome();
    fs.writeFileSync(path.join(home, 'daemon.token'), 'secret-daemon-token-123\n', 'utf8');

    const observedPostHeaders: Array<{ auth?: string; sessionId?: string }> = [];
    const deletedSessions: Array<string | undefined> = [];
    let getRequests = 0;

    const server = http.createServer((req, res) => {
      if (req.method === 'GET') {
        getRequests += 1;
        res.writeHead(405, { Allow: 'POST, DELETE' });
        res.end();
        return;
      }

      if (req.method === 'DELETE') {
        deletedSessions.push(req.headers['mcp-session-id'] as string | undefined);
        res.writeHead(204);
        res.end();
        return;
      }

      observedPostHeaders.push({
        auth: req.headers.authorization,
        sessionId: req.headers['mcp-session-id'] as string | undefined,
      });

      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          id?: unknown;
          method?: string;
        };

        if (body.method === 'initialize') {
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Mcp-Session-Id': 'sess-abc-123',
          });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { protocolVersion: '2025-03-26' },
            }),
          );
          return;
        }

        if (body.method === 'notifications/initialized') {
          res.writeHead(202, { 'Mcp-Session-Id': 'sess-abc-123' });
          res.end();
          return;
        }

        if (body.method === 'tools/call') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Mcp-Session-Id': 'sess-abc-123',
          });
          res.write(': keepalive comment\n\n');
          res.write(
            'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":50}}\n\n',
          );
          res.write('data: {"jsonrpc":"2.0",\n');
          res.write('data: "id":2,"result":{"ok":true}}\n\n');
          res.end();
          return;
        }

        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected TCP address');
    }

    try {
      const io = makeIoStreams([
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call' }),
      ]);

      await runStdioBridge({
        mcpUrl: `http://127.0.0.1:${address.port}/mcp`,
        singularityHome: home,
        autoStart: false,
        stdin: io.stdin,
        stdout: io.stdout,
      });

      expect(observedPostHeaders).toEqual([
        { auth: 'Bearer secret-daemon-token-123', sessionId: undefined },
        { auth: 'Bearer secret-daemon-token-123', sessionId: 'sess-abc-123' },
        { auth: 'Bearer secret-daemon-token-123', sessionId: 'sess-abc-123' },
      ]);
      // 405 from GET must stop retrying SSE for the same session
      expect(getRequests).toBeLessThanOrEqual(1);
      expect(deletedSessions).toEqual(['sess-abc-123']);

      expect(io.getOutputMessages()).toEqual([
        { jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26' } },
        { jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 50 } },
        { jsonrpc: '2.0', id: 2, result: { ok: true } },
      ]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('dispatches stdin requests concurrently without head-of-line blocking', async () => {
    const home = makeTempHome();
    let releaseSlowRequest!: () => void;
    let slowRequestReceived = false;

    const server = http.createServer((req, res) => {
      if (req.method === 'GET') {
        res.writeHead(405);
        res.end();
        return;
      }
      if (req.method === 'DELETE') {
        res.writeHead(204);
        res.end();
        return;
      }

      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          id?: number;
          method?: string;
        };

        if (body.method === 'slow_call') {
          slowRequestReceived = true;
          releaseSlowRequest = () => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { kind: 'slow' } }));
          };
          return;
        }

        if (body.method === 'fast_cancel') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { kind: 'fast' } }));
          return;
        }

        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected TCP address');
    }

    try {
      const io = makeIoStreams([], false);
      const bridgePromise = runStdioBridge({
        mcpUrl: `http://127.0.0.1:${address.port}/mcp`,
        singularityHome: home,
        autoStart: false,
        stdin: io.stdin,
        stdout: io.stdout,
      });

      io.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'slow_call' })}\n`);
      await waitForCondition(() => slowRequestReceived);

      io.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'fast_cancel' })}\n`);

      // Fast POST #2 must arrive on stdout BEFORE slow POST #1 is released
      await waitForCondition(() => io.getOutputMessages().length === 1);
      expect(io.getOutputMessages()).toEqual([{ jsonrpc: '2.0', id: 2, result: { kind: 'fast' } }]);

      // Now release slow POST #1 and close stdin
      releaseSlowRequest();
      io.stdin.end();
      await bridgePromise;

      expect(io.getOutputMessages()).toEqual([
        { jsonrpc: '2.0', id: 2, result: { kind: 'fast' } },
        { jsonrpc: '2.0', id: 1, result: { kind: 'slow' } },
      ]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('forwards unsolicited GET /mcp SSE push notifications in real time, reconnects on drop, and aborts SSE + sends DELETE /mcp on stdin close', async () => {
    const home = makeTempHome();
    fs.writeFileSync(path.join(home, 'daemon.token'), 'sse-token-456\n', 'utf8');

    const getHeaders: Array<{ accept?: string; auth?: string; sessionId?: string }> = [];
    const deleteHeaders: Array<{ auth?: string; sessionId?: string }> = [];
    const openSseResponses: http.ServerResponse[] = [];
    let sseAbortedCount = 0;

    const server = http.createServer((req, res) => {
      if (req.method === 'GET') {
        getHeaders.push({
          accept: req.headers.accept,
          auth: req.headers.authorization,
          sessionId: req.headers['mcp-session-id'] as string | undefined,
        });
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(': connected\n\n');
        openSseResponses.push(res);
        req.on('close', () => {
          if (!res.writableEnded) {
            sseAbortedCount += 1;
          }
        });
        return;
      }

      if (req.method === 'DELETE') {
        deleteHeaders.push({
          auth: req.headers.authorization,
          sessionId: req.headers['mcp-session-id'] as string | undefined,
        });
        res.writeHead(200);
        res.end();
        return;
      }

      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          id?: unknown;
          method?: string;
        };
        if (body.method === 'initialize') {
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Mcp-Session-Id': 'sess-sse-999',
          });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { protocolVersion: '2025-03-26' },
            }),
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected TCP address');
    }

    try {
      const io = makeIoStreams([], false);
      const bridgePromise = runStdioBridge({
        mcpUrl: `http://127.0.0.1:${address.port}/mcp`,
        singularityHome: home,
        autoStart: false,
        stdin: io.stdin,
        stdout: io.stdout,
        sseReconnectInitialDelayMs: 20,
        sseReconnectMaxDelayMs: 40,
      });

      io.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' })}\n`);

      // Wait for initialize response and background GET /mcp connection
      await waitForCondition(() => openSseResponses.length === 1);
      expect(getHeaders[0]).toEqual({
        accept: 'text/event-stream',
        auth: 'Bearer sse-token-456',
        sessionId: 'sess-sse-999',
      });

      // Push unsolicited notifications/resources/updated over GET /mcp SSE stream
      openSseResponses[0]!.write(
        'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/resources/updated","params":{"uri":"singularity://runs/run_1"}}\n\n',
      );

      await waitForCondition(() => io.getOutputMessages().length === 2);
      expect(io.getOutputMessages()[1]).toEqual({
        jsonrpc: '2.0',
        method: 'notifications/resources/updated',
        params: { uri: 'singularity://runs/run_1' },
      });

      // Simulate unexpected SSE stream drop; bridge should reconnect and receive another push
      openSseResponses[0]!.end();
      await waitForCondition(() => openSseResponses.length === 2);
      openSseResponses[1]!.write(
        'data: {"jsonrpc":"2.0","method":"notifications/message","params":{"logger":"io.modelcontextprotocol/tasks","data":{"run_id":"run_1"}}}\n\n',
      );
      await waitForCondition(() => io.getOutputMessages().length === 3);
      expect(io.getOutputMessages()[2]).toEqual({
        jsonrpc: '2.0',
        method: 'notifications/message',
        params: { logger: 'io.modelcontextprotocol/tasks', data: { run_id: 'run_1' } },
      });

      // Closing stdin must abort the open GET /mcp stream, send DELETE /mcp, and exit promptly
      io.stdin.end();
      await bridgePromise;

      await waitForCondition(() => sseAbortedCount >= 1);
      expect(deleteHeaders).toEqual([
        {
          auth: 'Bearer sse-token-456',
          sessionId: 'sess-sse-999',
        },
      ]);
    } finally {
      for (const res of openSseResponses) {
        if (!res.writableEnded) {
          res.end();
        }
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('aborts in-flight POSTs and SSE immediately on AbortSignal and sends best-effort DELETE /mcp', async () => {
    const home = makeTempHome();
    let sseOpen = false;
    let slowPostStarted = false;
    let slowPostAborted = false;
    const deletedSessions: Array<string | undefined> = [];
    const openResponses: http.ServerResponse[] = [];

    const server = http.createServer((req, res) => {
      if (req.method === 'GET') {
        sseOpen = true;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(': open\n\n');
        openResponses.push(res);
        return;
      }

      if (req.method === 'DELETE') {
        deletedSessions.push(req.headers['mcp-session-id'] as string | undefined);
        res.writeHead(204);
        res.end();
        return;
      }

      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          id?: unknown;
          method?: string;
        };
        if (body.method === 'initialize') {
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Mcp-Session-Id': 'sess-abort-1',
          });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }));
          return;
        }
        if (body.method === 'hang_forever') {
          slowPostStarted = true;
          openResponses.push(res);
          req.on('close', () => {
            if (!res.writableEnded) {
              slowPostAborted = true;
            }
          });
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected TCP address');
    }

    try {
      const io = makeIoStreams([], false);
      const controller = new AbortController();
      const bridgePromise = runStdioBridge({
        mcpUrl: `http://127.0.0.1:${address.port}/mcp`,
        singularityHome: home,
        autoStart: false,
        stdin: io.stdin,
        stdout: io.stdout,
        signal: controller.signal,
      });

      io.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' })}\n`);
      await waitForCondition(() => sseOpen && io.getOutputMessages().length === 1);

      io.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'hang_forever' })}\n`);
      await waitForCondition(() => slowPostStarted);

      controller.abort();
      await bridgePromise;

      await waitForCondition(() => slowPostAborted);
      expect(deletedSessions).toEqual(['sess-abort-1']);
      // Should not emit spurious JSON-RPC error for aborted in-flight request on shutdown
      expect(io.getOutputMessages()).toEqual([{ jsonrpc: '2.0', id: 1, result: {} }]);
    } finally {
      for (const res of openResponses) {
        if (!res.writableEnded) {
          res.end();
        }
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('recovers cleanly from stale-session HTTP 404 by clearing sessionId and omitting stale header on subsequent initialize', async () => {
    const home = makeTempHome();
    let activeSession = 'sess-stale-1';
    const observedPostCalls: Array<{ method?: string; sessionId?: string }> = [];
    const sseResponses: http.ServerResponse[] = [];
    let staleSseClosed = false;

    const server = http.createServer((req, res) => {
      if (req.method === 'GET') {
        const sid = req.headers['mcp-session-id'] as string | undefined;
        if (sid !== activeSession) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(': open\n\n');
        sseResponses.push(res);
        if (sid === 'sess-stale-1') {
          req.on('close', () => {
            staleSseClosed = true;
          });
        }
        return;
      }

      if (req.method === 'DELETE') {
        res.writeHead(204);
        res.end();
        return;
      }

      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          id?: unknown;
          method?: string;
        };
        const sid = req.headers['mcp-session-id'] as string | undefined;
        observedPostCalls.push({ method: body.method, sessionId: sid });

        if (body.method === 'initialize') {
          // Must never receive stale Mcp-Session-Id on re-initialize
          if (sid) {
            res.writeHead(400);
            res.end('Unexpected Mcp-Session-Id on initialize');
            return;
          }
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Mcp-Session-Id': activeSession,
          });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { session: activeSession },
            }),
          );
          return;
        }

        if (sid !== activeSession) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Session not found' }));
          return;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { session: sid } }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected TCP address');
    }

    try {
      const io = makeIoStreams([], false);
      const bridgePromise = runStdioBridge({
        mcpUrl: `http://127.0.0.1:${address.port}/mcp`,
        singularityHome: home,
        autoStart: false,
        stdin: io.stdin,
        stdout: io.stdout,
      });

      // 1. Initial session established
      io.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' })}\n`);
      await waitForCondition(
        () => io.getOutputMessages().length === 1 && sseResponses.length === 1,
      );

      // 2. Server expires sess-stale-1 -> tools/list gets 404 -> bridge clears sessionId & stops SSE
      activeSession = 'sess-fresh-2';
      io.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
      await waitForCondition(() => io.getOutputMessages().length === 2);
      await waitForCondition(() => staleSseClosed);

      const errMsg = io.getOutputMessages()[1] as {
        id: number;
        error: { code: number; message: string };
      };
      expect(errMsg.id).toBe(2);
      expect(errMsg.error.code).toBe(-32001);
      expect(errMsg.error.message).toContain('HTTP 404');

      // 3. Re-initialize omits stale Mcp-Session-Id and establishes sess-fresh-2
      io.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'initialize' })}\n`);
      await waitForCondition(() => io.getOutputMessages().length === 3);

      // 4. Subsequent request uses sess-fresh-2 cleanly
      io.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list' })}\n`);
      await waitForCondition(() => io.getOutputMessages().length === 4);

      io.stdin.end();
      await bridgePromise;

      expect(observedPostCalls).toEqual([
        { method: 'initialize', sessionId: undefined },
        { method: 'tools/list', sessionId: 'sess-stale-1' },
        { method: 'initialize', sessionId: undefined },
        { method: 'tools/list', sessionId: 'sess-fresh-2' },
      ]);

      expect(io.getOutputMessages()[2]).toEqual({
        jsonrpc: '2.0',
        id: 3,
        result: { session: 'sess-fresh-2' },
      });
      expect(io.getOutputMessages()[3]).toEqual({
        jsonrpc: '2.0',
        id: 4,
        result: { session: 'sess-fresh-2' },
      });
    } finally {
      for (const res of sseResponses) {
        if (!res.writableEnded) {
          res.end();
        }
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('auto-starts daemon when offline and re-reads newly created daemon.token', async () => {
    const home = makeTempHome();
    const tokenPath = path.join(home, 'daemon.token');
    const seenAuthHeaders: Array<string | null> = [];

    const ensureRunning = vi.fn(async () => {
      // Simulate daemon generating daemon.token on first boot
      fs.writeFileSync(tokenPath, 'fresh-boot-token-xyz\n', 'utf8');
    });

    const fetchMock: typeof fetch = async (_input, init) => {
      const headers = new Headers(init?.headers);
      seenAuthHeaders.push(headers.get('authorization'));
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 10, result: { booted: true } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const io = makeIoStreams([JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'ping' })]);

    const exitCode = await runCli(['stdio', '--port', '43111'], {
      stdin: io.stdin,
      stdout: io.stdout,
      stderr: io.stderr,
      ensureRunning,
      daemonDeps: {
        env: { ...process.env, SINGULARITY_HOME: home },
        fetchImpl: fetchMock,
      },
    });

    expect(exitCode).toBe(0);
    expect(ensureRunning).toHaveBeenCalledTimes(1);
    expect(seenAuthHeaders).toEqual(['Bearer fresh-boot-token-xyz']);
    expect(JSON.parse(io.getStdout().trim())).toEqual({
      jsonrpc: '2.0',
      id: 10,
      result: { booted: true },
    });
  });

  it('emits JSON-RPC -32001 with auth mismatch message and never spawns duplicate daemon when health returns 401 during stdio auto-start', async () => {
    const home = makeTempHome();
    const spawnImpl = vi.fn<SpawnImpl>();
    const fetchMock: typeof fetch = async () =>
      new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });

    const io = makeIoStreams([
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    ]);

    const exitCode = await runCli(['stdio', '--port', '43199'], {
      stdin: io.stdin,
      stdout: io.stdout,
      stderr: io.stderr,
      daemonDeps: {
        env: { ...process.env, SINGULARITY_HOME: home },
        fetchImpl: fetchMock,
        spawnImpl,
      },
    });

    expect(exitCode).toBe(0);
    expect(spawnImpl).not.toHaveBeenCalled();
    expect(io.getOutputMessages()).toEqual([
      {
        jsonrpc: '2.0',
        id: 1,
        error: {
          code: -32001,
          message:
            'A Singularity daemon is already running at http://127.0.0.1:43199, but local authentication failed (HTTP 401). Check ~/.singularity/daemon.token or SINGULARITY_HOME.',
        },
      },
    ]);
  });

  it('emits JSON-RPC -32001 for requests with non-null id on HTTP 500 or unreachable daemon, and ignores notifications', async () => {
    const home = makeTempHome();

    const fetch500: typeof fetch = async () =>
      new Response('internal error', {
        status: 500,
        headers: { 'Content-Type': 'text/plain' },
      });

    const io500 = makeIoStreams([
      JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'tools/list' }),
      JSON.stringify({ jsonrpc: '2.0', id: null, method: 'notifications/ping' }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 'req-2', method: 'tools/call' }),
    ]);

    const code1 = await runCli(['stdio', '--no-autostart'], {
      stdin: io500.stdin,
      stdout: io500.stdout,
      stderr: io500.stderr,
      daemonDeps: {
        env: { ...process.env, SINGULARITY_HOME: home },
        fetchImpl: fetch500,
      },
    });

    expect(code1).toBe(0);
    const parsedErrors = io500.getOutputMessages() as Array<{
      jsonrpc: string;
      id: unknown;
      error: { code: number; message: string };
    }>;

    expect(parsedErrors).toHaveLength(2);
    const byId = new Map(parsedErrors.map((entry) => [entry.id, entry]));
    expect(byId.get(0)?.error.code).toBe(-32001);
    expect(byId.get(0)?.error.message).toContain('HTTP 500');
    expect(byId.get('req-2')?.error.code).toBe(-32001);

    // Also verify failed auto-start emits -32001 for requests and nothing for notifications
    const ensureFail = vi.fn(async () => {
      throw new Error('daemon failed to boot');
    });
    const ioFail = makeIoStreams([
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    ]);

    const code2 = await runCli(['stdio'], {
      stdin: ioFail.stdin,
      stdout: ioFail.stdout,
      stderr: ioFail.stderr,
      ensureRunning: ensureFail,
      daemonDeps: {
        env: { ...process.env, SINGULARITY_HOME: home },
      },
    });

    expect(code2).toBe(0);
    expect(ensureFail).toHaveBeenCalledTimes(1);
    expect(ioFail.getOutputMessages()).toEqual([
      {
        jsonrpc: '2.0',
        id: 1,
        error: { code: -32001, message: 'daemon failed to boot' },
      },
    ]);
  });

  it('allows daemon.token on loopback hosts 127.0.0.1, localhost, and ::1', async () => {
    const home = makeTempHome();
    fs.writeFileSync(path.join(home, 'daemon.token'), 'loopback-token\n', 'utf8');

    for (const url of [
      'http://127.0.0.1:43111/mcp',
      'http://localhost:43111/mcp',
      'http://[::1]:43111/mcp',
    ]) {
      expect(() => assertStdioDaemonTokenTarget(url)).not.toThrow();

      const seenAuthHeaders: Array<string | null> = [];
      const fetchMock: typeof fetch = async (_input, init) => {
        const headers = new Headers(init?.headers);
        seenAuthHeaders.push(headers.get('authorization'));
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      };

      const io = makeIoStreams([JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })]);
      const exitCode = await runCli(['stdio', '--url', url, '--no-autostart'], {
        stdin: io.stdin,
        stdout: io.stdout,
        stderr: io.stderr,
        daemonDeps: {
          env: { ...process.env, SINGULARITY_HOME: home },
          fetchImpl: fetchMock,
        },
      });

      expect(exitCode).toBe(0);
      expect(seenAuthHeaders).toEqual(['Bearer loopback-token']);
      expect(JSON.parse(io.getStdout().trim())).toEqual({
        jsonrpc: '2.0',
        id: 1,
        result: { ok: true },
      });
    }
  });

  it('refuses to attach daemon.token to a non-loopback --url by default', async () => {
    const home = makeTempHome();
    fs.writeFileSync(path.join(home, 'daemon.token'), 'secret-should-not-leave\n', 'utf8');
    const ensureRunning = vi.fn(async () => undefined);
    const fetchMock = vi.fn<typeof fetch>();

    const io = makeIoStreams([JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })]);
    const exitCode = await runCli(['stdio', '--url', 'https://mcp.example.com/mcp'], {
      stdin: io.stdin,
      stdout: io.stdout,
      stderr: io.stderr,
      ensureRunning,
      daemonDeps: {
        env: { ...process.env, SINGULARITY_HOME: home },
        fetchImpl: fetchMock,
      },
    });

    expect(exitCode).toBe(1);
    expect(ensureRunning).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(io.getStderr()).toContain(formatNonLoopbackDaemonTokenError('mcp.example.com'));
    expect(io.getStdout()).toBe('');
  });

  it('refuses to attach daemon.token to a non-loopback --host by default', async () => {
    const home = makeTempHome();
    fs.writeFileSync(path.join(home, 'daemon.token'), 'secret-should-not-leave\n', 'utf8');
    const fetchMock = vi.fn<typeof fetch>();
    const io = makeIoStreams([JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })]);

    const exitCode = await runCli(['stdio', '--host', '192.168.1.20', '--port', '43111'], {
      stdin: io.stdin,
      stdout: io.stdout,
      stderr: io.stderr,
      daemonDeps: {
        env: { ...process.env, SINGULARITY_HOME: home },
        fetchImpl: fetchMock,
      },
    });

    expect(exitCode).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(io.getStderr()).toContain(formatNonLoopbackDaemonTokenError('192.168.1.20'));
  });

  it('runStdioBridge refuses a non-loopback MCP URL unless allowNonLoopback is set', async () => {
    const home = makeTempHome();
    fs.writeFileSync(path.join(home, 'daemon.token'), 'secret-should-not-leave\n', 'utf8');
    const fetchMock = vi.fn<typeof fetch>();
    const io = makeIoStreams([JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })]);

    await expect(
      runStdioBridge({
        mcpUrl: 'https://mcp.example.com/mcp',
        singularityHome: home,
        autoStart: false,
        stdin: io.stdin,
        stdout: io.stdout,
        fetchImpl: fetchMock,
      }),
    ).rejects.toThrow(formatNonLoopbackDaemonTokenError('mcp.example.com'));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('attaches daemon.token to a remote host only with explicit --allow-non-loopback opt-in', async () => {
    const home = makeTempHome();
    fs.writeFileSync(path.join(home, 'daemon.token'), 'remote-opt-in-token\n', 'utf8');
    const ensureRunning = vi.fn(async () => undefined);
    const seenAuthHeaders: Array<string | null> = [];
    const fetchMock: typeof fetch = async (_input, init) => {
      const headers = new Headers(init?.headers);
      seenAuthHeaders.push(headers.get('authorization'));
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const io = makeIoStreams([JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })]);
    const exitCode = await runCli(
      ['stdio', '--url', 'https://mcp.example.com/mcp', '--allow-non-loopback'],
      {
        stdin: io.stdin,
        stdout: io.stdout,
        stderr: io.stderr,
        ensureRunning,
        daemonDeps: {
          env: { ...process.env, SINGULARITY_HOME: home },
          fetchImpl: fetchMock,
        },
      },
    );

    expect(exitCode).toBe(0);
    expect(ensureRunning).not.toHaveBeenCalled();
    expect(seenAuthHeaders).toEqual(['Bearer remote-opt-in-token']);
  });

  it('documents the remote daemon.token opt-in on stdio --help', async () => {
    const io = makeIoStreams([]);
    const exitCode = await runCli(['stdio', '--help'], {
      stdin: io.stdin,
      stdout: io.stdout,
      stderr: io.stderr,
    });

    expect(exitCode).toBe(0);
    expect(io.getStdout()).toContain('--allow-non-loopback');
    expect(io.getStdout()).toContain('daemon.token is sent only to loopback hosts');
    expect(io.getStdout()).toContain('127.0.0.1, ::1, localhost');
  });

  it('derives scheme default port (80/443) for loopback --url without explicit port rather than falling back to 43010', async () => {
    const home = makeTempHome();

    const httpTarget = resolveStdioTarget(
      { url: 'http://127.0.0.1/mcp' },
      { env: { ...process.env, SINGULARITY_HOME: home } },
    );
    expect(httpTarget).toMatchObject({
      mcpUrl: 'http://127.0.0.1/mcp',
      autoStartHost: '127.0.0.1',
      autoStartPort: 80,
      canAutoStart: true,
      targetHost: '127.0.0.1',
      isLoopback: true,
    });

    const httpsTarget = resolveStdioTarget(
      { url: 'https://127.0.0.1/mcp' },
      { env: { ...process.env, SINGULARITY_HOME: home } },
    );
    expect(httpsTarget).toMatchObject({
      mcpUrl: 'https://127.0.0.1/mcp',
      autoStartHost: '127.0.0.1',
      autoStartPort: 443,
      canAutoStart: true,
    });

    const explicitPortTarget = resolveStdioTarget(
      { url: 'http://127.0.0.1:43210/mcp' },
      { env: { ...process.env, SINGULARITY_HOME: home } },
    );
    expect(explicitPortTarget).toMatchObject({
      mcpUrl: 'http://127.0.0.1:43210/mcp',
      autoStartHost: '127.0.0.1',
      autoStartPort: 43210,
      canAutoStart: true,
    });

    // End-to-end via runCli: must target port 80 (never probing or spawning on 43010)
    const fetchMock = vi.fn<typeof fetch>();
    const spawnImpl = vi.fn<SpawnImpl>();
    const io = makeIoStreams([JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })]);

    const exitCode = await runCli(['stdio', '--url', 'http://127.0.0.1/mcp'], {
      stdin: io.stdin,
      stdout: io.stdout,
      stderr: io.stderr,
      daemonDeps: {
        env: { ...process.env, SINGULARITY_HOME: home },
        fetchImpl: fetchMock,
        spawnImpl,
      },
    });

    expect(exitCode).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(spawnImpl).not.toHaveBeenCalled();
    const errors = io.getOutputMessages() as Array<{
      id: number;
      error: { code: number; message: string };
    }>;
    expect(errors).toHaveLength(1);
    expect(errors[0]?.error.code).toBe(-32001);
    expect(errors[0]?.error.message).toContain('"80"');
    expect(errors[0]?.error.message).not.toContain('43010');
  });

});
