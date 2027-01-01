import crypto from 'node:crypto';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import { WebSocketServer } from 'ws';
import { createDefaultDriverRegistry, type ExecutionIsolator } from '@singularity/acp';
import type { Project, Worktree } from '@singularity/contracts';
import type { GitCommandRunner, SecretStore } from '@singularity/plugins';
import type { StorageProvider } from '@singularity/storage';
import { ApprovalGate } from './approval-gate.js';
import {
  AuthRateLimiter,
  BootstrapCodeStore,
  extractBearerToken,
  SessionCookieManager,
  type AuthStrategy,
  type RequestContext,
} from './auth.js';
import { MemoryGardener } from './automation/memory-gardener.js';
import { RoutineEngine } from './automation/routine-engine.js';
import { RoutineScheduler } from './automation/scheduler.js';
import { ServiceManager } from './automation/service-manager.js';
import { WebhookReceiverServer } from './automation/webhook-server.js';
import { BotSdlcOrchestrator } from './bot-sdlc-orchestrator.js';
import { AgentRunManager } from './code/agent-run-manager.js';
import { AgentVacuumService } from './code/agent-vacuum.js';
import { CodeGitMcpServer } from './code/code-git-mcp.js';
import { CodeSessionMcpServer } from './code/code-session-mcp.js';
import { CodeSessionOrchestrator } from './code/code-session-orchestrator.js';
import { GitWorktreeService } from './code/git-worktree.js';
import { HarnessMcpServer } from './harness-mcp.js';
import { ExternalMcpServer } from './mcp/server.js';
import { TurnOrchestrator } from './orchestrator.js';
import { PluginManager } from './plugin-manager.js';
import { createApprovalRoutes } from './routes/approvals.js';
import { createAuthRoutes } from './routes/auth.js';
import { createBotRoutes } from './routes/bots.js';
import { createCodeSessionRoutes } from './routes/code-sessions.js';
import { AttachmentSweeper } from './attachments/sweeper.js';
import type { ImageProcessor } from './attachments/image-processor.js';
import { createAttachmentRoutes } from './routes/attachments.js';
import { createConversationRoutes } from './routes/conversations.js';
import { createFileRoutes } from './routes/files.js';
import type { DaemonAppEnv } from './routes/helpers.js';
import {
  createMcpServerRoutes,
  createPluginRoutes,
  createRulesRoutes,
  createSecretRoutes,
  createSkillRoutes,
  createUserLayerRoutes,
} from './routes/plugins.js';
import { createProjectRoutes } from './routes/projects.js';
import { createProviderRoutes, type ProviderRuntimeAdapter } from './routes/providers.js';
import { createRoutineRoutes } from './routes/routines.js';
import { createSearchRoutes } from './routes/search.js';
import { createServiceRoutes } from './routes/services.js';
import { createSystemRoutes } from './routes/system.js';
import {
  formatHostForUrl,
  resolveAllowedCorsOrigins,
  resolveAllowedHosts,
  validateCookieCsrf,
  validateHostHeader,
} from './security.js';
import { createWebAssetsHandler, resolveWebAssetsDir } from './web-assets.js';
import { WsHub } from './ws-hub.js';

export interface DaemonServerOptions {
  host?: string;
  port: number;
  webhookPort?: number;
  startWebhookListener?: boolean;
  startMemoryGardener?: boolean;
  /** When true, construct the runtime without binding HTTP/WS, webhooks, or Memory Gardener. */
  deferListen?: boolean;
  version?: string;
  buildMtimeMs?: number;
  onShutdown?: () => Promise<void> | void;
  storage: StorageProvider;
  auth: AuthStrategy;
  runtime?: ProviderRuntimeAdapter;
  isolator?: ExecutionIsolator;
  secretStore?: SecretStore;
  secretStoreBackend?: 'auto' | 'keychain' | 'encrypted_file' | 'memory';
  gitRunner?: GitCommandRunner;
  gitWorktree?: GitWorktreeService;
  fetchImpl?: typeof fetch;
  imageProcessor?: ImageProcessor;
  appInternalRoot?: string;
  userAgentsDir?: string;
  wsBufferSize?: number;
  sessionIdleTtlMs?: number;
  sessionReapIntervalMs?: number;
  mcpProgressIntervalMs?: number;
  webDir?: string | null;
  allowedHosts?: string[];
  allowedOrigins?: string[];
  sessionCookies?: SessionCookieManager;
  bootstrapCodes?: BootstrapCodeStore;
  authRateLimiter?: AuthRateLimiter;
}

