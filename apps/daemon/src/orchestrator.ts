import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type {
  Bot,
  Conversation,
  Message,
  MessageBlock,
  ProviderProfile,
  SessionContextType,
  SessionPointer,
  Workspace,
} from '@singularity/contracts';
import {
  checkPathAccess,
  createExecutionIsolator,
  type AcpSessionHandle,
  type AcpTurnEvent,
  type ExecutionIsolator,
  type IsolationPolicy,
  type PermissionRequest,
  type PermissionResolution,
  type ProviderDriver,
  type SpawnSessionParams,
} from '@singularity/acp';
import type { StorageProvider } from '@singularity/storage';
import { extractApprovalFields, type ApprovalGate } from './approval-gate.js';
import type { ProviderRuntimeAdapter } from './routes/providers.js';
import type { WsHub } from './ws-hub.js';

const MAX_HANDOFF_MESSAGES = 12;
const MAX_HANDOFF_CHARS = 12_000;
const DELTA_CHECKPOINT_INTERVAL_MS = 200;

export interface TurnOrchestratorOptions {
  storage: StorageProvider;
  wsHub: WsHub;
  approvalGate: ApprovalGate;
  runtime: ProviderRuntimeAdapter;
  isolator?: ExecutionIsolator;
  appInternalRoot?: string;
}

interface ActiveTurn {
  turnId: string;
  sessionKey: string;
  conversationId: string;
  workspaceId: string;
  botId: string;
  messageId: string;
  sessionHandle: AcpSessionHandle | null;
  cancelled: boolean;
  settledPromise: Promise<void>;
  resolveSettled: () => void;
}

interface QueuedTurnJob {
  activeTurn: ActiveTurn;
  workspaceId: string;
  conversation: Conversation;
  bot: Bot;
  profile: ProviderProfile;
  driver: ProviderDriver;
  promptText: string;
  assistantMessage: Message;
}

interface WarmSession {
  key: string;
  botId: string;
  providerProfileId: string;
  providerProfileName: string;
  handle: AcpSessionHandle;
  currentTurnSink?: (event: AcpTurnEvent) => void;
  currentPermissionSink?: (
    request: PermissionRequest,
  ) => Promise<PermissionResolution>;
}

type DriverTerminalState =
  | { kind: 'completed' }
  | { kind: 'interrupted'; reason?: string }
  | { kind: 'failed'; error: string }
  | null;

function createActiveTurn(params: {
  turnId: string;
  sessionKey: string;
  conversationId: string;
  workspaceId: string;
  botId: string;
  messageId: string;
}): ActiveTurn {
  let resolveSettled = () => {};
  const settledPromise = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });
  return {
    ...params,
    sessionHandle: null,
    cancelled: false,
    settledPromise,
    resolveSettled,
  };
}

export class TurnOrchestrator {
  private readonly activeTurns = new Map<string, ActiveTurn>();
  private readonly activeTurnBySession = new Map<string, ActiveTurn>();
  private readonly queuedTurnsBySession = new Map<string, QueuedTurnJob[]>();
  private readonly warmSessions = new Map<string, WarmSession>();
  private readonly explicitIsolator?: ExecutionIsolator;
  private readonly appInternalRoot: string;

  constructor(private readonly options: TurnOrchestratorOptions) {
    this.explicitIsolator = options.isolator;
    this.appInternalRoot =
      options.appInternalRoot ??
      process.env.SINGULARITY_HOME ??
      path.join(os.homedir(), '.singularity');
  }

  hasActiveTurnForConversation(conversationId: string): boolean {
    for (const turn of this.activeTurns.values()) {
      if (turn.conversationId === conversationId && !turn.cancelled) {
        return true;
      }
    }
    return false;
  }

