import type {
  Bot,
  BotCyclePausedState,
  ContinueBotCycleResponse,
  Conversation,
  ConversationChecklistUpdatedPayload,
  ConversationMember,
  DismissBotCycleResponse,
  Message,
  QueuedTurnSummary,
  RotateConversationSessionInput,
  RotateConversationSessionResponse,
  SendMessageInput,
  TraceHopLimitReachedPayload,
  UpdateConversationInput,
  WsEventEnvelope,
} from '@singularity/contracts';
import { DaemonApiError, daemonClient } from '../api/client';
import type { BotRuntimeStatus } from '../api/types';
import {
  applyConversationChecklistUpdate,
  applyConversationWsEvent,
  mergeInitialMessageInMap,
  mergeResumedMessageInMap,
  upsertMessageInMap,
  type ActiveTurnInfo,
} from './conversation-events';

class ConversationsStore {
  conversations = $state<Conversation[]>([]);
  membersByConversation = $state<Record<string, ConversationMember[]>>({});
  messagesByConversation = $state<Record<string, Message[]>>({});
  nextCursorByConversation = $state<Record<string, string | null>>({});
  loadingByConversation = $state<Record<string, boolean>>({});
  loadingOlderByConversation = $state<Record<string, boolean>>({});
  botStatuses = $state<Record<string, BotRuntimeStatus>>({});
  activeTurnByConversation = $state<Record<string, ActiveTurnInfo | undefined>>({});
  activeTurnsByConversation = $state<Record<string, ActiveTurnInfo[]>>({});
  queuedTurnsByConversation = $state<Record<string, QueuedTurnSummary[]>>({});
  pausedTracesByConversation = $state<Record<string, TraceHopLimitReachedPayload[]>>({});
  pausedBotCyclesByConversation = $state<Record<string, BotCyclePausedState[]>>({});
  interruptionReasonByMessage = $state<Record<string, string | undefined>>({});

  channels = $derived(
    this.conversations.filter((c) => c.kind === 'channel' && !c.archivedAt),
  );
  directChats = $derived(
    this.conversations.filter((c) => c.kind === 'direct_chat' && !c.archivedAt),
  );
  threads = $derived(
    this.conversations.filter((c) => c.kind === 'thread' && !c.archivedAt),
  );

  async hydrate(): Promise<void> {
    this.conversations = await daemonClient.listConversations();
  }

  findById(id: string | null): Conversation | undefined {
    if (!id) return undefined;
    return this.conversations.find((c) => c.id === id);
  }

  findDirectChatForBot(botId: string): Conversation | undefined {
    return this.conversations.find(
      (c) => c.kind === 'direct_chat' && c.defaultResponderBotId === botId && !c.archivedAt,
    );
  }

  findThreadForMessage(
    parentConversationId: string,
    parentMessageId: string,
  ): Conversation | undefined {
    return this.conversations.find(
      (c) =>
        c.kind === 'thread' &&
        c.parentConversationId === parentConversationId &&
        c.parentMessageId === parentMessageId &&
        !c.archivedAt,
    );
  }

  threadsForConversation(parentConversationId: string): Conversation[] {
    return this.conversations.filter(
      (c) =>
        c.kind === 'thread' &&
        c.parentConversationId === parentConversationId &&
        !c.archivedAt,
    );
  }

  getActiveTurns(conversationId: string): ActiveTurnInfo[] {
    const list = this.activeTurnsByConversation[conversationId];
    if (list && list.length > 0) return list;
    const single = this.activeTurnByConversation[conversationId];
    return single ? [single] : [];
  }

  getQueuedTurns(conversationId: string): QueuedTurnSummary[] {
    return this.queuedTurnsByConversation[conversationId] ?? [];
  }

  getPausedTraces(conversationId: string): TraceHopLimitReachedPayload[] {
    return this.pausedTracesByConversation[conversationId] ?? [];
  }

  getPausedBotCycles(conversationId: string): BotCyclePausedState[] {
    return this.pausedBotCyclesByConversation[conversationId] ?? [];
  }

  async openDirectChatForBot(bot: Bot): Promise<Conversation> {
    let conv = this.findDirectChatForBot(bot.id);
    if (!conv) {
      conv = await daemonClient.createConversation({
        kind: 'direct_chat',
        title: bot.name,
        botId: bot.id,
      });
      if (!this.conversations.some((c) => c.id === conv!.id)) {
        this.conversations = [conv, ...this.conversations];
      }
    }
    await Promise.all([this.loadQueue(conv.id), this.loadBotCycles(conv.id)]);
    await this.loadMessages(conv.id);
    return conv;
  }

