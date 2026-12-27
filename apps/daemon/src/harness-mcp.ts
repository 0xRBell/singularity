import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Hono } from 'hono';
import {
  ServiceManifestSchema,
  ServiceSlugSchema,
  summarizeChecklistProgress,
} from '@singularity/contracts';
import {
  checkPathAccess,
  readGuardedTextFile,
  resolveRealPathSafe,
  writeGuardedTextFile,
  type IsolationPolicy,
} from '@singularity/acp';
import { assertPathWithin, type StorageProvider } from '@singularity/storage';
import type { ApprovalGate } from './approval-gate.js';
import { extractBearerToken } from './auth.js';
import type { ServiceManager } from './automation/service-manager.js';
import type { BotSdlcOrchestrator } from './bot-sdlc-orchestrator.js';
import type { CodeSessionOrchestrator } from './code/code-session-orchestrator.js';
import type { GitWorktreeService } from './code/git-worktree.js';
import {
  CONTROL_PLANE_TOOL_DEFINITIONS,
  executeControlPlaneTool,
  isControlPlaneTool,
  type HarnessControlPlaneDependencies,
} from './harness-control-plane.js';

export interface HarnessSessionContext {
  workspaceId: string;
  botId: string;
  botSlug: string;
  conversationId: string;
  messageId: string | null;
  traceId: string | null;
  hopCount: number;
  writableWorktreePaths?: string[];
  readOnlyWorktreePaths?: string[];
}

export interface HarnessPingResult {
  status: 'triggered' | 'paused_hop_limit';
  conversationId: string;
  targetBotSlug: string;
  turnId?: string;
  messageId?: string;
  traceId: string;
  hopCount: number;
  maxHops?: number;
}

export interface HarnessDelegationResult {
  status: 'completed' | 'failed' | 'paused_hop_limit';
  delegationId: string;
  targetBotId: string;
  targetBotSlug: string;
  targetConversationId?: string;
  targetMessageId?: string;
  summary?: string;
  error?: string;
  traceId: string;
  hopCount: number;
  maxHops?: number;
}

export interface HarnessOrchestratorCallbacks {
  pingBot(params: {
    session: HarnessSessionContext;
    targetBotSlug: string;
    message: string;
    channelId?: string;
    threadId?: string;
  }): Promise<HarnessPingResult>;
  delegateToBot(params: {
    session: HarnessSessionContext;
    targetBotSlug: string;
    task: string;
    providerProfileId?: string;
  }): Promise<HarnessDelegationResult>;
}

export interface HarnessMcpServerOptions {
  storage: StorageProvider;
  appInternalRoot: string;
  callbacks?: HarnessOrchestratorCallbacks;
  approvalGate?: ApprovalGate;
  serviceManager?: ServiceManager;
  codeSessionOrchestrator?: CodeSessionOrchestrator;
  botSdlcOrchestrator?: BotSdlcOrchestrator;
  gitWorktree?: GitWorktreeService;
  controlPlane?: Partial<Omit<HarnessControlPlaneDependencies, 'storage'>>;
}

