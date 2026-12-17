import { z } from 'zod';
import { ApprovalDecisionSchema, ApprovalSchema } from './approvals.js';
import {
  RoutineRunSchema,
  RoutineSchema,
  ServiceLogEntrySchema,
  ServiceRecordSchema,
} from './automation.js';
import { BotRuntimeStatusSchema, BotSchema } from './bots.js';
import { ActorRefSchema } from './common.js';
import { MessageBlockSchema, MessageSchema, MessageStatusSchema } from './conversations.js';
import { ProviderProfileSchema } from './providers.js';

export const WsEventTypeSchema = z.enum([
  'message.created',
  'turn.queued',
  'turn.started',
  'turn.delta',
  'turn.block',
  'turn.completed',
  'turn.interrupted',
  'turn.failed',
  'session.handoff',
  'provider.updated',
  'bot.upserted',
  'bot.deleted',
  'bot.status_changed',
  'approval.created',
  'approval.resolved',
  'trace.hop_limit_reached',
  'trace.continued',
  'routine.upserted',
  'routine.deleted',
  'routine.run_updated',
  'service.status_changed',
  'service.log_chunk',
  'pty.output',
  'pty.exit',
]);
export type WsEventType = z.infer<typeof WsEventTypeSchema>;

export const WsEventEnvelopeSchema = z.object({
  seq: z.number().int().min(1),
  ts: z.string().datetime(),
  workspaceId: z.string().min(1),
  type: WsEventTypeSchema,
  payload: z.unknown(),
});
export type WsEventEnvelope<T = unknown> = Omit<
  z.infer<typeof WsEventEnvelopeSchema>,
  'payload'
> & { payload: T };

export const WsClientFrameSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ping') }),
  z.object({ type: z.literal('subscribe_service_logs'), serviceId: z.string().min(1) }),
  z.object({ type: z.literal('unsubscribe_service_logs'), serviceId: z.string().min(1) }),
  z.object({ type: z.literal('pty.input'), sessionId: z.string().min(1), data: z.string() }),
  z.object({
    type: z.literal('pty.resize'),
    sessionId: z.string().min(1),
    cols: z.number().int().min(1),
    rows: z.number().int().min(1),
  }),
]);
export type WsClientFrame = z.infer<typeof WsClientFrameSchema>;

export const SystemHealthSchema = z.object({
  ok: z.boolean(),
  version: z.string(),
  uptimeSec: z.number(),
  initialized: z.boolean(),
  workspaceId: z.string().nullable(),
  storageAdapter: z.string(),
  buildMtimeMs: z.number().optional(),
});
export type SystemHealth = z.infer<typeof SystemHealthSchema>;

export const AuditLogSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  actor: ActorRefSchema,
  action: z.string().min(1),
  targetType: z.string().min(1),
  targetId: z.string().min(1),
  detail: z.record(z.string(), z.unknown()).default({}),
  createdAt: z.string().datetime(),
});
export type AuditLog = z.infer<typeof AuditLogSchema>;

export const MessageCreatedPayloadSchema = z.object({
  conversationId: z.string().min(1),
  message: MessageSchema,
});
export type MessageCreatedPayload = z.infer<typeof MessageCreatedPayloadSchema>;

export const TurnQueuedPayloadSchema = z.object({
  conversationId: z.string().min(1),
  messageId: z.string().min(1),
  turnId: z.string().min(1),
  botId: z.string().min(1),
  promptPreview: z.string(),
  position: z.number().int().min(1),
});
export type TurnQueuedPayload = z.infer<typeof TurnQueuedPayloadSchema>;

export const TraceHopLimitReachedPayloadSchema = z.object({
  conversationId: z.string().min(1),
  traceId: z.string().min(1),
  hopCount: z.number().int().min(1),
  maxHops: z.number().int().min(1),
  fromBotId: z.string().min(1),
  fromBotSlug: z.string().min(1),
  targetBotId: z.string().min(1),
  targetBotSlug: z.string().min(1),
  kind: z.enum(['mention', 'ping', 'delegation']),
});
export type TraceHopLimitReachedPayload = z.infer<typeof TraceHopLimitReachedPayloadSchema>;