  async sendUserMessage(params: {
    workspaceId: string;
    actorId: string;
    conversation: Conversation;
    bot: Bot;
    profile: ProviderProfile;
    driver: ProviderDriver;
    contentMd: string;
    mode?: 'queue' | 'steer';
  }): Promise<{
    userMessage: Message;
    assistantMessage: Message;
    turnId: string;
    queued: boolean;
  }> {
    const mode = params.mode ?? 'queue';
    const sessionKey = this.makeSessionKey(
      params.workspaceId,
      params.bot.id,
      params.conversation.kind,
      params.conversation.id,
    );

    const nowMs = Date.now();
    const turnId = `turn_${crypto.randomUUID()}`;

    const userMessage: Message = {
      id: `msg_${crypto.randomUUID()}`,
      workspaceId: params.workspaceId,
      conversationId: params.conversation.id,
      actor: { kind: 'human', id: params.actorId },
      turnId: null,
      providerProfileId: null,
      status: 'completed',
      contentMd: params.contentMd,
      blocks: [],
      traceId: null,
      hopCount: 0,
      parentDelegationId: null,
      createdAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
    };

    const assistantMessage: Message = {
      id: `msg_${crypto.randomUUID()}`,
      workspaceId: params.workspaceId,
      conversationId: params.conversation.id,
      actor: { kind: 'bot', id: params.bot.id, displayName: params.bot.name },
      turnId,
      providerProfileId: params.profile.id,
      status: 'streaming',
      contentMd: '',
      blocks: [],
      traceId: null,
      hopCount: 0,
      parentDelegationId: null,
      createdAt: new Date(nowMs + 1).toISOString(),
      updatedAt: new Date(nowMs + 1).toISOString(),
    };

    await this.options.storage.repos.messages.upsert(userMessage);
    await this.options.storage.repos.messages.upsert(assistantMessage);

    const activeTurn = createActiveTurn({
      turnId,
      sessionKey,
      conversationId: params.conversation.id,
      workspaceId: params.workspaceId,
      botId: params.bot.id,
      messageId: assistantMessage.id,
    });
    this.activeTurns.set(turnId, activeTurn);

    const job: QueuedTurnJob = {
      activeTurn,
      workspaceId: params.workspaceId,
      conversation: params.conversation,
      bot: params.bot,
      profile: params.profile,
      driver: params.driver,
      promptText: params.contentMd,
      assistantMessage,
    };

    const existingActive = this.activeTurnBySession.get(sessionKey);
    if (existingActive) {
      if (mode === 'steer') {
        await this.cancelTurn(existingActive.turnId);
        await existingActive.settledPromise;
      } else {
        const queue = this.queuedTurnsBySession.get(sessionKey) ?? [];
        queue.push(job);
        this.queuedTurnsBySession.set(sessionKey, queue);
        return { userMessage, assistantMessage, turnId, queued: true };
      }
    }

    // Re-check in case another turn took the slot while awaiting steer cancellation
    if (this.activeTurnBySession.has(sessionKey)) {
      const queue = this.queuedTurnsBySession.get(sessionKey) ?? [];
      queue.unshift(job);
      this.queuedTurnsBySession.set(sessionKey, queue);
      return { userMessage, assistantMessage, turnId, queued: true };
    }

    this.activeTurnBySession.set(sessionKey, activeTurn);
    void this.executeTurn(job);

    return { userMessage, assistantMessage, turnId, queued: false };
  }

  async resumeTurn(params: {
    workspaceId: string;
    conversation: Conversation;
    bot: Bot;
    profile: ProviderProfile;
    driver: ProviderDriver;
    interruptedMessage: Message;
  }): Promise<{ assistantMessage: Message; turnId: string }> {
    const sessionKey = this.makeSessionKey(
      params.workspaceId,
      params.bot.id,
      params.conversation.kind,
      params.conversation.id,
    );

    const turnId = `turn_${crypto.randomUUID()}`;
    const assistantMessage: Message = {
      ...params.interruptedMessage,
      turnId,
      providerProfileId: params.profile.id,
      status: 'streaming',
      updatedAt: new Date().toISOString(),
    };

    await this.options.storage.repos.messages.upsert(assistantMessage);

    const activeTurn = createActiveTurn({
      turnId,
      sessionKey,
      conversationId: params.conversation.id,
      workspaceId: params.workspaceId,
      botId: params.bot.id,
      messageId: assistantMessage.id,
    });
    this.activeTurns.set(turnId, activeTurn);

    const job: QueuedTurnJob = {
      activeTurn,
      workspaceId: params.workspaceId,
      conversation: params.conversation,
      bot: params.bot,
      profile: params.profile,
      driver: params.driver,
      promptText: 'Continue from where you left off.',
      assistantMessage,
    };

    if (this.activeTurnBySession.has(sessionKey)) {
      const queue = this.queuedTurnsBySession.get(sessionKey) ?? [];
      queue.push(job);
      this.queuedTurnsBySession.set(sessionKey, queue);
      return { assistantMessage, turnId };
    }

    this.activeTurnBySession.set(sessionKey, activeTurn);
    void this.executeTurn(job);

    return { assistantMessage, turnId };
  }

