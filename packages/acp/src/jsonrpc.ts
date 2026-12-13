import readline from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import {
  JSON_RPC_ERROR_CODES,
  type JsonRpcError,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from './protocol.js';

export class JsonRpcRemoteError extends Error {
  public readonly code: number;
  public readonly data?: unknown;

  constructor(error: JsonRpcError) {
    super(error.message);
    this.name = 'JsonRpcRemoteError';
    this.code = error.code;
    this.data = error.data;
  }
}

export class JsonRpcLocalError extends Error {
  public readonly code: number;
  public readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'JsonRpcLocalError';
    this.code = code;
    this.data = data;
  }
}

export type IncomingRequestHandler = (
  method: string,
  params: unknown,
) => Promise<unknown>;

export type IncomingNotificationHandler = (method: string, params: unknown) => void;

export interface JsonRpcTransportOptions {
  stdin: Writable;
  stdout: Readable;
  onDiagnostic?: (line: string) => void;
  onError?: (err: Error) => void;
  onClose?: (reason?: string) => void;
  resolveCloseReason?: () => Promise<string | undefined>;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

export class JsonRpcStdioTransport {
  private readonly stdin: Writable;
  private readonly stdout: Readable;
  private readonly rl: readline.Interface;
  private readonly pending = new Map<number | string, PendingRequest>();
  private readonly onDiagnostic?: (line: string) => void;
  private readonly onError?: (err: Error) => void;
  private readonly onClose?: (reason?: string) => void;
  private readonly resolveCloseReason?: () => Promise<string | undefined>;

  private nextId = 1;
  private closed = false;
  private closeReason?: string;
  private requestHandler?: IncomingRequestHandler;
  private notificationHandler?: IncomingNotificationHandler;

  constructor(options: JsonRpcTransportOptions) {
    this.stdin = options.stdin;
    this.stdout = options.stdout;
    this.onDiagnostic = options.onDiagnostic;
    this.onError = options.onError;
    this.onClose = options.onClose;
    this.resolveCloseReason = options.resolveCloseReason;

    this.rl = readline.createInterface({
      input: this.stdout,
      crlfDelay: Infinity,
    });

    this.rl.on('line', (line) => {
      this.handleLine(line);
    });

    this.rl.on('close', () => {
      this.handleClose();
    });

    this.stdout.on('error', (err) => {
      this.onError?.(err);
    });

    this.stdin.on('error', (err) => {
      this.onError?.(err);
    });
  }

  public get isClosed(): boolean {
    return this.closed;
  }

  public onRequest(handler: IncomingRequestHandler): void {
    this.requestHandler = handler;
  }

  public onNotification(handler: IncomingNotificationHandler): void {
    this.notificationHandler = handler;
  }

