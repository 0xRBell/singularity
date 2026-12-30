# Single CLI App, Embedded `/mcp` Server & `Harnesses` Workbench View

**One-liner:** `apps/daemon` owns the external `/mcp` Streamable HTTP server (`@modelcontextprotocol/sdk`), durable **Run** lifecycle, git common-dir **Project** auto-registration, and **Agent** execution; `apps/cli` owns the `singularity` CLI and `stdio` MCP bridge; `@singularity/web` owns the pinned **`Harnesses`** view and Settings → MCP configuration; `apps/desktop` stays an optional thin Electron shell.
**Status:** Implemented
**Depends on:** PR `#58` (`feat(daemon,web,desktop): serve standalone web UI from daemon and shrink Electron to thin shell`, serving `@singularity/web` from `apps/daemon` on `:43010`) and [`designs/shift-left-mechanical-gates.md`](./shift-left-mechanical-gates.md) (Phase 1 green `pnpm gate` baseline).
**References:** [`GLOSSARY.md`](../GLOSSARY.md), [`ADR-0001`](../docs/adr/0001-decoupled-local-daemon.md), [`ADR-0002`](../docs/adr/0002-acp-first-provider-architecture.md), [`ADR-0003`](../docs/adr/0003-swappable-storage-and-filesystem-boundary.md), [`ADR-0004`](../docs/adr/0004-singularity-owns-the-code-session-tree.md), [`ADR-0005`](../docs/adr/0005-managed-worktrees-follow-the-code-session.md), [`ADR-0015`](../docs/adr/0015-native-acp-agent-driven-checklists.md), [`ADR-0021`](../docs/adr/0021-daemon-served-web-ui-and-cookie-session-auth.md), [`ADR-0022`](../docs/adr/0022-embed-mcp-server-and-cli-in-daemon.md), [`designs/ui-principles.md`](./ui-principles.md).

---

## 1. Non-Goals & Scope Fence