  async cancelTurn(turnId: string, expectedConversationId?: string): Promise<boolean> {
    const active = this.activeTurns.get(turnId);
    if (!active) return false;
    if (expectedConversationId && active.conversationId !== expectedConversationId) {
      return false;
    }

    active.cancelled = true;

    // If this turn is still queued (not yet started), remove it from the queue and
    // finalize it as interrupted right away.
    const queue = this.queuedTurnsBySession.get(active.sessionKey);
    if (queue) {
      const idx = queue.findIndex((job) => job.activeTurn.turnId === turnId);
      if (idx >= 0) {
        const [removed] = queue.splice(idx, 1);
        if (queue.length === 0) {
          this.queuedTurnsBySession.delete(active.sessionKey);
        }
        if (removed) {
          await this.finalizeInterrupted(active, removed.assistantMessage);
          this.activeTurns.delete(turnId);
          active.resolveSettled();
        }
        return true;
      }
    }

    await this.options.approvalGate.cancelForTurn(turnId, 'Turn cancelled');

    try {
      await active.sessionHandle?.cancel();
    } catch {
      // Ignore cancel errors on closing handles
    }

    return true;
  }

  async stopAll(): Promise<number> {
    const turns = Array.from(this.activeTurns.values());
    await this.options.approvalGate.cancelAll('Stopped all active turns');
    await Promise.all(turns.map((turn) => this.cancelTurn(turn.turnId)));
    return turns.length;
  }

  async closeSessionsForBot(botId: string): Promise<void> {
    for (const turn of this.activeTurns.values()) {
      if (turn.botId === botId) {
        await this.cancelTurn(turn.turnId);
      }
    }
    const matching = Array.from(this.warmSessions.values()).filter(
      (s) => s.botId === botId,
    );
    for (const s of matching) {
      this.warmSessions.delete(s.key);
      try {
        await s.handle.close();
      } catch {
        // Ignore close errors
      }
    }
  }

  async closeAllSessions(): Promise<void> {
    await this.stopAll();
    const sessions = Array.from(this.warmSessions.values());
    this.warmSessions.clear();
    await Promise.all(
      sessions.map(async (s) => {
        try {
          await s.handle.close();
        } catch {
          // Ignore close errors
        }
      }),
    );
  }

  private makeSessionKey(
    workspaceId: string,
    botId: string,
    contextType: SessionContextType,
    contextId: string,
  ): string {
    return `${workspaceId}:${botId}:${contextType}:${contextId}`;
  }

