import crypto from 'node:crypto';
import type http from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { RequestId } from '@modelcontextprotocol/sdk/types.js';
import type { Context } from 'hono';
import { isTerminalAgentRunStatus } from '@singularity/contracts';
import type { StorageProvider } from '@singularity/storage';
import type { AgentRunEvent, AgentRunManager } from '../code/agent-run-manager.js';
import type { DaemonAppEnv } from '../routes/helpers.js';
import { MCP_SERVER_INSTRUCTIONS } from './orchestrate-skill.js';
import {
  registerAgentResourcesAndPrompts,
  ResourceSubscriptionTracker,
  runResourceUri,
} from './resources.js';
import {
  buildRunEventLoggingParams,
  buildTaskStatusLoggingParams,
  containsTasksJsonRpcItem,
  maybeHandleTasksJsonRpc,
  MCP_EXPERIMENTAL_CAPABILITIES,
} from './tasks-events.js';
import { registerAgentTools } from './tools.js';

export interface ExternalMcpServerOptions {
  storage: StorageProvider;
  agentRunManager: AgentRunManager;
  version?: string;
  progressIntervalMs?: number;
}

interface McpSessionRecord {
  sessionId: string | null;
  workspaceId: string;
  mcpServer: McpServer;
  transport: WebStandardStreamableHTTPServerTransport;
  subscriptions: ResourceSubscriptionTracker;
  requestAbortControllers: Map<RequestId, AbortController>;
  closed: boolean;
}

function jsonRpcHttpError(
  status: number,
  code: number,
  message: string,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: '2.0',
      id: null,
      error: { code, message },
    }),
    {
      status,
      headers: {
        'Content-Type': 'application/json',
        ...extraHeaders,
      },
    },
  );
}

function isInitializeMessage(msg: unknown): boolean {
  return Boolean(
    msg &&
    typeof msg === 'object' &&
    !Array.isArray(msg) &&
    (msg as { method?: unknown }).method === 'initialize',
  );
}

function isInitializeBody(parsedBody: unknown): boolean {
  if (Array.isArray(parsedBody)) {
    return parsedBody.some(isInitializeMessage);
  }
  return isInitializeMessage(parsedBody);
}

function extractRequestIds(parsedBody: unknown): RequestId[] {
  const items = Array.isArray(parsedBody) ? parsedBody : [parsedBody];
  const ids: RequestId[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      continue;
    }
    const rec = item as { id?: unknown; method?: unknown };
    if (
      typeof rec.method === 'string' &&
      (typeof rec.id === 'string' || typeof rec.id === 'number')
    ) {
      ids.push(rec.id);
    }
  }
  return ids;
}

function bindHttpDisconnectController(c: Context<DaemonAppEnv>): {
  controller: AbortController;
  detach: () => void;
} {
  const controller = new AbortController();
  const abort = () => {
    if (!controller.signal.aborted) {
      controller.abort();
    }
  };

  const rawSignal = c.req.raw.signal;
  if (rawSignal.aborted) {
    controller.abort();
  } else {
    rawSignal.addEventListener('abort', abort, { once: true });
  }

  const env = c.env as { outgoing?: http.ServerResponse } | undefined;
  const outgoing = env?.outgoing;
  const onOutgoingClose = () => {
    if (outgoing && !outgoing.writableEnded) {
      abort();
    }
  };
  outgoing?.once('close', onOutgoingClose);

  return {
    controller,
    detach: () => {
      rawSignal.removeEventListener('abort', abort);
      outgoing?.off('close', onOutgoingClose);
    },
  };
}

