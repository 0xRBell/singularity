import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  Bot,
  Conversation,
  McpServerConfig,
  Message,
  MessageBlock,
  PolicyRule,
  ProviderProfile,
  QueuedTurnSummary,
  SessionContextType,
  SessionPointer,
  TriggeredTurnSummary,
  UnattendedApprovalMode,
  Workspace,
} from '@singularity/contracts';
import {
  buildHandoffContextPack,
  checkPathAccess,
  createExecutionIsolator,
  DEFAULT_HANDOFF_MAX_CHARS,
  DEFAULT_HANDOFF_MAX_MESSAGES,
  DEFAULT_SESSION_IDLE_TTL_MS,
  formatArchivedTranscript,
  makeSessionKey,
  SessionPool,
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
import type {
  HarnessDelegationResult,
  HarnessMcpServer,
  HarnessPingResult,
  HarnessSessionContext,
} from './harness-mcp.js';
import { parseBotMentions } from './mentions.js';
import type { PluginManager } from './plugin-manager.js';
import type { ProviderRuntimeAdapter } from './routes/providers.js';
import { composeSystemPrompt, type SkillContextSummary } from './system-prompt.js';
import type { WsHub } from './ws-hub.js';

const DELTA_CHECKPOINT_INTERVAL_MS = 200;

export interface TurnOrchestratorOptions {
  storage: StorageProvider;
  wsHub: WsHub;
  approvalGate: ApprovalGate;
  runtime: ProviderRuntimeAdapter;
  harnessMcp?: HarnessMcpServer;
  pluginManager?: PluginManager;
  isolator?: ExecutionIsolator;
  appInternalRoot?: string;
  sessionIdleTtlMs?: number;
  sessionReapIntervalMs?: number;
}

interface ActiveTurn {
  turnId: string;
  sessionKey: string;
  conversationId: string;
  workspaceId: string;
  botId: string;
  messageId: string;
  traceId: string | null;
  hopCount: number;
  sessionHandle: AcpSessionHandle | null;
  cancelled: boolean;
  settledPromise: Promise<void>;
  resolveSettled: () => void;
  /** Allows in-flight harness delegation calls to append/update live MessageBlocks on this turn. */
  applyLiveBlock?: (block: MessageBlock) => void;
}

export interface RoutineTurnContext {
  routineRunId: string;
  routineTriggerPayload?: unknown;
  unattendedApprovalMode: UnattendedApprovalMode;
  approvalTimeoutMs: number | null;
  scopedAllowlist: PolicyRule[];
  onApprovalWaitChange?: (state: 'waiting_approval' | 'running') => void | Promise<void>;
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
  triggeringUserMessageId?: string;
  handoffReason?: 'provider_switch' | 'rehydrate' | 'resume';
  forceFreshSession?: boolean;
  suppressAutoMentions?: boolean;
  routineContext?: RoutineTurnContext;
}

interface PausedTraceTrigger {
  kind: 'mention' | 'ping' | 'delegation';
  conversationId: string;
  workspaceId: string;
  traceId: string;
  hopCount: number;
  fromBotId: string;
  fromBotSlug: string;
  targetBotId: string;
  targetBotSlug: string;
  promptText: string;
  task?: string;
  providerProfileId?: string;
  parentMessageId?: string | null;
}

interface TraceBudgetState {
  workspaceId: string;
  conversationId: string;
  hopsUsed: number;
  maxHops: number;
  pausedTriggers: PausedTraceTrigger[];
}

interface ActiveDelegation {
  delegationId: string;
  delegationTurnId: string;
  parentTurnId: string | null;
  targetBotId: string;
  handle: AcpSessionHandle | null;
  cancelled: boolean;
  settledPromise: Promise<void>;
  resolveSettled: () => void;
}

const MAX_TRACKED_TRACES = 200;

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
  traceId: string | null;
  hopCount: number;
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

function summarizePromptPreview(text: string, maxLen = 120): string {
  const single = text.replace(/\s+/g, ' ').trim();
  if (single.length <= maxLen) return single;
  return `${single.slice(0, maxLen - 1).trimEnd()}…`;
}

export class TurnOrchestrator {
  private readonly activeTurns = new Map<string, ActiveTurn>();
  private readonly activeTurnBySession = new Map<string, ActiveTurn>();
  private readonly activeTurnByMessage = new Map<string, ActiveTurn>();
  private readonly activeDelegations = new Map<string, ActiveDelegation>();
  private readonly queuedTurnsBySession = new Map<string, QueuedTurnJob[]>();
  private readonly traceBudgets = new Map<string, TraceBudgetState>();
  private readonly harnessTokensBySession = new Map<string, string>();
  private readonly sessionSpawnEpoch = new Map<string, number>();
  private readonly botConfigEpoch = new Map<string, number>();
  private globalConfigEpoch = 0;
  private readonly sessionPool: SessionPool;
  private readonly explicitIsolator?: ExecutionIsolator;
  private readonly appInternalRoot: string;
  private daemonBaseUrl: string | null = null;

  constructor(private readonly options: TurnOrchestratorOptions) {
    this.explicitIsolator = options.isolator;
    this.appInternalRoot =
      options.appInternalRoot ??
      process.env.SINGULARITY_HOME ??
      path.join(os.homedir(), '.singularity');

    this.sessionPool = new SessionPool({
      idleTtlMs: options.sessionIdleTtlMs ?? DEFAULT_SESSION_IDLE_TTL_MS,
      reapIntervalMs: options.sessionReapIntervalMs,
      onPark: async (entry) => {
        this.revokeHarnessToken(entry.key);
        this.sessionSpawnEpoch.delete(entry.key);
        try {
          const existing = await this.options.storage.repos.sessions.getByKey(
            entry.workspaceId,
            entry.botId,
            entry.contextType,
            entry.contextId,
          );
          if (existing && existing.acpSessionId !== entry.acpSessionId) {
            // A newer session replaced this one; do not regress its pointer to parked
            return;
          }
          const parkedAt = new Date(entry.lastActiveAt).toISOString();
          await this.options.storage.repos.sessions.upsert({
            id: existing?.id ?? `sess_${crypto.randomUUID()}`,
            workspaceId: entry.workspaceId,
            botId: entry.botId,
            contextType: entry.contextType,
            contextId: entry.contextId,
            providerProfileId: entry.providerProfileId,
            acpSessionId: entry.acpSessionId,
            state: 'parked',
            lastActiveAt: parkedAt,
            createdAt: existing?.createdAt ?? parkedAt,
          });
        } catch {
          // Best-effort persistence on idle park
        }
      },
    });
    this.sessionPool.startReaper();

    if (options.harnessMcp) {
      options.harnessMcp.setCallbacks({
        pingBot: (params) => this.handleHarnessPingBot(params),
        delegateToBot: (params) => this.handleHarnessDelegateToBot(params),
      });
    }
  }

  public setDaemonBaseUrl(url: string): void {
    this.daemonBaseUrl = url.replace(/\/+$/, '');
  }

  public getSessionPool(): SessionPool {
    return this.sessionPool;
  }

  /**
   * Invalidates warm sessions when Bots or Workspace isolation/prompt settings change.
   * Idle sessions are evicted immediately; busy sessions are marked stale and re-spawn
   * with fresh IsolationPolicy and system prompts on their next turn.
   */
  public async invalidateWarmSessions(botId?: string): Promise<void> {
    if (botId) {
      this.botConfigEpoch.set(botId, (this.botConfigEpoch.get(botId) ?? 0) + 1);
      for (const entry of this.sessionPool.listEntries()) {
        if (entry.botId === botId && !entry.busy) {
          this.revokeHarnessToken(entry.key);
          this.sessionSpawnEpoch.delete(entry.key);
          await this.sessionPool.evict(entry.key);
        }
      }
      return;
    }

    this.globalConfigEpoch += 1;
    await this.sessionPool.evictIdle();
  }

  private getRequiredEpoch(botId: string): number {
    return this.globalConfigEpoch * 1_000_000 + (this.botConfigEpoch.get(botId) ?? 0);
  }

  private async resolveWorkspace(workspaceId: string): Promise<Workspace | null> {
    return (
      (await this.options.storage.repos.workspaces.getById(workspaceId)) ??
      (await this.options.storage.repos.workspaces.getDefault())
    );
  }

  private isBotBusy(botId: string): boolean {
    for (const turn of this.activeTurns.values()) {
      if (turn.botId === botId && !turn.cancelled) return true;
    }
    for (const del of this.activeDelegations.values()) {
      if (del.targetBotId === botId && !del.cancelled) return true;
    }
    return false;
  }

  private broadcastBotIdleIfUnbusy(
    workspaceId: string,
    botId: string,
    conversationId: string,
  ): void {
    if (!this.isBotBusy(botId)) {
      this.options.wsHub.broadcast(workspaceId, 'bot.status_changed', {
        botId,
        conversationId,
        status: 'idle',
      });
    }
  }

  public hasActiveTurnForConversation(conversationId: string): boolean {
    for (const turn of this.activeTurns.values()) {
      if (turn.conversationId === conversationId && !turn.cancelled) {
        return true;
      }
    }
    return false;
  }

  public listQueuedTurns(conversationId: string): QueuedTurnSummary[] {
    const result: QueuedTurnSummary[] = [];
    for (const queue of this.queuedTurnsBySession.values()) {
      let pos = 0;
      for (const job of queue) {
        if (job.conversation.id === conversationId && !job.activeTurn.cancelled) {
          pos += 1;
          result.push({
            turnId: job.activeTurn.turnId,
            messageId: job.assistantMessage.id,
            conversationId: job.conversation.id,
            botId: job.bot.id,
            promptPreview: summarizePromptPreview(job.promptText),
            position: pos,
          });
        }
      }
    }
    return result;
  }

  /**
   * Resolves addressing rules for Direct Chats, Channels, and Threads, persists the
   * human message, mints a fresh traceId (hopCount = 0), and starts all addressed Bots
   * in parallel (with per-session queueing/steering for same-Bot turns).
   */
  public async sendHumanMessage(params: {
    workspaceId: string;
    actorId: string;
    conversation: Conversation;
    contentMd: string;
    providerProfileId?: string;
    mode?: 'queue' | 'steer';
  }): Promise<{
    userMessage: Message;
    assistantMessage?: Message;
    assistantMessages: Message[];
    turnId: string | null;
    turns: TriggeredTurnSummary[];
    traceId: string;
    queued: boolean;
  }> {
    const mode = params.mode ?? 'queue';
    const traceId = `trace_${crypto.randomUUID()}`;
    const nowMs = Date.now();

    const targetBots = await this.resolveAddressedBots(
      params.workspaceId,
      params.conversation,
      params.contentMd,
    );

    // Pre-validate profiles & drivers before writing messages so invalid requests fail cleanly with 400
    const resolvedTargets: Array<{
      bot: Bot;
      profile: ProviderProfile;
      driver: ProviderDriver;
    }> = [];

    for (const bot of targetBots) {
      const profileId = params.providerProfileId ?? bot.defaultProviderProfileId;
      const profile = await this.options.storage.repos.providerProfiles.getById(profileId);
      if (!profile || profile.workspaceId !== params.workspaceId) {
        const err = new Error('Provider profile not found');
        (err as unknown as { status: number }).status = 400;
        throw err;
      }
      const driver = this.options.runtime.getDriver(profile.driverId);
      if (!driver) {
        const err = new Error(`Driver not found: ${profile.driverId}`);
        (err as unknown as { status: number }).status = 400;
        throw err;
      }
      resolvedTargets.push({ bot, profile, driver });
    }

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
      traceId,
      hopCount: 0,
      parentDelegationId: null,
      createdAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
    };

    await this.options.storage.repos.messages.upsert(userMessage);
    this.options.wsHub.broadcast(params.workspaceId, 'message.created', {
      conversationId: params.conversation.id,
      message: userMessage,
    });
    void this.options.pluginManager
      ?.runHooks(
        params.workspaceId,
        'on_message',
        {
          workspaceId: params.workspaceId,
          conversationId: params.conversation.id,
          messageId: userMessage.id,
          actor: userMessage.actor,
          contentMd: userMessage.contentMd,
        },
        { target: params.conversation.title },
      )
      .catch(() => undefined);

    const ws = await this.resolveWorkspace(params.workspaceId);
    this.ensureTraceBudget(
      traceId,
      params.workspaceId,
      params.conversation.id,
      ws?.maxAutonomousHops ?? 6,
    );

    const assistantMessages: Message[] = [];
    const turns: TriggeredTurnSummary[] = [];

    // Trigger all addressed Bots concurrently (different Bots have independent sessionKeys)
    const dispatched = await Promise.all(
      resolvedTargets.map((target, index) =>
        this.dispatchBotTurn({
          workspaceId: params.workspaceId,
          conversation: params.conversation,
          bot: target.bot,
          profile: target.profile,
          driver: target.driver,
          promptText: params.contentMd,
          traceId,
          hopCount: 0,
          mode,
          triggeringUserMessageId: userMessage.id,
          createdAtMs: nowMs + 1 + index,
        }),
      ),
    );

    for (const item of dispatched) {
      assistantMessages.push(item.assistantMessage);
      turns.push({
        turnId: item.turnId,
        messageId: item.assistantMessage.id,
        botId: item.assistantMessage.actor.id,
        queued: item.queued,
      });
    }

    return {
      userMessage,
      assistantMessage: assistantMessages[0],
      assistantMessages,
      turnId: turns[0]?.turnId ?? null,
      turns,
      traceId,
      queued: turns.length > 0 && turns.every((t) => t.queued),
    };
  }

  /**
   * Legacy single-bot send helper retained for backwards compatibility.
   */
  public async sendUserMessage(params: {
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
    const traceId = `trace_${crypto.randomUUID()}`;
    const nowMs = Date.now();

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
      traceId,
      hopCount: 0,
      parentDelegationId: null,
      createdAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
    };
    await this.options.storage.repos.messages.upsert(userMessage);
    this.options.wsHub.broadcast(params.workspaceId, 'message.created', {
      conversationId: params.conversation.id,
      message: userMessage,
    });
    void this.options.pluginManager
      ?.runHooks(
        params.workspaceId,
        'on_message',
        {
          workspaceId: params.workspaceId,
          conversationId: params.conversation.id,
          messageId: userMessage.id,
          actor: userMessage.actor,
          contentMd: userMessage.contentMd,
        },
        { target: params.conversation.title },
      )
      .catch(() => undefined);

    const dispatched = await this.dispatchBotTurn({
      workspaceId: params.workspaceId,
      conversation: params.conversation,
      bot: params.bot,
      profile: params.profile,
      driver: params.driver,
      promptText: params.contentMd,
      traceId,
      hopCount: 0,
      mode,
      triggeringUserMessageId: userMessage.id,
      createdAtMs: nowMs + 1,
    });

    return {
      userMessage,
      assistantMessage: dispatched.assistantMessage,
      turnId: dispatched.turnId,
      queued: dispatched.queued,
    };
  }

  /**
   * Triggers a Bot turn on behalf of a Routine, recording a canonical Routine-authored
   * trigger message, passing unattended approval posture, and returning handles to await
   * completion or cancel (e.g. for `cancel_previous` overlap policy).
   */
  public async triggerRoutineBotTurn(params: {
    workspaceId: string;
    routineId: string;
    routineName: string;
    routineRunId: string;
    conversation: Conversation;
    bot: Bot;
    providerProfileId?: string;
    promptText: string;
    routineTriggerPayload?: unknown;
    unattendedApprovalMode: UnattendedApprovalMode;
    approvalTimeoutMs: number | null;
    scopedAllowlist: PolicyRule[];
    onApprovalWaitChange?: (state: 'waiting_approval' | 'running') => void | Promise<void>;
  }): Promise<{
    conversationId: string;
    triggerMessageId: string;
    assistantMessageId: string;
    turnId: string;
    settledPromise: Promise<void>;
    cancel: () => Promise<boolean>;
    getOutcome: () => Promise<{ status: 'completed' | 'interrupted' | 'failed'; error?: string }>;
  }> {
    const profileId = params.providerProfileId ?? params.bot.defaultProviderProfileId;
    const profile = await this.options.storage.repos.providerProfiles.getById(profileId);
    if (!profile || profile.workspaceId !== params.workspaceId) {
      throw new Error(`Provider profile not found: ${profileId}`);
    }
    const driver = this.options.runtime.getDriver(profile.driverId);
    if (!driver) {
      throw new Error(`Driver not found: ${profile.driverId}`);
    }

    const traceId = `trace_${crypto.randomUUID()}`;
    const nowMs = Date.now();
    const triggerMessage: Message = {
      id: `msg_${crypto.randomUUID()}`,
      workspaceId: params.workspaceId,
      conversationId: params.conversation.id,
      actor: { kind: 'routine', id: params.routineId, displayName: params.routineName },
      turnId: null,
      providerProfileId: null,
      status: 'completed',
      contentMd: params.promptText,
      blocks: [],
      traceId,
      hopCount: 0,
      parentDelegationId: null,
      createdAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
    };

    await this.options.storage.repos.messages.upsert(triggerMessage);
    this.options.wsHub.broadcast(params.workspaceId, 'message.created', {
      conversationId: params.conversation.id,
      message: triggerMessage,
    });

    const ws = await this.resolveWorkspace(params.workspaceId);
    this.ensureTraceBudget(
      traceId,
      params.workspaceId,
      params.conversation.id,
      ws?.maxAutonomousHops ?? 6,
    );

    const dispatched = await this.dispatchBotTurn({
      workspaceId: params.workspaceId,
      conversation: params.conversation,
      bot: params.bot,
      profile,
      driver,
      promptText: params.promptText,
      traceId,
      hopCount: 0,
      mode: 'queue',
      triggeringUserMessageId: triggerMessage.id,
      createdAtMs: nowMs + 1,
      routineContext: {
        routineRunId: params.routineRunId,
        routineTriggerPayload: params.routineTriggerPayload,
        unattendedApprovalMode: params.unattendedApprovalMode,
        approvalTimeoutMs: params.approvalTimeoutMs,
        scopedAllowlist: params.scopedAllowlist,
        onApprovalWaitChange: params.onApprovalWaitChange,
      },
    });

    const activeTurn = this.activeTurns.get(dispatched.turnId);
    const settledPromise = activeTurn ? activeTurn.settledPromise : Promise.resolve();

    return {
      conversationId: params.conversation.id,
      triggerMessageId: triggerMessage.id,
      assistantMessageId: dispatched.assistantMessage.id,
      turnId: dispatched.turnId,
      settledPromise,
      cancel: () => this.cancelTurn(dispatched.turnId, params.conversation.id),
      getOutcome: async () => {
        const finalMsg = await this.options.storage.repos.messages.getById(
          dispatched.assistantMessage.id,
        );
        if (!finalMsg || finalMsg.status === 'completed') {
          return { status: 'completed' };
        }
        if (finalMsg.status === 'interrupted') {
          return { status: 'interrupted' };
        }
        return {
          status: 'failed',
          error: finalMsg.contentMd || 'Bot turn failed',
        };
      },
    };
  }

  public async resumeTurn(params: {
    workspaceId: string;
    conversation: Conversation;
    bot: Bot;
    profile: ProviderProfile;
    driver: ProviderDriver;
    interruptedMessage: Message;
    mode?: 'resume' | 'retry';
  }): Promise<{ assistantMessage: Message; turnId: string }> {
    const mode = params.mode ?? 'resume';
    const sessionKey = makeSessionKey(
      params.workspaceId,
      params.bot.id,
      params.conversation.kind,
      params.conversation.id,
    );

    const turnId = `turn_${crypto.randomUUID()}`;
    const now = new Date().toISOString();

    let assistantMessage: Message;
    let promptText: string;
    let triggeringUserMessageId: string | undefined;
    let handoffReason: 'provider_switch' | 'rehydrate' | 'resume';

    if (mode === 'retry') {
      const recent = await this.options.storage.repos.messages.listByConversation(
        params.conversation.id,
        { limit: 100 },
      );
      const targetIdx = recent.findIndex((m) => m.id === params.interruptedMessage.id);
      const preceding = targetIdx >= 0 ? recent.slice(0, targetIdx) : recent;
      const triggeringMsg = [...preceding]
        .reverse()
        .find((m) => m.actor.kind !== 'bot' && m.contentMd.trim().length > 0);

      triggeringUserMessageId = triggeringMsg?.id;
      promptText =
        triggeringMsg?.contentMd.trim() || 'Please retry your previous response.';
      handoffReason =
        params.interruptedMessage.providerProfileId &&
        params.interruptedMessage.providerProfileId !== params.profile.id
          ? 'provider_switch'
          : 'rehydrate';

      assistantMessage = {
        ...params.interruptedMessage,
        turnId,
        providerProfileId: params.profile.id,
        status: 'streaming',
        contentMd: '',
        blocks: [],
        updatedAt: now,
      };
    } else {
      let preservedContent = params.interruptedMessage.contentMd;
      if (params.interruptedMessage.status === 'failed') {
        preservedContent = preservedContent
          .replace(/(?:\n\n|^)Error: [^\n]*$/, '')
          .trimEnd();
      }

      const trimmedPartial = preservedContent.trim();
      if (trimmedPartial.length > 0) {
        const excerpt =
          trimmedPartial.length > 4000
            ? `…${trimmedPartial.slice(-4000)}`
            : trimmedPartial;
        promptText = [
          'Your previous turn was interrupted. The partial output already shown to the user is below:',
          '<partial_output>',
          excerpt,
          '</partial_output>',
          'Continue directly from where you left off without repeating the partial output above.',
        ].join('\n');
      } else {
        promptText =
          'Your previous turn was interrupted before producing output. Continue from where you left off and complete the response.';
      }
      handoffReason = 'resume';

      assistantMessage = {
        ...params.interruptedMessage,
        turnId,
        providerProfileId: params.profile.id,
        status: 'streaming',
        contentMd: preservedContent,
        updatedAt: now,
      };
    }

    await this.options.storage.repos.messages.upsert(assistantMessage);

    const activeTurn = createActiveTurn({
      turnId,
      sessionKey,
      conversationId: params.conversation.id,
      workspaceId: params.workspaceId,
      botId: params.bot.id,
      messageId: assistantMessage.id,
      traceId: assistantMessage.traceId,
      hopCount: assistantMessage.hopCount,
    });
    this.activeTurns.set(turnId, activeTurn);
    this.activeTurnByMessage.set(assistantMessage.id, activeTurn);

    const job: QueuedTurnJob = {
      activeTurn,
      workspaceId: params.workspaceId,
      conversation: params.conversation,
      bot: params.bot,
      profile: params.profile,
      driver: params.driver,
      promptText,
      assistantMessage,
      triggeringUserMessageId,
      handoffReason,
      forceFreshSession: mode === 'retry',
    };

    if (this.activeTurnBySession.has(sessionKey)) {
      const queue = this.queuedTurnsBySession.get(sessionKey) ?? [];
      queue.push(job);
      this.queuedTurnsBySession.set(sessionKey, queue);
      this.broadcastQueuedTurn(job, queue.length);
      return { assistantMessage, turnId };
    }

    this.activeTurnBySession.set(sessionKey, activeTurn);
    void this.executeTurn(job);

    return { assistantMessage, turnId };
  }

  /**
   * Promotes an already-queued turn to run next by interrupting the currently active
   * turn on the same (Bot, ConversationContext) session.
   */
  public async steerQueuedTurn(conversationId: string, turnId: string): Promise<boolean> {
    for (const [sessionKey, queue] of this.queuedTurnsBySession.entries()) {
      const idx = queue.findIndex(
        (job) => job.activeTurn.turnId === turnId && job.conversation.id === conversationId,
      );
      if (idx < 0) continue;

      if (idx > 0) {
        const [job] = queue.splice(idx, 1);
        if (job) {
          queue.unshift(job);
        }
      }

      const running = this.activeTurnBySession.get(sessionKey);
      if (running) {
        await this.cancelTurn(running.turnId);
      }
      return true;
    }
    return false;
  }

  public async cancelTurn(turnId: string, expectedConversationId?: string): Promise<boolean> {
    const active = this.activeTurns.get(turnId);
    if (!active) return false;
    if (expectedConversationId && active.conversationId !== expectedConversationId) {
      return false;
    }

    active.cancelled = true;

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
          this.activeTurnByMessage.delete(active.messageId);
          active.resolveSettled();
        }
        return true;
      }
    }

    await this.options.approvalGate.cancelForTurn(turnId, 'Turn cancelled');

    // Also cancel any in-flight delegations spawned by this turn
    for (const del of this.activeDelegations.values()) {
      if (del.parentTurnId === turnId) {
        await this.cancelDelegation(del.delegationId);
      }
    }

    try {
      await active.sessionHandle?.cancel();
    } catch {
      // Ignore cancel errors on closing handles
    }

    return true;
  }

  private async cancelDelegation(delegationId: string): Promise<void> {
    const del = this.activeDelegations.get(delegationId);
    if (!del || del.cancelled) return;
    del.cancelled = true;
    await this.options.approvalGate.cancelForTurn(
      del.delegationTurnId,
      'Delegation cancelled',
    );
    try {
      await del.handle?.cancel();
    } catch {
      // Ignore cancel errors
    }
    try {
      await del.handle?.close();
    } catch {
      // Ignore close errors
    }
  }

  /**
   * Extends the hop budget for a paused traceId and resumes all paused triggers
   * matching the target conversationId (including cross-channel ping_bot triggers).
   */
  public async continueTrace(
    conversationId: string,
    traceId: string,
    additionalHops?: number,
  ): Promise<{ newMaxHops: number; resumedCount: number } | null> {
    const budget = this.traceBudgets.get(traceId);
    if (!budget) {
      return null;
    }

    const matchingIndices: number[] = [];
    budget.pausedTriggers.forEach((t, idx) => {
      if (t.conversationId === conversationId) matchingIndices.push(idx);
    });
    if (budget.conversationId !== conversationId && matchingIndices.length === 0) {
      return null;
    }

    const ws = await this.resolveWorkspace(budget.workspaceId);
    const increment = additionalHops ?? ws?.maxAutonomousHops ?? 6;
    budget.maxHops += increment;

    const pending: PausedTraceTrigger[] = [];
    const remaining: PausedTraceTrigger[] = [];
    for (const trigger of budget.pausedTriggers) {
      if (trigger.conversationId === conversationId) {
        pending.push(trigger);
      } else {
        remaining.push(trigger);
      }
    }
    budget.pausedTriggers = remaining;

    this.options.wsHub.broadcast(budget.workspaceId, 'trace.continued', {
      conversationId,
      traceId,
      newMaxHops: budget.maxHops,
    });

    let resumedCount = 0;
    for (const trigger of pending) {
      if (trigger.kind === 'delegation') {
        void this.handleHarnessDelegateToBot({
          session: {
            workspaceId: trigger.workspaceId,
            botId: trigger.fromBotId,
            botSlug: trigger.fromBotSlug,
            conversationId: trigger.conversationId,
            messageId: trigger.parentMessageId ?? null,
            traceId: trigger.traceId,
            hopCount: Math.max(0, trigger.hopCount - 1),
          },
          targetBotSlug: trigger.targetBotSlug,
          task: trigger.task ?? trigger.promptText,
          providerProfileId: trigger.providerProfileId,
        });
        resumedCount += 1;
        continue;
      }

      const conv = await this.options.storage.repos.conversations.getById(
        trigger.conversationId,
      );
      const targetBot = await this.options.storage.repos.bots.getById(trigger.targetBotId);
      if (!conv || !targetBot || targetBot.archivedAt) continue;

      const profileId = trigger.providerProfileId ?? targetBot.defaultProviderProfileId;
      const profile = await this.options.storage.repos.providerProfiles.getById(profileId);
      if (!profile) continue;
      const driver = this.options.runtime.getDriver(profile.driverId);
      if (!driver) continue;

      budget.hopsUsed = Math.max(budget.hopsUsed, trigger.hopCount);
      await this.dispatchBotTurn({
        workspaceId: trigger.workspaceId,
        conversation: conv,
        bot: targetBot,
        profile,
        driver,
        promptText: trigger.promptText,
        traceId: trigger.traceId,
        hopCount: trigger.hopCount,
        mode: 'queue',
      });
      resumedCount += 1;
    }

    return { newMaxHops: budget.maxHops, resumedCount };
  }

  public stopTrace(conversationId: string, traceId: string): boolean {
    const budget = this.traceBudgets.get(traceId);
    if (!budget) return false;
    const hasMatch =
      budget.conversationId === conversationId ||
      budget.pausedTriggers.some((t) => t.conversationId === conversationId);
    if (!hasMatch) return false;
    budget.pausedTriggers = budget.pausedTriggers.filter(
      (t) => t.conversationId !== conversationId,
    );
    this.options.wsHub.broadcast(budget.workspaceId, 'trace.continued', {
      conversationId,
      traceId,
      newMaxHops: budget.maxHops,
    });
    return true;
  }

  public async stopAll(): Promise<number> {
    const turns = Array.from(this.activeTurns.values());
    const delegations = Array.from(this.activeDelegations.values());
    this.traceBudgets.clear();
    await this.options.approvalGate.cancelAll('Stopped all active turns');
    await Promise.all([
      ...turns.map((turn) => this.cancelTurn(turn.turnId)),
      ...delegations.map((del) => this.cancelDelegation(del.delegationId)),
    ]);
    return turns.length + delegations.length;
  }

  public async closeSessionsForBot(botId: string): Promise<void> {
    for (const turn of this.activeTurns.values()) {
      if (turn.botId === botId) {
        await this.cancelTurn(turn.turnId);
      }
    }
    for (const del of this.activeDelegations.values()) {
      if (del.targetBotId === botId) {
        await this.cancelDelegation(del.delegationId);
      }
    }
    for (const entry of this.sessionPool.listEntries()) {
      if (entry.botId === botId) {
        this.revokeHarnessToken(entry.key);
        this.sessionSpawnEpoch.delete(entry.key);
      }
    }
    await this.sessionPool.evictByBot(botId);
  }

  public async closeAllSessions(): Promise<void> {
    const inFlightTurns = Array.from(this.activeTurns.values());
    const inFlightDelegations = Array.from(this.activeDelegations.values());
    await this.stopAll();
    if (inFlightTurns.length > 0 || inFlightDelegations.length > 0) {
      await Promise.allSettled([
        ...inFlightTurns.map((turn) => turn.settledPromise),
        ...inFlightDelegations.map((del) => del.settledPromise),
      ]);
    }
    await this.sessionPool.closeAll();
    for (const token of this.harnessTokensBySession.values()) {
      this.options.harnessMcp?.revokeToken(token);
    }
    this.harnessTokensBySession.clear();
    this.sessionSpawnEpoch.clear();
  }

  private ensureTraceBudget(
    traceId: string,
    workspaceId: string,
    conversationId: string,
    defaultMaxHops: number,
  ): TraceBudgetState {
    let budget = this.traceBudgets.get(traceId);
    if (!budget) {
      // Bound trace map size to prevent unbounded memory growth
      if (this.traceBudgets.size >= MAX_TRACKED_TRACES) {
        const oldestKey = this.traceBudgets.keys().next().value;
        if (oldestKey) {
          this.traceBudgets.delete(oldestKey);
        }
      }
      budget = {
        workspaceId,
        conversationId,
        hopsUsed: 0,
        maxHops: defaultMaxHops,
        pausedTriggers: [],
      };
      this.traceBudgets.set(traceId, budget);
    }
    return budget;
  }

  private async resolveChannelMemberBots(
    workspaceId: string,
    conversation: Conversation,
  ): Promise<Bot[]> {
    const [members, allBots] = await Promise.all([
      this.options.storage.repos.conversations.listMembers(conversation.id),
      this.options.storage.repos.bots.list(workspaceId),
    ]);
    const botById = new Map(allBots.map((b) => [b.id, b]));
    const memberBots: Bot[] = [];
    for (const m of members) {
      if (m.actorKind !== 'bot') continue;
      const bot = botById.get(m.actorId);
      if (bot && !memberBots.some((b) => b.id === bot.id)) {
        memberBots.push(bot);
      }
    }
    return memberBots;
  }

  private async resolveThreadMemberBots(
    workspaceId: string,
    thread: Conversation,
  ): Promise<Bot[]> {
    const directMembers = await this.resolveChannelMemberBots(workspaceId, thread);
    if (directMembers.length > 0) return directMembers;

    if (thread.parentConversationId) {
      const parent = await this.options.storage.repos.conversations.getById(
        thread.parentConversationId,
      );
      if (parent) {
        return this.resolveChannelMemberBots(workspaceId, parent);
      }
    }
    return [];
  }

  private async resolveAddressedBots(
    workspaceId: string,
    conversation: Conversation,
    contentMd: string,
  ): Promise<Bot[]> {
    if (conversation.kind === 'direct_chat') {
      const botId = conversation.defaultResponderBotId;
      if (!botId) {
        const err = new Error('No responder Bot configured for conversation');
        (err as unknown as { status: number }).status = 400;
        throw err;
      }
      const bot = await this.options.storage.repos.bots.getById(botId);
      if (!bot || bot.workspaceId !== workspaceId) {
        const err = new Error('Responder Bot not found');
        (err as unknown as { status: number }).status = 404;
        throw err;
      }
      return [bot];
    }

    const parsed = parseBotMentions(contentMd);

    if (conversation.kind === 'channel') {
      const memberBots = await this.resolveChannelMemberBots(workspaceId, conversation);
      if (parsed.hasAll) {
        return memberBots;
      }
      if (parsed.mentions.length > 0) {
        const bySlug = new Map(memberBots.map((b) => [b.slug, b]));
        const matched: Bot[] = [];
        for (const slug of parsed.mentions) {
          const found = bySlug.get(slug);
          if (found && !matched.some((b) => b.id === found.id)) {
            matched.push(found);
          }
        }
        return matched;
      }
      if (conversation.defaultResponderBotId) {
        const defaultBot = await this.options.storage.repos.bots.getById(
          conversation.defaultResponderBotId,
        );
        if (defaultBot && defaultBot.workspaceId === workspaceId && !defaultBot.archivedAt) {
          return [defaultBot];
        }
      }
      return [];
    }

    // Thread addressing rules
    const threadMembers = await this.resolveThreadMemberBots(workspaceId, conversation);
    if (parsed.hasAll) {
      return threadMembers;
    }
    if (parsed.mentions.length > 0) {
      const bySlug = new Map(threadMembers.map((b) => [b.slug, b]));
      const matched: Bot[] = [];
      for (const slug of parsed.mentions) {
        const found = bySlug.get(slug);
        if (found && !matched.some((b) => b.id === found.id)) {
          matched.push(found);
        }
      }
      return matched;
    }

    // No explicit mention in Thread: address last active Bot in this Thread
    const recentThreadMsgs = await this.options.storage.repos.messages.listByConversation(
      conversation.id,
      { limit: 25 },
    );
    const lastBotMsg = [...recentThreadMsgs]
      .reverse()
      .find((m) => m.actor.kind === 'bot');
    if (lastBotMsg) {
      const lastBot = await this.options.storage.repos.bots.getById(lastBotMsg.actor.id);
      if (lastBot && lastBot.workspaceId === workspaceId && !lastBot.archivedAt) {
        return [lastBot];
      }
    }

    if (conversation.defaultResponderBotId) {
      const defaultBot = await this.options.storage.repos.bots.getById(
        conversation.defaultResponderBotId,
      );
      if (defaultBot && defaultBot.workspaceId === workspaceId && !defaultBot.archivedAt) {
        return [defaultBot];
      }
    }

    if (conversation.parentMessageId) {
      const parentMsg = await this.options.storage.repos.messages.getById(
        conversation.parentMessageId,
      );
      if (parentMsg && parentMsg.actor.kind === 'bot') {
        const parentBot = await this.options.storage.repos.bots.getById(parentMsg.actor.id);
        if (parentBot && parentBot.workspaceId === workspaceId && !parentBot.archivedAt) {
          return [parentBot];
        }
      }
    }

    if (conversation.parentConversationId) {
      const parentConv = await this.options.storage.repos.conversations.getById(
        conversation.parentConversationId,
      );
      if (parentConv?.defaultResponderBotId) {
        const fallbackBot = await this.options.storage.repos.bots.getById(
          parentConv.defaultResponderBotId,
        );
        if (fallbackBot && fallbackBot.workspaceId === workspaceId && !fallbackBot.archivedAt) {
          return [fallbackBot];
        }
      }
    }

    return [];
  }

  private async dispatchBotTurn(params: {
    workspaceId: string;
    conversation: Conversation;
    bot: Bot;
    profile: ProviderProfile;
    driver: ProviderDriver;
    promptText: string;
    traceId: string;
    hopCount: number;
    mode: 'queue' | 'steer';
    triggeringUserMessageId?: string;
    createdAtMs?: number;
    routineContext?: RoutineTurnContext;
  }): Promise<{ assistantMessage: Message; turnId: string; queued: boolean }> {
    const sessionKey = makeSessionKey(
      params.workspaceId,
      params.bot.id,
      params.conversation.kind,
      params.conversation.id,
    );
    const turnId = `turn_${crypto.randomUUID()}`;
    const ts = new Date(params.createdAtMs ?? Date.now()).toISOString();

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
      traceId: params.traceId,
      hopCount: params.hopCount,
      parentDelegationId: null,
      createdAt: ts,
      updatedAt: ts,
    };

    await this.options.storage.repos.messages.upsert(assistantMessage);

    const activeTurn = createActiveTurn({
      turnId,
      sessionKey,
      conversationId: params.conversation.id,
      workspaceId: params.workspaceId,
      botId: params.bot.id,
      messageId: assistantMessage.id,
      traceId: params.traceId,
      hopCount: params.hopCount,
    });
    this.activeTurns.set(turnId, activeTurn);
    this.activeTurnByMessage.set(assistantMessage.id, activeTurn);

    const job: QueuedTurnJob = {
      activeTurn,
      workspaceId: params.workspaceId,
      conversation: params.conversation,
      bot: params.bot,
      profile: params.profile,
      driver: params.driver,
      promptText: params.promptText,
      assistantMessage,
      triggeringUserMessageId: params.triggeringUserMessageId,
      routineContext: params.routineContext,
    };

    const existingActive = this.activeTurnBySession.get(sessionKey);
    if (existingActive) {
      if (params.mode === 'steer') {
        // Place steered job at the front of the queue BEFORE cancelling the active turn
        // so executeTurn's finally block drains THIS job next rather than older queued jobs.
        const queue = this.queuedTurnsBySession.get(sessionKey) ?? [];
        queue.unshift(job);
        this.queuedTurnsBySession.set(sessionKey, queue);
        await this.cancelTurn(existingActive.turnId);
        await existingActive.settledPromise;
        return { assistantMessage, turnId, queued: false };
      }
      const queue = this.queuedTurnsBySession.get(sessionKey) ?? [];
      queue.push(job);
      this.queuedTurnsBySession.set(sessionKey, queue);
      this.broadcastQueuedTurn(job, queue.length);
      return { assistantMessage, turnId, queued: true };
    }

    if (this.activeTurnBySession.has(sessionKey)) {
      const queue = this.queuedTurnsBySession.get(sessionKey) ?? [];
      queue.unshift(job);
      this.queuedTurnsBySession.set(sessionKey, queue);
      this.broadcastQueuedTurn(job, 1);
      return { assistantMessage, turnId, queued: true };
    }

    this.activeTurnBySession.set(sessionKey, activeTurn);
    void this.executeTurn(job);
    return { assistantMessage, turnId, queued: false };
  }

  private broadcastQueuedTurn(job: QueuedTurnJob, position: number): void {
    this.options.wsHub.broadcast(job.workspaceId, 'turn.queued', {
      conversationId: job.conversation.id,
      messageId: job.assistantMessage.id,
      turnId: job.activeTurn.turnId,
      botId: job.bot.id,
      promptPreview: summarizePromptPreview(job.promptText),
      position,
    });
  }

  private async handlePostTurnMentions(
    ws: Workspace | null,
    conversation: Conversation,
    sourceBot: Bot,
    completedMessage: Message,
  ): Promise<void> {
    if (conversation.kind === 'direct_chat') return;
    if (!completedMessage.contentMd.trim()) return;

    const parsed = parseBotMentions(completedMessage.contentMd);
    if (!parsed.hasAll && parsed.mentions.length === 0) return;

    const memberBots =
      conversation.kind === 'channel'
        ? await this.resolveChannelMemberBots(conversation.workspaceId, conversation)
        : await this.resolveThreadMemberBots(conversation.workspaceId, conversation);

    const eligiblePeers = memberBots.filter((b) => b.id !== sourceBot.id && !b.archivedAt);
    if (eligiblePeers.length === 0) return;

    let targets: Bot[];
    if (parsed.hasAll) {
      targets = eligiblePeers;
    } else {
      const bySlug = new Map(eligiblePeers.map((b) => [b.slug, b]));
      targets = [];
      for (const slug of parsed.mentions) {
        const found = bySlug.get(slug);
        if (found && !targets.some((b) => b.id === found.id)) {
          targets.push(found);
        }
      }
    }
    if (targets.length === 0) return;

    const traceId = completedMessage.traceId ?? `trace_${crypto.randomUUID()}`;
    const budget = this.ensureTraceBudget(
      traceId,
      conversation.workspaceId,
      conversation.id,
      ws?.maxAutonomousHops ?? 6,
    );

    for (const targetBot of targets) {
      const nextHopCount = budget.hopsUsed + 1;
      const promptText = `Message from @${sourceBot.slug} in ${conversation.kind === 'channel' ? `#${conversation.title}` : conversation.title}:\n\n${completedMessage.contentMd}`;

      if (nextHopCount >= budget.maxHops) {
        budget.pausedTriggers.push({
          kind: 'mention',
          conversationId: conversation.id,
          workspaceId: conversation.workspaceId,
          traceId,
          hopCount: nextHopCount,
          fromBotId: sourceBot.id,
          fromBotSlug: sourceBot.slug,
          targetBotId: targetBot.id,
          targetBotSlug: targetBot.slug,
          promptText,
        });
        this.options.wsHub.broadcast(conversation.workspaceId, 'trace.hop_limit_reached', {
          conversationId: conversation.id,
          traceId,
          hopCount: nextHopCount,
          maxHops: budget.maxHops,
          fromBotId: sourceBot.id,
          fromBotSlug: sourceBot.slug,
          targetBotId: targetBot.id,
          targetBotSlug: targetBot.slug,
          kind: 'mention',
        });
        continue;
      }

      budget.hopsUsed = nextHopCount;
      const profile = await this.options.storage.repos.providerProfiles.getById(
        targetBot.defaultProviderProfileId,
      );
      if (!profile) continue;
      const driver = this.options.runtime.getDriver(profile.driverId);
      if (!driver) continue;

      await this.dispatchBotTurn({
        workspaceId: conversation.workspaceId,
        conversation,
        bot: targetBot,
        profile,
        driver,
        promptText,
        traceId,
        hopCount: nextHopCount,
        mode: 'queue',
      });
    }
  }

  private async handleHarnessPingBot(params: {
    session: HarnessSessionContext;
    targetBotSlug: string;
    message: string;
    channelId?: string;
    threadId?: string;
  }): Promise<HarnessPingResult> {
    const { session, targetBotSlug, message } = params;
    const targetBot = await this.options.storage.repos.bots.getBySlug(
      session.workspaceId,
      targetBotSlug,
    );
    if (!targetBot || targetBot.archivedAt) {
      throw new Error(`Bot "@${targetBotSlug}" not found in workspace`);
    }
    if (targetBot.id === session.botId) {
      throw new Error('A Bot cannot ping itself');
    }

    const targetConvId = params.threadId ?? params.channelId ?? session.conversationId;
    const conv = await this.options.storage.repos.conversations.getById(targetConvId);
    if (!conv || conv.workspaceId !== session.workspaceId) {
      throw new Error(`Target conversation "${targetConvId}" not found`);
    }
    if (conv.kind === 'direct_chat') {
      throw new Error(
        'Cannot use ping_bot on a Direct Chat; use delegate_to_bot for subtasks or ping inside a Channel/Thread',
      );
    }

    // Verify calling Bot belongs to the target Channel/Thread
    const callerMembers =
      conv.kind === 'channel'
        ? await this.resolveChannelMemberBots(session.workspaceId, conv)
        : await this.resolveThreadMemberBots(session.workspaceId, conv);
    if (!callerMembers.some((b) => b.id === session.botId)) {
      throw new Error(
        `Bot "@${session.botSlug}" is not a member of target conversation "${conv.id}"`,
      );
    }

    const ws = await this.resolveWorkspace(session.workspaceId);
    const traceId = session.traceId ?? `trace_${crypto.randomUUID()}`;
    const budget = this.ensureTraceBudget(
      traceId,
      session.workspaceId,
      conv.id,
      ws?.maxAutonomousHops ?? 6,
    );
    const nextHopCount = budget.hopsUsed + 1;

    const promptText = `Handoff ping from @${session.botSlug}:\n\n${message}`;

    if (nextHopCount >= budget.maxHops) {
      budget.pausedTriggers.push({
        kind: 'ping',
        conversationId: conv.id,
        workspaceId: session.workspaceId,
        traceId,
        hopCount: nextHopCount,
        fromBotId: session.botId,
        fromBotSlug: session.botSlug,
        targetBotId: targetBot.id,
        targetBotSlug: targetBot.slug,
        promptText,
      });
      this.options.wsHub.broadcast(session.workspaceId, 'trace.hop_limit_reached', {
        conversationId: conv.id,
        traceId,
        hopCount: nextHopCount,
        maxHops: budget.maxHops,
        fromBotId: session.botId,
        fromBotSlug: session.botSlug,
        targetBotId: targetBot.id,
        targetBotSlug: targetBot.slug,
        kind: 'ping',
      });
      return {
        status: 'paused_hop_limit',
        conversationId: conv.id,
        targetBotSlug: targetBot.slug,
        traceId,
        hopCount: nextHopCount,
        maxHops: budget.maxHops,
      };
    }

    budget.hopsUsed = nextHopCount;

    // Ensure target Bot is a member of the Channel/Thread when explicitly pinged
    if (conv.kind === 'channel' || conv.kind === 'thread') {
      await this.options.storage.repos.conversations.addMember({
        conversationId: conv.id,
        actorKind: 'bot',
        actorId: targetBot.id,
        role: 'member',
        joinedAt: new Date().toISOString(),
      });
    }

    const profile = await this.options.storage.repos.providerProfiles.getById(
      targetBot.defaultProviderProfileId,
    );
    if (!profile) {
      throw new Error(`Provider profile not found for @${targetBot.slug}`);
    }
    const driver = this.options.runtime.getDriver(profile.driverId);
    if (!driver) {
      throw new Error(`Driver not found: ${profile.driverId}`);
    }

    const dispatched = await this.dispatchBotTurn({
      workspaceId: session.workspaceId,
      conversation: conv,
      bot: targetBot,
      profile,
      driver,
      promptText,
      traceId,
      hopCount: nextHopCount,
      mode: 'queue',
    });

    return {
      status: 'triggered',
      conversationId: conv.id,
      targetBotSlug: targetBot.slug,
      turnId: dispatched.turnId,
      messageId: dispatched.assistantMessage.id,
      traceId,
      hopCount: nextHopCount,
    };
  }

  private async handleHarnessDelegateToBot(params: {
    session: HarnessSessionContext;
    targetBotSlug: string;
    task: string;
    providerProfileId?: string;
  }): Promise<HarnessDelegationResult> {
    const { session, targetBotSlug, task, providerProfileId } = params;
    const targetBot = await this.options.storage.repos.bots.getBySlug(
      session.workspaceId,
      targetBotSlug,
    );
    if (!targetBot || targetBot.archivedAt) {
      throw new Error(`Bot "@${targetBotSlug}" not found in workspace`);
    }
    if (targetBot.id === session.botId) {
      throw new Error('A Bot cannot delegate to itself');
    }

    const ws = await this.resolveWorkspace(session.workspaceId);
    const traceId = session.traceId ?? `trace_${crypto.randomUUID()}`;
    const budget = this.ensureTraceBudget(
      traceId,
      session.workspaceId,
      session.conversationId,
      ws?.maxAutonomousHops ?? 6,
    );
    const nextHopCount = budget.hopsUsed + 1;

    const delegationId = `del_${crypto.randomUUID()}`;

    if (nextHopCount >= budget.maxHops) {
      budget.pausedTriggers.push({
        kind: 'delegation',
        conversationId: session.conversationId,
        workspaceId: session.workspaceId,
        traceId,
        hopCount: nextHopCount,
        fromBotId: session.botId,
        fromBotSlug: session.botSlug,
        targetBotId: targetBot.id,
        targetBotSlug: targetBot.slug,
        promptText: `Delegated task from @${session.botSlug}:\n\n${task}`,
        task,
        providerProfileId,
        parentMessageId: session.messageId,
      });
      this.options.wsHub.broadcast(session.workspaceId, 'trace.hop_limit_reached', {
        conversationId: session.conversationId,
        traceId,
        hopCount: nextHopCount,
        maxHops: budget.maxHops,
        fromBotId: session.botId,
        fromBotSlug: session.botSlug,
        targetBotId: targetBot.id,
        targetBotSlug: targetBot.slug,
        kind: 'delegation',
      });
      return {
        status: 'paused_hop_limit',
        delegationId,
        targetBotId: targetBot.id,
        targetBotSlug: targetBot.slug,
        traceId,
        hopCount: nextHopCount,
        maxHops: budget.maxHops,
      };
    }

    budget.hopsUsed = nextHopCount;

    const profileId = providerProfileId ?? targetBot.defaultProviderProfileId;
    const profile = await this.options.storage.repos.providerProfiles.getById(profileId);
    if (!profile || profile.workspaceId !== session.workspaceId) {
      throw new Error(`Provider profile not found: ${profileId}`);
    }
    const driver = this.options.runtime.getDriver(profile.driverId);
    if (!driver) {
      throw new Error(`Driver not found: ${profile.driverId}`);
    }

    const delegationToolCalls: Array<{
      callId: string;
      name: string;
      status: 'running' | 'completed' | 'failed' | 'denied';
      output?: string;
    }> = [];

    const emitParentDelegationBlock = async (
      status: 'running' | 'completed' | 'failed',
      summary?: string,
    ): Promise<void> => {
      const block: MessageBlock = {
        kind: 'delegation',
        delegationId,
        targetBotId: targetBot.id,
        targetBotSlug: targetBot.slug,
        task,
        status,
        ...(summary !== undefined ? { summary } : {}),
        ...(delegationToolCalls.length > 0
          ? { toolCalls: delegationToolCalls.map((tc) => ({ ...tc })) }
          : {}),
      };
      if (session.messageId) {
        const parentTurn = this.activeTurnByMessage.get(session.messageId);
        if (parentTurn?.applyLiveBlock) {
          parentTurn.applyLiveBlock(block);
          return;
        }
        // Fallback if parent turn already settled: patch persisted message directly
        const parentMsg = await this.options.storage.repos.messages.getById(session.messageId);
        if (parentMsg) {
          const idx = parentMsg.blocks.findIndex(
            (b) => b.kind === 'delegation' && b.delegationId === delegationId,
          );
          const nextBlocks =
            idx >= 0
              ? parentMsg.blocks.map((b, i) => (i === idx ? block : b))
              : [...parentMsg.blocks, block];
          await this.options.storage.repos.messages.upsert({
            ...parentMsg,
            blocks: nextBlocks,
            updatedAt: new Date().toISOString(),
          });
          this.options.wsHub.broadcast(session.workspaceId, 'turn.block', {
            conversationId: session.conversationId,
            messageId: parentMsg.id,
            turnId: parentMsg.turnId ?? delegationId,
            block,
          });
        }
      }
    };

    await emitParentDelegationBlock('running');

    const delegationContextId = `delegation_${delegationId}`;
    const delegationTurnId = `turn_${crypto.randomUUID()}`;
    const parentTurnId = session.messageId
      ? (this.activeTurnByMessage.get(session.messageId)?.turnId ?? null)
      : null;

    let resolveDelegationSettled = () => {};
    const settledPromise = new Promise<void>((resolve) => {
      resolveDelegationSettled = resolve;
    });
    const activeDelegation: ActiveDelegation = {
      delegationId,
      delegationTurnId,
      parentTurnId,
      targetBotId: targetBot.id,
      handle: null,
      cancelled: false,
      settledPromise,
      resolveSettled: resolveDelegationSettled,
    };
    this.activeDelegations.set(delegationId, activeDelegation);

    const allBots = await this.options.storage.repos.bots.list(session.workspaceId);
    const cwd = ws?.rootPath
      ? path.join(ws.rootPath, 'bots', targetBot.slug)
      : process.cwd();
    const isolationPolicy = await this.buildIsolationPolicy(ws, session.workspaceId, targetBot);
    const isolator =
      this.explicitIsolator ??
      createExecutionIsolator(
        Boolean(ws?.isolationGlobalEnabled && targetBot.isolationEnabled),
      );
    const promptCtx = await this.buildPromptContext(session.workspaceId, targetBot);
    const systemPromptText = composeSystemPrompt({
      workspace: ws,
      bot: targetBot,
      peerBots: allBots,
      enabledSkills: promptCtx.enabledSkills,
      workspaceRules: promptCtx.workspaceRules,
      botRules: promptCtx.botRules,
    });

    const delegationHarnessToken = this.options.harnessMcp?.issueToken({
      workspaceId: session.workspaceId,
      botId: targetBot.id,
      botSlug: targetBot.slug,
      conversationId: session.conversationId,
      messageId: session.messageId,
      traceId,
      hopCount: nextHopCount,
    });

    const [mcpServers, providerEnv] = await Promise.all([
      this.buildEffectiveMcpServers(
        session.workspaceId,
        targetBot,
        profile,
        delegationHarnessToken,
      ),
      this.resolveProviderEnv(session.workspaceId, profile),
    ]);

    let outputText = '';
    let handle: AcpSessionHandle | null = null;
    try {
      this.options.wsHub.broadcast(session.workspaceId, 'bot.status_changed', {
        botId: targetBot.id,
        conversationId: session.conversationId,
        status: 'thinking',
      });

      handle = await driver.spawnSession({
        profile,
        botId: targetBot.id,
        cwd,
        mcpServers,
        systemPrompt: systemPromptText
          ? {
              mode: 'append',
              text: systemPromptText,
            }
          : undefined,
        isolator,
        isolationPolicy,
        env: providerEnv,
        onEvent: (event) => {
          if (activeDelegation.cancelled) return;
          if (event.type === 'message.delta' && event.delta) {
            outputText += this.redactText(event.delta);
          } else if (event.type === 'tool.started' && event.callId && event.name) {
            delegationToolCalls.push({
              callId: event.callId,
              name: event.name,
              status: 'running',
            });
            void emitParentDelegationBlock('running');
          } else if (event.type === 'tool.completed' && event.callId && event.status) {
            const existing = delegationToolCalls.find((t) => t.callId === event.callId);
            if (existing) {
              existing.status = event.status;
              if (event.output !== undefined) {
                existing.output = this.redactText(event.output).slice(0, 240);
              }
              void emitParentDelegationBlock('running');
            }
          }
        },
        onPermissionRequest: async (request) => {
          const payload: Record<string, unknown> = { ...request.payload };
          if (
            request.category === 'file_write' &&
            typeof payload.outsideWorkspace !== 'boolean'
          ) {
            const { path: targetPath } = extractApprovalFields(
              request.category,
              payload,
              request.title,
            );
            if (isolationPolicy && targetPath) {
              try {
                const access = checkPathAccess(targetPath, 'write', isolationPolicy);
                payload.outsideWorkspace = !access.allowed;
              } catch {
                payload.outsideWorkspace = true;
              }
            }
          }
          const hookGate = await this.evaluateBeforeToolHook({
            workspaceId: session.workspaceId,
            conversationId: session.conversationId,
            bot: targetBot,
            category: request.category,
            title: request.title,
            payload,
          });
          if (hookGate.action === 'deny') {
            return { decision: 'deny' };
          }
          const decision = await this.options.approvalGate.requestPermission({
            workspaceId: session.workspaceId,
            bot: targetBot,
            conversationId: session.conversationId,
            messageId: session.messageId,
            turnId: delegationTurnId,
            category: request.category,
            title: request.title,
            payload,
            forceAsk: hookGate.action === 'escalate',
          });
          return { decision };
        },
      });
      activeDelegation.handle = handle;

      if (activeDelegation.cancelled) {
        throw new Error('Delegation cancelled');
      }

      await handle.prompt(
        `Delegated subtask from @${session.botSlug} (id: ${delegationContextId}):\n\n${task}`,
        delegationTurnId,
      );

      if (activeDelegation.cancelled) {
        throw new Error('Delegation cancelled');
      }

      const summary = outputText.trim() || '(Delegated Bot returned no text output)';
      await emitParentDelegationBlock('completed', summary);
      this.activeDelegations.delete(delegationId);
      this.broadcastBotIdleIfUnbusy(
        session.workspaceId,
        targetBot.id,
        session.conversationId,
      );

      return {
        status: 'completed',
        delegationId,
        targetBotId: targetBot.id,
        targetBotSlug: targetBot.slug,
        summary,
        traceId,
        hopCount: nextHopCount,
      };
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      await emitParentDelegationBlock('failed', `Error: ${errorMessage}`);
      this.activeDelegations.delete(delegationId);
      if (activeDelegation.cancelled) {
        this.broadcastBotIdleIfUnbusy(
          session.workspaceId,
          targetBot.id,
          session.conversationId,
        );
      } else {
        this.options.wsHub.broadcast(session.workspaceId, 'bot.status_changed', {
          botId: targetBot.id,
          conversationId: session.conversationId,
          status: 'error',
        });
      }
      return {
        status: 'failed',
        delegationId,
        targetBotId: targetBot.id,
        targetBotSlug: targetBot.slug,
        error: errorMessage,
        traceId,
        hopCount: nextHopCount,
      };
    } finally {
      this.activeDelegations.delete(delegationId);
      if (delegationHarnessToken) {
        this.options.harnessMcp?.revokeToken(delegationHarnessToken);
      }
      if (handle) {
        try {
          await handle.close();
        } catch {
          // Ignore close errors
        }
      }
      activeDelegation.resolveSettled();
    }
  }

  private buildHarnessMcpServers(token: string | undefined): McpServerConfig[] {
    if (!token || !this.daemonBaseUrl) {
      return [];
    }
    return [
      {
        id: 'singularity-harness',
        name: 'singularity-harness',
        transport: 'http',
        url: `${this.daemonBaseUrl}/internal/mcp/harness`,
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
    ];
  }

  private revokeHarnessToken(sessionKey: string): void {
    const token = this.harnessTokensBySession.get(sessionKey);
    if (token) {
      this.harnessTokensBySession.delete(sessionKey);
      this.options.harnessMcp?.revokeToken(token);
    }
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
      triggeringUserMessageId,
      handoffReason,
    } = job;

    const ws = await this.resolveWorkspace(workspaceId);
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
          // Best-effort intermediate checkpoint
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

    activeTurn.applyLiveBlock = (block: MessageBlock) => {
      if (block.kind === 'delegation') {
        const idx = mutableMessage.blocks.findIndex(
          (b) => b.kind === 'delegation' && b.delegationId === block.delegationId,
        );
        if (idx >= 0) {
          mutableMessage.blocks[idx] = block;
        } else {
          mutableMessage.blocks.push(block);
        }
      } else {
        mutableMessage.blocks.push(block);
      }
      mutableMessage = {
        ...mutableMessage,
        updatedAt: new Date().toISOString(),
      };
      this.options.wsHub.broadcast(workspaceId, 'turn.block', {
        conversationId: conversation.id,
        messageId: mutableMessage.id,
        turnId: activeTurn.turnId,
        block: { ...block },
      });
      enqueueCheckpoint({
        ...mutableMessage,
        blocks: mutableMessage.blocks.map((b) => ({ ...b })),
      });
    };

    const handleEvent = (event: AcpTurnEvent): void => {
      if (activeTurn.cancelled) return;

      if (event.type === 'message.delta' && event.delta) {
        const safeDelta = this.redactText(event.delta);
        mutableMessage = {
          ...mutableMessage,
          contentMd: mutableMessage.contentMd + safeDelta,
          updatedAt: new Date().toISOString(),
        };
        this.options.wsHub.broadcast(workspaceId, 'turn.delta', {
          conversationId: conversation.id,
          messageId: mutableMessage.id,
          turnId: activeTurn.turnId,
          delta: safeDelta,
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
        enqueueCheckpoint({
          ...mutableMessage,
          blocks: mutableMessage.blocks.map((b) => ({ ...b })),
        });
        if (event.type === 'tool.completed' && this.options.pluginManager) {
          const toolName =
            blockSnapshot.kind === 'tool_call' ? blockSnapshot.name : event.callId;
          void this.options.pluginManager
            .runHooks(
              workspaceId,
              'after_tool',
              {
                workspaceId,
                conversationId: conversation.id,
                botId: bot.id,
                botSlug: bot.slug,
                turnId: activeTurn.turnId,
                callId: event.callId,
                toolName,
                status: event.status,
                durationMs: event.durationMs,
              },
              { target: toolName },
            )
            .catch(() => undefined);
        }
        return;
      }

      if (event.type === 'turn.completed') {
        driverTerminal = { kind: 'completed' };
      } else if (event.type === 'turn.interrupted') {
        driverTerminal = { kind: 'interrupted', reason: event.reason };
      } else if (event.type === 'turn.failed') {
        driverTerminal = { kind: 'failed', error: this.redactText(event.error) };
      }
    };

    let slotReleased = false;
    const releaseSessionSlot = (): void => {
      if (slotReleased) return;
      slotReleased = true;
      this.sessionPool.markIdle(sessionKey);
      this.activeTurns.delete(activeTurn.turnId);
      this.activeTurnByMessage.delete(activeTurn.messageId);
      if (this.activeTurnBySession.get(sessionKey)?.turnId === activeTurn.turnId) {
        this.activeTurnBySession.delete(sessionKey);
      }
      activeTurn.resolveSettled();
    };

    let completedForMentions: Message | null = null;

    try {
      const { handle, handoffFromProfileId, handoffPromptPrefix } =
        await this.acquireSessionForTurn({
          sessionKey,
          workspace: ws,
          workspaceId,
          conversation,
          bot,
          profile,
          driver,
          contextType,
          contextId: conversation.id,
          messageId: mutableMessage.id,
          traceId: activeTurn.traceId,
          hopCount: activeTurn.hopCount,
          excludeMessageIds: [
            mutableMessage.id,
            ...(triggeringUserMessageId ? [triggeringUserMessageId] : []),
          ],
          handoffReason,
          forceFreshSession: job.forceFreshSession,
          routineTriggerPayload: job.routineContext?.routineTriggerPayload,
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
            const hookGate = await this.evaluateBeforeToolHook({
              workspaceId,
              conversationId: conversation.id,
              bot,
              category: request.category,
              title: request.title,
              payload,
            });
            if (hookGate.action === 'deny') {
              return { decision: 'deny' };
            }
            const decision = await this.options.approvalGate.requestPermission({
              workspaceId,
              bot,
              conversationId: conversation.id,
              messageId: mutableMessage.id,
              routineRunId: job.routineContext?.routineRunId ?? null,
              turnId: activeTurn.turnId,
              category: request.category,
              title: request.title,
              payload,
              forceAsk: hookGate.action === 'escalate',
              unattendedApprovalMode: job.routineContext?.unattendedApprovalMode,
              approvalTimeoutMs: job.routineContext?.approvalTimeoutMs,
              scopedAllowlist: job.routineContext?.scopedAllowlist,
              onWaitStateChange: job.routineContext?.onApprovalWaitChange,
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

      let effectivePrompt = handoffPromptPrefix
        ? `${handoffPromptPrefix}\n\n${promptText}`
        : promptText;

      if (this.options.pluginManager) {
        const beforeTurn = await this.options.pluginManager.runHooks(
          workspaceId,
          'before_turn',
          {
            workspaceId,
            conversationId: conversation.id,
            botId: bot.id,
            botSlug: bot.slug,
            turnId: activeTurn.turnId,
            prompt: effectivePrompt,
          },
          { target: bot.slug },
        );
        if (beforeTurn.decision.action === 'deny') {
          await flushAndStopCheckpoints();
          await this.finalizeFailed(
            activeTurn,
            mutableMessage,
            beforeTurn.decision.reason ?? 'Turn blocked by before_turn hook',
            sessionKey,
          );
          return;
        }
        if (beforeTurn.decision.action === 'modify' && beforeTurn.decision.patch) {
          const patch = beforeTurn.decision.patch;
          if (typeof patch.prompt === 'string') {
            effectivePrompt = patch.prompt;
          }
          const note =
            typeof patch.note === 'string'
              ? patch.note
              : typeof patch.injectedNote === 'string'
                ? patch.injectedNote
                : undefined;
          if (note) {
            effectivePrompt = `[Context Note]: ${note}\n\n${effectivePrompt}`;
          }
        }
      }

      await handle.prompt(effectivePrompt, activeTurn.turnId);
      await flushAndStopCheckpoints();

      const terminal = driverTerminal as DriverTerminalState;
      if (activeTurn.cancelled || terminal?.kind === 'interrupted') {
        await this.finalizeInterrupted(
          activeTurn,
          mutableMessage,
          terminal?.kind === 'interrupted' ? terminal.reason : undefined,
        );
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
      completedForMentions = completed;
      releaseSessionSlot();
      this.options.wsHub.broadcast(workspaceId, 'turn.completed', {
        conversationId: conversation.id,
        messageId: completed.id,
        turnId: activeTurn.turnId,
        message: completed,
      });
      this.broadcastBotIdleIfUnbusy(workspaceId, bot.id, conversation.id);
      if (this.options.pluginManager) {
        void this.options.pluginManager
          .runHooks(
            workspaceId,
            'after_turn',
            {
              workspaceId,
              conversationId: conversation.id,
              botId: bot.id,
              botSlug: bot.slug,
              turnId: activeTurn.turnId,
              messageId: completed.id,
              status: completed.status,
              contentLength: completed.contentMd.length,
            },
            { target: bot.slug },
          )
          .catch(() => undefined);
        void this.options.pluginManager
          .runHooks(
            workspaceId,
            'on_message',
            {
              workspaceId,
              conversationId: conversation.id,
              messageId: completed.id,
              actor: completed.actor,
              contentMd: completed.contentMd,
            },
            { target: conversation.title },
          )
          .catch(() => undefined);
      }
    } catch (err) {
      await flushAndStopCheckpoints();

      if (activeTurn.cancelled) {
        await this.finalizeInterrupted(activeTurn, mutableMessage, 'cancelled');
        return;
      }

      const errorMessage = err instanceof Error ? err.message : String(err);
      const isUnexpectedProcessCrash =
        errorMessage.includes('ACP process exited unexpectedly') ||
        errorMessage.includes('broken pipe') ||
        errorMessage.includes('EPIPE');
      if (isUnexpectedProcessCrash) {
        this.revokeHarnessToken(sessionKey);
        this.sessionSpawnEpoch.delete(sessionKey);
        await this.sessionPool.evict(sessionKey);
        await this.finalizeInterrupted(
          activeTurn,
          mutableMessage,
          this.redactText(errorMessage),
        );
        return;
      }

      await this.finalizeFailed(activeTurn, mutableMessage, errorMessage, sessionKey);
    } finally {
      await flushAndStopCheckpoints();
      releaseSessionSlot();

      const queue = this.queuedTurnsBySession.get(sessionKey);
      const nextJob = queue?.shift();
      if (queue && queue.length === 0) {
        this.queuedTurnsBySession.delete(sessionKey);
      }
      if (nextJob && !nextJob.activeTurn.cancelled) {
        this.activeTurnBySession.set(sessionKey, nextJob.activeTurn);
        void this.executeTurn(nextJob);
      }

      if (completedForMentions && !job.suppressAutoMentions) {
        void this.handlePostTurnMentions(ws, conversation, bot, completedForMentions);
      }
    }
  }

  private async finalizeInterrupted(
    activeTurn: ActiveTurn,
    mutableMessage: Message,
    reason?: string,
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
      ...(reason ? { reason } : {}),
    });
    this.broadcastBotIdleIfUnbusy(
      activeTurn.workspaceId,
      activeTurn.botId,
      activeTurn.conversationId,
    );
  }

  private async finalizeFailed(
    activeTurn: ActiveTurn,
    mutableMessage: Message,
    errorMessage: string,
    sessionKey: string,
  ): Promise<void> {
    this.revokeHarnessToken(sessionKey);
    this.sessionSpawnEpoch.delete(sessionKey);
    await this.sessionPool.evict(sessionKey);

    const safeErrorMessage = this.redactText(errorMessage);
    const suffix = `Error: ${safeErrorMessage}`;
    const persistedContent = mutableMessage.contentMd.endsWith(suffix)
      ? mutableMessage.contentMd
      : mutableMessage.contentMd
        ? `${mutableMessage.contentMd}\n\n${suffix}`
        : suffix;

    const failed: Message = {
      ...mutableMessage,
      status: 'failed',
      contentMd: persistedContent,
      updatedAt: new Date().toISOString(),
    };
    await this.options.storage.repos.messages.upsert(failed);

    this.options.wsHub.broadcast(activeTurn.workspaceId, 'turn.failed', {
      conversationId: activeTurn.conversationId,
      messageId: failed.id,
      turnId: activeTurn.turnId,
      error: safeErrorMessage,
    });
    this.options.wsHub.broadcast(activeTurn.workspaceId, 'bot.status_changed', {
      botId: activeTurn.botId,
      conversationId: activeTurn.conversationId,
      status: 'error',
    });
  }

  private async acquireSessionForTurn(params: {
    sessionKey: string;
    workspace: Workspace | null;
    workspaceId: string;
    conversation: Conversation;
    bot: Bot;
    profile: ProviderProfile;
    driver: ProviderDriver;
    contextType: SessionContextType;
    contextId: string;
    messageId: string;
    traceId: string | null;
    hopCount: number;
    excludeMessageIds: string[];
    handoffReason?: 'provider_switch' | 'rehydrate' | 'resume';
    forceFreshSession?: boolean;
    routineTriggerPayload?: unknown;
    onEvent: (event: AcpTurnEvent) => void;
    onPermissionRequest: (
      request: PermissionRequest,
    ) => Promise<PermissionResolution>;
  }): Promise<{
    handle: AcpSessionHandle;
    handoffFromProfileId?: string | null;
    handoffPromptPrefix?: string;
  }> {
    const requiredEpoch = this.getRequiredEpoch(params.bot.id);
    if (
      this.sessionPool.get(params.sessionKey) &&
      (params.forceFreshSession ||
        this.sessionSpawnEpoch.get(params.sessionKey) !== requiredEpoch)
    ) {
      this.revokeHarnessToken(params.sessionKey);
      this.sessionSpawnEpoch.delete(params.sessionKey);
      await this.sessionPool.evict(params.sessionKey);
    }

    const existingPointer = await this.options.storage.repos.sessions.getByKey(
      params.workspaceId,
      params.bot.id,
      params.contextType,
      params.contextId,
    );
    const acquirePointer =
      params.forceFreshSession && existingPointer
        ? { ...existingPointer, acpSessionId: null }
        : existingPointer;

    const allBots = await this.options.storage.repos.bots.list(params.workspaceId);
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
    const [promptCtx, effectiveMcpServers, providerEnv] = await Promise.all([
      this.buildPromptContext(params.workspaceId, params.bot),
      this.buildEffectiveMcpServers(params.workspaceId, params.bot, params.profile),
      this.resolveProviderEnv(params.workspaceId, params.profile),
    ]);
    const systemPromptText = composeSystemPrompt({
      workspace: params.workspace,
      bot: params.bot,
      conversation: params.conversation,
      peerBots: allBots,
      enabledSkills: promptCtx.enabledSkills,
      workspaceRules: promptCtx.workspaceRules,
      botRules: promptCtx.botRules,
      routineTriggerPayload: params.routineTriggerPayload,
    });

    const acquireResult = await this.sessionPool.acquire({
      workspaceId: params.workspaceId,
      botId: params.bot.id,
      contextType: params.contextType,
      contextId: params.contextId,
      profile: params.profile,
      driver: params.driver,
      existingPointer: acquirePointer,
      onEvent: params.onEvent,
      onPermissionRequest: params.onPermissionRequest,
      buildSpawnParams: (sinks): SpawnSessionParams => {
        this.revokeHarnessToken(params.sessionKey);
        const token = this.options.harnessMcp?.issueToken({
          workspaceId: params.workspaceId,
          botId: params.bot.id,
          botSlug: params.bot.slug,
          conversationId: params.conversation.id,
          messageId: params.messageId,
          traceId: params.traceId,
          hopCount: params.hopCount,
        });
        if (token) {
          this.harnessTokensBySession.set(params.sessionKey, token);
        }

        return {
          profile: params.profile,
          botId: params.bot.id,
          cwd,
          mcpServers: [
            ...this.buildHarnessMcpServers(token),
            ...effectiveMcpServers,
          ],
          systemPrompt: systemPromptText
            ? {
                mode: 'append',
                text: systemPromptText,
              }
            : undefined,
          isolator,
          isolationPolicy,
          env: providerEnv,
          onEvent: sinks.onEvent,
          onPermissionRequest: sinks.onPermissionRequest,
        };
      },
    });

    this.sessionPool.markBusy(params.sessionKey);
    if (!acquireResult.reused) {
      this.sessionSpawnEpoch.set(params.sessionKey, requiredEpoch);
      // Persist newly negotiated driver capabilities (e.g. supportsLoadSession)
      if (
        acquireResult.handle.capabilities &&
        acquireResult.handle.capabilities.supportsLoadSession !==
          params.profile.capabilities.supportsLoadSession
      ) {
        void this.options.storage.repos.providerProfiles
          .upsert({
            ...params.profile,
            capabilities: {
              ...params.profile.capabilities,
              ...acquireResult.handle.capabilities,
            },
            updatedAt: new Date().toISOString(),
          })
          .catch(() => {});
      }
    }

    // Update live harness turn context for warm reused sessions too
    const existingToken = this.harnessTokensBySession.get(params.sessionKey);
    if (existingToken) {
      this.options.harnessMcp?.updateTurnContext(existingToken, {
        conversationId: params.conversation.id,
        messageId: params.messageId,
        traceId: params.traceId,
        hopCount: params.hopCount,
      });
    }

    const now = new Date().toISOString();
    const pointer: SessionPointer = {
      id: existingPointer?.id ?? `sess_${crypto.randomUUID()}`,
      workspaceId: params.workspaceId,
      botId: params.bot.id,
      contextType: params.contextType,
      contextId: params.contextId,
      providerProfileId: params.profile.id,
      acpSessionId: acquireResult.handle.acpSessionId,
      state: 'warm',
      lastActiveAt: now,
      createdAt: existingPointer?.createdAt ?? now,
    };
    await this.options.storage.repos.sessions.upsert(pointer);

    let handoffPromptPrefix: string | undefined;
    if (acquireResult.needsHandoffContext) {
      const fromProfileName =
        acquireResult.handoffFromProfileName ??
        (acquireResult.handoffFromProfileId
          ? (
              await this.options.storage.repos.providerProfiles.getById(
                acquireResult.handoffFromProfileId,
              )
            )?.name ?? null
          : null);

      handoffPromptPrefix = await this.buildHandoffPrefix({
        workspace: params.workspace,
        conversation: params.conversation,
        bot: params.bot,
        fromProviderProfileName: fromProfileName,
        toProviderProfileName: params.profile.name,
        reason:
          params.handoffReason ??
          (acquireResult.handoffFromProfileId ? 'provider_switch' : 'rehydrate'),
        excludeMessageIds: params.excludeMessageIds,
        allBots,
      });
    }

    return {
      handle: acquireResult.handle,
      handoffFromProfileId: acquireResult.handoffFromProfileId,
      handoffPromptPrefix,
    };
  }

  private async buildHandoffPrefix(params: {
    workspace: Workspace | null;
    conversation: Conversation;
    bot: Bot;
    fromProviderProfileName: string | null;
    toProviderProfileName: string;
    reason: 'provider_switch' | 'rehydrate' | 'resume';
    excludeMessageIds: string[];
    allBots: Bot[];
  }): Promise<string | undefined> {
    const history = await this.options.storage.repos.messages.listByConversation(
      params.conversation.id,
      { limit: 200 },
    );

    const botSlugById: Record<string, string> = {};
    for (const b of params.allBots) {
      botSlugById[b.id] = b.slug;
    }

    const excludeSet = new Set(params.excludeMessageIds);
    const eligible = history.filter(
      (m) =>
        !excludeSet.has(m.id) &&
        (m.contentMd.trim().length > 0 || m.blocks.length > 0),
    );
    if (eligible.length === 0) return undefined;

    let archiveFilePath: string | undefined;
    if (
      eligible.length > DEFAULT_HANDOFF_MAX_MESSAGES &&
      params.workspace?.rootPath
    ) {
      const relArchive = `bots/${params.bot.slug}/memory/handoff-${params.conversation.id}.md`;
      const absArchive = path.join(params.workspace.rootPath, relArchive);
      const policy = await this.buildIsolationPolicy(
        params.workspace,
        params.conversation.workspaceId,
        params.bot,
      );
      const writeCheck = policy
        ? checkPathAccess(absArchive, 'write', policy, params.workspace.rootPath)
        : { allowed: true, resolvedPath: absArchive };
      if (writeCheck.allowed) {
        try {
          await fs.mkdir(path.dirname(writeCheck.resolvedPath), { recursive: true });
          await fs.writeFile(
            writeCheck.resolvedPath,
            formatArchivedTranscript(params.conversation.title, eligible, botSlugById),
            'utf8',
          );
          archiveFilePath = relArchive;
        } catch {
          // Best-effort transcript archive
        }
      }
    }

    const pack = buildHandoffContextPack({
      botSlug: params.bot.slug,
      botName: params.bot.name,
      conversationKind: params.conversation.kind,
      conversationTitle: params.conversation.title,
      conversationTopic: params.conversation.topic,
      fromProviderProfileName: params.fromProviderProfileName,
      toProviderProfileName: params.toProviderProfileName,
      reason: params.reason,
      messages: eligible,
      botSlugById,
      archiveFilePath,
      maxMessages: DEFAULT_HANDOFF_MAX_MESSAGES,
      maxChars: DEFAULT_HANDOFF_MAX_CHARS,
    });

    return pack?.promptPrefix;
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

  private redactText(text: string): string {
    return this.options.pluginManager ? this.options.pluginManager.redactText(text) : text;
  }

  private redactUnknown<T>(value: T): T {
    return this.options.pluginManager ? this.options.pluginManager.redactUnknown(value) : value;
  }

  private async buildPromptContext(
    workspaceId: string,
    bot: Bot,
  ): Promise<{
    enabledSkills: SkillContextSummary[];
    workspaceRules: string | null;
    botRules: string | null;
  }> {
    if (!this.options.pluginManager) {
      return { enabledSkills: [], workspaceRules: null, botRules: null };
    }
    const [skills, wsRules, botRules] = await Promise.all([
      this.options.pluginManager.listSkills(workspaceId, { botId: bot.id }),
      this.options.pluginManager.getRules(workspaceId),
      this.options.pluginManager.getRules(workspaceId, { botId: bot.id }),
    ]);
    return {
      enabledSkills: skills
        .filter((s) => s.enabled)
        .map((s) => ({ name: s.name, description: s.description, path: s.path })),
      workspaceRules: wsRules?.exists ? wsRules.content : null,
      botRules: botRules?.exists ? botRules.content : null,
    };
  }

  private async buildEffectiveMcpServers(
    workspaceId: string,
    bot: Bot,
    profile: ProviderProfile,
    harnessToken?: string,
  ): Promise<McpServerConfig[]> {
    const harnessServers = harnessToken ? this.buildHarnessMcpServers(harnessToken) : [];
    if (!this.options.pluginManager) {
      return harnessServers;
    }
    const resolved = await this.options.pluginManager.resolveMcpServersForBot(
      workspaceId,
      bot,
      profile.capabilities.supportsMcpHttp,
    );
    return [...harnessServers, ...resolved];
  }

  private async resolveProviderEnv(
    workspaceId: string,
    profile: ProviderProfile,
  ): Promise<Record<string, string>> {
    if (!this.options.pluginManager) {
      return {};
    }
    return this.options.pluginManager.resolveProviderProfileEnv(workspaceId, profile);
  }

  private async evaluateBeforeToolHook(params: {
    workspaceId: string;
    conversationId: string;
    bot: Bot;
    category: PermissionRequest['category'];
    title: string;
    payload: Record<string, unknown>;
  }): Promise<{ action: 'allow' | 'deny' | 'escalate'; reason?: string }> {
    if (!this.options.pluginManager) {
      return { action: 'allow' };
    }
    const extracted = extractApprovalFields(params.category, params.payload, params.title);
    const target = extracted.toolName ?? extracted.command ?? extracted.targetText ?? params.title;
    const outcome = await this.options.pluginManager.runHooks(
      params.workspaceId,
      'before_tool',
      {
        workspaceId: params.workspaceId,
        conversationId: params.conversationId,
        botId: params.bot.id,
        botSlug: params.bot.slug,
        category: params.category,
        title: params.title,
        payload: params.payload,
      },
      { target },
    );

    if (outcome.decision.action === 'deny') {
      await this.options.storage.repos.auditLogs.append({
        id: `audit_${crypto.randomUUID()}`,
        workspaceId: params.workspaceId,
        actor: { kind: 'bot', id: params.bot.id, displayName: params.bot.name },
        action: 'hook.before_tool.denied',
        targetType: 'tool',
        targetId: target || params.title,
        detail: { reason: outcome.decision.reason ?? null },
        createdAt: new Date().toISOString(),
      });
      return { action: 'deny', reason: outcome.decision.reason };
    }
    if (outcome.decision.action === 'escalate') {
      return { action: 'escalate', reason: outcome.decision.reason };
    }
    return { action: 'allow' };
  }

  private applyBlockEvent(
    blocks: MessageBlock[],
    event: AcpTurnEvent,
  ): MessageBlock | null {
    if (event.type === 'thought.delta' && event.delta) {
      const safeDelta = this.redactText(event.delta);
      const last = blocks[blocks.length - 1];
      if (last && last.kind === 'thought') {
        last.text += safeDelta;
        return { ...last };
      }
      const block: MessageBlock = { kind: 'thought', text: safeDelta };
      blocks.push(block);
      return { ...block };
    }

    if (event.type === 'plan.updated' && event.steps) {
      const existingIdx = blocks.findIndex((b) => b.kind === 'plan');
      const block: MessageBlock = {
        kind: 'plan',
        steps: event.steps.map((s) => ({ ...s, title: this.redactText(s.title) })),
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
        input: this.redactUnknown(event.input),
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
        existing.output = (existing.output ?? '') + this.redactText(event.output);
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
        if (event.output !== undefined) existing.output = this.redactText(event.output);
        if (event.durationMs !== undefined) existing.durationMs = event.durationMs;
        return { ...existing };
      }
      return null;
    }

    if (event.type === 'diff.proposed' && event.path && event.unifiedDiff) {
      const block: MessageBlock = {
        kind: 'diff',
        path: event.path,
        unifiedDiff: this.redactText(event.unifiedDiff),
      };
      blocks.push(block);
      return { ...block };
    }

    return null;
  }
}
