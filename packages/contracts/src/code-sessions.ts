import { z } from 'zod';
import { ApprovalSchema } from './approvals.js';
import { MessageBlockSchema, MessageStatusSchema } from './conversations.js';

const SafeProjectPathSchema = z
  .string()
  .trim()
  .min(1, 'Path cannot be empty')
  .refine((value) => !value.includes('\0'), 'Path must not contain null bytes');

export const WorktreeOriginSchema = z.enum(['mounted', 'managed']);
export type WorktreeOrigin = z.infer<typeof WorktreeOriginSchema>;

export const ProjectSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  name: z.string().min(1),
  rootPath: z.string().min(1),
  primaryWorktreeId: z.string().min(1).nullable(),
  defaultBranch: z.string().min(1),
  createdAt: z.string().datetime(),
});
export type Project = z.infer<typeof ProjectSchema>;

export const WorktreeSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  projectId: z.string().min(1),
  origin: WorktreeOriginSchema,
  path: z.string().min(1),
  branch: z.string().nullable(),
  createdByCodeSessionId: z.string().min(1).nullable().default(null),
  createdAt: z.string().datetime(),
});
export type Worktree = z.infer<typeof WorktreeSchema>;

export const ProjectWithWorktreesSchema = ProjectSchema.extend({
  worktrees: z.array(WorktreeSchema),
});
export type ProjectWithWorktrees = z.infer<typeof ProjectWithWorktreesSchema>;

export const CodeSessionLifecycleSchema = z.enum(['collaborative', 'consult']);
export type CodeSessionLifecycle = z.infer<typeof CodeSessionLifecycleSchema>;

export const CodeAutonomyPolicySchema = z.enum(['code_default', 'code_loose']);
export type CodeAutonomyPolicy = z.infer<typeof CodeAutonomyPolicySchema>;

export const CodeModeSchema = z.enum(['off', 'on', 'unsupported']);
export type CodeMode = z.infer<typeof CodeModeSchema>;

export const CodeSessionStatusSchema = z.enum(['active', 'archived']);
export type CodeSessionStatus = z.infer<typeof CodeSessionStatusSchema>;

export const CodeSessionRuntimeStateSchema = z.enum(['idle', 'running', 'waiting_approval']);
export type CodeSessionRuntimeState = z.infer<typeof CodeSessionRuntimeStateSchema>;

export const CodeSessionMountRoleSchema = z.enum(['writer', 'reader']);
export type CodeSessionMountRole = z.infer<typeof CodeSessionMountRoleSchema>;

export const CodeSessionSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  parentCodeSessionId: z.string().min(1).nullable().default(null),
  title: z.string().min(1),
  slug: z.string().min(1),
  lifecycle: CodeSessionLifecycleSchema.default('collaborative'),
  providerProfileId: z.string().min(1),
  model: z.string().nullable().default(null),
  effort: z.string().nullable().default(null),
  autonomyPolicy: CodeAutonomyPolicySchema.default('code_default'),
  codeMode: CodeModeSchema.default('unsupported'),
  status: CodeSessionStatusSchema.default('active'),
  briefJson: z.string().nullable().default(null),
  linkedConversationId: z.string().min(1).nullable().default(null),
  linkedBotId: z.string().min(1).nullable().default(null),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type CodeSession = z.infer<typeof CodeSessionSchema>;

export const CodeSessionMountSchema = z.object({
  workspaceId: z.string().min(1),
  codeSessionId: z.string().min(1),
  worktreeId: z.string().min(1),
  role: CodeSessionMountRoleSchema,
  mountedAt: z.string().datetime(),
});
export type CodeSessionMount = z.infer<typeof CodeSessionMountSchema>;

export const CodeSessionMountDetailSchema = CodeSessionMountSchema.extend({
  worktree: WorktreeSchema,
  projectName: z.string().optional(),
});
export type CodeSessionMountDetail = z.infer<typeof CodeSessionMountDetailSchema>;

