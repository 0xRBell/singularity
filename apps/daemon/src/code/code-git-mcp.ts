import crypto from 'node:crypto';
import { Hono } from 'hono';
import { extractBearerToken } from '../auth.js';
import type { CodeSessionOrchestrator } from './code-session-orchestrator.js';

export interface CodeGitSessionContext {
  workspaceId: string;
  codeSessionId: string;
}

interface JsonRpcIncoming {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const CODE_GIT_TOOL_DEFINITIONS = [
  {
    name: 'fetch_worktree',
    description:
      'Fetch latest refs from origin for a writable mounted Worktree using host git credentials (outside the sandbox). Updates `origin/*` remote-tracking refs without modifying the working tree or local branches.',
    inputSchema: {
      type: 'object',
      properties: {
        worktreeId: {
          type: 'string',
          description:
            'Optional mounted Worktree ID. Defaults to the session primary writable Worktree when omitted.',
        },
        branch: {
          type: 'string',
          description:
            'Optional remote branch name on origin to fetch (e.g. "main" or a feature branch). Omit to fetch all remote branches.',
        },
        prune: {
          type: 'boolean',
          description:
            'Optional. When true, passes `--prune` to remove stale remote-tracking refs under `origin/*`.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'pull_worktree_branch',
    description:
      'Pull updates from origin into the current branch of a writable mounted Worktree using host git credentials (outside the sandbox). Defaults to `--ff-only` so it never creates merge commits or discards uncommitted work; set `rebase: true` to run `git pull --rebase`. Refuses dirty worktrees and detached HEAD.',
    inputSchema: {
      type: 'object',
      properties: {
        worktreeId: {
          type: 'string',
          description:
            'Optional mounted Worktree ID. Defaults to the session primary writable Worktree when omitted.',
        },
        branch: {
          type: 'string',
          description:
            'Optional remote branch name on origin to pull (defaults to the current checked-out branch name).',
        },
        rebase: {
          type: 'boolean',
          description:
            'Optional. When true, runs `git pull --rebase` instead of the default `--ff-only`.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'push_worktree_branch',
    description:
      'Push a writable mounted Worktree branch to origin using the host git credentials (outside the sandbox). Set force: true after a rebase to run `git push --force-with-lease` (always requires human approval). Refuses to push the Project default branch or a detached HEAD.',
    inputSchema: {
      type: 'object',
      properties: {
        worktreeId: {
          type: 'string',
          description:
            'Optional mounted Worktree ID. Defaults to the session primary writable Worktree when omitted.',
        },
        force: {
          type: 'boolean',
          description:
            'Optional. When true, runs `git push --force-with-lease` (e.g. after rebasing a feature branch). Always requires human approval; default branch and detached HEAD remain refused.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'open_pull_request',
    description:
      'Create a new GitHub pull request (or update the existing open PR) for a writable mounted Worktree branch using host gh credentials (outside the sandbox). Set pushFirst: true to push the branch before opening the PR; also set forcePush: true after a rebase to push with `--force-with-lease` (always requires human approval).',
    inputSchema: {
      type: 'object',
      properties: {
        worktreeId: {
          type: 'string',
          description:
            'Optional mounted Worktree ID. Defaults to the session primary writable Worktree when omitted.',
        },
        title: {
          type: 'string',
          description: 'Pull request title.',
        },
        body: {
          type: 'string',
          description: 'Optional Markdown pull request body.',
        },
        draft: {
          type: 'boolean',
          description: 'Open as a draft PR (only applies when creating a new PR).',
        },
        base: {
          type: 'string',
          description: 'Optional base branch (defaults to the Project default branch).',
        },
        pushFirst: {
          type: 'boolean',
          description: 'Push the current branch to origin before creating/updating the PR.',
        },
        forcePush: {
          type: 'boolean',
          description:
            'When pushFirst is true, push with `--force-with-lease` (e.g. after a rebase). Always requires human approval.',
        },
      },
      required: ['title'],
      additionalProperties: false,
    },
  },
] as const;

export const CODE_GIT_MCP_SERVER_NAME = 'singularity-code-git';

/**
 * Minimal, session-scoped MCP server exposing only host-side `fetch_worktree`,
 * `pull_worktree_branch`, `push_worktree_branch`, and `open_pull_request` to
 * Code Sessions. Keeps `~/.ssh` and `~/.config/gh` denied inside Seatbelt and
 * never exposes Bot/Workspace harness tools to Code Sessions.
 */
export class CodeGitMcpServer {
  private readonly sessions = new Map<string, CodeGitSessionContext>();
  private orchestrator: CodeSessionOrchestrator | null = null;

  public setCodeSessionOrchestrator(orchestrator: CodeSessionOrchestrator): void {
    this.orchestrator = orchestrator;
  }

  public issueToken(context: CodeGitSessionContext): string {
    const token = `cgm_${crypto.randomBytes(24).toString('base64url')}`;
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
        return c.json(
          {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error' },
          },
          400,
        );
      }

      const response = await this.handleJsonRpc(token, body);
      if (response === null) {
        return c.body(null, 202);
      }
      return c.json(response, 200);
    });

    return router;
  }

  public async handleJsonRpc(
    token: string,
    payload: unknown,
  ): Promise<Record<string, unknown> | null> {
    const session = this.sessions.get(token);
    if (!session) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: 'Unauthorized code-git MCP token' },
      };
    }

    if (!payload || typeof payload !== 'object') {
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
          serverInfo: { name: CODE_GIT_MCP_SERVER_NAME, version: '0.1.0' },
        },
      };
    }

    if (req.method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: CODE_GIT_TOOL_DEFINITIONS,
        },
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
      return {
        jsonrpc: '2.0',
        id,
        result,
      };
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${String(req.method ?? '')}` },
    };
  }

  private async executeTool(
    session: CodeGitSessionContext,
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
      const rawWorktreeId =
        typeof args.worktreeId === 'string' && args.worktreeId.trim()
          ? args.worktreeId.trim()
          : undefined;
      const resolvedWorktreeId = await this.orchestrator.resolveWritableWorktreeIdForSession(
        session.workspaceId,
        session.codeSessionId,
        rawWorktreeId,
      );

      if (toolName === 'fetch_worktree') {
        if (args.branch !== undefined && typeof args.branch !== 'string') {
          throw new Error('fetch_worktree branch must be a string');
        }
        if (args.prune !== undefined && typeof args.prune !== 'boolean') {
          throw new Error('fetch_worktree prune must be a boolean');
        }
        const branch = typeof args.branch === 'string' ? args.branch.trim() : undefined;
        if (args.branch !== undefined && !branch) {
          throw new Error('fetch_worktree branch must be a non-empty string when provided');
        }
        const res = await this.orchestrator.fetchWorktree(
          session.workspaceId,
          session.codeSessionId,
          resolvedWorktreeId,
          {
            ...(branch ? { branch } : {}),
            ...(args.prune === true ? { prune: true } : {}),
          },
          { actorKind: 'provider' },
        );
        return {
          content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
          structured: res,
        };
      }

      if (toolName === 'pull_worktree_branch') {
        if (args.branch !== undefined && typeof args.branch !== 'string') {
          throw new Error('pull_worktree_branch branch must be a string');
        }
        if (args.rebase !== undefined && typeof args.rebase !== 'boolean') {
          throw new Error('pull_worktree_branch rebase must be a boolean');
        }
        const branch = typeof args.branch === 'string' ? args.branch.trim() : undefined;
        if (args.branch !== undefined && !branch) {
          throw new Error('pull_worktree_branch branch must be a non-empty string when provided');
        }
        const res = await this.orchestrator.pullWorktreeBranch(
          session.workspaceId,
          session.codeSessionId,
          resolvedWorktreeId,
          {
            ...(branch ? { branch } : {}),
            ...(args.rebase === true ? { rebase: true } : {}),
          },
          { actorKind: 'provider' },
        );
        return {
          content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
          structured: res,
        };
      }

      if (toolName === 'push_worktree_branch') {
        if (args.force !== undefined && typeof args.force !== 'boolean') {
          throw new Error('push_worktree_branch force must be a boolean');
        }
        const res = await this.orchestrator.pushWorktreeBranch(
          session.workspaceId,
          session.codeSessionId,
          resolvedWorktreeId,
          {
            actorKind: 'provider',
            ...(args.force === true ? { force: true } : {}),
          },
        );
        return {
          content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
          structured: res,
        };
      }

      if (toolName === 'open_pull_request') {
        const title = typeof args.title === 'string' ? args.title.trim() : '';
        if (!title) {
          throw new Error('open_pull_request requires a non-empty title');
        }
        if (args.forcePush !== undefined && typeof args.forcePush !== 'boolean') {
          throw new Error('open_pull_request forcePush must be a boolean');
        }
        if (args.forcePush === true && args.pushFirst !== true) {
          throw new Error('open_pull_request forcePush requires pushFirst: true');
        }
        const res = await this.orchestrator.openOrEditPullRequest(
          session.workspaceId,
          session.codeSessionId,
          resolvedWorktreeId,
          {
            title,
            ...(typeof args.body === 'string' ? { body: args.body } : {}),
            ...(typeof args.draft === 'boolean' ? { draft: args.draft } : {}),
            ...(typeof args.base === 'string' && args.base.trim()
              ? { base: args.base.trim() }
              : {}),
            ...(typeof args.pushFirst === 'boolean' ? { pushFirst: args.pushFirst } : {}),
            ...(args.forcePush === true ? { forcePush: true } : {}),
          },
          { actorKind: 'provider' },
        );
        return {
          content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
          structured: res,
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
