import { z } from 'zod';

export const CodeBriefSchema = z.object({
  goal: z.string().trim().min(1),
  projectId: z.string().min(1).optional(),
  baseBranch: z.string().trim().min(1).optional(),
  owns: z.array(z.string()),
  constraints: z.array(z.string()),
  acceptanceCheck: z.string().trim().min(1),
  sharedDecisions: z.array(z.string()),
});
export type CodeBrief = z.infer<typeof CodeBriefSchema>;

export const SpawnChildSpecSchema = z.object({
  title: z.string().trim().min(1).max(120),
  projectId: z.string().min(1).optional(),
  baseBranch: z.string().trim().min(1).optional(),
  providerProfileId: z.string().min(1).optional(),
  model: z.string().nullable().optional(),
  effort: z.string().nullable().optional(),
  brief: CodeBriefSchema,
});
export type SpawnChildSpec = z.infer<typeof SpawnChildSpecSchema>;

export const EditedSplitPayloadSchema = z.object({
  children: z.array(SpawnChildSpecSchema).min(1).max(12),
});
export type EditedSplitPayload = z.infer<typeof EditedSplitPayloadSchema>;

export const SpawnCodeSessionInputSchema = z.object({
  children: z.array(SpawnChildSpecSchema).min(1).max(12),
});
export type SpawnCodeSessionInput = z.infer<typeof SpawnCodeSessionInputSchema>;