- **Do NOT** expose **Bots**, **Channels**, **Direct Chats**, **Routines**, **Services**, or **Workspace** CRUD tools on external `/mcp` (strictly fenced to **Agent** and **Run** orchestration; keep `apps/daemon/src/mcp/` modular so additional opt-in namespaces can mount in a future phase).
- **Do NOT** add a third `read-only` **Agent** **Autonomy Policy** (reuse Singularity's exact two-tier `code_default` = **Supervised** and `code_loose` = **Auto** policies per [ADR-0022](../docs/adr/0022-embed-mcp-server-and-cli-in-daemon.md)).
- **Do NOT** expose legacy `singularity-mcp` tool names (`create_session`, `resume_session`, `list_sessions`) — clean-break **Agent** vocabulary only (`create_agent`, `resume_agent`, `list_agents`).
- **Do NOT** port `singularity-mcp`'s standalone YAML config (`~/.config/singularity-mcp/config.yaml`) or standalone web dashboard — **Provider Profiles** and settings live in Singularity's SQLite **Workspace** and `~/.singularity/config.json`.
- **Do NOT** mount `/mcp` on the isolated webhook port (`43020`) or bypass `AuthStrategy` on `/mcp`.
- **Do NOT** display **Harness**-spawned **Agents** inside `CodeRail` (they live exclusively in the dedicated pinned **`Harnesses`** view).
- **Do NOT** auto-create a git worktree silently on a `worktree_busy` write-lock conflict (fail fast with an actionable `worktree_busy` error).
- **Do NOT** drop or break `apps/desktop` (the thin Electron shell continues to share the daemon on `:43010`).
- **Do NOT** include **Checklist** payloads in MCP tool outputs ([ADR-0015](../docs/adr/0015-native-acp-agent-driven-checklists.md); **Checklists** are observed in the workbench UI).

---

## 2. Invariants & Security Boundaries

1. **Single control-plane auth on `/mcp`:** `POST`, `GET`, and `DELETE` on `/mcp` (and `/mcp/`) mount on `apps/daemon`'s control-plane server (`:43010`) behind `AuthStrategy` (`Authorization: Bearer <token>` from `~/.singularity/daemon.token`). Unauthenticated requests return `401`. Never mount `/mcp` on the webhook server (`:43020`).
2. **Strict secret & command redaction:** `list_providers` returns **Provider Profile** ID, name, driver ID, enabled/auth availability, default model/effort, and cached model/effort catalog — **never** `commandOverride`, `args`, `envSecretRefs`, or raw secret values.
3. **Typed **Harness** attribution:** `harness` is a first-class `ActorKind` and `CodeSessionTurnInitiator`. Every **Harness**-created **Agent** persists `createdByActorKind = 'harness'` and `createdByActorId = <harnessName>` (default `'mcp'`); every **Harness**-triggered prompt execution persists a durable `agent_runs` row with `id` (`run_<uuid>`), linked to its `codeSessionId` and `turnId`.
4. **Optional `allowed_roots` & Seatbelt confinement:**
   - When `WorkspaceSettings.mcpAllowedRoots` is non-empty, `create_agent(cwd)` resolves symlinks (`fs.promises.realpath` after tilde expansion) and rejects any `cwd` outside every canonical allowed root with `INVALID_CWD`.
   - All file and shell operations remain confined by Singularity's existing `ExecutionIsolator` (Seatbelt) to the mounted **Worktree** (or the non-git `externalCwd` / scratch directory).
5. **Canonical git **Project** auto-registration:**
   - If `cwd` is inside a git work tree (main checkout, subdirectory, or linked worktree), `GitWorktreeService.resolveRepoAndWorktree` resolves the canonical main repository root via `--git-common-dir` / `git worktree list --porcelain` so exactly **one** **Project** is auto-registered per repository, attaches the checkout root (`--show-toplevel`) as a `mounted` **Worktree**, and preserves any subdirectory path in `externalCwd` as the ACP working directory.
   - If `cwd` is an existing non-git directory, the **Agent** runs without a **Project** mount, using `externalCwd` as its Seatbelt-confined writable working directory.
   - If `cwd` is omitted, the **Agent** runs as Singularity's existing repo-less scratch **Agent** (`<appInternalRoot>/agent-scratch/<codeSessionId>`).
6. **Single-writer **Worktree** lock & single active **Run** per **Agent**:**
   - Mounting a **Worktree** as `role: 'writer'` (default for `create_agent`) obeys the unique partial index on `code_session_mounts`. If another active **Agent** holds the writer lock, `create_agent` fails fast with `worktree_busy` (including `locking_agent_id` and retry instructions for `create_worktree: true` or `role: 'reader'`).
   - At most one active **Run** (`running` or `waiting_approval`) may exist per **Agent**; overlapping `resume_agent` or human turns reject with `agent_busy` (`409`).
7. **Autonomy Policy & Harness escalation cap:**
   - **Harness**-spawned **Agents** default to `WorkspaceSettings.mcpDefaultAutonomyPolicy` (default `'code_default'` = **Supervised**).
   - Passing `autonomy_policy: 'auto'` (`code_loose`) is refused with `AUTO_POLICY_DISABLED` unless `WorkspaceSettings.mcpAllowAutoPolicy === true`.
8. **Unattended **Approval** timeout:** Pending **Approvals** raised during a **Harness** **Run** register a timeout of `WorkspaceSettings.mcpApprovalTimeoutSec * 1000` (default `300_000` ms) on `ApprovalGate`, transitioning the **Run** to `waiting_approval` while pending and back to `running` when resolved (or denying with timeout note when elapsed).
9. **Boot crash recovery:** `runBootCrashRecovery` transitions any `agent_runs` in `running` or `waiting_approval` to `interrupted` (`error = 'daemon_restarted'`, `completedAt = now`) alongside existing message, writer-lock, approval, and checklist reconciliation.
10. **Package boundaries (ADR-0001, ADR-0003):** `apps/cli` has zero Electron imports and zero direct `better-sqlite3` queries (coordinates with the daemon exclusively over HTTP/lifecycle helpers or spawns `apps/daemon/dist/index.js`); `packages/contracts` retains zero internal `@singularity/*` dependencies; all SQL lives in `packages/storage`.

---

## 3. Data & Contract Changes

### 3.1 Shared Contracts (`packages/contracts`)

| File / Schema | Field / Export | Type / Values | Default / Nullability / Notes |
| --- | --- | --- | --- |
| `packages/contracts/src/common.ts` (`ActorKindSchema`) | `'harness'` | Added to `z.enum(['human', 'bot', 'routine', 'service', 'connector', 'harness'])` | Typed **Actor** kind for external **Harnesses**. |
| `packages/contracts/src/common.ts` (`WorkspaceSettingsSchema`) | `mcpAllowedRoots` | `z.array(SafePathStringSchema)` | `.default([])`. Empty = unrestricted local `cwd`s. |
| `packages/contracts/src/common.ts` (`WorkspaceSettingsSchema`) | `mcpDefaultAutonomyPolicy` | `CodeAutonomyPolicySchema` | `.default('code_default')`. |
| `packages/contracts/src/common.ts` (`WorkspaceSettingsSchema`) | `mcpAllowAutoPolicy` | `z.boolean()` | `.default(false)`. Explicit opt-in before Harnesses may request `auto` (`code_loose`). |
| `packages/contracts/src/common.ts` (`WorkspaceSettingsSchema`) | `mcpApprovalTimeoutSec` | `z.number().int().min(10).max(3600)` | `.default(300)`. Seconds before pending Harness **Approval** auto-denies. |
| `packages/contracts/src/common.ts` (`WorkspaceSettingsSchema`) | `mcpDefaultSyncTimeoutSec` | `z.number().int().min(5).max(300)` | `.default(120)`. Default sync wait before background fallback. |
| `packages/contracts/src/code-sessions.ts` (`CodeSessionTurnInitiatorSchema`) | `'harness'` | Added to `z.enum(['human', 'bot', 'parent', 'harness'])` | Recorded on `lastTurnInitiator`. |
| `packages/contracts/src/code-sessions.ts` (`CodeSessionSchema`) | `createdByActorKind`, `createdByActorId`, `externalCwd` | `ActorKindSchema`, `string \| null`, `string \| null` | Defaults `'human'`, `null`, `null`. `externalCwd` stores non-git directory or repo subdirectory cwd. |
| `packages/contracts/src/agent-runs.ts` *(new)* | `AgentRunStatusSchema` | `'running' \| 'waiting_approval' \| 'completed' \| 'failed' \| 'cancelled' \| 'interrupted'` | Terminal states: `completed`, `failed`, `cancelled`, `interrupted`. |
| `packages/contracts/src/agent-runs.ts` *(new)* | `AgentRunSchema` | `{ id, workspaceId, codeSessionId, turnId, initiatorKind: ActorKind, initiatorId: string \| null, status: AgentRunStatus, output: string \| null, stopReason: string \| null, error: string \| null, durationMs: number, toolCallCount: number, startedAt: datetime, completedAt: datetime \| null, updatedAt: datetime }` | Durable **Run** record. |
| `packages/contracts/src/agent-runs.ts` *(new)* | `PendingApprovalSummarySchema` | `{ id: string, category: ApprovalCategory, title: string }` | Surfaced in MCP tool/resource payloads when `status === 'waiting_approval'`. |
| `packages/contracts/src/agent-runs.ts` *(new)* | `McpRunResultSchema` | `{ agent_id, run_id, status, output?, stop_reason?, error?, duration_ms, tool_call_count, worktree_path?, dashboard_url, resource_uri, next_action?, pending_approval? }` | Canonical wire payload for `create_agent`, `resume_agent`, `get_run`, and `singularity://runs/{run_id}`. |
| `packages/contracts/src/agent-runs.ts` *(new)* | `McpConfigSnippetResponseSchema` | `{ daemonUrl, mcpUrl, stdioCommand, snippets: { claudeDesktop, cursor, codex, streamableHttp } }` | Returned by `GET /api/v1/system/mcp-config`. |
| `packages/contracts/src/ws.ts` (`WsEventTypeSchema`) | `'agent_run.updated'` | Added to `WsEventTypeSchema`; payload `{ run: AgentRun, pendingApproval?: PendingApprovalSummary \| null }` | Broadcast on Run creation, status change, and terminal settlement. |
| `packages/contracts/src/index.ts` | Re-export `./agent-runs.js` | — | — |

### 3.2 SQLite Schema & Repositories (`packages/storage`)

Migration `version: 17`, `name: '0017_harness_agents_and_runs'` in `packages/storage/src/sqlite/migrations.ts` (and matching Drizzle schema in `packages/storage/src/sqlite/schema.ts`):

| Table | Columns / Indexes | Notes |
| --- | --- | --- |
| `code_sessions` *(alter)* | `created_by_actor_kind TEXT NOT NULL DEFAULT 'human'`, `created_by_actor_id TEXT`, `external_cwd TEXT`; index `idx_code_sessions_workspace_actor(workspace_id, created_by_actor_kind, updated_at)` | Backwards-compatible defaults for all existing rows. |
| `agent_runs` *(new)* | `id TEXT PRIMARY KEY`, `workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE`, `code_session_id TEXT NOT NULL REFERENCES code_sessions(id) ON DELETE CASCADE`, `turn_id TEXT NOT NULL`, `initiator_kind TEXT NOT NULL`, `initiator_id TEXT`, `status TEXT NOT NULL`, `output TEXT`, `stop_reason TEXT`, `error TEXT`, `duration_ms INTEGER NOT NULL DEFAULT 0`, `tool_call_count INTEGER NOT NULL DEFAULT 0`, `started_at TEXT NOT NULL`, `completed_at TEXT`, `updated_at TEXT NOT NULL`; indexes `idx_agent_runs_session_started(code_session_id, started_at)`, `idx_agent_runs_workspace_status(workspace_id, status)`, `idx_agent_runs_turn(code_session_id, turn_id)` | Durable **Run** store behind `AgentRunRepository`. |

`packages/storage/src/repositories.ts`:
- Add `AgentRunRepository` (`create`, `getById`, `getByTurnId`, `getActiveByCodeSession`, `listByCodeSession`, `listByWorkspace`, `update`, `markActiveInterruptedOnBoot`) to `StorageRepositories`.
- Extend `CodeSessionRepository.list` optional filter with `createdByActorKind?: ActorKind`.

### 3.3 Daemon HTTP & MCP Endpoints (`apps/daemon`)

| Endpoint | Auth | Request / Response | Notes |
| --- | --- | --- | --- |
| `POST /mcp`, `GET /mcp`, `DELETE /mcp` (and `/mcp/`) | Standard `AuthStrategy` | Streamable HTTP MCP via `@modelcontextprotocol/sdk` (`WebStandardStreamableHTTPServerTransport` / Node adapter) + MCP Tasks/Events wrapper | Rejects missing/invalid bearer token with `401`. |
| `GET /api/v1/code-sessions` | Standard `AuthStrategy` | Optional query `?origin=all\|human\|bot\|harness` (default `'all'`) | Existing response `ListCodeSessionsResponse` (with new `createdByActorKind`, `createdByActorId`, `externalCwd` fields on each summary). |
| `GET /api/v1/code-sessions/:id/runs` | Standard `AuthStrategy` | `200 { runs: AgentRun[] }` | Ordered newest-first for UI inspection. |
| `GET /api/v1/system/mcp-config` | Standard `AuthStrategy` (human actor only) | `200 McpConfigSnippetResponse` | Generates copy-ready Harness setup snippets for Settings → MCP. |

---

## 4. State Transitions & Edge Cases

### Run Lifecycle

```text
[Created] --(turn started)--> [running]
[running] --(ApprovalGate wait)--> [waiting_approval]
[waiting_approval] --(human approves/denies | timeout)--> [running]
[running] --(turn completes)--> [completed]
[running | waiting_approval] --(cancel_run / UI Stop)--> [cancelled]
[running | waiting_approval] --(provider crash / error)--> [failed]
[running | waiting_approval] --(daemon restart recovery)--> [interrupted]
```

### Edge Cases & Failure Modes

| Scenario | Expected Behavior |
| --- | --- |
| Two parallel `create_agent` calls target the same unregistered git repository | Auto-registration catches `UNIQUE constraint failed` on `uq_projects_workspace_root_path` (and `uq_worktrees_workspace_path`), re-reads the winning **Project**/**Worktree**, and proceeds idempotently; then normal writer-lock check applies. |
| `create_agent` receives a linked git worktree path or a subdirectory of a git repo | `resolveRepoAndWorktree` resolves canonical main repo via `--git-common-dir` / `git worktree list --porcelain` (registering one **Project**), registers `--show-toplevel` as a `mounted` **Worktree**, and stores the subdirectory in `externalCwd` so ACP executes inside the exact requested folder while Seatbelt covers the **Worktree**. |
| `create_agent` receives a non-git directory | Validates path exists, is a directory, and passes `mcpAllowedRoots`; creates a repo-less **Agent** with `externalCwd = canonicalPath` and Seatbelt write/read confined to `externalCwd` (no **Project** created). |
| `create_agent` omits `cwd` | Creates a repo-less scratch **Agent** using Singularity's existing `<appInternalRoot>/agent-scratch/<codeSessionId>`. |
| `create_agent` receives a nonexistent path, file path, NUL byte, or path outside `mcpAllowedRoots` | Fails before DB write with MCP tool error `INVALID_CWD`. |
| Parallel `create_agent` targets a **Worktree** that already has an active `writer` **Agent** | Fails fast with `worktree_busy`, returning `{ code: "worktree_busy", locking_agent_id, message: "Worktree already has an active writer Agent; retry with create_worktree: true or role: 'reader'" }`. Never silently redirects writes into a different worktree. |
| `create_agent` passes `create_worktree: true` on a git `cwd` | Auto-registers the **Project** (if absent), spins up a fresh managed **Worktree** via `GitWorktreeService`, mounts it as `writer`, and returns `worktree_path` in `McpRunResult`. If `create_worktree: true` is passed with a non-git or omitted `cwd`, rejects with `INVALID_CWD`. |
| `resume_agent` (or UI send) targets an **Agent** with an active **Run** | Rejects with `agent_busy` (`409`); never interleaves two concurrent turns on one **Agent**. |
| `resume_agent` targets an archived **Agent** | Rejects with `AGENT_ARCHIVED` (`409`). |
| `create_agent` / `resume_agent` exceeds `timeout_seconds` (default `mcpDefaultSyncTimeoutSec = 120s`) | Does **not** cancel the **Run**. Returns `status: "running"` (or `"waiting_approval"`), `resource_uri`, `dashboard_url`, and `next_action: "call get_run with wait_seconds or subscribe to singularity://runs/<run_id>"`. |
| `get_run(wait_seconds)` client disconnects mid-wait | Aborts the wait listener immediately via `AbortSignal` without cancelling or mutating the underlying **Run**. |
| Harness requests `autonomy_policy: "auto"` when `mcpAllowAutoPolicy === false` | Rejects before creating/resuming with `AUTO_POLICY_DISABLED` instructing the user to enable *"Allow Harnesses to request Auto policy"* in Settings → MCP. |
| Pending **Approval** times out vs. human clicks Approve simultaneously | `ApprovalGate` resolves once atomically; late resolver receives `409` / already-resolved no-op, and `agent_runs` transitions back to `running` only once. |
| `create_agent` passes `provider` string (e.g. `"codex"`, profile name, or profile UUID) | Resolves in order: exact `id`, case-insensitive exact `name`, unique `driverId` match among enabled **Provider Profiles**. Returns `PROVIDER_AMBIGUOUS` (listing matching IDs) if multiple profiles share a `driverId`, or `PROVIDER_NOT_FOUND`. |
| Daemon crashes or restarts mid-**Run** | `runBootCrashRecovery` marks active `agent_runs` as `interrupted` (`error = 'daemon_restarted'`), expires orphaned pending **Approvals**, releases writer locks, and finalizes in-flight **Checklists**. |
| Human clicks **Stop** or **Archive** on a **Harness**-spawned **Agent** in the UI | Active **Run** cancels cleanly (`status = 'cancelled'`), pushing MCP resource/task/event updates to connected **Harnesses**. |
| `singularity stdio` runs while daemon is offline | Reads config/port (`43010`), checks `/api/v1/system/health`; if offline, spawns detached `apps/daemon/dist/index.js` using the same protocol as `DaemonLifecycleManager`, polls health up to 5s, reads `~/.singularity/daemon.token`, and forwards JSON-RPC. If daemon still fails to start, replies to JSON-RPC requests (non-null `id`) with error `-32001`. |
| `singularity start` / `serve` runs while Electron (or another CLI) already serves `:43010` | Probes `/api/v1/system/health`: `start` reports already-online status (`exit 0`); `serve` exits non-zero with a clear message naming the active URL/port instead of crashing with raw `EADDRINUSE`. |

---

## 5. Exact Touchpoints (Files / Tools / UI)

### Reuse / Extend
- **`CodeSessionOrchestrator`** (`apps/daemon/src/code/code-session-orchestrator.ts`) — reuse ACP session pooling, streaming blocks, Checklists, Seatbelt isolation, human steering, Stop, and Archive; extend with `externalCwd` isolation, `role` mount option, `createdByActorKind`/`createdByActorId`, and `AgentRun` lifecycle hooks.
- **`GitWorktreeService`** (`apps/daemon/src/code/git-worktree.ts`) — extend with `resolveRepoAndWorktree(inputPath)` using `--git-common-dir` and `listGitWorktrees`.
- **`ApprovalGate`** (`apps/daemon/src/approval-gate.ts`) — reuse existing `approvalTimeoutMs` and `onWaitStateChange` callback hooks on `CodeSessionApprovalRequestInput` (add optional `approvalTimeoutMs` to `CodeSessionApprovalRequestInput` matching `ApprovalRequestInput`).
- **`runBootCrashRecovery`** (`apps/daemon/src/recovery.ts`) — extend to call `storage.repos.agentRuns.markActiveInterruptedOnBoot(workspaceId)`.
- **`DaemonLifecycleManager` protocol** (`apps/desktop/src/main/daemon-lifecycle.ts`) — mirror `/api/v1/system/health`, `/api/v1/system/shutdown`, `~/.singularity/daemon.token`, and `~/.singularity/logs/daemon.log` in `apps/cli/src/daemon-control.ts` so CLI and Electron interoperate seamlessly.
- **Workbench UI** (migrated by PR `#58` into `apps/web/src/lib/` from `apps/desktop/src/renderer/src/lib/`): extend `LeftRail.svelte`, `CodeRail.svelte`, `code-session-tree.ts`, `workbench-state.ts`, `stores/ui.svelte.ts`, `stores/code-sessions.svelte.ts`, `Settings` view, and reuse the existing **Agent** workspace view verbatim when opening any **Harness**-spawned **Agent**.

### Packages & Files to Create / Modify
- `packages/contracts/src/`: modify `common.ts`, `code-sessions.ts`, `ws.ts`, `index.ts`; create `agent-runs.ts` *(new)*.
- `packages/storage/src/`: modify `repositories.ts`, `sqlite/schema.ts`, `sqlite/migrations.ts`, and SQLite repo implementations (add `AgentRunRepository` + `code_sessions` actor/cwd columns).
- `apps/daemon/`:
  - `package.json`: add `@modelcontextprotocol/sdk`.
  - Modify `src/server.ts`, `src/recovery.ts`, `src/approval-gate.ts`, `src/code/git-worktree.ts`, `src/code/code-session-orchestrator.ts`, `src/routes/code-sessions.ts`, `src/routes/system.ts`.
  - Create `src/code/agent-run-manager.ts` *(new)* — owns `agent_runs` lifecycle, `waitForRun(runId, timeoutMs, signal)`, `cancelRun(runId)`, and in-memory event bus for MCP subscriptions/tasks/progress.
  - Create `src/mcp/server.ts` *(new)* — Streamable HTTP MCP handler (`@modelcontextprotocol/sdk`) mounted on `/mcp`.
  - Create `src/mcp/tools.ts` *(new)* — `list_providers`, `create_agent`, `resume_agent`, `get_run`, `list_agents`, `cancel_run`.
  - Create `src/mcp/resources.ts` *(new)* — `singularity://runs/{run_id}` (with ref-counted subscriptions), `singularity://skills/orchestrate`, and `singularity-orchestrate` prompt.
  - Create `src/mcp/tasks-events.ts` *(new)* — MCP Tasks (`tasks/get`, `tasks/result`, `tasks/cancel`, task-augmented `tools/call`) and `io.modelcontextprotocol/events` notifications (`run.waiting_approval`, `run.completed`, `run.failed`, `run.cancelled`).
  - Create `src/mcp/orchestrate-skill.md` *(new)* — updated orchestration playbook using `create_agent`, `resume_agent`, `list_agents`, `create_worktree: true`, `role: "reader"`, and `worktree_busy` guidance.
- `apps/cli/` *(new package `@singularity/cli`)*:
  - `package.json` (`"bin": { "singularity": "./dist/index.js" }`), `tsconfig.json`.
  - `src/index.ts` *(new)* — argument parser (`serve`, `start`, `stop`, `restart`, `status`, `logs`, `stdio`, `open`, `mcp-config`, `--version`, `--help`).
  - `src/daemon-control.ts` *(new)* — health probe, detached daemon spawn, remote shutdown, log tailing, browser open with PR `#58` auth handoff URL.
  - `src/stdio-bridge.ts` *(new)* — newline-delimited JSON-RPC stdin/stdout ↔ Streamable HTTP `/mcp` bridge (handles both `application/json` and `text/event-stream`, forwards `Mcp-Session-Id`, auto-reads `~/.singularity/daemon.token`, auto-starts daemon if offline).
  - `src/mcp-config.ts` *(new)* — client snippet generator (`claude`, `cursor`, `codex`, `http`).
- `apps/web/src/` *(post-PR `#58` paths)*:
  - Modify `lib/workbench-state.ts` (`MainView` += `'harnesses'`, `ReturnContext` += `{ kind: 'harnesses', label: 'Harnesses' }`), `lib/code-session-tree.ts` (`isHarnessManagedSession` excluded from `CodeRail`), `lib/stores/ui.svelte.ts`, `lib/stores/code-sessions.svelte.ts`, `lib/components/workbench/LeftRail.svelte`, `lib/components/code/CodeRail.svelte`, root view router, and Settings view.
  - Create `lib/components/harnesses/HarnessesView.svelte` *(new)* and `lib/components/settings/McpSettingsSection.svelte` *(new)*.

### MCP Surface Signatures (`POST/GET/DELETE /mcp`)

| Kind | Name / URI | Inputs | Outputs / Behavior |
| --- | --- | --- | --- |
| Tool | `list_providers` | `{}` | `{ providers: [{ id, name, driver_id, available, auth_status, default_model?, default_effort?, catalog? }] }` — **omits** `commandOverride`, `args`, `envSecretRefs`, and all secret values. |
| Tool | `create_agent` | `{ provider, prompt, cwd?, role?: "writer"\|"reader", create_worktree?: boolean, model?, effort?, autonomy_policy?: "supervised"\|"auto", async?: boolean, timeout_seconds?: number, title?, harness_name? }` | `McpRunResult` (`agent_id`, `run_id`, `status`, `output?`, `stop_reason?`, `error?`, `duration_ms`, `tool_call_count`, `worktree_path?`, `dashboard_url`, `resource_uri`, `next_action?`, `pending_approval?`). |
| Tool | `resume_agent` | `{ agent_id, prompt, model?, effort?, autonomy_policy?: "supervised"\|"auto", async?: boolean, timeout_seconds?: number }` | `McpRunResult`. |
| Tool | `get_run` | `{ run_id, wait_seconds?: number (0..300) }` | `McpRunResult` (long-polls until terminal or `waiting_approval` when `wait_seconds > 0`; emits 5s progress notifications when `_meta.progressToken` is set). |
| Tool | `list_agents` | `{ provider?, status?, harness_name?, cwd?, limit?: number (default 20, max 100) }` | `{ agents: [{ id, provider_profile_id, title, harness_name, cwd, status, runtime_state, autonomy_policy, updated_at, dashboard_url }] }`. |
| Tool | `cancel_run` | `{ run_id }` | `{ run_id, status }`. |
| Resource | `singularity://runs/{run_id}` | — | `application/json` `McpRunResult`; supports `resources/subscribe` push updates on `waiting_approval` and terminal states. |
| Resource | `singularity://skills/orchestrate` | — | `text/markdown` orchestration playbook. |
| Prompt | `singularity-orchestrate` | `{ goal? }` | Returns orchestration playbook as user message + optional `goal` message. |
| Extensions | `io.modelcontextprotocol/tasks`, `io.modelcontextprotocol/events` | `tasks/get`, `tasks/result`, `tasks/cancel`, task-augmented `tools/call` on `create_agent`/`resume_agent` | Maps `taskId` 1:1 to `run_id` (`running→working`, `waiting_approval→input_required`, `completed→completed`, `cancelled→cancelled`, `failed\|interrupted→failed`); pushes `run.waiting_approval`, `run.completed`, `run.failed`, `run.cancelled`. |

### CLI Surface (`singularity`)

| Command | Flags | Behavior |
| --- | --- | --- |
| `singularity serve` | `--host`, `--port`, `--open` | Starts daemon + web UI + `/mcp` in foreground; graceful shutdown on `SIGINT`/`SIGTERM`. |
| `singularity start` | `--host`, `--port`, `--open` | Spawns detached background daemon (or reports already running), polls `/api/v1/system/health`, prints URL. |
| `singularity stop` | `--port` | Requests graceful shutdown via `POST /api/v1/system/shutdown` and waits for exit. |
| `singularity restart` | `--host`, `--port` | Stops running daemon (if any) and starts fresh background daemon. |
| `singularity status` | `--port`, `--json` | Probes `/api/v1/system/health` and prints status, URL, `/mcp` URL, uptime, and storage adapter. |
| `singularity logs` | `-f, --follow`, `-n, --lines <N>` | Prints/tails `~/.singularity/logs/daemon.log`. |
| `singularity stdio` | `--url`, `--no-autostart` | Runs newline-delimited JSON-RPC stdio bridge to `/mcp` (reads `~/.singularity/daemon.token`, auto-starts daemon unless `--no-autostart`). |
| `singularity open` | `--port` | Opens the authenticated web UI URL in the OS default browser; if the daemon is offline, exits non-zero with `Run "singularity start" first`. |
| `singularity mcp-config` | `--format claude\|cursor\|codex\|http`, `--port` | Prints ready-to-paste client configuration JSON (stdio by default; Streamable HTTP with bearer header when `--format http`). |

### UI Surface (`@singularity/web`, obeying [`designs/ui-principles.md`](./ui-principles.md))

```text
Left Rail (248px)
┌──────────────────────────────┐
│ [Icon] Singularity   [🔍][◧] │
│  🔔 Approvals            (2) │
│  ⚡ Harnesses         ●  (1) │  <-- Pinned row (new): live dot + waiting-approval badge
│ ──────────────────────────── │
│  ▾ BOTS & CHANNELS       [+] │
│  ▾ PROJECTS              [+] │  <-- Harness Agents excluded; auto-registered Projects appear here
│  [footer: Routines|Svc|⚙|☀] │
└──────────────────────────────┘

Main Canvas when "Harnesses" selected:
┌──────────────────────────────────────────────────────────────────────┐
│ Harnesses                                 [Active | Archived] [Search]│
│ Filters: [All Harnesses ▾] [All Providers ▾] [All Statuses ▾]        │
├──────────────────────────────────────────────────────────────────────┤
│ ●  Review PR #58 auth flow          claude-code · Codex · 14s        │
│    /Users/ryan/github/singularity   Waiting for Approval (1)  [Open] │
│ ○  Audit SQLite migrations          antigravity · Claude · 2m ago    │
│    /Users/ryan/github/singularity   Completed                        │
└──────────────────────────────────────────────────────────────────────┘
  Click row -> opens unified Agent workspace (interleaved timeline, Checklist,
  inline Approvals, human Stop / Steer / Archive) with "← Harnesses" back link.
```

- **States:** `loading` (quiet skeleton rows), `empty` (concise copy + one-click link to Settings → MCP snippets — zero decorative illustrations per `ui-principles.md`), `error` (inline alert with retry), keyboard-navigable rows (`Tab`/`Enter`) with visible focus rings in both `singularity-light` and `singularity-dark`.
- **Settings → MCP section:** Displays `/mcp` endpoint URL, one-click copyable `stdio` and Streamable HTTP snippets, `allowed_roots` list editor, default **Autonomy Policy**, *"Allow Harnesses to request Auto policy"* toggle (off by default), and approval/sync timeout inputs.

---

## 6. Ordered Milestones

1. **Milestone 1 — Shared Contracts, Migration `0017` & `AgentRunRepository`:** Add `harness` **Actor** kind, `AgentRun` & MCP wire schemas, `WorkspaceSettings` MCP fields, `agent_run.updated` WS event, SQLite migration `0017`, `AgentRunRepository`, and `code_sessions` actor/cwd repository plumbing.
   - *Owns:* `packages/contracts/src/**`, `packages/storage/src/**`.
   - *Exit check:* `mise exec -- pnpm gate:fast && mise exec -- pnpm --filter @singularity/contracts test && mise exec -- pnpm --filter @singularity/storage test` exits `0`.

2. **Milestone 2 — Daemon Run Manager, Git Common-Dir Auto-Register & Policy Enforcement** *(depends on M1)*: Add `GitWorktreeService.resolveRepoAndWorktree`, `AgentRunManager`, `CodeSessionOrchestrator` Harness/externalCwd/role/Run hooks, `ApprovalGate` timeout support for **Agents**, `runBootCrashRecovery` Run reconciliation, and REST routes (`/api/v1/code-sessions/:id/runs`, `?origin=` filter, `/api/v1/system/mcp-config`).
   - *Owns:* `apps/daemon/src/code/git-worktree.ts`, `apps/daemon/src/code/agent-run-manager.ts`, `apps/daemon/src/code/code-session-orchestrator.ts`, `apps/daemon/src/approval-gate.ts`, `apps/daemon/src/recovery.ts`, `apps/daemon/src/routes/code-sessions.ts`, `apps/daemon/src/routes/system.ts` (and their unit/integration tests).
   - *Exit check:* `mise exec -- pnpm --filter @singularity/daemon test` passes all new `AgentRunManager`, auto-register, writer-lock, timeout, and recovery tests.

3. **Milestone 3 — External `/mcp` Server Route (`@modelcontextprotocol/sdk`)** *(depends on M2; parallel with M4 & M5)*: Install `@modelcontextprotocol/sdk` in `apps/daemon`, implement `apps/daemon/src/mcp/{server,tools,resources,tasks-events,orchestrate-skill}.*`, and mount `/mcp` behind `AuthStrategy` in `apps/daemon/src/server.ts`.
   - *Owns:* `apps/daemon/package.json`, `pnpm-lock.yaml`, `apps/daemon/src/mcp/**`, `apps/daemon/src/server.ts`.
   - *Exit check:* `mise exec -- pnpm --filter @singularity/daemon test` passes full MCP protocol conformance tests (auth, 6 tools, redaction, sync fallback, long-poll, progress, resource subscribe, Tasks/Events extensions).

4. **Milestone 4 — `apps/cli` (`singularity` Binary & `stdio` Bridge)** *(depends on M1; parallel with M3 & M5)*: Create `@singularity/cli` package using Node 24 built-in `node:util` `parseArgs` (zero third-party runtime dependencies, depending only on `@singularity/contracts`) implementing `serve`, `start`, `stop`, `restart`, `status`, `logs`, `stdio` (auto-token + daemon auto-start + SSE/JSON framing), `open`, and `mcp-config`, with unit and mock-server integration tests.
   - *Owns:* `apps/cli/**`.
   - *Exit check:* `mise exec -- pnpm --filter @singularity/cli build && mise exec -- pnpm --filter @singularity/cli test` exits `0`.

5. **Milestone 5 — `@singularity/web` `Harnesses` View & Settings → MCP Panel** *(depends on M2; parallel with M3 & M4)*: Add pinned **`Harnesses`** row in `LeftRail`, exclude Harness **Agents** from `CodeRail`, implement `HarnessesView.svelte` clicking through to the unified **Agent** workspace view with return context, handle `agent_run.updated` WS events, and add `McpSettingsSection.svelte` in Settings.
   - *Owns:* `apps/web/src/**`.
   - *Exit check:* `mise exec -- pnpm --filter @singularity/web typecheck && mise exec -- pnpm --filter @singularity/web test` exits `0`.

6. **Milestone 6 — End-to-End Integration, Visual Verification & Docs** *(depends on M3, M4, M5)*: Add live integration test driving `singularity stdio` against a real daemon `/mcp` endpoint through `create_agent` → `waiting_approval` → UI resolution → `completed`; visually verify **`Harnesses`** and Settings → MCP in Light & Dark themes; update `designs/00-overview.md`.
   - *Owns:* `apps/cli/src/__tests__/e2e-stdio-daemon.test.ts`, `designs/00-overview.md`.
   - *Exit check:* `mise exec -- pnpm gate` exits `0` and Light/Dark visual verification passes with zero UI regressions.

---

## 7. Verification ("Done When")

### Automated Gates
- `mise exec -- pnpm gate` (runs `format:check`, `lint`, `gate:arch`, `gate:spec`, `gate:deadcode`, `build`, `typecheck`, `test` with zero errors or warnings).

### Behavioral Checks (Unit / Integration)
- `(M1)` Migration `0017` runs idempotently on an existing v16 SQLite DB, backfilling `created_by_actor_kind = 'human'` on existing `code_sessions` and creating `agent_runs` with foreign-key cascades.
- `(M1)` `AgentRunRepository` CRUD, active-run lookup, and `markActiveInterruptedOnBoot` pass against SQLite.
- `(M2)` `resolveRepoAndWorktree` resolves a repo root, a nested subdirectory, and a linked git worktree to the **same** canonical `projectRootPath`, auto-registering exactly one **Project** even under concurrent parallel calls.
- `(M2)` Non-git `cwd` runs Seatbelt-confined to `externalCwd` without creating a **Project**; omitted `cwd` runs in `agent-scratch/<id>`; path outside `mcpAllowedRoots` rejects with `INVALID_CWD`.
- `(M2)` Concurrent `writer` `create_agent` on an active **Worktree** fails fast with `worktree_busy` naming `locking_agent_id`; passing `create_worktree: true` creates a managed **Worktree** and returns `worktree_path`; passing `role: "reader"` mounts read-only concurrently without conflict.
- `(M2)` Harness-requested `autonomy_policy: "auto"` rejects with `AUTO_POLICY_DISABLED` when `mcpAllowAutoPolicy` is `false`, and succeeds when `true`.
- `(M2)` Pending **Approval** during a Harness **Run** transitions `agent_runs.status` to `waiting_approval`, auto-denies cleanly after `mcpApprovalTimeoutSec`, and returns to `running` if resolved before timeout.
- `(M2)` `runBootCrashRecovery` transitions `running` and `waiting_approval` `agent_runs` to `interrupted` (`daemon_restarted`).
- `(M3)` `/mcp` rejects unauthenticated requests with `401` and is unreachable on the webhook port (`43020`).
- `(M3)` `list_providers` omits `commandOverride`, `args`, `envSecretRefs`, and all secret values.
- `(M3)` `create_agent` / `resume_agent` honor `async: true`, sync timeout fallback (never cancelling on timeout), `agent_busy` on overlapping turns, `AGENT_ARCHIVED` on archived Agents, and provider resolution by ID, name, or unique driver ID.
- `(M3)` `get_run(wait_seconds)` long-polls, sends 5s progress notifications when `_meta.progressToken` is provided, and cleans up on `AbortSignal` without cancelling the Run.
- `(M3)` `singularity://runs/{run_id}` subscription pushes notifications on `waiting_approval` and terminal states; MCP `tasks/get`, `tasks/result`, `tasks/cancel`, and `io.modelcontextprotocol/events` emit expected statuses and payloads.
- `(M3)` Human Stop / Archive in daemon cancels active Harness **Run** (`cancelled`) and notifies subscribed MCP clients.
- `(M4)` `singularity stdio` reads `~/.singularity/daemon.token`, forwards `Mcp-Session-Id`, handles both JSON and `text/event-stream` responses, auto-starts the daemon when offline, and emits JSON-RPC `-32001` when unreachable (`--no-autostart`).
- `(M4)` `singularity start` / `stop` / `status` / `serve` interoperate cleanly with an already-running daemon on `:43010` without port collision.
- `(M5)` Harness-spawned **Agents** (`createdByActorKind === 'harness'`) are excluded from `CodeRail`, appear in `HarnessesView` with live status/approval badges and filters, and open the full **Agent** workspace view with working back-navigation to **`Harnesses`**.
- `(M6)` End-to-end test runs `singularity stdio` → live daemon `/mcp` → `create_agent` → pending **Approval** → REST resolve → terminal `completed` + `get_run`.

### Manual / Visual Checks
- `(M6)` Visually inspect Left Rail **`Harnesses`** badge states, `HarnessesView` (empty, populated, filtered, waiting-approval), clicking through to an **Agent** detail workspace, and Settings → MCP in **both** `singularity-light` and `singularity-dark` themes via the `browser` subagent against the daemon-served `@singularity/web` UI.
- `(M6)` Smoke-test connecting an external **Harness** (e.g., Claude Code or Codex) via `singularity stdio` (`singularity mcp-config`) to spawn an **Agent**, approve a tool in the browser UI, and confirm the result returns cleanly.
