import { z } from 'zod';

export const PluginSourceKindSchema = z.enum(['local', 'git', 'catalog']);
export type PluginSourceKind = z.infer<typeof PluginSourceKindSchema>;

export const PluginFormatSchema = z.enum([
  'native',
  'claude-compat',
  'agents-compat',
  'skill-folder',
]);
export type PluginFormat = z.infer<typeof PluginFormatSchema>;

export const McpServerConfigSchema = z.discriminatedUnion('transport', [
  z.object({
    id: z.string().min(1),
    name: z.string().min(1).optional(),
    transport: z.literal('stdio'),
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    env: z.record(z.string(), z.string()).default({}),
  }),
  z.object({
    id: z.string().min(1),
    name: z.string().min(1).optional(),
    transport: z.literal('http'),
    url: z.string().url(),
    headers: z.record(z.string(), z.string()).default({}),
  }),
]);
export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;

export const HookEventSchema = z.enum([
  'before_turn',
  'after_turn',
  'before_tool',
  'after_tool',
  'on_message',
  'on_approval_requested',
  'on_routine_trigger',
]);
export type HookEvent = z.infer<typeof HookEventSchema>;

export const HookConfigSchema = z.object({
  event: HookEventSchema,
  matcher: z.string().optional(),
  command: z.string().min(1),
  timeoutMs: z.number().int().min(100).max(60_000).default(5_000),
  failMode: z.enum(['fail_closed', 'fail_open']).optional(),
});
export type HookConfig = z.infer<typeof HookConfigSchema>;

export const HookDecisionSchema = z.object({
  action: z.enum(['allow', 'deny', 'escalate', 'modify']),
  reason: z.string().optional(),
  patch: z.record(z.string(), z.unknown()).optional(),
});
export type HookDecision = z.infer<typeof HookDecisionSchema>;

export const PluginSecretDeclarationSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  required: z.boolean().default(true),
  description: z.string().optional(),
});
export type PluginSecretDeclaration = z.infer<typeof PluginSecretDeclarationSchema>;

export const PluginManifestSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  version: z.string().min(1),
  description: z.string().default(''),
  secrets: z.array(PluginSecretDeclarationSchema).default([]),
  contributes: z
    .object({
      mcpServers: z.array(McpServerConfigSchema).default([]),
      skills: z.array(z.string()).default([]),
      hooks: z.array(HookConfigSchema).default([]),
      drivers: z.array(z.record(z.string(), z.unknown())).default([]),
      connectors: z
        .array(
          z.object({
            id: z.string().min(1),
            entry: z.string().min(1),
            configSchema: z.string().optional(),
          }),
        )
        .default([]),
    })
    .prefault({}),
});
export type PluginManifest = z.infer<typeof PluginManifestSchema>;

export const PluginRecordSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  pluginId: z.string().min(1),
  sourceKind: PluginSourceKindSchema,
  sourceUri: z.string().min(1),
  version: z.string().min(1),
  enabled: z.boolean().default(true),
  manifest: PluginManifestSchema,
  installPath: z.string().min(1),
  installedAt: z.string().datetime(),
});
export type PluginRecord = z.infer<typeof PluginRecordSchema>;

export const PluginPreviewInputSchema = z.object({
  sourceKind: PluginSourceKindSchema,
  sourceUri: z.string().trim().min(1),
  pluginId: z.string().trim().min(1).optional(),
  ref: z.string().trim().min(1).optional(),
});
export type PluginPreviewInput = z.infer<typeof PluginPreviewInputSchema>;

export const CapabilityReviewMcpCommandSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).optional(),
  transport: z.enum(['stdio', 'http']),
  command: z.string().min(1).optional(),
  args: z.array(z.string()).optional(),
  url: z.string().url().optional(),
});
export type CapabilityReviewMcpCommand = z.infer<typeof CapabilityReviewMcpCommandSchema>;

export const CapabilityReviewSecretSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  required: z.boolean(),
  description: z.string().optional(),
  hasValue: z.boolean(),
});
export type CapabilityReviewSecret = z.infer<typeof CapabilityReviewSecretSchema>;

export const CapabilityReviewSchema = z.object({
  pluginId: z.string().min(1),
  name: z.string().min(1),
  version: z.string().min(1),
  description: z.string().default(''),
  sourceKind: PluginSourceKindSchema,
  sourceUri: z.string().min(1),
  format: PluginFormatSchema,
  requiresReview: z.boolean(),
  executables: z.object({
    mcpCommands: z.array(CapabilityReviewMcpCommandSchema).default([]),
    hooks: z.array(HookConfigSchema).default([]),
    connectors: z
      .array(
        z.object({
          id: z.string().min(1),
          entry: z.string().min(1),
        }),
      )
      .default([]),
    drivers: z.array(z.record(z.string(), z.unknown())).default([]),
  }),
  requestedSecrets: z.array(CapabilityReviewSecretSchema).default([]),
  skills: z.array(z.string()).default([]),
  hasAgentsRules: z.boolean().default(false),
  manifest: PluginManifestSchema,
});
export type CapabilityReview = z.infer<typeof CapabilityReviewSchema>;

