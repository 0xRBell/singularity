import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type {
  CallToolResult,
  RequestId,
  ServerNotification,
  ServerRequest,
} from '@modelcontextprotocol/sdk/types.js';
import {
  McpCancelRunInputSchema,
  McpCancelRunOutputSchema,
  McpCreateAgentInputSchema,
  McpGetRunInputSchema,
  McpListAgentsInputSchema,
  McpListAgentsOutputSchema,
  McpListProvidersOutputSchema,
  McpResumeAgentInputSchema,
  McpRunResultSchema,
} from '@singularity/contracts';
import type { AgentRunManager, RunProgressCallback } from '../code/agent-run-manager.js';
import { CodeSessionError } from '../code/code-session-error.js';

interface RegisterAgentToolsOptions {
  mcpServer: McpServer;
  agentRunManager: AgentRunManager;
  workspaceId: string;
  progressIntervalMs?: number;
  getRequestAbortSignal?: (requestId: RequestId) => AbortSignal | undefined;
  releaseRequestAbortSignal?: (requestId: RequestId) => void;
}

function buildToolSuccess<T extends Record<string, unknown>>(payload: T): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

function buildToolError(err: unknown): CallToolResult {
  if (err instanceof CodeSessionError) {
    const payload: Record<string, unknown> = {
      code: err.code,
      message: err.message,
      ...err.extra,
    };
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify(payload) }],
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ code: 'INTERNAL_ERROR', message }) }],
  };
}

function resolveCombinedSignal(
  extra: RequestHandlerExtra<ServerRequest, ServerNotification>,
  getRequestAbortSignal?: (requestId: RequestId) => AbortSignal | undefined,
): AbortSignal {
  const httpSignal = getRequestAbortSignal?.(extra.requestId);
  if (!httpSignal) {
    return extra.signal;
  }
  return AbortSignal.any([extra.signal, httpSignal]);
}

function buildProgressCallback(
  extra: RequestHandlerExtra<ServerRequest, ServerNotification>,
  signal: AbortSignal,
): RunProgressCallback | undefined {
  const progressToken = extra._meta?.progressToken;
  if (progressToken === undefined) {
    return undefined;
  }
  return async ({ runId, elapsedSec }) => {
    if (signal.aborted) {
      return;
    }
    try {
      await extra.sendNotification({
        method: 'notifications/progress',
        params: {
          progressToken,
          progress: elapsedSec,
          message: `run ${runId} still running (${elapsedSec}s elapsed)`,
        },
      });
    } catch {
      // Ignore notification delivery errors if the stream closed mid-wait
    }
  };
}

