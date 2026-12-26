> **Archived.** This spec is implemented. The code in `packages/*` and `apps/*` is the source of truth. Do not treat this file as current unless a task explicitly asks for it.

# Code Sessions (Phase 6)

**One-liner:** Durable coding work on one or more git **Worktrees** executed by an ACP **Provider Profile**—Singularity owns **Projects**, **Worktrees**, transcripts, mounts, and governance; the provider owns the live tool loop.
**Status:** Implemented
**Depends on:** Phases 1–3 (`packages/contracts`, `packages/storage`, `packages/acp`, `apps/daemon`, `apps/desktop`), plus Phase 5 `Cmd+K` global search (`apps/daemon/src/routes/search.ts`).
**References:** [GLOSSARY.md](../../GLOSSARY.md), [ADR-0001](../../docs/adr/0001-decoupled-local-daemon.md), [ADR-0002](../../docs/adr/0002-acp-first-provider-architecture.md), [ADR-0003](../../docs/adr/0003-swappable-storage-and-filesystem-boundary.md), [ADR-0004](../../docs/adr/0004-singularity-owns-the-code-session-tree.md), [ADR-0005](../../docs/adr/0005-managed-worktrees-follow-the-code-session.md), [01-acp-and-providers.md](./01-acp-and-providers.md), [05-persistence-and-daemon-api.md](./05-persistence-and-daemon-api.md), [06-ui-ux-design.md](../06-ui-ux-design.md), [08-orchestration.md](./08-orchestration.md).

---

## 1. Non-Goals & Scope Fence
Phase 6 implements **root Code Sessions only**. Nesting, **Briefs**, and multi-session orchestration are deferred to Phase 7 ([08-orchestration.md](./08-orchestration.md)).

- Do **NOT** implement child **Code Sessions**, **Consults**, **Briefs**, `spawn_code_session`, `message_code_session`, split **Approvals**, nested rail rows, children strip, nested **Bot** cards, **Stop children**, descendant archive walks, combined pull requests, or `workspaces.settings_json.codeSpawnPause` / `consultProviderProfileId` / `consultModel` (leave only the nullable/default Phase 7 schema seams in §3: `parent_code_session_id`, `lifecycle`, `brief_json`, `counterpart_code_session_id`, and write archive/delete helpers so Phase 7 can wrap them in a descendant walk).
- Do **NOT** add `code_session` to `ActorKindSchema` in `packages/contracts/src/common.ts` (a **Code Session** is not an **Actor**, **Bot**, **Direct Chat**, **Channel**, or **Thread**).
- Do **NOT** allow a **Routine** to launch a **Code Session** directly (a **Routine** wakes a **Bot**, and that **Bot** launches the **Code Session**).
- Do **NOT** register non-git directories or bare git repositories as **Projects** in v1.
- Do **NOT** add a Singularity cross-provider script runner for Code Mode (expose a Code Mode switch only when the **Driver** advertises support; default `off`).
- Do **NOT** add an embedded terminal or any GitHub client other than the `gh` CLI. Stored **Pull Request Binding** tables are specified in [11-code-session-pr-bindings.md](./11-code-session-pr-bindings.md) and [ADR-0009](../../docs/adr/0009-persist-pull-request-bindings.md).
- Do **NOT** add `Approve Always` to **Code Session** **Approvals** in Phase 6 (persistent loosening is the explicit human `code_default` → `code_loose` toggle).
- Do **NOT** auto-wake a linked **Bot** when a **Code Session** turn completes in Phase 6 (conversation cards update live via WebSocket; **Bots** inspect via `read_code_session`).
- Do **NOT** add a second full-width title bar in `apps/desktop` (keep the single hidden-inset titlebar from [06-ui-ux-design.md](../06-ui-ux-design.md)).

---

## 2. Invariants & Security Boundaries
Every rule below is a hard Pass/Fail invariant:

1. **Workspace tenancy:** Every new table (`projects`, `worktrees`, `code_sessions`, `code_session_mounts`, `code_messages`) carries a non-null `workspace_id` FK referencing `workspaces(id) ON DELETE CASCADE`.
2. **Package & process boundaries:**
   - Only `packages/storage` imports `better-sqlite3` or executes SQL (ADR-0003).
   - `apps/daemon` never imports Electron (ADR-0001).
   - `apps/desktop` communicates with `apps/daemon` strictly via authenticated HTTP/WebSocket + typed preload bridge (no direct git or filesystem reads from the renderer).
3. **Filesystem isolation (`ExecutionIsolator`):**
   - **Allowed write/read paths for a Code Session provider process:** its mounted **Worktrees** (writable paths only for `writer` mounts; read-only for `reader` mounts) plus OS temp dirs (`/tmp`, `/private/tmp`, `/var/folders`, `os.tmpdir()`) and existing runtime write paths needed by the **Driver**.
   - **Denied paths:** `~/Singularity/bots/**` (**Bot** homes and `private/` dirs), `~/Singularity/shared/**`, sensitive host credential trees (`~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.kube`, `Keychains`, etc.), and `~/.singularity/**` (SQLite DB, daemon token, config) **except** the specific managed **Worktree** directories mounted by that **Code Session** under `~/.singularity/worktrees/<projectId>/<generated-name>/`.
   - In Seatbelt profiles (`packages/acp/src/isolator.ts`), specific `(allow file-read* / file-write* (subpath "<managedWorktree>"))` rules MUST appear *after* `(deny ... (subpath "<appInternalRoot>"))` so Seatbelt's last-match-wins semantics grant only that session's managed worktrees while keeping the rest of `~/.singularity/` denied.
   - For writable **Worktrees** (including linked managed **Worktrees**), `gitMetadataWritePaths` grants scoped `file-read* file-write*` access to the repo's `gitDir` and `gitCommonDir` so normal `git add`/`commit`/`branch`/`stash` work natively under Seatbelt, while keeping `<gitDir>/hooks` and `<gitDir>/config` (`config.lock`) write-denied via last-match-wins. Host `~/.ssh` and `~/.config/gh` stay denied.