export const CodeMessageAuthorKindSchema = z.enum(['human', 'bot', 'provider', 'bot_reply']);
export type CodeMessageAuthorKind = z.infer<typeof CodeMessageAuthorKindSchema>;

export const CodeMessageSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  codeSessionId: z.string().min(1),
  counterpartCodeSessionId: z.string().min(1).nullable().default(null),
  authorKind: CodeMessageAuthorKindSchema,
  authorId: z.string().min(1).nullable().default(null),
  turnId: z.string().min(1).nullable().default(null),
  status: MessageStatusSchema.default('completed'),
  contentMd: z.string().default(''),
  blocks: z.array(MessageBlockSchema).default([]),
  createdAt: z.string().datetime(),
});
export type CodeMessage = z.infer<typeof CodeMessageSchema>;

export const PullRequestStatusSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  url: z.string(),
  state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
  isDraft: z.boolean().default(false),
  reviewDecision: z.string().nullable().optional(),
  checksStatus: z.enum(['passing', 'failing', 'pending', 'unknown']).optional(),
  headRefName: z.string().optional(),
  baseRefName: z.string().optional(),
  updatedAt: z.string().optional(),
});
export type PullRequestStatus = z.infer<typeof PullRequestStatusSchema>;

export const WorktreeFileEntrySchema = z.object({
  name: z.string(),
  path: z.string(),
  kind: z.enum(['file', 'directory']),
  size: z.number().int().min(0).optional(),
});
export type WorktreeFileEntry = z.infer<typeof WorktreeFileEntrySchema>;

export const WorktreeDiffSummarySchema = z.object({
  filesChanged: z.number().int().min(0),
  insertions: z.number().int().min(0),
  deletions: z.number().int().min(0),
});
export type WorktreeDiffSummary = z.infer<typeof WorktreeDiffSummarySchema>;

export const WorktreeDiffResponseSchema = z.object({
  branch: z.string().nullable(),
  headSha: z.string().nullable(),
  staged: z.string(),
  unstaged: z.string(),
  untracked: z.array(z.string()),
  summary: WorktreeDiffSummarySchema,
});
export type WorktreeDiffResponse = z.infer<typeof WorktreeDiffResponseSchema>;

export const DirtyWorktreeInfoSchema = z.object({
  worktreeId: z.string().min(1),
  projectId: z.string().min(1),
  projectName: z.string(),
  path: z.string(),
  branch: z.string().nullable(),
  stagedCount: z.number().int().min(0),
  unstagedCount: z.number().int().min(0),
  untrackedCount: z.number().int().min(0),
  summary: z.string(),
});
export type DirtyWorktreeInfo = z.infer<typeof DirtyWorktreeInfoSchema>;

export const ListProjectsResponseSchema = z.object({
  projects: z.array(ProjectWithWorktreesSchema),
});
export type ListProjectsResponse = z.infer<typeof ListProjectsResponseSchema>;

export const RegisterProjectInputSchema = z.object({
  path: SafeProjectPathSchema,
  name: z.string().trim().min(1).max(120).optional(),
});
export type RegisterProjectInput = z.infer<typeof RegisterProjectInputSchema>;

export const RegisterProjectResponseSchema = z.object({
  project: ProjectSchema,
  primaryWorktree: WorktreeSchema,
});
export type RegisterProjectResponse = z.infer<typeof RegisterProjectResponseSchema>;

export const DeleteProjectResponseSchema = z.object({
  deleted: z.literal(true),
});
export type DeleteProjectResponse = z.infer<typeof DeleteProjectResponseSchema>;

export const ListWorktreesResponseSchema = z.object({
  worktrees: z.array(WorktreeSchema),
});
export type ListWorktreesResponse = z.infer<typeof ListWorktreesResponseSchema>;

