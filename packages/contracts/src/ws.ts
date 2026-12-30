import { z } from 'zod';
import { AgentRunSchema, PendingApprovalSummarySchema } from './agent-runs.js';
import { ApprovalDecisionSchema, ApprovalSchema } from './approvals.js';
import {
  RoutineRunSchema,
  RoutineSchema,
  ServiceLogEntrySchema,
  ServiceRecordSchema,
} from './automation.js';
import { BotRuntimeStatusSchema, BotSchema, MemoryGardenRunSchema } from './bots.js';
import { ChecklistSchema } from './checklists.js';
import {
  BotCyclePausedStateSchema,
  CodeMessageSchema,
  CodeSessionLastTurnStatusSchema,
  CodeSessionMountDetailSchema,
  CodeSessionRuntimeStateSchema,
  CodeSessionSchema,
  ProjectSchema,
  PullRequestBindingSchema,
  PullRequestIdentitySchema,
  PullRequestStatusSchema,
  WorktreeSchema,
} from './code-sessions.js';
import { ActorRefSchema, WorkspaceSchema } from './common.js';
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
  'conversation.checklist_updated',
  'session.handoff',
  'session.rotated',
  'provider.updated',
  'bot.upserted',
  'bot.deleted',
  'bot.status_changed',
  'bot.cycle_limit_reached',
  'bot.cycle_resumed',
  'bot.cycle_dismissed',
  'bot.memory_gardened',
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
  'project.created',
  'project.deleted',
  'code_session.created',
  'code_session.updated',
  'code_session.archived',
  'code_session.reopened',
  'code_session.deleted',
  'code_session.message_created',
  'code_session.turn_started',
  'code_session.turn_delta',
  'code_session.turn_block',
  'code_session.turn_completed',
  'code_session.turn_interrupted',
  'code_session.turn_failed',
  'code_session.checklist_updated',
  'code_session.handoff',
  'code_session.pr_updated',
  'code_session.pull_requests_updated',
  'code_session.child_spawned',
  'code_session.counterpart_message',
  'code_session.spawn_paused',
  'code_session.children_stopped',
  'agent_run.updated',
  'user_layer.updated',
  'workspace.settings_updated',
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
  message: MessageSchema.optional(),
});
export type TurnInterruptedPayload = z.infer<typeof TurnInterruptedPayloadSchema>;

export const TurnFailedPayloadSchema = z.object({
  conversationId: z.string().min(1),
  messageId: z.string().min(1),
  turnId: z.string().min(1),
  error: z.string(),
  message: MessageSchema.optional(),
});
export type TurnFailedPayload = z.infer<typeof TurnFailedPayloadSchema>;

export const ConversationChecklistUpdatedPayloadSchema = z.object({
  conversationId: z.string().min(1),
  checklist: ChecklistSchema.nullable(),
});
export type ConversationChecklistUpdatedPayload = z.infer<
  typeof ConversationChecklistUpdatedPayloadSchema
>;

export const SessionHandoffPayloadSchema = z.object({
  conversationId: z.string().min(1),
  botId: z.string().min(1),
  fromProviderProfileId: z.string().nullable(),
  toProviderProfileId: z.string().min(1),
  toProviderProfileName: z.string().min(1),
});
export type SessionHandoffPayload = z.infer<typeof SessionHandoffPayloadSchema>;

export const SessionRotatedPayloadSchema = z.object({
  conversationId: z.string().min(1),
  botId: z.string().min(1),
  botSlug: z.string().min(1),
  reason: z.enum(['manual', 'idle_age', 'turn_limit']),
  distilled: z.boolean(),
  distillationSkippedReason: z.enum(['below_min_turns', 'failed', 'timeout']).optional(),
  archivePath: z.string().optional(),
});
export type SessionRotatedPayload = z.infer<typeof SessionRotatedPayloadSchema>;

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

export const ProjectCreatedPayloadSchema = z.object({
  project: ProjectSchema,
  primaryWorktree: WorktreeSchema.optional(),
});
export type ProjectCreatedPayload = z.infer<typeof ProjectCreatedPayloadSchema>;

