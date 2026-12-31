import { z } from 'zod';
import { ApprovalSchema } from './approvals.js';
import { ChecklistSchema, type Checklist } from './checklists.js';
import {
  ActorKindSchema,
  CodeAutonomyPolicySchema,
  PolicyRuleSchema,
  type CodeAutonomyPolicy,
} from './common.js';
import {
  ATTACHMENT_MAX_PER_MESSAGE,
  AttachmentSchema,
  MessageBlockSchema,
  MessageStatusSchema,
} from './conversations.js';
import { TurnUsageSchema } from './usage.js';

export { CodeAutonomyPolicySchema, type CodeAutonomyPolicy };

export {
  BotDispatchInputSchema,
  BotDispatchSessionSpecSchema,
  CodeBriefDeliverySchema,
  CodeBriefSchema,
  EditedSplitPayloadSchema,
  SpawnChildSpecSchema,
  SpawnCodeSessionInputSchema,
  type BotDispatchInput,
  type BotDispatchSessionSpec,
  type CodeBrief,
  type CodeBriefDelivery,
  type EditedSplitPayload,
  type SpawnChildSpec,
  type SpawnCodeSessionInput,
} from './code-brief.js';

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

export const CodeModeSchema = z.enum(['off', 'on', 'unsupported']);
export type CodeMode = z.infer<typeof CodeModeSchema>;

export const CodeSessionStatusSchema = z.enum(['active', 'archived']);
export type CodeSessionStatus = z.infer<typeof CodeSessionStatusSchema>;

export const CodeSessionRuntimeStateSchema = z.enum(['idle', 'running', 'waiting_approval']);
export type CodeSessionRuntimeState = z.infer<typeof CodeSessionRuntimeStateSchema>;

export const CodeSessionLastTurnStatusSchema = z.enum(['completed', 'interrupted', 'failed']);
export type CodeSessionLastTurnStatus = z.infer<typeof CodeSessionLastTurnStatusSchema>;

export const CodeSessionTurnInitiatorSchema = z.enum(['human', 'bot', 'parent', 'harness']);
export type CodeSessionTurnInitiator = z.infer<typeof CodeSessionTurnInitiatorSchema>;

export const ChecklistProgressSummarySchema = z.object({
  total: z.number().int().min(0),
  completed: z.number().int().min(0),
  inProgress: z.number().int().min(0),
  currentStepTitle: z.string().nullable(),
});
export type ChecklistProgressSummary = z.infer<typeof ChecklistProgressSummarySchema>;

export function summarizeChecklistProgress(
  checklist: Checklist | null | undefined,
): ChecklistProgressSummary | null {
  if (!checklist || checklist.items.length === 0) return null;
  let completed = 0;
  let inProgress = 0;
  let currentStepTitle: string | null = null;
  for (const item of checklist.items) {
    if (item.status === 'completed') completed += 1;
    else if (item.status === 'in_progress') {
      inProgress += 1;
      if (currentStepTitle === null) currentStepTitle = item.title;
    }
  }
  return {
    total: checklist.items.length,
    completed,
    inProgress,
    currentStepTitle,
  };
}

export const BotCyclePausedStateSchema = z.object({
  conversationId: z.string().min(1),
  botId: z.string().min(1),
  botSlug: z.string().min(1),
  cycleCount: z.number().int().min(0),
  cycleLimit: z.number().int().min(1),
  pendingWakeCount: z.number().int().min(0),
  sessionTitles: z.array(z.string()),
});
export type BotCyclePausedState = z.infer<typeof BotCyclePausedStateSchema>;

export const ListBotCyclesResponseSchema = z.object({
  pausedCycles: z.array(BotCyclePausedStateSchema),
});
export type ListBotCyclesResponse = z.infer<typeof ListBotCyclesResponseSchema>;

export const ContinueBotCycleResponseSchema = z.object({
  ok: z.literal(true),
  deliveredCount: z.number().int().min(0),
});
export type ContinueBotCycleResponse = z.infer<typeof ContinueBotCycleResponseSchema>;