4. **Managed Worktree location & cleanup:**
   - Managed **Worktrees** live exclusively under `<appInternalRoot>/worktrees/<projectId>/<generated-name>/` (outside the **Project**, outside `~/Singularity/`, and outside `.claude/` or `.codex/`). Auto-created managed **Worktrees** use a generated `adjective-verb-noun-NN` name for both the directory and the `singularity/<generated-name>` branch. The **Code Session** `title` and `slug` still come from the opening prompt or explicit title.
   - Archive and delete run `git worktree remove` on managed **Worktrees** only; mounted **Worktrees** (including the primary checkout) are unmounted and never deleted from disk. Local branches, remote branches, and GitHub pull requests are never deleted by archive or delete.
5. **Project registration gate:** Only a human may register a **Project** directly. A **Bot** calling `register_project` MUST raise a pending `project_register` **Approval**; creating a managed **Worktree** inside an already-registered **Project** does not require project-registration approval.
6. **Turn-scoped single-writer lock:** At most one `code_session_mounts` row per `worktree_id` may have `role = 'writer'` at any instant, enforced both by repository transaction logic and a partial unique SQLite index (`WHERE role = 'writer'`). Finishing, stopping, failing, or recovering a turn on daemon boot releases `writer` back to `reader`; the lock is never auto-transferred to another session.
7. **Autonomy Policy separation & `code_loose` guardrails:**
   - A **Code Session**'s **Autonomy Policy** (`code_default` | `code_loose`) is independent of any linked **Bot**'s policy. Starting posture is always `code_default`. Only a human API call may switch to `code_loose`; a **Bot** cannot.
   - `code_default`: auto-allows reads and edits strictly inside mounted `writer` **Worktrees** (reads only on `reader` mounts); asks (**Approval**) for shell, network, and any path outside mounted **Worktrees**.
   - `code_loose`: auto-allows shell, git commit, git push, and `gh pr create`/`edit` inside mounted **Worktrees**, plus everything `code_default` allows; forces an **Approval** (`forceAsk`) on:
     - any path outside mounted **Worktrees**,
     - force-push flags (`git push` with `-f`, `--force`, `--force-with-lease`, or `+` refspec prefix),
     - pushing to the **Project**'s `default_branch` (including `HEAD:<default_branch>` or pushing while checked out on `default_branch`).
   - *Explicit v1 boundary:* Guardrail inspection parses the ACP shell permission request command string statically (`ApprovalGate`) alongside OS sandbox enforcement (`ExecutionIsolator`); obfuscated shell-script bypasses inside an already-approved shell command are out of scope for v1.
8. **Secrets hygiene:** Never write raw secrets into SQLite, **Worktrees**, transcripts, or general shell environments. Provider auth uses existing **Provider Profile** CLI logins; **MCP Servers** use `SecretStore` refs.
9. **Provider context hygiene:** A **Code Session** receives the **Workspace**'s enabled **MCP Servers**, **Skills**, the minimal session-scoped `singularity-code-git` MCP bridge (`push_worktree_branch` and `open_pull_request`, executed on the host so `~/.ssh` and `~/.config/gh` remain denied inside Seatbelt), and each mounted **Worktree**'s repo instruction file (`AGENTS.md` / `CLAUDE.md` / `GEMINI.md` discovered at worktree root, labeled by **Worktree**, writable mount first). `~/Singularity/` workspace rules and any linked **Bot**'s instructions/tools are NOT injected.

---

## 3. Data & Contract Changes

### 3.1 SQLite Migration v6 (`packages/storage/src/sqlite/migrations.ts`)

