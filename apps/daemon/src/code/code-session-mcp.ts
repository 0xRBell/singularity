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
    name: 'spawn_code_session',
    description:
      'Spawn 1–12 child Code Sessions with snapshot Briefs. Supervised parents raise one editable split Approval. Auto parents spawn immediately. Overlapping owns paths warn and do not block.',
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
      'Archive a finished, idle direct child Code Session (Agent), removing its clean managed Worktrees while preserving its transcript and Pull Request bindings. Refuses if the target is not a direct child, is running/waiting approval, or has uncommitted changes.',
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
