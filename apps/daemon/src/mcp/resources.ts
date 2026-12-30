import { ResourceTemplate, type McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  ErrorCode,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  McpError,
  SubscribeRequestSchema,
  UnsubscribeRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { AgentRunManager } from '../code/agent-run-manager.js';
import {
  ORCHESTRATE_SKILL_MARKDOWN,
  ORCHESTRATE_SKILL_NAME,
  ORCHESTRATE_SKILL_RESOURCE_URI,
} from './orchestrate-skill.js';

const RUN_RESOURCE_PREFIX = 'singularity://runs/';
const RESOURCE_NOT_FOUND_ERROR_CODE = -32002;

export function runResourceUri(runId: string): string {
  return `${RUN_RESOURCE_PREFIX}${runId}`;
}

function parseRunResourceUri(uri: string): string | null {
  if (!uri.startsWith(RUN_RESOURCE_PREFIX)) {
    return null;
  }
  const runId = uri.slice(RUN_RESOURCE_PREFIX.length);
  if (!runId || runId.includes('/')) {
    return null;
  }
  return runId;
}

export class ResourceSubscriptionTracker {
  private readonly refCounts = new Map<string, number>();

  public subscribe(uri: string): void {
    this.refCounts.set(uri, (this.refCounts.get(uri) ?? 0) + 1);
  }

  public unsubscribe(uri: string): void {
    const current = this.refCounts.get(uri) ?? 0;
    if (current <= 1) {
      this.refCounts.delete(uri);
    } else {
      this.refCounts.set(uri, current - 1);
    }
  }

  public has(uri: string): boolean {
    return (this.refCounts.get(uri) ?? 0) > 0;
  }

  public get size(): number {
    return this.refCounts.size;
  }

  public clear(): void {
    this.refCounts.clear();
  }
}

interface RegisterAgentResourcesOptions {
  mcpServer: McpServer;
  agentRunManager: AgentRunManager;
  workspaceId: string;
  subscriptions: ResourceSubscriptionTracker;
}

export function registerAgentResourcesAndPrompts(options: RegisterAgentResourcesOptions): void {
  const { mcpServer, agentRunManager, workspaceId, subscriptions } = options;

  mcpServer.registerResource(
    'run',
    new ResourceTemplate('singularity://runs/{run_id}', { list: undefined }),
    {
      title: 'Agent Run State',
      description:
        'Compact status and final output of an Agent Run; subscribable for push notifications on waiting_approval and terminal states.',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const uriText = uri.toString();
      const rawVar = variables.run_id;
      const runId =
        typeof rawVar === 'string' && rawVar.length > 0 ? rawVar : parseRunResourceUri(uriText);
      if (!runId) {
        throw new McpError(RESOURCE_NOT_FOUND_ERROR_CODE, `Resource not found: ${uriText}`, {
          uri: uriText,
        });
      }

      const result = await agentRunManager.getRunResult(workspaceId, runId);
      if (!result) {
        throw new McpError(RESOURCE_NOT_FOUND_ERROR_CODE, `Resource not found: ${uriText}`, {
          uri: uriText,
        });
      }

      return {
        contents: [
          {
            uri: uriText,
            mimeType: 'application/json',
            text: JSON.stringify(result),
          },
        ],
      };
    },
  );

  mcpServer.registerResource(
    ORCHESTRATE_SKILL_NAME,
    ORCHESTRATE_SKILL_RESOURCE_URI,
    {
      title: 'Singularity Orchestration Playbook',
      description:
        'Playbook for coordinating Agents and Runs with async fan-out/fan-in, Worktree lock handling, timeout fallback, and Autonomy Policy guidance.',
      mimeType: 'text/markdown',
    },
    async () => ({
      contents: [
        {
          uri: ORCHESTRATE_SKILL_RESOURCE_URI,
          mimeType: 'text/markdown',
          text: ORCHESTRATE_SKILL_MARKDOWN,
        },
      ],
    }),
  );

  mcpServer.server.setRequestHandler(SubscribeRequestSchema, async (request) => {
    const uri = request.params.uri;
    if (!parseRunResourceUri(uri)) {
      throw new McpError(ErrorCode.InvalidParams, `Unsupported resource URI: ${uri}`);
    }
    subscriptions.subscribe(uri);
    return {};
  });

  mcpServer.server.setRequestHandler(UnsubscribeRequestSchema, async (request) => {
    subscriptions.unsubscribe(request.params.uri);
    return {};
  });

  mcpServer.server.registerCapabilities({ prompts: {} });

  mcpServer.server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: [
      {
        name: ORCHESTRATE_SKILL_NAME,
        title: 'Singularity Orchestrate',
        description:
          'Load the singularity-orchestrate playbook for coordinating Agents and Runs safely.',
        arguments: [
          {
            name: 'goal',
            description: 'Optional task or workflow goal to apply the orchestration playbook to.',
            required: false,
          },
        ],
      },
    ],
  }));

  mcpServer.server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    if (request.params.name !== ORCHESTRATE_SKILL_NAME) {
      throw new McpError(ErrorCode.InvalidParams, `Prompt ${request.params.name} not found`);
    }

    const messages: Array<{
      role: 'user';
      content: { type: 'text'; text: string };
    }> = [
      {
        role: 'user',
        content: {
          type: 'text',
          text: ORCHESTRATE_SKILL_MARKDOWN,
        },
      },
    ];

    const goal = request.params.arguments?.goal?.trim();
    if (goal) {
      messages.push({
        role: 'user',
        content: {
          type: 'text',
          text: `Apply this playbook to the following goal:\n\n${goal}`,
        },
      });
    }

    return {
      description: 'Playbook for orchestrating Agents and Runs via Singularity MCP.',
      messages,
    };
  });
}
