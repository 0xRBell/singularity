import { z } from 'zod';
import { EditedSplitPayloadSchema } from './code-brief.js';

export const ApprovalStatusSchema = z.enum([
  'pending',
  'approved',
  'denied',
  'expired',
]);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export const ApprovalCategorySchema = z.enum([
  'shell',
  'file_write',
  'mcp_tool',
  'service_lifecycle',
  'connector_outbound',
  'plugin_install',
  'project_register',
  'code_split',
  'code_dispatch',
  'code_spawn_continue',
]);
export type ApprovalCategory = z.infer<typeof ApprovalCategorySchema>;

export const ApprovalDecisionSchema = z.enum([
  'approve_once',
  'approve_always',
  'deny',
]);
export type ApprovalDecision = z.infer<typeof ApprovalDecisionSchema>;

export const ApprovalSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  botId: z.string().min(1).nullable(),
  codeSessionId: z.string().min(1).nullable().default(null),
  conversationId: z.string().nullable().default(null),
  messageId: z.string().nullable().default(null),
  routineRunId: z.string().nullable().default(null),
  category: ApprovalCategorySchema,
  title: z.string().min(1),
  payload: z.record(z.string(), z.unknown()).default({}),
  status: ApprovalStatusSchema.default('pending'),
  resolvedByActorId: z.string().nullable().default(null),
  resolutionNote: z.string().nullable().default(null),
  createdAt: z.string().datetime(),
  resolvedAt: z.string().datetime().nullable().default(null),
});
export type Approval = z.infer<typeof ApprovalSchema>;

export const ResolveApprovalInputSchema = z.object({
  decision: ApprovalDecisionSchema,
  note: z.string().optional(),
  editedSplit: EditedSplitPayloadSchema.optional(),
});
export type ResolveApprovalInput = z.infer<typeof ResolveApprovalInputSchema>;

export const ListApprovalsResponseSchema = z.object({
  approvals: z.array(ApprovalSchema),
});
export type ListApprovalsResponse = z.infer<typeof ListApprovalsResponseSchema>;

export const ResolveApprovalResponseSchema = z.object({
  approval: ApprovalSchema,
});
export type ResolveApprovalResponse = z.infer<typeof ResolveApprovalResponseSchema>;
