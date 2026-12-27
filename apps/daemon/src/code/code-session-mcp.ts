import crypto from 'node:crypto';
import { Hono } from 'hono';
import { extractBearerToken } from '../auth.js';
import type { CodeSessionOrchestrator } from './code-session-orchestrator.js';
import { CodeSessionError } from './code-session-error.js';

export interface CodeSessionMcpContext {
  workspaceId: string;
  codeSessionId: string;
}

interface JsonRpcIncoming {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const CODE_SESSION_TOOL_DEFINITIONS = [
  {
    name: 'list_providers',
    description:
      'List configured Provider Profiles in this Workspace along with their default/child-default models and probed model/effort catalog IDs. Call this before overriding providerProfileId, model, or effort on spawn_code_session.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'list_children',
    description:
      'List your direct child Agents with their status, branch, committed change summary, Checklist progress, Pull Request bindings, and pending Approval count.',
    inputSchema: {
      type: 'object',
      properties: {
        includeArchived: {
          type: 'boolean',
          description: 'Include archived direct children (default false).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'read_child_session',
    description:
      'Read structured status metadata, mounted Worktrees, committed branch summary, Pull Request bindings, Checklist progress, and recent message summaries for a direct child Agent. Refuses non-direct children.',
    inputSchema: {
      type: 'object',
      properties: {
        targetCodeSessionId: {
          type: 'string',
          description: 'ID of a direct child Agent.',
        },
      },
      required: ['targetCodeSessionId'],
      additionalProperties: false,
    },
  },
  {
    name: 'spawn_code_session',
    description:
      'Spawn 1–12 child Agents with snapshot Briefs. Each repo-mounted child gets its own fresh branch and managed Worktree branched from baseBranch (defaulting to the Project default branch). Supervised parents raise one editable split Approval; Auto parents spawn immediately. Overlapping owns paths warn and do not block. Omit providerProfileId/model/effort to use configured defaults, or use exact IDs from list_providers.',
    inputSchema: {
      type: 'object',
      properties: {
        children: {
          type: 'array',
          minItems: 1,
          maxItems: 12,
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              projectId: { type: 'string' },
              baseBranch: { type: 'string' },
              providerProfileId: { type: 'string' },
              model: { type: ['string', 'null'] },
              effort: { type: ['string', 'null'] },
              brief: {
                type: 'object',
                properties: {
                  goal: { type: 'string' },
                  projectId: { type: 'string' },
                  baseBranch: { type: 'string' },
                  owns: { type: 'array', items: { type: 'string' } },
                  constraints: { type: 'array', items: { type: 'string' } },
                  acceptanceCheck: { type: 'string' },
                  sharedDecisions: { type: 'array', items: { type: 'string' } },
                  skills: { type: 'array', items: { type: 'string' } },
                  delivery: {
                    type: 'string',
                    enum: ['open_pr', 'draft_pr', 'branch_only', 'none'],
                  },
                },
                required: ['goal', 'owns', 'constraints', 'acceptanceCheck', 'sharedDecisions'],
                additionalProperties: false,
              },
              branch: { type: 'string' },
            },
            required: ['title', 'brief'],
            additionalProperties: false,
          },
        },
      },
      required: ['children'],
      additionalProperties: false,
    },
  },
  {
    name: 'message_code_session',
    description:
      'Send a counterpart message to a direct parent or direct child Code Session. Sibling, ancestor-skipping, and cross-tree IDs are refused.',
    inputSchema: {
      type: 'object',
      properties: {
        targetCodeSessionId: { type: 'string' },
        contentMd: { type: 'string' },
      },
      required: ['targetCodeSessionId', 'contentMd'],
      additionalProperties: false,
    },
  },
  {
    name: 'message_manager',
    description:
      'Escalate a blocker or send a concise status update upward from a Bot-managed root Code Session to its managing Bot. Refused on child Code Sessions or unowned roots.',
    inputSchema: {
      type: 'object',
      properties: {
        contentMd: { type: 'string' },
        kind: { type: 'string', enum: ['escalation', 'update'] },
      },
      required: ['contentMd'],
      additionalProperties: false,
    },
  },
  {
    name: 'archive_code_session',
    description:
      'Archive a finished, idle direct child Agent, removing its clean managed Worktrees while preserving its transcript and Pull Request bindings. Refuses if the target is not a direct child, is running/waiting approval, has uncommitted changes, has an OPEN Pull Request, or has unpushed/unmerged local commits.',
    inputSchema: {
      type: 'object',
      properties: {
        targetCodeSessionId: { type: 'string' },
      },
      required: ['targetCodeSessionId'],
      additionalProperties: false,
    },
  },
] as const;

export const CODE_SESSION_MCP_SERVER_NAME = 'singularity-code-session';

/**
 * Session-scoped MCP server exposing spawn_code_session and message_code_session
 * to Code Sessions. Never injects singularity-harness tools.
 */
export class CodeSessionMcpServer {
  private readonly sessions = new Map<string, CodeSessionMcpContext>();
  private orchestrator: CodeSessionOrchestrator | null = null;

  public setCodeSessionOrchestrator(orchestrator: CodeSessionOrchestrator): void {
    this.orchestrator = orchestrator;
  }

  public issueToken(context: CodeSessionMcpContext): string {
    const token = `csm_${crypto.randomBytes(24).toString('base64url')}`;
    this.sessions.set(token, context);
    return token;
  }

  public revokeToken(token: string | undefined): void {
    if (!token) return;
    this.sessions.delete(token);
  }

  public createRoutes(): Hono {
    const router = new Hono();

    router.post('/', async (c) => {
      const token = extractBearerToken(c.req.header('authorization'));
      if (!token || !this.sessions.has(token)) {
        return c.json({ error: 'Unauthorized' }, 401);
      }

      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'Invalid JSON' }, 400);
      }

      const session = this.sessions.get(token)!;
      const response = await this.handleJsonRpc(session, body);
      if (response === null) {
        return c.body(null, 204);
      }
      return c.json(response);
    });