export const ListProjectBranchesResponseSchema = z.object({
  branches: z.array(z.string().min(1)),
  currentBranch: z.string().min(1).nullable(),
  defaultBranch: z.string().min(1),
});
export type ListProjectBranchesResponse = z.infer<typeof ListProjectBranchesResponseSchema>;

export const CodeSessionSummarySchema = CodeSessionSchema.extend({
  mounts: z.array(CodeSessionMountDetailSchema),
  runtimeState: CodeSessionRuntimeStateSchema,
  pendingApprovalCount: z.number().int().min(0),
});
export type CodeSessionSummary = z.infer<typeof CodeSessionSummarySchema>;

export const ListCodeSessionsResponseSchema = z.object({
  codeSessions: z.array(CodeSessionSummarySchema),
});
export type ListCodeSessionsResponse = z.infer<typeof ListCodeSessionsResponseSchema>;

export const CreateCodeSessionInputSchema = z.object({
  projectId: z.string().min(1),
  prompt: z.string().trim().min(1, 'Prompt cannot be empty'),
  title: z.string().trim().min(1).max(120).optional(),
  providerProfileId: z.string().min(1).optional(),
  model: z.string().nullable().optional(),
  effort: z.string().nullable().optional(),
  autonomyPolicy: CodeAutonomyPolicySchema.optional(),
  codeMode: z.enum(['off', 'on']).optional(),
  createWorktree: z.boolean().default(true),
  baseBranch: z.string().trim().min(1).optional(),
  branch: z.string().trim().min(1).optional(),
  worktreeId: z.string().min(1).optional(),
});
export type CreateCodeSessionInput = z.infer<typeof CreateCodeSessionInputSchema>;

export const CreateCodeSessionResponseSchema = z.object({
  codeSession: CodeSessionSchema,
  mounts: z.array(CodeSessionMountDetailSchema),
  userMessage: CodeMessageSchema,
  turnId: z.string().min(1),
  botReplyMessages: z.array(CodeMessageSchema).optional(),
});
export type CreateCodeSessionResponse = z.infer<typeof CreateCodeSessionResponseSchema>;

export const GetCodeSessionResponseSchema = z.object({
  codeSession: CodeSessionSchema,
  mounts: z.array(CodeSessionMountDetailSchema),
  runtimeState: CodeSessionRuntimeStateSchema,
  pendingApprovals: z.array(ApprovalSchema),
});
export type GetCodeSessionResponse = z.infer<typeof GetCodeSessionResponseSchema>;

export const UpdateCodeSessionInputSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  providerProfileId: z.string().min(1).optional(),
  model: z.string().nullable().optional(),
  effort: z.string().nullable().optional(),
  autonomyPolicy: CodeAutonomyPolicySchema.optional(),
  codeMode: CodeModeSchema.optional(),
});
export type UpdateCodeSessionInput = z.infer<typeof UpdateCodeSessionInputSchema>;

export const UpdateCodeSessionResponseSchema = z.object({
  codeSession: CodeSessionSchema,
  handoffTriggered: z.boolean(),
});
export type UpdateCodeSessionResponse = z.infer<typeof UpdateCodeSessionResponseSchema>;

export const ListCodeMessagesResponseSchema = z.object({
  messages: z.array(CodeMessageSchema),
  hasMore: z.boolean(),
});
export type ListCodeMessagesResponse = z.infer<typeof ListCodeMessagesResponseSchema>;

export const SendCodeMessageInputSchema = z.object({
  contentMd: z.string().trim().min(1, 'Message cannot be empty'),
  writeWorktreeIds: z.array(z.string().min(1)).optional(),
});
export type SendCodeMessageInput = z.infer<typeof SendCodeMessageInputSchema>;

export const SendCodeMessageResponseSchema = z.object({
  message: CodeMessageSchema,
  turnId: z.string().min(1),
  botReplyMessages: z.array(CodeMessageSchema).optional(),
});
export type SendCodeMessageResponse = z.infer<typeof SendCodeMessageResponseSchema>;

