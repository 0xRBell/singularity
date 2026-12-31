import { sql } from 'drizzle-orm';
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

export const workspacesTable = sqliteTable('workspaces', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  rootPath: text('root_path').notNull(),
  baseSystemPrompt: text('base_system_prompt').notNull(),
  maxAutonomousHops: integer('max_autonomous_hops').notNull().default(6),
  isolationGlobalEnabled: integer('isolation_global_enabled', { mode: 'boolean' })
    .notNull()
    .default(true),
  settingsJson: text('settings_json').notNull(),
  initialized: integer('initialized', { mode: 'boolean' }).notNull().default(false),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const providerProfilesTable = sqliteTable(
  'provider_profiles',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspacesTable.id, { onDelete: 'cascade' }),
    driverId: text('driver_id').notNull(),
    name: text('name').notNull(),
    commandOverride: text('command_override'),
    argsJson: text('args_json').notNull(),
    defaultModel: text('default_model'),
    defaultReasoningLevel: text('default_reasoning_level'),
    childDefaultModel: text('child_default_model'),
    childDefaultReasoningLevel: text('child_default_reasoning_level'),
    providerDirsJson: text('provider_dirs_json'),
    envSecretRefsJson: text('env_secret_refs_json').notNull(),
    capabilitiesJson: text('capabilities_json').notNull(),
    modelCatalogJson: text('model_catalog_json').notNull().default('{}'),
    authStatus: text('auth_status').notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [index('idx_provider_profiles_workspace').on(table.workspaceId)],
);

export const botsTable = sqliteTable(
  'bots',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspacesTable.id, { onDelete: 'cascade' }),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull(),
    avatarJson: text('avatar_json').notNull(),
    defaultProviderProfileId: text('default_provider_profile_id').notNull(),
    defaultModel: text('default_model'),
    defaultReasoningLevel: text('default_reasoning_level'),
    defaultCodeProviderProfileId: text('default_code_provider_profile_id'),
    defaultCodeModel: text('default_code_model'),
    defaultCodeReasoningLevel: text('default_code_reasoning_level'),
    instructions: text('instructions').notNull(),
    overrideBasePrompt: integer('override_base_prompt', { mode: 'boolean' })
      .notNull()
      .default(false),
    autonomyPolicyJson: text('autonomy_policy_json').notNull(),
    isolationEnabled: integer('isolation_enabled', { mode: 'boolean' }).notNull().default(true),
    mcpOverridesJson: text('mcp_overrides_json').notNull(),
    skillOverridesJson: text('skill_overrides_json').notNull(),
    memorySettingsJson: text('memory_settings_json').notNull().default('{}'),
    lastGardenedAt: text('last_gardened_at'),
    lastGardenSummary: text('last_garden_summary'),
    archivedAt: text('archived_at'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [uniqueIndex('uq_bots_workspace_slug').on(table.workspaceId, table.slug)],
);

