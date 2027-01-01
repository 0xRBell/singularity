import readline from 'node:readline';
import { isLoopbackHost, readDaemonToken } from './daemon-control.js';

export interface StdioBridgeOptions {
  mcpUrl: string;
  singularityHome: string;
  autoStart: boolean;
  allowNonLoopback?: boolean;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  ensureRunning?: () => Promise<void>;
  readToken?: () => string | null;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  sseReconnectInitialDelayMs?: number;
  sseReconnectMaxDelayMs?: number;
  deleteSessionTimeoutMs?: number;
}

export function mcpUrlHostname(mcpUrl: string): string {
  try {
    return new URL(mcpUrl).hostname;
  } catch {
    throw new Error(`Invalid MCP URL "${mcpUrl}".`);
  }
}

export function formatNonLoopbackDaemonTokenError(host: string): string {
  return `Refusing to send daemon.token to non-loopback host "${host}". Pass --allow-non-loopback to opt in to a remote host.`;
}

export function assertStdioDaemonTokenTarget(mcpUrl: string, allowNonLoopback = false): void {
  const host = mcpUrlHostname(mcpUrl);
  if (isLoopbackHost(host) || allowNonLoopback) {
    return;
  }
  throw new Error(formatNonLoopbackDaemonTokenError(host));
}

function daemonTokenForTarget(
  mcpUrl: string,
  token: string | null,
  allowNonLoopback: boolean,
): string | null {
  if (!token) {
    return null;
  }
  if (allowNonLoopback || isLoopbackHost(mcpUrlHostname(mcpUrl))) {
    return token;
  }
  return null;
}

const DEFAULT_SSE_RECONNECT_INITIAL_DELAY_MS = 250;
const DEFAULT_SSE_RECONNECT_MAX_DELAY_MS = 1000;
const DEFAULT_DELETE_SESSION_TIMEOUT_MS = 1000;

function compactJsonLine(payload: string): string {
  const trimmed = payload.trim();
  if (!trimmed.includes('\n')) {
    return trimmed;
  }
  try {
    return JSON.stringify(JSON.parse(trimmed));
  } catch {
    return trimmed.replaceAll(/\r?\n/g, ' ');
  }
}

export function writeJsonLine(stdout: NodeJS.WritableStream, payload: string): void {
  const line = compactJsonLine(payload);
  if (!line) {
    return;
  }
  stdout.write(`${line}\n`);
}

function isInitializeMessage(msg: unknown): boolean {
  return Boolean(
    msg &&
    typeof msg === 'object' &&
    !Array.isArray(msg) &&
    (msg as { method?: unknown }).method === 'initialize',
  );
}

function isInitializeRequest(rawLine: string): boolean {
  try {
    const parsed: unknown = JSON.parse(rawLine);
    if (Array.isArray(parsed)) {
      return parsed.some(isInitializeMessage);
    }
    return isInitializeMessage(parsed);
  } catch {
    return false;
  }
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function closeRemoteSession(
  mcpUrl: string,
  sessionId: string,
  token: string | null,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  allowNonLoopback: boolean,
): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers: Record<string, string> = {
      'Mcp-Session-Id': sessionId,
    };
    const attachableToken = daemonTokenForTarget(mcpUrl, token, allowNonLoopback);
    if (attachableToken) {
      headers.Authorization = `Bearer ${attachableToken}`;
    }
    const res = await fetchImpl(mcpUrl, {
      method: 'DELETE',
      headers,
      signal: controller.signal,
    });
    await res.body?.cancel().catch(() => undefined);
  } catch {
    // Best-effort session cleanup on bridge shutdown
  } finally {
    clearTimeout(timer);
  }
}

export function writeBridgeError(
  stdout: NodeJS.WritableStream,
  rawRequest: string,
  message: string,
): void {
  let id: unknown;
  try {
    const parsed = JSON.parse(rawRequest) as { id?: unknown };
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return;
    }
    id = parsed.id;
  } catch {
    return;
  }

  // Notifications without an ID (omitted or null) do not receive JSON-RPC error responses.
  if (id === undefined || id === null) {
    return;
  }

  const errorPayload = {
    jsonrpc: '2.0',
    id,
    error: {
      code: -32001,
      message,
    },
  };
  writeJsonLine(stdout, JSON.stringify(errorPayload));
}

