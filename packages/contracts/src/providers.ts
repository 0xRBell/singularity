import { z } from 'zod';
import { ApprovalCategorySchema } from './approvals.js';
import { ChecklistItemStatusSchema } from './checklists.js';

export const DriverCapabilitiesSchema = z.object({
  supportsLoadSession: z.boolean().default(false),
  supportsSystemPrompt: z.enum(['none', 'append', 'override']).default('none'),
  supportsMcpStdio: z.boolean().default(true),
  supportsMcpHttp: z.boolean().default(false),
  supportsMultimodal: z.boolean().default(false),
  supportsModelSelection: z.boolean().default(false),
  supportsReasoningSelection: z.boolean().optional(),
  supportsCodeMode: z.boolean().optional(),
  supportsPermissionRequests: z.boolean().default(true),
});
export type DriverCapabilities = z.infer<typeof DriverCapabilitiesSchema>;

export const ProviderReasoningOptionSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
});
export type ProviderReasoningOption = z.infer<typeof ProviderReasoningOptionSchema>;

export const ProviderModelOptionSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  supportsReasoning: z.boolean().optional(),
  defaultReasoningLevel: z.string().nullable().optional(),
  reasoningLevels: z.array(ProviderReasoningOptionSchema).optional(),
});
export type ProviderModelOption = z.infer<typeof ProviderModelOptionSchema>;

export const ProviderModelCatalogSchema = z.object({
  modelConfigId: z.string().nullable().default(null),
  currentModelId: z.string().nullable().default(null),
  models: z.array(ProviderModelOptionSchema).default([]),
  reasoningConfigId: z.string().nullable().default(null),
  reasoningLabel: z.string().nullable().default(null),
  currentReasoningLevel: z.string().nullable().default(null),
  reasoningLevels: z.array(ProviderReasoningOptionSchema).default([]),
  probedAt: z.string().datetime().nullable().default(null),
});
export type ProviderModelCatalog = z.infer<typeof ProviderModelCatalogSchema>;

export const AuthStatusSchema = z.enum([
  'unknown',
  'authenticated',
  'needs_login',
  'error',
]);
export type AuthStatus = z.infer<typeof AuthStatusSchema>;

export const ProviderProfileSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  driverId: z.string().min(1),
  name: z.string().min(1),
  commandOverride: z.string().nullable().default(null),
  args: z.array(z.string()).default([]),
  defaultModel: z.string().nullable().default(null),
  defaultReasoningLevel: z.string().nullable().optional(),
  childDefaultModel: z.string().nullable().default(null),
  childDefaultReasoningLevel: z.string().nullable().optional(),
  providerDirs: z.array(z.string().trim().min(1)).nullable().optional(),
  envSecretRefs: z.record(z.string(), z.string()).default({}),
  capabilities: DriverCapabilitiesSchema.prefault({}),
  modelCatalog: ProviderModelCatalogSchema.optional(),
  authStatus: AuthStatusSchema.default('unknown'),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type ProviderProfile = z.infer<typeof ProviderProfileSchema>;

export const CreateProviderProfileInputSchema = z.object({
  driverId: z.string().trim().min(1),
  name: z.string().trim().min(1).max(120),
  commandOverride: z.string().trim().min(1).nullable().optional(),
  args: z.array(z.string()).optional(),
  defaultModel: z.string().trim().min(1).nullable().optional(),
  defaultReasoningLevel: z.string().trim().min(1).nullable().optional(),
  childDefaultModel: z.string().trim().min(1).nullable().optional(),
  childDefaultReasoningLevel: z.string().trim().min(1).nullable().optional(),
  providerDirs: z.array(z.string().trim().min(1)).nullable().optional(),
  envSecretRefs: z.record(z.string(), z.string()).optional(),
});
export type CreateProviderProfileInput = z.infer<typeof CreateProviderProfileInputSchema>;

export const ListProviderProfilesResponseSchema = z.object({
  profiles: z.array(ProviderProfileSchema),
});
export type ListProviderProfilesResponse = z.infer<typeof ListProviderProfilesResponseSchema>;

export const UpdateProviderProfileInputSchema = CreateProviderProfileInputSchema.partial().extend({
  capabilities: DriverCapabilitiesSchema.optional(),
  modelCatalog: ProviderModelCatalogSchema.optional(),
  authStatus: AuthStatusSchema.optional(),
});
export type UpdateProviderProfileInput = z.infer<typeof UpdateProviderProfileInputSchema>;

export const DriverDetectionResultSchema = z.object({
  driverId: z.string().min(1),
  installed: z.boolean(),
  binaryPath: z.string().optional(),
  version: z.string().optional(),
  adapterAvailable: z.boolean().optional(),
});
export type DriverDetectionResult = z.infer<typeof DriverDetectionResultSchema>;

