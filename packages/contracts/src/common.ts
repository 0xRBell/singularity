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

export const WorkspaceSettingsSchema = z.object({
  keepDaemonOnQuit: z.boolean().default(true),
  launchAtLogin: z.boolean().default(false),
  webhookPort: z.number().int().min(1024).max(65535).default(43020),
  tunnelProvider: z.enum(['none', 'cloudflare', 'tailscale', 'ngrok']).default('none'),
  tunnelConfig: z.record(z.string(), z.unknown()).default({}),
});
export type WorkspaceSettings = z.infer<typeof WorkspaceSettingsSchema>;

export const WorkspaceSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  rootPath: z.string().min(1),
  baseSystemPrompt: z.string().default(DEFAULT_APP_BASE_PROMPT),
  maxAutonomousHops: z.number().int().min(1).max(50).default(6),
  isolationGlobalEnabled: z.boolean().default(true),
  settings: WorkspaceSettingsSchema.default({}),
  initialized: z.boolean().default(false),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type Workspace = z.infer<typeof WorkspaceSchema>;