    return router;
  }

  private async handleJsonRpc(
    session: CodeSessionMcpContext,
    payload: unknown,
  ): Promise<Record<string, unknown> | null> {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid JSON-RPC request' },
      };
    }

    const req = payload as JsonRpcIncoming;
    const id = req.id ?? null;

    if (req.method === 'notifications/initialized' || req.method === 'initialized') {
      return null;
    }

    if (req.method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: CODE_SESSION_MCP_SERVER_NAME, version: '0.1.0' },
        },
      };
    }

    if (req.method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: { tools: CODE_SESSION_TOOL_DEFINITIONS },
      };
    }

    if (req.method === 'tools/call') {
      const params = req.params ?? {};
      const toolName = typeof params.name === 'string' ? params.name : '';
      const args =
        params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {};
      const result = await this.executeTool(session, toolName, args);
      return { jsonrpc: '2.0', id, result };
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${String(req.method ?? '')}` },
    };
  }

  private async executeTool(
    session: CodeSessionMcpContext,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!this.orchestrator) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'CodeSessionOrchestrator is not available' }],
      };
    }

    try {
      if (toolName === 'list_providers') {
        const result = await this.orchestrator.listProviderProfilesForAgent(session.workspaceId);
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          structured: result,
        };
      }

      if (toolName === 'list_children') {
        const includeArchived = args.includeArchived === true;
        const result = await this.orchestrator.listDirectChildrenForParent(
          session.workspaceId,
          session.codeSessionId,
          { includeArchived },
        );
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          structured: result,
        };
      }

      if (toolName === 'read_child_session') {
        const targetCodeSessionId =
          typeof args.targetCodeSessionId === 'string' ? args.targetCodeSessionId.trim() : '';
        if (!targetCodeSessionId) {
          throw new CodeSessionError(
            400,
            'INVALID_STATE',
            'read_child_session requires targetCodeSessionId',
          );
        }
        const result = await this.orchestrator.readDirectChildForParent(
          session.workspaceId,
          session.codeSessionId,
          targetCodeSessionId,
        );
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          structured: result,
        };
      }

      if (toolName === 'spawn_code_session') {
        const parent = await this.orchestrator.getCodeSession(
          session.workspaceId,
          session.codeSessionId,
        );
        if (!parent) {
          throw new CodeSessionError(404, 'NOT_FOUND', 'Code Session not found');
        }
        const result = await this.orchestrator.spawnChildren(
          session.workspaceId,
          session.codeSessionId,
          args,
          {
            caller: 'tool',
            autonomous: parent.codeSession.autonomyPolicy === 'code_loose',
          },
        );
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          structured: result,
        };
      }

      if (toolName === 'message_code_session') {
        const targetCodeSessionId =
          typeof args.targetCodeSessionId === 'string' ? args.targetCodeSessionId.trim() : '';
        const contentMd = typeof args.contentMd === 'string' ? args.contentMd.trim() : '';
        if (!targetCodeSessionId || !contentMd) {
          throw new CodeSessionError(
            400,
            'INVALID_STATE',
            'message_code_session requires targetCodeSessionId and contentMd',
          );
        }
        const result = await this.orchestrator.messageCodeSession(
          session.workspaceId,
          session.codeSessionId,
          targetCodeSessionId,
          contentMd,
        );
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          structured: result,
        };
      }

      if (toolName === 'message_manager') {
        const contentMd = typeof args.contentMd === 'string' ? args.contentMd.trim() : '';
        const rawKind = args.kind;
        const kind: 'escalation' | 'update' =
          rawKind === 'update' ? 'update' : 'escalation';
        if (!contentMd) {
          throw new CodeSessionError(
            400,
            'INVALID_STATE',
            'message_manager requires non-empty contentMd',
          );
        }
        const result = await this.orchestrator.messageManager(
          session.workspaceId,
          session.codeSessionId,
          contentMd,
          kind,
        );
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          structured: result,
        };
      }

      if (toolName === 'archive_code_session') {
        const targetCodeSessionId =
          typeof args.targetCodeSessionId === 'string' ? args.targetCodeSessionId.trim() : '';
        if (!targetCodeSessionId) {
          throw new CodeSessionError(
            400,
            'INVALID_STATE',
            'archive_code_session requires targetCodeSessionId',
          );
        }
        const result = await this.orchestrator.archiveChildCodeSession(
          session.workspaceId,
          session.codeSessionId,
          targetCodeSessionId,
        );
        const payload = {
          codeSessionId: result.codeSession.id,
          status: result.codeSession.status,
          removedWorktreeIds: result.removedWorktreeIds,
          ...(result.alreadyArchived ? { alreadyArchived: true } : {}),
        };
        return {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
          structured: payload,
        };
      }

      return {
        isError: true,
        content: [{ type: 'text', text: `Unknown tool: ${toolName}` }],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        isError: true,
        content: [{ type: 'text', text: msg }],
      };
    }
  }
}