export const InstallPluginInputSchema = z.object({
  sourceKind: PluginSourceKindSchema,
  sourceUri: z.string().trim().min(1),
  pluginId: z.string().trim().min(1).optional(),
  ref: z.string().trim().min(1).optional(),
  approvedCapabilities: z.boolean().optional(),
  enabled: z.boolean().optional(),
});
export type InstallPluginInput = z.infer<typeof InstallPluginInputSchema>;

export const UpdatePluginInputSchema = z.object({
  enabled: z.boolean().optional(),
});
export type UpdatePluginInput = z.infer<typeof UpdatePluginInputSchema>;

export const PluginCatalogEntrySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  version: z.string().min(1),
  description: z.string().optional(),
  sourceKind: z.enum(['local', 'git']),
  sourceUri: z.string().min(1),
  ref: z.string().min(1).optional(),
  tags: z.array(z.string()).optional(),
});
export type PluginCatalogEntry = z.infer<typeof PluginCatalogEntrySchema>;

export const PluginCatalogSchema = z.object({
  name: z.string().optional(),
  description: z.string().optional(),
  plugins: z.array(PluginCatalogEntrySchema).default([]),
});
export type PluginCatalog = z.infer<typeof PluginCatalogSchema>;

export const FetchPluginCatalogInputSchema = z.object({
  sourceUri: z.string().trim().min(1),
});
export type FetchPluginCatalogInput = z.infer<typeof FetchPluginCatalogInputSchema>;

export const McpHealthResultSchema = z.object({
  ok: z.boolean(),
  checkedAt: z.string().datetime(),
  detail: z.string().optional(),
  latencyMs: z.number().nonnegative().optional(),
  toolCount: z.number().int().nonnegative().optional(),
});
export type McpHealthResult = z.infer<typeof McpHealthResultSchema>;

export const McpServerRecordSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  pluginId: z.string().nullable().default(null),
  name: z.string().min(1),
  config: McpServerConfigSchema,
  enabled: z.boolean().default(true),
  lastHealth: McpHealthResultSchema.nullable().default(null),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type McpServerRecord = z.infer<typeof McpServerRecordSchema>;

export const CreateMcpServerInputSchema = z.object({
  name: z.string().trim().min(1),
  config: McpServerConfigSchema,
  enabled: z.boolean().optional(),
});
export type CreateMcpServerInput = z.infer<typeof CreateMcpServerInputSchema>;

export const UpdateMcpServerInputSchema = z.object({
  name: z.string().trim().min(1).optional(),
  config: McpServerConfigSchema.optional(),
  enabled: z.boolean().optional(),
});
export type UpdateMcpServerInput = z.infer<typeof UpdateMcpServerInputSchema>;

export const ImportMcpJsonServerEntrySchema = z.object({
  command: z.string().min(1).optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  url: z.string().url().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  transport: z.enum(['stdio', 'http']).optional(),
});
export type ImportMcpJsonServerEntry = z.infer<typeof ImportMcpJsonServerEntrySchema>;

export const ImportMcpJsonInputSchema = z.object({
  mcpServers: z.record(z.string().min(1), ImportMcpJsonServerEntrySchema),
});
export type ImportMcpJsonInput = z.infer<typeof ImportMcpJsonInputSchema>;

export const SkillSourceLayerSchema = z.enum(['bot', 'workspace', 'user', 'plugin']);
export type SkillSourceLayer = z.infer<typeof SkillSourceLayerSchema>;

export const SkillMetadataSchema = z.object({
  name: z.string().min(1),
  description: z.string(),
  path: z.string().min(1),
  sourceLayer: SkillSourceLayerSchema,
  pluginId: z.string().optional(),
});
export type SkillMetadata = z.infer<typeof SkillMetadataSchema>;

export const DiscoveredSkillSchema = SkillMetadataSchema.extend({
  botId: z.string().min(1).optional(),
  enabled: z.boolean(),
  shadowedBy: z.enum(['bot', 'workspace', 'user']).optional(),
});
export type DiscoveredSkill = z.infer<typeof DiscoveredSkillSchema>;

export const RulesScopeSchema = z.enum(['workspace', 'bot', 'user']);
export type RulesScope = z.infer<typeof RulesScopeSchema>;

export const RulesSourceSchema = z.object({
  path: z.string().min(1),
  label: z.string().min(1),
  byteSize: z.number().int().nonnegative(),
});
export type RulesSource = z.infer<typeof RulesSourceSchema>;