export const StopCodeSessionResponseSchema = z.object({
  stopped: z.boolean(),
  turnId: z.string().min(1).nullable(),
});
export type StopCodeSessionResponse = z.infer<typeof StopCodeSessionResponseSchema>;

export const AddCodeSessionMountInputSchema = z.object({
  projectId: z.string().min(1),
  createWorktree: z.boolean().optional(),
  worktreeId: z.string().min(1).optional(),
  baseBranch: z.string().trim().min(1).optional(),
  branch: z.string().trim().min(1).optional(),
});
export type AddCodeSessionMountInput = z.infer<typeof AddCodeSessionMountInputSchema>;

export const AddCodeSessionMountResponseSchema = z.object({
  mount: CodeSessionMountDetailSchema,
  worktree: WorktreeSchema,
});
export type AddCodeSessionMountResponse = z.infer<typeof AddCodeSessionMountResponseSchema>;

export const RemoveCodeSessionMountResponseSchema = z.object({
  unmounted: z.literal(true),
});
export type RemoveCodeSessionMountResponse = z.infer<typeof RemoveCodeSessionMountResponseSchema>;

export const ArchiveCodeSessionInputSchema = z.object({
  forceDirty: z.boolean().optional(),
});
export type ArchiveCodeSessionInput = z.infer<typeof ArchiveCodeSessionInputSchema>;

export const ArchiveCodeSessionResponseSchema = z.object({
  codeSession: CodeSessionSchema,
  removedWorktreeIds: z.array(z.string().min(1)),
});
export type ArchiveCodeSessionResponse = z.infer<typeof ArchiveCodeSessionResponseSchema>;

export const ReopenCodeSessionResponseSchema = z.object({
  codeSession: CodeSessionSchema,
  mounts: z.array(CodeSessionMountDetailSchema),
  warnings: z.array(z.string()),
});
export type ReopenCodeSessionResponse = z.infer<typeof ReopenCodeSessionResponseSchema>;

export const DeleteCodeSessionInputSchema = z.object({
  forceDirty: z.boolean().optional(),
});
export type DeleteCodeSessionInput = z.infer<typeof DeleteCodeSessionInputSchema>;

export const DeleteCodeSessionResponseSchema = z.object({
  deleted: z.literal(true),
  removedWorktreeIds: z.array(z.string().min(1)),
});
export type DeleteCodeSessionResponse = z.infer<typeof DeleteCodeSessionResponseSchema>;

export const WorktreeFilesResponseSchema = z.object({
  entries: z.array(WorktreeFileEntrySchema),
});
export type WorktreeFilesResponse = z.infer<typeof WorktreeFilesResponseSchema>;

export const CodeSessionPrStatusResponseSchema = z.object({
  worktrees: z.record(z.string(), PullRequestStatusSchema.nullable()),
  ghAvailable: z.boolean(),
});
export type CodeSessionPrStatusResponse = z.infer<typeof CodeSessionPrStatusResponseSchema>;

export const PushWorktreeBranchResponseSchema = z.object({
  branch: z.string().min(1),
  remote: z.string().min(1),
  pushed: z.literal(true),
  output: z.string(),
});
export type PushWorktreeBranchResponse = z.infer<typeof PushWorktreeBranchResponseSchema>;

export const OpenPullRequestInputSchema = z.object({
  title: z.string().trim().min(1, 'PR title cannot be empty').max(200),
  body: z.string().max(65536).optional(),
  draft: z.boolean().optional(),
  base: z.string().trim().min(1).optional(),
  pushFirst: z.boolean().optional(),
});
export type OpenPullRequestInput = z.infer<typeof OpenPullRequestInputSchema>;

export const OpenPullRequestResponseSchema = z.object({
  action: z.enum(['created', 'updated']),
  prStatus: PullRequestStatusSchema,
  pushed: z.boolean().optional(),
});
export type OpenPullRequestResponse = z.infer<typeof OpenPullRequestResponseSchema>;
