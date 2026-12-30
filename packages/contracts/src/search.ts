import { z } from 'zod';
import {
  RoutineTriggerKindSchema,
  ServiceRuntimeSchema,
  ServiceRuntimeStatusSchema,
} from './automation.js';
import { BotAvatarSchema } from './bots.js';
import { CodeSessionStatusSchema } from './code-sessions.js';
import { ActorRefSchema } from './common.js';
import { ConversationKindSchema } from './conversations.js';
import { FileBadgeSchema } from './files.js';

export const SearchMessageHitSchema = z.object({
  messageId: z.string().min(1),
  conversationId: z.string().min(1),
  conversationTitle: z.string(),
  conversationKind: ConversationKindSchema,
  actor: ActorRefSchema,
  snippet: z.string(),
  createdAt: z.string().datetime(),
});
export type SearchMessageHit = z.infer<typeof SearchMessageHitSchema>;

export const SearchBotHitSchema = z.object({
  id: z.string().min(1),
  slug: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  avatar: BotAvatarSchema,
});
export type SearchBotHit = z.infer<typeof SearchBotHitSchema>;

export const SearchConversationHitSchema = z.object({
  id: z.string().min(1),
  kind: ConversationKindSchema,
  title: z.string().min(1),
  topic: z.string(),
  parentConversationId: z.string().nullable(),
  defaultResponderBotId: z.string().nullable(),
});
export type SearchConversationHit = z.infer<typeof SearchConversationHitSchema>;

export const SearchRoutineHitSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  enabled: z.boolean(),
  triggerKind: RoutineTriggerKindSchema,
});
export type SearchRoutineHit = z.infer<typeof SearchRoutineHitSchema>;

export const SearchServiceHitSchema = z.object({
  id: z.string().min(1),
  slug: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  runtime: ServiceRuntimeSchema,
  runtimeStatus: ServiceRuntimeStatusSchema,
  assignedPort: z.number().int().nullable(),
});
export type SearchServiceHit = z.infer<typeof SearchServiceHitSchema>;

export const SearchFileHitSchema = z.object({
  name: z.string().min(1),
  path: z.string().min(1),
  badge: FileBadgeSchema.optional(),
  isPrivate: z.boolean(),
  size: z.number().int().min(0).optional(),
  modifiedAt: z.string().datetime().optional(),
});
export type SearchFileHit = z.infer<typeof SearchFileHitSchema>;

export const SearchProjectHitSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  rootPath: z.string().min(1),
  defaultBranch: z.string().min(1),
});
export type SearchProjectHit = z.infer<typeof SearchProjectHitSchema>;

export const SearchCodeSessionHitSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  slug: z.string().min(1),
  status: CodeSessionStatusSchema,
  projectIds: z.array(z.string().min(1)),
});
export type SearchCodeSessionHit = z.infer<typeof SearchCodeSessionHitSchema>;

export const GlobalSearchResponseSchema = z.object({
  query: z.string(),
  messages: z.array(SearchMessageHitSchema),
  bots: z.array(SearchBotHitSchema),
  conversations: z.array(SearchConversationHitSchema),
  routines: z.array(SearchRoutineHitSchema),
  services: z.array(SearchServiceHitSchema),
  files: z.array(SearchFileHitSchema),
  projects: z.array(SearchProjectHitSchema).default([]),
  codeSessions: z.array(SearchCodeSessionHitSchema).default([]),
});
export type GlobalSearchResponse = z.infer<typeof GlobalSearchResponseSchema>;