  private async executeTurn(job: QueuedTurnJob): Promise<void> {
    const {
      activeTurn,
      workspaceId,
      conversation,
      bot,
      profile,
      driver,
      promptText,
      assistantMessage,
    } = job;

    const ws = await this.options.storage.repos.workspaces.getDefault();
    const contextType: SessionContextType = conversation.kind;
    const sessionKey = activeTurn.sessionKey;

    this.options.wsHub.broadcast(workspaceId, 'bot.status_changed', {
      botId: bot.id,
      conversationId: conversation.id,
      status: 'thinking',
    });

    this.options.wsHub.broadcast(workspaceId, 'turn.started', {
      conversationId: conversation.id,
      messageId: assistantMessage.id,
      turnId: activeTurn.turnId,
      botId: bot.id,
      providerProfileId: profile.id,
    });

    let mutableMessage: Message = {
      ...assistantMessage,
      blocks: [...assistantMessage.blocks],
    };
    let driverTerminal: DriverTerminalState = null;

    // Serialized checkpoint writer so periodic delta/tool checkpoints never race
    // with final status persistence.
    let checkpointChain: Promise<void> = Promise.resolve();
    let checkpointTimer: ReturnType<typeof setTimeout> | null = null;
    let dirtyDelta = false;
    let closedForCheckpoints = false;

    const enqueueCheckpoint = (snapshot: Message): void => {
      if (closedForCheckpoints) return;
      checkpointChain = checkpointChain
        .then(async () => {
          if (closedForCheckpoints) return;
          await this.options.storage.repos.messages.upsert(snapshot);
        })
        .catch(() => {
          // Best-effort intermediate checkpoint; final write will persist full state
        });
    };

    const scheduleDeltaCheckpoint = (): void => {
      dirtyDelta = true;
      if (checkpointTimer || closedForCheckpoints) return;
      checkpointTimer = setTimeout(() => {
        checkpointTimer = null;
        if (!dirtyDelta || closedForCheckpoints) return;
        dirtyDelta = false;
        enqueueCheckpoint({
          ...mutableMessage,
          blocks: mutableMessage.blocks.map((b) => ({ ...b })),
        });
      }, DELTA_CHECKPOINT_INTERVAL_MS);
    };

    const flushAndStopCheckpoints = async (): Promise<void> => {
      closedForCheckpoints = true;
      if (checkpointTimer) {
        clearTimeout(checkpointTimer);
        checkpointTimer = null;
      }
      await checkpointChain;
    };

    const handleEvent = (event: AcpTurnEvent): void => {
      if (activeTurn.cancelled) return;

      if (event.type === 'message.delta' && event.delta) {
        mutableMessage = {
          ...mutableMessage,
          contentMd: mutableMessage.contentMd + event.delta,
          updatedAt: new Date().toISOString(),
        };
        this.options.wsHub.broadcast(workspaceId, 'turn.delta', {
          conversationId: conversation.id,
          messageId: mutableMessage.id,
          turnId: activeTurn.turnId,
          delta: event.delta,
        });
        scheduleDeltaCheckpoint();
        return;
      }

      const blockSnapshot = this.applyBlockEvent(mutableMessage.blocks, event);
      if (blockSnapshot) {
        mutableMessage = {
          ...mutableMessage,
          updatedAt: new Date().toISOString(),
        };
        this.options.wsHub.broadcast(workspaceId, 'turn.block', {
          conversationId: conversation.id,
          messageId: mutableMessage.id,
          turnId: activeTurn.turnId,
          block: blockSnapshot,
        });
        // Checkpoint immediately on tool/plan/diff boundaries
        enqueueCheckpoint({
          ...mutableMessage,
          blocks: mutableMessage.blocks.map((b) => ({ ...b })),
        });
        return;
      }

      if (event.type === 'turn.completed') {
        driverTerminal = { kind: 'completed' };
      } else if (event.type === 'turn.interrupted') {
        driverTerminal = { kind: 'interrupted', reason: event.reason };
      } else if (event.type === 'turn.failed') {
        driverTerminal = { kind: 'failed', error: event.error };
      }
    };

    try {
      const { handle, handoffFromProfileId, handoffPromptPrefix } =
        await this.getOrSpawnSession({
          sessionKey,
          workspace: ws,
          workspaceId,
          bot,
          profile,
          driver,
          contextType,
          contextId: conversation.id,
          excludeMessageId: mutableMessage.id,
          onEvent: handleEvent,
          onPermissionRequest: async (request) => {
            const payload: Record<string, unknown> = { ...request.payload };
            if (
              request.category === 'file_write' &&
              typeof payload.outsideWorkspace !== 'boolean'
            ) {
              const policy = await this.buildIsolationPolicy(ws, workspaceId, bot);
              const { path: targetPath } = extractApprovalFields(
                request.category,
                payload,
                request.title,
              );
              if (policy && targetPath) {
                try {
                  const access = checkPathAccess(targetPath, 'write', policy);
                  payload.outsideWorkspace = !access.allowed;
                } catch {
                  payload.outsideWorkspace = true;
                }
              }
            }
            const decision = await this.options.approvalGate.requestPermission({
              workspaceId,
              bot,
              conversationId: conversation.id,
              messageId: mutableMessage.id,
              turnId: activeTurn.turnId,
              category: request.category,
              title: request.title,
              payload,
            });
            return { decision };
          },
        });

      activeTurn.sessionHandle = handle;

      if (handoffFromProfileId !== undefined) {
        const handoffBlock: MessageBlock = {
          kind: 'handoff',
          fromProviderProfileId: handoffFromProfileId,
          toProviderProfileId: profile.id,
          toProviderProfileName: profile.name,
        };
        mutableMessage.blocks.push(handoffBlock);
        this.options.wsHub.broadcast(workspaceId, 'turn.block', {
          conversationId: conversation.id,
          messageId: mutableMessage.id,
          turnId: activeTurn.turnId,
          block: { ...handoffBlock },
        });
        this.options.wsHub.broadcast(workspaceId, 'session.handoff', {
          conversationId: conversation.id,
          botId: bot.id,
          fromProviderProfileId: handoffFromProfileId,
          toProviderProfileId: profile.id,
          toProviderProfileName: profile.name,
        });
      }

      if (activeTurn.cancelled) {
        await flushAndStopCheckpoints();
        await this.finalizeInterrupted(activeTurn, mutableMessage);
        return;
      }

      const effectivePrompt = handoffPromptPrefix
        ? `${handoffPromptPrefix}\n\n${promptText}`
        : promptText;

      await handle.prompt(effectivePrompt, activeTurn.turnId);
      await flushAndStopCheckpoints();

      const terminal = driverTerminal as DriverTerminalState;
      if (activeTurn.cancelled || terminal?.kind === 'interrupted') {
        await this.finalizeInterrupted(activeTurn, mutableMessage);
        return;
      }

      if (terminal?.kind === 'failed') {
        await this.finalizeFailed(
          activeTurn,
          mutableMessage,
          terminal.error,
          sessionKey,
        );
        return;
      }

      const completed: Message = {
        ...mutableMessage,
        status: 'completed',
        updatedAt: new Date().toISOString(),
      };
      await this.options.storage.repos.messages.upsert(completed);
      this.options.wsHub.broadcast(workspaceId, 'turn.completed', {
        conversationId: conversation.id,
        messageId: completed.id,
        turnId: activeTurn.turnId,
      });
      this.options.wsHub.broadcast(workspaceId, 'bot.status_changed', {
        botId: bot.id,
        conversationId: conversation.id,
        status: 'idle',
      });
    } catch (err) {
      await flushAndStopCheckpoints();

      if (activeTurn.cancelled) {
        await this.finalizeInterrupted(activeTurn, mutableMessage);
        return;
      }

      const errorMessage = err instanceof Error ? err.message : String(err);
      await this.finalizeFailed(activeTurn, mutableMessage, errorMessage, sessionKey);
    } finally {
      await flushAndStopCheckpoints();
      this.activeTurns.delete(activeTurn.turnId);
      if (this.activeTurnBySession.get(sessionKey)?.turnId === activeTurn.turnId) {
        this.activeTurnBySession.delete(sessionKey);
      }
      activeTurn.resolveSettled();

      // Drain next queued turn for this session if any
      const queue = this.queuedTurnsBySession.get(sessionKey);
      const nextJob = queue?.shift();
      if (queue && queue.length === 0) {
        this.queuedTurnsBySession.delete(sessionKey);
      }
      if (nextJob && !nextJob.activeTurn.cancelled) {
        this.activeTurnBySession.set(sessionKey, nextJob.activeTurn);
        void this.executeTurn(nextJob);
      }
    }
  }