export const conversationsTable = sqliteTable(
  'conversations',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspacesTable.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    title: text('title').notNull(),
    topic: text('topic').notNull(),
    parentConversationId: text('parent_conversation_id'),
    parentMessageId: text('parent_message_id'),
    defaultResponderBotId: text('default_responder_bot_id'),
    selectedProviderProfileId: text('selected_provider_profile_id'),
    selectedModelId: text('selected_model_id'),
    selectedReasoningLevel: text('selected_reasoning_level'),
    checklistJson: text('checklist_json'),
    archivedAt: text('archived_at'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [index('idx_conversations_workspace_kind').on(table.workspaceId, table.kind)],
);

export const conversationMembersTable = sqliteTable(
  'conversation_members',
  {
    conversationId: text('conversation_id')
      .notNull()
      .references(() => conversationsTable.id, { onDelete: 'cascade' }),
    actorKind: text('actor_kind').notNull(),
    actorId: text('actor_id').notNull(),
    role: text('role').notNull(),
    joinedAt: text('joined_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.conversationId, table.actorKind, table.actorId] })],
);

export const messagesTable = sqliteTable(
  'messages',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspacesTable.id, { onDelete: 'cascade' }),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => conversationsTable.id, { onDelete: 'cascade' }),
    actorKind: text('actor_kind').notNull(),
    actorId: text('actor_id').notNull(),
    actorDisplayName: text('actor_display_name'),
    turnId: text('turn_id'),
    providerProfileId: text('provider_profile_id'),
    model: text('model'),
    reasoningLevel: text('reasoning_level'),
    status: text('status').notNull(),
    contentMd: text('content_md').notNull(),
    attachmentNames: text('attachment_names').notNull().default(''),
    blocksJson: text('blocks_json').notNull(),
    traceId: text('trace_id'),
    hopCount: integer('hop_count').notNull().default(0),
    parentDelegationId: text('parent_delegation_id'),
    usageJson: text('usage_json'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    index('idx_messages_conv_created').on(table.conversationId, table.createdAt),
    index('idx_messages_trace').on(table.traceId),
  ],
);

export const sessionsTable = sqliteTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspacesTable.id, { onDelete: 'cascade' }),
    botId: text('bot_id').references(() => botsTable.id, { onDelete: 'cascade' }),
    contextType: text('context_type').notNull(),
    contextId: text('context_id').notNull(),
    providerProfileId: text('provider_profile_id').notNull(),
    acpSessionId: text('acp_session_id'),
    state: text('state').notNull(),
    turnCount: integer('turn_count').notNull().default(0),
    rotatedAt: text('rotated_at'),
    lastRotatedMessageId: text('last_rotated_message_id'),
    lastActiveAt: text('last_active_at').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    uniqueIndex('uq_sessions_context').on(
      table.workspaceId,
      table.botId,
      table.contextType,
      table.contextId,
    ),
    uniqueIndex('uq_sessions_code_session')
      .on(table.workspaceId, table.contextType, table.contextId)
      .where(sql`${table.botId} IS NULL`),
  ],
);

export const pluginsTable = sqliteTable(
  'plugins',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspacesTable.id, { onDelete: 'cascade' }),
    pluginId: text('plugin_id').notNull(),
    sourceKind: text('source_kind').notNull(),
    sourceUri: text('source_uri').notNull(),
    version: text('version').notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    manifestJson: text('manifest_json').notNull(),
    installPath: text('install_path').notNull(),
    installedAt: text('installed_at').notNull(),
  },
  (table) => [uniqueIndex('uq_plugins_workspace_pid').on(table.workspaceId, table.pluginId)],
);

export const mcpServersTable = sqliteTable(
  'mcp_servers',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspacesTable.id, { onDelete: 'cascade' }),
    pluginId: text('plugin_id'),
    name: text('name').notNull(),
    configJson: text('config_json').notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    lastHealthJson: text('last_health_json'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [index('idx_mcp_servers_workspace').on(table.workspaceId)],
);

export const userLayerItemsTable = sqliteTable(
  'user_layer_items',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspacesTable.id, { onDelete: 'cascade' }),
    itemKey: text('item_key').notNull(),
    kind: text('kind').notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    approvedDigest: text('approved_digest'),
    approvedAt: text('approved_at'),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    uniqueIndex('idx_user_layer_items_ws_key').on(table.workspaceId, table.itemKey),
    index('idx_user_layer_items_ws_kind').on(table.workspaceId, table.kind),
  ],
);

export const routinesTable = sqliteTable(
  'routines',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspacesTable.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    triggerJson: text('trigger_json').notNull(),
    precheckJson: text('precheck_json'),
    targetJson: text('target_json').notNull(),
    overlapPolicy: text('overlap_policy').notNull().default('skip'),
    retryPolicyJson: text('retry_policy_json')
      .notNull()
      .default('{"maxRetries":0,"backoffBaseMs":1000,"maxBackoffMs":60000}'),
    unattendedApprovalMode: text('unattended_approval_mode').notNull(),
    approvalTimeoutMs: integer('approval_timeout_ms'),
    scopedAllowlistJson: text('scoped_allowlist_json').notNull().default('[]'),
    lastRunAt: text('last_run_at'),
    nextRunAt: text('next_run_at'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [index('idx_routines_workspace').on(table.workspaceId)],
);

export const routineRunsTable = sqliteTable(
  'routine_runs',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspacesTable.id, { onDelete: 'cascade' }),
    routineId: text('routine_id')
      .notNull()
      .references(() => routinesTable.id, { onDelete: 'cascade' }),
    status: text('status').notNull(),
    triggerPayloadJson: text('trigger_payload_json'),
    precheckOutputJson: text('precheck_output_json'),
    resultConversationId: text('result_conversation_id'),
    resultMessageId: text('result_message_id'),
    error: text('error'),
    attempt: integer('attempt').notNull().default(1),
    durationMs: integer('duration_ms'),
    startedAt: text('started_at').notNull(),
    finishedAt: text('finished_at'),
  },
  (table) => [index('idx_routine_runs_routine_started').on(table.routineId, table.startedAt)],
);

