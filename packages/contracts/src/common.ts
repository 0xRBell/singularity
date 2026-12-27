import { z } from 'zod';

export const ActorKindSchema = z.enum([
  'human',
  'bot',
  'routine',
  'service',
  'connector',
]);
export type ActorKind = z.infer<typeof ActorKindSchema>;

export const ActorRefSchema = z.object({
  kind: ActorKindSchema,
  id: z.string().min(1),
  displayName: z.string().optional(),
});
export type ActorRef = z.infer<typeof ActorRefSchema>;

export const AutonomyModeSchema = z.enum(['ask', 'workspace_auto', 'full_auto']);
export type AutonomyMode = z.infer<typeof AutonomyModeSchema>;

export const PolicyRuleSchema = z.object({
  id: z.string().min(1),
  effect: z.enum(['allow', 'deny', 'ask']),
  category: z.enum(['shell_prefix', 'mcp_tool', 'path_glob', 'service_action']),
  pattern: z.string().min(1),
  note: z.string().optional(),
});
export type PolicyRule = z.infer<typeof PolicyRuleSchema>;

export const AutonomyPolicySchema = z.object({
  mode: AutonomyModeSchema.default('workspace_auto'),
  rules: z.array(PolicyRuleSchema).default([]),
});
export type AutonomyPolicy = z.infer<typeof AutonomyPolicySchema>;

export const DEFAULT_APP_BASE_PROMPT = [
  'Be concise, accurate, and transparent about actions taken.',
  'Never fabricate tool outputs, file contents, or external facts.',
  'Prefer deterministic scripts or existing Services for repetitive work.',
  'Respect workspace file boundaries and store sensitive personal scratch files inside your private/ directory.',
].join('\n');

const SessionRotationPolicyFieldsShape = {
  idleRotateHours: z.number().int().min(1).max(720).nullable(),
  maxTurnsPerSession: z.number().int().min(5).max(500).nullable(),
  distillMinTurns: z.number().int().min(1).max(50),
  handoffTailMessages: z.number().int().min(0).max(20),
};

export const SessionRotationPolicySchema = z.object({
  idleRotateHours: SessionRotationPolicyFieldsShape.idleRotateHours.default(24),
  maxTurnsPerSession: SessionRotationPolicyFieldsShape.maxTurnsPerSession.default(40),
  distillMinTurns: SessionRotationPolicyFieldsShape.distillMinTurns.default(4),
  handoffTailMessages: SessionRotationPolicyFieldsShape.handoffTailMessages.default(6),
});
export type SessionRotationPolicy = z.infer<typeof SessionRotationPolicySchema>;

export const SessionRotationPolicyOverrideSchema = z
  .object(SessionRotationPolicyFieldsShape)
  .partial();
export type SessionRotationPolicyOverride = z.infer<typeof SessionRotationPolicyOverrideSchema>;

export const WorkspaceSettingsSchema = z.object({
  keepDaemonOnQuit: z.boolean().default(true),
  launchAtLogin: z.boolean().default(false),
  webhookPort: z.number().int().min(1024).max(65535).default(43020),
  tunnelProvider: z.enum(['none', 'cloudflare', 'tailscale', 'ngrok']).default('none'),
  tunnelConfig: z.record(z.string(), z.unknown()).default({}),
  userAgentsEnabled: z.boolean().default(true),
  codeSpawnPause: z.number().int().min(1).max(100).default(8),
  botAutonomousCycleLimit: z.number().int().min(1).max(50).default(6),
  autoVacuumMergedPullRequests: z.boolean().default(true),
  agentIdleVacuumHours: z.number().int().min(0).max(720).default(24),
  sessionRotation: SessionRotationPolicySchema.prefault({}).optional(),
});
export type WorkspaceSettings = z.infer<typeof WorkspaceSettingsSchema>;

export const WorkspaceSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  rootPath: z.string().min(1),
  baseSystemPrompt: z.string().default(DEFAULT_APP_BASE_PROMPT),
  maxAutonomousHops: z.number().int().min(1).max(50).default(6),
  isolationGlobalEnabled: z.boolean().default(true),
  settings: WorkspaceSettingsSchema.prefault({}),
  initialized: z.boolean().default(false),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type Workspace = z.infer<typeof WorkspaceSchema>;

const SafePathStringSchema = z
  .string()
  .trim()
  .min(1, 'Path cannot be empty')
  .refine((value) => !value.includes('\0'), 'Path must not contain null bytes');

export const InitializeWorkspaceInputSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  rootPath: SafePathStringSchema.optional(),
  baseSystemPrompt: z.string().optional(),
  keepDaemonOnQuit: z.boolean().optional(),
  launchAtLogin: z.boolean().optional(),
});
export type InitializeWorkspaceInput = z.infer<typeof InitializeWorkspaceInputSchema>;

export const UpdateWorkspaceSettingsInputSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  baseSystemPrompt: z.string().optional(),
  maxAutonomousHops: z.number().int().min(1).max(50).optional(),
  isolationGlobalEnabled: z.boolean().optional(),
  settings: WorkspaceSettingsSchema.partial().optional(),
});
export type UpdateWorkspaceSettingsInput = z.infer<typeof UpdateWorkspaceSettingsInputSchema>;

export const StopAllResponseSchema = z.object({
  ok: z.boolean(),
  cancelledCount: z.number().int().min(0),
  stoppedBotTurns: z.number().int().min(0).optional(),
  stoppedCodeSessionTurns: z.number().int().min(0).optional(),
});
export type StopAllResponse = z.infer<typeof StopAllResponseSchema>;

export const StorageConfigSchema = z.object({
  adapter: z.string().min(1).default('sqlite'),
  sqlite: z
    .object({
      path: SafePathStringSchema.default('~/.singularity/singularity.db'),
    })
    .prefault({}),
});
export type StorageConfig = z.infer<typeof StorageConfigSchema>;

export const DaemonConfigSchema = z.object({
  host: z.string().min(1).default('127.0.0.1'),
  port: z.number().int().min(1024).max(65535).default(43010),
  workspaceRoot: SafePathStringSchema.optional(),
  storage: StorageConfigSchema.prefault({}),
});
export type DaemonConfig = z.infer<typeof DaemonConfigSchema>;