  async openConversation(conversationId: string): Promise<void> {
    await Promise.all([
      this.loadMembers(conversationId),
      this.loadQueue(conversationId),
      this.loadBotCycles(conversationId),
    ]);
    await this.loadMessages(conversationId);
  }

  async createChannel(input: {
    title: string;
    topic?: string;
    memberBotIds: string[];
    defaultResponderBotId?: string | null;
  }): Promise<Conversation> {
    const conv = await daemonClient.createConversation({
      kind: 'channel',
      title: input.title,
      topic: input.topic ?? '',
      memberBotIds: input.memberBotIds,
      defaultResponderBotId: input.defaultResponderBotId ?? null,
    });
    if (!this.conversations.some((c) => c.id === conv.id)) {
      this.conversations = [...this.conversations, conv];
    }
    await this.loadMembers(conv.id);
    return conv;
  }

  async deleteChannel(id: string): Promise<Set<string>> {
    const { conversationIds } = await daemonClient.deleteChannel(id);
    const deleted = new Set(conversationIds);
    this.conversations = this.conversations.filter((conversation) => !deleted.has(conversation.id));
    for (const id of deleted) {
      for (const cache of [
        this.membersByConversation,
        this.messagesByConversation,
        this.nextCursorByConversation,
        this.activeTurnByConversation,
        this.activeTurnsByConversation,
        this.queuedTurnsByConversation,
        this.pausedTracesByConversation,
        this.pausedBotCyclesByConversation,
      ]) {
        delete cache[id];
      }
    }
    return deleted;
  }

  async updateConversation(
    id: string,
    patch: UpdateConversationInput,
  ): Promise<Conversation> {
    const updated = await daemonClient.updateConversation(id, patch);
    this.conversations = this.conversations.map((c) =>
      c.id === id ? { ...updated, checklist: c.checklist ?? null } : c,
    );
    if (patch.memberBotIds !== undefined || patch.defaultResponderBotId !== undefined) {
      await this.loadMembers(id);
    }
    return updated;
  }

  private modelSelectionGeneration: Record<string, number> = {};

  /**
   * Persist the composer's model and effort for a conversation.
   * Applies locally first so the picker doesn't snap back while the daemon saves.
   */
  async setModelSelection(
    conversationId: string,
    selection: {
      providerProfileId: string;
      modelId: string | null;
      reasoningLevel: string | null;
    },
  ): Promise<Conversation> {
    const patch: UpdateConversationInput = {
      selectedProviderProfileId: selection.providerProfileId.trim() || null,
      selectedModelId: selection.modelId?.trim() || null,
      selectedReasoningLevel: selection.reasoningLevel?.trim() || null,
    };
    const generation = (this.modelSelectionGeneration[conversationId] ?? 0) + 1;
    this.modelSelectionGeneration[conversationId] = generation;
    this.conversations = this.conversations.map((c) =>
      c.id === conversationId ? { ...c, ...patch } : c,
    );
    const updated = await daemonClient.updateConversation(conversationId, patch);
    if (this.modelSelectionGeneration[conversationId] !== generation) {
      return updated;
    }
    this.conversations = this.conversations.map((c) =>
      c.id === conversationId ? { ...updated, checklist: c.checklist ?? null } : c,
    );
    return updated;
  }

  async openOrCreateThread(
    parentConversation: Conversation,
    parentMessage?: Message,
  ): Promise<Conversation> {
    let existing = parentMessage
      ? this.findThreadForMessage(parentConversation.id, parentMessage.id)
      : undefined;

    if (!existing) {
      const excerpt = parentMessage
        ? parentMessage.contentMd.replace(/\s+/g, ' ').trim().slice(0, 60)
        : '';
      const created = await daemonClient.createConversation({
        kind: 'thread',
        title: excerpt || `Thread in ${parentConversation.title}`,
        parentConversationId: parentConversation.id,
        parentMessageId: parentMessage?.id,
      });
      existing = created;
      if (!this.conversations.some((c) => c.id === created.id)) {
        this.conversations = [...this.conversations, created];
      }
    }

    await this.openConversation(existing.id);
    return existing;
  }

  async loadMembers(conversationId: string): Promise<ConversationMember[]> {
    const members = await daemonClient.listConversationMembers(conversationId);
    this.membersByConversation = {
      ...this.membersByConversation,
      [conversationId]: members,
    };
    return members;
  }