export const servicesTable = sqliteTable(
  'services',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspacesTable.id, { onDelete: 'cascade' }),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull(),
    runtime: text('runtime').notNull().default('node'),
    manifestPath: text('manifest_path').notNull(),
    autostart: integer('autostart', { mode: 'boolean' }).notNull().default(false),
    assignedPort: integer('assigned_port'),
    desiredState: text('desired_state').notNull(),
    runtimeStatus: text('runtime_status').notNull(),
    pid: integer('pid'),
    lastHealthAt: text('last_health_at'),
    restartCount: integer('restart_count').notNull().default(0),
    lastError: text('last_error'),
    createdByActorKind: text('created_by_actor_kind').notNull(),
    createdByActorId: text('created_by_actor_id').notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [uniqueIndex('uq_services_workspace_slug').on(table.workspaceId, table.slug)],
);

export const projectsTable = sqliteTable(
  'projects',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspacesTable.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    rootPath: text('root_path').notNull(),
    primaryWorktreeId: text('primary_worktree_id'),
    defaultBranch: text('default_branch').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [uniqueIndex('uq_projects_workspace_root_path').on(table.workspaceId, table.rootPath)],
);

export const worktreesTable = sqliteTable(
  'worktrees',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspacesTable.id, { onDelete: 'cascade' }),
    projectId: text('project_id')
      .notNull()
      .references(() => projectsTable.id, { onDelete: 'cascade' }),
    origin: text('origin').notNull(),
    path: text('path').notNull(),
    branch: text('branch'),
    createdByCodeSessionId: text('created_by_code_session_id'),
    createdAt: text('created_at').notNull(),
  },
  (table) => [uniqueIndex('uq_worktrees_workspace_path').on(table.workspaceId, table.path)],
);

export const codeSessionsTable = sqliteTable(
  'code_sessions',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspacesTable.id, { onDelete: 'cascade' }),
    parentCodeSessionId: text('parent_code_session_id'),
    title: text('title').notNull(),
    slug: text('slug').notNull(),
    lifecycle: text('lifecycle').notNull().default('collaborative'),
    providerProfileId: text('provider_profile_id')
      .notNull()
      .references(() => providerProfilesTable.id),
    model: text('model'),
    effort: text('effort'),
    autonomyPolicy: text('autonomy_policy').notNull().default('code_default'),
    approvalRulesJson: text('approval_rules_json'),
    codeMode: text('code_mode').notNull().default('unsupported'),
    status: text('status').notNull().default('active'),
    briefJson: text('brief_json'),
    linkedConversationId: text('linked_conversation_id').references(() => conversationsTable.id, {
      onDelete: 'set null',
    }),
    linkedBotId: text('linked_bot_id').references(() => botsTable.id, { onDelete: 'set null' }),
    pinnedPrHost: text('pinned_pr_host'),
    pinnedPrOwner: text('pinned_pr_owner'),
    pinnedPrRepo: text('pinned_pr_repo'),
    pinnedPrNumber: integer('pinned_pr_number'),
    checklistJson: text('checklist_json'),
    lastTurnInitiator: text('last_turn_initiator'),
    implementationStartedAt: text('implementation_started_at'),
    implementationCodeSessionId: text('implementation_code_session_id'),
    unattendedSpawnCount: integer('unattended_spawn_count').notNull().default(0),
    createdByActorKind: text('created_by_actor_kind').notNull().default('human'),
    createdByActorId: text('created_by_actor_id'),
    externalCwd: text('external_cwd'),
    readOnly: integer('read_only', { mode: 'boolean' }).notNull().default(false),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    index('idx_code_sessions_workspace_status').on(
      table.workspaceId,
      table.status,
      table.updatedAt,
    ),
    index('idx_code_sessions_workspace_actor').on(
      table.workspaceId,
      table.createdByActorKind,
      table.updatedAt,
    ),
    index('idx_code_sessions_parent').on(table.parentCodeSessionId, table.createdAt),
  ],
);

