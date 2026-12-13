import { z } from 'zod';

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
  failMode: z.enum(['fail_closed', 'fail_open']).default('fail_open'),
});
export type HookConfig = z.infer<typeof HookConfigSchema>;

export const PluginSecretDeclarationSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  required: z.boolean().default(true),
  description: z.string().optional(),
});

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
    .default({}),
});
export type PluginManifest = z.infer<typeof PluginManifestSchema>;

export const PluginRecordSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  pluginId: z.string().min(1),
  sourceKind: z.enum(['local', 'git', 'catalog']),
  sourceUri: z.string().min(1),
  version: z.string().min(1),
  enabled: z.boolean().default(true),
  manifest: PluginManifestSchema,
  installPath: z.string().min(1),
  installedAt: z.string().datetime(),
});
export type PluginRecord = z.infer<typeof PluginRecordSchema>;

export const McpServerRecordSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  pluginId: z.string().nullable().default(null),
  name: z.string().min(1),
  config: McpServerConfigSchema,
  enabled: z.boolean().default(true),
  lastHealth: z
    .object({
      ok: z.boolean(),
      checkedAt: z.string().datetime(),
      detail: z.string().optional(),
    })
    .nullable()
    .default(null),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type McpServerRecord = z.infer<typeof McpServerRecordSchema>;

export const SkillMetadataSchema = z.object({
  name: z.string().min(1),
  description: z.string(),
  path: z.string().min(1),
  sourceLayer: z.enum(['bot', 'workspace', 'plugin']),
  pluginId: z.string().optional(),
});
export type SkillMetadata = z.infer<typeof SkillMetadataSchema>;
