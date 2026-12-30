import type { LoggingMessageNotification } from '@modelcontextprotocol/sdk/types.js';
import {
  McpCreateAgentInputSchema,
  McpResumeAgentInputSchema,
  type AgentRun,
  type AgentRunStatus,
} from '@singularity/contracts';
import type { AgentRunEvent, AgentRunManager } from '../code/agent-run-manager.js';
import { CodeSessionError } from '../code/code-session-error.js';
import { runResourceUri } from './resources.js';

const DEFAULT_TASKS_RESULT_WAIT_MS = 300_000;

export const MCP_EXPERIMENTAL_CAPABILITIES: Record<string, object> = {
  'io.modelcontextprotocol/tasks': {
    list: false,
    cancel: true,
    requests: {
      tools: {
        call: {},
      },
    },
  },
  'io.modelcontextprotocol/events': {
    types: ['run.waiting_approval', 'run.completed', 'run.failed', 'run.cancelled'],
  },
};

type McpTaskStatus = 'working' | 'input_required' | 'completed' | 'cancelled' | 'failed';

interface McpTaskHandle {
  taskId: string;
  status: McpTaskStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
}

interface JsonRpcRequestEnvelope {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
}

function mapRunStatusToTaskStatus(status: AgentRunStatus): McpTaskStatus {
  switch (status) {
    case 'running':
      return 'working';
    case 'waiting_approval':
      return 'input_required';
    case 'completed':
      return 'completed';
    case 'cancelled':
      return 'cancelled';
    case 'failed':
    case 'interrupted':
      return 'failed';
  }
}

function runToTaskHandle(run: AgentRun): McpTaskHandle {
  const statusMessage = run.error ?? run.stopReason ?? undefined;
  return {
    taskId: run.id,
    status: mapRunStatusToTaskStatus(run.status),
    ...(statusMessage ? { statusMessage } : {}),
    createdAt: run.startedAt,
    lastUpdatedAt: run.completedAt ?? run.updatedAt ?? run.startedAt,
  };
}

function mapRunStatusToEventType(status: AgentRunStatus): string | null {
  switch (status) {
    case 'waiting_approval':
      return 'run.waiting_approval';
    case 'completed':
      return 'run.completed';
    case 'failed':
    case 'interrupted':
      return 'run.failed';
    case 'cancelled':
      return 'run.cancelled';
    default:
      return null;
  }
}

export function buildTaskStatusLoggingParams(run: AgentRun): LoggingMessageNotification['params'] {
  return {
    level: 'info',
    logger: 'io.modelcontextprotocol/tasks',
    data: {
      method: 'notifications/tasks/status',
      params: runToTaskHandle(run),
    },
  };
}

export function buildRunEventLoggingParams(
  event: AgentRunEvent,
  agentRunManager: AgentRunManager,
): LoggingMessageNotification['params'] | null {
  const eventType = mapRunStatusToEventType(event.run.status);
  if (!eventType) {
    return null;
  }

  return {
    level: 'info',
    logger: 'io.modelcontextprotocol/events',
    data: {
      event: eventType,
      data: {
        run_id: event.run.id,
        agent_id: event.run.codeSessionId,
        status: event.run.status,
        task_status: mapRunStatusToTaskStatus(event.run.status),
        ...(event.run.stopReason ? { stop_reason: event.run.stopReason } : {}),
        ...(event.run.error ? { error: event.run.error } : {}),
        dashboard_url: agentRunManager.buildDashboardUrl(event.run.codeSessionId),
        resource_uri: runResourceUri(event.run.id),
        ...(event.pendingApproval ? { pending_approval: event.pendingApproval } : {}),
      },
    },
  };
}

function jsonRpcResultPayload(
  id: string | number | null,
  result: unknown,
): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id,
    result,
  };
}

function jsonRpcErrorPayload(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  };
}

