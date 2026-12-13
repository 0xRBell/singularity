import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  JsonRpcLocalError,
  JsonRpcRemoteError,
  JsonRpcStdioTransport,
} from '../jsonrpc.js';
import { JSON_RPC_ERROR_CODES } from '../protocol.js';

function createPair() {
  const clientToServer = new PassThrough();
  const serverToClient = new PassThrough();
  const diagnostics: string[] = [];

  const transport = new JsonRpcStdioTransport({
    stdin: clientToServer,
    stdout: serverToClient,
    onDiagnostic: (line) => diagnostics.push(line),
  });

  const sentLines: string[] = [];
  clientToServer.on('data', (chunk: Buffer | string) => {
    const lines = chunk.toString().split('\n').filter(Boolean);
    sentLines.push(...lines);
  });

  return {
    transport,
    clientToServer,
    serverToClient,
    sentLines,
    diagnostics,
  };
}

describe('JsonRpcStdioTransport', () => {
  it('handles outgoing requests, remote errors, notifications, and diagnostics', async () => {
    const { transport, serverToClient, sentLines, diagnostics } = createPair();
    const notifications: Array<{ method: string; params: unknown }> = [];
    transport.onNotification((method, params) => {
      notifications.push({ method, params });
    });

    const p1 = transport.request<{ ok: boolean }>('ping', { v: 1 });
    await new Promise((r) => setTimeout(r, 10));
    const req1 = JSON.parse(sentLines[0]!);
    expect(req1).toEqual({ jsonrpc: '2.0', id: 1, method: 'ping', params: { v: 1 } });

    serverToClient.write('not json noise\n');
    serverToClient.write(
      `${JSON.stringify({ jsonrpc: '2.0', method: 'log', params: { msg: 'hi' } })}\n`,
    );
    serverToClient.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } })}\n`,
    );

    await expect(p1).resolves.toEqual({ ok: true });
    expect(diagnostics).toEqual(['not json noise']);
    expect(notifications).toEqual([{ method: 'log', params: { msg: 'hi' } }]);

    const p2 = transport.request('fail');
    await new Promise((r) => setTimeout(r, 10));
    serverToClient.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        error: { code: -32001, message: 'auth_required', data: { hint: 'login' } },
      })}\n`,
    );

    await expect(p2).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof JsonRpcRemoteError &&
        err.code === -32001 &&
        err.message === 'auth_required' &&
        (err.data as { hint?: string })?.hint === 'login'
      );
    });

    transport.close();
    expect(transport.isClosed).toBe(true);
  });

  it('preserves JsonRpcLocalError codes for incoming requests', async () => {
    const { transport, serverToClient, sentLines } = createPair();

    transport.onRequest(async (method) => {
      if (method === 'bad_params') {
        throw new JsonRpcLocalError(JSON_RPC_ERROR_CODES.INVALID_PARAMS, 'missing foo');
      }
      if (method === 'ok') {
        return { value: 42 };
      }
      throw new JsonRpcLocalError(JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND, `nope: ${method}`);
    });

    serverToClient.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 'a', method: 'ok' })}\n`,
    );
    serverToClient.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 'b', method: 'bad_params' })}\n`,
    );
    serverToClient.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 'c', method: 'missing' })}\n`,
    );

    await new Promise((r) => setTimeout(r, 25));
    const responses = sentLines.map((l) => JSON.parse(l));
    expect(responses).toEqual([
      { jsonrpc: '2.0', id: 'a', result: { value: 42 } },
      { jsonrpc: '2.0', id: 'b', error: { code: -32602, message: 'missing foo' } },
      { jsonrpc: '2.0', id: 'c', error: { code: -32601, message: 'nope: missing' } },
    ]);

    transport.close();
  });

  it('rejects requests on timeout, abort, and transport close with reason', async () => {
    const { transport } = createPair();

    await expect(
      transport.request('slow', undefined, { timeoutMs: 25 }),
    ).rejects.toThrow(/timed out/);

    const ac = new AbortController();
    const abortedReq = transport.request('abortable', undefined, { signal: ac.signal });
    ac.abort();
    await expect(abortedReq).rejects.toThrow(/aborted/);

    const pending = transport.request('will_close');
    transport.close('child exited 17');
    await expect(pending).rejects.toThrow(/child exited 17/);
    await expect(transport.request('after_close')).rejects.toThrow(/child exited 17/);
  });
});