interface JsonRpcIncoming {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const HARNESS_TOOL_DEFINITIONS = [
  {
    name: 'list_bots',
    description:
      'Discover peer Bots in the Workspace, including their @slug handles and role descriptions.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'ping_bot',
    description:
      'Explicitly hand off a task or message visibly to a peer Bot inside a Channel or Thread. Do not ping a peer already @-mentioned for the same request or when a task is complete.',
    inputSchema: {
      type: 'object',
      properties: {
        botSlug: {
          type: 'string',
          description: 'Handle/slug of the peer Bot (without leading @).',
        },
        message: {
          type: 'string',
          description: 'Message or instructions to deliver to the peer Bot.',
        },
        channelId: {
          type: 'string',
          description: 'Optional Channel conversation ID (defaults to current conversation).',
        },
        threadId: {
          type: 'string',
          description: 'Optional Thread conversation ID (overrides channelId if provided).',
        },
      },
      required: ['botSlug', 'message'],
      additionalProperties: false,
    },
  },
  {
    name: 'delegate_to_bot',
    description:
      'Delegate a focused subtask to a peer Bot in its Direct Chat and await its structured summary response. Primarily for Direct Chat coordination; in Channels or Threads, do NOT call this unless the human explicitly asks you to delegate to or consult that peer, and never delegate work already assigned to a peer @-mentioned in the same message.',
    inputSchema: {
      type: 'object',
      properties: {
        botSlug: {
          type: 'string',
          description: 'Handle/slug of the peer Bot (without leading @).',
        },
        task: {
          type: 'string',
          description: 'Focused task description for the peer Bot.',
        },
        providerProfileId: {
          type: 'string',
          description: 'Optional Provider Profile ID override for this delegated subtask.',
        },
      },
      required: ['botSlug', 'task'],
      additionalProperties: false,
    },
  },
  {
    name: 'workspace_browse',
    description:
      'List accessible paths in shared/, services/, your Bot home (memory/, artifacts/, skills/, private/), and peer Bot homes while strictly respecting private/ exclusions.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          enum: ['shared', 'self', 'peers', 'all'],
          description: 'Scope of workspace paths to browse (default: "all").',
        },
        path: {
          type: 'string',
          description: 'Optional workspace-relative subpath to inspect.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'read_text_file',
    description:
      'Read a UTF-8 text file inside the Workspace. Relative paths resolve from your Bot home. Peer homes outside private/ are readable. Paths outside the Workspace, peer private/, and ~/.singularity/ are denied. Prefer this over native Read.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Absolute path or path relative to your Bot home.',
        },
        line: {
          type: 'integer',
          minimum: 1,
          description: 'Optional 1-based start line.',
        },
        limit: {
          type: 'integer',
          minimum: 0,
          description: 'Optional maximum number of lines to return.',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'write_text_file',
    description:
      'Write a UTF-8 text file inside permitted Workspace paths (your home, shared/, services/). Peer homes are read-only. Paths outside the Workspace, peer private/, and ~/.singularity/ are denied. Prefer this over native Write.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Absolute path or path relative to your Bot home.',
        },
        content: {
          type: 'string',
          description: 'Full file contents to write.',
        },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_services',
    description:
      'List supervised deterministic Services registered in the Workspace, including their runtime status and localhost port.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'call_service',
    description:
      'Invoke a running Service by slug or id and HTTP path. Do not curl or guess its port.',
    inputSchema: {
      type: 'object',
      properties: {
        service: {
          type: 'string',
          description: 'Service slug or ID.',
        },
        endpoint: {
          type: 'string',
          description: 'HTTP path on the Service (e.g. "/items" or "/health").',
        },
        method: {
          type: 'string',
          enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
          description: 'HTTP method (default: "GET").',
        },
        body: {
          description: 'Optional JSON request body for non-GET methods.',
        },
      },
      required: ['service', 'endpoint'],
      additionalProperties: false,
    },
  },
  {
    name: 'propose_service',
    description:
      'Register, update, or start a Service from services/<slug>/service.json. This does not require approval. manage_service still asks before start, stop, restart, or delete. The manifest requires id, name, runtime (node | python | shell | binary), and command. args defaults to []. portMode "auto" injects PORT.',
    inputSchema: {
      type: 'object',
      properties: {
        slug: {
          type: 'string',
          description:
            'Service directory slug. The manifest must already exist at services/<slug>/service.json.',
        },
        action: {
          type: 'string',
          enum: ['register', 'update', 'start'],
          description:
            'register records the manifest. update refreshes it. start registers if needed and starts the process. None of these require approval.',
        },
      },
      required: ['slug', 'action'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_projects',
    description:
      'List all git Projects registered in this Workspace with their IDs, paths, default branches, and Worktree counts.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'list_code_sessions',
    description:
      'List Code Sessions in this Workspace with compact Checklist, Pull Request, and Approval summaries (optionally filtered by projectId, status, or mineOnly).',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: {
          type: 'string',
          description: 'Optional Project ID filter.',
        },
        status: {
          type: 'string',
          enum: ['active', 'archived', 'all'],
          description: 'Filter by Code Session status (default: active).',
        },
        mineOnly: {
          type: 'boolean',
          description: 'When true, list only Code Sessions managed by this Bot.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'register_project',
    description:
      'Propose registering a local git repository as a Project. Raises a pending human Approval — the Project is not created until the human approves it.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Absolute path (or ~-prefixed path) to a non-bare git repository.',
        },
        name: {
          type: 'string',
          description: 'Optional display name for the Project (defaults to repository directory name).',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'launch_code_session',
    description:
      'Dispatch 1–12 task-scoped Agents with snapshot Briefs and optional Skills. Provide projectId for repository work on an isolated Worktree, or omit projectId to spawn a repo-less fresh-context Agent (for research, analysis, writing, or MCP workflows). Raises one editable code_dispatch Approval for ask/workspace_auto Bots, or launches immediately in Auto for full_auto Bots (bounded by codeSpawnPause).',
    inputSchema: {
      type: 'object',
      properties: {
        sessions: {
          type: 'array',
          minItems: 1,
          maxItems: 12,
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              projectId: { type: 'string' },
              baseBranch: { type: 'string' },
              branch: { type: 'string' },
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
            },
            required: ['title', 'brief'],
            additionalProperties: false,
          },
        },
      },
      required: ['sessions'],
      additionalProperties: false,
    },
  },
  {
    name: 'steer_code_session',
    description:
      'Send a steering message to any Code Session (root or child) in a tree you manage. Cannot alter provider, model, effort, or autonomy policy. Returns immediately once the turn starts.',
    inputSchema: {
      type: 'object',
      properties: {
        codeSessionId: {
          type: 'string',
          description: 'ID of a Code Session in a tree you manage.',
        },
        message: {
          type: 'string',
          description: 'Steering message or follow-up instructions.',
        },
      },
      required: ['codeSessionId', 'message'],
      additionalProperties: false,
    },
  },
  {
    name: 'read_code_session',
    description:
      'Read structured status metadata, mounted Worktrees, PR status, compact diff summary, and recent message summaries for any Code Session in a tree you manage. Tool call streams and blocks are omitted.',
    inputSchema: {
      type: 'object',
      properties: {
        codeSessionId: {
          type: 'string',
          description: 'ID of the Code Session to inspect.',
        },
      },
      required: ['codeSessionId'],
      additionalProperties: false,
    },
  },
  {
    name: 'archive_code_session',
    description:
      'Archive a finished, idle Agent in a tree you manage, removing its clean managed Worktrees and clearing it from the active Agents list while preserving its transcript and Pull Request bindings. Refuses if the Agent (or any descendant) is running/waiting approval, has uncommitted changes, has an OPEN Pull Request, or has unpushed/unmerged local commits.',
    inputSchema: {
      type: 'object',
      properties: {
        codeSessionId: {
          type: 'string',
          description: 'ID of a finished Code Session in a tree you manage.',
        },
      },
      required: ['codeSessionId'],
      additionalProperties: false,
    },
  },
  ...CONTROL_PLANE_TOOL_DEFINITIONS,
] as const;

function assertAllowedKeys(
  args: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  toolName: string,
): void {
  const disallowed = Object.keys(args).filter((k) => !allowed.has(k));
  if (disallowed.length > 0) {
    throw new Error(
      `${toolName} received unsupported parameter(s): ${disallowed.join(', ')}`,
    );
  }
}

const LIST_PROJECTS_KEYS = new Set<string>([]);
const LIST_CODE_SESSIONS_KEYS = new Set(['projectId', 'status', 'mineOnly']);
const REGISTER_PROJECT_KEYS = new Set(['path', 'name']);
const LAUNCH_CODE_SESSION_KEYS = new Set(['sessions']);
const LAUNCH_SESSION_ENTRY_KEYS = new Set([
  'title',
  'projectId',
  'baseBranch',
  'branch',
  'providerProfileId',
  'model',
  'effort',
  'brief',
]);
const STEER_CODE_SESSION_KEYS = new Set(['codeSessionId', 'message']);
const READ_CODE_SESSION_KEYS = new Set(['codeSessionId']);
const ARCHIVE_CODE_SESSION_KEYS = new Set(['codeSessionId']);

export class HarnessMcpServer {
  private readonly sessions = new Map<string, HarnessSessionContext>();
  private callbacks?: HarnessOrchestratorCallbacks;
  private approvalGate?: ApprovalGate;
  private serviceManager?: ServiceManager;
  private codeSessionOrchestrator?: CodeSessionOrchestrator;
  private botSdlcOrchestrator?: BotSdlcOrchestrator;
  private gitWorktree?: GitWorktreeService;
  private controlPlaneDeps: Partial<Omit<HarnessControlPlaneDependencies, 'storage'>> = {};