export interface RunningDaemon {
  readonly url: string;
  readonly port: number;
  readonly webhookUrl: string | null;
  readonly webhookPort: number | null;
  readonly sessionCookies: SessionCookieManager;
  readonly bootstrapCodes: BootstrapCodeStore;
  readonly wsHub: WsHub;
  readonly approvalGate: ApprovalGate;
  readonly orchestrator: TurnOrchestrator;
  readonly codeSessionOrchestrator: CodeSessionOrchestrator;
  readonly agentRunManager: AgentRunManager;
  readonly externalMcp: ExternalMcpServer;
  readonly botSdlcOrchestrator: BotSdlcOrchestrator;
  readonly agentVacuum: AgentVacuumService;
  readonly gitWorktree: GitWorktreeService;
  readonly harnessMcp: HarnessMcpServer;
  readonly codeSessionMcp: CodeSessionMcpServer;
  readonly pluginManager: PluginManager;
  readonly attachmentSweeper: AttachmentSweeper;
  readonly routineEngine: RoutineEngine;
  readonly routineScheduler: RoutineScheduler;
  readonly memoryGardener: MemoryGardener;
  readonly serviceManager: ServiceManager;
  readonly webhookServer: WebhookReceiverServer;
  listen(): Promise<void>;
  close(): Promise<void>;
}

export interface DaemonRuntimeContext {
  app: Hono<DaemonAppEnv>;
  sessionCookies: SessionCookieManager;
  bootstrapCodes: BootstrapCodeStore;
  wsHub: WsHub;
  approvalGate: ApprovalGate;
  orchestrator: TurnOrchestrator;
  codeSessionOrchestrator: CodeSessionOrchestrator;
  agentRunManager: AgentRunManager;
  externalMcp: ExternalMcpServer;
  botSdlcOrchestrator: BotSdlcOrchestrator;
  agentVacuum: AgentVacuumService;
  gitWorktree: GitWorktreeService;
  harnessMcp: HarnessMcpServer;
  codeSessionMcp: CodeSessionMcpServer;
  pluginManager: PluginManager;
  attachmentSweeper: AttachmentSweeper;
  routineEngine: RoutineEngine;
  routineScheduler: RoutineScheduler;
  memoryGardener: MemoryGardener;
  serviceManager: ServiceManager;
  webhookServer: WebhookReceiverServer;
}

function createDefaultRuntimeAdapter(): ProviderRuntimeAdapter {
  const registry = createDefaultDriverRegistry();
  return {
    listDrivers: () => registry.list(),
    getDriver: (driverId) => registry.get(driverId),
  };
}

export function createDaemonContext(options: DaemonServerOptions): DaemonRuntimeContext {
  return buildDaemonContext(options, () => options.port);
}

