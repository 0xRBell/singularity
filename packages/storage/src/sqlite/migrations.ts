import type Database from 'better-sqlite3';

export interface SqliteMigration {
  version: number;
  name: string;
  sql: string;
  /** Disable SQLite foreign key enforcement around the transaction for table rebuilds. */
  disableForeignKeys?: boolean;
}

export const SQLITE_MIGRATIONS: SqliteMigration[] = [
  {
    version: 1,
    name: '0001_initial_schema',
    sql: `
      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        root_path TEXT NOT NULL,
        base_system_prompt TEXT NOT NULL,
        max_autonomous_hops INTEGER NOT NULL DEFAULT 6,
        isolation_global_enabled INTEGER NOT NULL DEFAULT 1,
        settings_json TEXT NOT NULL,
        initialized INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS provider_profiles (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        driver_id TEXT NOT NULL,
        name TEXT NOT NULL,
        command_override TEXT,
        args_json TEXT NOT NULL,
        default_model TEXT,
        env_secret_refs_json TEXT NOT NULL,
        capabilities_json TEXT NOT NULL,
        auth_status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_provider_profiles_workspace
        ON provider_profiles(workspace_id);

      CREATE TABLE IF NOT EXISTS bots (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        avatar_json TEXT NOT NULL,
        default_provider_profile_id TEXT NOT NULL,
        default_model TEXT,
        instructions TEXT NOT NULL,
        override_base_prompt INTEGER NOT NULL DEFAULT 0,
        autonomy_policy_json TEXT NOT NULL,
        isolation_enabled INTEGER NOT NULL DEFAULT 1,
        mcp_overrides_json TEXT NOT NULL,
        skill_overrides_json TEXT NOT NULL,
        archived_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_bots_workspace_slug
        ON bots(workspace_id, slug);

      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        topic TEXT NOT NULL,
        parent_conversation_id TEXT,
        parent_message_id TEXT,
        default_responder_bot_id TEXT,
        archived_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_conversations_workspace_kind
        ON conversations(workspace_id, kind);

      CREATE TABLE IF NOT EXISTS conversation_members (
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        actor_kind TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        role TEXT NOT NULL,
        joined_at TEXT NOT NULL,
        PRIMARY KEY (conversation_id, actor_kind, actor_id)
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        actor_kind TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        actor_display_name TEXT,
        turn_id TEXT,
        provider_profile_id TEXT,
        status TEXT NOT NULL,
        content_md TEXT NOT NULL,
        blocks_json TEXT NOT NULL,
        trace_id TEXT,
        hop_count INTEGER NOT NULL DEFAULT 0,
        parent_delegation_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_conv_created
        ON messages(conversation_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_messages_trace
        ON messages(trace_id);

      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        message_id UNINDEXED,
        workspace_id UNINDEXED,
        conversation_id UNINDEXED,
        content_md
      );

      CREATE TRIGGER IF NOT EXISTS trg_messages_fts_insert
      AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts(message_id, workspace_id, conversation_id, content_md)
        VALUES (new.id, new.workspace_id, new.conversation_id, new.content_md);
      END;

      CREATE TRIGGER IF NOT EXISTS trg_messages_fts_update
      AFTER UPDATE OF content_md ON messages BEGIN
        DELETE FROM messages_fts WHERE message_id = old.id;
        INSERT INTO messages_fts(message_id, workspace_id, conversation_id, content_md)
        VALUES (new.id, new.workspace_id, new.conversation_id, new.content_md);
      END;

      CREATE TRIGGER IF NOT EXISTS trg_messages_fts_delete
      AFTER DELETE ON messages BEGIN
        DELETE FROM messages_fts WHERE message_id = old.id;
      END;

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        context_type TEXT NOT NULL,
        context_id TEXT NOT NULL,
        provider_profile_id TEXT NOT NULL,
        acp_session_id TEXT,
        state TEXT NOT NULL,
        last_active_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_sessions_context
        ON sessions(workspace_id, bot_id, context_type, context_id);

      CREATE TABLE IF NOT EXISTS plugins (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        plugin_id TEXT NOT NULL,
        source_kind TEXT NOT NULL,
        source_uri TEXT NOT NULL,
        version TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        manifest_json TEXT NOT NULL,
        install_path TEXT NOT NULL,
        installed_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_plugins_workspace_pid
        ON plugins(workspace_id, plugin_id);

      CREATE TABLE IF NOT EXISTS mcp_servers (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        plugin_id TEXT,
        name TEXT NOT NULL,
        config_json TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_health_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_mcp_servers_workspace
        ON mcp_servers(workspace_id);

      CREATE TABLE IF NOT EXISTS routines (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        trigger_json TEXT NOT NULL,
        precheck_json TEXT,
        target_json TEXT NOT NULL,
        unattended_approval_mode TEXT NOT NULL,
        approval_timeout_ms INTEGER,
        last_run_at TEXT,
        next_run_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_routines_workspace
        ON routines(workspace_id);

      CREATE TABLE IF NOT EXISTS routine_runs (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        routine_id TEXT NOT NULL REFERENCES routines(id) ON DELETE CASCADE,
        status TEXT NOT NULL,
        trigger_payload_json TEXT,
        precheck_output_json TEXT,
        result_conversation_id TEXT,
        result_message_id TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_routine_runs_routine_started
        ON routine_runs(routine_id, started_at);

      CREATE TABLE IF NOT EXISTS services (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        manifest_path TEXT NOT NULL,
        autostart INTEGER NOT NULL DEFAULT 0,
        assigned_port INTEGER,
        desired_state TEXT NOT NULL,
        runtime_status TEXT NOT NULL,
        pid INTEGER,
        last_health_at TEXT,
        created_by_actor_kind TEXT NOT NULL,
        created_by_actor_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_services_workspace_slug
        ON services(workspace_id, slug);

      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        bot_id TEXT NOT NULL,
        conversation_id TEXT,
        message_id TEXT,
        routine_run_id TEXT,
        category TEXT NOT NULL,
        title TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL,
        resolved_by_actor_id TEXT,
        resolution_note TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_approvals_workspace_status_created
        ON approvals(workspace_id, status, created_at);

      CREATE TABLE IF NOT EXISTS audit_logs (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        actor_kind TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        action TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        detail_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_audit_logs_workspace_created
        ON audit_logs(workspace_id, created_at);
    `,
  },
  {
    version: 2,
    name: '0002_phase1_indexes',
    sql: `
      CREATE INDEX IF NOT EXISTS idx_messages_conv_turn
        ON messages(conversation_id, turn_id);
      CREATE INDEX IF NOT EXISTS idx_approvals_conversation
        ON approvals(conversation_id);
      CREATE INDEX IF NOT EXISTS idx_conversations_direct_bot
        ON conversations(workspace_id, kind, default_responder_bot_id);
    `,
  },
  {
    version: 3,
    name: '0003_phase4_automation_columns',
    sql: `
      ALTER TABLE routines ADD COLUMN overlap_policy TEXT NOT NULL DEFAULT 'skip';
      ALTER TABLE routines ADD COLUMN retry_policy_json TEXT NOT NULL DEFAULT '{"maxRetries":0,"backoffBaseMs":1000,"maxBackoffMs":60000}';
      ALTER TABLE routines ADD COLUMN scoped_allowlist_json TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE routine_runs ADD COLUMN error TEXT;
      ALTER TABLE routine_runs ADD COLUMN attempt INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE routine_runs ADD COLUMN duration_ms INTEGER;
      ALTER TABLE services ADD COLUMN runtime TEXT NOT NULL DEFAULT 'node';
      ALTER TABLE services ADD COLUMN restart_count INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE services ADD COLUMN last_error TEXT;
    `,
  },
  {
    version: 4,
    name: '0004_model_catalog_and_reasoning',
    sql: `
      ALTER TABLE provider_profiles ADD COLUMN default_reasoning_level TEXT;
      ALTER TABLE provider_profiles ADD COLUMN model_catalog_json TEXT NOT NULL DEFAULT '{}';
      ALTER TABLE bots ADD COLUMN default_reasoning_level TEXT;
      ALTER TABLE messages ADD COLUMN model TEXT;
      ALTER TABLE messages ADD COLUMN reasoning_level TEXT;
    `,
  },
  {
    version: 5,
    name: '0005_conversation_model_selection',
    sql: `
      ALTER TABLE conversations ADD COLUMN selected_provider_profile_id TEXT;
      ALTER TABLE conversations ADD COLUMN selected_model_id TEXT;
      ALTER TABLE conversations ADD COLUMN selected_reasoning_level TEXT;
    `,
  },
  {
    version: 6,
    name: '0006_code_sessions',
    sql: `
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        root_path TEXT NOT NULL,
        primary_worktree_id TEXT,
        default_branch TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(workspace_id, root_path)
      );

      CREATE TABLE IF NOT EXISTS worktrees (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        origin TEXT NOT NULL,
        path TEXT NOT NULL,
        branch TEXT,
        created_by_code_session_id TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(workspace_id, path)
      );

      CREATE TABLE IF NOT EXISTS code_sessions (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        parent_code_session_id TEXT,
        title TEXT NOT NULL,
        slug TEXT NOT NULL,
        lifecycle TEXT NOT NULL DEFAULT 'collaborative',
        provider_profile_id TEXT NOT NULL REFERENCES provider_profiles(id),
        model TEXT,
        effort TEXT,
        autonomy_policy TEXT NOT NULL DEFAULT 'code_default',
        code_mode TEXT NOT NULL DEFAULT 'unsupported',
        status TEXT NOT NULL DEFAULT 'active',
        brief_json TEXT,
        linked_conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
        linked_bot_id TEXT REFERENCES bots(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS code_session_mounts (
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        code_session_id TEXT NOT NULL REFERENCES code_sessions(id) ON DELETE CASCADE,
        worktree_id TEXT NOT NULL REFERENCES worktrees(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        mounted_at TEXT NOT NULL,
        PRIMARY KEY (code_session_id, worktree_id)
      );

      CREATE TABLE IF NOT EXISTS code_messages (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        code_session_id TEXT NOT NULL REFERENCES code_sessions(id) ON DELETE CASCADE,
        counterpart_code_session_id TEXT,
        author_kind TEXT NOT NULL,
        author_id TEXT,
        turn_id TEXT,
        status TEXT NOT NULL DEFAULT 'completed',
        content_md TEXT NOT NULL,
        blocks_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS uq_code_session_mounts_single_writer
        ON code_session_mounts(worktree_id) WHERE role = 'writer';
      CREATE INDEX IF NOT EXISTS idx_code_messages_session_created
        ON code_messages(code_session_id, created_at, id);
      CREATE INDEX IF NOT EXISTS idx_code_sessions_workspace_status
        ON code_sessions(workspace_id, status, updated_at DESC);

      CREATE TABLE sessions_new (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        bot_id TEXT REFERENCES bots(id) ON DELETE CASCADE,
        context_type TEXT NOT NULL,
        context_id TEXT NOT NULL,
        provider_profile_id TEXT NOT NULL,
        acp_session_id TEXT,
        state TEXT NOT NULL,
        last_active_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      INSERT INTO sessions_new (
        id, workspace_id, bot_id, context_type, context_id, provider_profile_id, acp_session_id, state, last_active_at, created_at
      )
      SELECT
        id, workspace_id, bot_id, context_type, context_id, provider_profile_id, acp_session_id, state, last_active_at, created_at
      FROM sessions;
      DROP TABLE sessions;
      ALTER TABLE sessions_new RENAME TO sessions;
      CREATE UNIQUE INDEX uq_sessions_context
        ON sessions(workspace_id, bot_id, context_type, context_id);
      CREATE UNIQUE INDEX uq_sessions_code_session
        ON sessions(workspace_id, context_type, context_id) WHERE bot_id IS NULL;

      CREATE TABLE approvals_new (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        bot_id TEXT,
        code_session_id TEXT REFERENCES code_sessions(id) ON DELETE CASCADE,
        conversation_id TEXT,
        message_id TEXT,
        routine_run_id TEXT,
        category TEXT NOT NULL,
        title TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL,
        resolved_by_actor_id TEXT,
        resolution_note TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );
      INSERT INTO approvals_new (
        id, workspace_id, bot_id, code_session_id, conversation_id, message_id, routine_run_id, category, title, payload_json, status, resolved_by_actor_id, resolution_note, created_at, resolved_at
      )
      SELECT
        id, workspace_id, bot_id, NULL, conversation_id, message_id, routine_run_id, category, title, payload_json, status, resolved_by_actor_id, resolution_note, created_at, resolved_at
      FROM approvals;
      DROP TABLE approvals;
      ALTER TABLE approvals_new RENAME TO approvals;
      CREATE INDEX idx_approvals_workspace_status_created
        ON approvals(workspace_id, status, created_at);
      CREATE INDEX idx_approvals_conversation
        ON approvals(conversation_id);
      CREATE INDEX idx_approvals_code_session
        ON approvals(code_session_id, status);
    `,
  },
  {
    version: 7,
    name: '0007_user_layer_state',
    sql: `
      CREATE TABLE IF NOT EXISTS user_layer_items (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        item_key TEXT NOT NULL,
        kind TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        approved_digest TEXT,
        approved_at TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_user_layer_items_ws_key
        ON user_layer_items(workspace_id, item_key);
      CREATE INDEX IF NOT EXISTS idx_user_layer_items_ws_kind
        ON user_layer_items(workspace_id, kind);
    `,
  },
  {
    version: 8,
    name: '0008_code_session_pull_requests',
    sql: `
      ALTER TABLE code_sessions ADD COLUMN pinned_pr_host TEXT;
      ALTER TABLE code_sessions ADD COLUMN pinned_pr_owner TEXT;
      ALTER TABLE code_sessions ADD COLUMN pinned_pr_repo TEXT;
      ALTER TABLE code_sessions ADD COLUMN pinned_pr_number INTEGER;

      CREATE TABLE IF NOT EXISTS code_session_pull_requests (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        code_session_id TEXT NOT NULL REFERENCES code_sessions(id) ON DELETE CASCADE,
        host TEXT NOT NULL,
        owner TEXT NOT NULL,
        repo TEXT NOT NULL,
        number INTEGER NOT NULL CHECK (number > 0),
        url TEXT NOT NULL,
        title TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('OPEN', 'CLOSED', 'MERGED')),
        is_draft INTEGER NOT NULL DEFAULT 0 CHECK (is_draft IN (0, 1)),
        review_decision TEXT,
        checks_status TEXT CHECK (checks_status IS NULL OR checks_status IN ('passing', 'failing', 'pending', 'unknown')),
        mergeable TEXT CHECK (mergeable IS NULL OR mergeable IN ('MERGEABLE', 'CONFLICTING', 'UNKNOWN')),
        merge_state_status TEXT,
        head_ref_name TEXT,
        base_ref_name TEXT,
        github_updated_at TEXT,
        origin TEXT NOT NULL CHECK (origin IN ('lookup', 'session_action', 'manual')),
        fetched_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS uq_code_session_pull_requests_identity
        ON code_session_pull_requests(code_session_id, host, owner, repo, number);
      CREATE INDEX IF NOT EXISTS idx_code_session_pull_requests_session
        ON code_session_pull_requests(code_session_id);

      CREATE TABLE IF NOT EXISTS code_session_pull_request_unbinds (
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        code_session_id TEXT NOT NULL REFERENCES code_sessions(id) ON DELETE CASCADE,
        host TEXT NOT NULL,
        owner TEXT NOT NULL,
        repo TEXT NOT NULL,
        number INTEGER NOT NULL CHECK (number > 0),
        unbound_at TEXT NOT NULL,
        PRIMARY KEY (code_session_id, host, owner, repo, number)
      );
    `,
  },
  {
    version: 9,
    name: '0009_session_checklists',
    sql: `
      ALTER TABLE conversations ADD COLUMN checklist_json TEXT;
      ALTER TABLE code_sessions ADD COLUMN checklist_json TEXT;
    `,
  },
  {
    version: 10,
    name: '0010_code_session_tree',
    sql: `
      ALTER TABLE code_sessions ADD COLUMN unattended_spawn_count INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE provider_profiles ADD COLUMN child_default_model TEXT;
      ALTER TABLE provider_profiles ADD COLUMN child_default_reasoning_level TEXT;

      CREATE TABLE IF NOT EXISTS code_session_pending_wakes (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        target_code_session_id TEXT NOT NULL REFERENCES code_sessions(id) ON DELETE CASCADE,
        source_code_session_id TEXT NOT NULL REFERENCES code_sessions(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('message', 'child_completed', 'child_failed')),
        code_message_id TEXT REFERENCES code_messages(id) ON DELETE SET NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_code_sessions_parent
        ON code_sessions(parent_code_session_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_code_messages_counterpart
        ON code_messages(counterpart_code_session_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_code_session_pending_wakes_target
        ON code_session_pending_wakes(target_code_session_id, created_at);
    `,
  },
  {
    version: 11,
    name: '0011_bot_managed_sdlc',
    sql: `
      ALTER TABLE bots ADD COLUMN default_code_provider_profile_id TEXT;
      ALTER TABLE bots ADD COLUMN default_code_model TEXT;
      ALTER TABLE bots ADD COLUMN default_code_reasoning_level TEXT;

      ALTER TABLE code_sessions ADD COLUMN last_turn_initiator TEXT
        CHECK (last_turn_initiator IS NULL OR last_turn_initiator IN ('human', 'bot', 'parent'));

      CREATE TABLE IF NOT EXISTS bot_pending_wakes (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        source_code_session_id TEXT NOT NULL REFERENCES code_sessions(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('completed', 'failed', 'escalation')),
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_bot_pending_wakes_target
        ON bot_pending_wakes(bot_id, conversation_id, created_at);

      CREATE TABLE IF NOT EXISTS bot_autonomous_state (
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        cycle_count INTEGER NOT NULL DEFAULT 0,
        cycle_paused INTEGER NOT NULL DEFAULT 0 CHECK (cycle_paused IN (0, 1)),
        unattended_dispatch_count INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (bot_id, conversation_id)
      );

      CREATE INDEX IF NOT EXISTS idx_bot_autonomous_state_conv
        ON bot_autonomous_state(workspace_id, conversation_id);
    `,
  },
  {
    version: 12,
    name: '0012_chat_attachments',
    sql: `
      ALTER TABLE messages ADD COLUMN attachment_names TEXT NOT NULL DEFAULT '';

      CREATE TABLE IF NOT EXISTS attachments (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        message_id TEXT REFERENCES messages(id) ON DELETE CASCADE,
        filename TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        kind TEXT NOT NULL,
        byte_size INTEGER NOT NULL,
        relative_path TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_attachments_conversation_message
        ON attachments(conversation_id, message_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_attachments_staged_expiry
        ON attachments(expires_at) WHERE message_id IS NULL;

      CREATE TABLE IF NOT EXISTS attachment_deliveries (
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        attachment_id TEXT NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
        bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        delivered_at TEXT NOT NULL,
        PRIMARY KEY (attachment_id, bot_id)
      );
      CREATE INDEX IF NOT EXISTS idx_attachment_deliveries_bot_conv
        ON attachment_deliveries(bot_id, conversation_id);

      DROP TRIGGER IF EXISTS trg_messages_fts_insert;
      DROP TRIGGER IF EXISTS trg_messages_fts_update;
      CREATE TRIGGER trg_messages_fts_insert
      AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts(message_id, workspace_id, conversation_id, content_md)
        VALUES (
          new.id,
          new.workspace_id,
          new.conversation_id,
          trim(new.content_md || ' ' || new.attachment_names)
        );
      END;
      CREATE TRIGGER trg_messages_fts_update
      AFTER UPDATE OF content_md, attachment_names ON messages BEGIN
        DELETE FROM messages_fts WHERE message_id = old.id;
        INSERT INTO messages_fts(message_id, workspace_id, conversation_id, content_md)
        VALUES (
          new.id,
          new.workspace_id,
          new.conversation_id,
          trim(new.content_md || ' ' || new.attachment_names)
        );
      END;

      DELETE FROM messages_fts;
      INSERT INTO messages_fts(message_id, workspace_id, conversation_id, content_md)
      SELECT id, workspace_id, conversation_id, trim(content_md || ' ' || attachment_names)
      FROM messages;
    `,
  },
  {
    version: 13,
    name: '0013_code_session_attachments',
    sql: `
      CREATE TABLE IF NOT EXISTS code_session_attachments (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        code_session_id TEXT REFERENCES code_sessions(id) ON DELETE CASCADE,
        code_message_id TEXT REFERENCES code_messages(id) ON DELETE CASCADE,
        draft_key TEXT,
        filename TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        kind TEXT NOT NULL,
        byte_size INTEGER NOT NULL,
        relative_path TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_code_session_attachments_session_msg
        ON code_session_attachments(code_session_id, code_message_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_code_session_attachments_draft
        ON code_session_attachments(draft_key, created_at) WHERE code_message_id IS NULL;
      CREATE INDEX IF NOT EXISTS idx_code_session_attachments_staged_expiry
        ON code_session_attachments(expires_at) WHERE code_message_id IS NULL;
    `,
  },
  {
    version: 14,
    name: '0014_bot_memory_and_session_rotation',
    sql: `
      ALTER TABLE sessions ADD COLUMN turn_count INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE sessions ADD COLUMN rotated_at TEXT;
      ALTER TABLE sessions ADD COLUMN last_rotated_message_id TEXT;

      ALTER TABLE bots ADD COLUMN memory_settings_json TEXT NOT NULL DEFAULT '{}';
      ALTER TABLE bots ADD COLUMN last_gardened_at TEXT;
      ALTER TABLE bots ADD COLUMN last_garden_summary TEXT;

      CREATE TABLE IF NOT EXISTS memory_garden_runs (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        trigger TEXT NOT NULL CHECK (trigger IN ('scheduled', 'manual')),
        status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'skipped')),
        summary TEXT NOT NULL DEFAULT '',
        files_updated INTEGER NOT NULL DEFAULT 0,
        files_archived INTEGER NOT NULL DEFAULT 0,
        contradictions_flagged INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_memory_garden_runs_bot_started
        ON memory_garden_runs(workspace_id, bot_id, started_at DESC);
    `,
  },
  {
    version: 15,
    name: '0015_provider_usage',
    sql: `
      ALTER TABLE messages ADD COLUMN usage_json TEXT;
      ALTER TABLE code_messages ADD COLUMN usage_json TEXT;

      CREATE TABLE IF NOT EXISTS provider_context_usage (
        provider_profile_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        used INTEGER NOT NULL,
        size INTEGER NOT NULL,
        cost_amount TEXT,
        cost_currency TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_provider_context_usage_workspace
        ON provider_context_usage(workspace_id);
    `,
  },
  {
    version: 16,
    name: '0016_provider_profile_dirs',
    sql: `
      ALTER TABLE provider_profiles ADD COLUMN provider_dirs_json TEXT;
    `,
  },
  {
    version: 17,
    name: '0017_harness_agents_and_runs',
    disableForeignKeys: true,
    sql: `
      CREATE TABLE code_sessions_new (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        parent_code_session_id TEXT,
        title TEXT NOT NULL,
        slug TEXT NOT NULL,
        lifecycle TEXT NOT NULL DEFAULT 'collaborative',
        provider_profile_id TEXT NOT NULL REFERENCES provider_profiles(id),
        model TEXT,
        effort TEXT,
        autonomy_policy TEXT NOT NULL DEFAULT 'code_default',
        code_mode TEXT NOT NULL DEFAULT 'unsupported',
        status TEXT NOT NULL DEFAULT 'active',
        brief_json TEXT,
        linked_conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
        linked_bot_id TEXT REFERENCES bots(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        pinned_pr_host TEXT,
        pinned_pr_owner TEXT,
        pinned_pr_repo TEXT,
        pinned_pr_number INTEGER,
        checklist_json TEXT,
        unattended_spawn_count INTEGER NOT NULL DEFAULT 0,
        last_turn_initiator TEXT
          CHECK (last_turn_initiator IS NULL OR last_turn_initiator IN ('human', 'bot', 'parent', 'harness')),
        created_by_actor_kind TEXT NOT NULL DEFAULT 'human',
        created_by_actor_id TEXT,
        external_cwd TEXT,
        read_only INTEGER NOT NULL DEFAULT 0
      );

      INSERT INTO code_sessions_new (
        id,
        workspace_id,
        parent_code_session_id,
        title,
        slug,
        lifecycle,
        provider_profile_id,
        model,
        effort,
        autonomy_policy,
        code_mode,
        status,
        brief_json,
        linked_conversation_id,
        linked_bot_id,
        created_at,
        updated_at,
        pinned_pr_host,
        pinned_pr_owner,
        pinned_pr_repo,
        pinned_pr_number,
        checklist_json,
        unattended_spawn_count,
        last_turn_initiator,
        created_by_actor_kind,
        created_by_actor_id,
        external_cwd,
        read_only
      )
      SELECT
        id,
        workspace_id,
        parent_code_session_id,
        title,
        slug,
        lifecycle,
        provider_profile_id,
        model,
        effort,
        autonomy_policy,
        code_mode,
        status,
        brief_json,
        linked_conversation_id,
        linked_bot_id,
        created_at,
        updated_at,
        pinned_pr_host,
        pinned_pr_owner,
        pinned_pr_repo,
        pinned_pr_number,
        checklist_json,
        unattended_spawn_count,
        last_turn_initiator,
        'human',
        NULL,
        NULL,
        0
      FROM code_sessions;

      DROP TABLE code_sessions;
      ALTER TABLE code_sessions_new RENAME TO code_sessions;

      CREATE INDEX IF NOT EXISTS idx_code_sessions_workspace_status
        ON code_sessions(workspace_id, status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_code_sessions_parent
        ON code_sessions(parent_code_session_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_code_sessions_workspace_actor
        ON code_sessions(workspace_id, created_by_actor_kind, updated_at);

      CREATE TABLE IF NOT EXISTS agent_runs (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        code_session_id TEXT NOT NULL REFERENCES code_sessions(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL,
        initiator_kind TEXT NOT NULL,
        initiator_id TEXT,
        status TEXT NOT NULL,
        output TEXT,
        stop_reason TEXT,
        error TEXT,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        tool_call_count INTEGER NOT NULL DEFAULT 0,
        started_at TEXT NOT NULL,
        completed_at TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_agent_runs_session_started
        ON agent_runs(code_session_id, started_at);
      CREATE INDEX IF NOT EXISTS idx_agent_runs_workspace_status
        ON agent_runs(workspace_id, status);
      CREATE INDEX IF NOT EXISTS idx_agent_runs_turn
        ON agent_runs(code_session_id, turn_id);
    `,
  },
  {
    version: 18,
    name: '0018_code_session_approval_rules',
    sql: `
      ALTER TABLE code_sessions ADD COLUMN approval_rules_json TEXT;
    `,
  },
  {
    version: 19,
    name: '0019_code_session_plan_build',
    sql: `
      ALTER TABLE code_sessions ADD COLUMN implementation_started_at TEXT;
      ALTER TABLE code_sessions ADD COLUMN implementation_code_session_id TEXT;
    `,
  },
];

export function configureSqlitePragmas(db: Database.Database): void {
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.pragma('synchronous = NORMAL');
}

export function runSqliteMigrations(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS _singularity_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const applied = new Set<number>(
    (db.prepare('SELECT version FROM _singularity_migrations').all() as { version: number }[]).map(
      (row) => row.version,
    ),
  );

  for (const migration of SQLITE_MIGRATIONS) {
    if (applied.has(migration.version)) {
      continue;
    }

    const apply = db.transaction(() => {
      db.exec(migration.sql);
      if (migration.disableForeignKeys) {
        const fkViolations = db.pragma('foreign_key_check') as unknown[];
        if (fkViolations.length > 0) {
          throw new Error(
            `Foreign key check failed during migration ${migration.name}: ${JSON.stringify(fkViolations)}`,
          );
        }
      }
      db.prepare(
        'INSERT INTO _singularity_migrations (version, name, applied_at) VALUES (?, ?, ?)',
      ).run(migration.version, migration.name, new Date().toISOString());
    });

    if (migration.disableForeignKeys) {
      db.pragma('foreign_keys = OFF');
      try {
        apply();
      } finally {
        db.pragma('foreign_keys = ON');
      }
    } else {
      apply();
    }
  }
}