| Table | Column | SQLite Type / Values | Default / Nullability / Notes |
| --- | --- | --- | --- |
| `projects` `(new)` | `id` | `TEXT PRIMARY KEY` | UUID |
| `projects` | `workspace_id` | `TEXT NOT NULL` | FK `workspaces(id) ON DELETE CASCADE` |
| `projects` | `name` | `TEXT NOT NULL` | Repo folder basename (editable) |
| `projects` | `root_path` | `TEXT NOT NULL` | Canonical realpath from `git rev-parse --show-toplevel`; `UNIQUE(workspace_id, root_path)` |
| `projects` | `primary_worktree_id` | `TEXT` | Nullable during insert transaction, set to primary `worktrees.id` immediately before commit |
| `projects` | `default_branch` | `TEXT NOT NULL` | Detected default branch (e.g., `main`) |
| `projects` | `created_at` | `TEXT NOT NULL` | ISO-8601 UTC |
| `worktrees` `(new)` | `id` | `TEXT PRIMARY KEY` | UUID |
| `worktrees` | `workspace_id` | `TEXT NOT NULL` | FK `workspaces(id) ON DELETE CASCADE` |
| `worktrees` | `project_id` | `TEXT NOT NULL` | FK `projects(id) ON DELETE CASCADE` |
| `worktrees` | `origin` | `TEXT NOT NULL` | `'mounted' \| 'managed'` |
| `worktrees` | `path` | `TEXT NOT NULL` | Canonical realpath; `UNIQUE(workspace_id, path)` |
| `worktrees` | `branch` | `TEXT` | Branch name, or `NULL` when detached HEAD |
| `worktrees` | `created_by_code_session_id` | `TEXT` | Nullable; set on `managed` worktrees to the creating `code_sessions.id` |
| `worktrees` | `created_at` | `TEXT NOT NULL` | ISO-8601 UTC |
| `code_sessions` `(new)` | `id` | `TEXT PRIMARY KEY` | UUID |
| `code_sessions` | `workspace_id` | `TEXT NOT NULL` | FK `workspaces(id) ON DELETE CASCADE` |
| `code_sessions` | `parent_code_session_id` | `TEXT` | **Phase 7 seam:** always `NULL` in Phase 6 |
| `code_sessions` | `title` | `TEXT NOT NULL` | Derived from first line of opening prompt (trimmed, max 80 chars); editable |
| `code_sessions` | `slug` | `TEXT NOT NULL` | Lowercase hyphenated slug derived from `title` |
| `code_sessions` | `lifecycle` | `TEXT NOT NULL` | `'collaborative' \| 'consult'`; always `'collaborative'` in Phase 6 (**Phase 7 seam**) |
| `code_sessions` | `provider_profile_id` | `TEXT NOT NULL` | FK `provider_profiles(id)` |
| `code_sessions` | `model` | `TEXT` | Nullable (uses profile default when `NULL`) |
| `code_sessions` | `effort` | `TEXT` | Nullable (`'low' \| 'medium' \| 'high' \| 'max'` or driver-supported value) |
| `code_sessions` | `autonomy_policy` | `TEXT NOT NULL` | `'code_default' \| 'code_loose'`; default `'code_default'` |
| `code_sessions` | `code_mode` | `TEXT NOT NULL` | `'off' \| 'on' \| 'unsupported'`; default `'off'` if driver supports, else `'unsupported'` |
| `code_sessions` | `status` | `TEXT NOT NULL` | `'active' \| 'archived'`; default `'active'` |
| `code_sessions` | `brief_json` | `TEXT` | **Phase 7 seam:** always `NULL` in Phase 6 |
| `code_sessions` | `linked_conversation_id` | `TEXT` | Nullable FK `conversations(id) ON DELETE SET NULL`; set when launched by a **Bot** |
| `code_sessions` | `linked_bot_id` | `TEXT` | Nullable FK `bots(id) ON DELETE SET NULL`; set when launched by a **Bot** |
| `code_sessions` | `created_at` | `TEXT NOT NULL` | ISO-8601 UTC |
| `code_sessions` | `updated_at` | `TEXT NOT NULL` | ISO-8601 UTC |
| `code_session_mounts` `(new)` | `workspace_id` | `TEXT NOT NULL` | FK `workspaces(id) ON DELETE CASCADE` |
| `code_session_mounts` | `code_session_id` | `TEXT NOT NULL` | FK `code_sessions(id) ON DELETE CASCADE` |
| `code_session_mounts` | `worktree_id` | `TEXT NOT NULL` | FK `worktrees(id) ON DELETE CASCADE` |
| `code_session_mounts` | `role` | `TEXT NOT NULL` | `'writer' \| 'reader'`; `PRIMARY KEY (code_session_id, worktree_id)` |
| `code_session_mounts` | `mounted_at` | `TEXT NOT NULL` | ISO-8601 UTC |
| `code_messages` `(new)` | `id` | `TEXT PRIMARY KEY` | UUID |
| `code_messages` | `workspace_id` | `TEXT NOT NULL` | FK `workspaces(id) ON DELETE CASCADE` |
| `code_messages` | `code_session_id` | `TEXT NOT NULL` | FK `code_sessions(id) ON DELETE CASCADE` |
| `code_messages` | `counterpart_code_session_id` | `TEXT` | **Phase 7 seam:** always `NULL` in Phase 6 |
| `code_messages` | `author_kind` | `TEXT NOT NULL` | `'human' \| 'bot' \| 'provider'` |
| `code_messages` | `author_id` | `TEXT` | Nullable; `NULL` when `author_kind = 'provider'`, human actor ID or `bot.id` otherwise |
| `code_messages` | `turn_id` | `TEXT` | Nullable; correlates streaming turn updates and interruption recovery |
| `code_messages` | `status` | `TEXT NOT NULL` | `'streaming' \| 'completed' \| 'interrupted' \| 'failed'`; default `'completed'` |
| `code_messages` | `content_md` | `TEXT NOT NULL` | Markdown text content |
| `code_messages` | `blocks_json` | `TEXT NOT NULL` | JSON array of `MessageBlock` (`[]` default) |
| `code_messages` | `created_at` | `TEXT NOT NULL` | ISO-8601 UTC |
| `sessions` *(altered)* | `bot_id` | `TEXT` *(nullable)* | Table rebuild drops `NOT NULL`; existing `uq_sessions_context` stays for non-null `bot_id`; add partial unique index `uq_sessions_code_session ON sessions(workspace_id, context_type, context_id) WHERE bot_id IS NULL`. Code Session rows use `context_type = 'code_session'`, `context_id = code_sessions.id`, `bot_id = NULL`. |
| `approvals` *(altered)* | `bot_id` | `TEXT` *(nullable)* | Table rebuild drops `NOT NULL` so human-started **Code Sessions** need no `bot_id`. |
| `approvals` *(altered)* | `code_session_id` | `TEXT` *(nullable)* | FK `code_sessions(id) ON DELETE CASCADE`; index `idx_approvals_code_session ON approvals(code_session_id, status)`. |