  private async finalizeInterrupted(
    activeTurn: ActiveTurn,
    mutableMessage: Message,
  ): Promise<void> {
    const interrupted: Message = {
      ...mutableMessage,
      status: 'interrupted',
      updatedAt: new Date().toISOString(),
    };
    await this.options.storage.repos.messages.upsert(interrupted);

    this.options.wsHub.broadcast(activeTurn.workspaceId, 'turn.interrupted', {
      conversationId: activeTurn.conversationId,
      messageId: interrupted.id,
      turnId: activeTurn.turnId,
    });
    this.options.wsHub.broadcast(activeTurn.workspaceId, 'bot.status_changed', {
      botId: activeTurn.botId,
      conversationId: activeTurn.conversationId,
      status: 'idle',
    });
  }

  private async finalizeFailed(
    activeTurn: ActiveTurn,
    mutableMessage: Message,
    errorMessage: string,
    sessionKey: string,
  ): Promise<void> {
    // Evict potentially broken subprocess session so the next turn starts cleanly
    const broken = this.warmSessions.get(sessionKey);
    if (broken) {
      this.warmSessions.delete(sessionKey);
      try {
        await broken.handle.close();
      } catch {
        // Ignore close errors on dead handle
      }
    }

    const failed: Message = {
      ...mutableMessage,
      status: 'failed',
      updatedAt: new Date().toISOString(),
    };
    await this.options.storage.repos.messages.upsert(failed);

    this.options.wsHub.broadcast(activeTurn.workspaceId, 'turn.failed', {
      conversationId: activeTurn.conversationId,
      messageId: failed.id,
      turnId: activeTurn.turnId,
      error: errorMessage,
    });
    this.options.wsHub.broadcast(activeTurn.workspaceId, 'bot.status_changed', {
      botId: activeTurn.botId,
      conversationId: activeTurn.conversationId,
      status: 'error',
    });
  }