export const DetectedDriverInfoSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1),
  transport: z.enum(['acp-stdio', 'custom']),
  detection: DriverDetectionResultSchema,
  authStatus: AuthStatusSchema.default('unknown'),
  defaultCommand: z.string().optional(),
  defaultArgs: z.array(z.string()).default([]),
  defaultProviderDirs: z.array(z.string()).default([]),
});
export type DetectedDriverInfo = z.infer<typeof DetectedDriverInfoSchema>;

export const ListDriversResponseSchema = z.object({
  drivers: z.array(DetectedDriverInfoSchema),
});
export type ListDriversResponse = z.infer<typeof ListDriversResponseSchema>;

export const TestProviderProfileResponseSchema = z.object({
  ok: z.boolean(),
  profile: ProviderProfileSchema,
  models: z.array(z.string()).default([]),
  modelCatalog: ProviderModelCatalogSchema.optional(),
  error: z.string().optional(),
  latencyMs: z.number().optional(),
});
export type TestProviderProfileResponse = z.infer<typeof TestProviderProfileResponseSchema>;

export const AuthFlowSpecSchema = z.object({
  kind: z.enum(['acp-authenticate', 'pty-command', 'already_authenticated']),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  authUrl: z.string().optional(),
});
export type AuthFlowSpecContract = z.infer<typeof AuthFlowSpecSchema>;

export const StartProviderAuthResponseSchema = z.object({
  profileId: z.string().min(1).optional(),
  authFlow: AuthFlowSpecSchema.optional(),
  kind: z.enum(['acp-authenticate', 'pty-command', 'already_authenticated']).optional(),
  authUrl: z.string().optional(),
  ptySessionId: z.string().optional(),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
});
export type StartProviderAuthResponse = z.infer<typeof StartProviderAuthResponseSchema>;

export const TurnEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('turn.started') }),
  z.object({ type: z.literal('turn.completed') }),
  z.object({ type: z.literal('turn.interrupted'), reason: z.string().optional() }),
  z.object({ type: z.literal('turn.failed'), error: z.string(), code: z.string().optional() }),
  z.object({ type: z.literal('message.delta'), delta: z.string() }),
  z.object({ type: z.literal('thought.delta'), delta: z.string() }),
  z.object({
    type: z.literal('plan.updated'),
    steps: z.array(
      z.object({
        title: z.string(),
        status: ChecklistItemStatusSchema,
      }),
    ),
  }),
  z.object({
    type: z.literal('tool.started'),
    callId: z.string(),
    name: z.string(),
    input: z.unknown().optional(),
  }),
  z.object({
    type: z.literal('tool.output'),
    callId: z.string(),
    output: z.string(),
  }),
  z.object({
    type: z.literal('tool.completed'),
    callId: z.string(),
    status: z.enum(['completed', 'failed', 'denied']),
    output: z.string().optional(),
    durationMs: z.number().optional(),
  }),
  z.object({
    type: z.literal('diff.proposed'),
    path: z.string(),
    unifiedDiff: z.string(),
  }),
  z.object({
    type: z.literal('approval.requested'),
    requestId: z.string(),
    category: ApprovalCategorySchema,
    title: z.string(),
    payload: z.record(z.string(), z.unknown()).default({}),
  }),
  z.object({
    type: z.literal('approval.resolved'),
    requestId: z.string(),
    decision: z.enum(['approve_once', 'approve_always', 'deny']),
  }),
]);
export type TurnEvent = z.infer<typeof TurnEventSchema>;

export const SessionContextTypeSchema = z.enum([
  'direct_chat',
  'channel',
  'thread',
  'routine_run',
  'code_session',
]);
export type SessionContextType = z.infer<typeof SessionContextTypeSchema>;

export const SessionStateSchema = z.enum(['warm', 'parked', 'closed']);
export type SessionState = z.infer<typeof SessionStateSchema>;

export const SessionPointerSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  botId: z.string().min(1).nullable(),
  contextType: SessionContextTypeSchema,
  contextId: z.string().min(1),
  providerProfileId: z.string().min(1),
  acpSessionId: z.string().nullable().default(null),
  state: SessionStateSchema.default('parked'),
  turnCount: z.number().int().min(0).default(0).optional(),
  rotatedAt: z.string().datetime().nullable().default(null).optional(),
  lastRotatedMessageId: z.string().nullable().default(null).optional(),
  lastActiveAt: z.string().datetime(),
  createdAt: z.string().datetime(),
});
export type SessionPointer = z.infer<typeof SessionPointerSchema>;