function buildJsonRpcResponse(
  body: unknown,
  opts?: { status?: number; sessionId?: string },
): Response {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (opts?.sessionId) {
    headers['mcp-session-id'] = opts.sessionId;
  }
  return new Response(JSON.stringify(body), {
    status: opts?.status ?? 200,
    headers,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function extractTaskId(params: unknown): string | null {
  if (!isRecord(params)) return null;
  const raw = params.taskId;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function isTasksJsonRpcItem(item: unknown): boolean {
  if (!isRecord(item)) return false;
  const method = typeof item.method === 'string' ? item.method : null;
  if (!method) return false;
  if (method === 'tasks/get' || method === 'tasks/result' || method === 'tasks/cancel') {
    return true;
  }
  if (method === 'tools/call') {
    const params = item.params;
    if (!isRecord(params)) return false;
    if (params.task === undefined || params.task === null) return false;
    const name = typeof params.name === 'string' ? params.name : '';
    return name === 'create_agent' || name === 'resume_agent';
  }
  return false;
}

export function containsTasksJsonRpcItem(parsedBody: unknown): boolean {
  if (Array.isArray(parsedBody)) {
    return parsedBody.some(isTasksJsonRpcItem);
  }
  return isTasksJsonRpcItem(parsedBody);
}

interface HandleTasksJsonRpcOptions {
  parsedBody: unknown;
  workspaceId: string;
  agentRunManager: AgentRunManager;
  signal?: AbortSignal;
  sessionIdHeader?: string;
}

async function handleSingleTasksJsonRpcPayload(
  item: unknown,
  workspaceId: string,
  agentRunManager: AgentRunManager,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | null> {
  if (!isRecord(item)) {
    return null;
  }

  const rpcReq = item as JsonRpcRequestEnvelope;
  const method = typeof rpcReq.method === 'string' ? rpcReq.method : null;
  if (!method) {
    return null;
  }

  const id: string | number | null =
    typeof rpcReq.id === 'string' || typeof rpcReq.id === 'number' ? rpcReq.id : null;

  switch (method) {
    case 'tasks/get':
      return handleTasksGet(id, rpcReq.params, workspaceId, agentRunManager);
    case 'tasks/result':
      return handleTasksResult(id, rpcReq.params, workspaceId, agentRunManager, signal);
    case 'tasks/cancel':
      return handleTasksCancel(id, rpcReq.params, workspaceId, agentRunManager);
    case 'tools/call':
      return maybeHandleTaskAugmentedToolCall(id, rpcReq.params, workspaceId, agentRunManager);
    default:
      return null;
  }
}

/**
 * Intercepts `io.modelcontextprotocol/tasks` JSON-RPC methods (`tasks/get`, `tasks/result`,
 * `tasks/cancel`, and task-augmented `tools/call` on `create_agent` / `resume_agent`).
 * Handles pure JSON-RPC batches of task requests and returns JSON-RPC `-32600` for mixed batches.
 * Returns `null` for all other MCP traffic so the caller delegates to the SDK transport.
 */
export async function maybeHandleTasksJsonRpc(
  options: HandleTasksJsonRpcOptions,
): Promise<Response | null> {
  const { parsedBody, workspaceId, agentRunManager, signal, sessionIdHeader } = options;

  if (Array.isArray(parsedBody)) {
    if (!parsedBody.some(isTasksJsonRpcItem)) {
      return null;
    }
    if (!parsedBody.every(isTasksJsonRpcItem)) {
      return buildJsonRpcResponse(
        jsonRpcErrorPayload(
          null,
          -32600,
          'Invalid Request: Batching tasks/* or task-augmented tools/call with other MCP methods is not supported',
        ),
        { status: 400, sessionId: sessionIdHeader },
      );
    }

    const batchResponses: Record<string, unknown>[] = [];
    for (const item of parsedBody) {
      const payload = await handleSingleTasksJsonRpcPayload(
        item,
        workspaceId,
        agentRunManager,
        signal,
      );
      if (payload) {
        batchResponses.push(payload);
      }
    }
    return buildJsonRpcResponse(batchResponses, { status: 200, sessionId: sessionIdHeader });
  }

  const payload = await handleSingleTasksJsonRpcPayload(
    parsedBody,
    workspaceId,
    agentRunManager,
    signal,
  );
  if (!payload) {
    return null;
  }
  return buildJsonRpcResponse(payload, { status: 200, sessionId: sessionIdHeader });
}

async function handleTasksGet(
  id: string | number | null,
  params: unknown,
  workspaceId: string,
  agentRunManager: AgentRunManager,
): Promise<Record<string, unknown>> {
  const taskId = extractTaskId(params);
  if (!taskId) {
    return jsonRpcErrorPayload(id, -32602, 'taskId is required');
  }

  const run = await agentRunManager.getRun(workspaceId, taskId);
  if (!run) {
    return jsonRpcErrorPayload(id, -32004, `Task not found: ${taskId}`);
  }

  return jsonRpcResultPayload(id, runToTaskHandle(run));
}

async function handleTasksResult(
  id: string | number | null,
  params: unknown,
  workspaceId: string,
  agentRunManager: AgentRunManager,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const taskId = extractTaskId(params);
  if (!taskId) {
    return jsonRpcErrorPayload(id, -32602, 'taskId is required');
  }

  const initial = await agentRunManager.getRun(workspaceId, taskId);
  if (!initial) {
    return jsonRpcErrorPayload(id, -32004, `Task not found: ${taskId}`);
  }

  let settledRun = initial;
  let pendingApproval = null;
  if (initial.status === 'running') {
    const waited = await agentRunManager.waitForRun(
      workspaceId,
      taskId,
      DEFAULT_TASKS_RESULT_WAIT_MS,
      signal,
    );
    settledRun = waited.run;
    pendingApproval = waited.pendingApproval;
  }

  const runResult =
    (await agentRunManager.getRunResult(workspaceId, settledRun.id)) ??
    agentRunManager.formatMcpRunResult(settledRun, { pendingApproval });

  return jsonRpcResultPayload(id, {
    content: [{ type: 'text', text: JSON.stringify(runResult) }],
    structuredContent: runResult,
    isError: runResult.status === 'failed' || runResult.status === 'interrupted',
    _meta: {
      'io.modelcontextprotocol/related-task': {
        taskId: runResult.run_id,
      },
    },
  });
}

async function handleTasksCancel(
  id: string | number | null,
  params: unknown,
  workspaceId: string,
  agentRunManager: AgentRunManager,
): Promise<Record<string, unknown>> {
  const taskId = extractTaskId(params);
  if (!taskId) {
    return jsonRpcErrorPayload(id, -32602, 'taskId is required');
  }

  try {
    await agentRunManager.cancelRun(workspaceId, taskId);
  } catch (err) {
    if (err instanceof CodeSessionError && err.code === 'NOT_FOUND') {
      return jsonRpcErrorPayload(id, -32004, err.message);
    }
    const msg = err instanceof Error ? err.message : String(err);
    return jsonRpcErrorPayload(id, -32000, msg);
  }

  const run = await agentRunManager.getRun(workspaceId, taskId);
  if (!run) {
    return jsonRpcErrorPayload(id, -32004, `Task not found: ${taskId}`);
  }

  return jsonRpcResultPayload(id, runToTaskHandle(run));
}

async function maybeHandleTaskAugmentedToolCall(
  id: string | number | null,
  params: unknown,
  workspaceId: string,
  agentRunManager: AgentRunManager,
): Promise<Record<string, unknown> | null> {
  if (!isRecord(params)) {
    return null;
  }

  if (params.task === undefined || params.task === null) {
    return null;
  }

  const name = typeof params.name === 'string' ? params.name : '';
  if (name !== 'create_agent' && name !== 'resume_agent') {
    return null;
  }

  const rawArgs = isRecord(params.arguments) ? params.arguments : {};

  if (name === 'create_agent') {
    const parsed = McpCreateAgentInputSchema.safeParse(rawArgs);
    if (!parsed.success) {
      return jsonRpcErrorPayload(
        id,
        -32602,
        `Invalid create_agent arguments: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
      );
    }
    try {
      const execution = await agentRunManager.createHarnessAgent(workspaceId, {
        ...parsed.data,
        async: true,
      });
      return jsonRpcResultPayload(id, { task: runToTaskHandle(execution.run) });
    } catch (err) {
      if (err instanceof CodeSessionError) {
        return jsonRpcErrorPayload(id, -32000, err.message, { code: err.code, ...err.extra });
      }
      const msg = err instanceof Error ? err.message : String(err);
      return jsonRpcErrorPayload(id, -32000, msg);
    }
  }

  const parsed = McpResumeAgentInputSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return jsonRpcErrorPayload(
      id,
      -32602,
      `Invalid resume_agent arguments: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
    );
  }

  try {
    const execution = await agentRunManager.resumeHarnessAgent(workspaceId, {
      ...parsed.data,
      async: true,
    });
    return jsonRpcResultPayload(id, { task: runToTaskHandle(execution.run) });
  } catch (err) {
    if (err instanceof CodeSessionError) {
      return jsonRpcErrorPayload(id, -32000, err.message, { code: err.code, ...err.extra });
    }
    const msg = err instanceof Error ? err.message : String(err);
    return jsonRpcErrorPayload(id, -32000, msg);
  }
}
