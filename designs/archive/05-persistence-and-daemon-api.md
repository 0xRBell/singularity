> **Archived.** This spec is implemented. The code in `packages/*` and `apps/*` is the source of truth. Do not treat this file as current unless a task explicitly asks for it.

# Swappable Persistence Layer & Daemon Control Plane API

This document specifies Singularity's swappable Repository storage contracts (`packages/storage`), the default SQLite schema, and the local HTTP/WebSocket control plane API exposed by `apps/daemon` ([ADR-0001](../../docs/adr/0001-decoupled-local-daemon.md), [ADR-0003](../../docs/adr/0003-swappable-storage-and-filesystem-boundary.md)).

---

## 1. Swappable Storage Architecture (`packages/storage`)

To ensure users can swap out SQLite for Postgres, LibSQL/Turso, or a custom backend without touching orchestration logic, `apps/daemon` depends **exclusively** on typed Repository interfaces exported by `packages/storage`.

### 1.1 StorageProvider Aggregate Contract

```ts
export interface StorageProvider {
  readonly kind: string;               // 'sqlite' | 'postgres' | 'libsql' | string
  migrate(): Promise<void>;
  close(): Promise<void>;
  transaction<T>(fn: (tx: StorageRepositories) => Promise<T>): Promise<T>;
  readonly repos: StorageRepositories;
}

export interface StorageRepositories {
  workspaces: WorkspaceRepository;
  providerProfiles: ProviderProfileRepository;
  bots: BotRepository;
  conversations: ConversationRepository;   // Direct Chats, Channels, Threads
  messages: MessageRepository;             // Canonical message log + full-text search
  attachments: AttachmentRepository;       // Human Attachment metadata. See ./09-attachments.md.
  sessions: SessionRepository;             // ACP session pointers & handoff records
  plugins: PluginRepository;               // Installed Plugins, MCP Servers, Connectors
  routines: RoutineRepository;             // Routine definitions & RoutineRun history
  services: ServiceRepository;             // Registered Services & runtime metadata
  approvals: ApprovalRepository;           // Pending & resolved Approvals
  auditLogs: AuditLogRepository;           // Immutable security/policy audit trail
}
```

### 1.2 Swapping Persistence Backends

In `~/.singularity/config.json`:

```json
{
  "storage": {
    "adapter": "sqlite",
    "sqlite": {
      "path": "~/.singularity/singularity.db"
    }
  }
}
```

- **Default Adapter (`SqliteStorageProvider`)**: Implemented with Drizzle ORM + `better-sqlite3`, configured with:
  - `PRAGMA journal_mode = WAL;` (concurrent reads during streaming writes)
  - `PRAGMA foreign_keys = ON;`
  - `PRAGMA busy_timeout = 5000;`
  - `PRAGMA synchronous = NORMAL;`
