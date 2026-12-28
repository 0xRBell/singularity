import { z } from 'zod';
import { ChecklistItemStatusSchema, ChecklistSchema } from './checklists.js';
import { ActorKindSchema, ActorRefSchema } from './common.js';
import { TurnUsageSchema } from './usage.js';

export const ConversationKindSchema = z.enum(['direct_chat', 'channel', 'thread']);
export type ConversationKind = z.infer<typeof ConversationKindSchema>;

export const ConversationSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  kind: ConversationKindSchema,
  title: z.string().min(1),
  topic: z.string().default(''),
  parentConversationId: z.string().nullable().default(null),
  parentMessageId: z.string().nullable().default(null),
  defaultResponderBotId: z.string().nullable().default(null),
  /** Human's model picker override for this conversation. Null follows the Bot default. */
  selectedProviderProfileId: z.string().nullable().optional(),
  selectedModelId: z.string().nullable().optional(),
  selectedReasoningLevel: z.string().nullable().optional(),
  checklist: ChecklistSchema.nullable().optional(),
  archivedAt: z.string().datetime().nullable().default(null),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type Conversation = z.infer<typeof ConversationSchema>;

export const ConversationMemberSchema = z.object({
  conversationId: z.string().min(1),
  actorKind: ActorKindSchema,
  actorId: z.string().min(1),
  role: z.enum(['owner', 'member']).default('member'),
  joinedAt: z.string().datetime(),
});
export type ConversationMember = z.infer<typeof ConversationMemberSchema>;

export const MessageStatusSchema = z.enum([
  'streaming',
  'completed',
  'interrupted',
  'failed',
]);
export type MessageStatus = z.infer<typeof MessageStatusSchema>;

export const MessageBlockSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('text'),
    text: z.string(),
  }),
  z.object({
    kind: z.literal('error'),
    message: z.string(),
  }),
  z.object({
    kind: z.literal('thought'),
    text: z.string(),
  }),
  z.object({
    kind: z.literal('plan'),
    steps: z.array(
      z.object({
        title: z.string(),
        status: ChecklistItemStatusSchema,
      }),
    ),
  }),
  z.object({
    kind: z.literal('tool_call'),
    callId: z.string(),
    name: z.string(),
    input: z.unknown().optional(),
    output: z.string().optional(),
    status: z.enum(['running', 'completed', 'failed', 'denied', 'cancelled']),
    durationMs: z.number().optional(),
  }),
  z.object({
    kind: z.literal('diff'),
    path: z.string(),
    unifiedDiff: z.string(),
  }),
  z.object({
    kind: z.literal('delegation'),
    delegationId: z.string(),
    targetBotId: z.string(),
    targetBotSlug: z.string(),
    task: z.string(),
    status: z.enum(['running', 'completed', 'failed']),
    summary: z.string().optional(),
    targetConversationId: z.string().optional(),
    targetMessageId: z.string().optional(),
    toolCalls: z
      .array(
        z.object({
          callId: z.string(),
          name: z.string(),
          status: z.enum(['running', 'completed', 'failed', 'denied', 'cancelled']),
          output: z.string().optional(),
        }),
      )
      .optional(),
  }),
  z.object({
    kind: z.literal('handoff'),
    fromProviderProfileId: z.string().nullable(),
    toProviderProfileId: z.string(),
    toProviderProfileName: z.string(),
  }),
  z.object({
    kind: z.literal('code_session_ref'),
    codeSessionId: z.string().min(1),
    title: z.string(),
    projectName: z.string().optional(),
    branch: z.string().nullable().optional(),
  }),
  z.object({
    kind: z.literal('compaction'),
    status: z.enum(['running', 'completed', 'failed', 'cancelled']),
    summary: z.string().optional(),
    error: z.string().optional(),
  }),
  z.object({
    kind: z.literal('session_rotation'),
    botId: z.string().min(1),
    botSlug: z.string().min(1),
    reason: z.enum(['manual', 'idle_age', 'turn_limit']),
    distilled: z.boolean(),
    distillationSkippedReason: z
      .enum(['below_min_turns', 'failed', 'timeout'])
      .optional(),
    archivePath: z.string().optional(),
  }),
]);
export type MessageBlock = z.infer<typeof MessageBlockSchema>;

