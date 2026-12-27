import { z } from 'zod';

export const CodeBriefDeliverySchema = z.enum([
  'open_pr',
  'draft_pr',
  'branch_only',
  'none',
]);
export type CodeBriefDelivery = z.infer<typeof CodeBriefDeliverySchema>;

export const CodeBriefSchema = z.object({
  goal: z.string().trim().min(1),
  projectId: z.string().min(1).optional(),
  baseBranch: z.string().trim().min(1).optional(),
  owns: z.array(z.string()),
  constraints: z.array(z.string()),
  acceptanceCheck: z.string().trim().min(1),
  sharedDecisions: z.array(z.string()),
  skills: z.array(z.string().trim().min(1)).default([]).optional(),
  delivery: CodeBriefDeliverySchema.optional(),
});
export type CodeBrief = z.infer<typeof CodeBriefSchema>;

export const SpawnChildSpecSchema = z.object({
  title: z.string().trim().min(1).max(120),
  projectId: z.string().min(1).optional(),
  baseBranch: z.string().trim().min(1).optional(),
  branch: z.string().trim().min(1).optional(),
  providerProfileId: z.string().min(1).optional(),
  model: z.string().nullable().optional(),
  effort: z.string().nullable().optional(),
  brief: CodeBriefSchema,
});
export type SpawnChildSpec = z.infer<typeof SpawnChildSpecSchema>;

export const BotDispatchSessionSpecSchema = SpawnChildSpecSchema;
export type BotDispatchSessionSpec = z.infer<typeof BotDispatchSessionSpecSchema>;

export const BotDispatchInputSchema = z.object({
  sessions: z.array(BotDispatchSessionSpecSchema).min(1).max(12),
});
export type BotDispatchInput = z.infer<typeof BotDispatchInputSchema>;

export const EditedSplitPayloadSchema = z.object({
  children: z.array(SpawnChildSpecSchema).min(1).max(12),
});
export type EditedSplitPayload = z.infer<typeof EditedSplitPayloadSchema>;

export const SpawnCodeSessionInputSchema = z.object({
  children: z.array(SpawnChildSpecSchema).min(1).max(12),
});
export type SpawnCodeSessionInput = z.infer<typeof SpawnCodeSessionInputSchema>;
