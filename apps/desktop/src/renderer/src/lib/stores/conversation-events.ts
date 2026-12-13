import type { Approval, Message, MessageBlock, WsEventEnvelope } from '@singularity/contracts';
import type {
  ApprovalCreatedPayload,
  ApprovalResolvedPayload,
  BotRuntimeStatus,
  BotStatusChangedPayload,
  SessionHandoffPayload,
  TurnBlockPayload,
  TurnCompletedPayload,
  TurnDeltaPayload,
  TurnFailedPayload,
  TurnInterruptedPayload,
  TurnStartedPayload,
} from '../api/types';

export interface ActiveTurnInfo {
  turnId: string;
  messageId: string;
  botId: string;
}

export interface ConversationEventState {
  messagesByConversation: Record<string, Message[]>;
  botStatuses: Record<string, BotRuntimeStatus>;
  activeTurnByConversation: Record<string, ActiveTurnInfo | undefined>;
}

export function mergeMessageBlock(
  blocks: MessageBlock[],
  incoming: MessageBlock,
): MessageBlock[] {
  if (incoming.kind === 'thought') {
    const last = blocks[blocks.length - 1];
    if (last && last.kind === 'thought') {
      return [...blocks.slice(0, -1), incoming];
    }
    return [...blocks, incoming];
  }

  if (incoming.kind === 'tool_call') {
    const idx = blocks.findIndex(
      (b) => b.kind === 'tool_call' && b.callId === incoming.callId,
    );
    if (idx >= 0) {
      return blocks.map((b, i) => (i === idx ? incoming : b));
    }
    return [...blocks, incoming];
  }

  if (incoming.kind === 'delegation') {
    const idx = blocks.findIndex(
      (b) => b.kind === 'delegation' && b.delegationId === incoming.delegationId,
    );
    if (idx >= 0) {
      return blocks.map((b, i) => (i === idx ? incoming : b));
    }
    return [...blocks, incoming];
  }

  if (incoming.kind === 'plan') {
    const idx = blocks.findIndex((b) => b.kind === 'plan');
    if (idx >= 0) {
      return blocks.map((b, i) => (i === idx ? incoming : b));
    }
    return [...blocks, incoming];
  }

  if (incoming.kind === 'handoff') {
    const exists = blocks.some(
      (b) =>
        b.kind === 'handoff' &&
        b.fromProviderProfileId === incoming.fromProviderProfileId &&
        b.toProviderProfileId === incoming.toProviderProfileId,
    );
    return exists ? blocks : [...blocks, incoming];
  }

  return [...blocks, incoming];
}

export function upsertMessageInMap(
  map: Record<string, Message[]>,
  conversationId: string,
  message: Message,
): Record<string, Message[]> {
  const existing = map[conversationId] ?? [];
  const idx = existing.findIndex((m) => m.id === message.id);
  const next =
    idx >= 0
      ? existing.map((m, i) => (i === idx ? message : m))
      : [...existing, message];
  return {
    ...map,
    [conversationId]: next,
  };
}

function updateMessageInMap(
  map: Record<string, Message[]>,
  conversationId: string,
  messageId: string,
  updater: (msg: Message) => Message,
): Record<string, Message[]> {
  const existing = map[conversationId];
  if (!existing) return map;
  const idx = existing.findIndex((m) => m.id === messageId);
  if (idx < 0) return map;
  return {
    ...map,
    [conversationId]: existing.map((m, i) => (i === idx ? updater(m) : m)),
  };
}

function clearActiveTurnIfMatching(
  activeMap: Record<string, ActiveTurnInfo | undefined>,
  conversationId: string,
  turnId: string,
): Record<string, ActiveTurnInfo | undefined> {
  const active = activeMap[conversationId];
  if (!active || active.turnId !== turnId) return activeMap;
  return {
    ...activeMap,
    [conversationId]: undefined,
  };
}

