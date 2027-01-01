import {
  appendTextBlock,
  finalizeInFlightBlocks,
  stripTrailingErrorBlocks,
  type Approval,
  type BotCycleDismissedPayload,
  type BotCycleLimitReachedPayload,
  type BotCyclePausedState,
  type BotCycleResumedPayload,
  type Checklist,
  type Conversation,
  type Message,
  type MessageBlock,
  type QueuedTurnSummary,
  type WsEventEnvelope,
} from '@singularity/contracts';
import type {
  ApprovalCreatedPayload,
  ApprovalResolvedPayload,
  BotRuntimeStatus,
  BotStatusChangedPayload,
  MessageCreatedPayload,
  SessionHandoffPayload,
  SessionRotatedPayload,
  TraceContinuedPayload,
  TraceHopLimitReachedPayload,
  TurnBlockPayload,
  TurnCompletedPayload,
  TurnDeltaPayload,
  TurnFailedPayload,
  TurnInterruptedPayload,
  TurnQueuedPayload,
  TurnStartedPayload,
} from '../api/types';

export interface ActiveTurnInfo {
  turnId: string;
  messageId: string;
  botId: string;
  startedAt?: string;
}

export interface ConversationEventState {
  messagesByConversation: Record<string, Message[]>;
  botStatuses: Record<string, BotRuntimeStatus>;
  activeTurnByConversation: Record<string, ActiveTurnInfo | undefined>;
  activeTurnsByConversation?: Record<string, ActiveTurnInfo[]>;
  queuedTurnsByConversation?: Record<string, QueuedTurnSummary[]>;
  pausedTracesByConversation?: Record<string, TraceHopLimitReachedPayload[]>;
  pausedBotCyclesByConversation?: Record<string, BotCyclePausedState[]>;
  interruptionReasonByMessage?: Record<string, string | undefined>;
}

export function appendDeltaToContentMd(
  currentContentMd: string,
  prevBlocks: readonly MessageBlock[],
  delta: string,
): string {
  if (!delta) return currentContentMd;
  const lastBlock = prevBlocks[prevBlocks.length - 1];
  const needsSeparator =
    currentContentMd.length > 0 &&
    lastBlock !== undefined &&
    lastBlock.kind !== 'text' &&
    !/\s$/.test(currentContentMd) &&
    !/^\s/.test(delta);
  return needsSeparator ? `${currentContentMd}\n\n${delta}` : currentContentMd + delta;
}