**Required indexes in Migration v6:**
- `CREATE UNIQUE INDEX uq_code_session_mounts_single_writer ON code_session_mounts(worktree_id) WHERE role = 'writer';`
- `CREATE INDEX idx_code_messages_session_created ON code_messages(code_session_id, created_at, id);`
- `CREATE INDEX idx_code_sessions_workspace_status ON code_sessions(workspace_id, status, updated_at DESC);`

### 3.2 Contracts (`packages/contracts`)

| File / Schema | Change | Exact Values / Shape |
| --- | --- | --- |
| `providers.ts` — `SessionContextTypeSchema` | Extend enum | Add `'code_session'` |
| `providers.ts` — `SessionPointerSchema` | Relax field | `botId: z.string().min(1).nullable()` |
| `approvals.ts` — `ApprovalCategorySchema` | Extend enum | Add `'project_register'` |
| `approvals.ts` — `ApprovalSchema` | Update fields | `botId: z.string().min(1).nullable()`, add `codeSessionId: z.string().min(1).nullable().default(null)` |
| `search.ts` — `GlobalSearchResponseSchema` | Extend object | Add `projects: SearchProjectHit[]` (`id`, `name`, `rootPath`, `defaultBranch`) and `codeSessions: SearchCodeSessionHit[]` (`id`, `title`, `slug`, `status`, `projectIds`) |
| `code-sessions.ts` `(new)` | New module | Export Zod schemas & types: `Project`, `Worktree`, `WorktreeOrigin` (`'mounted' \| 'managed'`), `CodeSession`, `CodeSessionLifecycle` (`'collaborative' \| 'consult'`), `CodeAutonomyPolicy` (`'code_default' \| 'code_loose'`), `CodeMode` (`'off' \| 'on' \| 'unsupported'`), `CodeSessionStatus` (`'active' \| 'archived'`), `CodeSessionRuntimeState` (`'idle' \| 'running' \| 'waiting_approval'`), `CodeSessionMount`, `CodeMessage`, `CodeMessageAuthorKind` (`'human' \| 'bot' \| 'provider'`), `PullRequestStatus`, `WorktreeDiffResponse`, `WorktreeFileEntry`, `DirtyWorktreeInfo`, plus all REST request/response schemas below |
| `ws.ts` — `WsEventTypeSchema` & `WsEventPayloadMap` | Add event types | `project.created`, `project.deleted`, `code_session.created`, `code_session.updated`, `code_session.archived`, `code_session.reopened`, `code_session.deleted`, `code_session.message_created`, `code_session.turn_started`, `code_session.turn_delta`, `code_session.turn_block`, `code_session.turn_completed`, `code_session.turn_interrupted`, `code_session.turn_failed`, `code_session.handoff`, `code_session.pr_updated` |

### 3.3 Daemon REST API (`apps/daemon`, control plane `43010`, Bearer auth)

| Endpoint | Request Payload / Query | Response (`2xx`) / Error Codes |
| --- | --- | --- |
| `GET /projects` | — | `{ projects: ProjectWithWorktrees[] }` |
| `POST /projects` | `{ path: string, name?: string }` | `201 { project, primaryWorktree }`; `400` non-git or bare repo; `409 { error, existingProjectId }` duplicate |
| `DELETE /projects/:id` | — | `200 { deleted: true }`; `409` if active (non-archived) **Code Sessions** mount its **Worktrees** |
| `GET /projects/:id/worktrees` | — | `{ worktrees: Worktree[] }` (includes live git worktree discovery sync) |
| `GET /code-sessions` | `?status=active\|archived\|all&projectId=...` | `{ codeSessions: CodeSessionSummary[] }` (includes `mounts`, `runtimeState`, `pendingApprovalCount`) |
| `POST /code-sessions` | `{ projectId, prompt, title?, providerProfileId?, model?, effort?, createWorktree?: boolean (default true), baseBranch?, branch?, worktreeId? }` | `201 { codeSession, mounts, userMessage, turnId }`; `404` unknown project/profile; `409` if mounting existing worktree as writer while locked |
| `GET /code-sessions/:id` | — | `{ codeSession, mounts, runtimeState, pendingApprovals }` |
| `PATCH /code-sessions/:id` | `{ title?, providerProfileId?, model?, effort?, autonomyPolicy?, codeMode? }` | `200 { codeSession, handoffTriggered: boolean }` (switching `providerProfileId` triggers **Session Handoff** with no **Approval**; setting `codeMode: 'on'` returns `400` if driver is `'unsupported'`) |
| `GET /code-sessions/:id/messages` | `?limit=50&beforeCreatedAt=...&beforeId=...` | `{ messages: CodeMessage[], hasMore: boolean }` |
| `POST /code-sessions/:id/messages` | `{ contentMd: string, writeWorktreeIds?: string[] }` | `202 { message, turnId }`; `409` if session is archived, already running a turn, or requested worktree's write lock is held by another session |
| `POST /code-sessions/:id/stop` | — | `200 { stopped: boolean, turnId: string \| null }` |
| `POST /code-sessions/:id/mounts` | `{ projectId, createWorktree?: boolean, worktreeId?, baseBranch?, branch? }` | `201 { mount, worktree }`; `409` duplicate mount or locked branch conflict |
| `DELETE /code-sessions/:id/mounts/:worktreeId` | — | `200 { unmounted: true }`; `409` while turn is running |
| `POST /code-sessions/:id/archive` | `{ forceDirty?: boolean }` | `200 { codeSession, removedWorktreeIds }` or `409 { code: 'DIRTY_WORKTREES', dirtyWorktrees: DirtyWorktreeInfo[] }` or `409 { code: 'WORKTREE_IN_USE', worktreeIds }` |
| `POST /code-sessions/:id/reopen` | — | `200 { codeSession, mounts, warnings: string[] }` |
| `DELETE /code-sessions/:id` | `{ forceDirty?: boolean }` | `200 { deleted: true, removedWorktreeIds }` or `409` (same dirty/in-use codes as archive) |
| `GET /code-sessions/:id/worktrees/:worktreeId/files` | `?path=...` | `{ entries: WorktreeFileEntry[] }` (excludes `.git/`) |
| `GET /code-sessions/:id/worktrees/:worktreeId/diff` | — | `{ branch, headSha, staged, unstaged, untracked: string[], summary: { filesChanged, insertions, deletions } }` |
| `GET /code-sessions/:id/pr-status` | `?refresh=1` | `{ worktrees: Record<worktreeId, PullRequestStatus \| null>, ghAvailable: boolean }` |
| `POST /stop-all` *(existing)* | — | Cancels all live **Bot** turns AND all live **Code Session** turns; returns `{ ok, cancelledCount, stoppedBotTurns, stoppedCodeSessionTurns }` (backwards-compatible with `StopAllResponseSchema`) |