export const RulesDocumentSchema = z.object({
  scope: RulesScopeSchema,
  botId: z.string().min(1).optional(),
  botSlug: z.string().min(1).optional(),
  path: z.string().min(1),
  exists: z.boolean(),
  content: z.string(),
  updatedAt: z.string().datetime().nullable(),
  readOnly: z.boolean().default(false),
  truncated: z.boolean().default(false),
  sources: z.array(RulesSourceSchema).optional(),
});
export type RulesDocument = z.infer<typeof RulesDocumentSchema>;

export const UpdateRulesDocumentInputSchema = z.object({
  scope: RulesScopeSchema,
  botId: z.string().min(1).optional(),
  content: z.string(),
});
export type UpdateRulesDocumentInput = z.infer<typeof UpdateRulesDocumentInputSchema>;

export const SecretUsageSchema = z.object({
  kind: z.enum(['plugin', 'mcp', 'provider']),
  id: z.string().min(1),
  name: z.string().min(1),
});
export type SecretUsage = z.infer<typeof SecretUsageSchema>;

export const SecretMetadataSchema = z.object({
  ref: z.string().min(1),
  hasValue: z.boolean(),
  updatedAt: z.string().datetime().nullable(),
  usedBy: z.array(SecretUsageSchema).default([]),
});
export type SecretMetadata = z.infer<typeof SecretMetadataSchema>;

export const PutSecretInputSchema = z.object({
  value: z.string().min(1),
});
export type PutSecretInput = z.infer<typeof PutSecretInputSchema>;

export const UserLayerItemKindSchema = z.enum(['mcp', 'hooks', 'plugin']);
export type UserLayerItemKind = z.infer<typeof UserLayerItemKindSchema>;

export const UserLayerReviewStatusSchema = z.enum(['approved', 'pending_review', 'disabled']);
export type UserLayerReviewStatus = z.infer<typeof UserLayerReviewStatusSchema>;

export const UserLayerItemRecordSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  itemKey: z.string().min(1),
  kind: UserLayerItemKindSchema,
  enabled: z.boolean().default(true),
  approvedDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable()
    .default(null),
  approvedAt: z.string().datetime().nullable().default(null),
  updatedAt: z.string().datetime(),
});
export type UserLayerItemRecord = z.infer<typeof UserLayerItemRecordSchema>;

export const UserLayerWarningCodeSchema = z.enum([
  'symlink_denied',
  'symlink_loop',
  'parse_error',
  'rules_truncated',
  'plugin_shadowed',
  'mcp_shadowed',
]);
export type UserLayerWarningCode = z.infer<typeof UserLayerWarningCodeSchema>;

export const UserLayerWarningSchema = z.object({
  code: UserLayerWarningCodeSchema,
  path: z.string(),
  message: z.string(),
});
export type UserLayerWarning = z.infer<typeof UserLayerWarningSchema>;

export const UserLayerExecutableItemSchema = z.object({
  itemKey: z.string().min(1),
  kind: UserLayerItemKindSchema,
  name: z.string().min(1),
  sourcePath: z.string().min(1),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  status: UserLayerReviewStatusSchema,
  enabled: z.boolean(),
  approvedDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
  approvedAt: z.string().datetime().nullable(),
  shadowedBy: z.enum(['workspace', 'user_mcp']).optional(),
  review: CapabilityReviewSchema,
});
export type UserLayerExecutableItem = z.infer<typeof UserLayerExecutableItemSchema>;

export const UserLayerRulesSummarySchema = z.object({
  exists: z.boolean(),
  fileCount: z.number().int().nonnegative(),
  byteSize: z.number().int().nonnegative(),
  truncated: z.boolean(),
  sources: z.array(RulesSourceSchema).default([]),
});
export type UserLayerRulesSummary = z.infer<typeof UserLayerRulesSummarySchema>;

export const UserLayerSummarySchema = z.object({
  enabled: z.boolean(),
  rootPath: z.string().min(1),
  exists: z.boolean(),
  scannedAt: z.string().datetime(),
  skillCount: z.number().int().nonnegative(),
  rules: UserLayerRulesSummarySchema,
  executables: z.array(UserLayerExecutableItemSchema).default([]),
  warnings: z.array(UserLayerWarningSchema).default([]),
});
export type UserLayerSummary = z.infer<typeof UserLayerSummarySchema>;

export const ApproveUserLayerItemInputSchema = z.object({
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  enabled: z.boolean().optional(),
});
export type ApproveUserLayerItemInput = z.infer<typeof ApproveUserLayerItemInputSchema>;

export const UpdateUserLayerItemInputSchema = z.object({
  enabled: z.boolean(),
});
export type UpdateUserLayerItemInput = z.infer<typeof UpdateUserLayerItemInputSchema>;