export const agentRunsTable = sqliteTable(
  'agent_runs',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspacesTable.id, { onDelete: 'cascade' }),
    codeSessionId: text('code_session_id')
      .notNull()
      .references(() => codeSessionsTable.id, { onDelete: 'cascade' }),
    turnId: text('turn_id').notNull(),
    initiatorKind: text('initiator_kind').notNull(),
    initiatorId: text('initiator_id'),
    status: text('status').notNull(),
    output: text('output'),
    stopReason: text('stop_reason'),
    error: text('error'),
    durationMs: integer('duration_ms').notNull().default(0),
    toolCallCount: integer('tool_call_count').notNull().default(0),
    startedAt: text('started_at').notNull(),
    completedAt: text('completed_at'),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    index('idx_agent_runs_session_started').on(table.codeSessionId, table.startedAt),
    index('idx_agent_runs_workspace_status').on(table.workspaceId, table.status),
    index('idx_agent_runs_turn').on(table.codeSessionId, table.turnId),
  ],
);

export const codeSessionMountsTable = sqliteTable(
  'code_session_mounts',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspacesTable.id, { onDelete: 'cascade' }),
    codeSessionId: text('code_session_id')
      .notNull()
      .references(() => codeSessionsTable.id, { onDelete: 'cascade' }),
    worktreeId: text('worktree_id')
      .notNull()
      .references(() => worktreesTable.id, { onDelete: 'cascade' }),
    role: text('role').notNull(),
    mountedAt: text('mounted_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.codeSessionId, table.worktreeId] }),
    uniqueIndex('uq_code_session_mounts_single_writer')
      .on(table.worktreeId)
      .where(sql`${table.role} = 'writer'`),
  ],
);

export const codeSessionPullRequestsTable = sqliteTable(
  'code_session_pull_requests',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspacesTable.id, { onDelete: 'cascade' }),
    codeSessionId: text('code_session_id')
      .notNull()
      .references(() => codeSessionsTable.id, { onDelete: 'cascade' }),
    host: text('host').notNull(),
    owner: text('owner').notNull(),
    repo: text('repo').notNull(),
    number: integer('number').notNull(),
    url: text('url').notNull(),
    title: text('title').notNull(),
    state: text('state').notNull(),
    isDraft: integer('is_draft', { mode: 'boolean' }).notNull().default(false),
    reviewDecision: text('review_decision'),
    checksStatus: text('checks_status'),
    mergeable: text('mergeable'),
    mergeStateStatus: text('merge_state_status'),
    headRefName: text('head_ref_name'),
    baseRefName: text('base_ref_name'),
    githubUpdatedAt: text('github_updated_at'),
    origin: text('origin').notNull(),
    fetchedAt: text('fetched_at').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    uniqueIndex('uq_code_session_pull_requests_identity').on(
      table.codeSessionId,
      table.host,
      table.owner,
      table.repo,
      table.number,
    ),
    index('idx_code_session_pull_requests_session').on(table.codeSessionId),
  ],
);

export const codeSessionPullRequestUnbindsTable = sqliteTable(
  'code_session_pull_request_unbinds',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspacesTable.id, { onDelete: 'cascade' }),
    codeSessionId: text('code_session_id')
      .notNull()
      .references(() => codeSessionsTable.id, { onDelete: 'cascade' }),
    host: text('host').notNull(),
    owner: text('owner').notNull(),
    repo: text('repo').notNull(),
    number: integer('number').notNull(),
    unboundAt: text('unbound_at').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.codeSessionId, table.host, table.owner, table.repo, table.number],
    }),
  ],
);