export const AttachmentKindSchema = z.enum(['image', 'pdf', 'text']);
export type AttachmentKind = z.infer<typeof AttachmentKindSchema>;

export const ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
export const ATTACHMENT_MAX_PER_MESSAGE = 8;
export const ATTACHMENT_MAX_MESSAGE_BYTES = 25 * 1024 * 1024;
export const ATTACHMENT_STAGED_TTL_MS = 24 * 60 * 60 * 1000;

export const AttachmentSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  conversationId: z.string().min(1).nullable().default(null),
  codeSessionId: z.string().min(1).nullable().optional(),
  messageId: z.string().min(1).nullable(),
  filename: z.string().min(1),
  mimeType: z.string().min(1),
  kind: AttachmentKindSchema,
  byteSize: z.number().int().min(0).max(ATTACHMENT_MAX_BYTES),
  createdAt: z.string().datetime(),
  expiresAt: z.string().datetime().nullable(),
});
export type Attachment = z.infer<typeof AttachmentSchema>;

export const UploadAttachmentResponseSchema = z.object({
  attachment: AttachmentSchema,
});
export type UploadAttachmentResponse = z.infer<typeof UploadAttachmentResponseSchema>;

export const MessageSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  conversationId: z.string().min(1),
  actor: ActorRefSchema,
  turnId: z.string().nullable().default(null),
  providerProfileId: z.string().nullable().default(null),
  model: z.string().nullable().optional(),
  reasoningLevel: z.string().nullable().optional(),
  status: MessageStatusSchema.default('completed'),
  contentMd: z.string().default(''),
  blocks: z.array(MessageBlockSchema).default([]),
  attachments: z.array(AttachmentSchema).default([]),
  traceId: z.string().nullable().default(null),
  hopCount: z.number().int().min(0).default(0),
  parentDelegationId: z.string().nullable().default(null),
  usage: TurnUsageSchema.nullable().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type Message = Omit<z.infer<typeof MessageSchema>, 'attachments'> & {
  attachments?: z.infer<typeof MessageSchema>['attachments'];
};

export const CreateConversationInputSchema = z.object({
  kind: ConversationKindSchema,
  title: z.string().trim().min(1).max(160).optional(),
  topic: z.string().optional(),
  botId: z.string().min(1).optional(),
  defaultResponderBotId: z.string().min(1).nullable().optional(),
  memberBotIds: z.array(z.string().min(1)).optional(),
  parentConversationId: z.string().min(1).optional(),
  parentMessageId: z.string().min(1).optional(),
});
export type CreateConversationInput = z.infer<typeof CreateConversationInputSchema>;

export const UpdateConversationInputSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  topic: z.string().optional(),
  defaultResponderBotId: z.string().nullable().optional(),
  memberBotIds: z.array(z.string().min(1)).optional(),
  selectedProviderProfileId: z.string().nullable().optional(),
  selectedModelId: z.string().nullable().optional(),
  selectedReasoningLevel: z.string().nullable().optional(),
  archivedAt: z.string().datetime().nullable().optional(),
});
export type UpdateConversationInput = z.infer<typeof UpdateConversationInputSchema>;

export const AddConversationMemberInputSchema = z.object({
  botId: z.string().min(1),
  role: z.enum(['owner', 'member']).default('member'),
});
export type AddConversationMemberInput = z.infer<typeof AddConversationMemberInputSchema>;

export const ConversationMembersResponseSchema = z.object({
  conversationId: z.string().min(1),
  members: z.array(ConversationMemberSchema),
});
export type ConversationMembersResponse = z.infer<typeof ConversationMembersResponseSchema>;

export const ListConversationsResponseSchema = z.object({
  conversations: z.array(ConversationSchema),
});
export type ListConversationsResponse = z.infer<typeof ListConversationsResponseSchema>;

export const SendMessageInputSchema = z
  .object({
    contentMd: z.string().default(''),
    attachmentIds: z.array(z.string().min(1)).max(ATTACHMENT_MAX_PER_MESSAGE).default([]),
    providerProfileId: z.string().optional(),
    model: z.string().trim().min(1).optional(),
    reasoningLevel: z.string().trim().min(1).optional(),
    mode: z.enum(['queue', 'steer']).default('queue'),
    referencedCodeSessionIds: z.array(z.string().min(1)).max(10).optional(),
  })
  .refine(
    (value) => value.contentMd.trim().length > 0 || value.attachmentIds.length > 0,
    'Message cannot be empty',
  );
