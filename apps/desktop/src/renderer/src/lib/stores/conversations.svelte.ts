import type {
  Bot,
  Conversation,
  Message,
  SendMessageInput,
  WsEventEnvelope,
} from '@singularity/contracts';
import { DaemonApiError, daemonClient } from '../api/client';
import type { BotRuntimeStatus } from '../api/types';
import {
  applyConversationWsEvent,
  upsertMessageInMap,
  type ActiveTurnInfo,
} from './conversation-events';

class ConversationsStore {
  conversations = $state<Conversation[]>([]);
  messagesByConversation = $state<Record<string, Message[]>>({});
  loadingByConversation = $state<Record<string, boolean>>({});
  botStatuses = $state<Record<string, BotRuntimeStatus>>({});
  activeTurnByConversation = $state<Record<string, ActiveTurnInfo | undefined>>({});

  async hydrate(): Promise<void> {
    this.conversations = await daemonClient.listConversations();
  }

  findDirectChatForBot(botId: string): Conversation | undefined {
    return this.conversations.find(
      (c) => c.kind === 'direct_chat' && c.defaultResponderBotId === botId && !c.archivedAt,
    );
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
    await this.loadMessages(conv.id);
    return conv;
  }

  async loadMessages(conversationId: string): Promise<void> {
    this.loadingByConversation = { ...this.loadingByConversation, [conversationId]: true };
    try {
      const res = await daemonClient.listMessages(conversationId, { limit: 100 });
      this.messagesByConversation = {
        ...this.messagesByConversation,
        [conversationId]: res.messages,
      };
      // Reconstruct activeTurn if a streaming message exists after reload/resync
      const streamingMsg = [...res.messages]
        .reverse()
        .find((m) => m.status === 'streaming' && m.turnId);
      if (streamingMsg && streamingMsg.turnId) {
        this.activeTurnByConversation = {
          ...this.activeTurnByConversation,
          [conversationId]: {
            turnId: streamingMsg.turnId,
            messageId: streamingMsg.id,
            botId: streamingMsg.actor.id,
          },
        };
      } else {
        this.activeTurnByConversation = {
          ...this.activeTurnByConversation,
          [conversationId]: undefined,
        };
      }
    } finally {
      this.loadingByConversation = { ...this.loadingByConversation, [conversationId]: false };
    }
  }

  async sendMessage(conversationId: string, input: SendMessageInput): Promise<void> {
    const result = await daemonClient.sendMessage(conversationId, input);
    let nextMap = this.messagesByConversation;

    if (result.userMessage) {
      nextMap = upsertMessageInMap(nextMap, conversationId, result.userMessage);
    }
    if (result.assistantMessage) {
      nextMap = upsertMessageInMap(nextMap, conversationId, result.assistantMessage);
    }
    this.messagesByConversation = nextMap;

    if (
      result.assistantMessage &&
      result.turnId &&
      (!result.queued || !this.activeTurnByConversation[conversationId])
    ) {
      this.activeTurnByConversation = {
        ...this.activeTurnByConversation,
        [conversationId]: {
          turnId: result.turnId,
          messageId: result.assistantMessage.id,
          botId: result.assistantMessage.actor.id,
        },
      };
    }
  }

  async cancelTurn(conversationId: string, turnId: string): Promise<void> {
    try {
      await daemonClient.cancelTurn(conversationId, turnId);
    } catch (err) {
      // If the turn already ended on the daemon, clear local active turn state cleanly
      if (err instanceof DaemonApiError && err.status === 404) {
        this.activeTurnByConversation = {
          ...this.activeTurnByConversation,
          [conversationId]: undefined,
        };
        await this.loadMessages(conversationId).catch(() => {});
        return;
      }
      throw err;
    }
  }

  async resumeTurn(conversationId: string, turnId: string): Promise<void> {
    const result = await daemonClient.resumeTurn(conversationId, turnId);
    if (result.assistantMessage) {
      this.messagesByConversation = upsertMessageInMap(
        this.messagesByConversation,
        conversationId,
        result.assistantMessage,
      );
      if (result.turnId) {
        this.activeTurnByConversation = {
          ...this.activeTurnByConversation,
          [conversationId]: {
            turnId: result.turnId,
            messageId: result.assistantMessage.id,
            botId: result.assistantMessage.actor.id,
          },
        };
      }
    }
  }

  applyWsEvent(event: WsEventEnvelope): void {
    const next = applyConversationWsEvent(
      {
        messagesByConversation: this.messagesByConversation,
        botStatuses: this.botStatuses,
        activeTurnByConversation: this.activeTurnByConversation,
      },
      event,
    );
    this.messagesByConversation = next.messagesByConversation;
    this.botStatuses = next.botStatuses;
    this.activeTurnByConversation = next.activeTurnByConversation;
  }
}

export const conversationsStore = new ConversationsStore();