export function mergeMessageBlock(blocks: MessageBlock[], incoming: MessageBlock): MessageBlock[] {
  if (incoming.kind === 'thought') {
    const last = blocks[blocks.length - 1];
    if (last && last.kind === 'thought') {
      return [...blocks.slice(0, -1), incoming];
    }
    return [...blocks, incoming];
  }

  if (incoming.kind === 'tool_call') {
    const idx = blocks.findIndex((b) => b.kind === 'tool_call' && b.callId === incoming.callId);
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

  if (incoming.kind === 'compaction') {
    const idx = [...blocks]
      .map((block, index) => ({ block, index }))
      .reverse()
      .find(({ block }) => block.kind === 'compaction')?.index;
    if (idx !== undefined) {
      return blocks.map((block, index) => (index === idx ? incoming : block));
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

  if (incoming.kind === 'session_rotation') {
    const exists = blocks.some(
      (b) =>
        b.kind === 'session_rotation' &&
        b.botId === incoming.botId &&
        b.reason === incoming.reason &&
        b.archivePath === incoming.archivePath,
    );
    return exists ? blocks : [...blocks, incoming];
  }

  return [...blocks, incoming];
}

export function mergeInitialMessageInMap(
  map: Record<string, Message[]>,
  conversationId: string,
  incoming: Message,
): Record<string, Message[]> {
  const existing = map[conversationId] ?? [];
  const idx = existing.findIndex((m) => m.id === incoming.id);
  if (idx < 0) {
    return {
      ...map,
      [conversationId]: [...existing, incoming],
    };
  }
  const current = existing[idx]!;
  // If incoming starts a NEW turn on the same message (e.g., Resume or Retry Turn),
  // apply incoming's fresh turnId/status/content instead of keeping stale interrupted/failed state.
  if (incoming.turnId && current.turnId && incoming.turnId !== current.turnId) {
    return {
      ...map,
      [conversationId]: existing.map((m, i) => (i === idx ? incoming : m)),
    };
  }
  // Same turn: preserve streamed content/blocks/status if WS already advanced beyond the HTTP placeholder
  const merged: Message = {
    ...incoming,
    contentMd:
      current.contentMd.length >= incoming.contentMd.length
        ? current.contentMd
        : incoming.contentMd,
    blocks: current.blocks.length >= incoming.blocks.length ? current.blocks : incoming.blocks,
    status:
      current.status !== 'streaming' && incoming.status === 'streaming'
        ? current.status
        : incoming.status,
  };
  return {
    ...map,
    [conversationId]: existing.map((m, i) => (i === idx ? merged : m)),
  };
}

export function mergeResumedMessageInMap(
  map: Record<string, Message[]>,
  conversationId: string,
  incoming: Message,
  mode: 'resume' | 'retry',
): Record<string, Message[]> {
  if (mode === 'retry') {
    return upsertMessageInMap(map, conversationId, incoming);
  }
  const cleanedIncoming: Message = {
    ...incoming,
    blocks: stripTrailingErrorBlocks(incoming.blocks),
  };
  const mergedMap = mergeInitialMessageInMap(map, conversationId, cleanedIncoming);
  return updateMessageInMap(mergedMap, conversationId, incoming.id, (m) =>
    m.status === 'streaming'
      ? {
          ...m,
          blocks: stripTrailingErrorBlocks(m.blocks),
        }
      : m,
  );
}

function compareConversationMessages(a: Message, b: Message): number {
  return a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}

function mergeFetchedConversationMessage(
  localMsg: Message | undefined,
  serverMsg: Message,
): Message {
  if (!localMsg) return serverMsg;
  if (localMsg.turnId && serverMsg.turnId && localMsg.turnId !== serverMsg.turnId) {
    return serverMsg;
  }
  if (localMsg.status !== 'streaming' && serverMsg.status === 'streaming') {
    return localMsg;
  }
  if (
    localMsg.status === 'streaming' &&
    serverMsg.status === 'streaming' &&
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
        localMsg.blocks.length >= serverMsg.blocks.length ? localMsg.blocks : serverMsg.blocks,
    };
  }
  if (localMsg.status !== 'streaming' && serverMsg.status !== 'streaming') {
    return {
      ...serverMsg,
      contentMd:
        localMsg.contentMd.length > serverMsg.contentMd.length
          ? localMsg.contentMd
          : serverMsg.contentMd,
      blocks: localMsg.blocks.length > serverMsg.blocks.length ? localMsg.blocks : serverMsg.blocks,
      status: serverMsg.status,
    };
  }
  return serverMsg;
}

/**
 * Merges a latest-page fetch with cached conversation messages so older pages
 * and in-flight WS deltas survive `loadMessages`.
 */
export function mergeConversationMessages(existing: Message[], fetched: Message[]): Message[] {
  const byId = new Map<string, Message>();
  for (const msg of existing) {
    byId.set(msg.id, msg);
  }
  for (const msg of fetched) {
    byId.set(msg.id, mergeFetchedConversationMessage(byId.get(msg.id), msg));
  }
  return Array.from(byId.values()).sort(compareConversationMessages);
}

export function conversationMessagesHaveOlderThanFetched(
  existing: readonly Message[],
  fetched: readonly Message[],
): boolean {
  const oldestFetched = fetched[0];
  if (!oldestFetched) return false;
  return existing.some(
    (msg) =>
      msg.createdAt < oldestFetched.createdAt ||
      (msg.createdAt === oldestFetched.createdAt && msg.id < oldestFetched.id),
  );
}

export function upsertMessageInMap(
  map: Record<string, Message[]>,
  conversationId: string,
  message: Message,
): Record<string, Message[]> {
  const existing = map[conversationId] ?? [];
  const idx = existing.findIndex((m) => m.id === message.id);
  const next =
    idx >= 0 ? existing.map((m, i) => (i === idx ? message : m)) : [...existing, message];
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

function addActiveTurn(
  state: ConversationEventState,
  conversationId: string,
  info: ActiveTurnInfo,
): {
  activeTurnByConversation: Record<string, ActiveTurnInfo | undefined>;
  activeTurnsByConversation: Record<string, ActiveTurnInfo[]>;
} {
  const map = state.activeTurnsByConversation ?? {};
  const list = map[conversationId] ?? [];
  const nextList = list.some((t) => t.turnId === info.turnId)
    ? list.map((t) => (t.turnId === info.turnId ? info : t))
    : [...list, info];
  return {
    activeTurnsByConversation: {
      ...map,
      [conversationId]: nextList,
    },
    activeTurnByConversation: {
      ...state.activeTurnByConversation,
      [conversationId]: nextList[nextList.length - 1],
    },
  };
}

function removeActiveTurn(
  state: ConversationEventState,
  conversationId: string,
  turnId: string,
): {
  activeTurnByConversation: Record<string, ActiveTurnInfo | undefined>;
  activeTurnsByConversation: Record<string, ActiveTurnInfo[]>;
} {
  const map = state.activeTurnsByConversation ?? {};
  const existingList = map[conversationId];
  if (existingList) {
    const nextList = existingList.filter((t) => t.turnId !== turnId);
    return {
      activeTurnsByConversation: {
        ...map,
        [conversationId]: nextList,
      },
      activeTurnByConversation: {
        ...state.activeTurnByConversation,
        [conversationId]: nextList[nextList.length - 1],
      },
    };
  }
  const active = state.activeTurnByConversation[conversationId];
  if (!active || active.turnId !== turnId) {
    return {
      activeTurnByConversation: state.activeTurnByConversation,
      activeTurnsByConversation: map,
    };
  }
  return {
    activeTurnsByConversation: map,
    activeTurnByConversation: {
      ...state.activeTurnByConversation,
      [conversationId]: undefined,
    },
  };
}

function removeQueuedTurn(
  queuedMap: Record<string, QueuedTurnSummary[]> | undefined,
  conversationId: string,
  turnId: string,
): Record<string, QueuedTurnSummary[]> {
  const map = queuedMap ?? {};
  const existing = map[conversationId];
  if (!existing || !existing.some((q) => q.turnId === turnId)) {
    return map;
  }
  const next = existing
    .filter((q) => q.turnId !== turnId)
    .map((q, idx) => ({ ...q, position: idx + 1 }));
  return {
    ...map,
    [conversationId]: next,
  };
}

export function applyConversationWsEvent(
  state: ConversationEventState,
  event: WsEventEnvelope,
): ConversationEventState {
  switch (event.type) {
    case 'message.created': {
      const p = event.payload as MessageCreatedPayload;
      if (!p.message) return state;
      return {
        ...state,
        messagesByConversation: upsertMessageInMap(
          state.messagesByConversation,
          p.conversationId,
          p.message,
        ),
      };
    }

    case 'turn.queued': {
      const p = event.payload as TurnQueuedPayload;
      const queuedMap = state.queuedTurnsByConversation ?? {};
      const existing = queuedMap[p.conversationId] ?? [];
      const item: QueuedTurnSummary = {
        turnId: p.turnId,
        messageId: p.messageId,
        conversationId: p.conversationId,
        botId: p.botId,
        promptPreview: p.promptPreview,
        position: p.position,
      };
      const nextList = existing.some((q) => q.turnId === p.turnId)
        ? existing.map((q) => (q.turnId === p.turnId ? item : q))
        : [...existing, item];
      return {
        ...state,
        queuedTurnsByConversation: {
          ...queuedMap,
          [p.conversationId]: nextList,
        },
      };
    }

    case 'turn.started': {
      const p = event.payload as TurnStartedPayload;
      const turnUpdates = addActiveTurn(state, p.conversationId, {
        turnId: p.turnId,
        messageId: p.messageId,
        botId: p.botId,
        startedAt: event.ts,
      });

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
          model: p.model ?? null,
          reasoningLevel: p.reasoningLevel ?? null,
          status: 'streaming',
          contentMd: '',
          blocks: [],
          traceId: null,
          hopCount: 0,
          parentDelegationId: p.parentDelegationId ?? null,
          createdAt: event.ts,
          updatedAt: event.ts,
        };
        messagesByConversation = upsertMessageInMap(
          messagesByConversation,
          p.conversationId,
          placeholder,
        );
      } else {
        // Re-activating an existing message (e.g., Resume / Retry Turn): sync status & new turnId
        messagesByConversation = updateMessageInMap(
          messagesByConversation,
          p.conversationId,
          p.messageId,
          (m) => ({
            ...m,
            turnId: p.turnId,
            providerProfileId: p.providerProfileId,
            model: p.model ?? m.model ?? null,
            reasoningLevel: p.reasoningLevel ?? m.reasoningLevel ?? null,
            parentDelegationId: p.parentDelegationId ?? m.parentDelegationId ?? null,
            status: 'streaming',
            blocks: stripTrailingErrorBlocks(m.blocks),
            updatedAt: event.ts,
          }),
        );
      }

      const nextReasons = state.interruptionReasonByMessage
        ? { ...state.interruptionReasonByMessage }
        : undefined;
      if (nextReasons && p.messageId in nextReasons) {
        delete nextReasons[p.messageId];
      }

      return {
        ...state,
        messagesByConversation,
        ...(nextReasons ? { interruptionReasonByMessage: nextReasons } : {}),
        ...turnUpdates,
        queuedTurnsByConversation: removeQueuedTurn(
          state.queuedTurnsByConversation,
          p.conversationId,
          p.turnId,
        ),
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
            contentMd: appendDeltaToContentMd(m.contentMd, m.blocks, p.delta),
            blocks: appendTextBlock(m.blocks, p.delta),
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
        : updateMessageInMap(state.messagesByConversation, p.conversationId, p.messageId, (m) => ({
            ...m,
            status: 'completed',
            updatedAt: event.ts,
          }));
      return {
        ...state,
        messagesByConversation,
        ...removeActiveTurn(state, p.conversationId, p.turnId),
        queuedTurnsByConversation: removeQueuedTurn(
          state.queuedTurnsByConversation,
          p.conversationId,
          p.turnId,
        ),
      };
    }

    case 'turn.interrupted': {
      const p = event.payload as TurnInterruptedPayload;
      const messagesByConversation = p.message
        ? upsertMessageInMap(state.messagesByConversation, p.conversationId, p.message)
        : updateMessageInMap(state.messagesByConversation, p.conversationId, p.messageId, (m) => ({
            ...m,
            status: 'interrupted',
            blocks: finalizeInFlightBlocks(m.blocks, 'cancelled'),
            updatedAt: event.ts,
          }));
      const interruptionReasonByMessage = {
        ...(state.interruptionReasonByMessage ?? {}),
        ...(p.reason ? { [p.messageId]: p.reason } : {}),
      };
      return {
        ...state,
        messagesByConversation,
        interruptionReasonByMessage,
        ...removeActiveTurn(state, p.conversationId, p.turnId),
        queuedTurnsByConversation: removeQueuedTurn(
          state.queuedTurnsByConversation,
          p.conversationId,
          p.turnId,
        ),
      };
    }

    case 'turn.failed': {
      const p = event.payload as TurnFailedPayload;
      const messagesByConversation = p.message
        ? upsertMessageInMap(state.messagesByConversation, p.conversationId, p.message)
        : updateMessageInMap(state.messagesByConversation, p.conversationId, p.messageId, (m) => {
            const finalizedBlocks = finalizeInFlightBlocks(m.blocks, 'failed');
            const lastBlock = finalizedBlocks[finalizedBlocks.length - 1];
            const nextBlocks: MessageBlock[] =
              lastBlock && lastBlock.kind === 'error'
                ? finalizedBlocks
                : [...finalizedBlocks, { kind: 'error', message: p.error }];
            return {
              ...m,
              status: 'failed',
              blocks: nextBlocks,
              updatedAt: event.ts,
            };
          });
      return {
        ...state,
        messagesByConversation,
        ...removeActiveTurn(state, p.conversationId, p.turnId),
        queuedTurnsByConversation: removeQueuedTurn(
          state.queuedTurnsByConversation,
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
      const activeList = state.activeTurnsByConversation?.[p.conversationId] ?? [];
      const active =
        activeList.find((t) => t.botId === p.botId) ??
        state.activeTurnByConversation[p.conversationId];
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

    case 'session.rotated': {
      const p = event.payload as SessionRotatedPayload;
      if (!p?.conversationId || !p?.botId) return state;
      const activeList = state.activeTurnsByConversation?.[p.conversationId] ?? [];
      const active =
        activeList.find((t) => t.botId === p.botId) ??
        (state.activeTurnByConversation[p.conversationId]?.botId === p.botId
          ? state.activeTurnByConversation[p.conversationId]
          : undefined);
      if (!active) return state;
      const rotationBlock: MessageBlock = {
        kind: 'session_rotation',
        botId: p.botId,
        botSlug: p.botSlug,
        reason: p.reason,
        distilled: p.distilled,
        ...(p.distillationSkippedReason
          ? { distillationSkippedReason: p.distillationSkippedReason }
          : {}),
        ...(p.archivePath ? { archivePath: p.archivePath } : {}),
      };
      const messagesByConversation = updateMessageInMap(
        state.messagesByConversation,
        p.conversationId,
        active.messageId,
        (m) => ({
          ...m,
          blocks: mergeMessageBlock(m.blocks, rotationBlock),
        }),
      );
      return {
        ...state,
        messagesByConversation,
      };
    }

    case 'trace.hop_limit_reached': {
      const p = event.payload as TraceHopLimitReachedPayload;
      const map = state.pausedTracesByConversation ?? {};
      const existing = map[p.conversationId] ?? [];
      const alreadyExists = existing.some(
        (item) =>
          item.traceId === p.traceId &&
          item.fromBotId === p.fromBotId &&
          item.targetBotId === p.targetBotId,
      );
      const nextList = alreadyExists ? existing : [...existing, p];
      return {
        ...state,
        pausedTracesByConversation: {
          ...map,
          [p.conversationId]: nextList,
        },
      };
    }

    case 'trace.continued': {
      const p = event.payload as TraceContinuedPayload;
      const map = state.pausedTracesByConversation ?? {};
      const existing = map[p.conversationId];
      if (!existing) return state;
      return {
        ...state,
        pausedTracesByConversation: {
          ...map,
          [p.conversationId]: existing.filter((item) => item.traceId !== p.traceId),
        },
      };
    }

    case 'bot.cycle_limit_reached': {
      const p = event.payload as BotCycleLimitReachedPayload;
      if (!p?.conversationId || !p?.botId) return state;
      const map = state.pausedBotCyclesByConversation ?? {};
      const existing = map[p.conversationId] ?? [];
      const idx = existing.findIndex((item) => item.botId === p.botId);
      const nextList =
        idx >= 0 ? existing.map((item, i) => (i === idx ? p : item)) : [...existing, p];
      return {
        ...state,
        pausedBotCyclesByConversation: {
          ...map,
          [p.conversationId]: nextList,
        },
      };
    }

    case 'bot.cycle_resumed': {
      const p = event.payload as BotCycleResumedPayload;
      if (!p?.conversationId || !p?.botId) return state;
      const map = state.pausedBotCyclesByConversation ?? {};
      const existing = map[p.conversationId];
      if (!existing) return state;
      return {
        ...state,
        pausedBotCyclesByConversation: {
          ...map,
          [p.conversationId]: existing.filter((item) => item.botId !== p.botId),
        },
      };
    }

    case 'bot.cycle_dismissed': {
      const p = event.payload as BotCycleDismissedPayload;
      if (!p?.conversationId || !p?.botId) return state;
      const map = state.pausedBotCyclesByConversation ?? {};
      const existing = map[p.conversationId];
      if (!existing) return state;
      return {
        ...state,
        pausedBotCyclesByConversation: {
          ...map,
          [p.conversationId]: existing.filter((item) => item.botId !== p.botId),
        },
      };
    }

    default:
      return state;
  }
}

export function applyConversationChecklistUpdate(
  conversations: readonly Conversation[],
  conversationId: string,
  checklist: Checklist | null,
): Conversation[] {
  const idx = conversations.findIndex((c) => c.id === conversationId);
  if (idx < 0) return conversations as Conversation[];
  return conversations.map((c, i) => (i === idx ? { ...c, checklist } : c));
}

export function upsertApprovalInList(approvals: Approval[], approval: Approval): Approval[] {
  const idx = approvals.findIndex((a) => a.id === approval.id);
  if (idx >= 0) {
    return approvals.map((a, i) => (i === idx ? approval : a));
  }
  // Append new approvals at the bottom of the stack in chronological order
  // so users never have to scroll up to find newer approvals.
  return [...approvals, approval];
}

export function filterPendingApprovalsForConversation(
  approvals: Approval[],
  conversationId: string,
): Approval[] {
  return approvals.filter((a) => a.conversationId === conversationId && a.status === 'pending');
}

export function applyApprovalWsEvent(approvals: Approval[], event: WsEventEnvelope): Approval[] {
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