---

## 4. State Transitions & Edge Cases

### Lifecycle
- **Code Session status:** `active` --(archive)--> `archived` --(reopen)--> `active`; (`active` | `archived`) --(delete)--> *removed*
- **Runtime turn state:** `idle` --(send / steer; claim `writer` mount lock)--> `running` --(approval raised)--> `waiting_approval` --(resolved)--> `running` --(complete / stop / fail / crash recovery)--> `idle` *(releases `writer` lock back to `reader`)*

### Edge Cases & Failure Modes

| Scenario | Expected Behavior |
| --- | --- |
| Registering a subdirectory inside a git repo | Normalize via `git rev-parse --show-toplevel` and `fs.realpath` before storing `projects.root_path`. |
| Registering a non-git folder or bare git repo | Reject with `400` and descriptive error; create no DB rows. |
| Registering an already-registered repo root | Reject with `409` returning `existingProjectId`; do not create a duplicate **Project**. |
| Auto-generated branch `singularity/<generated-name>` or managed dir already exists | Auto-append `-2`, `-3`, … until both local branch and `<appInternalRoot>/worktrees/<projectId>/<generated-name>` are free. Generated names are `adjective-verb-noun-NN`, not a slug of the opening prompt. |
| User explicitly names a branch already checked out in a **Worktree** | Do not call `git worktree add`; mount that existing **Worktree** (origin `'mounted'` if external, or existing row if known). |
| User explicitly names an existing local branch that is *not* checked out | Create managed **Worktree** checking out that existing branch (`git worktree add <path> <branch>`, without `-b`). |
| `.worktreeinclude` contains `../`, absolute path, symlink escaping primary checkout, or missing path | Reject traversal/absolute/escaping symlink with a warning (never copy outside primary **Worktree**); skip missing paths with a warning without failing session creation. |
| Second **Code Session** tries to start a turn writing to a **Worktree** currently held as `writer` | Refuse turn start with `409` naming the locking session (`lockedByCodeSessionId`, `lockedByTitle`); never steal or auto-queue write ownership. |
| New session unchecks **Create worktree** while primary **Worktree** is locked by another running session | Create session mounting the primary **Worktree** as `reader` (per §4); if opening prompt is sent while locked, refuse turn with `409` (or run read-only if user requested read-only). |
| Daemon crashes or restarts mid-turn | `recovery.ts` marks `code_messages` with `status = 'streaming'` as `'interrupted'`, resets all `code_session_mounts` with `role = 'writer'` to `'reader'`, marks code-session `sessions` rows `'parked'`, and expires pending code-session `approvals`. |
| Archive or delete when 1+ managed **Worktrees** have uncommitted/untracked changes and `forceDirty` is false | Return `409` with `code: 'DIRTY_WORKTREES'` listing **every** dirty managed **Worktree** in one response so the UI prompts once; re-calling with `forceDirty: true` runs `git worktree remove --force`. |
| Archive or delete when a managed **Worktree** is still mounted by another **Code Session** | Unmount from this session and archive/delete the session record, but skip `git worktree remove` while another session still references that `worktree_id` (clean up only when the last referencing session releases it). |
| Reopen archived **Code Session** | Restore transcript and set `status = 'active'`. For each previously managed **Worktree**: recreate via `git worktree add <path> <branch>` if the local branch still exists (skipping if branch is checked out elsewhere → mount existing); if branch is missing, omit mount and return a warning. For each previously mounted **Worktree**: remount if path still exists on disk, else omit with warning. |
| `gh` CLI missing, unauthenticated, non-GitHub remote, or >5s timeout | Return `ghAvailable: false` (or `null` status for that worktree) without failing the canvas; UI shows branch name with no PR status icon. Cache results 30s in-memory per worktree. |
| `code_loose` session runs `git push --force`, `git push origin main` (default branch), or touches outside mounted **Worktrees** | `ApprovalGate` forces `forceAsk` (`Approve Once` / `Deny`); `ExecutionIsolator` independently blocks out-of-bounds filesystem writes. |
| **Bot** calls `steer_code_session` on a **Code Session** it did not launch, or calls `PATCH` to set `code_loose` | Refuse with `403` / tool error; a **Bot** may steer/read only root **Code Sessions** where `linked_bot_id === callerBotId`. |
| **Bot** calls `launch_code_session` on an unregistered path | Refuse with tool error instructing the **Bot** to call `register_project` (which raises a human **Approval**). |

