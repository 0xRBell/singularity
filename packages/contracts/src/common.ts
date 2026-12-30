import { z } from 'zod';

export const ActorKindSchema = z.enum([
  'human',
  'bot',
  'routine',
  'service',
  'connector',
  'harness',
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

export const CodeAutonomyPolicySchema = z.enum(['code_default', 'code_loose']);
export type CodeAutonomyPolicy = z.infer<typeof CodeAutonomyPolicySchema>;

const SafePathStringSchema = z
  .string()
  .trim()
  .min(1, 'Path cannot be empty')
  .refine((value) => !value.includes('\0'), 'Path must not contain null bytes');

const WorkspaceSettingsFieldsShape = {
  keepDaemonOnQuit: z.boolean(),
  launchAtLogin: z.boolean(),
  webhookPort: z.number().int().min(1024).max(65535),
  tunnelProvider: z.enum(['none', 'cloudflare', 'tailscale', 'ngrok']),
  tunnelConfig: z.record(z.string(), z.unknown()),
  userAgentsEnabled: z.boolean(),
  codeSpawnPause: z.number().int().min(1).max(100),
  botAutonomousCycleLimit: z.number().int().min(1).max(50),
  autoVacuumMergedPullRequests: z.boolean(),
  agentIdleVacuumHours: z.number().int().min(0).max(720),
  sessionRotation: SessionRotationPolicyOverrideSchema,
  mcpAllowedRoots: z.array(SafePathStringSchema),
  mcpDefaultAutonomyPolicy: CodeAutonomyPolicySchema,
  mcpAllowAutoPolicy: z.boolean(),
  mcpApprovalTimeoutSec: z.number().int().min(10).max(3600),
  mcpDefaultSyncTimeoutSec: z.number().int().min(5).max(300),
};

export const WorkspaceSettingsSchema = z.object({
  keepDaemonOnQuit: WorkspaceSettingsFieldsShape.keepDaemonOnQuit.default(true),
  launchAtLogin: WorkspaceSettingsFieldsShape.launchAtLogin.default(false),
  webhookPort: WorkspaceSettingsFieldsShape.webhookPort.default(43020),
  tunnelProvider: WorkspaceSettingsFieldsShape.tunnelProvider.default('none'),
  tunnelConfig: WorkspaceSettingsFieldsShape.tunnelConfig.default({}),
  userAgentsEnabled: WorkspaceSettingsFieldsShape.userAgentsEnabled.default(true),
  codeSpawnPause: WorkspaceSettingsFieldsShape.codeSpawnPause.default(8),
  botAutonomousCycleLimit: WorkspaceSettingsFieldsShape.botAutonomousCycleLimit.default(6),
  autoVacuumMergedPullRequests:
    WorkspaceSettingsFieldsShape.autoVacuumMergedPullRequests.default(true),
  agentIdleVacuumHours: WorkspaceSettingsFieldsShape.agentIdleVacuumHours.default(24),
  sessionRotation: SessionRotationPolicySchema.prefault({}).optional(),
  mcpAllowedRoots: WorkspaceSettingsFieldsShape.mcpAllowedRoots.default([]).optional(),
  mcpDefaultAutonomyPolicy: WorkspaceSettingsFieldsShape.mcpDefaultAutonomyPolicy
    .default('code_default')
    .optional(),
  mcpAllowAutoPolicy: WorkspaceSettingsFieldsShape.mcpAllowAutoPolicy.default(false).optional(),
  mcpApprovalTimeoutSec: WorkspaceSettingsFieldsShape.mcpApprovalTimeoutSec.default(300).optional(),
  mcpDefaultSyncTimeoutSec: WorkspaceSettingsFieldsShape.mcpDefaultSyncTimeoutSec
    .default(120)
    .optional(),
});
export type WorkspaceSettings = z.infer<typeof WorkspaceSettingsSchema>;

export const WorkspaceSettingsPatchSchema = z.object(WorkspaceSettingsFieldsShape).partial();
export type WorkspaceSettingsPatch = z.infer<typeof WorkspaceSettingsPatchSchema>;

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
  settings: WorkspaceSettingsPatchSchema.optional(),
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