export const DismissBotCycleResponseSchema = z.object({
  ok: z.literal(true),
  dismissedCount: z.number().int().min(0),
});
export type DismissBotCycleResponse = z.infer<typeof DismissBotCycleResponseSchema>;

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
  approvalRules: z.array(PolicyRuleSchema).default([]),
  codeMode: CodeModeSchema.default('unsupported'),
  status: CodeSessionStatusSchema.default('active'),
  briefJson: z.string().nullable().default(null),
  linkedConversationId: z.string().min(1).nullable().default(null),
  linkedBotId: z.string().min(1).nullable().default(null),
  createdByActorKind: ActorKindSchema.default('human').optional(),
  createdByActorId: z.string().min(1).nullable().default(null).optional(),
  externalCwd: z.string().min(1).nullable().default(null).optional(),
  readOnly: z.boolean().default(false).optional(),
  checklist: ChecklistSchema.nullable().optional(),
  lastTurnInitiator: CodeSessionTurnInitiatorSchema.nullable().default(null).optional(),
  implementationStartedAt: z.string().datetime().nullable().default(null).optional(),
  implementationCodeSessionId: z.string().min(1).nullable().default(null).optional(),
  unattendedSpawnCount: z.number().int().min(0).default(0).optional(),
  childCount: z.number().int().min(0).default(0).optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type CodeSession = z.infer<typeof CodeSessionSchema>;

export const MessageCodeSessionInputSchema = z.object({
  targetCodeSessionId: z.string().min(1),
  contentMd: z.string().trim().min(1),
});
export type MessageCodeSessionInput = z.infer<typeof MessageCodeSessionInputSchema>;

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

export const CodeMessageAuthorKindSchema = z.enum([
  'human',
  'bot',
  'provider',
  'bot_reply',
  'system',
]);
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
  attachments: z.array(AttachmentSchema).default([]),
  usage: TurnUsageSchema.nullable().optional(),
  createdAt: z.string().datetime(),
});
export type CodeMessage = Omit<z.infer<typeof CodeMessageSchema>, 'attachments'> & {
  attachments?: z.infer<typeof CodeMessageSchema>['attachments'];
};

export const PullRequestStatusSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  url: z.string(),
  state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
  isDraft: z.boolean().default(false),
  reviewDecision: z.string().nullable().optional(),
  checksStatus: z.enum(['passing', 'failing', 'pending', 'unknown']).optional(),
  mergeable: z.enum(['MERGEABLE', 'CONFLICTING', 'UNKNOWN']).optional(),
  mergeStateStatus: z.string().optional(),
  headRefName: z.string().optional(),
  baseRefName: z.string().optional(),
  updatedAt: z.string().optional(),
});
export type PullRequestStatus = z.infer<typeof PullRequestStatusSchema>;

export const PullRequestGlanceSchema = z.enum([
  'merged',
  'closed',
  'draft',
  'conflicts',
  'checks_failing',
  'changes_requested',
  'checks_pending',
  'ready',
  'open',
]);
export type PullRequestGlance = z.infer<typeof PullRequestGlanceSchema>;

export const PullRequestBindingOriginSchema = z.enum(['lookup', 'session_action', 'manual']);
export type PullRequestBindingOrigin = z.infer<typeof PullRequestBindingOriginSchema>;

export const PullRequestIdentitySchema = z.object({
  host: z.string().trim().min(1),
  owner: z.string().trim().min(1),
  repo: z.string().trim().min(1),
  number: z.number().int().positive(),
});
export type PullRequestIdentity = z.infer<typeof PullRequestIdentitySchema>;

export const PullRequestBindingSchema = PullRequestIdentitySchema.extend({
  url: z.string().min(1),
  title: z.string(),
  state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
  isDraft: z.boolean().default(false),
  reviewDecision: z.string().nullable().optional(),
  checksStatus: z.enum(['passing', 'failing', 'pending', 'unknown']).nullable().optional(),
  mergeable: z.enum(['MERGEABLE', 'CONFLICTING', 'UNKNOWN']).nullable().optional(),
  mergeStateStatus: z.string().nullable().optional(),
  headRefName: z.string().nullable().optional(),
  baseRefName: z.string().nullable().optional(),
  githubUpdatedAt: z.string().nullable().optional(),
  origin: PullRequestBindingOriginSchema,
  fetchedAt: z.string(),
  glance: PullRequestGlanceSchema,
});
export type PullRequestBinding = z.infer<typeof PullRequestBindingSchema>;

export const CodeSessionPullRequestsResponseSchema = z.object({
  pullRequestBindings: z.array(PullRequestBindingSchema).default([]),
  pinnedPullRequest: PullRequestIdentitySchema.nullable().default(null),
  primaryPullRequest: PullRequestBindingSchema.nullable().default(null),
});
export type CodeSessionPullRequestsResponse = z.infer<typeof CodeSessionPullRequestsResponseSchema>;

export const BindPullRequestInputSchema = z.object({
  ref: z.string().trim().min(1, 'Pull Request reference cannot be empty'),
});
export type BindPullRequestInput = z.infer<typeof BindPullRequestInputSchema>;

