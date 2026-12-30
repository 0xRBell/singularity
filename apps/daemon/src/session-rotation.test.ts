import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import {
  BotMemorySettingsSchema,
  type Bot,
  type Conversation,
  type Message,
  type ProviderProfile,
  type Routine,
  type SessionPointer,
  type Workspace,
  type WsEventEnvelope,
} from '@singularity/contracts';
import type {
  AcpSessionHandle,
  DetectionResult,
  PermissionRequest,
  PermissionResolution,
  ProviderDriver,
  SpawnSessionParams,
} from '@singularity/acp';
import { createSqliteStorageProvider, type StorageProvider } from '@singularity/storage';
import { ApprovalGate } from './approval-gate.js';
import { LocalTokenAuthStrategy } from './auth.js';
import { RoutineEngine } from './automation/routine-engine.js';
import {
  isMemoryOnlyPermissionAllowed,
  MAX_MEMORY_INDEX_CHARS,
  MAX_MEMORY_INDEX_FILES,
  resolveSessionRotationPolicy,
  shouldRotateSession,
  TurnOrchestrator,
} from './orchestrator.js';
import type { ProviderRuntimeAdapter } from './routes/providers.js';
import { startDaemonServer, type RunningDaemon } from './server.js';
import { WsHub } from './ws-hub.js';

interface RecordedPrompt {
  acpSessionId: string;
  text: string;
  turnId: string;
  cwd: string;
}

function createScriptedDriver(opts: {
  id?: string;
  onSpawn?: (params: SpawnSessionParams, acpSessionId: string) => void;
  onClose?: (acpSessionId: string) => void;
  onPrompt: (ctx: {
    acpSessionId: string;
    text: string;
    turnId: string;
    params: SpawnSessionParams;
    cancelSignal: { cancelled: boolean; onCancel: (cb: () => void) => void };
  }) => Promise<void>;
}): {
  driver: ProviderDriver;
  prompts: RecordedPrompt[];
  spawnedSessionIds: string[];
  closedSessionIds: string[];
} {
  const id = opts.id ?? 'mock-rotation';
  let counter = 0;
  const prompts: RecordedPrompt[] = [];
  const spawnedSessionIds: string[] = [];
  const closedSessionIds: string[] = [];

  const driver: ProviderDriver = {
    id,
    displayName: 'Mock Rotation Driver',
    transport: 'acp-stdio',
    async detectInstallation(): Promise<DetectionResult> {
      return { driverId: id, installed: true, binaryPath: '/bin/mock', version: '1.0.0' };
    },
    async checkAuth() {
      return 'authenticated';
    },
    buildAuthFlow() {
      return { kind: 'acp-authenticate' };
    },
    async spawnSession(params: SpawnSessionParams): Promise<AcpSessionHandle> {
      counter += 1;
      const acpSessionId = `acp_${id}_${counter}`;
      spawnedSessionIds.push(acpSessionId);
      opts.onSpawn?.(params, acpSessionId);

      let cancelCbs: Array<() => void> = [];
      const cancelSignal = {
        cancelled: false,
        onCancel(cb: () => void) {
          cancelCbs.push(cb);
        },
      };

      return {
        acpSessionId,
        capabilities: {
          supportsLoadSession: false,
          supportsSystemPrompt: 'append',
          supportsMcpStdio: true,
          supportsMcpHttp: true,
          supportsMultimodal: false,
          supportsModelSelection: false,
          supportsPermissionRequests: true,
        },
        async prompt(text: string, turnId?: string) {
          cancelSignal.cancelled = false;
          cancelCbs = [];
          const effectiveTurnId = turnId ?? 'turn';
          prompts.push({
            acpSessionId,
            text,
            turnId: effectiveTurnId,
            cwd: params.cwd,
          });
          await opts.onPrompt({
            acpSessionId,
            text,
            turnId: effectiveTurnId,
            params,
            cancelSignal,
          });
        },
        async cancel() {
          cancelSignal.cancelled = true;
          for (const cb of cancelCbs) cb();
        },
        async close() {
          closedSessionIds.push(acpSessionId);
          opts.onClose?.(acpSessionId);
        },
      };
    },
    async resumeSession(params) {
      return this.spawnSession(params);
    },
  };

  return { driver, prompts, spawnedSessionIds, closedSessionIds };
}

function createRuntime(...drivers: ProviderDriver[]): ProviderRuntimeAdapter {
  return {
    listDrivers: () => drivers,
    getDriver: (id) => drivers.find((d) => d.id === id),
  };
}