---

## 5. Exact Touchpoints (Files / Tools / UI)

### Reuse / Extend (Do Not Duplicate)
- **Storage & migrations:** `packages/storage/src/repositories.ts` (`StorageRepositories`, `SessionRepository`, `ApprovalRepository`), `packages/storage/src/sqlite/migrations.ts` (Migration v6), `packages/storage/src/sqlite/provider.ts`.
- **ACP runtime & isolation:** `packages/acp/src/isolator.ts` (`IsolationPolicy`, `buildSeatbeltProfile`, `ExecutionIsolator`), `packages/acp/src/session-pool.ts`, `packages/acp/src/handoff.ts`, `packages/acp/src/driver.ts` (advertise optional `supportsCodeMode` capability).
- **Daemon core:** `apps/daemon/src/approval-gate.ts` (`ApprovalGate`, `extractApprovalFields`), `apps/daemon/src/harness-mcp.ts` (`HARNESS_TOOL_DEFINITIONS`, `HarnessMcpServer`), `apps/daemon/src/recovery.ts`, `apps/daemon/src/ws-hub.ts`, `apps/daemon/src/server.ts`, `apps/daemon/src/routes/system.ts` (`/stop-all`), `apps/daemon/src/routes/search.ts` (`GET /search`).
- **Desktop UI:** `apps/desktop/src/renderer/src/App.svelte`, `apps/desktop/src/renderer/src/lib/api/client.ts`, `apps/desktop/src/renderer/src/lib/stores/ui.svelte.ts`, `apps/desktop/src/renderer/src/lib/stores/approvals.svelte.ts`, existing transcript/prose/tool-drawer/diff/composer/inline-approval/command-palette components under `apps/desktop/src/renderer/src/lib/components/{chat,approvals,workbench}/`.

### Packages / Files to Modify or Create
- **`packages/contracts`:** Edit `providers.ts`, `approvals.ts`, `search.ts`, `ws.ts`, `index.ts`; add `code-sessions.ts` `(new)`.
- **`packages/storage`:** Edit `repositories.ts`, `sqlite/migrations.ts`, `sqlite/provider.ts`, `sqlite/schema.ts`; add `code-sessions` repository methods (`ProjectRepository`, `WorktreeRepository`, `CodeSessionRepository`, `CodeMessageRepository` interfaces + SQLite implementations).
- **`packages/acp`:** Edit `isolator.ts` (add Code Session isolation mode allowing mounted worktrees + specific managed worktree subpaths while keeping rest of `appInternalRoot` and bot homes denied), `driver.ts` (`supportsCodeMode` capability + option passthrough).
- **`apps/daemon`:**
  - Add `src/code/git-worktree.ts` `(new)` (git root normalization, default branch detection, managed worktree add/remove, `.worktreeinclude` safe copier, dirty check, file tree, git diff, `gh pr view` 30s TTL cache + 5s timeout).
  - Add `src/code/code-session-orchestrator.ts` `(new)` (turn lifecycle, turn-scoped write-lock claim/release, worktree instruction discovery, ACP session launch/stream/stop/handoff, post-push PR refresh).
  - Add `src/routes/code-sessions.ts` `(new)` and `src/routes/projects.ts` `(new)`.
  - Edit `src/approval-gate.ts` (`code_default`/`code_loose` policy + static git force-push/default-branch guardrails + nullable `botId` + `project_register` category), `src/harness-mcp.ts` (4 new **Bot** tools), `src/recovery.ts`, `src/routes/system.ts`, `src/routes/search.ts`, `src/server.ts`.
- **`apps/desktop`:**
  - Edit `src/renderer/src/lib/api/client.ts`, `src/renderer/src/lib/api/types.ts`, `src/renderer/src/lib/stores/ui.svelte.ts` (`activeSurface: 'bots' | 'code'`), `src/renderer/src/lib/stores/approvals.svelte.ts`, `src/renderer/src/App.svelte`, `src/renderer/src/lib/components/workbench/*` (rail switch + `Cmd+K` hits), `src/renderer/src/lib/components/chat/*` (Bot conversation Code Session card).
  - Add `src/renderer/src/lib/stores/code-sessions.svelte.ts` `(new)` and `src/renderer/src/lib/components/code/` `(new)` (`CodeRail.svelte`, `NewCodeSessionModal.svelte`, `CodeSessionCanvas.svelte`, `WorktreeInspector.svelte`, `CodeSessionBotCard.svelte`).

### `singularity-harness` Tool Signatures (`apps/daemon/src/harness-mcp.ts`)
All four tools are exposed to **Bots** only and execute non-blocking for turn starts:

| Tool | Input Schema | Output Schema | Explicit Omissions |
| --- | --- | --- | --- |
| `register_project` | `{ path: string, name?: string }` | `{ status: 'pending_approval', approvalId: string, normalizedPath: string } \| { status: 'already_registered', projectId: string }` | Never registers without human **Approval**. |
| `launch_code_session` | `{ projectId: string, prompt: string, title?: string, providerProfileId?: string, model?: string, effort?: string, createWorktree?: boolean, baseBranch?: string, branch?: string }` | `{ codeSessionId: string, turnId: string, status: 'running' \| 'waiting_approval', worktrees: { id, path, branch, origin, role }[] }` | Non-blocking; does not wait for turn completion; cannot set `code_loose`. |
| `steer_code_session` | `{ codeSessionId: string, message: string }` | `{ codeSessionId: string, turnId: string, status: 'running' \| 'waiting_approval' }` | Refuses sessions not launched by this **Bot**; cannot alter provider, model, effort, or `autonomyPolicy`. |
| `read_code_session` | `{ codeSessionId: string }` | `{ codeSessionId, title, status, runtimeState, linkedConversationId, worktrees: { id, branch, origin, role, prStatus }[], pendingApprovalCount, lastMessageSummary }` | **Omits tool stream / tool call blocks** (canvas shows full trace). |