export const PullRequestIdentityInputSchema = z.object({
  host: z.string().trim().min(1).optional(),
  owner: z.string().trim().min(1),
  repo: z.string().trim().min(1),
  number: z.number().int().positive(),
});
export type PullRequestIdentityInput = z.infer<typeof PullRequestIdentityInputSchema>;

export const RefreshCodeSessionPullRequestsInputSchema = z.object({
  refresh: z.boolean().optional().default(false),
});
export type RefreshCodeSessionPullRequestsInput = z.infer<
  typeof RefreshCodeSessionPullRequestsInputSchema
>;

/**
 * Single canonical Pull Request glance derivation (§3.2).
 * First match wins.
 */
export function computePullRequestGlance(status: {
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  isDraft?: boolean | null;
  reviewDecision?: string | null;
  checksStatus?: 'passing' | 'failing' | 'pending' | 'unknown' | null;
  mergeable?: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN' | null;
  mergeStateStatus?: string | null;
}): PullRequestGlance {
  if (status.state === 'MERGED') return 'merged';
  if (status.state === 'CLOSED') return 'closed';
  if (status.isDraft === true) return 'draft';
  if (status.mergeable === 'CONFLICTING' || status.mergeStateStatus === 'DIRTY') {
    return 'conflicts';
  }
  if (status.checksStatus === 'failing') return 'checks_failing';
  if (status.reviewDecision === 'CHANGES_REQUESTED') return 'changes_requested';
  if (status.checksStatus === 'pending') return 'checks_pending';
  if (
    status.state === 'OPEN' &&
    !status.isDraft &&
    (status.reviewDecision === 'APPROVED' ||
      status.reviewDecision === null ||
      status.reviewDecision === undefined)
  ) {
    return 'ready';
  }
  return 'open';
}

function compareBindingsByRecency(a: PullRequestBinding, b: PullRequestBinding): number {
  const aTime = a.githubUpdatedAt ? Date.parse(a.githubUpdatedAt) : Number.NEGATIVE_INFINITY;
  const bTime = b.githubUpdatedAt ? Date.parse(b.githubUpdatedAt) : Number.NEGATIVE_INFINITY;
  const safeA = Number.isNaN(aTime) ? Number.NEGATIVE_INFINITY : aTime;
  const safeB = Number.isNaN(bTime) ? Number.NEGATIVE_INFINITY : bTime;
  if (safeA !== safeB) return safeB - safeA;
  return b.number - a.number;
}

/**
 * Selects the Primary Pull Request for a Code Session rail row (§3.2).
 * 1. Human pin if it matches a current binding.
 * 2. Else bindings whose headRefName matches Default Worktree HEAD (latest githubUpdatedAt, tie higher number).
 * 3. Else latest OPEN binding by githubUpdatedAt (includes drafts).
 * 4. Else latest binding by githubUpdatedAt.
 * 5. Empty bindings -> null.
 */
export function selectPrimaryPullRequest(
  bindings: readonly PullRequestBinding[],
  pin: PullRequestIdentity | null | undefined,
  defaultHeadRefName: string | null | undefined,
): PullRequestBinding | null {
  if (bindings.length === 0) return null;

  if (pin) {
    const pinHost = pin.host.toLowerCase();
    const pinOwner = pin.owner.toLowerCase();
    const pinRepo = pin.repo.toLowerCase();
    const pinned = bindings.find(
      (b) =>
        b.host.toLowerCase() === pinHost &&
        b.owner.toLowerCase() === pinOwner &&
        b.repo.toLowerCase() === pinRepo &&
        b.number === pin.number,
    );
    if (pinned) return pinned;
  }

  if (defaultHeadRefName) {
    const headMatches = bindings.filter((b) => b.headRefName === defaultHeadRefName);
    if (headMatches.length > 0) {
      return [...headMatches].sort(compareBindingsByRecency)[0] ?? null;
    }
  }

  const openBindings = bindings.filter((b) => b.state === 'OPEN');
  if (openBindings.length > 0) {
    return [...openBindings].sort(compareBindingsByRecency)[0] ?? null;
  }

  return [...bindings].sort(compareBindingsByRecency)[0] ?? null;
}

const PARENT_DESCENDANT_GLANCE_URGENCY: Record<PullRequestGlance, number> = {
  conflicts: 0,
  checks_failing: 1,
  changes_requested: 2,
  checks_pending: 3,
  ready: 4,
  open: 5,
  draft: 6,
  merged: 7,
  closed: 8,
};