export function applyConversationWsEvent(
  state: ConversationEventState,
  event: WsEventEnvelope,
): ConversationEventState {
  switch (event.type) {
    case 'turn.started': {
      const p = event.payload as TurnStartedPayload;
      const activeTurnByConversation: Record<string, ActiveTurnInfo | undefined> = {
        ...state.activeTurnByConversation,
        [p.conversationId]: {
          turnId: p.turnId,
          messageId: p.messageId,
          botId: p.botId,
        },
      };

      const existing = state.messagesByConversation[p.conversationId] ?? [];
      let messagesByConversation = state.messagesByConversation;
      if (!existing.some((m) => m.id === p.messageId)) {
        const placeholder: Message = {
          id: p.messageId,
          workspaceId: event.workspaceId,
          conversationId: p.conversationId,
          actor: { kind: 'bot', id: p.botId },
          turnId: p.turnId,
          providerProfileId: p.providerProfileId,
          status: 'streaming',
          contentMd: '',
          blocks: [],
          traceId: null,
          hopCount: 0,
          parentDelegationId: null,
          createdAt: event.ts,
          updatedAt: event.ts,
        };
        messagesByConversation = upsertMessageInMap(
          messagesByConversation,
          p.conversationId,
          placeholder,
        );
      }

      return {
        ...state,
        messagesByConversation,
        activeTurnByConversation,
      };
    }

    case 'turn.delta': {
      const p = event.payload as TurnDeltaPayload;
      const messagesByConversation = updateMessageInMap(
        state.messagesByConversation,
        p.conversationId,
        p.messageId,
        (m) => {
          if (p.channel === 'thought') {
            const last = m.blocks[m.blocks.length - 1];
            const nextThought: MessageBlock =
              last && last.kind === 'thought'
                ? { kind: 'thought', text: last.text + p.delta }
                : { kind: 'thought', text: p.delta };
            return {
              ...m,
              status: 'streaming',
              blocks: mergeMessageBlock(m.blocks, nextThought),
              updatedAt: event.ts,
            };
          }
          return {
            ...m,
            status: 'streaming',
            contentMd: m.contentMd + p.delta,
            updatedAt: event.ts,
          };
        },
      );
      return {
        ...state,
        messagesByConversation,
      };
    }

    case 'turn.block': {
      const p = event.payload as TurnBlockPayload;
      const messagesByConversation = updateMessageInMap(
        state.messagesByConversation,
        p.conversationId,
        p.messageId,
        (m) => ({
          ...m,
          blocks: mergeMessageBlock(m.blocks, p.block),
          updatedAt: event.ts,
        }),
      );
      return {
        ...state,
        messagesByConversation,
      };
    }

    case 'turn.completed': {
      const p = event.payload as TurnCompletedPayload;
      const messagesByConversation = p.message
        ? upsertMessageInMap(state.messagesByConversation, p.conversationId, p.message)
        : updateMessageInMap(
            state.messagesByConversation,
            p.conversationId,
            p.messageId,
            (m) => ({
              ...m,
              status: 'completed',
              updatedAt: event.ts,
            }),
          );
      return {
        ...state,
        messagesByConversation,
        activeTurnByConversation: clearActiveTurnIfMatching(
          state.activeTurnByConversation,
          p.conversationId,
          p.turnId,
        ),
      };
    }

    case 'turn.interrupted': {
      const p = event.payload as TurnInterruptedPayload;
      const messagesByConversation = updateMessageInMap(
        state.messagesByConversation,
        p.conversationId,
        p.messageId,
        (m) => ({
          ...m,
          status: 'interrupted',
          updatedAt: event.ts,
        }),
      );
      return {
        ...state,
        messagesByConversation,
        activeTurnByConversation: clearActiveTurnIfMatching(
          state.activeTurnByConversation,
          p.conversationId,
          p.turnId,
        ),
      };
    }

    case 'turn.failed': {
      const p = event.payload as TurnFailedPayload;
      const messagesByConversation = updateMessageInMap(
        state.messagesByConversation,
        p.conversationId,
        p.messageId,
        (m) => ({
          ...m,
          status: 'failed',
          contentMd: m.contentMd
            ? `${m.contentMd}\n\nError: ${p.error}`
            : `Error: ${p.error}`,
          updatedAt: event.ts,
        }),
      );
      return {
        ...state,
        messagesByConversation,
        activeTurnByConversation: clearActiveTurnIfMatching(
          state.activeTurnByConversation,
          p.conversationId,
          p.turnId,
        ),
      };
    }

    case 'bot.status_changed': {
      const p = event.payload as BotStatusChangedPayload;
      return {
        ...state,
        botStatuses: {
          ...state.botStatuses,
          [p.botId]: p.status,
        },
      };
    }

    case 'session.handoff': {
      const p = event.payload as SessionHandoffPayload;
      const active = state.activeTurnByConversation[p.conversationId];
      if (!active) return state;
      const messagesByConversation = updateMessageInMap(
        state.messagesByConversation,
        p.conversationId,
        active.messageId,
        (m) => ({
          ...m,
          blocks: mergeMessageBlock(m.blocks, {
            kind: 'handoff',
            fromProviderProfileId: p.fromProviderProfileId,
            toProviderProfileId: p.toProviderProfileId,
            toProviderProfileName: p.toProviderProfileName,
          }),
        }),
      );
      return {
        ...state,
        messagesByConversation,
      };
    }

    default:
      return state;
  }
}

export function upsertApprovalInList(
  approvals: Approval[],
  approval: Approval,
): Approval[] {
  const idx = approvals.findIndex((a) => a.id === approval.id);
  if (idx >= 0) {
    return approvals.map((a, i) => (i === idx ? approval : a));
  }
  return [approval, ...approvals];
}

export function applyApprovalWsEvent(
  approvals: Approval[],
  event: WsEventEnvelope,
): Approval[] {
  if (event.type === 'approval.created') {
    const p = event.payload as ApprovalCreatedPayload;
    return p.approval ? upsertApprovalInList(approvals, p.approval) : approvals;
  }
  if (event.type === 'approval.resolved') {
    const p = event.payload as ApprovalResolvedPayload;
    return p.approval ? upsertApprovalInList(approvals, p.approval) : approvals;
  }
  return approvals;
}