export const TraceContinuedPayloadSchema = z.object({
  conversationId: z.string().min(1),
  traceId: z.string().min(1),
  newMaxHops: z.number().int().min(1),
});
export type TraceContinuedPayload = z.infer<typeof TraceContinuedPayloadSchema>;

export const TurnStartedPayloadSchema = z.object({
  conversationId: z.string().min(1),
  messageId: z.string().min(1),
  turnId: z.string().min(1),
  botId: z.string().min(1),
  providerProfileId: z.string().min(1),
  model: z.string().nullable().optional(),
  reasoningLevel: z.string().nullable().optional(),
  parentDelegationId: z.string().nullable().optional(),
});
export type TurnStartedPayload = z.infer<typeof TurnStartedPayloadSchema>;

export const TurnDeltaPayloadSchema = z.object({
  conversationId: z.string().min(1),
  messageId: z.string().min(1),
  turnId: z.string().min(1),
  delta: z.string(),
  channel: z.enum(['content', 'thought']).optional(),
});
export type TurnDeltaPayload = z.infer<typeof TurnDeltaPayloadSchema>;

export const TurnBlockPayloadSchema = z.object({
  conversationId: z.string().min(1),
  messageId: z.string().min(1),
  turnId: z.string().min(1),
  block: MessageBlockSchema,
});
export type TurnBlockPayload = z.infer<typeof TurnBlockPayloadSchema>;

export const TurnCompletedPayloadSchema = z.object({
  conversationId: z.string().min(1),
  messageId: z.string().min(1),
  turnId: z.string().min(1),
  status: MessageStatusSchema.optional(),
  message: MessageSchema.optional(),
});
export type TurnCompletedPayload = z.infer<typeof TurnCompletedPayloadSchema>;

export const TurnInterruptedPayloadSchema = z.object({
  conversationId: z.string().min(1),
  messageId: z.string().min(1),
  turnId: z.string().min(1),
  reason: z.string().optional(),
});
export type TurnInterruptedPayload = z.infer<typeof TurnInterruptedPayloadSchema>;

export const TurnFailedPayloadSchema = z.object({
  conversationId: z.string().min(1),
  messageId: z.string().min(1),
  turnId: z.string().min(1),
  error: z.string(),
});
export type TurnFailedPayload = z.infer<typeof TurnFailedPayloadSchema>;

export const SessionHandoffPayloadSchema = z.object({
  conversationId: z.string().min(1),
  botId: z.string().min(1),
  fromProviderProfileId: z.string().nullable(),
  toProviderProfileId: z.string().min(1),
  toProviderProfileName: z.string().min(1),
});
export type SessionHandoffPayload = z.infer<typeof SessionHandoffPayloadSchema>;

export const ProviderUpdatedPayloadSchema = z.object({
  profile: ProviderProfileSchema,
});
export type ProviderUpdatedPayload = z.infer<typeof ProviderUpdatedPayloadSchema>;

export const BotUpsertedPayloadSchema = z.object({
  bot: BotSchema,
});
export type BotUpsertedPayload = z.infer<typeof BotUpsertedPayloadSchema>;

export const BotDeletedPayloadSchema = z.object({
  botId: z.string().min(1),
});
export type BotDeletedPayload = z.infer<typeof BotDeletedPayloadSchema>;

export const BotStatusChangedPayloadSchema = z.object({
  botId: z.string().min(1),
  conversationId: z.string().nullable().optional(),
  status: BotRuntimeStatusSchema,
  error: z.string().nullable().optional(),
});
export type BotStatusChangedPayload = z.infer<typeof BotStatusChangedPayloadSchema>;

export const ApprovalCreatedPayloadSchema = z.object({
  approval: ApprovalSchema,
});
export type ApprovalCreatedPayload = z.infer<typeof ApprovalCreatedPayloadSchema>;