async function seedFixture(
  storage: StorageProvider,
  workspaceRoot: string,
  driverId = 'mock-rotation',
): Promise<{
  workspace: Workspace;
  profile: ProviderProfile;
  botA: Bot;
  botB: Bot;
  directChatA: Conversation;
}> {
  const now = new Date().toISOString();
  await fs.mkdir(path.join(workspaceRoot, 'bots', 'alpha', 'memory'), { recursive: true });
  await fs.mkdir(path.join(workspaceRoot, 'bots', 'alpha', 'private'), { recursive: true });
  await fs.mkdir(path.join(workspaceRoot, 'bots', 'beta', 'memory'), { recursive: true });
  await fs.mkdir(path.join(workspaceRoot, 'shared'), { recursive: true });

  const workspace = await storage.repos.workspaces.upsert({
    id: 'ws_rot_test',
    name: 'Rotation Test Workspace',
    rootPath: workspaceRoot,
    baseSystemPrompt: 'Test base prompt',
    maxAutonomousHops: 6,
    isolationGlobalEnabled: false,
    settings: {
      keepDaemonOnQuit: true,
      launchAtLogin: false,
      webhookPort: 43020,
      tunnelProvider: 'none',
      tunnelConfig: {},
      userAgentsEnabled: false,
      codeSpawnPause: 8,
      botAutonomousCycleLimit: 6,
      autoVacuumMergedPullRequests: true,
      agentIdleVacuumHours: 24,
      sessionRotation: {
        idleRotateHours: 24,
        maxTurnsPerSession: 40,
        distillMinTurns: 4,
        handoffTailMessages: 6,
      },
    },
    initialized: true,
    createdAt: now,
    updatedAt: now,
  });

  const profile = await storage.repos.providerProfiles.upsert({
    id: 'prof_rot_1',
    workspaceId: workspace.id,
    driverId,
    name: 'Mock Provider',
    commandOverride: null,
    args: [],
    defaultModel: null,
    envSecretRefs: {},
    capabilities: {
      supportsLoadSession: false,
      supportsSystemPrompt: 'append',
      supportsMcpStdio: true,
      supportsMcpHttp: true,
      supportsMultimodal: false,
      supportsModelSelection: false,
      supportsPermissionRequests: true,
    },
    authStatus: 'authenticated',
    createdAt: now,
    updatedAt: now,
  });

  const botA = await storage.repos.bots.upsert({
    id: 'bot_alpha',
    workspaceId: workspace.id,
    slug: 'alpha',
    name: 'Alpha',
    description: 'Primary test bot',
    avatar: { kind: 'emoji', value: 'A' },
    defaultProviderProfileId: profile.id,
    defaultModel: null,
    instructions: 'Be helpful.',
    overrideBasePrompt: false,
    autonomyPolicy: { mode: 'workspace_auto', rules: [] },
    isolationEnabled: false,
    mcpOverrides: {},
    skillOverrides: {},
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
  });

  const botB = await storage.repos.bots.upsert({
    id: 'bot_beta',
    workspaceId: workspace.id,
    slug: 'beta',
    name: 'Beta',
    description: 'Secondary test bot',
    avatar: { kind: 'emoji', value: 'B' },
    defaultProviderProfileId: profile.id,
    defaultModel: null,
    instructions: 'Be helpful.',
    overrideBasePrompt: false,
    autonomyPolicy: { mode: 'workspace_auto', rules: [] },
    isolationEnabled: false,
    mcpOverrides: {},
    skillOverrides: {},
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
  });

  const directChatA = await storage.repos.conversations.upsert({
    id: 'conv_dc_alpha',
    workspaceId: workspace.id,
    kind: 'direct_chat',
    title: 'Alpha',
    topic: '',
    parentConversationId: null,
    parentMessageId: null,
    defaultResponderBotId: botA.id,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
  });

  await storage.repos.conversations.addMember({
    conversationId: directChatA.id,
    actorKind: 'bot',
    actorId: botA.id,
    role: 'member',
    joinedAt: now,
  });

  return { workspace, profile, botA, botB, directChatA };
}