  constructor(private readonly options: HarnessMcpServerOptions) {
    this.callbacks = options.callbacks;
    this.approvalGate = options.approvalGate;
    this.serviceManager = options.serviceManager;
    this.codeSessionOrchestrator = options.codeSessionOrchestrator;
    this.botSdlcOrchestrator = options.botSdlcOrchestrator;
    this.gitWorktree = options.gitWorktree;
    if (options.controlPlane) {
      this.controlPlaneDeps = { ...options.controlPlane };
    }
  }

  public setCallbacks(callbacks: HarnessOrchestratorCallbacks): void {
    this.callbacks = callbacks;
  }

  public setServiceDependencies(deps: {
    approvalGate: ApprovalGate;
    serviceManager: ServiceManager;
  }): void {
    this.approvalGate = deps.approvalGate;
    this.serviceManager = deps.serviceManager;
    this.controlPlaneDeps.approvalGate = deps.approvalGate;
    this.controlPlaneDeps.serviceManager = deps.serviceManager;
  }

  public setCodeSessionDependencies(deps: {
    codeSessionOrchestrator: CodeSessionOrchestrator;
    botSdlcOrchestrator?: BotSdlcOrchestrator;
    gitWorktree: GitWorktreeService;
  }): void {
    this.codeSessionOrchestrator = deps.codeSessionOrchestrator;
    if (deps.botSdlcOrchestrator) {
      this.botSdlcOrchestrator = deps.botSdlcOrchestrator;
    }
    this.gitWorktree = deps.gitWorktree;
  }

  public setControlPlaneDependencies(
    deps: Partial<Omit<HarnessControlPlaneDependencies, 'storage'>>,
  ): void {
    this.controlPlaneDeps = { ...this.controlPlaneDeps, ...deps };
    if (deps.approvalGate) {
      this.approvalGate = deps.approvalGate;
    }
    if (deps.serviceManager) {
      this.serviceManager = deps.serviceManager;
    }
  }

  public issueToken(context: HarnessSessionContext): string {
    const token = `hmcp_${crypto.randomBytes(24).toString('hex')}`;
    this.sessions.set(token, { ...context });
    return token;
  }

  public updateTurnContext(
    token: string,
    patch: Partial<
      Pick<HarnessSessionContext, 'conversationId' | 'messageId' | 'traceId' | 'hopCount'>
    >,
  ): void {
    const existing = this.sessions.get(token);
    if (!existing) return;
    this.sessions.set(token, { ...existing, ...patch });
  }

  public revokeToken(token: string): void {
    this.sessions.delete(token);
  }

  public getSessionContext(token: string): HarnessSessionContext | undefined {
    return this.sessions.get(token);
  }