  private async getOrSpawnSession(params: {
    sessionKey: string;
    workspace: Workspace | null;
    workspaceId: string;
    bot: Bot;
    profile: ProviderProfile;
    driver: ProviderDriver;
    contextType: SessionContextType;
    contextId: string;
    excludeMessageId: string;
    onEvent: (event: AcpTurnEvent) => void;
    onPermissionRequest: (
      request: PermissionRequest,
    ) => Promise<PermissionResolution>;
  }): Promise<{
    handle: AcpSessionHandle;
    handoffFromProfileId?: string | null;
    handoffPromptPrefix?: string;
  }> {
    const existingWarm = this.warmSessions.get(params.sessionKey);
    if (existingWarm && existingWarm.handle.isAlive && !existingWarm.handle.isAlive()) {
      this.warmSessions.delete(params.sessionKey);
      try {
        await existingWarm.handle.close();
      } catch {
        // Ignore close error on already-dead handle
      }
    }

    const liveWarm = this.warmSessions.get(params.sessionKey);
    if (liveWarm && liveWarm.providerProfileId === params.profile.id) {
      liveWarm.currentTurnSink = params.onEvent;
      liveWarm.currentPermissionSink = params.onPermissionRequest;
      return { handle: liveWarm.handle };
    }

    let handoffFromProfileId: string | null | undefined;
    if (liveWarm && liveWarm.providerProfileId !== params.profile.id) {
      handoffFromProfileId = liveWarm.providerProfileId;
      try {
        await liveWarm.handle.close();
      } catch {
        // Ignore close error on handoff
      }
      this.warmSessions.delete(params.sessionKey);
    }

    const warmEntry: WarmSession = {
      key: params.sessionKey,
      botId: params.bot.id,
      providerProfileId: params.profile.id,
      providerProfileName: params.profile.name,
      handle: null as unknown as AcpSessionHandle,
      currentTurnSink: params.onEvent,
      currentPermissionSink: params.onPermissionRequest,
    };

    const cwd = params.workspace?.rootPath
      ? path.join(params.workspace.rootPath, 'bots', params.bot.slug)
      : process.cwd();

    const isolationPolicy = await this.buildIsolationPolicy(
      params.workspace,
      params.workspaceId,
      params.bot,
    );
    const isolator =
      this.explicitIsolator ??
      createExecutionIsolator(
        Boolean(params.workspace?.isolationGlobalEnabled && params.bot.isolationEnabled),
      );

    const systemPromptText = this.composeSystemPrompt(params.workspace, params.bot);
    const spawnParams: SpawnSessionParams = {
      profile: params.profile,
      botId: params.bot.id,
      cwd,
      mcpServers: [],
      systemPrompt: systemPromptText
        ? {
            mode: params.bot.overrideBasePrompt ? 'override' : 'append',
            text: systemPromptText,
          }
        : undefined,
      isolator,
      isolationPolicy,
      env: {},
      onEvent: (event) => warmEntry.currentTurnSink?.(event),
      onPermissionRequest: async (request) => {
        if (warmEntry.currentPermissionSink) {
          return warmEntry.currentPermissionSink(request);
        }
        return { decision: 'deny' };
      },
    };

    const existingPointer = await this.options.storage.repos.sessions.getByKey(
      params.workspaceId,
      params.bot.id,
      params.contextType,
      params.contextId,
    );

    if (
      handoffFromProfileId === undefined &&
      existingPointer &&
      existingPointer.providerProfileId !== params.profile.id
    ) {
      handoffFromProfileId = existingPointer.providerProfileId;
    }

    let handle: AcpSessionHandle;
    let needsHandoffContext = handoffFromProfileId !== undefined;

    if (
      !needsHandoffContext &&
      existingPointer?.acpSessionId &&
      existingPointer.providerProfileId === params.profile.id &&
      params.profile.capabilities.supportsLoadSession
    ) {
      try {
        handle = await params.driver.resumeSession({
          ...spawnParams,
          acpSessionId: existingPointer.acpSessionId,
        });
      } catch {
        // Fallback to fresh session + handoff context pack
        needsHandoffContext = true;
        handle = await params.driver.spawnSession(spawnParams);
      }
    } else {
      if (existingPointer && !liveWarm) {
        // Cold rehydration without supportsLoadSession: seed from canonical transcript
        needsHandoffContext = true;
      }
      handle = await params.driver.spawnSession(spawnParams);
    }

    const now = new Date().toISOString();
    const pointer: SessionPointer = {
      id: existingPointer?.id ?? `sess_${crypto.randomUUID()}`,
      workspaceId: params.workspaceId,
      botId: params.bot.id,
      contextType: params.contextType,
      contextId: params.contextId,
      providerProfileId: params.profile.id,
      acpSessionId: handle.acpSessionId,
      state: 'warm',
      lastActiveAt: now,
      createdAt: existingPointer?.createdAt ?? now,
    };
    await this.options.storage.repos.sessions.upsert(pointer);

    warmEntry.handle = handle;
    this.warmSessions.set(params.sessionKey, warmEntry);

    let handoffPromptPrefix: string | undefined;
    if (needsHandoffContext) {
      handoffPromptPrefix = await this.buildHandoffContextPack(
        params.contextId,
        params.bot,
        params.profile,
        params.excludeMessageId,
      );
    }

    return {
      handle,
      handoffFromProfileId,
      handoffPromptPrefix,
    };
  }