export const ApprovalResolvedPayloadSchema = z.object({
  approval: ApprovalSchema,
  decision: ApprovalDecisionSchema.optional(),
});
export type ApprovalResolvedPayload = z.infer<typeof ApprovalResolvedPayloadSchema>;

export const RoutineUpsertedPayloadSchema = z.object({
  routine: RoutineSchema,
});
export type RoutineUpsertedPayload = z.infer<typeof RoutineUpsertedPayloadSchema>;

export const RoutineDeletedPayloadSchema = z.object({
  routineId: z.string().min(1),
});
export type RoutineDeletedPayload = z.infer<typeof RoutineDeletedPayloadSchema>;

export const RoutineRunUpdatedPayloadSchema = z.object({
  routineId: z.string().min(1),
  run: RoutineRunSchema,
  routine: RoutineSchema.optional(),
});
export type RoutineRunUpdatedPayload = z.infer<typeof RoutineRunUpdatedPayloadSchema>;

export const ServiceStatusChangedPayloadSchema = z.object({
  serviceId: z.string().min(1),
  service: ServiceRecordSchema,
});
export type ServiceStatusChangedPayload = z.infer<typeof ServiceStatusChangedPayloadSchema>;

export const ServiceLogChunkPayloadSchema = z.object({
  serviceId: z.string().min(1),
  entry: ServiceLogEntrySchema,
});
export type ServiceLogChunkPayload = z.infer<typeof ServiceLogChunkPayloadSchema>;

export const PtyOutputPayloadSchema = z.object({
  sessionId: z.string().min(1),
  data: z.string(),
});
export type PtyOutputPayload = z.infer<typeof PtyOutputPayloadSchema>;

export const PtyExitPayloadSchema = z.object({
  sessionId: z.string().min(1),
  exitCode: z.number().int(),
});
export type PtyExitPayload = z.infer<typeof PtyExitPayloadSchema>;

export const WsPongFrameSchema = z.object({
  type: z.literal('pong'),
  ts: z.string().datetime(),
});
export type WsPongFrame = z.infer<typeof WsPongFrameSchema>;

export const WsResyncRequiredFrameSchema = z.object({
  type: z.literal('resync_required'),
  reason: z.string().min(1),
  latestSeq: z.number().int().min(0),
});
export type WsResyncRequiredFrame = z.infer<typeof WsResyncRequiredFrameSchema>;

export const WsServerControlFrameSchema = z.discriminatedUnion('type', [
  WsPongFrameSchema,
  WsResyncRequiredFrameSchema,
]);
export type WsServerControlFrame = z.infer<typeof WsServerControlFrameSchema>;

export interface WsEventPayloadMap {
  'message.created': MessageCreatedPayload;
  'turn.queued': TurnQueuedPayload;
  'turn.started': TurnStartedPayload;
  'turn.delta': TurnDeltaPayload;
  'turn.block': TurnBlockPayload;
  'turn.completed': TurnCompletedPayload;
  'turn.interrupted': TurnInterruptedPayload;
  'turn.failed': TurnFailedPayload;
  'session.handoff': SessionHandoffPayload;
  'provider.updated': ProviderUpdatedPayload;
  'bot.upserted': BotUpsertedPayload;
  'bot.deleted': BotDeletedPayload;
  'bot.status_changed': BotStatusChangedPayload;
  'approval.created': ApprovalCreatedPayload;
  'approval.resolved': ApprovalResolvedPayload;
  'trace.hop_limit_reached': TraceHopLimitReachedPayload;
  'trace.continued': TraceContinuedPayload;
  'routine.upserted': RoutineUpsertedPayload;
  'routine.deleted': RoutineDeletedPayload;
  'routine.run_updated': RoutineRunUpdatedPayload;
  'service.status_changed': ServiceStatusChangedPayload;
  'service.log_chunk': ServiceLogChunkPayload;
  'pty.output': PtyOutputPayload;
  'pty.exit': PtyExitPayload;
}

export type TypedWsEventEnvelope<K extends keyof WsEventPayloadMap = keyof WsEventPayloadMap> =
  WsEventEnvelope<WsEventPayloadMap[K]> & { type: K };