  public async callTool(
    token: string,
    toolName: string,
    args: Record<string, unknown> = {},
  ): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean; structured?: unknown }> {
    const session = this.sessions.get(token);
    if (!session) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'Unauthorized harness session token' }],
      };
    }

    try {
      let data: unknown;
      switch (toolName) {
        case 'list_bots':
          data = await this.execListBots(session);
          break;
        case 'ping_bot':
          data = await this.execPingBot(session, args);
          break;
        case 'delegate_to_bot':
          data = await this.execDelegateToBot(session, args);
          break;
        case 'workspace_browse':
          data = await this.execWorkspaceBrowse(session, args);
          break;
        case 'read_text_file':
          data = await this.execReadTextFile(session, args);
          break;
        case 'write_text_file':
          data = await this.execWriteTextFile(session, args);
          break;
        case 'list_services':
          data = await this.execListServices(session);
          break;
        case 'call_service':
          data = await this.execCallService(session, args);
          break;
        case 'propose_service':
          data = await this.execProposeService(session, args);
          break;
        case 'list_projects':
          data = await this.execListProjects(session, args);
          break;
        case 'list_code_sessions':
          data = await this.execListCodeSessions(session, args);
          break;
        case 'register_project':
          data = await this.execRegisterProject(session, args);
          break;
        case 'launch_code_session':
          data = await this.execLaunchCodeSession(session, args);
          break;
        case 'steer_code_session':
          data = await this.execSteerCodeSession(session, args);
          break;
        case 'read_code_session':
          data = await this.execReadCodeSession(session, args);
          break;
        case 'archive_code_session':
          data = await this.execArchiveCodeSession(session, args);
          break;
        default:
          if (isControlPlaneTool(toolName)) {
            data = await executeControlPlaneTool(
              {
                storage: this.options.storage,
                approvalGate: this.approvalGate,
                serviceManager: this.serviceManager,
                ...this.controlPlaneDeps,
              },
              session,
              toolName,
              args,
            );
            break;
          }
          return {
            isError: true,
            content: [{ type: 'text', text: `Unknown tool: ${toolName}` }],
          };
      }

      return {
        content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
        structured: data,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        isError: true,
        content: [{ type: 'text', text: msg }],
      };
    }
  }

  public async handleJsonRpc(token: string, payload: unknown): Promise<Record<string, unknown> | null> {
    const session = this.sessions.get(token);
    if (!session) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: 'Unauthorized harness session token' },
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
          serverInfo: { name: 'singularity-harness', version: '0.1.0' },
        },
      };
    }

    if (req.method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: HARNESS_TOOL_DEFINITIONS,
        },
      };
    }

    if (req.method === 'tools/call') {
      const name = typeof req.params?.name === 'string' ? req.params.name : '';
      const rawArgs =
        req.params?.arguments && typeof req.params.arguments === 'object'
          ? (req.params.arguments as Record<string, unknown>)
          : {};
      if (!name) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'tools/call requires params.name' },
        };
      }
      const result = await this.callTool(token, name, rawArgs);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: result.content,
          ...(result.isError ? { isError: true } : {}),
        },
      };
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${String(req.method ?? '')}` },
    };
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

  private async execListBots(session: HarnessSessionContext) {
    const bots = await this.options.storage.repos.bots.list(session.workspaceId);
    return {
      selfBotSlug: session.botSlug,
      bots: bots.map((b) => ({
        id: b.id,
        slug: b.slug,
        name: b.name,
        description: b.description,
        defaultProviderProfileId: b.defaultProviderProfileId,
        isSelf: b.id === session.botId,
      })),
    };
  }

  private async execPingBot(
    session: HarnessSessionContext,
    args: Record<string, unknown>,
  ) {
    if (!this.callbacks) {
      throw new Error('Harness orchestrator callbacks are not registered');
    }
    const rawSlug = typeof args.botSlug === 'string' ? args.botSlug.trim().replace(/^@/, '') : '';
    const message = typeof args.message === 'string' ? args.message.trim() : '';
    const channelId = typeof args.channelId === 'string' ? args.channelId.trim() : undefined;
    const threadId = typeof args.threadId === 'string' ? args.threadId.trim() : undefined;

    if (!rawSlug || !message) {
      throw new Error('ping_bot requires non-empty botSlug and message');
    }

    return this.callbacks.pingBot({
      session,
      targetBotSlug: rawSlug.toLowerCase(),
      message,
      channelId: channelId || undefined,
      threadId: threadId || undefined,
    });
  }

  private async execDelegateToBot(
    session: HarnessSessionContext,
    args: Record<string, unknown>,
  ) {
    if (!this.callbacks) {
      throw new Error('Harness orchestrator callbacks are not registered');
    }
    const rawSlug = typeof args.botSlug === 'string' ? args.botSlug.trim().replace(/^@/, '') : '';
    const task = typeof args.task === 'string' ? args.task.trim() : '';
    const providerProfileId =
      typeof args.providerProfileId === 'string' && args.providerProfileId.trim().length > 0
        ? args.providerProfileId.trim()
        : undefined;

    if (!rawSlug || !task) {
      throw new Error('delegate_to_bot requires non-empty botSlug and task');
    }

    return this.callbacks.delegateToBot({
      session,
      targetBotSlug: rawSlug.toLowerCase(),
      task,
      providerProfileId,
    });
  }

  private async isolationPolicyFor(session: HarnessSessionContext): Promise<{
    policy: IsolationPolicy;
    cwd: string;
    realWsRoot: string;
  }> {
    const ws = await this.options.storage.repos.workspaces.getById(session.workspaceId);
    if (!ws?.rootPath) {
      throw new Error('Workspace root path is not initialized');
    }

    const realWsRoot = resolveRealPathSafe(ws.rootPath);
    const allBots = await this.options.storage.repos.bots.list(session.workspaceId, {
      includeArchived: true,
    });
    const otherBots = allBots.filter((b) => b.id !== session.botId);
    const botHomeDir = path.join(realWsRoot, 'bots', session.botSlug);
    const readOnlyExtraPaths = this.controlPlaneDeps.pluginManager
      ? await this.controlPlaneDeps.pluginManager.getReadOnlyUserLayerPaths(session.workspaceId)
      : [];

    const writableSet = new Set(session.writableWorktreePaths ?? []);
    const dynamicRoPaths = new Set<string>(session.readOnlyWorktreePaths ?? []);
    const [projects, activeSessions, allMounts, allWorktrees] = await Promise.all([
      this.options.storage.repos.projects.list(session.workspaceId),
      this.options.storage.repos.codeSessions.list(session.workspaceId, { status: 'active' }),
      this.options.storage.repos.codeSessions.listMountsByWorkspace(session.workspaceId),
      this.options.storage.repos.worktrees.listByWorkspace(session.workspaceId),
    ]);
    for (const proj of projects) {
      if (proj.rootPath) dynamicRoPaths.add(proj.rootPath);
    }
    const sessionById = new Map(activeSessions.map((s) => [s.id, s]));
    const ownedIds = new Set<string>();
    for (const cs of activeSessions) {
      let cur: typeof cs | undefined = cs;
      const visited = new Set<string>();
      while (cur && cur.parentCodeSessionId && !visited.has(cur.id)) {
        visited.add(cur.id);
        cur = sessionById.get(cur.parentCodeSessionId);
      }
      if ((cur?.linkedBotId ?? cs.linkedBotId) === session.botId) {
        ownedIds.add(cs.id);
      }
    }
    const wtById = new Map(allWorktrees.map((w) => [w.id, w]));
    for (const mount of allMounts) {
      if (!ownedIds.has(mount.codeSessionId)) continue;
      const wt = wtById.get(mount.worktreeId);
      if (wt?.path) dynamicRoPaths.add(wt.path);
    }
    const effectiveRoWorktreePaths = Array.from(dynamicRoPaths).filter(
      (p) => p && !writableSet.has(p),
    );

    return {
      policy: {
        workspaceRoot: realWsRoot,
        appInternalRoot: this.options.appInternalRoot,
        botHomeDir,
        botPrivateDir: path.join(botHomeDir, 'private'),
        otherBotHomes: otherBots.map((b) => path.join(realWsRoot, 'bots', b.slug)),
        otherBotPrivateDirs: otherBots.map((b) =>
          path.join(realWsRoot, 'bots', b.slug, 'private'),
        ),
        sharedDir: path.join(realWsRoot, 'shared'),
        extraReadWritePaths: [],
        ...(session.writableWorktreePaths && session.writableWorktreePaths.length > 0
          ? { writableWorktreePaths: session.writableWorktreePaths }
          : {}),
        ...(effectiveRoWorktreePaths.length > 0
          ? { readOnlyWorktreePaths: effectiveRoWorktreePaths }
          : {}),
        ...(readOnlyExtraPaths.length > 0 ? { readOnlyExtraPaths } : {}),
      },
      cwd: botHomeDir,
      realWsRoot,
    };
  }

  private async execReadTextFile(
    session: HarnessSessionContext,
    args: Record<string, unknown>,
  ) {
    const filePath = typeof args.path === 'string' ? args.path.trim() : '';
    if (!filePath) {
      throw new Error('read_text_file requires a non-empty path');
    }
    const line = args.line;
    const limit = args.limit;
    if (
      line !== undefined &&
      (typeof line !== 'number' || !Number.isInteger(line) || line < 1)
    ) {
      throw new Error('read_text_file line must be a positive integer');
    }
    if (
      limit !== undefined &&
      (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 0)
    ) {
      throw new Error('read_text_file limit must be a non-negative integer');
    }

    const { policy, cwd } = await this.isolationPolicyFor(session);
    const result = await readGuardedTextFile({
      targetPath: filePath,
      baseDir: cwd,
      policy,
      ...(typeof line === 'number' ? { line } : {}),
      ...(typeof limit === 'number' ? { limit } : {}),
    });
    return { path: result.resolvedPath, content: result.content };
  }

  private async execWriteTextFile(
    session: HarnessSessionContext,
    args: Record<string, unknown>,
  ) {
    const filePath = typeof args.path === 'string' ? args.path.trim() : '';
    if (!filePath || typeof args.content !== 'string') {
      throw new Error('write_text_file requires a non-empty path and string content');
    }

    const { policy, cwd } = await this.isolationPolicyFor(session);
    const result = await writeGuardedTextFile({
      targetPath: filePath,
      baseDir: cwd,
      content: args.content,
      policy,
    });
    return { path: result.resolvedPath };
  }

  private async execWorkspaceBrowse(
    session: HarnessSessionContext,
    args: Record<string, unknown>,
  ) {
    const { policy, realWsRoot } = await this.isolationPolicyFor(session);

    const scope =
      args.scope === 'shared' ||
      args.scope === 'self' ||
      args.scope === 'peers' ||
      args.scope === 'all'
        ? args.scope
        : 'all';
    const subPath = typeof args.path === 'string' ? args.path.trim() : '';

    const rootsToInspect: Array<{ label: string; dir: string; access: 'rw' | 'ro' }> = [];
    if (subPath) {
      const candidate = path.resolve(realWsRoot, subPath);
      const check = checkPathAccess(candidate, 'read', policy, realWsRoot);
      if (!check.allowed) {
        throw new Error(check.reason ?? 'Access denied to requested path');
      }
      const rel = path.relative(realWsRoot, check.resolvedPath);
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Error('Path escapes Workspace root');
      }
      const writeCheck = checkPathAccess(check.resolvedPath, 'write', policy, realWsRoot);
      rootsToInspect.push({
        label: rel.split(path.sep).join('/') || '.',
        dir: check.resolvedPath,
        access: writeCheck.allowed ? 'rw' : 'ro',
      });
    } else {
      if (scope === 'shared' || scope === 'all') {
        rootsToInspect.push({ label: 'shared', dir: policy.sharedDir, access: 'rw' });
      }
      if (scope === 'all') {
        rootsToInspect.push({
          label: 'services',
          dir: path.join(realWsRoot, 'services'),
          access: 'rw',
        });
      }
      if (scope === 'self' || scope === 'all') {
        rootsToInspect.push({
          label: `bots/${session.botSlug}`,
          dir: policy.botHomeDir,
          access: 'rw',
        });
      }
      if (scope === 'peers' || scope === 'all') {
        for (const peerHome of policy.otherBotHomes) {
          const peerSlug = path.basename(peerHome);
          rootsToInspect.push({
            label: `bots/${peerSlug}`,
            dir: peerHome,
            access: 'ro',
          });
        }
      }
    }

    const entries: Array<{ path: string; kind: 'file' | 'directory'; access: 'rw' | 'ro' }> = [];

    const walk = async (dir: string, depth: number) => {
      if (depth > 3) return;
      let dirents;
      try {
        dirents = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }

      for (const dirent of dirents) {
        if (dirent.name === '.DS_Store') continue;
        const candidate = path.join(dir, dirent.name);
        const accessCheck = checkPathAccess(candidate, 'read', policy, realWsRoot);
        if (!accessCheck.allowed) {
          continue;
        }
        const rel = path.relative(realWsRoot, accessCheck.resolvedPath);
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
          continue;
        }
        const posixRel = rel.split(path.sep).join('/');
        let stat;
        try {
          stat = await fs.stat(accessCheck.resolvedPath);
        } catch {
          continue;
        }
        const entryAccess: 'rw' | 'ro' = checkPathAccess(
          accessCheck.resolvedPath,
          'write',
          policy,
          realWsRoot,
        ).allowed
          ? 'rw'
          : 'ro';
        if (stat.isDirectory()) {
          entries.push({ path: posixRel, kind: 'directory', access: entryAccess });
          await walk(accessCheck.resolvedPath, depth + 1);
        } else if (stat.isFile()) {
          entries.push({ path: posixRel, kind: 'file', access: entryAccess });
        }
      }
    };

    for (const root of rootsToInspect) {
      let stat;
      try {
        stat = await fs.stat(root.dir);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        await walk(root.dir, 1);
      } else if (stat.isFile()) {
        entries.push({ path: root.label, kind: 'file', access: root.access });
      }
    }

    entries.sort((a, b) => a.path.localeCompare(b.path));
    return {
      scope,
      entries,
    };
  }

  private async execListServices(session: HarnessSessionContext) {
    const services = await this.options.storage.repos.services.list(session.workspaceId);
    return {
      services: services.map((s) => ({
        id: s.id,
        slug: s.slug,
        name: s.name,
        description: s.description,
        runtime: s.runtime,
        runtimeStatus: s.runtimeStatus,
        assignedPort: s.assignedPort,
        autostart: s.autostart,
      })),
    };
  }

  private async execCallService(
    session: HarnessSessionContext,
    args: Record<string, unknown>,
  ) {
    if (!this.serviceManager) {
      throw new Error('ServiceManager is not attached to harness MCP server');
    }
    const service = typeof args.service === 'string' ? args.service.trim() : '';
    const endpoint = typeof args.endpoint === 'string' ? args.endpoint.trim() : '';
    const method =
      args.method === 'GET' ||
      args.method === 'POST' ||
      args.method === 'PUT' ||
      args.method === 'PATCH' ||
      args.method === 'DELETE'
        ? args.method
        : 'GET';
    if (!service || !endpoint) {
      throw new Error('call_service requires non-empty service and endpoint');
    }
    return this.serviceManager.callServiceHttp(
      session.workspaceId,
      service,
      endpoint,
      method,
      args.body,
    );
  }

  private async execProposeService(
    session: HarnessSessionContext,
    args: Record<string, unknown>,
  ) {
    if (!this.serviceManager) {
      throw new Error('ServiceManager is not attached to harness MCP server');
    }
    const rawSlug = typeof args.slug === 'string' ? args.slug.trim() : '';
    const slugParsed = ServiceSlugSchema.safeParse(rawSlug);
    if (!slugParsed.success) {
      throw new Error(`Invalid service slug: "${rawSlug}"`);
    }
    const action =
      args.action === 'register' || args.action === 'update' || args.action === 'start'
        ? args.action
        : null;
    if (!action) {
      throw new Error('propose_service requires action: "register" | "update" | "start"');
    }

    const ws = await this.options.storage.repos.workspaces.getById(session.workspaceId);
    if (!ws?.rootPath) {
      throw new Error('Workspace root path is not initialized');
    }
    const bot = await this.options.storage.repos.bots.getById(session.botId);
    if (!bot) {
      throw new Error('Requesting Bot not found');
    }

    const realWsRoot = resolveRealPathSafe(ws.rootPath);
    const servicesRoot = path.join(realWsRoot, 'services');
    const manifestAbsPath = assertPathWithin(
      servicesRoot,
      path.join(servicesRoot, slugParsed.data, 'service.json'),
    );
    let rawManifest: string;
    try {
      rawManifest = await fs.readFile(manifestAbsPath, 'utf8');
    } catch {
      throw new Error(`Service manifest not found at services/${slugParsed.data}/service.json`);
    }
    const parsedManifest = ServiceManifestSchema.safeParse(JSON.parse(rawManifest));
    if (!parsedManifest.success) {
      throw new Error(
        `Invalid service.json manifest: ${parsedManifest.error.issues.map((i) => i.message).join('; ')}`,
      );
    }
    const manifest = parsedManifest.data;
    if (manifest.id !== slugParsed.data) {
      throw new Error(
        `Manifest id "${manifest.id}" does not match directory slug "${slugParsed.data}"`,
      );
    }

    const actor = { kind: 'bot' as const, id: bot.id, displayName: bot.name };
    const existing = await this.options.storage.repos.services.getBySlug(
      session.workspaceId,
      manifest.id,
    );

    if (action === 'register') {
      if (existing) {
        const updated = await this.serviceManager.updateService(
          session.workspaceId,
          existing.id,
          { manifest },
          actor,
        );
        return { status: 'ok', action, service: updated?.service ?? existing };
      }
      const created = await this.serviceManager.createService(
        session.workspaceId,
        { manifest },
        actor,
      );
      return { status: 'ok', action, service: created.service };
    }

    if (action === 'update') {
      if (!existing) {
        const created = await this.serviceManager.createService(
          session.workspaceId,
          { manifest },
          actor,
        );
        return { status: 'ok', action, service: created.service };
      }
      const updated = await this.serviceManager.updateService(
        session.workspaceId,
        existing.id,
        { manifest },
        actor,
      );
      return { status: 'ok', action, service: updated?.service ?? existing };
    }

    // action === 'start'
    const targetService = existing
      ? existing
      : (
          await this.serviceManager.createService(
            session.workspaceId,
            { manifest },
            actor,
          )
        ).service;
    const started = await this.serviceManager.startService(
      session.workspaceId,
      targetService.id,
      actor,
    );
    return { status: 'ok', action, service: started };
  }

  private async execRegisterProject(
    session: HarnessSessionContext,
    args: Record<string, unknown>,
  ) {
    assertAllowedKeys(args, REGISTER_PROJECT_KEYS, 'register_project');
    if (!this.gitWorktree) {
      throw new Error('GitWorktreeService is not attached to harness MCP server');
    }
    if (!this.approvalGate) {
      throw new Error('ApprovalGate is not attached to harness MCP server');
    }

    const rawPath = typeof args.path === 'string' ? args.path.trim() : '';
    if (!rawPath) {
      throw new Error('register_project requires a non-empty path');
    }
    if (args.name !== undefined && typeof args.name !== 'string') {
      throw new Error('register_project name must be a string');
    }

    const normalized = await this.gitWorktree.normalizeRepoRoot(rawPath);
    const existing = await this.options.storage.repos.projects.getByRootPath(
      session.workspaceId,
      normalized.rootPath,
    );
    if (existing) {
      return {
        status: 'already_registered' as const,
        projectId: existing.id,
      };
    }

    const requestedName =
      typeof args.name === 'string' && args.name.trim().length > 0
        ? args.name.trim()
        : normalized.name;

    const approval = await this.approvalGate.createStandaloneApproval({
      workspaceId: session.workspaceId,
      botId: session.botId,
      conversationId: session.conversationId,
      codeSessionId: null,
      category: 'project_register',
      title: `Register Project: ${requestedName}`,
      payload: {
        path: normalized.rootPath,
        name: requestedName,
        defaultBranch: normalized.defaultBranch,
        currentBranch: normalized.currentBranch,
      },
    });

    return {
      status: 'pending_approval' as const,
      approvalId: approval.id,
      normalizedPath: normalized.rootPath,
    };
  }

  private async execLaunchCodeSession(
    session: HarnessSessionContext,
    args: Record<string, unknown>,
  ) {
    assertAllowedKeys(args, LAUNCH_CODE_SESSION_KEYS, 'launch_code_session');
    if (!this.botSdlcOrchestrator) {
      throw new Error('BotSdlcOrchestrator is not attached to harness MCP server');
    }

    if (!Array.isArray(args.sessions) || args.sessions.length < 1 || args.sessions.length > 12) {
      throw new Error('launch_code_session requires a sessions array of 1–12 entries');
    }
    for (const entry of args.sessions) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new Error('Each launch_code_session entry must be an object');
      }
      assertAllowedKeys(
        entry as Record<string, unknown>,
        LAUNCH_SESSION_ENTRY_KEYS,
        'launch_code_session.sessions[]',
      );
      const pid = (entry as Record<string, unknown>).projectId;
      if (typeof pid === 'string' && pid.trim()) {
        const project = await this.options.storage.repos.projects.getById(pid.trim());
        if (!project || project.workspaceId !== session.workspaceId) {
          throw new Error(
            `Project "${pid.trim()}" is not registered in this Workspace. Call register_project first to request human Approval before launching a Code Session.`,
          );
        }
      }
    }

    return this.botSdlcOrchestrator.dispatchCodeSessions(
      session.workspaceId,
      session.botId,
      session.conversationId,
      args,
    );
  }

  private async execSteerCodeSession(
    session: HarnessSessionContext,
    args: Record<string, unknown>,
  ) {
    assertAllowedKeys(args, STEER_CODE_SESSION_KEYS, 'steer_code_session');
    if (!this.codeSessionOrchestrator) {
      throw new Error('CodeSessionOrchestrator is not attached to harness MCP server');
    }

    const codeSessionId = typeof args.codeSessionId === 'string' ? args.codeSessionId.trim() : '';
    const message = typeof args.message === 'string' ? args.message.trim() : '';
    if (!codeSessionId || !message) {
      throw new Error('steer_code_session requires non-empty codeSessionId and message');
    }

    const codeSession = await this.options.storage.repos.codeSessions.getById(codeSessionId);
    if (!codeSession || codeSession.workspaceId !== session.workspaceId) {
      throw new Error(`Code Session not found: ${codeSessionId}`);
    }
    const root =
      (await this.options.storage.repos.codeSessions.getRoot(codeSessionId)) ?? codeSession;
    if (root.linkedBotId !== session.botId) {
      throw new Error(
        `Not authorized to steer Code Session "${codeSessionId}": Bots may only steer Code Sessions in trees they manage.`,
      );
    }

    const sent = await this.codeSessionOrchestrator.sendMessage(
      session.workspaceId,
      codeSessionId,
      { contentMd: message },
      { authorKind: 'bot', authorId: session.botId },
    );

    const runtimeState = this.codeSessionOrchestrator.getRuntimeState(codeSessionId);
    const status: 'running' | 'waiting_approval' =
      runtimeState === 'waiting_approval' ? 'waiting_approval' : 'running';

    return {
      codeSessionId,
      turnId: sent.turnId,
      status,
    };
  }

  private async execListProjects(
    session: HarnessSessionContext,
    args: Record<string, unknown>,
  ) {
    assertAllowedKeys(args, LIST_PROJECTS_KEYS, 'list_projects');
    const projects = await this.options.storage.repos.projects.list(session.workspaceId);
    const items = await Promise.all(
      projects.map(async (project) => {
        const worktrees = await this.options.storage.repos.worktrees.listByProject(project.id);
        return {
          id: project.id,
          name: project.name,
          rootPath: project.rootPath,
          defaultBranch: project.defaultBranch,
          worktreeCount: worktrees.length,
        };
      }),
    );
    return { projects: items };
  }

  private async execListCodeSessions(
    session: HarnessSessionContext,
    args: Record<string, unknown>,
  ) {
    assertAllowedKeys(args, LIST_CODE_SESSIONS_KEYS, 'list_code_sessions');
    if (!this.codeSessionOrchestrator) {
      throw new Error('CodeSessionOrchestrator is not attached to harness MCP server');
    }
    if (args.projectId !== undefined && typeof args.projectId !== 'string') {
      throw new Error('list_code_sessions projectId must be a string');
    }
    const statusRaw = args.status;
    let status: 'active' | 'archived' | 'all' = 'active';
    if (statusRaw !== undefined) {
      if (statusRaw !== 'active' && statusRaw !== 'archived' && statusRaw !== 'all') {
        throw new Error('list_code_sessions status must be one of: active, archived, all');
      }
      status = statusRaw;
    }
    if (args.mineOnly !== undefined && typeof args.mineOnly !== 'boolean') {
      throw new Error('list_code_sessions mineOnly must be a boolean');
    }
    const projectId =
      typeof args.projectId === 'string' && args.projectId.trim()
        ? args.projectId.trim()
        : undefined;
    const mineOnly = args.mineOnly === true;

    const list = await this.codeSessionOrchestrator.listCodeSessions(session.workspaceId, {
      status,
      projectId,
      ...(mineOnly ? { linkedBotId: session.botId } : {}),
    });
    return {
      codeSessions: list.map((cs) => {
        const projectNames = Array.from(
          new Set(cs.mounts.map((m) => m.projectName).filter((n): n is string => Boolean(n))),
        );
        const branches = cs.mounts
          .map((m) => m.worktree.branch)
          .filter((b): b is string => Boolean(b));
        return {
          id: cs.id,
          parentCodeSessionId: cs.parentCodeSessionId,
          title: cs.title,
          slug: cs.slug,
          projectId: cs.mounts[0]?.worktree.projectId ?? null,
          status: cs.status,
          runtimeState: cs.runtimeState,
          lastTurnStatus: cs.lastTurnStatus ?? null,
          projectNames,
          branches,
          linkedBotId: cs.linkedBotId,
          linkedConversationId: cs.linkedConversationId,
          pendingApprovalCount: cs.pendingApprovalCount,
          childCount: cs.childCount ?? 0,
          checklistProgress: summarizeChecklistProgress(cs.checklist),
          primaryPullRequest: cs.primaryPullRequest ?? null,
          updatedAt: cs.updatedAt,
        };
      }),
    };
  }

  private async execReadCodeSession(
    session: HarnessSessionContext,
    args: Record<string, unknown>,
  ) {
    assertAllowedKeys(args, READ_CODE_SESSION_KEYS, 'read_code_session');
    if (!this.codeSessionOrchestrator) {
      throw new Error('CodeSessionOrchestrator is not attached to harness MCP server');
    }

    const codeSessionId = typeof args.codeSessionId === 'string' ? args.codeSessionId.trim() : '';
    if (!codeSessionId) {
      throw new Error('read_code_session requires a non-empty codeSessionId');
    }

    const snapshot = await this.codeSessionOrchestrator.buildCodeSessionContextSnapshot(
      session.workspaceId,
      codeSessionId,
    );
    if (!snapshot) {
      throw new Error(`Code Session not found: ${codeSessionId}`);
    }

    const root =
      (await this.options.storage.repos.codeSessions.getRoot(codeSessionId)) ??
      snapshot.codeSession;
    if (root.linkedBotId !== session.botId) {
      throw new Error(
        `Not authorized to read Code Session "${codeSessionId}": Bots may only read trees they launched.`,
      );
    }

    const [selfDetail, children] = await Promise.all([
      this.codeSessionOrchestrator.getCodeSession(session.workspaceId, codeSessionId),
      this.options.storage.repos.codeSessions.listChildren(codeSessionId),
    ]);
    const childSummaries = await Promise.all(
      children.map(async (child) => {
        const detail = await this.codeSessionOrchestrator!.getCodeSession(
          session.workspaceId,
          child.id,
        );
        return {
          id: child.id,
          title: child.title,
          runtimeState: this.codeSessionOrchestrator!.getRuntimeState(child.id),
          lastTurnStatus: detail?.lastTurnStatus ?? null,
          pendingApprovalCount: detail?.pendingApprovals?.length ?? 0,
          checklistProgress: summarizeChecklistProgress(child.checklist),
          prStatus: detail?.primaryPullRequest ?? null,
          primaryPullRequest: detail?.primaryPullRequest ?? null,
        };
      }),
    );
    const { messages } = await this.options.storage.repos.codeMessages.listByCodeSession(
      codeSessionId,
      { limit: 50 },
    );
    const latestCounterpartMessages = messages
      .filter((message) => message.counterpartCodeSessionId)
      .slice(-10)
      .map((message) => ({
        id: message.id,
        fromId: message.codeSessionId,
        toId: message.counterpartCodeSessionId,
        contentMd: message.contentMd,
        createdAt: message.createdAt,
      }));
    let brief: unknown = null;
    if (snapshot.codeSession.briefJson) {
      try {
        brief = JSON.parse(snapshot.codeSession.briefJson);
      } catch {
        brief = null;
      }
    }

    return {
      codeSessionId: snapshot.codeSession.id,
      title: snapshot.codeSession.title,
      status: snapshot.codeSession.status,
      runtimeState: snapshot.runtimeState,
      lastTurnStatus: selfDetail?.lastTurnStatus ?? null,
      lastTurnInitiator: snapshot.codeSession.lastTurnInitiator ?? null,
      checklistProgress: summarizeChecklistProgress(snapshot.codeSession.checklist),
      linkedBotId: snapshot.codeSession.linkedBotId,
      linkedConversationId: snapshot.codeSession.linkedConversationId,
      parentCodeSessionId: snapshot.codeSession.parentCodeSessionId,
      brief,
      children: childSummaries,
      latestCounterpartMessages,
      worktrees: snapshot.worktrees,
      pullRequestBindings: snapshot.pullRequestBindings,
      pinnedPullRequest: snapshot.pinnedPullRequest,
      primaryPullRequest: snapshot.primaryPullRequest,
      pendingApprovalCount: snapshot.pendingApprovalCount,
      lastMessageSummary: snapshot.lastMessageSummary,
      recentMessages: snapshot.recentMessages,
    };
  }

  private async execArchiveCodeSession(
    session: HarnessSessionContext,
    args: Record<string, unknown>,
  ) {
    assertAllowedKeys(args, ARCHIVE_CODE_SESSION_KEYS, 'archive_code_session');
    if (!this.codeSessionOrchestrator) {
      throw new Error('CodeSessionOrchestrator is not attached to harness MCP server');
    }

    const codeSessionId = typeof args.codeSessionId === 'string' ? args.codeSessionId.trim() : '';
    if (!codeSessionId) {
      throw new Error('archive_code_session requires a non-empty codeSessionId');
    }

    const codeSession = await this.options.storage.repos.codeSessions.getById(codeSessionId);
    if (!codeSession || codeSession.workspaceId !== session.workspaceId) {
      throw new Error(`Code Session not found: ${codeSessionId}`);
    }
    const root =
      (await this.options.storage.repos.codeSessions.getRoot(codeSessionId)) ?? codeSession;
    if (root.linkedBotId !== session.botId) {
      throw new Error(
        `Not authorized to archive Code Session "${codeSessionId}": Bots may only archive Code Sessions in trees they manage.`,
      );
    }

    if (codeSession.status === 'archived') {
      return {
        codeSessionId,
        status: 'archived' as const,
        removedWorktreeIds: [] as string[],
        alreadyArchived: true,
      };
    }

    await this.codeSessionOrchestrator.assertSubtreeSafeForAutonomousArchive(
      session.workspaceId,
      codeSessionId,
    );
    const archived = await this.codeSessionOrchestrator.archiveCodeSession(
      session.workspaceId,
      codeSessionId,
      { forceDirty: false },
    );

    return {
      codeSessionId: archived.codeSession.id,
      status: archived.codeSession.status,
      removedWorktreeIds: archived.removedWorktreeIds,
    };
  }
}
