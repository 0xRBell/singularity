import { z } from 'zod';
import { AutonomyPolicySchema } from './common.js';

export const BotAvatarSchema = z.object({
  kind: z.enum(['icon', 'emoji', 'image']),
  value: z.string().min(1),
  accentToken: z.string().optional(),
});
export type BotAvatar = z.infer<typeof BotAvatarSchema>;

export const BotSlugSchema = z
  .string()
  .min(1)
  .max(32)
  .regex(/^[a-z0-9][a-z0-9_-]*$/, 'Slug must be lowercase alphanumeric with - or _');

export const BotSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  slug: BotSlugSchema,
  name: z.string().min(1).max(80),
  description: z.string().default(''),
  avatar: BotAvatarSchema,
  defaultProviderProfileId: z.string().min(1),
  defaultModel: z.string().nullable().default(null),
  instructions: z.string().default(''),
  overrideBasePrompt: z.boolean().default(false),
  autonomyPolicy: AutonomyPolicySchema.default({}),
  isolationEnabled: z.boolean().default(true),
  mcpOverrides: z.record(z.string(), z.boolean()).default({}),
  skillOverrides: z.record(z.string(), z.boolean()).default({}),
  archivedAt: z.string().datetime().nullable().default(null),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type Bot = z.infer<typeof BotSchema>;

export const CreateBotInputSchema = z.object({
  slug: BotSlugSchema,
  name: z.string().trim().min(1).max(80),
  description: z.string().optional(),
  avatar: BotAvatarSchema,
  defaultProviderProfileId: z.string().min(1),
  defaultModel: z.string().nullable().optional(),
  instructions: z.string().optional(),
  overrideBasePrompt: z.boolean().optional(),
  autonomyPolicy: AutonomyPolicySchema.optional(),
  isolationEnabled: z.boolean().optional(),
  mcpOverrides: z.record(z.string(), z.boolean()).optional(),
  skillOverrides: z.record(z.string(), z.boolean()).optional(),
});
export type CreateBotInput = z.infer<typeof CreateBotInputSchema>;

export const UpdateBotInputSchema = CreateBotInputSchema.partial();
export type UpdateBotInput = z.infer<typeof UpdateBotInputSchema>;

export const ListBotsResponseSchema = z.object({
  bots: z.array(BotSchema),
});
export type ListBotsResponse = z.infer<typeof ListBotsResponseSchema>;

export const BotRuntimeStatusSchema = z.enum([
  'idle',
  'thinking',
  'waiting_approval',
  'error',
]);
export type BotRuntimeStatus = z.infer<typeof BotRuntimeStatusSchema>;