function wrapResponseWithAbortCleanup(
  response: Response,
  controller: AbortController,
  cleanup: () => void,
): Response {
  if (!response.body) {
    cleanup();
    return response;
  }

  const reader = response.body.getReader();
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    cleanup();
  };

  const wrappedStream = new ReadableStream<Uint8Array>({
    async pull(streamController) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          finish();
          streamController.close();
          return;
        }
        streamController.enqueue(value);
      } catch (err) {
        if (!controller.signal.aborted) {
          controller.abort();
        }
        finish();
        streamController.error(err);
      }
    },
    async cancel(reason) {
      if (!controller.signal.aborted) {
        controller.abort();
      }
      finish();
      try {
        await reader.cancel(reason);
      } catch {
        // Ignore downstream cancel errors
      }
    },
  });

  return new Response(wrappedStream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export class ExternalMcpServer {
  private readonly sessions = new Map<string, McpSessionRecord>();
  private readonly version: string;
  private readonly unsubscribeRunEvents: () => void;
  private closed = false;

  constructor(private readonly options: ExternalMcpServerOptions) {
    this.version = options.version ?? '0.1.0';
    this.unsubscribeRunEvents = options.agentRunManager.onRunEvent((event) => {
      this.handleRunEvent(event);
    });
  }

  public get activeSessionCount(): number {
    return this.sessions.size;
  }

  public async handleRequest(c: Context<DaemonAppEnv>): Promise<Response> {
    if (this.closed) {
      return jsonRpcHttpError(503, -32000, 'MCP server is shutting down');
    }

    const reqCtx = c.get('requestContext');
    const defaultWs = await this.options.storage.repos.workspaces.getDefault();
    const workspaceId = defaultWs?.id ?? reqCtx.workspaceId;
    const method = c.req.method.toUpperCase();
    const sessionIdHeader = c.req.header('mcp-session-id')?.trim() || undefined;

    if (method === 'POST') {
      return this.handlePost(c, workspaceId, sessionIdHeader);
    }

    if (method === 'GET' || method === 'DELETE') {
      if (!sessionIdHeader) {
        return jsonRpcHttpError(400, -32000, 'Bad Request: Mcp-Session-Id header is required');
      }
      const session = this.sessions.get(sessionIdHeader);
      if (!session || session.closed || session.workspaceId !== workspaceId) {
        return jsonRpcHttpError(404, -32001, 'Session not found');
      }
      return session.transport.handleRequest(c.req.raw);
    }

    return jsonRpcHttpError(405, -32000, 'Method not allowed.', {
      Allow: 'GET, POST, DELETE',
    });
  }

  public async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.unsubscribeRunEvents();

    const activeSessions = Array.from(this.sessions.values());
    this.sessions.clear();

    await Promise.allSettled(
      activeSessions.map(async (session) => {
        this.teardownSessionState(session);
        try {
          await session.mcpServer.close();
        } catch {
          // Ignore transport/server close errors during shutdown
        }
      }),
    );
  }

  private async handlePost(
    c: Context<DaemonAppEnv>,
    workspaceId: string,
    sessionIdHeader?: string,
  ): Promise<Response> {
    let parsedBody: unknown;
    try {
      const rawText = await c.req.text();
      parsedBody = JSON.parse(rawText);
    } catch {
      return jsonRpcHttpError(400, -32700, 'Parse error: Invalid JSON');
    }

    if (sessionIdHeader) {
      const session = this.sessions.get(sessionIdHeader);
      if (!session || session.closed || session.workspaceId !== workspaceId) {
        return jsonRpcHttpError(404, -32001, 'Session not found');
      }

      const { controller: httpDisconnectController, detach } = bindHttpDisconnectController(c);

      // Intercept io.modelcontextprotocol/tasks JSON-RPC calls AFTER verifying an active session
      let tasksResponse: Response | null;
      try {
        tasksResponse = await maybeHandleTasksJsonRpc({
          parsedBody,
          workspaceId,
          agentRunManager: this.options.agentRunManager,
          signal: httpDisconnectController.signal,
          sessionIdHeader,
        });
      } catch (err) {
        detach();
        throw err;
      }
      if (tasksResponse) {
        detach();
        return tasksResponse;
      }

      const requestIds = extractRequestIds(parsedBody);
      for (const reqId of requestIds) {
        session.requestAbortControllers.set(reqId, httpDisconnectController);
      }

      const cleanup = () => {
        detach();
        for (const reqId of requestIds) {
          if (session.requestAbortControllers.get(reqId) === httpDisconnectController) {
            session.requestAbortControllers.delete(reqId);
          }
        }
      };

      try {
        const res = await session.transport.handleRequest(c.req.raw, { parsedBody });
        return wrapResponseWithAbortCleanup(res, httpDisconnectController, cleanup);
      } catch (err) {
        cleanup();
        throw err;
      }
    }

    if (!isInitializeBody(parsedBody)) {
      return jsonRpcHttpError(400, -32000, 'Bad Request: Mcp-Session-Id header is required');
    }
    if (containsTasksJsonRpcItem(parsedBody)) {
      return jsonRpcHttpError(
        400,
        -32600,
        'Invalid Request: Batching tasks/* or task-augmented tools/call with initialize is not supported',
      );
    }

    const { controller: httpDisconnectController, detach } = bindHttpDisconnectController(c);
    const session = await this.createSession(workspaceId);
    const requestIds = extractRequestIds(parsedBody);
    for (const reqId of requestIds) {
      session.requestAbortControllers.set(reqId, httpDisconnectController);
    }

    const cleanup = () => {
      detach();
      for (const reqId of requestIds) {
        if (session.requestAbortControllers.get(reqId) === httpDisconnectController) {
          session.requestAbortControllers.delete(reqId);
        }
      }
    };

    try {
      const res = await session.transport.handleRequest(c.req.raw, { parsedBody });
      if (!session.sessionId) {
        cleanup();
        this.teardownSessionState(session);
        await session.mcpServer.close().catch(() => undefined);
        return res;
      }
      return wrapResponseWithAbortCleanup(res, httpDisconnectController, cleanup);
    } catch (err) {
      cleanup();
      if (session.sessionId) {
        this.cleanupSession(session.sessionId);
      } else {
        this.teardownSessionState(session);
      }
      await session.mcpServer.close().catch(() => undefined);
      throw err;
    }
  }

  private async createSession(workspaceId: string): Promise<McpSessionRecord> {
    const subscriptions = new ResourceSubscriptionTracker();
    const requestAbortControllers = new Map<RequestId, AbortController>();

    const mcpServer = new McpServer(
      {
        name: 'singularity',
        version: this.version,
      },
      {
        instructions: MCP_SERVER_INSTRUCTIONS,
        capabilities: {
          tools: {},
          resources: {
            subscribe: true,
          },
          logging: {},
          experimental: MCP_EXPERIMENTAL_CAPABILITIES,
        },
      },
    );

    registerAgentTools({
      mcpServer,
      agentRunManager: this.options.agentRunManager,
      workspaceId,
      ...(this.options.progressIntervalMs !== undefined
        ? { progressIntervalMs: this.options.progressIntervalMs }
        : {}),
      getRequestAbortSignal: (requestId) => requestAbortControllers.get(requestId)?.signal,
      releaseRequestAbortSignal: (requestId) => {
        requestAbortControllers.delete(requestId);
      },
    });

    registerAgentResourcesAndPrompts({
      mcpServer,
      agentRunManager: this.options.agentRunManager,
      workspaceId,
      subscriptions,
    });

    let recordRef: McpSessionRecord | null = null;

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      onsessioninitialized: (sessionId) => {
        if (!recordRef || this.closed) {
          return;
        }
        recordRef.sessionId = sessionId;
        this.sessions.set(sessionId, recordRef);
      },
      onsessionclosed: (sessionId) => {
        this.cleanupSession(sessionId);
      },
    });

    transport.onclose = () => {
      if (recordRef?.sessionId) {
        this.cleanupSession(recordRef.sessionId);
      } else if (recordRef) {
        this.teardownSessionState(recordRef);
      }
    };

    transport.onerror = () => {
      // Transport errors (such as client disconnecting mid-SSE response) are isolated per session.
    };

    const record: McpSessionRecord = {
      sessionId: null,
      workspaceId,
      mcpServer,
      transport,
      subscriptions,
      requestAbortControllers,
      closed: false,
    };
    recordRef = record;

    await mcpServer.connect(transport);
    return record;
  }

  private teardownSessionState(session: McpSessionRecord): void {
    if (session.closed) {
      return;
    }
    session.closed = true;
    session.subscriptions.clear();
    for (const controller of session.requestAbortControllers.values()) {
      if (!controller.signal.aborted) {
        controller.abort();
      }
    }
    session.requestAbortControllers.clear();
  }

  private cleanupSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }
    this.sessions.delete(sessionId);
    this.teardownSessionState(session);
  }

  private handleRunEvent(event: AgentRunEvent): void {
    if (this.closed) {
      return;
    }

    const { run } = event;
    const isNotifiable = run.status === 'waiting_approval' || isTerminalAgentRunStatus(run.status);
    if (!isNotifiable) {
      return;
    }

    const resourceUri = runResourceUri(run.id);
    const taskLogParams = buildTaskStatusLoggingParams(run);
    const eventLogParams = buildRunEventLoggingParams(event, this.options.agentRunManager);

    for (const session of Array.from(this.sessions.values())) {
      if (
        session.closed ||
        session.workspaceId !== run.workspaceId ||
        !session.mcpServer.isConnected()
      ) {
        continue;
      }

      if (session.subscriptions.has(resourceUri)) {
        void session.mcpServer.server
          .sendResourceUpdated({ uri: resourceUri })
          .catch(() => undefined);
      }

      const sid = session.sessionId ?? undefined;
      void session.mcpServer.server.sendLoggingMessage(taskLogParams, sid).catch(() => undefined);

      if (eventLogParams) {
        void session.mcpServer.server
          .sendLoggingMessage(eventLogParams, sid)
          .catch(() => undefined);
      }
    }
  }
}
