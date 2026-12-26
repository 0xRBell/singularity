> **Archived.** This spec is implemented. The code in `packages/*` and `apps/*` is the source of truth. Do not treat this file as current unless a task explicitly asks for it.

# Orchestration (Phase 7)

**One-liner:** Native tree orchestration over **Code Sessions**—every **Code Session** can spawn 1–12 children with snapshot **Briefs**, coordinate them wave-by-wave, and keep its own managed **Worktree**; Singularity owns the tree, isolation, wake, and delivery while each provider owns its own live turn. A **Bot** launches and steers a root and can read the tree; the **Bot** is not a parent.
**Status:** Implemented
**Depends on:** Phase 6 ([07-code-sessions.md](./07-code-sessions.md)) implemented; SIN-3 ([11-code-session-pr-bindings.md](./11-code-session-pr-bindings.md)); SIN-6 ([12-session-checklists.md](./12-session-checklists.md)); SIN-9 ([12-chat-linked-code-sessions.md](./12-chat-linked-code-sessions.md)).
**References:** [GLOSSARY.md](../../GLOSSARY.md), [ADR-0004](../../docs/adr/0004-singularity-owns-the-code-session-tree.md), [ADR-0005](../../docs/adr/0005-managed-worktrees-follow-the-code-session.md), [ADR-0006](../../docs/adr/0006-children-receive-a-brief.md), [ADR-0009](../../docs/adr/0009-persist-pull-request-bindings.md), [ADR-0010](../../docs/adr/0010-unlink-code-session-from-conversation.md), [ADR-0011](../../docs/adr/0011-one-code-session-type.md), [ADR-0012](../../docs/adr/0012-children-start-in-auto.md), [ADR-0013](../../docs/adr/0013-parent-pull-request-rollup.md), [06-ui-ux-design.md](../06-ui-ux-design.md), [07-code-sessions.md](./07-code-sessions.md), Linear `SIN-11`. Provider-native subagents stay SIN-7 and are out of this spec.

This spec supersedes the Phase 6 fence in [07-code-sessions.md](./07-code-sessions.md) that forbade child **Code Sessions**, **Briefs**, `spawn_code_session`, `message_code_session`, nested rail rows, and `codeSpawnPause`. It also supersedes the SIN-3 fence that forbade parent **Pull Request** display rollup. Latest applied SQLite migration is v10 (`0010_code_session_tree`).

---

## 1. Non-Goals & Scope Fence

Phase 7 adds child **Code Sessions**, **Briefs**, spawn **Approvals**, nested tree UX, parent **Pull Request** rollup, and tree runtime on top of Phase 6.

- Do **NOT** introduce a Consult type, a read-only review **Code Session**, a `Task` record, a shared living plan document, a visual workflow/DAG editor, or a `GLOSSARY.md` entry named `Orchestrator` ([ADR-0011](../../docs/adr/0011-one-code-session-type.md); the parent transcript is the plan per [ADR-0006](../../docs/adr/0006-children-receive-a-brief.md); `TurnOrchestrator` remains the daemon conversation router).
- Do **NOT** build an upfront multi-wave dependency DAG scheduler. Splits execute **wave-by-wave**. The parent inspects what Wave *N* landed before proposing Wave *N+1* grounded in live code.
- Do **NOT** allow sibling-to-sibling or ancestor-skipping messaging. `message_code_session` connects a parent and its direct child only.
- Do **NOT** add a separate Orchestrator mode UI toggle. Every **Code Session** with `spawn_code_session` receives the built-in Orchestration Protocol and works solo on small tasks or proposes a split on larger ones.
- Do **NOT** propagate model, effort, **Session Handoff**, Code Mode, or **Autonomy Policy** changes from a parent to its children, or from a child to its parent or siblings.
- Do **NOT** add a second spawn tool for **Bots**. **Bots** still launch a root **Code Session**. `steer_code_session` stays root-only. **Bots** do not auto-wake when a child completes.
- Do **NOT** give **Code Sessions** the `singularity-harness` **MCP Server**. Spawn and message tools live on a new session-scoped `singularity-code-session` **MCP Server**.
- Do **NOT** add spawn grants, `spawn_grant_json`, `CodeSpawnGrantSchema`, `consultProviderProfileId`, `consultModel`, or `consult_completed_at`.
- Do **NOT** auto-merge child branches or auto-close child **Pull Requests**. A combined **Pull Request** happens only when the human explicitly asks. Child **Pull Requests** stay open until the human closes them.
- Do **NOT** leak a child's raw tool-call stream into the parent provider's context, into `read_code_session`, or into **Bot** tree summaries.
- Do **NOT** roll up child **Checklists** onto a parent ([12-session-checklists.md](./12-session-checklists.md)).
- Do **NOT** render nested child rows in the chat popover. Keep the SIN-9 root filter and add only a quiet descendant signal on the root row.
- Do **NOT** reopen Phase 6 root **Code Session** launch, except to nest tree controls into the Code surface.
- Do **NOT** implement SIN-7 provider-native subagents.

---

## 2. Invariants & Security Boundaries

Every rule below is a hard Pass/Fail invariant:

1. **One Code Session type:** Parent and child are the same record kind. `createCodeSession` for a root still writes `parentCodeSessionId: null` and `lifecycle: 'collaborative'`. Child spawn writes a non-null `parentCodeSessionId` and `lifecycle: 'collaborative'`. No Phase 7 path writes `lifecycle: 'consult'`.
2. **Tree topology & messaging boundary:** Every child has exactly one `parent_code_session_id`. Depth is uncapped. A child may message only its parent. A parent may message only its direct children. `message_code_session` MUST reject sibling, ancestor-skipping, or cross-tree IDs with `403` and MUST create no `code_messages` row.
3. **Single-row counterpart storage & zero tool-stream leakage:** Every parent/child message is stored once in `code_messages` (`code_session_id` = sender, `counterpart_code_session_id` = recipient) and rendered in both transcripts. Neither the parent provider nor `read_code_session` receives child tool-call blocks.
4. **Settings & policy isolation:** Changing `provider_profile_id` (**Session Handoff**), `model`, `effort`, `code_mode`, or `autonomy_policy` on one session never modifies any other session in the tree.
5. **Child start posture ([ADR-0012](../../docs/adr/0012-children-start-in-auto.md)):** Every spawned child is created with `autonomyPolicy: 'code_loose'` and `codeMode: 'off'` when the child's **Provider Profile** supports Code Mode, otherwise `'unsupported'`. The daemon writes Auto at child create time. A **Bot** still cannot `PATCH` any session to `code_loose`. A human may switch one child to Supervised (`code_default`) on that child's canvas. Root launch keeps the Phase 6 picker and still starts Supervised unless a human chooses Auto.
6. **Worktree write isolation:** Each **Code Session** gets its own managed **Worktree** under `~/.singularity/worktrees/<projectId>/` and a `singularity/*` branch. A session may write only **Worktrees** it has mounted as `writer`. It inspects another live branch with `git diff`, `git log`, and `git show` from its own **Worktree**. It MUST NOT check out a branch another **Worktree** holds. Child spawn MUST NOT call `createManagedWorktree` with an `explicitBranch` that is already checked out. `createManagedWorktree` currently returns `reusedExisting: true` and the other checkout's path in that case; child spawn MUST refuse that reuse with `409 BRANCH_CHECKED_OUT` and create nothing.
7. **Child branch base:** Unless the **Brief** names `baseBranch`, the child's managed **Worktree** is created from the parent's current branch (the parent's **Default Worktree** HEAD). If that HEAD is missing or detached, spawn fails with `409 PARENT_HEAD_UNAVAILABLE`.
8. **Built-in Orchestration Protocol:** Whenever a **Code Session** has `spawn_code_session` available, Singularity injects a concise Orchestration Protocol into its system prompt: (a) work solo on small or single-concern tasks, (b) propose wave-by-wave splits of 1–12 children with disjoint `owns` write-scopes and concrete acceptance checks, (c) ground Wave *N+1* **Briefs** in live code produced by Wave *N*, (d) inspect sibling or child code by branch ref from the session's own **Worktree**, (e) never silently guess unresolved product decisions.
9. **Brief contract:** A child spawn requires a **Brief** snapshot: `goal`, `owns`, `constraints`, `acceptanceCheck`, `sharedDecisions`. `baseBranch` is optional. `owns` is the assigned write scope used for **Brief** text and overlap warnings. The sandbox remains the child's own **Worktree**. Overlapping `owns` warns and does not block spawn. Later parent edits reach the child only as messages.
10. **Split Approval:** A Supervised (`code_default`) parent that calls `spawn_code_session` raises one editable `code_split` **Approval** for the whole submitted set. An Auto (`code_loose`) parent skips that **Approval** and spawns immediately. Human manual child spawn from the parent canvas also skips `code_split`. Deny spawns nothing. Edits on the card persist onto the spawned children, and the parent transcript records what actually launched.
11. **Auto publish guardrails:** An Auto child may push and open or update a **Pull Request** on its own branch without a spawn grant. `ApprovalGate` still `forceAsk`s on force-push (`-f`, `--force`, `--force-with-lease`, `+` refspec), pushing the **Project** `default_branch`, and paths outside that child's mounted **Worktrees**.
12. **Target Project registration gate:** Child spawn MUST refuse an unregistered **Project** (`400`). A child defaults to the parent's **Project**. The **Brief** may name another already-registered **Project**. Registering a new **Project** remains a human **Approval** via `register_project`. Cross-provider children are allowed.
13. **Child model defaults:** Each **Provider Profile** stores `childDefaultModel` and `childDefaultReasoningLevel`. Spawn override wins. If the override is omitted and the child default is empty, fall back to that profile's `defaultModel` / `defaultReasoningLevel`. Roots keep the current launch picker and do not use child defaults.
14. **Persisted unattended spawn pause:** Every autonomous child spawn increments `unattended_spawn_count` on the **root** `code_sessions` row by the number of children spawned in that batch. The count survives daemon restart. When the next autonomous spawn would exceed `workspaces.settings.codeSpawnPause` (default `8`), Singularity pauses and raises a `code_spawn_continue` **Approval**. Any human message in the tree, human manual child spawn, or human **Approval** resolution in the tree resets `unattended_spawn_count` to `0`.
15. **Wake policy:** Transcript updates are real-time. If the target session has a running turn, the counterpart message is queued and delivered when that turn ends. When a parent is idle and one or more children finish, fail, or message it, Singularity starts **one** parent wake turn that lists every queued outcome and every still-running child. There is no 2-second debounce. Queued counterpart messages and pending wakes survive daemon restart. Recovery still expires pending **Approvals**; an expired `code_split` is re-proposed on the parent as a new pending `code_split` with the same payload.
16. **Bot tree access:** A **Bot** may `read_code_session` any session in a tree whose root has `linkedBotId` equal to that **Bot**. The read returns tree summaries and counterpart messages and omits tool streams. `steer_code_session` remains limited to the root the **Bot** launched. Children inherit `linkedBotId` from the parent and write `linkedConversationId: null`.
17. **Descendant archive/delete & targeted reopen ([ADR-0005](../../docs/adr/0005-managed-worktrees-follow-the-code-session.md)):** Archiving or deleting a parent stops live descendant turns after one unified dirty-**Worktree** confirmation listing every dirty managed **Worktree** across the subtree, then archives or deletes every descendant. A child can be archived alone. Reopening restores **only** the targeted session.
18. **Turn-scoped write lock:** Phase 6's turn-scoped `writer` lock on `code_session_mounts` still applies. Concurrent writer turns on the same **Worktree** return `409`.
19. **Pull Request Binding ownership ([ADR-0013](../../docs/adr/0013-parent-pull-request-rollup.md)):** A binding stays on the **Code Session** that opened or updated it. Parent surfaces may display descendant bindings. Nested child rows show that child's own bindings.
20. **Stop All:** `POST /api/v1/system/stop-all` stops live turns on every **Code Session** in every tree, including children. `POST /code-sessions/:id/stop-children` stops live descendant turns and leaves the targeted session running.
21. **Workspace tenancy & package boundaries:** New tables carry non-null `workspace_id`. Only `packages/storage` executes SQL. `apps/daemon` never imports Electron. The renderer never shells out to `git` or `gh`.

---

## 3. Data & Contract Changes

### 3.1 SQLite Migration v10 (`packages/storage/src/sqlite/migrations.ts`)

Builds on existing seams `parent_code_session_id`, `lifecycle`, `brief_json`, and `counterpart_code_session_id`. Leave `lifecycle` in place. Always write `'collaborative'`.

| Table | Column | SQLite Type / Values | Default / Nullability / Notes |
| --- | --- | --- | --- |
| `code_sessions` *(altered)* | `unattended_spawn_count` | `INTEGER NOT NULL` | `0`. Meaningful on the root row (`parent_code_session_id IS NULL`). Child rows store `0`. |
| `provider_profiles` *(altered)* | `child_default_model` | `TEXT` | Nullable. Empty means fall back to `default_model` at child spawn. |
| `provider_profiles` *(altered)* | `child_default_reasoning_level` | `TEXT` | Nullable. Empty means fall back to `default_reasoning_level` at child spawn. |
| `code_session_pending_wakes` `(new)` | `id` | `TEXT PRIMARY KEY` | `csw_<uuid>` |
| `code_session_pending_wakes` | `workspace_id` | `TEXT NOT NULL` | FK `workspaces(id) ON DELETE CASCADE` |
| `code_session_pending_wakes` | `target_code_session_id` | `TEXT NOT NULL` | FK `code_sessions(id) ON DELETE CASCADE`. Session that must be woken or receive the queued message. |
| `code_session_pending_wakes` | `source_code_session_id` | `TEXT NOT NULL` | FK `code_sessions(id) ON DELETE CASCADE`. Counterpart that finished, failed, or sent the message. |
| `code_session_pending_wakes` | `kind` | `TEXT NOT NULL` | `'message' \| 'child_completed' \| 'child_failed'` |
| `code_session_pending_wakes` | `code_message_id` | `TEXT` | Nullable FK `code_messages(id) ON DELETE SET NULL`. Set when `kind = 'message'`. |
| `code_session_pending_wakes` | `payload_json` | `TEXT NOT NULL` | JSON summary for completion/failure wakes: `{ summary, branch, pullRequestUrl, remainingWork }`. `'{}'` for messages. |
| `code_session_pending_wakes` | `created_at` | `TEXT NOT NULL` | ISO-8601 UTC |

**Required indexes in Migration v10:**
- `CREATE INDEX IF NOT EXISTS idx_code_sessions_parent ON code_sessions(parent_code_session_id, created_at);`
- `CREATE INDEX IF NOT EXISTS idx_code_messages_counterpart ON code_messages(counterpart_code_session_id, created_at);`
- `CREATE INDEX IF NOT EXISTS idx_code_session_pending_wakes_target ON code_session_pending_wakes(target_code_session_id, created_at);`

Existing v9 databases upgrade in place. Fresh databases apply v1–v10. `workspaces.settings_json` gains `codeSpawnPause` through `WorkspaceSettingsSchema` defaulting; no SQL column change is required for that setting.

### 3.2 Contracts (`packages/contracts`)

| File / Schema | Change | Exact Values / Shape |
| --- | --- | --- |
| `common.ts` — `WorkspaceSettingsSchema` | Extend object | Add `codeSpawnPause: z.number().int().min(1).max(100).default(8)` |
| `providers.ts` — `ProviderProfileSchema`, create/update inputs | Extend object | Add `childDefaultModel: z.string().nullable().default(null)` and `childDefaultReasoningLevel: z.string().nullable().optional()` |
| `approvals.ts` — `ApprovalCategorySchema` | Extend enum | Add `'code_split'`, `'code_spawn_continue'` |
| `approvals.ts` — `ResolveApprovalInputSchema` | Extend object | Add optional `editedSplit?: EditedSplitPayload` |
| `code-sessions.ts` | Extend module | Add `CodeBriefSchema`: `{ goal: string, projectId?: string, baseBranch?: string, owns: string[], constraints: string[], acceptanceCheck: string, sharedDecisions: string[] }`. Add `SpawnChildSpecSchema`: `{ title: string, projectId?: string, baseBranch?: string, providerProfileId?: string, model?: string, effort?: string, brief: CodeBrief }`. Add `EditedSplitPayloadSchema`: `{ children: SpawnChildSpec[] }`. Extend `CodeSessionSchema` with `unattendedSpawnCount` and `childCount`. Add `CodeSessionTreeNodeSchema`, `CombinePullRequestInputSchema`, `CombinePullRequestResponseSchema`. Keep `CodeSessionLifecycleSchema` as `'collaborative' \| 'consult'` for stored-row compatibility. |
| `ws.ts` — `WsEventTypeSchema` & `WsEventPayloadMap` | Add event types | `code_session.child_spawned`, `code_session.counterpart_message`, `code_session.spawn_paused`, `code_session.children_stopped` |

`CodeBrief.projectId` defaults to the parent **Project** when omitted. `SpawnChildSpec.projectId`, when present, must match `brief.projectId` or spawn returns `400`.

### 3.3 Daemon REST API (`apps/daemon`, control plane `43010`, Bearer auth)

| Endpoint | Request Payload / Query | Response (`2xx`) / Error Codes |
| --- | --- | --- |
| `GET /code-sessions/:id/tree` | `?includeArchived=true\|false` | `{ root: CodeSessionTreeNode }` nested children with `runtimeState`, `mounts`, own and rolled-up **Pull Request** glance, `pendingApprovalCount` |
| `POST /code-sessions/:id/children` | `SpawnChildSpec` | `201 { child, mounts, turnId }` — human manual child spawn. Skips `code_split`. Resets root `unattended_spawn_count = 0`. `400` invalid **Project** or **Brief**. `409` if parent is archived, parent HEAD unavailable, or branch already checked out. |
| `POST /code-sessions/:id/stop-children` | — | `200 { stoppedSessionIds: string[] }`. Cancels live turns on all descendants. Leaves the targeted session running. |
| `POST /code-sessions/:id/combine-pr` | `{ childSessionIds: string[], title?: string, baseBranch?: string, branch?: string }` | `202 { turnId, worktreeId }` — human-only. Asks the parent to take or create a managed **Worktree**, merge the named child branches, resolve conflicts, and open a combined **Pull Request**. Child **Pull Requests** remain open. `403` non-human. |
| `POST /code-sessions/:id/archive` *(extended)* | `{ forceDirty?: boolean }` | Phase 6 contract, extended to walk descendants. One `409 DIRTY_WORKTREES` payload lists every dirty managed **Worktree** in the targeted subtree. |
| `DELETE /code-sessions/:id` *(extended)* | `{ forceDirty?: boolean }` | Same subtree walk, dirty check, stop-descendants, and delete behavior. |
| `POST /approvals/:id/resolve` *(extended)* | `{ decision, note?, editedSplit? }` | For `code_split`: `approve_once` spawns using `editedSplit` when supplied, otherwise the original proposal; appends a concise note of user edits to the parent transcript; resets `unattended_spawn_count = 0`. Deny spawns nothing. For `code_spawn_continue`: `approve_once` resets the count to `0` and resumes the paused spawn. Deny aborts that spawn. |
| `POST /api/v1/system/stop-all` *(extended)* | — | Existing response. `stoppedCodeSessionTurns` includes child turns. |

Human-only endpoints: manual child spawn, combine-pr, archive/delete confirmation, and **Approval** resolve. Child spawn from `spawn_code_session` is a **Code Session** tool call, not a REST human action.

### 3.4 Parent Primary Pull Request selection

Add `selectParentPrimaryPullRequest(parentBindings, parentPin, parentDefaultHeadRefName, descendantBindings)` in `packages/contracts/src/code-sessions.ts` `(new)`:

1. If the parent pin matches a current parent binding, that binding is primary.
2. Else if `selectPrimaryPullRequest(parentBindings, null, parentDefaultHeadRefName)` returns a binding, use that parent binding.
3. Else choose the descendant binding whose glance is most urgent, using this order: `conflicts` > `checks_failing` > `changes_requested` > `checks_pending` > `ready` > `open` > `draft` > `merged` > `closed`. Tie: latest `githubUpdatedAt`, then higher `number`.
4. Empty parent and descendant bindings → `null`.

Child rows keep `selectPrimaryPullRequest` unchanged.

---

## 4. State Transitions & Edge Cases

### Lifecycles

- **Child:** `spawning` --(create managed **Worktree** + inject **Brief** + start Auto)--> `active (idle/running/waiting_approval)` --(finishes/fails: posts result to parent, releases write lock)--> `active (idle)` --(archive/delete)--> `archived / deleted`
- **Parent wake:** child finishes / fails / calls `message_code_session` → persist a `code_session_pending_wakes` row → if the parent turn is `running` or `waiting_approval`, leave the row queued → when the parent is `idle`, deliver every queued wake in **one** parent turn and delete those rows.
- **Counterpart message to a running child:** persist the message and a pending wake → deliver when the child's turn ends. Do not return `409 TURN_RUNNING` for parent↔child `message_code_session`. Human `POST /code-sessions/:id/messages` keeps Phase 6 `409 TURN_RUNNING`.

### Edge Cases & Failure Modes

| Scenario | Expected Behavior |
| --- | --- |
| Supervised parent calls `spawn_code_session` with 1–12 children | Raise one editable `code_split` **Approval**. Spawn nothing until approve. |
| Auto parent calls `spawn_code_session` | Skip `code_split` and spawn immediately. `codeSpawnPause` and registered-**Project** checks still apply. Children still start Auto. |
| Human adds a child from the parent canvas | Skip `code_split`. Reset root `unattended_spawn_count` to `0`. Child starts Auto. |
| User edits a child's **Brief**, swaps provider/model, or removes a child on the `code_split` card, then approves | Persist the edited specs onto the spawned children. Append a concise note of the user's changes to the parent transcript. |
| User denies a `code_split` **Approval** | Spawn zero children. Resolve the tool call as denied. Leave the proposed split visible in the parent transcript. |
| Two parallel children declare overlapping `owns` paths | Spawn is allowed. Show an inline overlap warning on the `code_split` card and include the overlap strings in the tool result `overlapWarnings`. |
| Spawn names an unregistered **Project** | Refuse with `400`. Create no child. |
| Child `explicitBranch` or generated branch is already checked out in another **Worktree** | Refuse with `409 BRANCH_CHECKED_OUT`. Do not reuse that checkout. |
| Parent **Default Worktree** HEAD is missing or detached and the **Brief** omits `baseBranch` | Refuse with `409 PARENT_HEAD_UNAVAILABLE`. |
| Child spawn omits model/effort | Use the child's **Provider Profile** `childDefaultModel` / `childDefaultReasoningLevel`. If those are empty, use `defaultModel` / `defaultReasoningLevel`. |
| Spawn supplies model/effort | Override wins over child defaults and profile defaults. |
| Child uses a different **Provider Profile** than the parent | Allowed. Child defaults come from the child's profile. |
| 3 children finish while the parent is idle | Start one parent wake turn listing all 3 outcomes and any still-running children. No debounce timer. |
| Child finishes or fails while the parent is mid-turn | Queue the wake. Do not interrupt the parent turn. Deliver one batched wake when the parent becomes idle. |
| Parent messages a child whose turn is running | Queue the counterpart message. Deliver when the child turn ends. |
| One parallel child fails mid-turn | Keep independent siblings running. Release the failed child's write lock. Post a failure summary to the parent. Do not auto-retry. |
| Autonomous spawn chain would exceed `codeSpawnPause` (default `8`) | Persist the root count. Pause and raise `code_spawn_continue`. Approve resets the count to `0` and resumes. Deny aborts the paused spawn. |
| Human messages any session in the tree, manually spawns a child, or resolves an **Approval** in the tree | Reset root `unattended_spawn_count` to `0`. |
| Child tries `message_code_session` with a sibling ID | Refuse with `403`. Create no `code_messages` row. |
| **Bot** calls `steer_code_session` on a child | Refuse. Steering stays on the root the **Bot** launched. |
| **Bot** calls `read_code_session` on a child in a tree it launched | Return tree summary, **Brief**, children, and counterpart messages. Omit tool streams. |
| Parent inspects a child's live branch | Use `git diff` / `git log` / `git show` against that branch from the parent's own **Worktree**. Do not mount or check out the child's **Worktree**. |
| User archives or deletes a parent while descendants are running | Check dirty managed **Worktrees** across the subtree first. Prompt once if dirty. Then cancel live descendant turns and archive or delete the subtree. |
| User reopens an archived parent or child | Restore only the targeted session. An active child whose parent stays archived renders under its **Project** with a muted parent badge. |
| Daemon restarts while children are active or wakes are queued | Mark streaming `code_messages` `'interrupted'`, release `writer` locks, expire pending **Approvals**, keep `unattended_spawn_count` and pending wake rows, re-propose any expired `code_split` with the original payload, and deliver queued wakes when each target is idle. |
| Human requests combine-pr | Parent uses or creates a managed **Worktree**, merges the named child branches, and may open one combined **Pull Request**. Child **Pull Requests** stay open. |
| Stop children | Cancel live descendant turns. Parent keeps running. |
| Stop All | Cancel live turns on roots and children. |

---

## 5. Exact Touchpoints (Files / Tools / UI)

### Reuse / Extend (Do Not Duplicate)

- **Phase 6 Code Session foundation:** `packages/contracts/src/code-sessions.ts`, `packages/storage/src/repositories.ts`, `packages/storage/src/sqlite/{migrations.ts,provider.ts}`, `packages/acp/src/isolator.ts`, `apps/daemon/src/code/{git-worktree.ts,code-session-orchestrator.ts,code-git-mcp.ts,pull-request-bindings.ts}`, `apps/daemon/src/approval-gate.ts`, `apps/daemon/src/harness-mcp.ts`, `apps/daemon/src/routes/code-sessions.ts`, `apps/daemon/src/recovery.ts`.
- **SIN-3 glance helpers:** `selectPrimaryPullRequest`, `computePullRequestGlance`, `apps/desktop/src/renderer/src/lib/pull-request-glance.ts`.
- **Desktop Code surface:** `apps/desktop/src/renderer/src/lib/stores/code-sessions.svelte.ts`, `apps/desktop/src/renderer/src/lib/components/code/{CodeRail.svelte,CodeSessionCanvas.svelte,CodeSessionPrDisclosure.svelte,WorktreeInspector.svelte}`, `apps/desktop/src/renderer/src/lib/components/workbench/{SettingsView.svelte,ProvidersView.svelte}`, `apps/desktop/src/renderer/src/lib/chat-code-sessions.ts`.
- `CodeSessionBotCard.svelte` is already deleted. Do not recreate it.

### Packages / Files to Modify or Create

- **`packages/contracts`:** Edit `common.ts`, `providers.ts`, `approvals.ts`, `code-sessions.ts`, `ws.ts`.
- **`packages/storage`:** Edit `sqlite/migrations.ts` (Migration v10), `repositories.ts`, `sqlite/provider.ts` (subtree queries, root lookup, spawn-count increment/reset, pending-wake insert/list/delete, counterpart message query `WHERE code_session_id = ? OR counterpart_code_session_id = ?`).
- **`apps/daemon`:**
  - Add `src/code/orchestration-protocol.ts` `(new)` — Orchestration Protocol prompt, **Brief** opening context, `owns` overlap detector.
  - Add `src/code/code-tree-orchestrator.ts` `(new)` — spawn batching, `codeSpawnPause`, editable `code_split` resolution, pending-wake queue, `stopChildren`, descendant archive/delete walk, combined **Pull Request** flow.
  - Add `src/code/code-session-mcp.ts` `(new)` — session-scoped `singularity-code-session` **MCP Server** exposing `spawn_code_session` and `message_code_session`.
  - Edit `src/code/code-session-orchestrator.ts` — inject protocol and **Brief**, create children with Auto and own managed **Worktree**, refuse checked-out branch reuse, hook turn completion into the wake queue, reset spawn count on human message.
  - Edit `src/code/git-worktree.ts` only if child spawn needs a dedicated create path that refuses `reusedExisting`. Do not change Phase 6 root reuse behavior for human root launch.
  - Edit `src/approval-gate.ts` only as needed so Auto child publish still `forceAsk`s force-push and `default_branch`.
  - Edit `src/harness-mcp.ts` — extend **Bot** `read_code_session` with tree summaries; keep `steer_code_session` root-only; keep `launch_code_session` root-only.
  - Edit `src/routes/code-sessions.ts`, `src/routes/approvals.ts`, `src/recovery.ts`, `src/server.ts`.
- **`apps/desktop`:**
  - Edit `src/renderer/src/lib/api/client.ts`, `src/renderer/src/lib/stores/code-sessions.svelte.ts`, `CodeRail.svelte`, `CodeSessionCanvas.svelte`, `SettingsView.svelte` (`codeSpawnPause`), `ProvidersView.svelte` (child default model/effort), `chat-code-sessions.ts` (quiet descendant signal).
  - Add `src/renderer/src/lib/components/code/ManualChildModal.svelte` `(new)` and `src/renderer/src/lib/components/code/SplitApprovalCard.svelte` `(new)`.

### `singularity-code-session` Tool Signatures (`apps/daemon/src/code/code-session-mcp.ts`) `(new)`

Inject this server into every **Code Session** alongside `singularity-code-git` and enabled Workspace **MCP Servers**. Do not inject `singularity-harness`.

| Tool | Caller | Input Schema | Output Schema | Explicit Omissions |
| --- | --- | --- | --- | --- |
| `spawn_code_session` `(new)` | **Code Session** | `{ children: SpawnChildSpec[] }` (1–12 entries) | `{ status: 'spawned', children: { id, title, branch, worktreeId }[], overlapWarnings: string[] } \| { status: 'pending_approval', approvalId, overlapWarnings: string[] } \| { status: 'paused_spawn_limit', approvalId, unattendedSpawnCount }` | Refuses unregistered **Projects**. Cannot set a child's later Auto/Supervised toggle. Cannot reuse a checked-out branch. |
| `message_code_session` `(new)` | **Code Session** | `{ targetCodeSessionId: string, contentMd: string }` | `{ messageId: string, delivered: 'queued' \| 'triggered' }` | Parent ↔ direct child only. Never attaches tool traces. |

### `singularity-harness` Tool Signatures (`apps/daemon/src/harness-mcp.ts`)

| Tool | Caller | Input Schema | Output Schema | Explicit Omissions |
| --- | --- | --- | --- | --- |
| `launch_code_session` | **Bot** | Phase 6 input | Phase 6 output | Still launches a root only. |
| `steer_code_session` | **Bot** | `{ codeSessionId: string, message: string }` | `{ codeSessionId, turnId, status }` | Root only. Refuses children. Cannot change provider/model/effort/policy. |
| `read_code_session` *(extended)* | **Bot** | `{ codeSessionId: string }` | Phase 6 output + `{ parentCodeSessionId, brief, children: { id, title, runtimeState, prStatus }[], latestCounterpartMessages: { id, fromId, toId, contentMd, createdAt }[] }` | Omits child and root tool streams. Allowed for any session in a tree whose root `linkedBotId` is the caller. |

### Tree UX Contract (`apps/desktop`)

Follow [06-ui-ux-design.md](../06-ui-ux-design.md): floating panes, hairline borders, quiet status, Light and Dark.

```text
┌──────────────────────────────────────────────────────────────────────────┐
│ ┌────────────────────┐                                                   │
│ │ ● ● ●              │   singularity / fix-auth  [Stop children] [Stop]  │
│ │ ✦ Singularity      │   ─────────────────────────────────────────────  │
│ │ [ Bots | Code ]    │   transcript (parent plan + quiet counterpart     │
│ │ ────────────────── │   messages + editable Split Approval card)        │
│ │  Approvals         │   children (collapsed by default)                 │
│ │                    │     ▸ api   ▸ tests                               │
│ │  PROJECTS        + │   composer                                        │
│ │   singularity      │                                                   │
│ │     ● fix-auth     │   Inspector: selected Worktree                    │
│ │       ▸ api        │   files · diff · Pull Request status · [Combine…] │
│ │       ▸ tests      │                                                   │
│ │     ○ Archived     │                                                   │
│ └────────────────────┘                                                   │
└──────────────────────────────────────────────────────────────────────────┘
```

- **Code rail:** Nested children under their parent, collapsible, **collapsed by default**. Each row shows running/waiting state and that row's glance (**Primary Pull Request** on a child; rolled-up glance on a parent). Archived descendants sit under Archived. An active child whose parent is archived renders under its **Project** with a muted parent badge. Children remain openable.
- **Parent canvas:** Main tree view. Compact children strip (`title`, running/waiting, **Pull Request** status, `+` manual child). Clicking a child opens that child's canvas with a one-click breadcrumb back to the parent. **Stop children** appears beside **Stop** whenever any descendant has a live turn.
- **Counterpart messages:** One quiet hairline row in both transcripts, with sender/recipient label and a jump control to the counterpart session.
- **Editable `SplitApprovalCard`:** Every proposed child with inline-editable title, **Project**, base branch, **Brief** fields, and optional **Provider Profile** / model / effort overrides. Amber overlap warning when `owns` collide. Per-child remove, **Approve & Launch**, and **Deny**. No Consult kind control. No "Allow push & PR" toggle.
- **Manual child modal:** **Brief** editor, optional **Project** / provider / model / effort overrides. No lifecycle picker.
- **Chat popover:** Root rows only. If the root has descendants, show a quiet descendant count or running signal on that root row. Do not nest child rows.
- **Settings:** `SettingsView.svelte` edits Workspace `codeSpawnPause`. `ProvidersView.svelte` edits per-profile child default model and reasoning level beside the existing profile defaults.
- **Supervised / Auto:** Keep the existing canvas labels. A human may switch one child between Supervised and Auto without changing siblings or the parent.

---

## 6. Ordered Milestones

Each milestone builds, typechecks, and passes tests independently. `Owns:` sets are disjoint.

1. **Milestone 1 — Contracts, Migration v10, and Tree Storage:** Add **Brief** / spawn / tree / combine-pr schemas, `codeSpawnPause`, child profile defaults, `code_split` / `code_spawn_continue`, WS tree events, parent primary-**Pull Request** selection, SQLite Migration v10, subtree queries, spawn-count helpers, and pending-wake persistence.
   - *Owns:* `packages/contracts/src/**`, `packages/storage/src/**`
   - *Exit check:* Storage tests verify Migration v10 on fresh and v9 DBs, recursive subtree listing, single-row counterpart retrieval for both parent and child, root `unattended_spawn_count` persistence, and pending-wake insert/list/delete.

2. **Milestone 2 — Orchestration Protocol, Worktree Isolation, and Tree Runtime** *(depends on M1)*: Build `orchestration-protocol.ts` and `code-tree-orchestrator.ts`. Spawn children in Auto with their own managed **Worktree**. Refuse checked-out branch reuse. Queue wakes with no debounce. Implement `stopChildren`, descendant archive/delete, and combine-pr runtime.
   - *Owns:* `apps/daemon/src/code/orchestration-protocol.ts` `(new)`, `apps/daemon/src/code/code-tree-orchestrator.ts` `(new)`, `apps/daemon/src/code/code-session-orchestrator.ts`, `apps/daemon/src/code/git-worktree.ts`, `apps/daemon/src/approval-gate.ts`
   - *Exit check:* Tests prove child Auto start, own-**Worktree** isolation, `409 BRANCH_CHECKED_OUT`, overlap warnings that do not block, one batched parent wake with still-running children listed, queued delivery to a running child, and `codeSpawnPause` at `8` across restart.

3. **Milestone 3 — Session MCP, Bot Read, Tree REST/WS, and Recovery** *(depends on M2)*: Add `singularity-code-session`, extend **Bot** `read_code_session`, keep `steer_code_session` root-only, add `/tree`, `/children`, `/stop-children`, `/combine-pr`, editable `code_split` resolve, recovery re-propose of expired splits, and Stop All covering children.
   - *Owns:* `apps/daemon/src/code/code-session-mcp.ts` `(new)`, `apps/daemon/src/harness-mcp.ts`, `apps/daemon/src/routes/code-sessions.ts`, `apps/daemon/src/routes/approvals.ts`, `apps/daemon/src/recovery.ts`, `apps/daemon/src/server.ts`
   - *Exit check:* Daemon tests run mocked-ACP trees end-to-end: Supervised split **Approval** with edits, Auto parent skip, human manual spawn, sibling `403`, **Bot** read of a child without tool streams, **Bot** steer of a child refused, Stop children, Stop All, descendant archive, targeted reopen, expired `code_split` re-proposed after restart, and queued wakes delivered after restart.

4. **Milestone 4 — Nested Tree UX, Split Card, Settings, and Chat Signal** *(depends on M3)*: Collapsible nested `CodeRail` starting collapsed, parent canvas children strip, counterpart rows, Stop children, Combine PRs, `ManualChildModal`, `SplitApprovalCard`, Workspace spawn pause, Provider Profile child defaults, parent **Pull Request** rollup glance, and chat root descendant signal.
   - *Owns:* `apps/desktop/src/**`
   - *Exit check:* Desktop tests pass. Light and Dark visual checks confirm nested rail, collapsed default, parent canvas tree view, counterpart rows, split card, manual **Brief** modal, settings, and chat descendant signal.

---

## 7. Verification ("Done When")

### Automated Gates

- `mise exec -- pnpm build`
- `mise exec -- pnpm typecheck`
- `mise exec -- pnpm test`

### Behavioral Checks (Unit / Integration)

- `(M1)` Migration v10 upgrades a v9 DB cleanly. Counterpart messages appear in both transcripts from one row. `unattended_spawn_count` and pending wakes persist. `selectParentPrimaryPullRequest` prefers parent pin, then parent primary, then most urgent descendant glance.
- `(M1)` `WorkspaceSettingsSchema.parse({}).codeSpawnPause === 8`. Provider profile contracts accept nullable child defaults.
- `(M2)` Any **Code Session** opening context includes the Orchestration Protocol. A spawned child receives its snapshot **Brief** and does not read a shared plan document.
- `(M2)` A spawned child has `lifecycle === 'collaborative'`, `autonomyPolicy === 'code_loose'`, `linkedBotId` copied from the parent, `linkedConversationId === null`, its own managed **Worktree**, and a `singularity/*` branch created from the parent current branch unless the **Brief** names `baseBranch`. Omitted child model/effort uses `childDefaultModel` / `childDefaultReasoningLevel`, then profile defaults. A spawn override wins.
- `(M2)` Child spawn that would reuse another **Worktree**'s checked-out branch returns `409 BRANCH_CHECKED_OUT` and creates no session. Parent inspection of that branch uses `git diff` / `log` / `show` from the parent **Worktree**.
- `(M2)` Overlapping `owns` produces `overlapWarnings` and still allows spawn. Unregistered **Project** returns `400`.
- `(M2)` Auto child push and `open_pull_request` on its own branch do not raise an **Approval**. Force-push and `default_branch` still ask.
- `(M2)` Parent model/effort/**Session Handoff**/Auto changes do not propagate. Three child completions while the parent is idle produce one wake turn listing all three outcomes and any still-running children. A message to a running child queues and does not return `TURN_RUNNING`. Concurrent writer turns on the same **Worktree** still return `409`.
- `(M2)` Root `unattended_spawn_count` reaches `codeSpawnPause`, raises `code_spawn_continue`, survives restart, and resets to `0` on human message, manual spawn, or human **Approval**.
- `(M3)` Supervised parent `spawn_code_session` raises one `code_split`. Auto parent skips it. `editedSplit` launches the edited children and records the edits. Deny spawns nothing.
- `(M3)` `message_code_session` refuses sibling or cross-tree IDs (`403`). **Code Session** MCP lists include `spawn_code_session` and `message_code_session` and still exclude `singularity-harness`. Parent provider context and `read_code_session` omit child tool streams. **Bot** `read_code_session` works on a child in a tree it launched. **Bot** `steer_code_session` on a child is refused. A **Bot** `PATCH` to `code_loose` on a child still returns `403`.
- `(M3)` Archive/delete of a parent with dirty or running descendants returns one `409 DIRTY_WORKTREES`, then stops descendants and archives or deletes the subtree. Reopen restores only the targeted session. `POST /combine-pr` is human-only and leaves child **Pull Requests** open. Stop All cancels child turns. Recovery re-proposes an expired `code_split` and delivers queued wakes.
- `(M4)` Desktop tests cover nested rail collapse default, parent rollup glance, split-card edits, manual child modal, counterpart jump, Stop children, settings, provider child defaults, and chat descendant signal without nested popover rows.

### Manual / Visual Checks

- Visually verify the nested Code rail (collapsed by default), parent canvas children strip, quiet counterpart rows, editable `SplitApprovalCard` with overlap warning, `ManualChildModal`, Stop children, parent **Pull Request** rollup, Workspace `codeSpawnPause`, Provider Profile child defaults, and the chat root descendant signal in **both Light and Dark themes** against [06-ui-ux-design.md](../06-ui-ux-design.md).