export const codeMessagesTable = sqliteTable(
  'code_messages',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspacesTable.id, { onDelete: 'cascade' }),
    codeSessionId: text('code_session_id')
      .notNull()
      .references(() => codeSessionsTable.id, { onDelete: 'cascade' }),
    counterpartCodeSessionId: text('counterpart_code_session_id'),
    authorKind: text('author_kind').notNull(),
    authorId: text('author_id'),
    turnId: text('turn_id'),
    status: text('status').notNull().default('completed'),
    contentMd: text('content_md').notNull(),
    blocksJson: text('blocks_json').notNull().default('[]'),
    usageJson: text('usage_json'),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    index('idx_code_messages_session_created').on(table.codeSessionId, table.createdAt, table.id),
    index('idx_code_messages_counterpart').on(table.counterpartCodeSessionId, table.createdAt),
  ],
);

export const codeSessionPendingWakesTable = sqliteTable(
  'code_session_pending_wakes',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspacesTable.id, { onDelete: 'cascade' }),
    targetCodeSessionId: text('target_code_session_id')
      .notNull()
      .references(() => codeSessionsTable.id, { onDelete: 'cascade' }),
    sourceCodeSessionId: text('source_code_session_id')
      .notNull()
      .references(() => codeSessionsTable.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    codeMessageId: text('code_message_id').references(() => codeMessagesTable.id, {
      onDelete: 'set null',
    }),
    payloadJson: text('payload_json').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    index('idx_code_session_pending_wakes_target').on(table.targetCodeSessionId, table.createdAt),
  ],
);

export const botPendingWakesTable = sqliteTable(
  'bot_pending_wakes',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspacesTable.id, { onDelete: 'cascade' }),
    botId: text('bot_id')
      .notNull()
      .references(() => botsTable.id, { onDelete: 'cascade' }),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => conversationsTable.id, { onDelete: 'cascade' }),
    sourceCodeSessionId: text('source_code_session_id')
      .notNull()
      .references(() => codeSessionsTable.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    payloadJson: text('payload_json').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    index('idx_bot_pending_wakes_target').on(table.botId, table.conversationId, table.createdAt),
  ],
);

export const botAutonomousStateTable = sqliteTable(
  'bot_autonomous_state',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspacesTable.id, { onDelete: 'cascade' }),
    botId: text('bot_id')
      .notNull()
      .references(() => botsTable.id, { onDelete: 'cascade' }),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => conversationsTable.id, { onDelete: 'cascade' }),
    cycleCount: integer('cycle_count').notNull().default(0),
    cyclePaused: integer('cycle_paused', { mode: 'boolean' }).notNull().default(false),
    unattendedDispatchCount: integer('unattended_dispatch_count').notNull().default(0),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.botId, table.conversationId] }),
    index('idx_bot_autonomous_state_conv').on(table.workspaceId, table.conversationId),
  ],
);

export const approvalsTable = sqliteTable(
  'approvals',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspacesTable.id, { onDelete: 'cascade' }),
    botId: text('bot_id'),
    codeSessionId: text('code_session_id').references(() => codeSessionsTable.id, {
      onDelete: 'cascade',
    }),
    conversationId: text('conversation_id'),
    messageId: text('message_id'),
    routineRunId: text('routine_run_id'),
    category: text('category').notNull(),
    title: text('title').notNull(),
    payloadJson: text('payload_json').notNull(),
    status: text('status').notNull(),
    resolvedByActorId: text('resolved_by_actor_id'),
    resolutionNote: text('resolution_note'),
    createdAt: text('created_at').notNull(),
    resolvedAt: text('resolved_at'),
  },
  (table) => [
    index('idx_approvals_workspace_status_created').on(
      table.workspaceId,
      table.status,
      table.createdAt,
    ),
    index('idx_approvals_conversation').on(table.conversationId),
    index('idx_approvals_code_session').on(table.codeSessionId, table.status),
  ],
);