export async function forwardSseStream(
  body: ReadableStream<Uint8Array> | null,
  stdout: NodeJS.WritableStream,
  signal?: AbortSignal,
): Promise<void> {
  if (!body) return;

  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let dataLines: string[] = [];

  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };

  if (signal) {
    if (signal.aborted) {
      await reader.cancel().catch(() => undefined);
      try {
        reader.releaseLock();
      } catch {
        // Reader may already be released after cancel
      }
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }

  const flushEvent = () => {
    if (dataLines.length === 0) return;
    const joined = dataLines.join('\n').trim();
    dataLines = [];
    if (!joined) return;
    writeJsonLine(stdout, joined);
  };

  const processLine = (rawLine: string) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      flushEvent();
      return;
    }
    if (line.startsWith(':')) {
      return;
    }
    if (line.startsWith('data:')) {
      const value = line.startsWith('data: ') ? line.slice(6) : line.slice(5);
      dataLines.push(value);
    }
  };

  try {
    while (true) {
      if (signal?.aborted) break;
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIndex = buffer.indexOf('\n');
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        processLine(line);
        newlineIndex = buffer.indexOf('\n');
      }
    }

    if (!signal?.aborted) {
      buffer += decoder.decode();
      if (buffer.length > 0) {
        processLine(buffer);
      }
      flushEvent();
    }
  } catch (err) {
    if (signal?.aborted) {
      return;
    }
    throw err;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    try {
      reader.releaseLock();
    } catch {
      // Reader may already be released after cancel
    }
  }
}