function buildDaemonContext(
  options: DaemonServerOptions,
  getPort: () => number,
): DaemonRuntimeContext {
  const startedAt = Date.now();
  const version = options.version ?? '0.1.0';
  const boundHost = options.host ?? '127.0.0.1';
  const runtime = options.runtime ?? createDefaultRuntimeAdapter();
  const appInternalRoot =
    options.appInternalRoot ??
    process.env.SINGULARITY_HOME ??
    path.join(os.homedir(), '.singularity');
  const sessionCookies =
    options.sessionCookies ??
    new SessionCookieManager(options.auth.deriveSessionSigningKey?.() ?? crypto.randomBytes(32));
  const bootstrapCodes = options.bootstrapCodes ?? new BootstrapCodeStore();
  const authRateLimiter = options.authRateLimiter ?? new AuthRateLimiter();
  const wsHub = new WsHub({ bufferSize: options.wsBufferSize });
  const approvalGate = new ApprovalGate(options.storage, wsHub);
  const harnessMcp = new HarnessMcpServer({
    storage: options.storage,
    appInternalRoot,
  });
  let orchestratorRef: TurnOrchestrator | null = null;
  let codeSessionOrchestratorRef: CodeSessionOrchestrator | null = null;
  const pluginManager = new PluginManager({
    storage: options.storage,
    appInternalRoot,
    userAgentsDir: options.userAgentsDir,
    secretStore: options.secretStore,
    secretStoreBackend: options.secretStoreBackend,
    gitRunner: options.gitRunner,
    fetchImpl: options.fetchImpl,
    onInvalidateSessions: async (botId) => {
      await orchestratorRef?.invalidateWarmSessions(botId);
      if (!botId) {
        await codeSessionOrchestratorRef?.invalidateWarmSessions();
      }
    },
    onUserLayerUpdated: (payload) => {
      wsHub.broadcast(payload.workspaceId, 'user_layer.updated', payload);
    },
  });
  approvalGate.setOnApprovalCreated(async (approval) => {
    await pluginManager.runHooks(
      approval.workspaceId,
      'on_approval_requested',
      {
        workspaceId: approval.workspaceId,
        approvalId: approval.id,
        botId: approval.botId,
        conversationId: approval.conversationId,
        category: approval.category,
        title: approval.title,
        payload: approval.payload,
      },
      { target: approval.category },
    );
  });
  const orchestrator = new TurnOrchestrator({
    storage: options.storage,
    wsHub,
    approvalGate,
    runtime,
    harnessMcp,
    pluginManager,
    isolator: options.isolator,
    imageProcessor: options.imageProcessor,
    appInternalRoot,
    sessionIdleTtlMs: options.sessionIdleTtlMs,
    sessionReapIntervalMs: options.sessionReapIntervalMs,
  });
  orchestratorRef = orchestrator;

  const gitWorktree = options.gitWorktree ?? new GitWorktreeService();
  const codeGitMcp = new CodeGitMcpServer();
  const codeSessionMcp = new CodeSessionMcpServer();
  const codeSessionOrchestrator = new CodeSessionOrchestrator({
    storage: options.storage,
    wsHub,
    approvalGate,
    runtime,
    pluginManager,
    gitWorktree,
    codeGitMcp,
    codeSessionMcp,
    isolator: options.isolator,
    imageProcessor: options.imageProcessor,
    appInternalRoot,
    sessionIdleTtlMs: options.sessionIdleTtlMs,
    sessionReapIntervalMs: options.sessionReapIntervalMs,
  });
  codeSessionOrchestratorRef = codeSessionOrchestrator;
  codeGitMcp.setCodeSessionOrchestrator(codeSessionOrchestrator);
  codeSessionMcp.setCodeSessionOrchestrator(codeSessionOrchestrator);

  const resolveDaemonBaseUrl = (): string => {
    const trimmed = boundHost.trim();
    const callbackHost =
      trimmed === '0.0.0.0'
        ? '127.0.0.1'
        : trimmed === '::' || trimmed === '[::]'
          ? '[::1]'
          : formatHostForUrl(trimmed);
    return `http://${callbackHost}:${getPort()}`;
  };

  const agentRunManager = new AgentRunManager({
    storage: options.storage,
    wsHub,
    gitWorktree,
    codeSessionOrchestrator,
    runtime,
    ...(options.port > 0 ? { daemonBaseUrl: resolveDaemonBaseUrl() } : {}),
  });

  const externalMcp = new ExternalMcpServer({
    storage: options.storage,
    agentRunManager,
    version,
    ...(options.mcpProgressIntervalMs !== undefined
      ? { progressIntervalMs: options.mcpProgressIntervalMs }
      : {}),
  });

  const botSdlcOrchestrator = new BotSdlcOrchestrator({
    storage: options.storage,
    gitWorktree,
    approvalGate,
    wsHub,
    codeSessionOrchestrator,
    conversationHost: orchestrator,
  });

  const agentVacuum = new AgentVacuumService({
    storage: options.storage,
    codeSessionOrchestrator,
  });
  codeSessionOrchestrator.setOnPullRequestsRefreshed(async (workspaceId, codeSessionId) => {
    await agentVacuum.vacuumSessionOnPullRequestUpdate(workspaceId, codeSessionId);
  });

  harnessMcp.setCodeSessionDependencies({
    codeSessionOrchestrator,
    botSdlcOrchestrator,
    gitWorktree,
  });
  orchestrator.setCodeSessionOrchestrator(codeSessionOrchestrator);
  orchestrator.setBotSdlcOrchestrator(botSdlcOrchestrator);
  codeSessionOrchestrator.setBotSdlcOrchestrator(botSdlcOrchestrator);
  codeSessionOrchestrator.setBotConsultRunner((params) =>
    orchestrator.runBotCodeSessionConsult(params),
  );

  approvalGate.setOnApprovalResolved(async (approval, decision) => {
    if (decision === 'deny' || approval.category !== 'project_register') {
      return;
    }
    const rawPath = typeof approval.payload.path === 'string' ? approval.payload.path.trim() : '';
    if (!rawPath) {
      return;
    }
    const normalized = await gitWorktree.normalizeRepoRoot(rawPath);
    const existing = await options.storage.repos.projects.getByRootPath(
      approval.workspaceId,
      normalized.rootPath,
    );
    if (existing) {
      return;
    }
    const requestedName =
      typeof approval.payload.name === 'string' && approval.payload.name.trim().length > 0
        ? approval.payload.name.trim()
        : normalized.name;

    const now = new Date().toISOString();
    const projectId = `proj_${crypto.randomUUID()}`;
    const primaryWorktreeId = `wt_${crypto.randomUUID()}`;

    const result = await options.storage.transaction(async (repos) => {
      const initialProject: Project = {
        id: projectId,
        workspaceId: approval.workspaceId,
        name: requestedName,
        rootPath: normalized.rootPath,
        primaryWorktreeId: null,
        defaultBranch: normalized.defaultBranch,
        createdAt: now,
      };
      await repos.projects.upsert(initialProject);

      const primaryWorktree: Worktree = {
        id: primaryWorktreeId,
        workspaceId: approval.workspaceId,
        projectId,
        origin: 'mounted',
        path: normalized.rootPath,
        branch: normalized.currentBranch,
        createdByCodeSessionId: null,
        createdAt: now,
      };
      const savedWorktree = await repos.worktrees.upsert(primaryWorktree);

      const savedProject = await repos.projects.upsert({
        ...initialProject,
        primaryWorktreeId: savedWorktree.id,
      });

      return { project: savedProject, primaryWorktree: savedWorktree };
    });

    wsHub.broadcast(approval.workspaceId, 'project.created', {
      project: result.project,
      primaryWorktree: result.primaryWorktree,
    });
  });

  let schedulerRef: RoutineScheduler | null = null;
  const serviceManager = new ServiceManager({
    storage: options.storage,
    wsHub,
    pluginManager,
    appInternalRoot,
    fetchImpl: options.fetchImpl,
    onServiceEvent: async ({ workspaceId, serviceId, serviceSlug, eventType, payload }) => {
      if (!schedulerRef) return [];
      return schedulerRef.emitServiceEvent(workspaceId, serviceId, serviceSlug, eventType, payload);
    },
  });

  harnessMcp.setServiceDependencies({ approvalGate, serviceManager });

  const routineEngine = new RoutineEngine({
    storage: options.storage,
    wsHub,
    orchestrator,
    pluginManager,
    serviceLookup: serviceManager,
    isolator: options.isolator,
    appInternalRoot,
    fetchImpl: options.fetchImpl,
  });

  const routineScheduler = new RoutineScheduler({
    storage: options.storage,
    engine: routineEngine,
  });
  schedulerRef = routineScheduler;

  const memoryGardener = new MemoryGardener({
    storage: options.storage,
    runtime,
    wsHub,
    orchestrator,
    isBotBusy: (botId) => orchestrator.hasActiveWorkForBot(botId),
    resolveProviderEnv: (workspaceId, profile) =>
      pluginManager.resolveProviderProfileEnv(workspaceId, profile),
    redactText: (text) => pluginManager.redactText(text),
    isolator: options.isolator,
    appInternalRoot,
  });
  orchestrator.setBotGardeningCheck((botId) => memoryGardener.isBotGardening(botId));

  harnessMcp.setControlPlaneDependencies({
    wsHub,
    approvalGate,
    pluginManager,
    serviceManager,
    routineEngine,
    routineScheduler,
    runtime,
    appInternalRoot,
    onInvalidateSessions: async (botId) => {
      await orchestrator.invalidateWarmSessions(botId);
      if (!botId) {
        await codeSessionOrchestrator.invalidateWarmSessions();
      }
    },
    onCloseBotSessions: (botId) => orchestrator.closeSessionsForBot(botId),
  });

  const attachmentSweeper = new AttachmentSweeper(options.storage);

  const resolvedWebhookPort = options.webhookPort ?? (options.port === 0 ? 0 : 43020);
  // Isolated webhook listener strictly binds loopback 127.0.0.1 regardless of control-plane host
  const webhookServer = new WebhookReceiverServer({
    host: '127.0.0.1',
    port: resolvedWebhookPort,
    storage: options.storage,
    scheduler: routineScheduler,
    engine: routineEngine,
    pluginManager,
  });

  const app = new Hono<DaemonAppEnv>();

  app.onError((err, c) => {
    const maybeStatus = (err as unknown as { status?: unknown }).status;
    const status =
      typeof maybeStatus === 'number' ? (maybeStatus as 400 | 401 | 403 | 404 | 409 | 500) : 500;
    const message = err instanceof Error ? err.message : 'Internal Server Error';
    return c.json({ error: message }, status);
  });

  app.notFound((c) => c.json({ error: 'Not found' }, 404));

  const resolveRequestHost = (c: Context<DaemonAppEnv>): string | null => {
    const incoming = (c.env as { incoming?: http.IncomingMessage } | undefined)?.incoming;
    const effectivePort = getPort();
    const headerHost = c.req.header('host');
    if (incoming || effectivePort > 0) {
      return headerHost ?? null;
    }
    if (c.req.raw.headers.has('host')) {
      return headerHost ?? null;
    }
    try {
      return new URL(c.req.url).host || null;
    } catch {
      return null;
    }
  };

  // Anti-DNS-rebinding Host allowlist across the entire control plane
  app.use('*', async (c, next) => {
    const hostHeader = resolveRequestHost(c);
    const allowlist = resolveAllowedHosts({
      boundHost,
      port: getPort(),
      extraAllowedHosts: options.allowedHosts ?? process.env.SINGULARITY_ALLOWED_HOSTS,
    });
    if (!validateHostHeader(hostHeader, allowlist)) {
      return c.json({ error: 'Forbidden host' }, 403);
    }
    c.set('validatedHost', hostHeader!);
    await next();
    return undefined;
  });

  // Strict CORS: disabled by default, enabled only for explicitly configured origins
  const allowedCorsOrigins = resolveAllowedCorsOrigins(
    options.allowedOrigins !== undefined
      ? options.allowedOrigins
      : process.env.SINGULARITY_ALLOWED_ORIGINS,
  );
  const corsHandler = cors({
    origin: (origin) => (origin && allowedCorsOrigins.has(origin) ? origin : null),
    allowHeaders: ['Authorization', 'Content-Type'],
    allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    credentials: true,
  });
  app.use('/api/*', async (c, next) => {
    const origin = c.req.header('origin');
    if (origin && allowedCorsOrigins.has(origin)) {
      return corsHandler(c, next);
    }
    if (c.req.method === 'OPTIONS') {
      return c.body(null, 204);
    }
    await next();
    return undefined;
  });

  const mcpCorsHandler = cors({
    origin: (origin) => (origin && allowedCorsOrigins.has(origin) ? origin : null),
    allowHeaders: [
      'Authorization',
      'Content-Type',
      'Accept',
      'Mcp-Session-Id',
      'Mcp-Protocol-Version',
      'Last-Event-ID',
    ],
    exposeHeaders: ['Mcp-Session-Id'],
    allowMethods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
    credentials: true,
  });

  const handleMcpCors = async (c: Context<DaemonAppEnv>, next: () => Promise<void>) => {
    const origin = c.req.header('origin');
    if (origin && allowedCorsOrigins.has(origin)) {
      return mcpCorsHandler(c, next);
    }
    if (c.req.method === 'OPTIONS') {
      return c.body(null, 204);
    }
    await next();
    return undefined;
  };
  app.use('/mcp', handleMcpCors);
  app.use('/mcp/', handleMcpCors);

  const requireMcpBearerAuth = async (c: Context<DaemonAppEnv>, next: () => Promise<void>) => {
    const token = extractBearerToken(c.req.header('authorization'));
    const ctx = await options.auth.authenticate(token);
    if (!ctx) {
      return c.json({ error: 'Unauthorized' }, 401);
    }
    c.set('requestContext', { ...ctx, authMode: 'bearer' });
    await next();
    return undefined;
  };
  app.use('/mcp', requireMcpBearerAuth);
  app.use('/mcp/', requireMcpBearerAuth);

  const isPublicAuthRoute = (method: string, pathname: string): boolean => {
    if (method.toUpperCase() !== 'POST') return false;
    return pathname === '/api/v1/auth/session' || pathname === '/api/v1/auth/exchange';
  };

  const isLogoutRoute = (method: string, pathname: string): boolean =>
    method.toUpperCase() === 'POST' && pathname === '/api/v1/auth/logout';

  // Authenticate all /api/v1/* routes (except public /auth/session, /auth/exchange, and idempotent /auth/logout)
  app.use('/api/v1/*', async (c, next) => {
    if (isPublicAuthRoute(c.req.method, c.req.path)) {
      await next();
      return undefined;
    }

    if (isLogoutRoute(c.req.method, c.req.path)) {
      const authHeader = c.req.header('authorization');
      if (authHeader && authHeader.trim().length > 0) {
        const token = extractBearerToken(authHeader);
        const ctx = await options.auth.authenticate(token);
        if (!ctx) {
          return c.json({ error: 'Unauthorized' }, 401);
        }
        c.set('requestContext', { ...ctx, authMode: 'bearer' });
        await next();
        return undefined;
      }

      const validatedHost = c.get('validatedHost') ?? '';
      const csrfOk = validateCookieCsrf({
        method: c.req.method,
        originHeader: c.req.header('origin'),
        secFetchSiteHeader: c.req.header('sec-fetch-site'),
        validatedHost,
        isWebSocketUpgrade: false,
      });
      if (!csrfOk) {
        return c.json({ error: 'Cross-origin request blocked' }, 403);
      }

      const rawCookie = sessionCookies.parseSessionCookie(c.req.header('cookie'));
      if (rawCookie) {
        const claims = sessionCookies.verify(rawCookie);
        if (claims) {
          c.set('sessionCookieClaims', claims);
        }
      }
      await next();
      return undefined;
    }

    const authHeader = c.req.header('authorization');
    if (authHeader && authHeader.trim().length > 0) {
      const token = extractBearerToken(authHeader);
      const ctx = await options.auth.authenticate(token);
      if (!ctx) {
        return c.json({ error: 'Unauthorized' }, 401);
      }
      c.set('requestContext', { ...ctx, authMode: 'bearer' });
      await next();
      return undefined;
    }

    const rawCookie = sessionCookies.parseSessionCookie(c.req.header('cookie'));
    if (rawCookie) {
      const claims = sessionCookies.verify(rawCookie);
      if (claims && options.auth.resolveSessionContext) {
        const ctx = await options.auth.resolveSessionContext();
        if (ctx) {
          const validatedHost = c.get('validatedHost') ?? '';
          const csrfOk = validateCookieCsrf({
            method: c.req.method,
            originHeader: c.req.header('origin'),
            secFetchSiteHeader: c.req.header('sec-fetch-site'),
            validatedHost,
            isWebSocketUpgrade: false,
          });
          if (!csrfOk) {
            return c.json({ error: 'Cross-origin request blocked' }, 403);
          }
          c.set('requestContext', { ...ctx, authMode: 'cookie' });
          c.set('sessionCookieClaims', claims);
          await next();
          return undefined;
        }
      }
    }

    return c.json({ error: 'Unauthorized' }, 401);
  });

  app.route(
    '/api/v1/auth',
    createAuthRoutes({
      auth: options.auth,
      storage: options.storage,
      sessionCookies,
      bootstrapCodes,
      rateLimiter: authRateLimiter,
      allowedCorsOrigins,
    }),
  );

  app.route(
    '/api/v1/system',
    createSystemRoutes({
      storage: options.storage,
      wsHub,
      version,
      startedAt,
      buildMtimeMs: options.buildMtimeMs,
      getDaemonUrl: resolveDaemonBaseUrl,
      onStopAll: async () => {
        const [stoppedBotTurns, stoppedCodeSessionTurns] = await Promise.all([
          orchestrator.stopAll(),
          codeSessionOrchestrator.stopAll(),
        ]);
        return {
          cancelledCount: stoppedBotTurns + stoppedCodeSessionTurns,
          stoppedBotTurns,
          stoppedCodeSessionTurns,
        };
      },
      onSettingsUpdated: async () => {
        const ws = await options.storage.repos.workspaces.getDefault();
        if (ws) {
          await pluginManager.handleWorkspaceSettingsUpdated(ws.id);
        }
        await Promise.all([
          orchestrator.invalidateWarmSessions(),
          codeSessionOrchestrator.invalidateWarmSessions(),
        ]);
      },
      onWorkspaceInitialized: async (workspaceId) => {
        await pluginManager.initialize(workspaceId);
        await serviceManager.discoverWorkspaceManifests(workspaceId);
        await routineScheduler.initialize(workspaceId);
      },
      onShutdown: options.onShutdown,
    }),
  );

  app.route(
    '/api/v1/providers',
    createProviderRoutes({
      storage: options.storage,
      runtime,
      wsHub,
      appInternalRoot,
      onProviderDirsChanged: async () => {
        await Promise.all([
          orchestrator.invalidateWarmSessions(),
          codeSessionOrchestrator.invalidateWarmSessions(),
        ]);
      },
      resolveProfileEnv: (workspaceId, profile) =>
        pluginManager.resolveProviderProfileEnv(workspaceId, profile),
      redactText: (text) => pluginManager.redactText(text),
    }),
  );

  app.route(
    '/api/v1/bots',
    createBotRoutes({
      storage: options.storage,
      wsHub,
      runtime,
      isolator: options.isolator,
      appInternalRoot,
      fetchImpl: options.fetchImpl,
      getSecretStore: (workspaceId) => pluginManager.getSecretStore(workspaceId),
      resolveProfileEnv: (workspaceId, profile) =>
        pluginManager.resolveProviderProfileEnv(workspaceId, profile),
      memoryGardener,
      onBotCreated: () => orchestrator.invalidateWarmSessions(),
      onBotUpdated: (botId) => orchestrator.invalidateWarmSessions(botId),
      onBotDeleted: (botId) => orchestrator.closeSessionsForBot(botId),
    }),
  );

  app.route(
    '/api/v1/conversations',
    createConversationRoutes({
      storage: options.storage,
      runtime,
      orchestrator,
      botSdlcOrchestrator,
    }),
  );

  app.route(
    '/api/v1',
    createAttachmentRoutes({
      storage: options.storage,
      imageProcessor: options.imageProcessor,
    }),
  );

  app.route(
    '/api/v1/approvals',
    createApprovalRoutes({
      storage: options.storage,
      approvalGate,
      codeSessionOrchestrator,
      botSdlcOrchestrator,
    }),
  );

  app.route(
    '/api/v1/files',
    createFileRoutes({
      storage: options.storage,
    }),
  );

  app.route(
    '/api/v1/plugins',
    createPluginRoutes({
      storage: options.storage,
      pluginManager,
    }),
  );

  app.route(
    '/api/v1/mcp-servers',
    createMcpServerRoutes({
      storage: options.storage,
      pluginManager,
    }),
  );

  app.route(
    '/api/v1/skills',
    createSkillRoutes({
      storage: options.storage,
      pluginManager,
    }),
  );

  app.route(
    '/api/v1/rules',
    createRulesRoutes({
      storage: options.storage,
      pluginManager,
    }),
  );

  app.route(
    '/api/v1/user-layer',
    createUserLayerRoutes({
      storage: options.storage,
      pluginManager,
    }),
  );

  app.route(
    '/api/v1/secrets',
    createSecretRoutes({
      storage: options.storage,
      pluginManager,
    }),
  );

  app.route(
    '/api/v1/routines',
    createRoutineRoutes({
      storage: options.storage,
      engine: routineEngine,
      scheduler: routineScheduler,
      webhookServer,
      wsHub,
    }),
  );

  app.route(
    '/api/v1/services',
    createServiceRoutes({
      storage: options.storage,
      serviceManager,
    }),
  );

  app.route(
    '/api/v1/search',
    createSearchRoutes({
      storage: options.storage,
    }),
  );

  app.route(
    '/api/v1/projects',
    createProjectRoutes({
      storage: options.storage,
      gitWorktree,
      wsHub,
    }),
  );

  app.route(
    '/api/v1/code-sessions',
    createCodeSessionRoutes({
      storage: options.storage,
      orchestrator: codeSessionOrchestrator,
    }),
  );

  app.route('/internal/mcp/harness', harnessMcp.createRoutes());
  app.route('/internal/mcp/code-git', codeGitMcp.createRoutes());
  app.route('/internal/mcp/code-session', codeSessionMcp.createRoutes());
  app.route('/internal/services', serviceManager.createInternalEventRoutes());

  // External Streamable HTTP /mcp endpoint behind Bearer AuthStrategy (never on webhook port)
  app.on(['POST', 'GET', 'DELETE'], '/mcp', (c) => externalMcp.handleRequest(c));
  app.on(['POST', 'GET', 'DELETE'], '/mcp/', (c) => externalMcp.handleRequest(c));
  app.all('/mcp', (c) => externalMcp.handleRequest(c));
  app.all('/mcp/', (c) => externalMcp.handleRequest(c));

  // Unmatched API / internal endpoints always return JSON 404 (never SPA HTML)
  app.all('/api', (c) => c.json({ error: 'Not found' }, 404));
  app.all('/api/*', (c) => c.json({ error: 'Not found' }, 404));
  app.all('/internal', (c) => c.json({ error: 'Not found' }, 404));
  app.all('/internal/*', (c) => c.json({ error: 'Not found' }, 404));

  // Static web UI assets & SPA fallback on control plane
  const resolvedWebDir =
    options.webDir === null
      ? null
      : options.webDir !== undefined
        ? resolveWebAssetsDir({ cliWebDir: options.webDir })
        : resolveWebAssetsDir({ envWebDir: process.env.SINGULARITY_WEB_DIR });
  app.on(['GET', 'HEAD'], '*', createWebAssetsHandler({ webDir: resolvedWebDir }));

  return {
    app,
    sessionCookies,
    bootstrapCodes,
    wsHub,
    approvalGate,
    orchestrator,
    codeSessionOrchestrator,
    agentRunManager,
    externalMcp,
    botSdlcOrchestrator,
    agentVacuum,
    gitWorktree,
    harnessMcp,
    codeSessionMcp,
    pluginManager,
    attachmentSweeper,
    routineEngine,
    routineScheduler,
    memoryGardener,
    serviceManager,
    webhookServer,
  };
}