export const ProjectDeletedPayloadSchema = z.object({
  projectId: z.string().min(1),
});
export type ProjectDeletedPayload = z.infer<typeof ProjectDeletedPayloadSchema>;

export const CodeSessionCreatedPayloadSchema = z.object({
  codeSession: CodeSessionSchema,
  mounts: z.array(CodeSessionMountDetailSchema),
});
export type CodeSessionCreatedPayload = z.infer<typeof CodeSessionCreatedPayloadSchema>;

export const CodeSessionUpdatedPayloadSchema = z.object({
  codeSession: CodeSessionSchema,
  mounts: z.array(CodeSessionMountDetailSchema).optional(),
  runtimeState: CodeSessionRuntimeStateSchema.optional(),
  lastTurnStatus: CodeSessionLastTurnStatusSchema.nullable().optional(),
  pendingApprovalCount: z.number().int().min(0).optional(),
});
export type CodeSessionUpdatedPayload = z.infer<typeof CodeSessionUpdatedPayloadSchema>;

export const CodeSessionArchivedPayloadSchema = z.object({
  codeSession: CodeSessionSchema,
  removedWorktreeIds: z.array(z.string().min(1)),
});
export type CodeSessionArchivedPayload = z.infer<typeof CodeSessionArchivedPayloadSchema>;

export const CodeSessionReopenedPayloadSchema = z.object({
  codeSession: CodeSessionSchema,
  mounts: z.array(CodeSessionMountDetailSchema),
  warnings: z.array(z.string()),
});
export type CodeSessionReopenedPayload = z.infer<typeof CodeSessionReopenedPayloadSchema>;

export const CodeSessionDeletedPayloadSchema = z.object({
  codeSessionId: z.string().min(1),
  removedWorktreeIds: z.array(z.string().min(1)),
});
export type CodeSessionDeletedPayload = z.infer<typeof CodeSessionDeletedPayloadSchema>;

export const CodeSessionMessageCreatedPayloadSchema = z.object({
  codeSessionId: z.string().min(1),
  message: CodeMessageSchema,
});
export type CodeSessionMessageCreatedPayload = z.infer<
  typeof CodeSessionMessageCreatedPayloadSchema
>;

export const CodeSessionTurnStartedPayloadSchema = z.object({
  codeSessionId: z.string().min(1),
  messageId: z.string().min(1),
  turnId: z.string().min(1),
  providerProfileId: z.string().min(1),
  model: z.string().nullable().optional(),
  effort: z.string().nullable().optional(),
});
export type CodeSessionTurnStartedPayload = z.infer<typeof CodeSessionTurnStartedPayloadSchema>;

export const CodeSessionTurnDeltaPayloadSchema = z.object({
  codeSessionId: z.string().min(1),
  messageId: z.string().min(1),
  turnId: z.string().min(1),
  delta: z.string(),
  channel: z.enum(['content', 'thought']).optional(),
});
export type CodeSessionTurnDeltaPayload = z.infer<typeof CodeSessionTurnDeltaPayloadSchema>;

export const CodeSessionTurnBlockPayloadSchema = z.object({
  codeSessionId: z.string().min(1),
  messageId: z.string().min(1),
  turnId: z.string().min(1),
  block: MessageBlockSchema,
});
export type CodeSessionTurnBlockPayload = z.infer<typeof CodeSessionTurnBlockPayloadSchema>;

export const CodeSessionTurnCompletedPayloadSchema = z.object({
  codeSessionId: z.string().min(1),
  messageId: z.string().min(1),
  turnId: z.string().min(1),
  status: MessageStatusSchema.optional(),
  message: CodeMessageSchema.optional(),
});
export type CodeSessionTurnCompletedPayload = z.infer<typeof CodeSessionTurnCompletedPayloadSchema>;

export const CodeSessionTurnInterruptedPayloadSchema = z.object({
  codeSessionId: z.string().min(1),
  messageId: z.string().min(1),
  turnId: z.string().min(1),
  reason: z.string().optional(),
  message: CodeMessageSchema.optional(),
});
export type CodeSessionTurnInterruptedPayload = z.infer<
  typeof CodeSessionTurnInterruptedPayloadSchema