- **Swapping**: A user or contributor provides an adapter implementing `StorageProvider` (e.g., `PostgresStorageProvider` using Drizzle's Postgres dialect or a custom REST/LibSQL adapter) and selects it via `config.json`. All migrations run through `StorageProvider.migrate()`.

---

## 2. Default Relational Schema (SQLite / Drizzle)

Every table carries `workspace_id` (future multi-user seam), ISO-8601 UTC timestamps, and opaque ULID/UUID primary keys. Secrets are **never** stored here—only `secret_ref` identifiers resolved via `SecretStore`.

### 2.1 Core Tables Summary

| Table | Key Columns | Purpose & Indexes |
| --- | --- | --- |
| `workspaces` | `id`, `name`, `root_path`, `base_system_prompt`, `max_autonomous_hops`, `isolation_global_enabled`, `settings_json`, `initialized`, `created_at` | Workspace configuration & onboarding status |
| `provider_profiles` | `id`, `workspace_id`, `driver_id`, `name`, `command_override`, `args_json`, `default_model`, `env_secret_refs_json`, `capabilities_json`, `auth_status`, `created_at` | Configured BYO-subscription ACP profiles |
| `bots` | `id`, `workspace_id`, `slug`, `name`, `description`, `avatar_json`, `default_provider_profile_id`, `default_model`, `instructions`, `override_base_prompt`, `autonomy_policy_json`, `isolation_enabled`, `mcp_overrides_json`, `skill_overrides_json`, `archived_at` | Unique `(workspace_id, slug)` |
| `conversations` | `id`, `workspace_id`, `kind` (`direct_chat` \| `channel` \| `thread`), `title`, `topic`, `parent_conversation_id`, `parent_message_id`, `default_responder_bot_id`, `archived_at`, `created_at` | Unified table for **Direct Chats**, **Channels**, and **Threads** |
| `conversation_members` | `conversation_id`, `actor_kind`, `actor_id`, `role`, `joined_at` | **Channel** / **Direct Chat** membership (ready for multi-human members later) |
| `messages` | `id`, `workspace_id`, `conversation_id`, `actor_kind`, `actor_id`, `turn_id`, `provider_profile_id`, `status` (`streaming` \| `completed` \| `interrupted` \| `failed`), `content_md`, `blocks_json`, `trace_id`, `hop_count`, `parent_delegation_id`, `created_at` | Indexed on `(conversation_id, created_at)` and `trace_id`; `blocks_json` stores normalized thoughts, tool calls, diffs, and delegation refs. **Attachments** are a separate table, not a `blocks_json` kind |
| `attachments` | `id`, `workspace_id`, `conversation_id`, `message_id?`, `filename`, `mime_type`, `kind`, `byte_size`, `relative_path`, `created_at`, `expires_at?` | Metadata for human **Attachments**. See [`09-attachments.md`](./09-attachments.md). The live schema is `packages/storage`. |
| `attachment_deliveries` | `workspace_id`, `attachment_id`, `bot_id`, `conversation_id`, `delivered_at` | Delivery tracking for **Attachments**. See [`09-attachments.md`](./09-attachments.md). |
| `messages_fts` *(FTS5)* | `message_id`, `conversation_id`, `content_md` | SQLite FTS5 virtual table kept in sync via triggers for instant `Cmd+K` search. Bound **Attachment** filenames are indexed with the message. |
| `sessions` | `id`, `workspace_id`, `bot_id?`, `context_type`, `context_id`, `provider_profile_id`, `acp_session_id`, `state` (`warm` \| `parked` \| `closed`), `last_active_at` | Live ACP **Session**. `bot_id` is null when `context_type = code_session`. |
| `plugins` | `id`, `workspace_id`, `plugin_id`, `source_kind`, `source_uri`, `version`, `enabled`, `manifest_json`, `install_path`, `installed_at` | Installed **Plugins** and contribution metadata |
| `mcp_servers` | `id`, `workspace_id`, `plugin_id?`, `name`, `transport`, `config_json`, `enabled`, `last_health_json` | App-level shared **MCP Servers** (standalone or plugin-contributed) |
| `routines` | `id`, `workspace_id`, `name`, `enabled`, `trigger_json`, `precheck_json`, `target_json`, `unattended_approval_mode`, `last_run_at`, `next_run_at` | Scheduled/webhook/event **Routines** |
| `routine_runs` | `id`, `workspace_id`, `routine_id`, `status` (`running` \| `succeeded` \| `skipped` \| `failed` \| `interrupted`), `trigger_payload_json`, `precheck_output_json`, `result_conversation_id`, `result_message_id`, `started_at`, `finished_at` | Indexed on `(routine_id, started_at DESC)` |
| `services` | `id`, `workspace_id`, `slug`, `name`, `description`, `manifest_path`, `autostart`, `assigned_port`, `desired_state`, `runtime_status`, `pid`, `last_health_at`, `created_by_actor_kind`, `created_by_actor_id` | Supervised always-on deterministic **Services** |
| `approvals` | `id`, `workspace_id`, `bot_id?`, `conversation_id?`, `message_id?`, `routine_run_id?`, `code_session_id?`, `category`, `title`, `payload_json`, `status` (`pending` \| `approved` \| `denied` \| `expired`), `resolved_by_actor_id`, `resolution_note`, `created_at`, `resolved_at` | Indexed on `(workspace_id, status, created_at)`. A **Code Session** **Approval** sets `code_session_id` and leaves `bot_id` null unless a **Bot** is the requester. |
| `projects` | `id`, `workspace_id`, `name`, `primary_worktree_id`, `default_branch`, `created_at` | Registered git **Projects**. |
| `worktrees` | `id`, `workspace_id`, `project_id`, `origin` (`mounted` \| `managed`), `path`, `branch`, `created_by_code_session_id?` | Checkouts. Managed paths live under `~/.singularity/worktrees/`. |
| `code_sessions` | `id`, `workspace_id`, `parent_code_session_id?`, `title`, `slug`, `lifecycle` (`collaborative` \| `consult`), `provider_profile_id`, `model`, `effort`, `autonomy_policy`, `code_mode`, `status` (`active` \| `archived`), `brief_json?`, `linked_conversation_id?`, `linked_bot_id?` | Durable **Code Sessions**. Live writes use `lifecycle: 'collaborative'` only ([ADR-0011](../../docs/adr/0011-one-code-session-type.md)). See [`07-code-sessions.md`](./07-code-sessions.md) and [`08-orchestration.md`](./08-orchestration.md). The live schema is `packages/storage`. |
| `code_session_mounts` | `code_session_id`, `worktree_id`, `role` (`writer` \| `reader`) | One writer per **Worktree**. |
| `code_messages` | `id`, `workspace_id`, `code_session_id`, `counterpart_code_session_id?`, `author_kind` (`human` \| `bot` \| `provider`), `author_id?`, `content_md`, `blocks_json`, `created_at` | **Code Session** transcript. Provider rows have a null `author_id`. Phase 7 sets `counterpart_code_session_id` on parent/child messages. |
| `audit_logs` | `id`, `workspace_id`, `actor_kind`, `actor_id`, `action`, `target_type`, `target_id`, `detail_json`, `created_at` | Append-only audit log for permissions, secrets, and service lifecycle |

---

## 3. Daemon Control Plane API (`apps/daemon`)

### 3.1 Network Binding & Port Isolation

| Listener | Bind Address | Default Port | Exposure |
| --- | --- | --- | --- |
| **Control Plane API + WebSocket** | `127.0.0.1` only | `43010` | **Never** exposed via tunnel; strictly local desktop/CLI clients |
| **Webhook Receiver** | `127.0.0.1` only | `43020` | Localhost by default; the **only** listener optionally attached to a user-configured tunnel |
| **Internal Service Event Callback** | `127.0.0.1` only | Ephemeral / internal route | Authenticated per-process token for **Services** |

### 3.2 Pluggable Authentication Middleware

Every request to `/api/v1/*` and `/api/v1/ws` passes through `AuthMiddleware`:

```ts
export interface RequestContext {
  workspaceId: string;
  actor: { kind: 'human'; id: string };
  scopes: string[];
}
```

- **v1 Local Mode**: Daemon generates a 256-bit random token on startup into `~/.singularity/daemon.token` (`0600`). Electron's main process reads the token and passes it to the Svelte renderer via the preload bridge.
- **Future Multi-User Mode**: Swap `LocalTokenAuthMiddleware` for a JWT/OAuth/session middleware resolving distinct human `actor.id`s and `workspaceId`s—without altering any route handler or repository query.

### 3.3 REST API Endpoints (`/api/v1`)

All request/response bodies are validated using Zod schemas from `packages/contracts`:

- **System & Onboarding**
  - `GET /system/health` — daemon status, version, uptime, initialized flag
  - `POST /system/initialize` — create Workspace root, run migrations, mark initialized
  - `GET /system/settings` / `PATCH /system/settings` — base system prompt, hop limit, global isolation toggle, tunnel config, quit/launchd preferences
  - `POST /system/stop-all` — global kill switch cancelling all active turns
- **Providers & Drivers**
  - `GET /providers/drivers` — list registered Drivers + live CLI detection scan
  - `GET /providers/profiles` / `POST /providers/profiles` / `PATCH /providers/profiles/:id` / `DELETE /providers/profiles/:id`
  - `POST /providers/profiles/:id/test` — live ACP `initialize` handshake & capability probe
  - `POST /providers/profiles/:id/auth/start` — trigger ACP `authenticate` or interactive PTY login session
- **Bots**
  - `GET /bots` / `POST /bots` / `PATCH /bots/:id` / `DELETE /bots/:id`
- **Conversations & Turns**
  - `GET /conversations` / `POST /conversations` (create **Channel** or **Thread**) / `PATCH /conversations/:id`
  - `GET /conversations/:id/messages?cursor=&limit=` — paginated canonical message log
  - `POST /conversations/:id/messages` — post human message (supports optional `providerProfileId` override, `mode: 'queue' | 'steer'`, and `attachmentIds`; `contentMd` may be empty when `attachmentIds` is non-empty)
  - `POST /conversations/:id/attachments` / `DELETE /conversations/:id/attachments/:attachmentId` — stage or discard a composer **Attachment**
  - `GET /attachments/:id` — download **Attachment** bytes for preview or OS open
  - `POST /conversations/:id/turns/:turnId/cancel` — cancel an active turn
  - `POST /conversations/:id/turns/:turnId/resume` — resume an `interrupted` turn
  - `POST /conversations/:id/traces/:traceId/continue` — extend hop budget after loop-guard pause
- **Approvals**
  - `GET /approvals?status=pending`
  - `POST /approvals/:id/resolve` — `{ decision: 'approve_once' | 'approve_always' | 'deny', note? }`
- **Routines & Services**
  - `GET /routines` / `POST /routines` / `PATCH /routines/:id` / `DELETE /routines/:id`
  - `POST /routines/:id/trigger` — manual test-fire
  - `GET /routines/:id/runs` — run history & pre-check outputs
  - `GET /services` / `POST /services` / `PATCH /services/:id` / `DELETE /services/:id`
  - `POST /services/:id/start` / `POST /services/:id/stop` / `POST /services/:id/restart`
  - `GET /services/:id/logs?tail=200`
- **Plugins, MCP, Skills & Secrets**
  - `GET /plugins` / `POST /plugins/install` / `PATCH /plugins/:id` / `DELETE /plugins/:id`
  - `GET /mcp-servers` / `POST /mcp-servers` / `PATCH /mcp-servers/:id` / `POST /mcp-servers/:id/test`
  - `GET /skills` — merged discovery list with source layer & Bot overrides
  - `GET /secrets` (metadata/refs only, never values!) / `PUT /secrets/:ref` / `DELETE /secrets/:ref`
- **Workspace Files & Search**
  - `GET /files/tree?path=` / `GET /files/read?path=` / `PUT /files/write` — human-scoped Workspace explorer API
  - `GET /search?q=` — unified FTS5 message search + Bot/Channel/File/Routine quick lookup (powers `Cmd+K`)

### 3.4 WebSocket Event Stream (`/api/v1/ws`)

A single multiplexed WebSocket connection pushes real-time state updates from daemon to UI:

```ts
export interface WsEventEnvelope<T = unknown> {
  seq: number;                         // Monotonically increasing per daemon session
  ts: string;
  workspaceId: string;
  type:
    | 'turn.started' | 'turn.delta' | 'turn.block' | 'turn.completed' | 'turn.interrupted' | 'turn.failed'
    | 'session.handoff'
    | 'bot.status_changed'             // idle | thinking | waiting_approval | error
    | 'approval.created' | 'approval.resolved'
    | 'trace.hop_limit_reached'
    | 'routine.run_updated'
    | 'service.status_changed' | 'service.log_chunk'
    | 'pty.output' | 'pty.exit';       // Onboarding / CLI login terminal stream
  payload: T;
}
```

- **Reconnect & Replay**: Client sends `?afterSeq=<lastSeq>` on reconnect; the daemon replays missed events from a bounded in-memory ring buffer (default 2,000 events) or tells the client to re-fetch the active view cleanly if the gap is larger.
- **Client → Daemon Frames**: Subscription filters (`subscribe_service_logs`, `unsubscribe_service_logs`) and interactive PTY input (`pty.input`, `pty.resize`) for provider login flows.