async function waitForMessageTerminal(
  storage: StorageProvider,
  messageId: string,
  timeoutMs = 5000,
): Promise<Message> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const msg = await storage.repos.messages.getById(messageId);
    if (msg && msg.status !== 'streaming') {
      return msg;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for message ${messageId} to settle`);
}

describe('Milestone 3 — Ephemeral Routine Sessions, Session Rotation & Memory Caps', () => {
  let tempDir: string;
  let storage: StorageProvider;
  let daemon: RunningDaemon | null = null;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'singularity-m3-'));
    storage = await createSqliteStorageProvider({
      dbPath: path.join(tempDir, 'singularity.db'),
    });
    await storage.migrate();
  });

  afterEach(async () => {
    if (daemon) {
      await daemon.close();
      daemon = null;
    }
    await storage.close();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('1. sessionMode: fresh Routine executes in an ephemeral session, respects recentContextMessages (3 for chat, 0 for run_log), closes handle, and leaves destination SessionPointer untouched', async () => {
    const wsRoot = path.join(tempDir, 'workspace');
    const { workspace, profile, botA, directChatA } = await seedFixture(storage, wsRoot);

    const { driver, prompts, spawnedSessionIds, closedSessionIds } = createScriptedDriver({
      onPrompt: async ({ params, turnId }) => {
        params.onEvent?.({ type: 'message.delta', turnId, delta: 'Routine report complete.' });
        params.onEvent?.({ type: 'turn.completed', turnId });
      },
    });

    const wsHub = new WsHub();
    const approvalGate = new ApprovalGate(storage, wsHub);
    const orchestrator = new TurnOrchestrator({
      storage,
      wsHub,
      approvalGate,
      runtime: createRuntime(driver),
    });
    const engine = new RoutineEngine({
      storage,
      wsHub,
      orchestrator,
    });

    // Seed an existing persistent SessionPointer and 5 historical messages in directChatA
    const originalPointer: SessionPointer = {
      id: 'sess_original_dc',
      workspaceId: workspace.id,
      botId: botA.id,
      contextType: 'direct_chat',
      contextId: directChatA.id,
      providerProfileId: profile.id,
      acpSessionId: 'acp_persistent_original',
      state: 'parked',
      turnCount: 7,
      rotatedAt: null,
      lastRotatedMessageId: null,
      lastActiveAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    };
    await storage.repos.sessions.upsert(originalPointer);

    const baseMs = Date.now() - 10_000;
    for (let i = 1; i <= 5; i++) {
      const ts = new Date(baseMs + i * 1000).toISOString();
      await storage.repos.messages.upsert({
        id: `msg_hist_${i}`,
        workspaceId: workspace.id,
        conversationId: directChatA.id,
        actor: { kind: 'human', id: 'human_1' },
        turnId: null,
        providerProfileId: null,
        status: 'completed',
        contentMd: `Historical message #${i}`,
        blocks: [],
        traceId: null,
        hopCount: 0,
        parentDelegationId: null,
        createdAt: ts,
        updatedAt: ts,
      });
    }

    const now = new Date().toISOString();
    const chatRoutine: Routine = {
      id: 'rtn_fresh_chat',
      workspaceId: workspace.id,
      name: 'Morning Check',
      enabled: true,
      trigger: { kind: 'interval', intervalMs: 60_000, overlapPolicy: 'skip' },
      preCheck: null,
      target: {
        kind: 'bot',
        botId: botA.id,
        destination: { kind: 'direct_chat' },
        promptTemplate: 'Run morning check.',
        sessionMode: 'fresh',
      },
      overlapPolicy: 'skip',
      retryPolicy: { maxRetries: 0, backoffBaseMs: 1000, maxBackoffMs: 60000 },
      unattendedApprovalMode: 'deny_on_timeout',
      approvalTimeoutMs: null,
      scopedAllowlist: [],
      lastRunAt: null,
      nextRunAt: null,
      createdAt: now,
      updatedAt: now,
    };
    await storage.repos.routines.upsert(chatRoutine);

    const chatRun = await engine.fire(chatRoutine, undefined, { awaitCompletion: true });
    expect(chatRun.status).toBe('succeeded');

    // Ephemeral handle was spawned, closed immediately, and NEVER inserted into SessionPool
    expect(spawnedSessionIds).toHaveLength(1);
    expect(closedSessionIds).toEqual(spawnedSessionIds);
    expect(orchestrator.getSessionPool().size).toBe(0);

    // Destination SessionPointer is completely untouched
    const pointerAfter = await storage.repos.sessions.getByKey(
      workspace.id,
      botA.id,
      'direct_chat',
      directChatA.id,
    );
    expect(pointerAfter?.acpSessionId).toBe('acp_persistent_original');
    expect(pointerAfter?.turnCount).toBe(7);

    // Prompt included the last 3 messages (#3, #4, #5) and NOT #1 or #2, plus memory nudge
    expect(prompts[0]?.text).toContain('Historical message #3');
    expect(prompts[0]?.text).toContain('Historical message #4');
    expect(prompts[0]?.text).toContain('Historical message #5');
    expect(prompts[0]?.text).not.toContain('Historical message #1');
    expect(prompts[0]?.text).not.toContain('Historical message #2');
    expect(prompts[0]?.text).toContain('durable state changes');

    // Now fire a run_log Routine (defaults recentContextMessages to 0)
    const runLogRoutine: Routine = {
      ...chatRoutine,
      id: 'rtn_fresh_runlog',
      name: 'Silent Log Job',
      target: {
        kind: 'bot',
        botId: botA.id,
        destination: { kind: 'run_log' },
        promptTemplate: 'Check status quietly.',
        sessionMode: 'fresh',
      },
    };
    await storage.repos.routines.upsert(runLogRoutine);

    const logRun1 = await engine.fire(runLogRoutine, undefined, { awaitCompletion: true });
    expect(logRun1.status).toBe('succeeded');
    const logRun2 = await engine.fire(runLogRoutine, undefined, { awaitCompletion: true });
    expect(logRun2.status).toBe('succeeded');

    // Even on second run_log execution, recentContextMessages defaults to 0 so no <session_handoff> prefix
    expect(prompts[2]?.text).not.toContain('<session_handoff');
    expect(closedSessionIds).toHaveLength(3);

    await engine.close();
    await orchestrator.closeAllSessions();
  });

  it('2. Automatic rotation triggers on idleRotateHours (>24h) and maxTurnsPerSession (>=40) for Direct Chat/Channel, and ONLY on maxTurnsPerSession for Thread', async () => {
    const wsRoot = path.join(tempDir, 'workspace');
    const { workspace, profile, botA } = await seedFixture(storage, wsRoot);

    const policy = resolveSessionRotationPolicy(workspace, botA);
    expect(policy).toEqual({
      idleRotateHours: 24,
      maxTurnsPerSession: 40,
      distillMinTurns: 4,
      handoffTailMessages: 6,
    });

    // Respect explicit null overrides on Bot and inherit custom Workspace settings for omitted fields
    const customWorkspace: Workspace = {
      ...workspace,
      settings: {
        ...workspace.settings,
        sessionRotation: {
          idleRotateHours: 12,
          maxTurnsPerSession: 60,
          distillMinTurns: 8,
          handoffTailMessages: 10,
        },
      },
    };
    const parsedPartialMemorySettings = BotMemorySettingsSchema.parse({
      rotationOverride: { maxTurnsPerSession: 25 },
    });
    expect(parsedPartialMemorySettings.rotationOverride).toEqual({
      maxTurnsPerSession: 25,
    });
    expect(parsedPartialMemorySettings.rotationOverride?.idleRotateHours).toBeUndefined();
    expect(parsedPartialMemorySettings.rotationOverride?.distillMinTurns).toBeUndefined();
    expect(parsedPartialMemorySettings.rotationOverride?.handoffTailMessages).toBeUndefined();

    const botWithPartialOverride: Bot = {
      ...botA,
      memorySettings: parsedPartialMemorySettings,
    };
    expect(resolveSessionRotationPolicy(customWorkspace, botWithPartialOverride)).toEqual({
      idleRotateHours: 12,
      maxTurnsPerSession: 25,
      distillMinTurns: 8,
      handoffTailMessages: 10,
    });

    const botWithNullOverride: Bot = {
      ...botA,
      memorySettings: {
        rotationOverride: { idleRotateHours: null, maxTurnsPerSession: 10 },
        gardening: { enabled: true, cron: '0 3 * * 0', notifyOnContradictions: true },
      },
    };
    const merged = resolveSessionRotationPolicy(workspace, botWithNullOverride);
    expect(merged.idleRotateHours).toBeNull();
    expect(merged.maxTurnsPerSession).toBe(10);
    expect(merged.distillMinTurns).toBe(4);

    const nowMs = Date.now();
    const staleIso = new Date(nowMs - 25 * 3_600_000).toISOString();
    const freshIso = new Date(nowMs - 2 * 3_600_000).toISOString();

    const stalePointer: SessionPointer = {
      id: 's1',
      workspaceId: workspace.id,
      botId: botA.id,
      contextType: 'direct_chat',
      contextId: 'c1',
      providerProfileId: profile.id,
      acpSessionId: 'acp_1',
      state: 'parked',
      turnCount: 5,
      rotatedAt: null,
      lastRotatedMessageId: null,
      lastActiveAt: staleIso,
      createdAt: staleIso,
    };

    // Direct Chat & Channel rotate on idle > 24h
    expect(
      shouldRotateSession({
        pointer: stalePointer,
        conversationKind: 'direct_chat',
        policy,
        nowMs,
      }),
    ).toBe('idle_age');
    expect(
      shouldRotateSession({
        pointer: { ...stalePointer, contextType: 'channel' },
        conversationKind: 'channel',
        policy,
        nowMs,
      }),
    ).toBe('idle_age');

    // Thread ignores idleRotateHours (> 24h) when turnCount < maxTurnsPerSession
    expect(
      shouldRotateSession({
        pointer: { ...stalePointer, contextType: 'thread' },
        conversationKind: 'thread',
        policy,
        nowMs,
      }),
    ).toBeNull();

    // Thread DOES rotate when turnCount >= maxTurnsPerSession (40)
    expect(
      shouldRotateSession({
        pointer: {
          ...stalePointer,
          contextType: 'thread',
          turnCount: 40,
          lastActiveAt: freshIso,
        },
        conversationKind: 'thread',
        policy,
        nowMs,
      }),
    ).toBe('turn_limit');

    // Freshly rotated pointer (acpSessionId: null, turnCount: 0) does NOT rotate
    expect(
      shouldRotateSession({
        pointer: {
          ...stalePointer,
          acpSessionId: null,
          turnCount: 0,
        },
        conversationKind: 'direct_chat',
        policy,
        nowMs,
      }),
    ).toBeNull();
  });

  it('3. Zero-turn skip guard (turnCount < 4) skips distillation with below_min_turns', async () => {
    const wsRoot = path.join(tempDir, 'workspace');
    const { workspace, profile, botA, directChatA } = await seedFixture(storage, wsRoot);

    const { driver, spawnedSessionIds } = createScriptedDriver({
      onPrompt: async ({ params, turnId }) => {
        params.onEvent?.({ type: 'turn.completed', turnId });
      },
    });

    const wsHub = new WsHub();
    const approvalGate = new ApprovalGate(storage, wsHub);
    const orchestrator = new TurnOrchestrator({
      storage,
      wsHub,
      approvalGate,
      runtime: createRuntime(driver),
    });

    await storage.repos.sessions.upsert({
      id: 'sess_low_turns',
      workspaceId: workspace.id,
      botId: botA.id,
      contextType: 'direct_chat',
      contextId: directChatA.id,
      providerProfileId: profile.id,
      acpSessionId: 'acp_existing',
      state: 'parked',
      turnCount: 2,
      rotatedAt: null,
      lastRotatedMessageId: null,
      lastActiveAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    });

    const res = await orchestrator.rotateConversationSession({
      workspaceId: workspace.id,
      conversation: directChatA,
    });

    expect(res.rotated).toHaveLength(1);
    expect(res.rotated[0]).toMatchObject({
      botId: botA.id,
      botSlug: botA.slug,
      distilled: false,
      skippedReason: 'below_min_turns',
    });
    // Zero LLM sessions spawned for distillation
    expect(spawnedSessionIds).toHaveLength(0);

    const updatedPointer = await storage.repos.sessions.getByKey(
      workspace.id,
      botA.id,
      'direct_chat',
      directChatA.id,
    );
    expect(updatedPointer?.acpSessionId).toBeNull();
    expect(updatedPointer?.turnCount).toBe(0);
    expect(updatedPointer?.rotatedAt).toBeTruthy();

    await orchestrator.closeAllSessions();
  });

  it('4. Distillation runs with memory-only sandbox (denying shell, private/, shared/, external MCP) and updates memory/', async () => {
    const wsRoot = path.join(tempDir, 'workspace');
    const { workspace, profile, botA, directChatA } = await seedFixture(storage, wsRoot);
    const memoryDir = path.join(wsRoot, 'bots', 'alpha', 'memory');

    // Unit-check the sandbox helper directly
    const mkReq = (
      category: PermissionRequest['category'],
      title: string,
      payload: Record<string, unknown>,
    ): PermissionRequest => ({
      requestId: 'req_1',
      turnId: 'turn_1',
      acpSessionId: 'acp_1',
      category,
      title,
      payload,
      options: [],
    });

    expect(
      isMemoryOnlyPermissionAllowed(
        mkReq('shell', 'Run bash', { command: 'rm -rf /' }),
        memoryDir,
        memoryDir,
      ),
    ).toBe(false);
    expect(
      isMemoryOnlyPermissionAllowed(
        mkReq('file_write', 'Write private', { path: '../private/secret.md' }),
        memoryDir,
        memoryDir,
      ),
    ).toBe(false);
    expect(
      isMemoryOnlyPermissionAllowed(
        mkReq('file_write', 'Write shared', { path: '../../../shared/doc.md' }),
        memoryDir,
        memoryDir,
      ),
    ).toBe(false);
    expect(
      isMemoryOnlyPermissionAllowed(
        mkReq('mcp_tool', 'Call external tool', {
          toolName: 'github__create_issue',
          path: 'MEMORY.md',
        }),
        memoryDir,
        memoryDir,
      ),
    ).toBe(false);
    expect(
      isMemoryOnlyPermissionAllowed(
        mkReq('file_write', 'Write MEMORY.md', { path: 'MEMORY.md' }),
        memoryDir,
        memoryDir,
      ),
    ).toBe(true);

    // End-to-end distillation turn through orchestrator
    const permissionDecisions: Record<string, PermissionResolution['decision']> = {};
    const { driver, closedSessionIds } = createScriptedDriver({
      onPrompt: async ({ params, turnId, text }) => {
        permissionDecisions.promptHasCognitiveGate = text.includes('Salience gate')
          ? 'approve_once'
          : 'deny';
        permissionDecisions.promptForbidsChatSummary = text.includes(
          'Do NOT store chat summaries',
        )
          ? 'approve_once'
          : 'deny';
        const perm = params.onPermissionRequest!;
        permissionDecisions.shell = (
          await perm(mkReq('shell', 'Run ls', { command: 'ls' }))
        ).decision;
        permissionDecisions.private = (
          await perm(mkReq('file_write', 'Write private', { path: '../private/key.txt' }))
        ).decision;
        permissionDecisions.shared = (
          await perm(mkReq('file_write', 'Write shared', { path: '../../../shared/x.md' }))
        ).decision;
        permissionDecisions.memory = (
          await perm(mkReq('file_write', 'Write MEMORY.md', { path: 'MEMORY.md' }))
        ).decision;

        if (permissionDecisions.memory === 'approve_once') {
          await fs.writeFile(
            path.join(params.cwd, 'MEMORY.md'),
            '# Memory\n- Decision: use SQLite FTS5\n',
            'utf8',
          );
        }
        params.onEvent?.({ type: 'turn.completed', turnId });
      },
    });

    const wsHub = new WsHub();
    const approvalGate = new ApprovalGate(storage, wsHub);
    const orchestrator = new TurnOrchestrator({
      storage,
      wsHub,
      approvalGate,
      runtime: createRuntime(driver),
    });

    await storage.repos.messages.upsert({
      id: 'msg_before_distill',
      workspaceId: workspace.id,
      conversationId: directChatA.id,
      actor: { kind: 'human', id: 'human_1' },
      turnId: null,
      providerProfileId: null,
      status: 'completed',
      contentMd: 'Let us use SQLite FTS5 for search.',
      blocks: [],
      traceId: null,
      hopCount: 0,
      parentDelegationId: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    await storage.repos.sessions.upsert({
      id: 'sess_distill_ok',
      workspaceId: workspace.id,
      botId: botA.id,
      contextType: 'direct_chat',
      contextId: directChatA.id,
      providerProfileId: profile.id,
      acpSessionId: 'acp_old',
      state: 'parked',
      turnCount: 6,
      rotatedAt: null,
      lastRotatedMessageId: null,
      lastActiveAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    });

    const res = await orchestrator.rotateConversationSession({
      workspaceId: workspace.id,
      conversation: directChatA,
    });

    expect(res.rotated[0]?.distilled).toBe(true);
    expect(res.rotated[0]?.skippedReason).toBeUndefined();
    expect(res.rotated[0]?.archivePath).toMatch(/^bots\/alpha\/memory\/archive\/handoff-/);
    expect(permissionDecisions).toEqual({
      promptHasCognitiveGate: 'approve_once',
      promptForbidsChatSummary: 'approve_once',
      shell: 'deny',
      private: 'deny',
      shared: 'deny',
      memory: 'approve_once',
    });
    expect(closedSessionIds).toHaveLength(1);
    expect(orchestrator.getSessionPool().size).toBe(0);

    const memContent = await fs.readFile(path.join(memoryDir, 'MEMORY.md'), 'utf8');
    expect(memContent).toContain('Decision: use SQLite FTS5');

    await orchestrator.closeAllSessions();
  });

  it('5. Fail-open distillation: timeout or provider error still completes rotation cleanly without blocking the human turn', async () => {
    const wsRoot = path.join(tempDir, 'workspace');
    const { workspace, profile, botA, directChatA } = await seedFixture(storage, wsRoot);

    // Part A: Timeout during automatic rotation on wake
    let callCount = 0;
    const { driver: timeoutDriver, closedSessionIds } = createScriptedDriver({
      id: 'mock-timeout',
      onPrompt: async ({ params, turnId, text }) => {
        callCount += 1;
        if (text.includes('silent memory distillation')) {
          // Hang longer than distillationTimeoutMs
          await new Promise((r) => setTimeout(r, 500));
          return;
        }
        params.onEvent?.({ type: 'message.delta', turnId, delta: 'Human turn succeeded!' });
        params.onEvent?.({ type: 'turn.completed', turnId });
      },
    });

    await storage.repos.providerProfiles.upsert({
      ...profile,
      driverId: 'mock-timeout',
    });

    const wsHub = new WsHub();
    const approvalGate = new ApprovalGate(storage, wsHub);
    const orchestrator = new TurnOrchestrator({
      storage,
      wsHub,
      approvalGate,
      runtime: createRuntime(timeoutDriver),
      distillationTimeoutMs: 60,
    });

    // Seed stale pointer (>24h idle, 6 turns so distillation runs)
    const staleIso = new Date(Date.now() - 30 * 3_600_000).toISOString();
    await storage.repos.sessions.upsert({
      id: 'sess_auto_timeout',
      workspaceId: workspace.id,
      botId: botA.id,
      contextType: 'direct_chat',
      contextId: directChatA.id,
      providerProfileId: profile.id,
      acpSessionId: 'acp_stale',
      state: 'parked',
      turnCount: 6,
      rotatedAt: null,
      lastRotatedMessageId: null,
      lastActiveAt: staleIso,
      createdAt: staleIso,
    });

    const sendRes = await orchestrator.sendHumanMessage({
      workspaceId: workspace.id,
      actorId: 'human_1',
      conversation: directChatA,
      contentMd: 'Hello after long idle!',
    });

    const finalMsg = await waitForMessageTerminal(storage, sendRes.assistantMessage!.id);
    expect(finalMsg.status).toBe('completed');
    expect(finalMsg.contentMd).toContain('Human turn succeeded!');
    expect(callCount).toBe(2); // 1 distillation (timed out) + 1 fresh human turn
    expect(closedSessionIds.length).toBeGreaterThanOrEqual(1);

    const rotBlock = finalMsg.blocks.find((b) => b.kind === 'session_rotation');
    expect(rotBlock).toBeDefined();
    if (rotBlock && rotBlock.kind === 'session_rotation') {
      expect(rotBlock.reason).toBe('idle_age');
      expect(rotBlock.distilled).toBe(false);
      expect(rotBlock.distillationSkippedReason).toBe('timeout');
    }

    // Turn count was reset to 0 on rotation, then incremented to 1 on completion
    const ptrAfter = await storage.repos.sessions.getByKey(
      workspace.id,
      botA.id,
      'direct_chat',
      directChatA.id,
    );
    expect(ptrAfter?.turnCount).toBe(1);

    // Part B: Provider error during manual distillation fails open with skippedReason: 'failed'
    const { driver: failDriver } = createScriptedDriver({
      id: 'mock-fail',
      onPrompt: async () => {
        throw new Error('Provider rate limit 429');
      },
    });
    await storage.repos.providerProfiles.upsert({
      ...profile,
      driverId: 'mock-fail',
    });
    const orchFail = new TurnOrchestrator({
      storage,
      wsHub,
      approvalGate,
      runtime: createRuntime(failDriver),
    });
    await storage.repos.sessions.upsert({
      ...ptrAfter!,
      turnCount: 10,
    });
    const manualFailRes = await orchFail.rotateConversationSession({
      workspaceId: workspace.id,
      conversation: directChatA,
    });
    expect(manualFailRes.rotated[0]).toMatchObject({
      botId: botA.id,
      distilled: false,
      skippedReason: 'failed',
    });

    await orchestrator.closeAllSessions();
    await orchFail.closeAllSessions();
  });

  it('6. Manual POST /conversations/:id/rotate-session rotates all member Bots in a Channel (or single botId), archives transcript, emits session.rotated, and returns 409 mid-turn', async () => {
    const wsRoot = path.join(tempDir, 'workspace');
    const { workspace, profile, botA, botB } = await seedFixture(storage, wsRoot);

    let releaseStreamingTurn: (() => void) | undefined;
    const { driver } = createScriptedDriver({
      onPrompt: async ({ params, turnId, text }) => {
        if (text.includes('HOLD_TURN')) {
          await new Promise<void>((resolve) => {
            releaseStreamingTurn = resolve;
          });
        }
        params.onEvent?.({ type: 'message.delta', turnId, delta: 'Done.' });
        params.onEvent?.({ type: 'turn.completed', turnId });
      },
    });

    const token = 'test-rotation-route-token-0123456789abcdef';
    daemon = await startDaemonServer({
      host: '127.0.0.1',
      port: 0,
      storage,
      auth: new LocalTokenAuthStrategy(token),
      runtime: createRuntime(driver),
      appInternalRoot: path.join(tempDir, '.singularity'),
    });

    const rotatedEvents: WsEventEnvelope[] = [];
    const wsUrl = `${daemon.url.replace(/^http/, 'ws')}/api/v1/ws`;
    const ws = new WebSocket(wsUrl, {
      headers: { Authorization: `Bearer ${token}` },
    });
    ws.on('message', (data) => {
      const parsed = JSON.parse(data.toString('utf8')) as WsEventEnvelope;
      if (parsed.type === 'session.rotated') {
        rotatedEvents.push(parsed);
      }
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    const now = new Date().toISOString();
    const channel = await storage.repos.conversations.upsert({
      id: 'conv_chan_multi',
      workspaceId: workspace.id,
      kind: 'channel',
      title: 'engineering',
      topic: 'Multi-bot channel',
      parentConversationId: null,
      parentMessageId: null,
      defaultResponderBotId: botA.id,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    await storage.repos.conversations.addMember({
      conversationId: channel.id,
      actorKind: 'bot',
      actorId: botA.id,
      role: 'member',
      joinedAt: now,
    });
    await storage.repos.conversations.addMember({
      conversationId: channel.id,
      actorKind: 'bot',
      actorId: botB.id,
      role: 'member',
      joinedAt: now,
    });

    await storage.repos.messages.upsert({
      id: 'msg_chan_1',
      workspaceId: workspace.id,
      conversationId: channel.id,
      actor: { kind: 'human', id: 'human_1' },
      turnId: null,
      providerProfileId: null,
      status: 'completed',
      contentMd: 'Status update for both bots.',
      blocks: [],
      traceId: null,
      hopCount: 0,
      parentDelegationId: null,
      createdAt: now,
      updatedAt: now,
    });

    // Seed SessionPointers for both botA and botB
    for (const bot of [botA, botB]) {
      await storage.repos.sessions.upsert({
        id: `sess_${bot.slug}_chan`,
        workspaceId: workspace.id,
        botId: bot.id,
        contextType: 'channel',
        contextId: channel.id,
        providerProfileId: profile.id,
        acpSessionId: `acp_${bot.slug}`,
        state: 'parked',
        turnCount: 2,
        rotatedAt: null,
        lastRotatedMessageId: null,
        lastActiveAt: now,
        createdAt: now,
      });
    }

    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    // Rotate single botId
    const singleRes = await fetch(
      `${daemon.url}/api/v1/conversations/${channel.id}/rotate-session`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ botId: botA.id }),
      },
    );
    expect(singleRes.status).toBe(200);
    const singleBody = (await singleRes.json()) as {
      rotated: Array<{ botId: string; archivePath?: string }>;
    };
    expect(singleBody.rotated).toHaveLength(1);
    expect(singleBody.rotated[0]?.botId).toBe(botA.id);
    expect(singleBody.rotated[0]?.archivePath).toMatch(/^bots\/alpha\/memory\/archive\/handoff-/);
    const archiveAbs = path.join(wsRoot, singleBody.rotated[0]!.archivePath!);
    const archiveText = await fs.readFile(archiveAbs, 'utf8');
    expect(archiveText).toContain('Status update for both bots.');

    // Rotate all member Bots (no botId)
    const allRes = await fetch(`${daemon.url}/api/v1/conversations/${channel.id}/rotate-session`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    expect(allRes.status).toBe(200);
    const allBody = (await allRes.json()) as { rotated: Array<{ botId: string }> };
    expect(allBody.rotated.map((r) => r.botId).sort()).toEqual([botA.id, botB.id].sort());

    // Wait briefly for WS frames to arrive
    await new Promise((r) => setTimeout(r, 40));
    expect(rotatedEvents.length).toBeGreaterThanOrEqual(3);

    // Start a streaming turn for botA and verify 409 Conflict mid-turn
    const msgRes = await fetch(`${daemon.url}/api/v1/conversations/${channel.id}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ contentMd: '@alpha HOLD_TURN' }),
    });
    expect(msgRes.status).toBe(201);
    const msgBody = (await msgRes.json()) as { assistantMessage: Message };

    // Wait briefly for turn to enter prompt()
    await new Promise((r) => setTimeout(r, 40));

    const conflictRes = await fetch(
      `${daemon.url}/api/v1/conversations/${channel.id}/rotate-session`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ botId: botA.id }),
      },
    );
    expect(conflictRes.status).toBe(409);
    const conflictBody = (await conflictRes.json()) as { error: string };
    expect(conflictBody.error).toContain('busy');

    // Release the streaming turn and wait for clean shutdown
    releaseStreamingTurn?.();
    await waitForMessageTerminal(storage, msgBody.assistantMessage.id);
    ws.close();
  });

  it('7. buildBotMemoryContext caps MEMORY.md at 6,000 chars, caps active files at 30, excludes archive/ and handoff-*.md, and computes memoryBudgetPressure above 80% / >30 files', async () => {
    const wsRoot = path.join(tempDir, 'workspace');
    const { workspace, botA } = await seedFixture(storage, wsRoot);
    const memoryDir = path.join(wsRoot, 'bots', 'alpha', 'memory');
    const archiveDir = path.join(memoryDir, 'archive');
    await fs.mkdir(archiveDir, { recursive: true });

    const wsHub = new WsHub();
    const approvalGate = new ApprovalGate(storage, wsHub);
    const orchestrator = new TurnOrchestrator({
      storage,
      wsHub,
      approvalGate,
      runtime: createRuntime(),
    });

    // Put files in archive/ and handoff-*.md at root — must be excluded
    await fs.writeFile(path.join(archiveDir, 'old-notes.md'), 'archived', 'utf8');
    await fs.writeFile(path.join(archiveDir, 'handoff-conv1-2026.md'), 'archived handoff', 'utf8');
    await fs.writeFile(path.join(memoryDir, 'handoff-legacy.md'), 'legacy handoff', 'utf8');
    await fs.writeFile(path.join(memoryDir, 'MEMORY.md'), 'Short index.', 'utf8');
    await fs.writeFile(path.join(memoryDir, 'topic-a.md'), 'Topic A', 'utf8');
    await fs.mkdir(path.join(memoryDir, 'semantic'), { recursive: true });
    await fs.writeFile(
      path.join(memoryDir, 'semantic', 'preferences.md'),
      'Prefers TypeScript',
      'utf8',
    );

    const baseline = await orchestrator.buildBotMemoryContext(workspace, botA);
    expect(baseline.memoryFiles).toEqual([
      'MEMORY.md',
      'semantic/preferences.md',
      'topic-a.md',
    ]);
    expect(baseline.memoryFiles.some((f) => f.includes('archive'))).toBe(false);
    expect(baseline.memoryFiles.some((f) => f.startsWith('handoff-'))).toBe(false);
    expect(baseline.memoryBudgetPressure).toBeNull();
    expect(baseline.indexChars).toBe('Short index.'.length);
    expect(baseline.totalActiveFiles).toBe(3);

    // Exceed 80% of 6,000 chars (4,800) and > 6,000 chars for truncation check
    const bigIndex = 'A'.repeat(MAX_MEMORY_INDEX_CHARS + 500);
    await fs.writeFile(path.join(memoryDir, 'MEMORY.md'), bigIndex, 'utf8');

    const overChars = await orchestrator.buildBotMemoryContext(workspace, botA);
    expect(overChars.indexChars).toBe(MAX_MEMORY_INDEX_CHARS + 500);
    expect(overChars.memoryIndexContent).toContain(
      '… (truncated; read memory/MEMORY.md for full contents)',
    );
    expect(overChars.memoryIndexContent!.startsWith('A'.repeat(MAX_MEMORY_INDEX_CHARS))).toBe(true);
    expect(overChars.memoryBudgetPressure).not.toBeNull();
    expect(overChars.memoryBudgetPressure).toContain('MEMORY.md');

    // Shrink MEMORY.md back under 80%, then create 32 active files (> 30 cap)
    await fs.writeFile(path.join(memoryDir, 'MEMORY.md'), 'Small index', 'utf8');
    for (let i = 1; i <= 31; i++) {
      await fs.writeFile(
        path.join(memoryDir, `note-${String(i).padStart(2, '0')}.md`),
        `Note ${i}`,
        'utf8',
      );
    }

    const overFiles = await orchestrator.buildBotMemoryContext(workspace, botA);
    expect(overFiles.memoryFiles).toHaveLength(MAX_MEMORY_INDEX_FILES);
    expect(overFiles.totalActiveFiles).toBe(34); // MEMORY.md + topic-a.md + semantic/preferences.md + 31 notes
    expect(overFiles.memoryBudgetPressure).not.toBeNull();
    expect(overFiles.memoryBudgetPressure).toContain('34 active memory files');
    expect(overFiles.memoryBudgetPressure).toContain('memory/archive/');

    await orchestrator.closeAllSessions();
  });

  it('8. hasActiveWorkForBot tracks active ephemeral fresh Routine runs and blocks rotation with 409', async () => {
    const wsRoot = path.join(tempDir, 'workspace');
    const { workspace, profile, botA, directChatA } = await seedFixture(storage, wsRoot);

    let releaseFreshTurn: (() => void) | null = null;
    let enteredFreshPrompt: (() => void) | null = null;
    const freshPromptEntered = new Promise<void>((resolve) => {
      enteredFreshPrompt = resolve;
    });

    const scripted = createScriptedDriver({
      onPrompt: async ({ params, turnId }) => {
        enteredFreshPrompt?.();
        await new Promise<void>((resolve) => {
          releaseFreshTurn = resolve;
        });
        params.onEvent?.({ type: 'message.delta', turnId, delta: 'Fresh routine complete' });
        params.onEvent?.({ type: 'turn.completed', turnId });
      },
    });

    const wsHub = new WsHub();
    const approvalGate = new ApprovalGate(storage, wsHub);
    const orchestrator = new TurnOrchestrator({
      storage,
      wsHub,
      approvalGate,
      runtime: createRuntime(scripted.driver),
    });

    expect(orchestrator.hasActiveWorkForBot(botA.id)).toBe(false);

    const freshRun = await orchestrator.triggerRoutineBotTurn({
      workspaceId: workspace.id,
      routineId: 'rtn_fresh_busy',
      routineName: 'Fresh Busy Check',
      routineRunId: 'run_fresh_busy',
      conversation: directChatA,
      bot: botA,
      providerProfileId: profile.id,
      promptText: 'Run fresh check',
      sessionMode: 'fresh',
      unattendedApprovalMode: 'deny_on_timeout',
      approvalTimeoutMs: null,
      scopedAllowlist: [],
    });

    await freshPromptEntered;
    expect(orchestrator.hasActiveWorkForBot(botA.id)).toBe(true);

    // Rotation must fail with 409 while the ephemeral fresh run is active
    await expect(
      orchestrator.rotateConversationSession({
        workspaceId: workspace.id,
        conversation: directChatA,
        botId: botA.id,
      }),
    ).rejects.toMatchObject({ statusCode: 409 });

    (releaseFreshTurn as (() => void) | null)?.();
    await freshRun.settledPromise;
    expect(orchestrator.hasActiveWorkForBot(botA.id)).toBe(false);

    await orchestrator.closeAllSessions();
  });
});
