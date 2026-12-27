import { z } from 'zod';
import { AutonomyPolicySchema, SessionRotationPolicyOverrideSchema } from './common.js';

export const HORIZON_AVATAR_VARIANTS = [
  'classic',
  'cobalt',
  'sage',
  'ember',
  'nebula',
  'midnight',
  'solar',
  'rose',
] as const;

export const HorizonAvatarVariantSchema = z.enum(HORIZON_AVATAR_VARIANTS);
export type HorizonAvatarVariant = z.infer<typeof HorizonAvatarVariantSchema>;

export const MAX_IMAGE_AVATAR_DATA_URL_LENGTH = 600_000;
export const MAX_GENERATED_AVATAR_DATA_URL_LENGTH = 6_000_000;
const SAFE_IMAGE_AVATAR_DATA_URL_RE =
  /^data:image\/(?:png|jpeg|jpg|webp|gif|svg\+xml);base64,[A-Za-z0-9+/=]+$/;

export const BotAvatarSchema = z
  .object({
    kind: z.enum(['horizon', 'image', 'icon', 'emoji']),
    value: z.string().min(1),
    accentToken: z.string().optional(),
  })
  .superRefine((avatar, ctx) => {
    if (avatar.kind === 'image') {
      if (avatar.value.length > MAX_IMAGE_AVATAR_DATA_URL_LENGTH) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['value'],
          message: 'Avatar image data URL exceeds maximum allowed size',
        });
        return;
      }
      if (!SAFE_IMAGE_AVATAR_DATA_URL_RE.test(avatar.value)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['value'],
          message:
            'Avatar image must be a valid base64 image data URL (PNG, JPEG, WebP, GIF, or SVG)',
        });
      }
    } else if (avatar.value.length > 128) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['value'],
        message: 'Avatar value is too long',
      });
    }
  });
export type BotAvatar = z.infer<typeof BotAvatarSchema>;

/** Body silhouettes stored as the first segment of a horizon avatar value. */
export const MASCOT_BODY_IDS = [
  'classic',
  'cube',
  'antenna',
  'catear',
  'headphones',
  'pill',
  'hex',
  'halo',
] as const;
export type MascotBodyId = (typeof MASCOT_BODY_IDS)[number];

/** Visor expressions stored as the second segment of a horizon avatar value. */
export const MASCOT_FACE_IDS = [
  'happy',
  'focused',
  'upbeat',
  'curious',
  'wink',
  'chill',
  'starry',
  'thinking',
] as const;
export type MascotFaceId = (typeof MASCOT_FACE_IDS)[number];

/** Sprite colors stored as the third segment of a horizon avatar value. */
export const MASCOT_COLOR_IDS = [
  'pearl',
  'cobalt',
  'mint',
  'coral',
  'violet',
  'emerald',
  'amber',
  'rose',
] as const;
export type MascotColorId = (typeof MASCOT_COLOR_IDS)[number];

function pickMascotId<T extends string>(items: readonly T[], rng: () => number): T {
  const index = Math.min(items.length - 1, Math.max(0, Math.floor(rng() * items.length)));
  const picked = items[index];
  if (picked === undefined) {
    throw new Error('Cannot pick a mascot id from an empty list');
  }
  return picked;
}

/** Random `body:face:color` horizon avatar used when a Bot is created without a chosen look. */
export function randomMascotHorizonAvatar(rng: () => number = Math.random): BotAvatar {
  return {
    kind: 'horizon',
    value: `${pickMascotId(MASCOT_BODY_IDS, rng)}:${pickMascotId(MASCOT_FACE_IDS, rng)}:${pickMascotId(MASCOT_COLOR_IDS, rng)}`,
  };
}

export const AvatarGenerationStyleSchema = z.enum([
  'illustrated',
  'mascot',
  'minimalist',
  'photorealistic',
]);
export type AvatarGenerationStyle = z.infer<typeof AvatarGenerationStyleSchema>;

export const GenerateBotAvatarInputSchema = z.object({
  prompt: z.string().trim().min(1).max(400),
  style: AvatarGenerationStyleSchema.default('illustrated'),
  providerProfileId: z.string().min(1).optional(),
  botName: z.string().trim().max(80).optional(),
});
export type GenerateBotAvatarInput = z.infer<typeof GenerateBotAvatarInputSchema>;

export const GenerateBotAvatarResponseSchema = z.object({
  avatar: z.object({
    kind: z.literal('image'),
    value: z
      .string()
      .min(1)
      .max(MAX_GENERATED_AVATAR_DATA_URL_LENGTH)
      .regex(
        SAFE_IMAGE_AVATAR_DATA_URL_RE,
        'Generated avatar must be a valid base64 image data URL',
      ),
  }),
  engine: z.string().min(1),
  note: z.string().optional(),
});
export type GenerateBotAvatarResponse = z.infer<typeof GenerateBotAvatarResponseSchema>;

export const BotSlugSchema = z
  .string()
  .min(1)
  .max(32)
  .regex(/^[a-z0-9][a-z0-9_-]*$/, 'Slug must be lowercase alphanumeric with - or _');

export const MemoryGardeningPolicySchema = z.object({
  enabled: z.boolean().default(true),
  cron: z.string().trim().min(1).default('0 3 * * 0'),
  notifyOnContradictions: z.boolean().default(true),
});
export type MemoryGardeningPolicy = z.infer<typeof MemoryGardeningPolicySchema>;

export const BotMemorySettingsSchema = z.object({
  rotationOverride: SessionRotationPolicyOverrideSchema.nullable().default(null),
  gardening: MemoryGardeningPolicySchema.prefault({}),
});
export type BotMemorySettings = z.infer<typeof BotMemorySettingsSchema>;