function compareDescendantBindings(a: PullRequestBinding, b: PullRequestBinding): number {
  const urgency =
    PARENT_DESCENDANT_GLANCE_URGENCY[a.glance] - PARENT_DESCENDANT_GLANCE_URGENCY[b.glance];
  if (urgency !== 0) return urgency;
  return compareBindingsByRecency(a, b);
}

/**
 * Selects the Primary Pull Request for a parent Code Session row (§3.4).
 * 1. Human pin if it matches a current parent binding.
 * 2. Else the parent's own Primary Pull Request.
 * 3. Else the most urgent descendant glance.
 * 4. Empty parent and descendant bindings -> null.
 */
export function selectParentPrimaryPullRequest(
  parentBindings: readonly PullRequestBinding[],
  parentPin: PullRequestIdentity | null | undefined,
  parentDefaultHeadRefName: string | null | undefined,
  descendantBindings: readonly PullRequestBinding[],
): PullRequestBinding | null {
  if (parentPin) {
    const pinHost = parentPin.host.toLowerCase();
    const pinOwner = parentPin.owner.toLowerCase();
    const pinRepo = parentPin.repo.toLowerCase();
    const pinned = parentBindings.find(
      (b) =>
        b.host.toLowerCase() === pinHost &&
        b.owner.toLowerCase() === pinOwner &&
        b.repo.toLowerCase() === pinRepo &&
        b.number === parentPin.number,
    );
    if (pinned) return pinned;
  }

  const parentPrimary = selectPrimaryPullRequest(parentBindings, null, parentDefaultHeadRefName);
  if (parentPrimary) return parentPrimary;

  if (descendantBindings.length === 0) return null;
  return [...descendantBindings].sort(compareDescendantBindings)[0] ?? null;
}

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
  lastTurnStatus: CodeSessionLastTurnStatusSchema.nullable().default(null),
  pendingApprovalCount: z.number().int().min(0),
  pullRequestBindings: z.array(PullRequestBindingSchema).default([]),
  pinnedPullRequest: PullRequestIdentitySchema.nullable().default(null),
  primaryPullRequest: PullRequestBindingSchema.nullable().default(null),
});
export type CodeSessionSummary = z.infer<typeof CodeSessionSummarySchema>;

export const ListCodeSessionsResponseSchema = z.object({
  codeSessions: z.array(CodeSessionSummarySchema),
});
export type ListCodeSessionsResponse = z.infer<typeof ListCodeSessionsResponseSchema>;

export type CodeSessionTreeNode = CodeSessionSummary & {
  children: CodeSessionTreeNode[];
  descendantPullRequestBindings: PullRequestBinding[];
};

export const CodeSessionTreeNodeSchema: z.ZodType<CodeSessionTreeNode> =
  CodeSessionSummarySchema.extend({
    children: z.lazy(() => z.array(CodeSessionTreeNodeSchema)),
    descendantPullRequestBindings: z.array(PullRequestBindingSchema).default([]),
  });

export const GetCodeSessionTreeResponseSchema = z.object({
  root: CodeSessionTreeNodeSchema,
});
export type GetCodeSessionTreeResponse = z.infer<typeof GetCodeSessionTreeResponseSchema>;

export const CreateCodeSessionInputSchema = z
  .object({
    projectId: z.string().min(1).optional(),
    prompt: z.string().trim().default(''),
    attachmentIds: z.array(z.string().min(1)).max(ATTACHMENT_MAX_PER_MESSAGE).optional(),
    attachmentDraftId: z.string().min(1).optional(),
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
    linkedConversationId: z.string().min(1).nullable().optional(),
  })
  .refine(
    (value) => value.prompt.trim().length > 0 || (value.attachmentIds?.length ?? 0) > 0,
    'Prompt cannot be empty',
  );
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
  lastTurnStatus: CodeSessionLastTurnStatusSchema.nullable().default(null),
  pendingApprovals: z.array(ApprovalSchema),
  pullRequestBindings: z.array(PullRequestBindingSchema).default([]),
  pinnedPullRequest: PullRequestIdentitySchema.nullable().default(null),
  primaryPullRequest: PullRequestBindingSchema.nullable().default(null),
});
export type GetCodeSessionResponse = z.infer<typeof GetCodeSessionResponseSchema>;

export const UpdateCodeSessionInputSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  providerProfileId: z.string().min(1).optional(),
  model: z.string().nullable().optional(),
  effort: z.string().nullable().optional(),
  autonomyPolicy: CodeAutonomyPolicySchema.optional(),
  codeMode: CodeModeSchema.optional(),
  linkedConversationId: z.null().optional(),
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