export const attachmentsTable = sqliteTable(
  'attachments',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspacesTable.id, { onDelete: 'cascade' }),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => conversationsTable.id, { onDelete: 'cascade' }),
    messageId: text('message_id').references(() => messagesTable.id, { onDelete: 'cascade' }),
    filename: text('filename').notNull(),
    mimeType: text('mime_type').notNull(),
    kind: text('kind').notNull(),
    byteSize: integer('byte_size').notNull(),
    relativePath: text('relative_path').notNull(),
    createdAt: text('created_at').notNull(),
    expiresAt: text('expires_at'),
  },
  (table) => [
    index('idx_attachments_conversation_message').on(
      table.conversationId,
      table.messageId,
      table.createdAt,
    ),
  ],
);

export const attachmentDeliveriesTable = sqliteTable(
  'attachment_deliveries',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspacesTable.id, { onDelete: 'cascade' }),
    attachmentId: text('attachment_id')
      .notNull()
      .references(() => attachmentsTable.id, { onDelete: 'cascade' }),
    botId: text('bot_id')
      .notNull()
      .references(() => botsTable.id, { onDelete: 'cascade' }),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => conversationsTable.id, { onDelete: 'cascade' }),
    deliveredAt: text('delivered_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.attachmentId, table.botId] }),
    index('idx_attachment_deliveries_bot_conv').on(table.botId, table.conversationId),
  ],
);

export const codeSessionAttachmentsTable = sqliteTable(
  'code_session_attachments',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspacesTable.id, { onDelete: 'cascade' }),
    codeSessionId: text('code_session_id').references(() => codeSessionsTable.id, {
      onDelete: 'cascade',
    }),
    codeMessageId: text('code_message_id').references(() => codeMessagesTable.id, {
      onDelete: 'cascade',
    }),
    draftKey: text('draft_key'),
    filename: text('filename').notNull(),
    mimeType: text('mime_type').notNull(),
    kind: text('kind').notNull(),
    byteSize: integer('byte_size').notNull(),
    relativePath: text('relative_path').notNull(),
    createdAt: text('created_at').notNull(),
    expiresAt: text('expires_at'),
  },
  (table) => [
    index('idx_code_session_attachments_session_msg').on(
      table.codeSessionId,
      table.codeMessageId,
      table.createdAt,
    ),
  ],
);

export const auditLogsTable = sqliteTable(
  'audit_logs',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspacesTable.id, { onDelete: 'cascade' }),
    actorKind: text('actor_kind').notNull(),
    actorId: text('actor_id').notNull(),
    action: text('action').notNull(),
    targetType: text('target_type').notNull(),
    targetId: text('target_id').notNull(),
    detailJson: text('detail_json').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [index('idx_audit_logs_workspace_created').on(table.workspaceId, table.createdAt)],
);

export const memoryGardenRunsTable = sqliteTable(
  'memory_garden_runs',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspacesTable.id, { onDelete: 'cascade' }),
    botId: text('bot_id')
      .notNull()
      .references(() => botsTable.id, { onDelete: 'cascade' }),
    trigger: text('trigger').notNull(),
    status: text('status').notNull(),
    summary: text('summary').notNull().default(''),
    filesUpdated: integer('files_updated').notNull().default(0),
    filesArchived: integer('files_archived').notNull().default(0),
    contradictionsFlagged: integer('contradictions_flagged').notNull().default(0),
    error: text('error'),
    startedAt: text('started_at').notNull(),
    finishedAt: text('finished_at'),
  },
  (table) => [
    index('idx_memory_garden_runs_bot_started').on(table.workspaceId, table.botId, table.startedAt),
  ],
);

export const providerContextUsageTable = sqliteTable('provider_context_usage', {
  providerProfileId: text('provider_profile_id').primaryKey(),
  workspaceId: text('workspace_id')
    .notNull()
    .references(() => workspacesTable.id, { onDelete: 'cascade' }),
  used: integer('used').notNull(),
  size: integer('size').notNull(),
  costAmount: text('cost_amount'),
  costCurrency: text('cost_currency'),
  updatedAt: text('updated_at').notNull(),
});