>;

export const CodeSessionTurnFailedPayloadSchema = z.object({
  codeSessionId: z.string().min(1),
  messageId: z.string().min(1),
  turnId: z.string().min(1),
  error: z.string(),
  message: CodeMessageSchema.optional(),
});
export type CodeSessionTurnFailedPayload = z.infer<typeof CodeSessionTurnFailedPayloadSchema>;

export const CodeSessionChecklistUpdatedPayloadSchema = z.object({
  codeSessionId: z.string().min(1),
  checklist: ChecklistSchema.nullable(),
});
export type CodeSessionChecklistUpdatedPayload = z.infer<
  typeof CodeSessionChecklistUpdatedPayloadSchema
>;

export const CodeSessionHandoffPayloadSchema = z.object({
  codeSessionId: z.string().min(1),
  fromProviderProfileId: z.string().nullable(),
  toProviderProfileId: z.string().min(1),
  toProviderProfileName: z.string().min(1),
});
export type CodeSessionHandoffPayload = z.infer<typeof CodeSessionHandoffPayloadSchema>;

export const CodeSessionPrUpdatedPayloadSchema = z.object({
  codeSessionId: z.string().min(1),
  worktreeId: z.string().min(1),
  prStatus: PullRequestStatusSchema.nullable(),
});
export type CodeSessionPrUpdatedPayload = z.infer<typeof CodeSessionPrUpdatedPayloadSchema>;

export const CodeSessionPullRequestsUpdatedPayloadSchema = z.object({
  codeSessionId: z.string().min(1),
  pullRequestBindings: z.array(PullRequestBindingSchema),
  pinnedPullRequest: PullRequestIdentitySchema.nullable(),
  primaryPullRequest: PullRequestBindingSchema.nullable(),
});
export type CodeSessionPullRequestsUpdatedPayload = z.infer<
  typeof CodeSessionPullRequestsUpdatedPayloadSchema
>;

export const CodeSessionChildSpawnedPayloadSchema = z.object({
  parentCodeSessionId: z.string().min(1),
  child: CodeSessionSchema,
  mounts: z.array(CodeSessionMountDetailSchema),
});
export type CodeSessionChildSpawnedPayload = z.infer<typeof CodeSessionChildSpawnedPayloadSchema>;

export const CodeSessionCounterpartMessagePayloadSchema = z.object({
  fromCodeSessionId: z.string().min(1),
  toCodeSessionId: z.string().min(1),
  message: CodeMessageSchema,
});
export type CodeSessionCounterpartMessagePayload = z.infer<
  typeof CodeSessionCounterpartMessagePayloadSchema
>;

export const CodeSessionSpawnPausedPayloadSchema = z.object({
  rootCodeSessionId: z.string().min(1),
  approvalId: z.string().min(1),
  unattendedSpawnCount: z.number().int().min(0),
});
export type CodeSessionSpawnPausedPayload = z.infer<typeof CodeSessionSpawnPausedPayloadSchema>;

export const CodeSessionChildrenStoppedPayloadSchema = z.object({
  codeSessionId: z.string().min(1),
  stoppedSessionIds: z.array(z.string().min(1)),
});
export type CodeSessionChildrenStoppedPayload = z.infer<
  typeof CodeSessionChildrenStoppedPayloadSchema
>;

export const AgentRunUpdatedPayloadSchema = z.object({
  run: AgentRunSchema,
  pendingApproval: PendingApprovalSummarySchema.nullable().optional(),
});
export type AgentRunUpdatedPayload = z.infer<typeof AgentRunUpdatedPayloadSchema>;

export const UserLayerUpdatedPayloadSchema = z.object({
  workspaceId: z.string().min(1),
  enabled: z.boolean(),
  pendingReviewCount: z.number().int().nonnegative(),
  skillCount: z.number().int().nonnegative(),
  warningCount: z.number().int().nonnegative(),
  scannedAt: z.string().datetime(),
});
export type UserLayerUpdatedPayload = z.infer<typeof UserLayerUpdatedPayloadSchema>;