  private async buildIsolationPolicy(
    workspace: Workspace | null,
    workspaceId: string,
    bot: Bot,
  ): Promise<IsolationPolicy | undefined> {
    if (!workspace?.rootPath) return undefined;
    const allBots = await this.options.storage.repos.bots.list(workspaceId, {
      includeArchived: true,
    });
    const otherBots = allBots.filter((b) => b.id !== bot.id);
    const botHomeDir = path.join(workspace.rootPath, 'bots', bot.slug);
    return {
      workspaceRoot: workspace.rootPath,
      appInternalRoot: this.appInternalRoot,
      botHomeDir,
      botPrivateDir: path.join(botHomeDir, 'private'),
      otherBotHomes: otherBots.map((b) =>
        path.join(workspace.rootPath, 'bots', b.slug),
      ),
      otherBotPrivateDirs: otherBots.map((b) =>
        path.join(workspace.rootPath, 'bots', b.slug, 'private'),
      ),
      sharedDir: path.join(workspace.rootPath, 'shared'),
      extraReadWritePaths: [],
    };
  }

  private async buildHandoffContextPack(
    conversationId: string,
    bot: Bot,
    profile: ProviderProfile,
    excludeMessageId: string,
  ): Promise<string | undefined> {
    const recent = await this.options.storage.repos.messages.listByConversation(
      conversationId,
      { limit: MAX_HANDOFF_MESSAGES + 2 },
    );
    const history = recent.filter(
      (m) => m.id !== excludeMessageId && m.contentMd.trim().length > 0,
    );
    if (history.length <= 1) {
      // Only the current user message exists; no prior turns to hand off
      return undefined;
    }
    // Exclude the very last message since it's the current prompt being sent now
    const prior = history.slice(0, -1).slice(-MAX_HANDOFF_MESSAGES);
    if (prior.length === 0) return undefined;

    const lines: string[] = [];
    let totalChars = 0;
    for (const msg of prior) {
      const label =
        msg.actor.kind === 'human'
          ? '[Human]'
          : msg.actor.displayName
            ? `[@${msg.actor.displayName}]`
            : `[${msg.actor.kind}:${msg.actor.id}]`;
      const entry = `${label}: ${msg.contentMd.trim()}`;
      if (totalChars + entry.length > MAX_HANDOFF_CHARS) break;
      lines.push(entry);
      totalChars += entry.length;
    }

    if (lines.length === 0) return undefined;

    return [
      `<session_handoff bot="@${bot.slug}" provider="${profile.name}">`,
      'Continuing conversation from Singularity canonical history:',
      ...lines,
      '</session_handoff>',
    ].join('\n');
  }

