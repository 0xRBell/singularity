import { z } from 'zod';
import { ActorKindSchema, ActorRefSchema } from './common.js';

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
    kind: z.literal('thought'),
    text: z.string(),
  }),
  z.object({
    kind: z.literal('plan'),
    steps: z.array(
      z.object({
        title: z.string(),
        status: z.enum(['pending', 'in_progress', 'completed', 'failed']),
      }),
    ),
  }),
  z.object({
    kind: z.literal('tool_call'),
    callId: z.string(),
    name: z.string(),
    input: z.unknown().optional(),
    output: z.string().optional(),
    status: z.enum(['running', 'completed', 'failed', 'denied']),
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
  }),
  z.object({
    kind: z.literal('handoff'),
    fromProviderProfileId: z.string().nullable(),
    toProviderProfileId: z.string(),
    toProviderProfileName: z.string(),
  }),
]);
export type MessageBlock = z.infer<typeof MessageBlockSchema>;

export const MessageSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  conversationId: z.string().min(1),
  actor: ActorRefSchema,
  turnId: z.string().nullable().default(null),
  providerProfileId: z.string().nullable().default(null),
  status: MessageStatusSchema.default('completed'),
  contentMd: z.string().default(''),
  blocks: z.array(MessageBlockSchema).default([]),
  traceId: z.string().nullable().default(null),
  hopCount: z.number().int().min(0).default(0),
  parentDelegationId: z.string().nullable().default(null),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type Message = z.infer<typeof MessageSchema>;

export const SendMessageInputSchema = z.object({
  contentMd: z.string().min(1),
  providerProfileId: z.string().optional(),
  mode: z.enum(['queue', 'steer']).default('queue'),
});
export type SendMessageInput = z.infer<typeof SendMessageInputSchema>;
