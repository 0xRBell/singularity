import { z } from 'zod';

const optionalTokenCount = z.number().finite().nonnegative().optional();

export const TurnUsageSchema = z
  .object({
    inputTokens: optionalTokenCount,
    outputTokens: optionalTokenCount,
    cachedReadTokens: optionalTokenCount,
    cacheCreationTokens: optionalTokenCount,
    cachedWriteTokens: optionalTokenCount,
    reasoningTokens: optionalTokenCount,
    thoughtTokens: optionalTokenCount,
    totalTokens: optionalTokenCount,
    modelCalls: optionalTokenCount,
    numTurns: optionalTokenCount,
    /** Present only when the Driver reported a complete cost. Absence means unknown. */
    costUsd: z.number().finite().nonnegative().optional(),
  })
  .refine(
    (value) =>
      value.inputTokens !== undefined ||
      value.outputTokens !== undefined ||
      value.cachedReadTokens !== undefined ||
      value.cacheCreationTokens !== undefined ||
      value.cachedWriteTokens !== undefined ||
      value.reasoningTokens !== undefined ||
      value.thoughtTokens !== undefined ||
      value.totalTokens !== undefined ||
      value.modelCalls !== undefined ||
      value.numTurns !== undefined ||
      value.costUsd !== undefined,
    { message: 'Turn usage must include at least one reported field' },
  );
export type TurnUsage = z.infer<typeof TurnUsageSchema>;

export const ContextUsageCostSchema = z.object({
  amount: z.number().finite(),
  currency: z.string().min(1),
});
export type ContextUsageCost = z.infer<typeof ContextUsageCostSchema>;

/** Session context fill from ACP `usage_update`. Not account quota. */
export const ContextUsageSchema = z.object({
  used: z.number().finite().nonnegative(),
  size: z.number().finite().nonnegative(),
  cost: ContextUsageCostSchema.optional(),
});
export type ContextUsage = z.infer<typeof ContextUsageSchema>;

export const ProviderQuotaBucketSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1).optional(),
  remainingFraction: z.number().finite().min(0).max(1).optional(),
  remaining: z.number().finite().optional(),
  limit: z.number().finite().optional(),
  resetAt: z.string().min(1).optional(),
});
export type ProviderQuotaBucket = z.infer<typeof ProviderQuotaBucketSchema>;

export const ProviderQuotaPayAsYouGoSchema = z.object({
  mode: z.string().min(1).optional(),
  usedCents: z.number().finite().optional(),
  limitCents: z.number().finite().optional(),
});
export type ProviderQuotaPayAsYouGo = z.infer<typeof ProviderQuotaPayAsYouGoSchema>;

export const ProviderQuotaSchema = z.object({
  status: z.enum(['available', 'unavailable']),
  creditUsagePercent: z.number().finite().optional(),
  currentPeriod: z.string().min(1).optional(),
  prepaidBalance: z.number().finite().optional(),
  subscriptionTier: z.string().min(1).optional(),
  onDemandEnabled: z.boolean().optional(),
  resetAt: z.string().min(1).optional(),
  payAsYouGo: ProviderQuotaPayAsYouGoSchema.optional(),
  buckets: z.array(ProviderQuotaBucketSchema).optional(),
});
export type ProviderQuota = z.infer<typeof ProviderQuotaSchema>;

export const UNAVAILABLE_PROVIDER_QUOTA: ProviderQuota = { status: 'unavailable' };

export const ProviderUsagePointSchema = z.object({
  messageId: z.string().min(1),
  providerProfileId: z.string().min(1),
  source: z.enum(['conversation', 'code_session']),
  recordedAt: z.string().datetime(),
  usage: TurnUsageSchema,
});
export type ProviderUsagePoint = z.infer<typeof ProviderUsagePointSchema>;

export const ProviderContextSnapshotSchema = z.object({
  providerProfileId: z.string().min(1),
  workspaceId: z.string().min(1),
  used: z.number().finite().nonnegative(),
  size: z.number().finite().nonnegative(),
  cost: ContextUsageCostSchema.nullable().default(null),
  updatedAt: z.string().datetime(),
});
export type ProviderContextSnapshot = z.infer<typeof ProviderContextSnapshotSchema>;

export const ProviderUsagePanelSchema = z.object({
  providerProfileId: z.string().min(1),
  name: z.string().min(1),
  driverId: z.string().min(1),
  series: z.array(ProviderUsagePointSchema),
  latestContext: ProviderContextSnapshotSchema.nullable(),
  quota: ProviderQuotaSchema,
});
export type ProviderUsagePanel = z.infer<typeof ProviderUsagePanelSchema>;

export const ProviderUsageDashboardSchema = z.object({
  workspaceId: z.string().min(1),
  profiles: z.array(ProviderUsagePanelSchema),
});
export type ProviderUsageDashboard = z.infer<typeof ProviderUsageDashboardSchema>;