export function registerAgentTools(options: RegisterAgentToolsOptions): void {
  const {
    mcpServer,
    agentRunManager,
    workspaceId,
    progressIntervalMs,
    getRequestAbortSignal,
    releaseRequestAbortSignal,
  } = options;

  mcpServer.registerTool(
    'list_providers',
    {
      title: 'List Providers',
      description:
        'List configured Provider Profiles, their availability, authentication status, default model/effort, and cached model catalog (commands, args, and secrets are never exposed).',
      outputSchema: McpListProvidersOutputSchema,
    },
    async () => {
      try {
        const providers = await agentRunManager.listProviders(workspaceId);
        return buildToolSuccess({ providers });
      } catch (err) {
        return buildToolError(err);
      }
    },
  );

  mcpServer.registerTool(
    'create_agent',
    {
      title: 'Create Agent',
      description:
        'Create a new durable Singularity Agent on a Provider Profile and execute an initial prompt Run. Supports sync execution (with non-cancelling background fallback on timeout) or async: true fan-out.',
      inputSchema: McpCreateAgentInputSchema,
      outputSchema: McpRunResultSchema,
    },
    async (args, extra) => {
      const signal = resolveCombinedSignal(extra, getRequestAbortSignal);
      const onProgress = buildProgressCallback(extra, signal);
      try {
        const execution = await agentRunManager.createHarnessAgent(workspaceId, args, {
          signal,
          onProgress,
          ...(progressIntervalMs !== undefined ? { progressIntervalMs } : {}),
        });
        return buildToolSuccess(execution.result);
      } catch (err) {
        return buildToolError(err);
      } finally {
        releaseRequestAbortSignal?.(extra.requestId);
      }
    },
  );

  mcpServer.registerTool(
    'resume_agent',
    {
      title: 'Resume Agent',
      description:
        'Execute a follow-up prompt Run on an existing Singularity Agent. Rejects with agent_busy if a Run is already active or AGENT_ARCHIVED if archived.',
      inputSchema: McpResumeAgentInputSchema,
      outputSchema: McpRunResultSchema,
    },
    async (args, extra) => {
      const signal = resolveCombinedSignal(extra, getRequestAbortSignal);
      const onProgress = buildProgressCallback(extra, signal);
      try {
        const execution = await agentRunManager.resumeHarnessAgent(workspaceId, args, {
          signal,
          onProgress,
          ...(progressIntervalMs !== undefined ? { progressIntervalMs } : {}),
        });
        return buildToolSuccess(execution.result);
      } catch (err) {
        return buildToolError(err);
      } finally {
        releaseRequestAbortSignal?.(extra.requestId);
      }
    },
  );

  mcpServer.registerTool(
    'get_run',
    {
      title: 'Get Run',
      description:
        'Fetch status and final output for an Agent Run. Set wait_seconds (1 to 300) to long-poll until waiting_approval or a terminal state.',
      inputSchema: McpGetRunInputSchema,
      outputSchema: McpRunResultSchema,
    },
    async (args, extra) => {
      const signal = resolveCombinedSignal(extra, getRequestAbortSignal);
      const onProgress = buildProgressCallback(extra, signal);
      const clampedWaitSec = Math.min(Math.max(args.wait_seconds ?? 0, 0), 300);
      try {
        if (clampedWaitSec > 0) {
          const waited = await agentRunManager.waitForRun(
            workspaceId,
            args.run_id,
            clampedWaitSec * 1000,
            signal,
            onProgress,
            ...(progressIntervalMs !== undefined ? [{ progressIntervalMs }] : []),
          );
          const result =
            (await agentRunManager.getRunResult(workspaceId, waited.run.id)) ??
            agentRunManager.formatMcpRunResult(waited.run, {
              pendingApproval: waited.pendingApproval,
            });
          return buildToolSuccess(result);
        }

        const result = await agentRunManager.getRunResult(workspaceId, args.run_id);
        if (!result) {
          throw new CodeSessionError(404, 'NOT_FOUND', `Run not found: ${args.run_id}`);
        }
        return buildToolSuccess(result);
      } catch (err) {
        return buildToolError(err);
      } finally {
        releaseRequestAbortSignal?.(extra.requestId);
      }
    },
  );

  mcpServer.registerTool(
    'list_agents',
    {
      title: 'List Agents',
      description:
        'List recent and active Singularity Agents with optional filtering by provider, status, harness_name, or cwd.',
      inputSchema: McpListAgentsInputSchema,
      outputSchema: McpListAgentsOutputSchema,
    },
    async (args) => {
      try {
        const agents = await agentRunManager.listHarnessAgents(workspaceId, args);
        return buildToolSuccess({ agents });
      } catch (err) {
        return buildToolError(err);
      }
    },
  );

  mcpServer.registerTool(
    'cancel_run',
    {
      title: 'Cancel Run',
      description: 'Cancel an active Agent Run cleanly.',
      inputSchema: McpCancelRunInputSchema,
      outputSchema: McpCancelRunOutputSchema,
    },
    async (args) => {
      try {
        const result = await agentRunManager.cancelRun(workspaceId, args.run_id);
        return buildToolSuccess(result);
      } catch (err) {
        return buildToolError(err);
      }
    },
  );
}