  public request<TResult = unknown>(
    method: string,
    params?: unknown,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<TResult> {
    if (this.closed) {
      const reason = this.closeReason ? `: ${this.closeReason}` : '';
      return Promise.reject(
        new Error(`Transport closed before sending ${method}${reason}`),
      );
    }

    const id = this.nextId++;
    const payload: JsonRpcRequest = {
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };

    return new Promise<TResult>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (onAbort && options?.signal) {
          options.signal.removeEventListener('abort', onAbort);
          onAbort = undefined;
        }
      };

      const entry: PendingRequest = {
        resolve: resolve as (value: unknown) => void,
        reject,
        cleanup,
      };

      if (options?.timeoutMs && options.timeoutMs > 0) {
        timer = setTimeout(() => {
          cleanup();
          this.pending.delete(id);
          reject(
            new Error(
              `JSON-RPC request ${method} timed out after ${options.timeoutMs}ms`,
            ),
          );
        }, options.timeoutMs);
        timer.unref?.();
      }

      if (options?.signal) {
        onAbort = () => {
          cleanup();
          this.pending.delete(id);
          reject(new Error(`JSON-RPC request ${method} aborted`));
        };
        if (options.signal.aborted) {
          onAbort();
          return;
        }
        options.signal.addEventListener('abort', onAbort, { once: true });
      }

      this.pending.set(id, entry);
      this.writeLine(payload).catch((err) => {
        cleanup();
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }

  public notify(method: string, params?: unknown): void {
    if (this.closed) return;
    const payload: JsonRpcNotification = {
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    };
    void this.writeLine(payload).catch((err) => {
      this.onError?.(err instanceof Error ? err : new Error(String(err)));
    });
  }

  public close(reason?: string): void {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = reason;
    this.rl.close();

    if (!this.stdin.destroyed && this.stdin.writable) {
      try {
        this.stdin.end();
      } catch {
        // Ignore end errors on broken pipe
      }
    }

    const errMsg = reason
      ? `JSON-RPC transport closed: ${reason}`
      : 'JSON-RPC transport closed';
    for (const [id, entry] of this.pending.entries()) {
      entry.cleanup();
      entry.reject(new Error(errMsg));
      this.pending.delete(id);
    }
  }

  private writeLine(message: unknown): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (this.closed || this.stdin.destroyed || !this.stdin.writable) {
        reject(new Error('JSON-RPC stdin is not writable'));
        return;
      }
      const encoded = `${JSON.stringify(message)}\n`;
      this.stdin.write(encoded, 'utf8', (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  private handleLine(rawLine: string): void {
    const trimmed = rawLine.trim();
    if (!trimmed) return;

    let msg: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        this.onDiagnostic?.(trimmed);
        return;
      }
      msg = parsed as Record<string, unknown>;
    } catch {
      this.onDiagnostic?.(trimmed);
      return;
    }

    const hasId =
      'id' in msg && (typeof msg.id === 'number' || typeof msg.id === 'string');
    const hasMethod = 'method' in msg && typeof msg.method === 'string';

    // Response to an outgoing request
    if (hasId && !hasMethod) {
      const resp = msg as unknown as JsonRpcResponse;
      const pending = this.pending.get(resp.id);
      if (!pending) return;
      this.pending.delete(resp.id);
      pending.cleanup();

      if (resp.error) {
        pending.reject(new JsonRpcRemoteError(resp.error));
      } else {
        pending.resolve(resp.result);
      }
      return;
    }

    // Incoming request from agent
    if (hasId && hasMethod) {
      const req = msg as unknown as JsonRpcRequest;
      void this.dispatchIncomingRequest(req);
      return;
    }

    // Incoming notification from agent
    if (!hasId && hasMethod) {
      const notif = msg as unknown as JsonRpcNotification;
      this.notificationHandler?.(notif.method, notif.params);
      return;
    }

    this.onDiagnostic?.(trimmed);
  }

  private async dispatchIncomingRequest(req: JsonRpcRequest): Promise<void> {
    if (!this.requestHandler) {
      await this.safeSendResponse({
        jsonrpc: '2.0',
        id: req.id,
        error: {
          code: JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND,
          message: `Method not found: ${req.method}`,
        },
      });
      return;
    }

    try {
      const result = await this.requestHandler(req.method, req.params);
      await this.safeSendResponse({
        jsonrpc: '2.0',
        id: req.id,
        result: result ?? {},
      });
    } catch (err) {
      const code =
        err instanceof JsonRpcLocalError
          ? err.code
          : JSON_RPC_ERROR_CODES.SERVER_ERROR;
      const message = err instanceof Error ? err.message : String(err);
      const data = err instanceof JsonRpcLocalError ? err.data : undefined;
      await this.safeSendResponse({
        jsonrpc: '2.0',
        id: req.id,
        error: {
          code,
          message,
          ...(data !== undefined ? { data } : {}),
        },
      });
    }
  }

  private async safeSendResponse(response: JsonRpcResponse): Promise<void> {
    if (this.closed) return;
    try {
      await this.writeLine(response);
    } catch (err) {
      this.onError?.(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private handleClose(): void {
    if (this.closed) return;
    if (this.resolveCloseReason) {
      void this.resolveCloseReason()
        .catch(() => undefined)
        .then((reason) => {
          const wasClosed = this.closed;
          this.close(reason ?? this.closeReason);
          if (!wasClosed) {
            this.onClose?.(this.closeReason);
          }
        });
      return;
    }
    const wasClosed = this.closed;
    this.close(this.closeReason);
    if (!wasClosed) {
      this.onClose?.(this.closeReason);
    }
  }
}