export const SendCodeMessageInputSchema = z
  .object({
    contentMd: z.string().trim().default(''),
    attachmentIds: z.array(z.string().min(1)).max(ATTACHMENT_MAX_PER_MESSAGE).optional(),
    writeWorktreeIds: z.array(z.string().min(1)).optional(),
  })
  .refine(
    (value) => value.contentMd.trim().length > 0 || (value.attachmentIds?.length ?? 0) > 0,
    'Message cannot be empty',
  );
export type SendCodeMessageInput = z.infer<typeof SendCodeMessageInputSchema>;

export const SendCodeMessageResponseSchema = z.object({
  message: CodeMessageSchema,
  turnId: z.string().min(1),
  botReplyMessages: z.array(CodeMessageSchema).optional(),
});
export type SendCodeMessageResponse = z.infer<typeof SendCodeMessageResponseSchema>;

export const PlanBuildDeliverySchema = z.enum(['open_pr', 'draft_pr', 'branch_only']);
export type PlanBuildDelivery = z.infer<typeof PlanBuildDeliverySchema>;

export const PlanBuildModeSchema = z.enum(['continue', 'spawn']);
export type PlanBuildMode = z.infer<typeof PlanBuildModeSchema>;

export const BuildCodeSessionInputSchema = z.object({
  mode: PlanBuildModeSchema,
  delivery: PlanBuildDeliverySchema.default('open_pr'),
  projectId: z.string().min(1).optional(),
  baseBranch: z.string().trim().min(1).optional(),
  providerProfileId: z.string().min(1).optional(),
  model: z.string().nullable().optional(),
  effort: z.string().nullable().optional(),
  note: z.string().trim().max(2000).optional(),
  title: z.string().trim().min(1).max(120).optional(),
});
export type BuildCodeSessionInput = z.infer<typeof BuildCodeSessionInputSchema>;

export const BuildCodeSessionResponseSchema = z.object({
  mode: PlanBuildModeSchema,
  planCodeSession: CodeSessionSchema,
  codeSession: CodeSessionSchema,
  mounts: z.array(CodeSessionMountDetailSchema),
  turnId: z.string().min(1),
});
export type BuildCodeSessionResponse = z.infer<typeof BuildCodeSessionResponseSchema>;

export const StopCodeSessionResponseSchema = z.object({
  stopped: z.boolean(),
  turnId: z.string().min(1).nullable(),
});
export type StopCodeSessionResponse = z.infer<typeof StopCodeSessionResponseSchema>;

export const StopCodeSessionChildrenResponseSchema = z.object({
  stoppedSessionIds: z.array(z.string().min(1)),
});
export type StopCodeSessionChildrenResponse = z.infer<typeof StopCodeSessionChildrenResponseSchema>;

export const SpawnManualChildResponseSchema = z.object({
  child: CodeSessionSchema,
  mounts: z.array(CodeSessionMountDetailSchema),
  turnId: z.string().min(1),
});
export type SpawnManualChildResponse = z.infer<typeof SpawnManualChildResponseSchema>;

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

export const PushWorktreeBranchInputSchema = z.object({
  force: z.boolean().optional(),
});
export type PushWorktreeBranchInput = z.infer<typeof PushWorktreeBranchInputSchema>;

export const PushWorktreeBranchResponseSchema = z.object({
  branch: z.string().min(1),
  remote: z.string().min(1),
  pushed: z.literal(true),
  forced: z.boolean().optional(),
  output: z.string(),
});
export type PushWorktreeBranchResponse = z.infer<typeof PushWorktreeBranchResponseSchema>;

export const OpenPullRequestInputSchema = z
  .object({
    title: z.string().trim().min(1, 'PR title cannot be empty').max(200),
    body: z.string().max(65536).optional(),
    draft: z.boolean().optional(),
    base: z.string().trim().min(1).optional(),
    pushFirst: z.boolean().optional(),
    forcePush: z.boolean().optional(),
  })
  .refine((val) => !val.forcePush || val.pushFirst === true, {
    message: 'forcePush requires pushFirst: true',
    path: ['forcePush'],
  });
export type OpenPullRequestInput = z.infer<typeof OpenPullRequestInputSchema>;

export const OpenPullRequestResponseSchema = z.object({
  action: z.enum(['created', 'updated']),
  prStatus: PullRequestStatusSchema,
  pushed: z.boolean().optional(),
});
export type OpenPullRequestResponse = z.infer<typeof OpenPullRequestResponseSchema>;