export const UpdateBotMemorySettingsInputSchema = z.object({
  rotationOverride: SessionRotationPolicyOverrideSchema.nullable().optional(),
  gardening: MemoryGardeningPolicySchema.partial().optional(),
});
export type UpdateBotMemorySettingsInput = z.infer<typeof UpdateBotMemorySettingsInputSchema>;

export const MemoryGardenRunStatusSchema = z.enum([
  'running',
  'completed',
  'failed',
  'skipped',
]);
export type MemoryGardenRunStatus = z.infer<typeof MemoryGardenRunStatusSchema>;

export const MemoryGardenRunTriggerSchema = z.enum(['scheduled', 'manual']);
export type MemoryGardenRunTrigger = z.infer<typeof MemoryGardenRunTriggerSchema>;

export const MemoryGardenRunSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  botId: z.string().min(1),
  trigger: MemoryGardenRunTriggerSchema,
  status: MemoryGardenRunStatusSchema,
  summary: z.string().default(''),
  filesUpdated: z.number().int().min(0).default(0),
  filesArchived: z.number().int().min(0).default(0),
  contradictionsFlagged: z.number().int().min(0).default(0),
  error: z.string().nullable().default(null),
  startedAt: z.string().datetime(),
  finishedAt: z.string().datetime().nullable().default(null),
});
export type MemoryGardenRun = z.infer<typeof MemoryGardenRunSchema>;

export const BotSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  slug: BotSlugSchema,
  name: z.string().min(1).max(80),
  description: z.string().default(''),
  avatar: BotAvatarSchema,
  defaultProviderProfileId: z.string().min(1),
  defaultModel: z.string().nullable().default(null),
  defaultReasoningLevel: z.string().nullable().optional(),
  defaultCodeProviderProfileId: z.string().min(1).nullable().optional(),
  defaultCodeModel: z.string().nullable().optional(),
  defaultCodeReasoningLevel: z.string().nullable().optional(),
  instructions: z.string().default(''),
  overrideBasePrompt: z.boolean().default(false),
  autonomyPolicy: AutonomyPolicySchema.prefault({}),
  isolationEnabled: z.boolean().default(true),
  mcpOverrides: z.record(z.string(), z.boolean()).default({}),
  skillOverrides: z.record(z.string(), z.boolean()).default({}),
  memorySettings: BotMemorySettingsSchema.prefault({}).optional(),
  lastGardenedAt: z.string().datetime().nullable().default(null).optional(),
  lastGardenSummary: z.string().nullable().default(null).optional(),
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
  defaultReasoningLevel: z.string().nullable().optional(),
  defaultCodeProviderProfileId: z.string().min(1).nullable().optional(),
  defaultCodeModel: z.string().nullable().optional(),
  defaultCodeReasoningLevel: z.string().nullable().optional(),
  instructions: z.string().optional(),
  overrideBasePrompt: z.boolean().optional(),
  autonomyPolicy: AutonomyPolicySchema.optional(),
  isolationEnabled: z.boolean().optional(),
  mcpOverrides: z.record(z.string(), z.boolean()).optional(),
  skillOverrides: z.record(z.string(), z.boolean()).optional(),
  memorySettings: BotMemorySettingsSchema.optional(),
});
export type CreateBotInput = z.infer<typeof CreateBotInputSchema>;

export const UpdateBotInputSchema = CreateBotInputSchema.partial().extend({
  memorySettings: UpdateBotMemorySettingsInputSchema.optional(),
});
export type UpdateBotInput = z.infer<typeof UpdateBotInputSchema>;

export const BotMemoryOverviewSchema = z.object({
  indexPath: z.string().min(1),
  indexContent: z.string(),
  indexChars: z.number().int().min(0),
  indexMaxChars: z.number().int().min(1),
  activeFiles: z.array(z.string()),
  activeFilesCap: z.number().int().min(1),
  archiveFiles: z.array(z.string()),
  budgetPressure: z.boolean(),
  memorySettings: BotMemorySettingsSchema,
  lastGardenedAt: z.string().datetime().nullable(),
  lastGardenSummary: z.string().nullable(),
  recentRuns: z.array(MemoryGardenRunSchema),
});
export type BotMemoryOverview = z.infer<typeof BotMemoryOverviewSchema>;

export const BotMemoryFileResponseSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
  byteSize: z.number().int().min(0),
  updatedAt: z.string().datetime(),
});
export type BotMemoryFileResponse = z.infer<typeof BotMemoryFileResponseSchema>;

export const PutBotMemoryFileInputSchema = z.object({
  path: z.string().trim().min(1),
  content: z.string(),
});
export type PutBotMemoryFileInput = z.infer<typeof PutBotMemoryFileInputSchema>;

export const PutBotMemoryFileResponseSchema = z.object({
  path: z.string().min(1),
  byteSize: z.number().int().min(0),
  updatedAt: z.string().datetime(),
});
export type PutBotMemoryFileResponse = z.infer<typeof PutBotMemoryFileResponseSchema>;

export const DeleteBotMemoryFileResponseSchema = z.object({
  ok: z.boolean(),
  archivedPath: z.string().optional(),
});
export type DeleteBotMemoryFileResponse = z.infer<typeof DeleteBotMemoryFileResponseSchema>;

export const TriggerMemoryGardenResponseSchema = z.object({
  run: MemoryGardenRunSchema,
});
export type TriggerMemoryGardenResponse = z.infer<typeof TriggerMemoryGardenResponseSchema>;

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