export const WorkspaceSettingsUpdatedPayloadSchema = z.object({
  workspace: WorkspaceSchema,
});
export type WorkspaceSettingsUpdatedPayload = z.infer<typeof WorkspaceSettingsUpdatedPayloadSchema>;

export const BotCycleLimitReachedPayloadSchema = BotCyclePausedStateSchema;
export type BotCycleLimitReachedPayload = z.infer<typeof BotCycleLimitReachedPayloadSchema>;

export const BotCycleResumedPayloadSchema = z.object({
  conversationId: z.string().min(1),
  botId: z.string().min(1),
  deliveredCount: z.number().int().min(0),
});
export type BotCycleResumedPayload = z.infer<typeof BotCycleResumedPayloadSchema>;

export const BotCycleDismissedPayloadSchema = z.object({
  conversationId: z.string().min(1),
  botId: z.string().min(1),
  dismissedCount: z.number().int().min(0),
});
export type BotCycleDismissedPayload = z.infer<typeof BotCycleDismissedPayloadSchema>;

export const BotMemoryGardenedPayloadSchema = z.object({
  botId: z.string().min(1),
  run: MemoryGardenRunSchema,
  lastGardenedAt: z.string().datetime().nullable().optional(),
  summary: z.string().optional(),
});
export type BotMemoryGardenedPayload = z.infer<typeof BotMemoryGardenedPayloadSchema>;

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
  'conversation.checklist_updated': ConversationChecklistUpdatedPayload;
  'session.handoff': SessionHandoffPayload;
  'session.rotated': SessionRotatedPayload;
  'provider.updated': ProviderUpdatedPayload;
  'bot.upserted': BotUpsertedPayload;
  'bot.deleted': BotDeletedPayload;
  'bot.status_changed': BotStatusChangedPayload;
  'bot.cycle_limit_reached': BotCycleLimitReachedPayload;
  'bot.cycle_resumed': BotCycleResumedPayload;
  'bot.cycle_dismissed': BotCycleDismissedPayload;
  'bot.memory_gardened': BotMemoryGardenedPayload;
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
  'project.created': ProjectCreatedPayload;
  'project.deleted': ProjectDeletedPayload;
  'code_session.created': CodeSessionCreatedPayload;
  'code_session.updated': CodeSessionUpdatedPayload;
  'code_session.archived': CodeSessionArchivedPayload;
  'code_session.reopened': CodeSessionReopenedPayload;
  'code_session.deleted': CodeSessionDeletedPayload;
  'code_session.message_created': CodeSessionMessageCreatedPayload;
  'code_session.turn_started': CodeSessionTurnStartedPayload;
  'code_session.turn_delta': CodeSessionTurnDeltaPayload;
  'code_session.turn_block': CodeSessionTurnBlockPayload;
  'code_session.turn_completed': CodeSessionTurnCompletedPayload;
  'code_session.turn_interrupted': CodeSessionTurnInterruptedPayload;
  'code_session.turn_failed': CodeSessionTurnFailedPayload;
  'code_session.checklist_updated': CodeSessionChecklistUpdatedPayload;
  'code_session.handoff': CodeSessionHandoffPayload;
  'code_session.pr_updated': CodeSessionPrUpdatedPayload;
  'code_session.pull_requests_updated': CodeSessionPullRequestsUpdatedPayload;
  'code_session.child_spawned': CodeSessionChildSpawnedPayload;
  'code_session.counterpart_message': CodeSessionCounterpartMessagePayload;
  'code_session.spawn_paused': CodeSessionSpawnPausedPayload;
  'code_session.children_stopped': CodeSessionChildrenStoppedPayload;
  'agent_run.updated': AgentRunUpdatedPayload;
  'user_layer.updated': UserLayerUpdatedPayload;
  'workspace.settings_updated': WorkspaceSettingsUpdatedPayload;
}

export type TypedWsEventEnvelope<K extends keyof WsEventPayloadMap = keyof WsEventPayloadMap> =
  WsEventEnvelope<WsEventPayloadMap[K]> & { type: K };