### UI / Surface Contract (`apps/desktop`)
Follows [06-ui-ux-design.md](../06-ui-ux-design.md) (floating rail, hairline borders, single hidden-inset titlebar, Light and Dark):

```text
┌──────────────────────────────────────────────────────────────────────────┐
│ ┌────────────────────┐                                                   │
│ │ ● ● ●              │   singularity / fix-auth            [Stop] [≡ ◫] │
│ │ ✦ Singularity      │   ─────────────────────────────────────────────  │
│ │ [ Bots | Code ]    │   transcript (reuses chat blocks + inline Appr.) │
│ │ ────────────────── │   ┌──────────────────────────────────────────┐   │
│ │  Approvals         │   │ Ask for a change…          ● Model  [↑] │   │
│ │                    │   └──────────────────────────────────────────┘   │
│ │  PROJECTS        + │                                                   │
│ │   singularity      │   Inspector: selected Worktree (+ Add Worktree)  │
│ │     ● fix-auth     │   files · diff · PR status [↻]                   │
│ │     ○ add-tests    │                                                   │
│ │     ○ Archived     │                                                   │
│ │   other-repo       │                                                   │
│ └────────────────────┘                                                   │
└──────────────────────────────────────────────────────────────────────────┘
```

- **States required:**
  - *Empty:* No registered **Projects** → quiet CTA to register a git repo (native folder picker via existing preload bridge); no active sessions under a **Project** → inline "New Code Session" trigger.
  - *Loading:* Skeleton rows for inspector file tree/diff and subtle spinner while refreshing PR status.
  - *Error:* Inline banner on failed git/worktree operations, lock-conflict notice naming the holding session, single confirmation dialog listing every dirty managed **Worktree** on archive/delete.
  - *Disabled:* Send button disabled while turn is `running` or session is `archived` (replaced by Reopen bar); Code Mode toggle hidden when `codeMode === 'unsupported'`; `Approve Always` omitted on Code Session **Approval** cards.
- **Shortcuts & navigation:** `Cmd+K` lists **Projects** and **Code Sessions** (selecting switches to Code surface and opens the session); `Cmd+Shift+.` triggers **Stop All** (cancels **Bot** and **Code Session** turns).
- **Bot card in Direct Chat / Channel / Thread:** Compact card rooted at the launched **Code Session** showing title, running/waiting dot, mounted **Worktree** PR status, and pending **Approvals**; clicking opens the full session on the Code surface; does NOT inline the tool stream.

---

## 6. Ordered Milestones
Shared contracts and storage land first (M1), enabling clean vertical slices afterward. Each milestone builds, typechecks, and passes tests independently.

1. **Milestone 1 — Contracts, Migration v6, and Storage Repositories:** Add `code-sessions.ts` contracts, update `providers.ts` / `approvals.ts` / `search.ts` / `ws.ts`, ship SQLite Migration v6 (including `sessions`/`approvals` nullable `bot_id` rebuilds and single-writer partial unique index), and implement typed repositories in `packages/storage`.
   - *Owns:* `packages/contracts/src/**`, `packages/storage/src/**`
   - *Exit check:* Storage integration tests prove Migration v6 on fresh and v5-upgraded DBs, single-writer unique constraint enforcement, nullable `bot_id` sessions/approvals, and Phase 7 seam columns persisted as `NULL`/`collaborative`.

2. **Milestone 2 — Git/Worktree Service, Isolation, and `ApprovalGate` Guardrails** *(depends on M1)*: Build `git-worktree.ts` (registration normalization, managed worktree creation, `.worktreeinclude` safe copying, branch collision rules, dirty detection, archive/reopen, diff/files, cached `gh pr view`), extend `packages/acp/src/isolator.ts` for Code Session Seatbelt/policy rules, and extend `ApprovalGate` for `code_default`/`code_loose` + static force-push/default-branch guardrails + `project_register`.
   - *Owns:* `packages/acp/src/isolator.ts`, `packages/acp/src/driver.ts`, `apps/daemon/src/code/git-worktree.ts`, `apps/daemon/src/approval-gate.ts`, `apps/daemon/src/routes/projects.ts`
   - *Exit check:* Unit/integration tests against real temp git repos verify registration normalization, `.worktreeinclude` traversal rejection, managed vs. mounted archive/reopen, Seatbelt profile allow-after-deny ordering, and `code_default`/`code_loose` approval gating.

3. **Milestone 3 — Code Session Orchestrator, REST/WS Routes, Recovery & `Stop All`** *(depends on M2)*: Build `code-session-orchestrator.ts`, `/code-sessions` REST routes, WS streaming events, worktree instruction layering (writable mount first, no `~/Singularity/` or **Bot** prompt leakage), turn-scoped write-lock claim/release, model/effort/Code Mode/`Session Handoff` updates, `recovery.ts` crash cleanup, `GET /search` hits, and `POST /stop-all` cancellation.
   - *Owns:* `apps/daemon/src/code/code-session-orchestrator.ts`, `apps/daemon/src/routes/code-sessions.ts`, `apps/daemon/src/recovery.ts`, `apps/daemon/src/routes/system.ts`, `apps/daemon/src/routes/search.ts`, `apps/daemon/src/server.ts`
   - *Exit check:* Daemon integration tests run a full mocked-ACP root **Code Session** turn end-to-end (stream → `code_messages`, lock conflict `409`, stop, crash recovery releasing `writer` lock, `Session Handoff`, archive/reopen, `Stop All`).