  private composeSystemPrompt(workspace: Workspace | null, bot: Bot): string {
    const parts: string[] = [];
    if (!bot.overrideBasePrompt && workspace?.baseSystemPrompt) {
      parts.push(workspace.baseSystemPrompt);
    }
    if (bot.instructions.trim().length > 0) {
      parts.push(bot.instructions.trim());
    }
    return parts.join('\n\n');
  }

  private applyBlockEvent(
    blocks: MessageBlock[],
    event: AcpTurnEvent,
  ): MessageBlock | null {
    if (event.type === 'thought.delta' && event.delta) {
      const last = blocks[blocks.length - 1];
      if (last && last.kind === 'thought') {
        last.text += event.delta;
        return { ...last };
      }
      const block: MessageBlock = { kind: 'thought', text: event.delta };
      blocks.push(block);
      return { ...block };
    }

    if (event.type === 'plan.updated' && event.steps) {
      const existingIdx = blocks.findIndex((b) => b.kind === 'plan');
      const block: MessageBlock = {
        kind: 'plan',
        steps: event.steps.map((s) => ({ ...s })),
      };
      if (existingIdx >= 0) {
        blocks[existingIdx] = block;
      } else {
        blocks.push(block);
      }
      return { kind: 'plan', steps: block.steps.map((s) => ({ ...s })) };
    }

    if (event.type === 'tool.started' && event.callId && event.name) {
      const block: MessageBlock = {
        kind: 'tool_call',
        callId: event.callId,
        name: event.name,
        input: event.input,
        status: 'running',
      };
      blocks.push(block);
      return { ...block };
    }

    if (event.type === 'tool.output' && event.callId && event.output !== undefined) {
      const existing = blocks.find(
        (b): b is Extract<MessageBlock, { kind: 'tool_call' }> =>
          b.kind === 'tool_call' && b.callId === event.callId,
      );
      if (existing) {
        existing.output = (existing.output ?? '') + event.output;
        return { ...existing };
      }
      return null;
    }

    if (event.type === 'tool.completed' && event.callId && event.status) {
      const existing = blocks.find(
        (b): b is Extract<MessageBlock, { kind: 'tool_call' }> =>
          b.kind === 'tool_call' && b.callId === event.callId,
      );
      if (existing) {
        existing.status = event.status;
        if (event.output !== undefined) existing.output = event.output;
        if (event.durationMs !== undefined) existing.durationMs = event.durationMs;
        return { ...existing };
      }
      return null;
    }

    if (event.type === 'diff.proposed' && event.path && event.unifiedDiff) {
      const block: MessageBlock = {
        kind: 'diff',
        path: event.path,
        unifiedDiff: event.unifiedDiff,
      };
      blocks.push(block);
      return { ...block };
    }

    return null;
  }
}