export type SendMessageInput = z.infer<typeof SendMessageInputSchema>;

export const TriggeredTurnSummarySchema = z.object({
  turnId: z.string().min(1),
  messageId: z.string().min(1),
  botId: z.string().min(1),
  queued: z.boolean(),
});
export type TriggeredTurnSummary = z.infer<typeof TriggeredTurnSummarySchema>;

export const SendMessageResponseSchema = z.object({
  userMessage: MessageSchema,
  assistantMessage: MessageSchema.optional(),
  assistantMessages: z.array(MessageSchema).optional(),
  turnId: z.string().nullable().optional(),
  turns: z.array(TriggeredTurnSummarySchema).optional(),
  traceId: z.string().nullable().optional(),
  queued: z.boolean().default(false),
});
export type SendMessageResponse = z.infer<typeof SendMessageResponseSchema>;

export const CancelTurnResponseSchema = z.object({
  ok: z.boolean(),
  turnId: z.string().min(1),
});
export type CancelTurnResponse = z.infer<typeof CancelTurnResponseSchema>;

export const SteerTurnResponseSchema = z.object({
  ok: z.boolean(),
  turnId: z.string().min(1),
});
export type SteerTurnResponse = z.infer<typeof SteerTurnResponseSchema>;

export const ResumeTurnInputSchema = z.object({
  mode: z.enum(['resume', 'retry']).default('resume'),
  providerProfileId: z.string().min(1).optional(),
  model: z.string().trim().min(1).optional(),
  reasoningLevel: z.string().trim().min(1).optional(),
});
export type ResumeTurnInput = z.infer<typeof ResumeTurnInputSchema>;

export const ResumeTurnResponseSchema = z.object({
  ok: z.boolean(),
  assistantMessage: MessageSchema,
  turnId: z.string().min(1),
  mode: z.enum(['resume', 'retry']).optional(),
});
export type ResumeTurnResponse = z.infer<typeof ResumeTurnResponseSchema>;

export const ContinueTraceInputSchema = z.object({
  additionalHops: z.number().int().min(1).max(50).optional(),
});
export type ContinueTraceInput = z.infer<typeof ContinueTraceInputSchema>;

export const ContinueTraceResponseSchema = z.object({
  ok: z.boolean(),
  traceId: z.string().min(1),
  newMaxHops: z.number().int().min(1),
  resumedCount: z.number().int().min(0),
});
export type ContinueTraceResponse = z.infer<typeof ContinueTraceResponseSchema>;

export const QueuedTurnSummarySchema = z.object({
  turnId: z.string().min(1),
  messageId: z.string().min(1),
  conversationId: z.string().min(1),
  botId: z.string().min(1),
  promptPreview: z.string(),
  position: z.number().int().min(1),
});
export type QueuedTurnSummary = z.infer<typeof QueuedTurnSummarySchema>;

export const PaginatedMessagesResponseSchema = z.object({
  messages: z.array(MessageSchema),
  nextCursor: z.string().nullable().optional(),
});
export type PaginatedMessagesResponse = z.infer<typeof PaginatedMessagesResponseSchema>;

export const RotateConversationSessionInputSchema = z.object({
  botId: z.string().min(1).optional(),
  skipDistillation: z.boolean().optional(),
});
export type RotateConversationSessionInput = z.infer<
  typeof RotateConversationSessionInputSchema
>;

export const RotatedSessionSummarySchema = z.object({
  botId: z.string().min(1),
  botSlug: z.string().min(1),
  distilled: z.boolean(),
  skippedReason: z.enum(['below_min_turns', 'failed', 'timeout']).optional(),
  archivePath: z.string().optional(),
});
export type RotatedSessionSummary = z.infer<typeof RotatedSessionSummarySchema>;

export const RotateConversationSessionResponseSchema = z.object({
  rotated: z.array(RotatedSessionSummarySchema),
});
export type RotateConversationSessionResponse = z.infer<
  typeof RotateConversationSessionResponseSchema
>;
