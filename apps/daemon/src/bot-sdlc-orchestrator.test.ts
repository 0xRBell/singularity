import { execFile as nodeExecFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_APP_BASE_PROMPT,
  WorkspaceSettingsSchema,
  type Bot,
  type CodeBrief,
  type Conversation,
  type Project,
  type ProviderProfile,
  type Workspace,
} from '@singularity/contracts';
import {
  checkPathAccess,
  NoopIsolator,
  type AcpSessionHandle,
  type DetectionResult,
  type IsolationPolicy,
  type ProviderDriver,
  type SpawnSessionParams,
} from '@singularity/acp';
import { createSqliteStorageProvider, type StorageProvider } from '@singularity/storage';
import { ApprovalGate } from './approval-gate.js';
import { BotSdlcOrchestrator } from './bot-sdlc-orchestrator.js';
import { CodeGitMcpServer } from './code/code-git-mcp.js';
import { CodeSessionMcpServer } from './code/code-session-mcp.js';
import { CodeSessionOrchestrator } from './code/code-session-orchestrator.js';
import { GitWorktreeService } from './code/git-worktree.js';
import { formatBriefOpeningContext } from './code/orchestration-protocol.js';
import { TurnOrchestrator } from './orchestrator.js';
import type { PluginManager } from './plugin-manager.js';
import type { ProviderRuntimeAdapter } from './routes/providers.js';
import { composeSystemPromptParts } from './system-prompt.js';
import { WsHub } from './ws-hub.js';

const execFileAsync = promisify(nodeExecFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const res = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return res.stdout.trim();
}

async function initTempGitRepo(baseDir: string, name: string): Promise<string> {
  const repoDir = path.join(baseDir, name);
  await fs.promises.mkdir(repoDir, { recursive: true });
  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'user.email', 'test@singularity.local']);
  await git(repoDir, ['config', 'user.name', 'Test User']);
  await fs.promises.writeFile(path.join(repoDir, 'README.md'), `# ${name}\n`, 'utf8');
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'initial commit']);
  return fs.promises.realpath(repoDir);
}

async function waitFor(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 6000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for condition');
}

function makeBrief(overrides: Partial<CodeBrief> = {}): CodeBrief {
  return {
    goal: 'Implement auth redirect',
    owns: ['src/auth/**'],
    constraints: ['Keep existing API compatible'],
    acceptanceCheck: 'Tests pass',
    sharedDecisions: ['Use PKCE'],
    skills: [],
    ...overrides,
  };
}

