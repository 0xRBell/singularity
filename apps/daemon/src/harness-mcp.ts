import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Hono } from 'hono';
import { ServiceManifestSchema, ServiceSlugSchema } from '@singularity/contracts';
import { checkPathAccess, resolveRealPathSafe, type IsolationPolicy } from '@singularity/acp';
import { assertPathWithin, type StorageProvider } from '@singularity/storage';
import type { ApprovalGate } from './approval-gate.js';
import { extractBearerToken } from './auth.js';
import type { ServiceManager } from './automation/service-manager.js';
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
      'List accessible paths in shared/, your Bot home (memory/, artifacts/, skills/, private/), and peer Bot homes while strictly respecting private/ exclusions.',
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
      'Invoke a running deterministic Service over its localhost HTTP endpoint without spawning a shell.',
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
      'Propose registering, updating, or starting a Bot-authored Service under services/<slug>/service.json (approval-gated).',
    inputSchema: {
      type: 'object',
      properties: {
        slug: {
          type: 'string',
          description: 'Service directory slug under services/<slug>/service.json.',
        },
        action: {
          type: 'string',
          enum: ['register', 'update', 'start'],
          description: 'Lifecycle action to perform once approved.',
        },
      },
      required: ['slug', 'action'],
      additionalProperties: false,
    },
  },
  ...CONTROL_PLANE_TOOL_DEFINITIONS,
] as const;

export class HarnessMcpServer {
  private readonly sessions = new Map<string, HarnessSessionContext>();
  private callbacks?: HarnessOrchestratorCallbacks;
  private approvalGate?: ApprovalGate;
  private serviceManager?: ServiceManager;
  private controlPlaneDeps: Partial<Omit<HarnessControlPlaneDependencies, 'storage'>> = {};

  constructor(private readonly options: HarnessMcpServerOptions) {
    this.callbacks = options.callbacks;
    this.approvalGate = options.approvalGate;
    this.serviceManager = options.serviceManager;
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
        case 'list_services':
          data = await this.execListServices(session);
          break;
        case 'call_service':
          data = await this.execCallService(session, args);
          break;
        case 'propose_service':
          data = await this.execProposeService(session, args);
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

  private async execWorkspaceBrowse(
    session: HarnessSessionContext,
    args: Record<string, unknown>,
  ) {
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

    const policy: IsolationPolicy = {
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
    };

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
      if (scope === 'self' || scope === 'all') {
        rootsToInspect.push({
          label: `bots/${session.botSlug}`,
          dir: policy.botHomeDir,
          access: 'rw',
        });
      }
      if (scope === 'peers' || scope === 'all') {
        for (const peer of otherBots) {
          rootsToInspect.push({
            label: `bots/${peer.slug}`,
            dir: path.join(realWsRoot, 'bots', peer.slug),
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
    if (!this.serviceManager || !this.approvalGate) {
      throw new Error('Service lifecycle approval dependencies are not attached');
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

    const decision = await this.approvalGate.requestPermission({
      workspaceId: session.workspaceId,
      bot,
      conversationId: session.conversationId,
      messageId: session.messageId,
      category: 'service_lifecycle',
      title: `Service ${action}: ${manifest.name} (${manifest.id})`,
      payload: {
        action: `${action}:${manifest.id}`,
        service: manifest.id,
        command: `${manifest.command} ${manifest.args.join(' ')}`.trim(),
        manifest,
        requestedSecrets: manifest.secrets,
      },
      forceAsk: true,
    });

    if (decision === 'deny') {
      return {
        status: 'denied',
        slug: manifest.id,
        action,
      };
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
        return { status: 'approved', action, service: updated?.service ?? existing };
      }
      const created = await this.serviceManager.createService(
        session.workspaceId,
        { manifest },
        actor,
      );
      return { status: 'approved', action, service: created.service };
    }

    if (action === 'update') {
      if (!existing) {
        const created = await this.serviceManager.createService(
          session.workspaceId,
          { manifest },
          actor,
        );
        return { status: 'approved', action, service: created.service };
      }
      const updated = await this.serviceManager.updateService(
        session.workspaceId,
        existing.id,
        { manifest },
        actor,
      );
      return { status: 'approved', action, service: updated?.service ?? existing };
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
    return { status: 'approved', action, service: started };
  }
}