  async addMember(conversationId: string, botId: string): Promise<void> {
    const members = await daemonClient.addConversationMember(conversationId, {
      botId,
      role: 'member',
    });
    this.membersByConversation = {
      ...this.membersByConversation,
      [conversationId]: members,
    };
  }

  async removeMember(conversationId: string, botId: string): Promise<void> {
    const members = await daemonClient.removeConversationMember(conversationId, botId);
    this.membersByConversation = {
      ...this.membersByConversation,
      [conversationId]: members,
    };
    // Keep defaultResponderBotId synced locally if removed bot was the default responder
    this.conversations = this.conversations.map((c) =>
      c.id === conversationId && c.defaultResponderBotId === botId
        ? { ...c, defaultResponderBotId: null }
        : c,
    );
  }

  async loadQueue(conversationId: string): Promise<void> {
    try {
      const queue = await daemonClient.listQueuedTurns(conversationId);
      this.queuedTurnsByConversation = {
        ...this.queuedTurnsByConversation,
        [conversationId]: queue,
      };
    } catch {
      // Non-fatal
    }
  }

  async loadBotCycles(conversationId: string): Promise<void> {
    try {
      const pausedCycles = await daemonClient.listBotCycles(conversationId);
      this.pausedBotCyclesByConversation = {
        ...this.pausedBotCyclesByConversation,
        [conversationId]: pausedCycles,
      };
    } catch {
      // Non-fatal (e.g. older daemon without /bot-cycles endpoint)
    }
  }

  async loadMessages(conversationId: string): Promise<void> {
    this.loadingByConversation = { ...this.loadingByConversation, [conversationId]: true };
    try {
      const res = await daemonClient.listMessages(conversationId, { limit: 100 });
      const existingById = new Map(
        (this.messagesByConversation[conversationId] ?? []).map((m) => [m.id, m]),
      );
      const mergedMessages = res.messages.map((serverMsg) => {
        const localMsg = existingById.get(serverMsg.id);
        if (
          localMsg &&
          serverMsg.status === 'streaming' &&
          localMsg.status === 'streaming' &&
          serverMsg.turnId &&
          localMsg.turnId === serverMsg.turnId
        ) {
          return {
            ...serverMsg,
            contentMd:
              localMsg.contentMd.length >= serverMsg.contentMd.length
                ? localMsg.contentMd
                : serverMsg.contentMd,
            blocks:
              localMsg.blocks.length >= serverMsg.blocks.length
                ? localMsg.blocks
                : serverMsg.blocks,
          };
        }
        return serverMsg;
      });
      this.messagesByConversation = {
        ...this.messagesByConversation,
        [conversationId]: mergedMessages,
      };
      this.nextCursorByConversation = {
        ...this.nextCursorByConversation,
        [conversationId]: res.nextCursor,
      };
      const queuedTurnIds = new Set(
        (this.queuedTurnsByConversation[conversationId] ?? []).map((q) => q.turnId),
      );
      const streamingMsgs = res.messages.filter(
        (m) => m.status === 'streaming' && m.turnId && !queuedTurnIds.has(m.turnId),
      );
      const activeList: ActiveTurnInfo[] = streamingMsgs.map((m) => ({
        turnId: m.turnId!,
        messageId: m.id,
        botId: m.actor.id,
        startedAt: m.createdAt,
      }));
      this.activeTurnsByConversation = {
        ...this.activeTurnsByConversation,
        [conversationId]: activeList,
      };
      this.activeTurnByConversation = {
        ...this.activeTurnByConversation,
        [conversationId]: activeList[activeList.length - 1],
      };
    } finally {
      this.loadingByConversation = { ...this.loadingByConversation, [conversationId]: false };
    }
  }

  async loadOlderMessages(conversationId: string): Promise<boolean> {
    const cursor = this.nextCursorByConversation[conversationId];
    if (!cursor || this.loadingOlderByConversation[conversationId]) return false;
    this.loadingOlderByConversation = {
      ...this.loadingOlderByConversation,
      [conversationId]: true,
    };
    try {
      const res = await daemonClient.listMessages(conversationId, { cursor, limit: 100 });
      const existing = this.messagesByConversation[conversationId] ?? [];
      const seen = new Set(existing.map((m) => m.id));
      const older = res.messages.filter((m) => !seen.has(m.id));
      this.messagesByConversation = {
        ...this.messagesByConversation,
        [conversationId]: [...older, ...existing],
      };
      this.nextCursorByConversation = {
        ...this.nextCursorByConversation,
        [conversationId]: res.nextCursor,
      };
      return older.length > 0;
    } finally {
      this.loadingOlderByConversation = {
        ...this.loadingOlderByConversation,
        [conversationId]: false,
      };
    }
  }