export function createDaemonApp(options: DaemonServerOptions): Hono<DaemonAppEnv> {
  return createDaemonContext(options).app;
}

export async function startDaemonServer(options: DaemonServerOptions): Promise<RunningDaemon> {
  const host = options.host ?? '127.0.0.1';
  let boundPort = options.port;
  const {
    app,
    sessionCookies,
    bootstrapCodes,
    wsHub,
    approvalGate,
    orchestrator,
    codeSessionOrchestrator,
    agentRunManager,
    externalMcp,
    botSdlcOrchestrator,
    agentVacuum,
    gitWorktree,
    harnessMcp,
    codeSessionMcp,
    pluginManager,
    attachmentSweeper,
    routineEngine,
    routineScheduler,
    memoryGardener,
    serviceManager,
    webhookServer,
  } = buildDaemonContext(options, () => boundPort);

  attachmentSweeper.start();

  let server: http.Server | null = null;
  let wss: WebSocketServer | null = null;
  let listenPromise: Promise<void> | null = null;
  let baseUrl = '';
  let actualPort = options.port;
  let webhookUrl: string | null = null;
  let webhookPort: number | null = null;
  const shouldStartWebhook = options.startWebhookListener ?? true;
  const shouldStartMemoryGardener = options.startMemoryGardener ?? true;

  const listen = async (): Promise<void> => {
    if (listenPromise) {
      await listenPromise;
      return;
    }

    listenPromise = (async () => {
      const boundServer = await new Promise<http.Server>((resolve) => {
        const srv = serve(
          {
            fetch: app.fetch,
            hostname: host,
            port: options.port,
          },
          () => {
            const addr = (srv as http.Server).address();
            boundPort = typeof addr === 'object' && addr ? addr.port : options.port;
            resolve(srv as http.Server);
          },
        );
      });
      server = boundServer;

      const boundWss = new WebSocketServer({ noServer: true });
      wss = boundWss;

      boundServer.on('upgrade', (req, socket, head) => {
        void (async () => {
          try {
            const hostHeader = typeof req.headers.host === 'string' ? req.headers.host : undefined;
            const allowlist = resolveAllowedHosts({
              boundHost: host,
              port: boundPort,
              extraAllowedHosts: options.allowedHosts ?? process.env.SINGULARITY_ALLOWED_HOSTS,
            });
            if (!validateHostHeader(hostHeader, allowlist)) {
              socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
              socket.destroy();
              return;
            }

            const url = new URL(req.url ?? '/', `http://${hostHeader}`);
            if (url.pathname !== '/api/v1/ws') {
              socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
              socket.destroy();
              return;
            }

            let ctx: RequestContext | null = null;
            const authHeader =
              typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;

            if (authHeader && authHeader.trim().length > 0) {
              const bearerToken = extractBearerToken(authHeader);
              const authenticated = await options.auth.authenticate(bearerToken);
              if (!authenticated) {
                socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
                socket.destroy();
                return;
              }
              ctx = { ...authenticated, authMode: 'bearer' };
            } else {
              const cookieHeader =
                typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined;
              const rawCookie = sessionCookies.parseSessionCookie(cookieHeader);
              if (rawCookie) {
                const claims = sessionCookies.verify(rawCookie);
                if (claims && options.auth.resolveSessionContext) {
                  const resolved = await options.auth.resolveSessionContext();
                  if (resolved) {
                    const originHeader =
                      typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
                    const secFetchSiteHeader =
                      typeof req.headers['sec-fetch-site'] === 'string'
                        ? req.headers['sec-fetch-site']
                        : undefined;
                    const csrfOk = validateCookieCsrf({
                      method: 'GET',
                      originHeader,
                      secFetchSiteHeader,
                      validatedHost: hostHeader!,
                      isWebSocketUpgrade: true,
                    });
                    if (!csrfOk) {
                      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
                      socket.destroy();
                      return;
                    }
                    ctx = { ...resolved, authMode: 'cookie' };
                  }
                }
              }
            }

            if (!ctx) {
              socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
              socket.destroy();
              return;
            }

            const wsRecord = await options.storage.repos.workspaces.getDefault();
            const workspaceId = wsRecord?.id ?? ctx.workspaceId;

            const afterSeqParam = url.searchParams.get('afterSeq');
            let afterSeq: number | undefined;
            if (afterSeqParam !== null && afterSeqParam !== '') {
              const parsed = Number(afterSeqParam);
              if (Number.isInteger(parsed) && parsed >= 0) {
                afterSeq = parsed;
              }
            }

            boundWss.handleUpgrade(req, socket, head, (ws) => {
              wsHub.handleConnection(ws, workspaceId, afterSeq);
            });
          } catch {
            socket.destroy();
          }
        })();
      });

      actualPort = boundPort;
      const trimmedHost = host.trim();
      const internalCallbackHost =
        trimmedHost === '0.0.0.0'
          ? '127.0.0.1'
          : trimmedHost === '::' || trimmedHost === '[::]'
            ? '[::1]'
            : formatHostForUrl(trimmedHost);
      baseUrl = `http://${internalCallbackHost}:${actualPort}`;
      orchestrator.setDaemonBaseUrl(baseUrl);
      codeSessionOrchestrator.setDaemonBaseUrl(baseUrl);
      agentRunManager.setDaemonBaseUrl(baseUrl);
      serviceManager.setDaemonBaseUrl(baseUrl);

      if (shouldStartWebhook) {
        await webhookServer.start();
        webhookUrl = webhookServer.url;
        webhookPort = webhookServer.port;
      }

      if (shouldStartMemoryGardener) {
        await memoryGardener.start();
      }
    })();

    try {
      await listenPromise;
    } catch (error) {
      listenPromise = null;
      throw error;
    }
  };

  if (!options.deferListen) {
    await listen();
  }

  return {
    get url() {
      return baseUrl;
    },
    get port() {
      return actualPort;
    },
    get webhookUrl() {
      return webhookUrl;
    },
    get webhookPort() {
      return webhookPort;
    },
    sessionCookies,
    bootstrapCodes,
    wsHub,
    approvalGate,
    orchestrator,
    codeSessionOrchestrator,
    agentRunManager,
    externalMcp,
    botSdlcOrchestrator,
    agentVacuum,
    gitWorktree,
    harnessMcp,
    codeSessionMcp,
    pluginManager,
    attachmentSweeper,
    routineEngine,
    routineScheduler,
    memoryGardener,
    serviceManager,
    webhookServer,
    listen,
    async close() {
      attachmentSweeper.stop();
      memoryGardener.stop();
      await externalMcp.close();
      await webhookServer.close();
      agentVacuum.close();
      routineScheduler.close();
      await routineEngine.close();
      await serviceManager.close();
      pluginManager.close();
      await codeSessionOrchestrator.closeAllSessions();
      await orchestrator.closeAllSessions();
      wsHub.closeAll();
      wss?.close();
      wss = null;
      if (server) {
        const boundServer = server;
        server = null;
        await new Promise<void>((resolve, reject) => {
          boundServer.close((err) => {
            if (err && (err as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') {
              reject(err);
              return;
            }
            resolve();
          });
          boundServer.closeIdleConnections?.();
          boundServer.closeAllConnections?.();
        });
      }
    },
  };
}
