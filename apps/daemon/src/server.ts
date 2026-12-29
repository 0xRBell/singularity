import crypto from 'node:crypto';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { WebSocketServer } from 'ws';
import { createDefaultDriverRegistry, type ExecutionIsolator } from '@singularity/acp';
import type { Project, Worktree } from '@singularity/contracts';
import type { GitCommandRunner, SecretStore } from '@singularity/plugins';
import type { StorageProvider } from '@singularity/storage';
import { ApprovalGate } from './approval-gate.js';
import { extractBearerToken, type AuthStrategy } from './auth.js';
import { MemoryGardener } from './automation/memory-gardener.js';
import { RoutineEngine } from './automation/routine-engine.js';
import { RoutineScheduler } from './automation/scheduler.js';
import { ServiceManager } from './automation/service-manager.js';
import { WebhookReceiverServer } from './automation/webhook-server.js';
import { BotSdlcOrchestrator } from './bot-sdlc-orchestrator.js';
import { AgentVacuumService } from './code/agent-vacuum.js';
import { CodeGitMcpServer } from './code/code-git-mcp.js';
import { CodeSessionMcpServer } from './code/code-session-mcp.js';
import { CodeSessionOrchestrator } from './code/code-session-orchestrator.js';
import { GitWorktreeService } from './code/git-worktree.js';
import { HarnessMcpServer } from './harness-mcp.js';
import { TurnOrchestrator } from './orchestrator.js';
import { PluginManager } from './plugin-manager.js';
import { createApprovalRoutes } from './routes/approvals.js';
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
import { WsHub } from './ws-hub.js';

export interface DaemonServerOptions {
  host?: string;
  port: number;
  webhookPort?: number;
  startWebhookListener?: boolean;
  startMemoryGardener?: boolean;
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
}

export interface RunningDaemon {
  readonly url: string;
  readonly port: number;
  readonly webhookUrl: string | null;
  readonly webhookPort: number | null;
  readonly wsHub: WsHub;
  readonly approvalGate: ApprovalGate;
  readonly orchestrator: TurnOrchestrator;
  readonly codeSessionOrchestrator: CodeSessionOrchestrator;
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
  close(): Promise<void>;
}

export interface DaemonRuntimeContext {
  app: Hono<DaemonAppEnv>;
  wsHub: WsHub;
  approvalGate: ApprovalGate;
  orchestrator: TurnOrchestrator;
  codeSessionOrchestrator: CodeSessionOrchestrator;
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
  const startedAt = Date.now();
  const version = options.version ?? '0.1.0';
  const runtime = options.runtime ?? createDefaultRuntimeAdapter();
  const appInternalRoot =
    options.appInternalRoot ??
    process.env.SINGULARITY_HOME ??
    path.join(os.homedir(), '.singularity');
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
      return schedulerRef.emitServiceEvent(
        workspaceId,
        serviceId,
        serviceSlug,
        eventType,
        payload,
      );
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

  const resolvedWebhookPort =
    options.webhookPort ?? (options.port === 0 ? 0 : 43020);
  const webhookServer = new WebhookReceiverServer({
    host: options.host ?? '127.0.0.1',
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
      typeof maybeStatus === 'number'
        ? (maybeStatus as 400 | 401 | 403 | 404 | 409 | 500)
        : 500;
    const message = err instanceof Error ? err.message : 'Internal Server Error';
    return c.json({ error: message }, status);
  });

  app.notFound((c) => c.json({ error: 'Not found' }, 404));

  app.use(
    '/api/*',
    cors({
      origin: (origin) => {
        if (!origin) return '*';
        if (
          origin.startsWith('http://localhost:') ||
          origin.startsWith('http://127.0.0.1:') ||
          origin === 'app://singularity'
        ) {
          return origin;
        }
        return '';
      },
      allowHeaders: ['Authorization', 'Content-Type'],
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    }),
  );

  app.use('/api/v1/*', async (c, next) => {
    const token = extractBearerToken(c.req.header('authorization'));
    const ctx = await options.auth.authenticate(token);
    if (!ctx) {
      return c.json({ error: 'Unauthorized' }, 401);
    }
    c.set('requestContext', ctx);
    await next();
    return undefined;
  });

  app.route(
    '/api/v1/system',
    createSystemRoutes({
      storage: options.storage,
      version,
      startedAt,
      buildMtimeMs: options.buildMtimeMs,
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

  return {
    app,
    wsHub,
    approvalGate,
    orchestrator,
    codeSessionOrchestrator,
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

export async function startDaemonServer(
  options: DaemonServerOptions,
): Promise<RunningDaemon> {
  const host = options.host ?? '127.0.0.1';
  const {
    app,
    wsHub,
    approvalGate,
    orchestrator,
    codeSessionOrchestrator,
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
  } = createDaemonContext(options);

  attachmentSweeper.start();

  const server = await new Promise<http.Server>((resolve) => {
    const srv = serve(
      {
        fetch: app.fetch,
        hostname: host,
        port: options.port,
      },
      () => resolve(srv as http.Server),
    );
  });

  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? '/', `http://${host}`);
        if (url.pathname !== '/api/v1/ws') {
          socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
          socket.destroy();
          return;
        }

        const token =
          extractBearerToken(req.headers.authorization) ??
          url.searchParams.get('token');
        const ctx = await options.auth.authenticate(token);
        if (!ctx) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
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

        wss.handleUpgrade(req, socket, head, (ws) => {
          wsHub.handleConnection(ws, workspaceId, afterSeq);
        });
      } catch {
        socket.destroy();
      }
    })();
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : options.port;
  const baseUrl = `http://${host}:${actualPort}`;
  orchestrator.setDaemonBaseUrl(baseUrl);
  codeSessionOrchestrator.setDaemonBaseUrl(baseUrl);
  serviceManager.setDaemonBaseUrl(baseUrl);

  const shouldStartWebhook = options.startWebhookListener ?? true;
  if (shouldStartWebhook) {
    await webhookServer.start();
  }

  const shouldStartMemoryGardener = options.startMemoryGardener ?? true;
  if (shouldStartMemoryGardener) {
    await memoryGardener.start();
  }

  return {
    url: baseUrl,
    port: actualPort,
    webhookUrl: shouldStartWebhook ? webhookServer.url : null,
    webhookPort: shouldStartWebhook ? webhookServer.port : null,
    wsHub,
    approvalGate,
    orchestrator,
    codeSessionOrchestrator,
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
    async close() {
      attachmentSweeper.stop();
      memoryGardener.stop();
      await webhookServer.close();
      agentVacuum.close();
      routineScheduler.close();
      await routineEngine.close();
      await serviceManager.close();
      pluginManager.close();
      await codeSessionOrchestrator.closeAllSessions();
      await orchestrator.closeAllSessions();
      wsHub.closeAll();
      wss.close();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