export async function runStdioBridge(options: StdioBridgeOptions): Promise<void> {
  if (options.signal?.aborted) {
    return;
  }

  const allowNonLoopback = Boolean(options.allowNonLoopback);
  assertStdioDaemonTokenTarget(options.mcpUrl, allowNonLoopback);

  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const readToken = options.readToken ?? (() => readDaemonToken(options.singularityHome));
  const sseInitialDelayMs =
    options.sseReconnectInitialDelayMs ?? DEFAULT_SSE_RECONNECT_INITIAL_DELAY_MS;
  const sseMaxDelayMs = options.sseReconnectMaxDelayMs ?? DEFAULT_SSE_RECONNECT_MAX_DELAY_MS;
  const deleteSessionTimeoutMs =
    options.deleteSessionTimeoutMs ?? DEFAULT_DELETE_SESSION_TIMEOUT_MS;

  const masterController = new AbortController();
  const inFlight = new Set<Promise<void>>();

  const state: {
    token: string | null;
    sessionId: string | null;
    sseController: AbortController | null;
    sseSessionId: string | null;
    sseUnsupportedForSessionId: string | null;
    sseTask: Promise<void> | null;
    shuttingDown: boolean;
    rl: readline.Interface | null;
  } = {
    token: null,
    sessionId: null,
    sseController: null,
    sseSessionId: null,
    sseUnsupportedForSessionId: null,
    sseTask: null,
    shuttingDown: false,
    rl: null,
  };

  const stopSseListener = () => {
    if (state.sseController && !state.sseController.signal.aborted) {
      state.sseController.abort();
    }
    state.sseController = null;
    state.sseSessionId = null;
  };

  const clearSession = (expectedSessionId?: string) => {
    if (expectedSessionId !== undefined && state.sessionId !== expectedSessionId) {
      return;
    }
    state.sessionId = null;
    state.sseUnsupportedForSessionId = null;
    stopSseListener();
  };

  const runSseLoop = async (targetSessionId: string, sseSignal: AbortSignal): Promise<void> => {
    let backoffMs = sseInitialDelayMs;

    while (
      !state.shuttingDown &&
      !masterController.signal.aborted &&
      !sseSignal.aborted &&
      state.sessionId === targetSessionId
    ) {
      if (!state.token) {
        state.token = readToken();
      }
      const headers: Record<string, string> = {
        Accept: 'text/event-stream',
        'Mcp-Session-Id': targetSessionId,
      };
      const sseToken = daemonTokenForTarget(options.mcpUrl, state.token, allowNonLoopback);
      if (sseToken) {
        headers.Authorization = `Bearer ${sseToken}`;
      }

      let res: Response;
      try {
        res = await fetchImpl(options.mcpUrl, {
          method: 'GET',
          headers,
          signal: sseSignal,
        });
      } catch {
        if (
          state.shuttingDown ||
          masterController.signal.aborted ||
          sseSignal.aborted ||
          state.sessionId !== targetSessionId
        ) {
          break;
        }
        await abortableSleep(backoffMs, sseSignal);
        backoffMs = Math.min(backoffMs * 2, sseMaxDelayMs);
        continue;
      }

      if (state.shuttingDown || masterController.signal.aborted || sseSignal.aborted) {
        void res.body?.cancel().catch(() => undefined);
        break;
      }

      if (res.status === 404) {
        void res.body?.cancel().catch(() => undefined);
        clearSession(targetSessionId);
        break;
      }

      if (res.status === 405) {
        void res.body?.cancel().catch(() => undefined);
        state.sseUnsupportedForSessionId = targetSessionId;
        break;
      }

      if (res.status >= 400 && res.status < 500) {
        void res.body?.cancel().catch(() => undefined);
        break;
      }

      const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
      if (!res.ok || !contentType.includes('text/event-stream')) {
        void res.body?.cancel().catch(() => undefined);
        await abortableSleep(backoffMs, sseSignal);
        backoffMs = Math.min(backoffMs * 2, sseMaxDelayMs);
        continue;
      }

      backoffMs = sseInitialDelayMs;
      try {
        await forwardSseStream(res.body, stdout, sseSignal);
      } catch {
        // Stream dropped unexpectedly; reconnect below if session is still active
      }

      if (
        state.shuttingDown ||
        masterController.signal.aborted ||
        sseSignal.aborted ||
        state.sessionId !== targetSessionId
      ) {
        break;
      }

      await abortableSleep(backoffMs, sseSignal);
      backoffMs = Math.min(backoffMs * 2, sseMaxDelayMs);
    }
  };

  const ensureSseListener = (targetSessionId: string) => {
    if (state.shuttingDown || masterController.signal.aborted) {
      return;
    }
    if (state.sseUnsupportedForSessionId === targetSessionId) {
      return;
    }
    if (
      state.sseSessionId === targetSessionId &&
      state.sseController &&
      !state.sseController.signal.aborted
    ) {
      return;
    }

    stopSseListener();
    const controller = new AbortController();
    state.sseController = controller;
    state.sseSessionId = targetSessionId;
    const task = runSseLoop(targetSessionId, controller.signal).finally(() => {
      if (state.sseController === controller) {
        state.sseController = null;
        state.sseSessionId = null;
      }
      if (state.sseTask === task) {
        state.sseTask = null;
      }
    });
    state.sseTask = task;
  };

  const triggerAbort = () => {
    state.shuttingDown = true;
    if (!masterController.signal.aborted) {
      masterController.abort();
    }
    stopSseListener();
    state.rl?.close();
  };

  process.on('SIGINT', triggerAbort);
  process.on('SIGTERM', triggerAbort);
  options.signal?.addEventListener('abort', triggerAbort, { once: true });

  const sendPost = async (line: string, isInit: boolean): Promise<void> => {
    if (masterController.signal.aborted) {
      return;
    }

    if (!state.token) {
      state.token = readToken();
    }

    const requestSessionId = isInit ? null : state.sessionId;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    const postToken = daemonTokenForTarget(options.mcpUrl, state.token, allowNonLoopback);
    if (postToken) {
      headers.Authorization = `Bearer ${postToken}`;
    }
    if (requestSessionId) {
      headers['Mcp-Session-Id'] = requestSessionId;
    }

    let res: Response;
    try {
      res = await fetchImpl(options.mcpUrl, {
        method: 'POST',
        headers,
        body: line,
        signal: masterController.signal,
      });
    } catch (err) {
      if (masterController.signal.aborted) {
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      writeBridgeError(
        stdout,
        line,
        `Singularity daemon is not reachable at ${options.mcpUrl} (${message}). Start it with "singularity start".`,
      );
      return;
    }

    if (res.status >= 400) {
      if (res.status === 404 && requestSessionId) {
        clearSession(requestSessionId);
      }
      let errorDetail = '';
      try {
        errorDetail = (await res.text()).trim();
      } catch {
        // Ignore unreadable error response body
      }
      if (masterController.signal.aborted) {
        return;
      }
      writeBridgeError(
        stdout,
        line,
        errorDetail
          ? `MCP endpoint returned HTTP ${res.status}: ${errorDetail}`
          : `MCP endpoint returned HTTP ${res.status}`,
      );
      return;
    }

    let activatedSessionId: string | null = null;
    const nextSessionId = res.headers.get('mcp-session-id')?.trim();
    if (nextSessionId) {
      if (state.sessionId !== nextSessionId) {
        state.sessionId = nextSessionId;
        state.sseUnsupportedForSessionId = null;
      }
      activatedSessionId = nextSessionId;
    }

    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    try {
      if (contentType.includes('text/event-stream')) {
        await forwardSseStream(res.body, stdout, masterController.signal);
      } else {
        const bodyText = (await res.text()).trim();
        if (bodyText.length > 0 && !masterController.signal.aborted) {
          writeJsonLine(stdout, bodyText);
        }
      }
    } catch (err) {
      if (masterController.signal.aborted) {
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      writeBridgeError(
        stdout,
        line,
        `Failed reading response from ${options.mcpUrl} (${message}).`,
      );
      return;
    }

    if (
      activatedSessionId &&
      state.sessionId === activatedSessionId &&
      !state.shuttingDown &&
      !masterController.signal.aborted
    ) {
      ensureSseListener(activatedSessionId);
    }
  };

  try {
    let autoStartError: string | null = null;
    if (options.autoStart && options.ensureRunning) {
      try {
        await options.ensureRunning();
      } catch (err) {
        autoStartError = err instanceof Error ? err.message : String(err);
      }
    }

    if (masterController.signal.aborted) {
      return;
    }

    state.token = readToken();

    state.rl = readline.createInterface({
      input: stdin,
      crlfDelay: Infinity,
    });

    let initGate: Promise<void> = Promise.resolve();

    for await (const rawLine of state.rl) {
      if (masterController.signal.aborted) {
        break;
      }
      const line = rawLine.trim();
      if (!line) {
        continue;
      }

      if (autoStartError) {
        writeBridgeError(stdout, line, autoStartError);
        continue;
      }

      const isInit = isInitializeRequest(line);
      let task: Promise<void>;

      if (isInit) {
        const prevInit = initGate;
        let resolveInit!: () => void;
        initGate = new Promise<void>((resolve) => {
          resolveInit = resolve;
        });
        task = (async () => {
          try {
            await prevInit;
            if (masterController.signal.aborted) {
              return;
            }
            clearSession();
            await sendPost(line, true);
          } finally {
            resolveInit();
          }
        })();
      } else {
        const waitForInit = initGate;
        task = (async () => {
          await waitForInit;
          if (masterController.signal.aborted) {
            return;
          }
          await sendPost(line, false);
        })();
      }

      inFlight.add(task);
      void task.finally(() => {
        inFlight.delete(task);
      });
    }
  } finally {
    state.rl?.close();

    // Wait for active POST requests to finish writing responses on stdin EOF
    // (or settle immediately when masterController was aborted via signal).
    while (inFlight.size > 0) {
      await Promise.allSettled(Array.from(inFlight));
    }

    // Abort background SSE listener so EOF never hangs on an infinite stream.
    state.shuttingDown = true;
    stopSseListener();
    if (state.sseTask) {
      await state.sseTask.catch(() => undefined);
    }

    // Best-effort session cleanup so the daemon frees its McpSessionRecord.
    if (state.sessionId) {
      await closeRemoteSession(
        options.mcpUrl,
        state.sessionId,
        state.token ?? readToken(),
        fetchImpl,
        deleteSessionTimeoutMs,
        allowNonLoopback,
      );
    }

    process.off('SIGINT', triggerAbort);
    process.off('SIGTERM', triggerAbort);
    options.signal?.removeEventListener('abort', triggerAbort);
  }
}