4. **Milestone 4 — Bot Launch & Steer (`singularity-harness`)** *(depends on M3; parallel with M5)*: Wire `register_project`, `launch_code_session`, `steer_code_session`, and `read_code_session` in `apps/daemon/src/harness-mcp.ts` and register the callbacks in `apps/daemon/src/server.ts` with ownership checks, non-blocking returns, and `project_register` approval execution.
   - *Owns:* `apps/daemon/src/harness-mcp.ts`, `apps/daemon/src/server.ts` *(harness callback wiring only)*, `apps/daemon/src/code/harness-code-sessions.test.ts` `(new)`
   - *Exit check:* Harness tests prove **Bot** project registration requires human **Approval**, `launch_code_session` and `steer_code_session` return non-blocking with `linked_bot_id`/`linked_conversation_id`, `read_code_session` omits tool streams, and cross-**Bot** steer or `code_loose` escalation is refused.

5. **Milestone 5 — Code Surface UI & Bot Card** *(depends on M3; parallel with M4)*: Implement `Bots | Code` rail switch, **Projects** tree + Archived group, New Code Session modal, Code Session canvas (transcript, inline Approvals without `Approve Always`, model/effort/Code Mode/posture controls, Stop), Worktree inspector (files, diff, PR status badge + refresh, Add Worktree), dirty-worktree confirmation dialog, `Cmd+K` entries, `Cmd+Shift+.` Stop All, and the conversation **Bot** card.
   - *Owns:* `apps/desktop/src/**`
   - *Exit check:* Desktop unit/store tests pass and Light + Dark visual checks against [06-ui-ux-design.md](../06-ui-ux-design.md) confirm layout, hairline borders, single titlebar, and all empty/loading/error/active states.

---

## 7. Verification ("Done When")

### Automated Gates
- `mise exec -- pnpm build`
- `mise exec -- pnpm typecheck`
- `mise exec -- pnpm test`

### Behavioral Checks (Unit / Integration)
- `(M1)` Migration v6 upgrades an existing v5 SQLite DB without data loss; `sessions` and `approvals` accept `bot_id = NULL` for code sessions; partial unique index blocks two simultaneous `writer` rows on the same `worktree_id`.
- `(M1)` Phase 7 seams exist on `code_sessions` (`parent_code_session_id = NULL`, `lifecycle = 'collaborative'`, `brief_json = NULL`) and `code_messages` (`counterpart_code_session_id = NULL`); `ActorKindSchema` does NOT contain `'code_session'`.
- `(M2)` Registering a subdirectory normalizes to git root; non-git and bare repos return `400`; duplicate root returns `409` with `existingProjectId`.
- `(M2)` Managed **Worktree** creation copies safe `.worktreeinclude` entries, rejects `../` and escaping symlinks, auto-suffixes colliding generated slugs, mounts an already-checked-out explicit branch instead of recreating, and checks out an existing unchecked-out local branch without `-b`.
- `(M2)` Generated Seatbelt profile denies `~/.singularity/**` and `~/Singularity/bots/**` while allowing the session's mounted managed **Worktree** subpaths after the deny rule.
- `(M2)` `code_default` auto-allows edits inside mounted `writer` **Worktrees** and asks on shell/network/outside paths; `code_loose` auto-allows shell/commit/push inside mounted **Worktrees** and forces `Approval` (`forceAsk`) on `--force`, `-f`, `--force-with-lease`, `+refspec`, pushing `default_branch`, and outside paths.
- `(M2)` `gh pr view` uses 30s TTL cache + 5s timeout and degrades cleanly to `ghAvailable: false` when `gh` is absent or fails.
- `(M3)` Starting a turn claims `writer`; a concurrent writer turn on the same **Worktree** returns `409` naming the holding session; turn completion, `POST /stop`, and daemon crash recovery (`recovery.ts`) release `writer` back to `reader`.
- `(M3)` Provider prompt receives **Workspace** **MCP Servers**, **Skills**, and mounted **Worktree** instructions (writable first) without `~/Singularity/` or linked **Bot** instructions; switching `providerProfileId` triggers **Session Handoff** without **Approval**; `POST /stop-all` cancels both **Bot** and **Code Session** turns.
- `(M3)` Archiving/deleting a session with dirty managed **Worktrees** returns `409 DIRTY_WORKTREES` listing every dirty worktree in one payload; confirming with `forceDirty: true` removes managed worktrees while leaving mounted worktrees, local/remote branches, and PRs intact; shared managed worktrees wait until the last referencing session unmounts; reopen restores transcript and recreates managed worktrees for existing branches (warning on missing branches).
- `(M4)` `register_project` raises a `project_register` **Approval**; `launch_code_session` and `steer_code_session` return non-blocking; `read_code_session` omits tool streams; steering another **Bot**'s session or setting `code_loose` via a **Bot** is rejected.
- `(M5)` Desktop store/event tests verify live turn streaming, `Bots | Code` surface toggle, `Cmd+K` jumping to a **Project**/**Code Session**, and **Bot** card rendering pending approvals without tool traces.

### Manual / Visual Checks
- Visually verify the Code surface (rail switch, empty state, active session transcript + inspector files/diff/PR icon, New Session modal, dirty-worktree confirmation dialog, and conversation **Bot** card) in **both Light and Dark themes** via the `browser` subagent against [06-ui-ux-design.md](../06-ui-ux-design.md).
