import { z } from 'zod';
import { ApprovalCategorySchema } from './approvals.js';
import { CodeSessionRuntimeStateSchema, CodeSessionStatusSchema } from './code-sessions.js';
import { ActorKindSchema, CodeAutonomyPolicySchema } from './common.js';
import { AuthStatusSchema, ProviderModelCatalogSchema } from './providers.js';

const SafeCwdSchema = z
  .string()
  .trim()
  .min(1, 'Path cannot be empty')
  .refine((value) => !value.includes('\0'), 'Path must not contain null bytes');

export const AgentRunStatusSchema = z.enum([
  'running',
  'waiting_approval',
  'completed',
  'failed',
  'cancelled',
  'interrupted',
]);
export type AgentRunStatus = z.infer<typeof AgentRunStatusSchema>;

export const AGENT_RUN_TERMINAL_STATUSES = [
  'completed',
  'failed',
  'cancelled',
  'interrupted',
] as const satisfies readonly AgentRunStatus[];

const TERMINAL_AGENT_RUN_STATUS_SET: ReadonlySet<AgentRunStatus> = new Set(
  AGENT_RUN_TERMINAL_STATUSES,
);

export function isTerminalAgentRunStatus(status: AgentRunStatus): boolean {
  return TERMINAL_AGENT_RUN_STATUS_SET.has(status);
}

export const AgentRunSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  codeSessionId: z.string().min(1),
  turnId: z.string().min(1),
  initiatorKind: ActorKindSchema,
  initiatorId: z.string().min(1).nullable().default(null),
  status: AgentRunStatusSchema,
  output: z.string().nullable().default(null),
  stopReason: z.string().nullable().default(null),
  error: z.string().nullable().default(null),
  durationMs: z.number().int().min(0).default(0),
  toolCallCount: z.number().int().min(0).default(0),
  startedAt: z.string().datetime(),
  completedAt: z.string().datetime().nullable().default(null),
  updatedAt: z.string().datetime(),
});
export type AgentRun = z.infer<typeof AgentRunSchema>;

export const PendingApprovalSummarySchema = z.object({
  id: z.string().min(1),
  category: ApprovalCategorySchema,
  title: z.string().min(1),
});
export type PendingApprovalSummary = z.infer<typeof PendingApprovalSummarySchema>;

export const McpRunResultSchema = z.object({
  agent_id: z.string().min(1),
  run_id: z.string().min(1),
  status: AgentRunStatusSchema,
  output: z.string().optional(),
  stop_reason: z.string().optional(),
  error: z.string().optional(),
  duration_ms: z.number().int().min(0),
  tool_call_count: z.number().int().min(0),
  worktree_path: z.string().optional(),
  dashboard_url: z.string().min(1),
  resource_uri: z.string().min(1),
  next_action: z.string().optional(),
  pending_approval: PendingApprovalSummarySchema.optional(),
});
export type McpRunResult = z.infer<typeof McpRunResultSchema>;

export const McpProviderSummarySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  driver_id: z.string().min(1),
  available: z.boolean(),
  auth_status: AuthStatusSchema,
  default_model: z.string().nullable().optional(),
  default_effort: z.string().nullable().optional(),
  catalog: ProviderModelCatalogSchema.optional(),
});
export type McpProviderSummary = z.infer<typeof McpProviderSummarySchema>;

export const McpListProvidersOutputSchema = z.object({
  providers: z.array(McpProviderSummarySchema),
});
export type McpListProvidersOutput = z.infer<typeof McpListProvidersOutputSchema>;

export const McpCreateAgentInputSchema = z.object({
  provider: z.string().trim().min(1),
  prompt: z.string().trim().min(1),
  cwd: SafeCwdSchema.optional(),
  role: z.enum(['writer', 'reader']).default('writer').optional(),
  create_worktree: z.boolean().optional(),
  model: z.string().trim().min(1).optional(),
  effort: z.string().trim().min(1).optional(),
  autonomy_policy: z.enum(['supervised', 'auto']).optional(),
  async: z.boolean().optional(),
  timeout_seconds: z.number().int().min(1).max(300).optional(),
  title: z.string().trim().min(1).max(120).optional(),
  harness_name: z.string().trim().min(1).max(120).optional(),
});
export type McpCreateAgentInput = z.infer<typeof McpCreateAgentInputSchema>;

export const McpResumeAgentInputSchema = z.object({
  agent_id: z.string().trim().min(1),
  prompt: z.string().trim().min(1),
  model: z.string().trim().min(1).optional(),
  effort: z.string().trim().min(1).optional(),
  autonomy_policy: z.enum(['supervised', 'auto']).optional(),
  async: z.boolean().optional(),
  timeout_seconds: z.number().int().min(1).max(300).optional(),
});
export type McpResumeAgentInput = z.infer<typeof McpResumeAgentInputSchema>;

export const McpGetRunInputSchema = z.object({
  run_id: z.string().trim().min(1),
  wait_seconds: z.number().int().min(0).max(300).optional(),
});
export type McpGetRunInput = z.infer<typeof McpGetRunInputSchema>;

export const McpListAgentsInputSchema = z.object({
  provider: z.string().trim().min(1).optional(),
  status: CodeSessionStatusSchema.optional(),
  harness_name: z.string().trim().min(1).optional(),
  cwd: SafeCwdSchema.optional(),
  limit: z.number().int().min(1).max(100).default(20).optional(),
});
export type McpListAgentsInput = z.infer<typeof McpListAgentsInputSchema>;

export const McpAgentSummarySchema = z.object({
  id: z.string().min(1),
  provider_profile_id: z.string().min(1),
  title: z.string().min(1),
  harness_name: z.string().nullable(),
  cwd: z.string().nullable(),
  status: CodeSessionStatusSchema,
  runtime_state: CodeSessionRuntimeStateSchema,
  autonomy_policy: CodeAutonomyPolicySchema,
  updated_at: z.string().datetime(),
  dashboard_url: z.string().min(1),
});
export type McpAgentSummary = z.infer<typeof McpAgentSummarySchema>;

export const McpListAgentsOutputSchema = z.object({
  agents: z.array(McpAgentSummarySchema),
});
export type McpListAgentsOutput = z.infer<typeof McpListAgentsOutputSchema>;

export const McpCancelRunInputSchema = z.object({
  run_id: z.string().trim().min(1),
});
export type McpCancelRunInput = z.infer<typeof McpCancelRunInputSchema>;

export const McpCancelRunOutputSchema = z.object({
  run_id: z.string().min(1),
  status: AgentRunStatusSchema,
});
export type McpCancelRunOutput = z.infer<typeof McpCancelRunOutputSchema>;

export const ListAgentRunsResponseSchema = z.object({
  runs: z.array(AgentRunSchema),
});
export type ListAgentRunsResponse = z.infer<typeof ListAgentRunsResponseSchema>;

export const McpConfigSnippetResponseSchema = z.object({
  daemonUrl: z.string().url(),
  mcpUrl: z.string().url(),
  stdioCommand: z.string().min(1),
  snippets: z.object({
    claudeDesktop: z.string(),
    cursor: z.string(),
    codex: z.string(),
    streamableHttp: z.string(),
  }),
});
export type McpConfigSnippetResponse = z.infer<typeof McpConfigSnippetResponseSchema>;