describe('BotSdlcOrchestrator & Bot read-only repo isolation (Milestone 2)', () => {
  let tmpDir: string;
  let workspaceRoot: string;
  let appInternalRoot: string;
  let storage: StorageProvider;
  let wsHub: WsHub;
  let approvalGate: ApprovalGate;
  let gitWorktree: GitWorktreeService;
  let turnOrchestrator: TurnOrchestrator;
  let codeOrchestrator: CodeSessionOrchestrator;
  let botSdlc: BotSdlcOrchestrator;
  let emittedEvents: Array<{ type: string; payload: unknown }>;
  let spawnedParams: SpawnSessionParams[];
  let promptsByBot: Map<string, string[]>;
  let promptGateByCwd: Map<string, () => Promise<void>>;
  let failNextCodeTurn = false;
  let pluginSkills: Array<{
    name: string;
    description: string;
    path: string;
    enabled: boolean;
    shadowedBy?: string | null;
  }>;
  let ws: Workspace;
  let prof1: ProviderProfile;
  let prof2: ProviderProfile;
  let emBot: Bot;
  let peerBot: Bot;
  let emDirectChat: Conversation;
  let engChannel: Conversation;
  let project: Project;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'singularity-m2-'));
    workspaceRoot = path.join(tmpDir, 'workspace');
    appInternalRoot = path.join(tmpDir, '.singularity');
    fs.mkdirSync(path.join(workspaceRoot, 'bots', 'em', 'private'), { recursive: true });
    fs.mkdirSync(path.join(workspaceRoot, 'bots', 'peer', 'private'), { recursive: true });
    fs.mkdirSync(path.join(workspaceRoot, 'shared'), { recursive: true });
    fs.mkdirSync(appInternalRoot, { recursive: true });
    fs.writeFileSync(path.join(appInternalRoot, 'daemon.token'), 'secret-token');
    fs.writeFileSync(path.join(appInternalRoot, 'singularity.db'), '');

    emittedEvents = [];
    spawnedParams = [];
    promptsByBot = new Map();
    promptGateByCwd = new Map();
    failNextCodeTurn = false;
    pluginSkills = [
      {
        name: 'code-review',
        description: 'Review code carefully',
        path: path.join(workspaceRoot, 'shared', 'skills', 'code-review', 'SKILL.md'),
        enabled: true,
        shadowedBy: null,
      },
      {
        name: 'disabled-skill',
        description: 'Disabled',
        path: path.join(workspaceRoot, 'shared', 'skills', 'disabled-skill', 'SKILL.md'),
        enabled: false,
        shadowedBy: null,
      },
    ];

    storage = createSqliteStorageProvider({ dbPath: ':memory:' });
    await storage.migrate();

    wsHub = new WsHub();
    const origBroadcast = wsHub.broadcast.bind(wsHub);
    wsHub.broadcast = ((workspaceId: string, type: string, payload: unknown) => {
      emittedEvents.push({ type, payload });
      return origBroadcast(workspaceId, type as never, payload as never);
    }) as typeof wsHub.broadcast;

    approvalGate = new ApprovalGate(storage, wsHub);
    gitWorktree = new GitWorktreeService();

    let seq = 0;
    const mockDriver: ProviderDriver = {
      id: 'mock-acp',
      displayName: 'Mock ACP',
      transport: 'acp-stdio',
      async detectInstallation(): Promise<DetectionResult> {
        return {
          driverId: 'mock-acp',
          installed: true,
          binaryPath: '/usr/local/bin/mock-acp',
          version: '1.0.0',
        };
      },
      async checkAuth() {
        return 'authenticated';
      },
      buildAuthFlow() {
        return { kind: 'acp-authenticate' };
      },
      async testConnection() {
        return {
          ok: true,
          authStatus: 'authenticated',
          authMethods: [],
          models: ['base-model', 'child-model', 'bot-code-model', 'override-model'],
          latencyMs: 1,
          capabilities: {
            supportsLoadSession: false,
            supportsSystemPrompt: 'append',
            supportsMcpStdio: true,
            supportsMcpHttp: true,
            supportsMultimodal: false,
            supportsModelSelection: true,
            supportsCodeMode: true,
            supportsPermissionRequests: true,
          },
        };
      },
      async spawnSession(params: SpawnSessionParams): Promise<AcpSessionHandle> {
        spawnedParams.push(params);
        const sessionId = `acp_${++seq}`;
        let currentModel = params.model ?? params.profile.defaultModel ?? 'base-model';
        const botKey = params.botId ?? '__code_session__';
        return {
          acpSessionId: sessionId,
          capabilities: params.profile.capabilities,
          get activeModel() {
            return currentModel;
          },
          async setModel(model: string) {
            currentModel = model;
            return true;
          },
          async prompt(text: string, incomingTurnId?: string) {
            const turnId = incomingTurnId ?? `turn_${seq}`;
            const list = promptsByBot.get(botKey) ?? [];
            list.push(text);
            promptsByBot.set(botKey, list);

            const gate = promptGateByCwd.get(params.cwd);
            if (gate) {
              await gate();
            }

            if (botKey === '__code_session__' && failNextCodeTurn) {
              failNextCodeTurn = false;
              params.onEvent?.({
                type: 'turn.failed',
                turnId,
                error: 'Test suite failed on auth.test.ts',
              });
              return;
            }
            if (botKey === '__code_session__') {
              params.onEvent?.({
                type: 'tool.started',
                turnId,
                callId: `tc_${seq}`,
                name: 'Bash',
                input: { command: 'pnpm test' },
              });
              params.onEvent?.({
                type: 'tool.completed',
                turnId,
                callId: `tc_${seq}`,
                status: 'completed',
                output: 'RAW_TOOL_SECRET_OUTPUT_DO_NOT_LEAK',
                durationMs: 10,
              });
              params.onEvent?.({
                type: 'message.delta',
                turnId,
                delta: 'Implemented slice and ran tests.',
              });
              params.onEvent?.({ type: 'turn.completed', turnId });
              return;
            }
            params.onEvent?.({ type: 'message.delta', turnId, delta: `Ack from ${botKey}` });
            params.onEvent?.({ type: 'turn.completed', turnId });
          },
          async cancel() {},
          async close() {},
        };
      },
      async resumeSession(params: SpawnSessionParams): Promise<AcpSessionHandle> {
        return this.spawnSession(params);
      },
    };

    const runtime: ProviderRuntimeAdapter = {
      getDriver(id: string) {
        return id === 'mock-acp' ? mockDriver : undefined;
      },
      listDrivers() {
        return [mockDriver];
      },
    };

    const mockPluginManager = {
      listSkills: async () => pluginSkills,
      getRules: async () => null,
      getReadOnlyUserLayerPaths: async () => [],
      getReadOnlyWorkspaceSkillPaths: async () => [],
      resolveMcpServersForBot: async () => [],
      resolveMcpServersForCodeSession: async () => [],
      resolveProviderProfileEnv: async () => ({}),
      runHooks: async () => ({ decision: { action: 'allow' }, warnings: [] }),
      redactText: (t: string) => t,
      redactUnknown: <T>(v: T) => v,
    } as unknown as PluginManager;

    turnOrchestrator = new TurnOrchestrator({
      storage,
      wsHub,
      approvalGate,
      runtime,
      pluginManager: mockPluginManager,
      isolator: new NoopIsolator(),
      appInternalRoot,
    });

    const codeGitMcp = new CodeGitMcpServer();
    const codeSessionMcp = new CodeSessionMcpServer();
    codeOrchestrator = new CodeSessionOrchestrator({
      storage,
      wsHub,
      approvalGate,
      runtime,
      pluginManager: mockPluginManager,
      gitWorktree,
      codeGitMcp,
      codeSessionMcp,
      isolator: new NoopIsolator(),
      appInternalRoot,
    });

    botSdlc = new BotSdlcOrchestrator({
      storage,
      gitWorktree,
      approvalGate,
      wsHub,
      codeSessionOrchestrator: codeOrchestrator,
      conversationHost: turnOrchestrator,
    });

    turnOrchestrator.setCodeSessionOrchestrator(codeOrchestrator);
    turnOrchestrator.setBotSdlcOrchestrator(botSdlc);
    codeOrchestrator.setBotSdlcOrchestrator(botSdlc);

    const now = new Date().toISOString();
    ws = await storage.repos.workspaces.upsert({
      id: 'ws_m2',
      name: 'Singularity',
      rootPath: workspaceRoot,
      baseSystemPrompt: DEFAULT_APP_BASE_PROMPT,
      maxAutonomousHops: 6,
      isolationGlobalEnabled: true,
      settings: WorkspaceSettingsSchema.parse({
        codeSpawnPause: 3,
        botAutonomousCycleLimit: 2,
        autoVacuumMergedPullRequests: true,
        agentIdleVacuumHours: 24,
      }),
      initialized: true,
      createdAt: now,
      updatedAt: now,
    });

    prof1 = await storage.repos.providerProfiles.upsert({
      id: 'prof_1',
      workspaceId: ws.id,
      driverId: 'mock-acp',
      name: 'Primary',
      commandOverride: null,
      args: [],
      defaultModel: 'base-model',
      defaultReasoningLevel: 'medium',
      childDefaultModel: 'child-model',
      childDefaultReasoningLevel: 'low',
      envSecretRefs: {},
      capabilities: {
        supportsLoadSession: false,
        supportsSystemPrompt: 'append',
        supportsMcpStdio: true,
        supportsMcpHttp: true,
        supportsMultimodal: false,
        supportsModelSelection: true,
        supportsCodeMode: true,
        supportsPermissionRequests: true,
      },
      modelCatalog: undefined,
      authStatus: 'authenticated',
      createdAt: now,
      updatedAt: now,
    });

    prof2 = await storage.repos.providerProfiles.upsert({
      id: 'prof_2',
      workspaceId: ws.id,
      driverId: 'mock-acp',
      name: 'Secondary',
      commandOverride: null,
      args: [],
      defaultModel: 'prof2-default',
      defaultReasoningLevel: 'medium',
      childDefaultModel: 'prof2-child',
      childDefaultReasoningLevel: 'high',
      envSecretRefs: {},
      capabilities: prof1.capabilities,
      modelCatalog: undefined,
      authStatus: 'authenticated',
      createdAt: now,
      updatedAt: now,
    });

    emBot = await storage.repos.bots.upsert({
      id: 'bot_em',
      workspaceId: ws.id,
      slug: 'em',
      name: 'Engineering Manager',
      description: 'Manages engineering delivery',
      avatar: { kind: 'horizon', value: 'cobalt' },
      defaultProviderProfileId: prof1.id,
      defaultModel: 'base-model',
      defaultReasoningLevel: 'medium',
      defaultCodeProviderProfileId: prof1.id,
      defaultCodeModel: 'bot-code-model',
      defaultCodeReasoningLevel: 'high',
      instructions: 'Coordinate engineering slices cleanly.',
      overrideBasePrompt: false,
      autonomyPolicy: { mode: 'workspace_auto', rules: [] },
      isolationEnabled: true,
      mcpOverrides: {},
      skillOverrides: {},
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    peerBot = await storage.repos.bots.upsert({
      id: 'bot_peer',
      workspaceId: ws.id,
      slug: 'peer',
      name: 'Peer Bot',
      description: 'Peer teammate',
      avatar: { kind: 'horizon', value: 'sage' },
      defaultProviderProfileId: prof1.id,
      defaultModel: 'base-model',
      defaultReasoningLevel: null,
      defaultCodeProviderProfileId: null,
      defaultCodeModel: null,
      defaultCodeReasoningLevel: null,
      instructions: '',
      overrideBasePrompt: false,
      autonomyPolicy: { mode: 'workspace_auto', rules: [] },
      isolationEnabled: true,
      mcpOverrides: {},
      skillOverrides: {},
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    emDirectChat = await storage.repos.conversations.upsert({
      id: 'conv_em_dc',
      workspaceId: ws.id,
      kind: 'direct_chat',
      title: 'Engineering Manager',
      topic: '',
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: emBot.id,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    engChannel = await storage.repos.conversations.upsert({
      id: 'conv_eng',
      workspaceId: ws.id,
      kind: 'channel',
      title: 'engineering',
      topic: 'SDLC coordination',
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: emBot.id,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    await storage.repos.conversations.addMember({
      conversationId: engChannel.id,
      actorKind: 'bot',
      actorId: emBot.id,
      role: 'member',
      joinedAt: now,
    });
    await storage.repos.conversations.addMember({
      conversationId: engChannel.id,
      actorKind: 'bot',
      actorId: peerBot.id,
      role: 'member',
      joinedAt: now,
    });

    const repoPath = await initTempGitRepo(tmpDir, 'singularity-demo');
    project = await storage.repos.projects.upsert({
      id: 'proj_1',
      workspaceId: ws.id,
      name: 'singularity-demo',
      rootPath: repoPath,
      primaryWorktreeId: null,
      defaultBranch: 'main',
      createdAt: now,
    });
  });

  afterEach(async () => {
    await codeOrchestrator.closeAllSessions();
    await turnOrchestrator.closeAllSessions();
    await storage.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('grants isolated Bots automatic read-only access to registered Projects and owned managed Worktrees while denying writes and secrets', async () => {
    // Launch a Bot-owned root session so it creates a managed worktree under appInternalRoot
    await storage.repos.bots.upsert({
      ...emBot,
      autonomyPolicy: { mode: 'full_auto', rules: [] },
    });
    const dispatched = await botSdlc.dispatchCodeSessions(ws.id, emBot.id, emDirectChat.id, {
      sessions: [{ title: 'Auth API', projectId: project.id, brief: makeBrief() }],
    });
    expect(dispatched.status).toBe('launched');
    if (dispatched.status !== 'launched') return;
    expect(dispatched.sessions[0]!.worktreeId).not.toBeNull();
    const wt = await storage.repos.worktrees.getById(dispatched.sessions[0]!.worktreeId!);
    expect(wt).not.toBeNull();

    const emRoPaths = await turnOrchestrator.collectBotReadOnlyRepoPaths(ws.id, emBot.id);
    expect(emRoPaths).toContain(project.rootPath);
    expect(emRoPaths).toContain(wt!.path);

    // Peer bot sees registered project root read-only, NOT em's managed worktree
    const peerRoPaths = await turnOrchestrator.collectBotReadOnlyRepoPaths(ws.id, peerBot.id);
    expect(peerRoPaths).toContain(project.rootPath);
    expect(peerRoPaths).not.toContain(wt!.path);

    const emPolicy: IsolationPolicy = {
      workspaceRoot,
      appInternalRoot,
      botHomeDir: path.join(workspaceRoot, 'bots', 'em'),
      botPrivateDir: path.join(workspaceRoot, 'bots', 'em', 'private'),
      otherBotHomes: [path.join(workspaceRoot, 'bots', 'peer')],
      otherBotPrivateDirs: [path.join(workspaceRoot, 'bots', 'peer', 'private')],
      sharedDir: path.join(workspaceRoot, 'shared'),
      extraReadWritePaths: [],
      readOnlyWorktreePaths: emRoPaths,
    };

    expect(
      checkPathAccess(path.join(project.rootPath, 'README.md'), 'read', emPolicy).allowed,
    ).toBe(true);
    expect(
      checkPathAccess(path.join(project.rootPath, 'README.md'), 'write', emPolicy).allowed,
    ).toBe(false);
    expect(checkPathAccess(path.join(wt!.path, 'README.md'), 'read', emPolicy).allowed).toBe(true);
    expect(checkPathAccess(path.join(wt!.path, 'README.md'), 'write', emPolicy).allowed).toBe(
      false,
    );
    expect(
      checkPathAccess(path.join(appInternalRoot, 'daemon.token'), 'read', emPolicy).allowed,
    ).toBe(false);
    expect(
      checkPathAccess(path.join(appInternalRoot, 'singularity.db'), 'read', emPolicy).allowed,
    ).toBe(false);
    expect(
      checkPathAccess(
        path.join(workspaceRoot, 'bots', 'peer', 'private', 'secret.md'),
        'read',
        emPolicy,
      ).allowed,
    ).toBe(false);

    const prompt = composeSystemPromptParts({
      workspace: ws,
      bot: emBot,
      conversation: emDirectChat,
      registeredProjects: [project],
    });
    expect(prompt.stableText).toContain('## Agent Management');
    expect(prompt.fullText).toContain(project.rootPath);
  });

  it('implements Plan-then-Run code_dispatch Approval with edits, overlap warnings, Skills validation/injection, and model precedence', async () => {
    // Reject unregistered project
    await expect(
      botSdlc.dispatchCodeSessions(ws.id, emBot.id, emDirectChat.id, {
        sessions: [{ title: 'Bad proj', projectId: 'proj_missing', brief: makeBrief() }],
      }),
    ).rejects.toMatchObject({ status: 400 });

    // Reject unknown/disabled skills and create nothing
    await expect(
      botSdlc.dispatchCodeSessions(ws.id, emBot.id, emDirectChat.id, {
        sessions: [
          {
            title: 'Bad skill',
            projectId: project.id,
            brief: makeBrief({ skills: ['disabled-skill'] }),
          },
        ],
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(await storage.repos.codeSessions.list(ws.id)).toHaveLength(0);

    // Checked-out branch refused with 409 BRANCH_CHECKED_OUT
    await expect(
      botSdlc.dispatchCodeSessions(ws.id, emBot.id, emDirectChat.id, {
        sessions: [
          {
            title: 'Main branch conflict',
            projectId: project.id,
            branch: 'main',
            brief: makeBrief(),
          },
        ],
      }),
    ).rejects.toMatchObject({ status: 409, code: 'BRANCH_CHECKED_OUT' });

    // workspace_auto Bot raises one editable code_dispatch Approval with overlap warning
    const pending = await botSdlc.dispatchCodeSessions(ws.id, emBot.id, emDirectChat.id, {
      sessions: [
        {
          title: 'Slice A',
          projectId: project.id,
          brief: makeBrief({ owns: ['src/auth'], skills: ['code-review'] }),
        },
        {
          title: 'Slice B',
          projectId: project.id,
          brief: makeBrief({ owns: ['src/auth/login.ts'] }),
        },
      ],
    });
    expect(pending.status).toBe('pending_approval');
    if (pending.status !== 'pending_approval') return;
    expect(pending.overlapWarnings.length).toBeGreaterThan(0);
    expect(await storage.repos.codeSessions.list(ws.id)).toHaveLength(0);

    // approve_always rejected on code_dispatch
    const badDecision = await approvalGate.resolveApproval(
      pending.approvalId,
      'approve_always',
      'local-owner',
      undefined,
      ws.id,
    );
    expect(badDecision.status).toBe('invalid_decision');

    // Deny launches zero sessions
    const denyRes = await botSdlc.resolveCodeDispatch(ws.id, pending.approvalId, 'deny');
    expect(denyRes.status).toBe('denied');
    expect(await storage.repos.codeSessions.list(ws.id)).toHaveLength(0);

    // Re-propose and approve with editedSplit testing model precedence:
    // 1) Explicit override -> override-model
    // 2) Bot defaultCodeModel on bot's defaultCodeProviderProfileId -> bot-code-model
    // 3) Different profile (prof2) without model -> prof2.childDefaultModel (prof2-child)
    const pending2 = await botSdlc.dispatchCodeSessions(ws.id, emBot.id, emDirectChat.id, {
      sessions: [{ title: 'Draft', projectId: project.id, brief: makeBrief() }],
    });
    if (pending2.status !== 'pending_approval') throw new Error('expected pending');

    const launched = await botSdlc.resolveCodeDispatch(ws.id, pending2.approvalId, 'approve_once', {
      children: [
        {
          title: 'Edited Explicit Override',
          projectId: project.id,
          model: 'override-model',
          effort: 'low',
          brief: makeBrief({ skills: ['code-review'] }),
        },
        {
          title: 'Edited Bot Default',
          projectId: project.id,
          brief: makeBrief(),
        },
        {
          title: 'Edited Prof2 Child Default',
          projectId: project.id,
          providerProfileId: prof2.id,
          brief: makeBrief(),
        },
      ],
    });
    expect(launched.status).toBe('launched');
    expect(launched.sessions).toHaveLength(3);

    const s0 = await storage.repos.codeSessions.getById(launched.sessions[0]!.id);
    const s1 = await storage.repos.codeSessions.getById(launched.sessions[1]!.id);
    const s2 = await storage.repos.codeSessions.getById(launched.sessions[2]!.id);
    expect(s0?.autonomyPolicy).toBe('code_loose');
    expect(s0?.codeMode).toBe('off');
    expect(s0?.linkedBotId).toBe(emBot.id);
    expect(s0?.linkedConversationId).toBe(emDirectChat.id);
    expect(s0?.lastTurnInitiator).toBe('bot');
    expect(s0?.model).toBe('override-model');
    expect(s1?.model).toBe('bot-code-model');
    expect(s1?.effort).toBe('high');
    expect(s2?.providerProfileId).toBe(prof2.id);
    expect(s2?.model).toBe('prof2-child');
    expect(s2?.effort).toBe('high');

    // Brief opening context includes resolved SKILL.md path
    const formattedBrief = formatBriefOpeningContext(makeBrief({ skills: ['code-review'] }), [
      { name: 'code-review', path: pluginSkills[0]!.path },
    ]);
    expect(formattedBrief).toContain('code-review');
    expect(formattedBrief).toContain(pluginSkills[0]!.path);
  });

  it('enforces full_auto codeSpawnPause, human-takeover wake suppression, coalesced batched wakes, cycle limits, unlink wakes, and message_manager auth', async () => {
    await storage.repos.bots.upsert({
      ...emBot,
      autonomyPolicy: { mode: 'full_auto', rules: [] },
    });

    // Gate code turns so all 3 finish together while EM is idle/coalescing
    let releaseCodeTurns!: () => void;
    const codeTurnBarrier = new Promise<void>((resolve) => {
      releaseCodeTurns = resolve;
    });

    // Dispatch 3 sessions (hits codeSpawnPause = 3 exact, succeeds)
    const batch = await botSdlc.dispatchCodeSessions(ws.id, emBot.id, emDirectChat.id, {
      sessions: [
        { title: 'API', projectId: project.id, brief: makeBrief({ owns: ['src/api'] }) },
        { title: 'UI', projectId: project.id, brief: makeBrief({ owns: ['src/ui'] }) },
        { title: 'Tests', projectId: project.id, brief: makeBrief({ owns: ['src/tests'] }) },
      ],
    });
    expect(batch.status).toBe('launched');
    if (batch.status !== 'launched') return;

    // 4th dispatch exceeds codeSpawnPause = 3 -> raises code_spawn_continue
    const pausedSpawn = await botSdlc.dispatchCodeSessions(ws.id, emBot.id, emDirectChat.id, {
      sessions: [
        { title: 'Extra', projectId: project.id, brief: makeBrief({ owns: ['src/extra'] }) },
      ],
    });
    expect(pausedSpawn.status).toBe('paused_spawn_limit');

    // Wait for all 3 code sessions and their onRootTurnSettled wakes to finish
    releaseCodeTurns();
    await waitFor(async () => {
      const allIdle = batch.sessions.every(
        (s) => codeOrchestrator.getRuntimeState(s.id) === 'idle',
      );
      const state = await storage.repos.botAutonomousState.get(emBot.id, emDirectChat.id);
      const pending = await storage.repos.botPendingWakes.listByTarget(emBot.id, emDirectChat.id);
      const emPromptsReady = (promptsByBot.get(emBot.id)?.length ?? 0) >= 1;
      const busy = turnOrchestrator.isBotSessionBusy(ws.id, emBot.id, emDirectChat.id);
      // Either all 3 settled into <=2 cycles (and no more pending), or 3rd hit cycle limit=2
      const settledCycles = (state?.cycleCount ?? 0) + pending.length;
      return allIdle && settledCycles >= 1 && emPromptsReady && !busy;
    });
    // Give any trailing getWorktreeDiff inside onRootTurnSettled a brief beat to finish
    await new Promise((resolve) => setTimeout(resolve, 100));
    await waitFor(() => !turnOrchestrator.isBotSessionBusy(ws.id, emBot.id, emDirectChat.id));

    // Ensure raw tool output never leaked into EM wake prompt
    const emPrompts = promptsByBot.get(emBot.id) ?? [];
    expect(emPrompts.length).toBeGreaterThanOrEqual(1);
    expect(emPrompts.join('\n')).not.toContain('RAW_TOOL_SECRET_OUTPUT_DO_NOT_LEAK');

    // Reset state & any paused residual wakes, then verify 3 pre-queued wakes coalesce into ONE single cycle_count increment
    await storage.repos.botPendingWakes.deleteByTarget(emBot.id, emDirectChat.id);
    await storage.repos.botAutonomousState.reset(emBot.id, emDirectChat.id);
    const prevPromptCount = (promptsByBot.get(emBot.id) ?? []).length;
    for (const s of batch.sessions) {
      await storage.repos.botPendingWakes.insert({
        id: `bpw_batch_${s.id}`,
        workspaceId: ws.id,
        botId: emBot.id,
        conversationId: emDirectChat.id,
        sourceCodeSessionId: s.id,
        kind: 'completed',
        payloadJson: JSON.stringify({
          title: s.title,
          summary: `${s.title} done`,
          branch: s.branch,
        }),
        createdAt: new Date().toISOString(),
      });
    }
    const deliverRes = await botSdlc.deliverPendingWakes(ws.id, emBot.id, emDirectChat.id);
    expect(deliverRes).toBe('triggered');
    await waitFor(
      () =>
        (promptsByBot.get(emBot.id) ?? []).length >= prevPromptCount + 1 &&
        !turnOrchestrator.isBotSessionBusy(ws.id, emBot.id, emDirectChat.id),
    );
    const stateAfterBatch = await storage.repos.botAutonomousState.get(emBot.id, emDirectChat.id);
    expect(stateAfterBatch?.cycleCount).toBe(1);
    const latestWakePrompt = (promptsByBot.get(emBot.id) ?? []).at(-1)!;
    expect(latestWakePrompt).toContain('API');
    expect(latestWakePrompt).toContain('UI');
    expect(latestWakePrompt).toContain('Tests');
    expect(latestWakePrompt).toContain('## Agent Updates for @');
    expect(latestWakePrompt).not.toMatch(/\bid:\s*cs_/);
    expect(latestWakePrompt).not.toMatch(/Still running managed roots:.*\bcs_/);
    const wakeNotes = await storage.repos.messages.listByConversation(emDirectChat.id, {
      limit: 80,
    });
    expect(
      wakeNotes.some(
        (message) =>
          message.contentMd.includes('## Agent Updates for @') &&
          message.contentMd.includes('API') &&
          !/\bid:\s*cs_/.test(message.contentMd),
      ),
    ).toBe(true);

    // Human takeover on a Bot-managed Code Session MUST NOT wake EM
    const targetId = batch.sessions[0]!.id;
    await waitFor(() => codeOrchestrator.getRuntimeState(targetId) === 'idle');
    const countBeforeHuman = (promptsByBot.get(emBot.id) ?? []).length;
    await codeOrchestrator.sendMessage(
      ws.id,
      targetId,
      { contentMd: 'Manual human tweak' },
      { authorKind: 'human', authorId: 'local-owner' },
    );
    await waitFor(() => codeOrchestrator.getRuntimeState(targetId) === 'idle');
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect((await storage.repos.codeSessions.getById(targetId))?.lastTurnInitiator).toBe('human');
    expect((promptsByBot.get(emBot.id) ?? []).length).toBe(countBeforeHuman);
    expect(
      await storage.repos.botPendingWakes.listByTarget(emBot.id, emDirectChat.id),
    ).toHaveLength(0);

    // Hit botAutonomousCycleLimit (= 2): increment once more via escalation, next wake pauses
    const esc1 = await botSdlc.handleMessageManager(
      ws.id,
      targetId,
      'Need API schema decision',
      'escalation',
    );
    expect(esc1.delivered).toBe('triggered');
    await waitFor(() => !turnOrchestrator.isBotSessionBusy(ws.id, emBot.id, emDirectChat.id));
    expect(
      (await storage.repos.botAutonomousState.get(emBot.id, emDirectChat.id))?.cycleCount,
    ).toBe(2);

    const esc2 = await botSdlc.handleMessageManager(
      ws.id,
      targetId,
      'Second blocker',
      'escalation',
    );
    expect(esc2.delivered).toBe('paused_cycle_limit');
    expect(emittedEvents.some((e) => e.type === 'bot.cycle_limit_reached')).toBe(true);
    const pausedList = await botSdlc.listPausedCycles(ws.id, emDirectChat.id);
    expect(pausedList).toHaveLength(1);
    expect(pausedList[0]?.pendingWakeCount).toBe(1);

    // Dismiss clears queued wakes and unpauses
    const dismissed = await botSdlc.dismissCycle(ws.id, emDirectChat.id, emBot.id);
    expect(dismissed.dismissedCount).toBe(1);
    expect(await botSdlc.listPausedCycles(ws.id, emDirectChat.id)).toHaveLength(0);

    // Pause again, then Continue resets cycleCount=0 and delivers queued wake
    const esc3 = await botSdlc.handleMessageManager(ws.id, targetId, 'Third blocker', 'escalation');
    expect(esc3.delivered).toBe('paused_cycle_limit');
    const cont = await botSdlc.continueCycle(ws.id, emDirectChat.id, emBot.id);
    expect(cont.deliveredCount).toBe(1);
    await waitFor(() => !turnOrchestrator.isBotSessionBusy(ws.id, emBot.id, emDirectChat.id));
    expect(
      (await storage.repos.botAutonomousState.get(emBot.id, emDirectChat.id))?.cycleCount,
    ).toBe(1);

    // Human message in conversation resets cycleCount and unattendedDispatchCount
    await botSdlc.onHumanConversationActivity(ws.id, emDirectChat.id);
    const resetState = await storage.repos.botAutonomousState.get(emBot.id, emDirectChat.id);
    expect(resetState?.cycleCount).toBe(0);
    expect(resetState?.unattendedDispatchCount).toBe(0);

    // Unlink from Channel -> wake routes to Bot Direct Chat without re-attaching linkedConversationId
    const chanBatch = await botSdlc.dispatchCodeSessions(ws.id, emBot.id, engChannel.id, {
      sessions: [
        { title: 'Channel Task', projectId: project.id, brief: makeBrief({ owns: ['src/ch'] }) },
      ],
    });
    if (chanBatch.status !== 'launched') throw new Error('expected channel launch');
    const chanCsId = chanBatch.sessions[0]!.id;
    await waitFor(() => codeOrchestrator.getRuntimeState(chanCsId) === 'idle');
    await codeOrchestrator.updateCodeSession(ws.id, chanCsId, { linkedConversationId: null });
    expect((await storage.repos.codeSessions.getById(chanCsId))?.linkedConversationId).toBeNull();

    await botSdlc.handleMessageManager(ws.id, chanCsId, 'Escalating after unlink', 'escalation');
    await waitFor(() => !turnOrchestrator.isBotSessionBusy(ws.id, emBot.id, emDirectChat.id));
    expect((await storage.repos.codeSessions.getById(chanCsId))?.linkedConversationId).toBeNull();
    const dcMessages = await storage.repos.messages.listByConversation(emDirectChat.id, {
      limit: 50,
    });
    expect(dcMessages.length).toBeGreaterThan(0);

    // message_manager refused with 403 on child Code Session and unowned root
    const childSpawn = await codeOrchestrator.spawnChildren(
      ws.id,
      targetId,
      { children: [{ title: 'Subtask', brief: makeBrief({ owns: ['src/sub'] }) }] },
      { caller: 'human', autonomous: false },
    );
    const childId = childSpawn.children[0]!.id;
    await waitFor(() => codeOrchestrator.getRuntimeState(childId) === 'idle');
    await expect(
      codeOrchestrator.messageManager(ws.id, childId, 'Child trying to message manager'),
    ).rejects.toMatchObject({ status: 403 });

    const unownedRoot = await codeOrchestrator.createCodeSession(
      ws.id,
      { projectId: project.id, prompt: 'Human solo session', title: 'Solo', createWorktree: true },
      { actorKind: 'human', actorId: 'local-owner' },
    );
    await waitFor(() => codeOrchestrator.getRuntimeState(unownedRoot.codeSession.id) === 'idle');
    await expect(
      codeOrchestrator.messageManager(ws.id, unownedRoot.codeSession.id, 'No bot owns me'),
    ).rejects.toMatchObject({ status: 403 });

    void codeTurnBarrier;
  }, 15000);

  it('handles failed turns, child-to-root wakes preserving Bot initiator, invalid baseBranch, unedited dispatch notes, null model fallback, and unmentioned Channel wake delivery', async () => {
    // M4: Invalid baseBranch fails with 400 and creates zero sessions
    await expect(
      botSdlc.dispatchCodeSessions(ws.id, emBot.id, emDirectChat.id, {
        sessions: [
          {
            title: 'Bad base branch',
            projectId: project.id,
            baseBranch: 'does-not-exist',
            brief: makeBrief(),
          },
        ],
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(await storage.repos.codeSessions.list(ws.id)).toHaveLength(0);

    // M6 & H5: Unedited editedSplit does NOT post "Human edited the dispatch before launch",
    // and null/empty model & effort fall back to Bot defaults.
    const pending = await botSdlc.dispatchCodeSessions(ws.id, emBot.id, emDirectChat.id, {
      sessions: [
        {
          title: 'Unedited Slice',
          projectId: project.id,
          brief: makeBrief({ owns: ['src/clean'] }),
        },
      ],
    });
    if (pending.status !== 'pending_approval') throw new Error('expected pending');

    const launchedUnedited = await botSdlc.resolveCodeDispatch(
      ws.id,
      pending.approvalId,
      'approve_once',
      {
        children: [
          {
            title: 'Unedited Slice',
            projectId: project.id,
            model: null,
            effort: null,
            brief: makeBrief({ owns: ['src/clean'] }),
          },
        ],
      },
    );
    expect(launchedUnedited.status).toBe('launched');
    const uneditedId = launchedUnedited.sessions[0]!.id;
    const uneditedSession = await storage.repos.codeSessions.getById(uneditedId);
    expect(uneditedSession?.model).toBe('bot-code-model');
    expect(uneditedSession?.effort).toBe('high');

    await waitFor(
      () =>
        codeOrchestrator.getRuntimeState(uneditedId) === 'idle' &&
        (promptsByBot.get(emBot.id) ?? []).some((p) => p.includes('Unedited Slice')) &&
        !turnOrchestrator.isBotSessionBusy(ws.id, emBot.id, emDirectChat.id),
    );
    const dcMsgsAfterUnedited = await storage.repos.messages.listByConversation(emDirectChat.id, {
      limit: 50,
    });
    expect(
      dcMsgsAfterUnedited.some((m) =>
        m.contentMd.includes('Human edited the dispatch before launch'),
      ),
    ).toBe(false);

    // H1: Failed Bot-dispatched root emits a failed wake with the failure error string
    await storage.repos.bots.upsert({
      ...emBot,
      autonomyPolicy: { mode: 'full_auto', rules: [] },
    });
    await storage.repos.botAutonomousState.reset(emBot.id, emDirectChat.id);
    failNextCodeTurn = true;
    const failedDispatch = await botSdlc.dispatchCodeSessions(ws.id, emBot.id, emDirectChat.id, {
      sessions: [
        { title: 'Failing Slice', projectId: project.id, brief: makeBrief({ owns: ['src/fail'] }) },
      ],
    });
    if (failedDispatch.status !== 'launched') throw new Error('expected launched');
    const failId = failedDispatch.sessions[0]!.id;
    await waitFor(
      () =>
        codeOrchestrator.getRuntimeState(failId) === 'idle' &&
        (promptsByBot.get(emBot.id) ?? []).some((p) => p.includes('Failing Slice')) &&
        !turnOrchestrator.isBotSessionBusy(ws.id, emBot.id, emDirectChat.id),
    );
    const failWakePrompt =
      (promptsByBot.get(emBot.id) ?? []).find((p) => p.includes('Failing Slice')) ?? '';
    expect(failWakePrompt).toContain('[Failed]');
    expect(failWakePrompt).toContain('Test suite failed on auth.test.ts');

    // H4: Bot-dispatched root spawns a child -> child completes & wakes root ->
    // root keeps lastTurnInitiator === 'bot' and auto-wakes EM when done.
    await storage.repos.botAutonomousState.reset(emBot.id, emDirectChat.id);
    const parentId = uneditedId;
    const promptsBeforeChild = (promptsByBot.get(emBot.id) ?? []).length;
    expect((await storage.repos.codeSessions.getById(parentId))?.lastTurnInitiator).toBe('bot');
    const spawned = await codeOrchestrator.spawnChildren(
      ws.id,
      parentId,
      { children: [{ title: 'Worker Child', brief: makeBrief({ owns: ['src/clean/worker'] }) }] },
      { caller: 'tool', autonomous: true },
    );
    expect(spawned.status).toBe('spawned');
    const childId = spawned.children[0]!.id;
    await waitFor(
      () =>
        codeOrchestrator.getRuntimeState(childId) === 'idle' &&
        codeOrchestrator.getRuntimeState(parentId) === 'idle' &&
        (promptsByBot.get(emBot.id) ?? []).length > promptsBeforeChild &&
        !turnOrchestrator.isBotSessionBusy(ws.id, emBot.id, emDirectChat.id),
    );
    expect((await storage.repos.codeSessions.getById(parentId))?.lastTurnInitiator).toBe('bot');

    // M5: Human message in a Channel that does NOT mention paused @em resets & delivers @em's queued wake
    const chDispatch = await botSdlc.dispatchCodeSessions(ws.id, emBot.id, engChannel.id, {
      sessions: [
        {
          title: 'Channel Pause Test',
          projectId: project.id,
          brief: makeBrief({ owns: ['src/ch2'] }),
        },
      ],
    });
    if (chDispatch.status !== 'launched') throw new Error('expected launched');
    const chCsId = chDispatch.sessions[0]!.id;
    await waitFor(
      () =>
        codeOrchestrator.getRuntimeState(chCsId) === 'idle' &&
        (promptsByBot.get(emBot.id) ?? []).some((p) => p.includes('Channel Pause Test')) &&
        !turnOrchestrator.isBotSessionBusy(ws.id, emBot.id, engChannel.id),
    );

    // Push @em into paused state in engChannel (limit is 2)
    await storage.repos.botAutonomousState.setCyclePaused(ws.id, emBot.id, engChannel.id, true);
    await storage.repos.botPendingWakes.insert({
      id: 'bpw_channel_paused',
      workspaceId: ws.id,
      botId: emBot.id,
      conversationId: engChannel.id,
      sourceCodeSessionId: chCsId,
      kind: 'escalation',
      payloadJson: JSON.stringify({
        title: 'Channel Pause Test',
        summary: 'Queued while paused in channel',
        updateKind: 'escalation',
      }),
      createdAt: new Date().toISOString(),
    });
    await botSdlc.onHumanConversationActivity(ws.id, engChannel.id, {
      excludeBotIds: new Set([peerBot.id]),
    });
    await waitFor(
      () =>
        (promptsByBot.get(emBot.id) ?? []).some((p) =>
          p.includes('Queued while paused in channel'),
        ) && !turnOrchestrator.isBotSessionBusy(ws.id, emBot.id, engChannel.id),
    );
    const emChannelWake =
      (promptsByBot.get(emBot.id) ?? []).find((p) =>
        p.includes('Queued while paused in channel'),
      ) ?? '';
    expect(emChannelWake).toContain('Queued while paused in channel');
    expect(await storage.repos.botPendingWakes.listByTarget(emBot.id, engChannel.id)).toHaveLength(
      0,
    );
  }, 15000);

  it('supports repo-less Agents (no projectId) for Bot dispatch, human creation with linkedConversationId, child spawning, and scratch cleanup', async () => {
    await storage.repos.bots.upsert({
      ...emBot,
      autonomyPolicy: { mode: 'full_auto', rules: [] },
    });

    // Reject baseBranch when projectId is omitted
    await expect(
      botSdlc.dispatchCodeSessions(ws.id, emBot.id, emDirectChat.id, {
        sessions: [
          {
            title: 'Bad branch without project',
            baseBranch: 'main',
            brief: makeBrief({ owns: [] }),
          },
        ],
      }),
    ).rejects.toMatchObject({ status: 400 });

    // Bot dispatches a repo-less fresh-context Agent
    const dispatched = await botSdlc.dispatchCodeSessions(ws.id, emBot.id, emDirectChat.id, {
      sessions: [
        {
          title: 'Eval suite placement',
          brief: makeBrief({
            goal: 'Compare eval harness placement trade-offs',
            owns: [],
            acceptanceCheck: 'Clear recommendation report',
          }),
        },
      ],
    });
    expect(dispatched.status).toBe('launched');
    if (dispatched.status !== 'launched') return;
    const agent = dispatched.sessions[0]!;
    expect(agent.projectId).toBeNull();
    expect(agent.worktreeId).toBeNull();
    expect(agent.branch).toBeNull();

    await waitFor(
      () =>
        codeOrchestrator.getRuntimeState(agent.id) === 'idle' &&
        (promptsByBot.get(emBot.id) ?? []).some((p) => p.includes('Eval suite placement')) &&
        !turnOrchestrator.isBotSessionBusy(ws.id, emBot.id, emDirectChat.id),
    );

    const agentSpawn = spawnedParams.find((p) =>
      p.cwd.includes(path.join('agent-scratch', agent.id)),
    );
    expect(agentSpawn).toBeDefined();
    expect(agentSpawn?.isolationPolicy?.writableWorktreePaths).toContain(
      path.join(workspaceRoot, 'shared'),
    );
    expect(agentSpawn?.isolationPolicy?.readOnlyWorktreePaths).toContain(project.rootPath);
    expect(agentSpawn?.systemPrompt?.text).toContain('## Agent Environment');
    expect(agentSpawn?.isolationPolicy?.botHomeDir).toBe(path.join(workspaceRoot, 'bots', 'em'));
    expect(agentSpawn?.isolationPolicy?.writableWorktreePaths).toContain(
      path.join(workspaceRoot, 'bots', 'em'),
    );
    expect(agentSpawn?.isolationPolicy?.writableWorktreePaths).toContain(
      path.join(workspaceRoot, 'services'),
    );

    const artifactsFile = path.join(
      workspaceRoot,
      'bots',
      'em',
      'artifacts',
      'poteto-method-guide.html',
    );
    const ownPrivate = path.join(workspaceRoot, 'bots', 'em', 'private', 'notes.md');
    const peerPrivate = path.join(workspaceRoot, 'bots', 'peer', 'private', 'secret.md');
    fs.mkdirSync(path.dirname(artifactsFile), { recursive: true });
    fs.writeFileSync(artifactsFile, '<html>old</html>\n', 'utf8');
    fs.writeFileSync(ownPrivate, 'own-private\n', 'utf8');
    fs.writeFileSync(peerPrivate, 'peer-private\n', 'utf8');
    const linkedPolicy = agentSpawn!.isolationPolicy!;
    expect(checkPathAccess(artifactsFile, 'read', linkedPolicy).allowed).toBe(true);
    expect(checkPathAccess(artifactsFile, 'write', linkedPolicy).allowed).toBe(true);
    expect(checkPathAccess(ownPrivate, 'read', linkedPolicy).allowed).toBe(true);
    expect(checkPathAccess(peerPrivate, 'read', linkedPolicy).allowed).toBe(false);
    expect(
      checkPathAccess(path.join(appInternalRoot, 'daemon.token'), 'read', linkedPolicy).allowed,
    ).toBe(false);

    // Repo-less parent can spawn a repo-less child Agent
    const childSpawn = await codeOrchestrator.spawnChildren(
      ws.id,
      agent.id,
      { children: [{ title: 'Benchmark sub-check', brief: makeBrief({ owns: [] }) }] },
      { caller: 'human', autonomous: false },
    );
    expect(childSpawn.status).toBe('spawned');
    expect(childSpawn.children[0]?.worktreeId).toBeNull();
    await waitFor(() => codeOrchestrator.getRuntimeState(childSpawn.children[0]!.id) === 'idle');

    // Human creates a repo-less Agent linked to a conversation
    const humanAgent = await codeOrchestrator.createCodeSession(
      ws.id,
      {
        prompt: 'Draft release checklist',
        title: 'Release checklist',
        createWorktree: false,
        linkedConversationId: engChannel.id,
      },
      { actorKind: 'human', actorId: 'local-owner' },
    );
    expect(humanAgent.mounts).toEqual([]);
    expect(humanAgent.codeSession.linkedConversationId).toBe(engChannel.id);
    expect(humanAgent.codeSession.linkedBotId).toBeNull();
    await waitFor(() => codeOrchestrator.getRuntimeState(humanAgent.codeSession.id) === 'idle');
    const humanSpawn = spawnedParams.find((p) =>
      p.cwd.includes(path.join('agent-scratch', humanAgent.codeSession.id)),
    );
    expect(humanSpawn?.isolationPolicy?.botHomeDir ?? '').toBe('');
    expect(
      checkPathAccess(
        path.join(workspaceRoot, 'bots', 'em', 'private', 'notes.md'),
        'read',
        humanSpawn!.isolationPolicy!,
      ).allowed,
    ).toBe(false);

    // Deleting repo-less Agent cleans up its scratch dir
    const scratchPath = path.join(appInternalRoot, 'agent-scratch', humanAgent.codeSession.id);
    expect(fs.existsSync(scratchPath)).toBe(true);
    await codeOrchestrator.deleteCodeSession(ws.id, humanAgent.codeSession.id);
    expect(fs.existsSync(scratchPath)).toBe(false);
  });
});