  async ensureMessageLoaded(conversationId: string, messageId: string): Promise<boolean> {
    if (!this.messagesByConversation[conversationId]) {
      await this.loadMessages(conversationId);
    }
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const list = this.messagesByConversation[conversationId] ?? [];
      if (list.some((m) => m.id === messageId)) return true;
      const loadedMore = await this.loadOlderMessages(conversationId);
      if (!loadedMore) break;
    }
    return (this.messagesByConversation[conversationId] ?? []).some((m) => m.id === messageId);
  }

  async sendMessage(conversationId: string, input: SendMessageInput): Promise<void> {
    const result = await daemonClient.sendMessage(conversationId, input);
    let nextMap = this.messagesByConversation;

    if (result.userMessage) {
      nextMap = upsertMessageInMap(nextMap, conversationId, result.userMessage);
    }

    const assistantList =
      result.assistantMessages && result.assistantMessages.length > 0
        ? result.assistantMessages
        : result.assistantMessage
          ? [result.assistantMessage]
          : [];

    for (const assistantMsg of assistantList) {
      nextMap = mergeInitialMessageInMap(nextMap, conversationId, assistantMsg);
    }
    this.messagesByConversation = nextMap;

    const triggeredTurns =
      result.turns && result.turns.length > 0
        ? result.turns
        : result.assistantMessage && result.turnId
          ? [
              {
                turnId: result.turnId,
                messageId: result.assistantMessage.id,
                botId: result.assistantMessage.actor.id,
                queued: Boolean(result.queued),
              },
            ]
          : [];

    let nextActive = [...(this.activeTurnsByConversation[conversationId] ?? [])];
    for (const turn of triggeredTurns) {
      if (!turn.queued && !nextActive.some((t) => t.turnId === turn.turnId)) {
        nextActive.push({
          turnId: turn.turnId,
          messageId: turn.messageId,
          botId: turn.botId,
          startedAt: result.userMessage?.createdAt ?? new Date().toISOString(),
        });
      }
    }

    if (triggeredTurns.length > 0) {
      this.activeTurnsByConversation = {
        ...this.activeTurnsByConversation,
        [conversationId]: nextActive,
      };
      this.activeTurnByConversation = {
        ...this.activeTurnByConversation,
        [conversationId]: nextActive[nextActive.length - 1],
      };
    }
  }

  async cancelTurn(conversationId: string, turnId: string): Promise<void> {
    try {
      await daemonClient.cancelTurn(conversationId, turnId);
    } catch (err) {
      if (err instanceof DaemonApiError && err.status === 404) {
        const remaining = (this.activeTurnsByConversation[conversationId] ?? []).filter(
          (t) => t.turnId !== turnId,
        );
        this.activeTurnsByConversation = {
          ...this.activeTurnsByConversation,
          [conversationId]: remaining,
        };
        this.activeTurnByConversation = {
          ...this.activeTurnByConversation,
          [conversationId]: remaining[remaining.length - 1],
        };
        await Promise.all([
          this.loadMessages(conversationId).catch(() => {}),
          this.loadQueue(conversationId).catch(() => {}),
        ]);
        return;
      }
      throw err;
    }
  }

  async steerTurn(conversationId: string, turnId: string): Promise<void> {
    await daemonClient.steerTurn(conversationId, turnId);
  }

  async resumeTurn(
    conversationId: string,
    turnId: string,
    mode: 'resume' | 'retry' = 'resume',
    providerProfileId?: string,
  ): Promise<void> {
    const result = await daemonClient.resumeTurn(conversationId, turnId, {
      mode,
      ...(providerProfileId ? { providerProfileId } : {}),
    });
    if (result.assistantMessage) {
      const nextReasons = { ...this.interruptionReasonByMessage };
      delete nextReasons[result.assistantMessage.id];
      this.interruptionReasonByMessage = nextReasons;

      this.messagesByConversation = mergeResumedMessageInMap(
        this.messagesByConversation,
        conversationId,
        result.assistantMessage,
        mode,
      );
      if (result.turnId) {
        const info: ActiveTurnInfo = {
          turnId: result.turnId,
          messageId: result.assistantMessage.id,
          botId: result.assistantMessage.actor.id,
          startedAt: result.assistantMessage.updatedAt,
        };
        const current = this.activeTurnsByConversation[conversationId] ?? [];
        const next = [...current.filter((t) => t.turnId !== info.turnId), info];
        this.activeTurnsByConversation = {
          ...this.activeTurnsByConversation,
          [conversationId]: next,
        };
        this.activeTurnByConversation = {
          ...this.activeTurnByConversation,
          [conversationId]: info,
        };
      }
    }
  }

  async continueTrace(
    conversationId: string,
    traceId: string,
    additionalHops?: number,
  ): Promise<void> {
    await daemonClient.continueTrace(
      conversationId,
      traceId,
      additionalHops ? { additionalHops } : undefined,
    );
    const existing = this.pausedTracesByConversation[conversationId] ?? [];
    this.pausedTracesByConversation = {
      ...this.pausedTracesByConversation,
      [conversationId]: existing.filter((t) => t.traceId !== traceId),
    };
  }

  async stopTrace(conversationId: string, traceId: string): Promise<void> {
    await daemonClient.stopTrace(conversationId, traceId);
    const existing = this.pausedTracesByConversation[conversationId] ?? [];
    this.pausedTracesByConversation = {
      ...this.pausedTracesByConversation,
      [conversationId]: existing.filter((t) => t.traceId !== traceId),
    };
  }

  async continueBotCycle(
    conversationId: string,
    botId: string,
  ): Promise<ContinueBotCycleResponse> {
    const res = await daemonClient.continueBotCycle(conversationId, botId);
    const existing = this.pausedBotCyclesByConversation[conversationId] ?? [];
    this.pausedBotCyclesByConversation = {
      ...this.pausedBotCyclesByConversation,
      [conversationId]: existing.filter((c) => c.botId !== botId),
    };
    return res;
  }

  async dismissBotCycle(
    conversationId: string,
    botId: string,
  ): Promise<DismissBotCycleResponse> {
    const res = await daemonClient.dismissBotCycle(conversationId, botId);
    const existing = this.pausedBotCyclesByConversation[conversationId] ?? [];
    this.pausedBotCyclesByConversation = {
      ...this.pausedBotCyclesByConversation,
      [conversationId]: existing.filter((c) => c.botId !== botId),
    };
    return res;
  }

  async dismissChecklist(conversationId: string): Promise<void> {
    await daemonClient.dismissConversationChecklist(conversationId);
    this.conversations = applyConversationChecklistUpdate(
      this.conversations,
      conversationId,
      null,
    );
  }

  async rotateConversationSession(
    conversationId: string,
    input?: RotateConversationSessionInput,
  ): Promise<RotateConversationSessionResponse> {
    return daemonClient.rotateConversationSession(conversationId, input);
  }

  clearPausedAndQueued(): void {
    this.queuedTurnsByConversation = {};
    this.pausedTracesByConversation = {};
    this.pausedBotCyclesByConversation = {};
  }

  applyWsEvent(event: WsEventEnvelope): void {
    if (event.type === 'conversation.checklist_updated') {
      const p = event.payload as ConversationChecklistUpdatedPayload;
      if (p?.conversationId) {
        this.conversations = applyConversationChecklistUpdate(
          this.conversations,
          p.conversationId,
          p.checklist ?? null,
        );
      }
      return;
    }

    const next = applyConversationWsEvent(
      {
        messagesByConversation: this.messagesByConversation,
        botStatuses: this.botStatuses,
        activeTurnByConversation: this.activeTurnByConversation,
        activeTurnsByConversation: this.activeTurnsByConversation,
        queuedTurnsByConversation: this.queuedTurnsByConversation,
        pausedTracesByConversation: this.pausedTracesByConversation,
        pausedBotCyclesByConversation: this.pausedBotCyclesByConversation,
        interruptionReasonByMessage: this.interruptionReasonByMessage,
      },
      event,
    );
    this.messagesByConversation = next.messagesByConversation;
    this.botStatuses = next.botStatuses;
    this.activeTurnByConversation = next.activeTurnByConversation;
    this.activeTurnsByConversation = next.activeTurnsByConversation ?? {};
    this.queuedTurnsByConversation = next.queuedTurnsByConversation ?? {};
    this.pausedTracesByConversation = next.pausedTracesByConversation ?? {};
    this.pausedBotCyclesByConversation = next.pausedBotCyclesByConversation ?? {};
    this.interruptionReasonByMessage = next.interruptionReasonByMessage ?? {};
  }
}

export const conversationsStore = new ConversationsStore();
