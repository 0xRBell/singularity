# Orchestration (Phase 7)

**One-liner:** Native tree orchestration over **Code Sessions**—any **Code Session** can propose wave splits, spawn isolated collaborative children and read-only review **Consults** with snapshot **Briefs**, and coordinate shipping; Singularity owns the tree, grants, isolation, and delivery while each provider owns its own live turn.
**Status:** Ready
**Depends on:** Phase 6 ([07-code-sessions.md](./07-code-sessions.md)) implemented and passing all Phase 6 gates.
**References:** [GLOSSARY.md](../GLOSSARY.md), [ADR-0004](../docs/adr/0004-singularity-owns-the-code-session-tree.md), [ADR-0005](../docs/adr/0005-managed-worktrees-follow-the-code-session.md), [ADR-0006](../docs/adr/0006-children-receive-a-brief.md), [06-ui-ux-design.md](./06-ui-ux-design.md), [07-code-sessions.md](./07-code-sessions.md).

---

## 1. Non-Goals & Scope Fence
Phase 7 adds child **Code Sessions**, **Consults**, **Briefs**, and native orchestration on top of Phase 6.

- Do **NOT** introduce a new `Task` record type, a shared living plan document, a visual workflow/DAG editor, or a `GLOSSARY.md` entry named `Orchestrator` (the parent's transcript is the plan per ADR-0006; `TurnOrchestrator` remains the daemon's conversation router).
- Do **NOT** build an upfront multi-wave dependency DAG scheduler—splits execute **wave-by-wave** (the parent inspects what Wave 1 landed before proposing Wave 2 grounded in live code).
- Do **NOT** allow sibling-to-sibling messaging (`message_code_session` connects a parent and its direct child only).
- Do **NOT** add a separate "Orchestrator mode" UI toggle—every **Code Session** with `spawn_code_session` receives the built-in Orchestration Protocol and simply works solo on small tasks or proposes a split on larger ones.
- Do **NOT** propagate model, effort, **Session Handoff**, or **Autonomy Policy** changes from a parent to its children (or vice versa).
- Do **NOT** add a second spawn tool for **Bots** (**Bots** still launch a root **Code Session** and steer any session in that tree).
- Do **NOT** auto-merge child branches or auto-close child pull requests (a combined PR happens only when the human explicitly asks; child PRs stay open until the human closes them).
- Do **NOT** leak a child's raw tool-call stream into the parent provider's context or into `read_code_session`.
- Do **NOT** reopen Phase 6's root **Code Session** surface architecture except to nest tree controls and views cleanly into it.

---

## 2. Invariants & Security Boundaries
Every rule below is a hard Pass/Fail invariant:

1. **Tree topology & strict messaging boundary:** Every child has exactly one `parent_code_session_id`. Depth is uncapped. A child may message only its parent; a parent may message only its direct children. `message_code_session` MUST reject sibling, ancestor-skipping, or cross-tree IDs with `403`.
2. **Single-row counterpart storage & zero tool-stream leakage:** Every parent/child message is stored once in `code_messages` (`code_session_id` = sender/owner, `counterpart_code_session_id` = recipient) and rendered in both transcripts. Neither the parent provider nor `read_code_session` receives child tool-call blocks.
3. **Settings & policy isolation:** Changing `provider_profile_id` (**Session Handoff**), `model`, `effort`, `code_mode`, or `autonomy_policy` on a parent never modifies any descendant, and changing a child never modifies its parent or siblings. Loosening a parent to `code_loose` does NOT set its children to `code_loose`.
4. **Built-in Orchestration Protocol:** Whenever a **Code Session** has `spawn_code_session` available, Singularity automatically injects a concise built-in Orchestration Protocol section into its system prompt teaching: (a) work solo on small/single-concern tasks, (b) propose wave-by-wave splits with disjoint `owns` write-scopes and concrete acceptance checks, (c) ground Wave *N+1* **Briefs** in live code produced by Wave *N*, (d) use read-only **Consults** for codebase research or cross-provider diff review before shipping, and (e) never silently guess unresolved product decisions.
5. **Persisted scoped spawn grant (no `code_default` shell trap):**
   - Approving a split **Approval** (or human manual spawn, or `code_loose` parent spawn) attaches a persisted `spawn_grant_json` to each collaborative child (`{ worktreeShell: true, allowCommit: true, allowPublishPr: boolean, allowedBranches: string[], allowedProjectIds: string[] }`).
   - Inside its own mounted managed **Worktree**, a collaborative child with a spawn grant may run shell commands (build, typecheck, test, lint), commit, and—when `allowPublishPr` is `true`—push and open/update a PR on its named branch without triggering per-command **Approvals**.
   - Even with a spawn grant, `ApprovalGate` MUST still force an **Approval** (`forceAsk`) on: paths outside the child's mounted **Worktrees**, force-push (`-f`, `--force`, `--force-with-lease`, `+refspec`), pushing a **Project**'s `default_branch`, touching a **Project** not in `allowedProjectIds`, or non-git/`gh` network access under `code_default`.
6. **Strict read-only `Consult` sandbox:**
   - Every **Consult** mounts its target **Worktrees** strictly read-only (`ExecutionIsolator` denies all writes to mounted **Worktrees**; only temp/runtime paths are writable).
   - `ApprovalGate` auto-allows strictly read-only git inspection commands (`git status`, `git diff`, `git log`, `git show`) inside a **Consult**'s mounted **Worktrees** and refuses/asks on any mutating git command (`commit`, `push`, `checkout`, `reset`, `clean`) or `gh pr create`/`edit`.
   - A **Consult** may never hold a `writer` mount lock.
7. **Target Project registration gate:** `spawn_code_session` MUST refuse any unregistered **Project** (`400`); registering a new **Project** remains a human **Approval** via `register_project`.
8. **Persisted unattended spawn pause:** Every autonomous child spawn increments `unattended_spawn_count` on the **root** `code_sessions` row (surviving daemon restart). When the next autonomous spawn would exceed `workspaces.settings.codeSpawnPause` (default `8`), Singularity pauses and raises a `code_spawn_continue` **Approval**. Any human message in the tree, manual human child spawn, or human **Approval** resets `unattended_spawn_count` to `0`.
9. **Descendant archive/delete & targeted reopen (ADR-0005):**
   - Archiving or deleting a parent stops live descendant turns (after one unified dirty-**Worktree** confirmation listing every dirty managed **Worktree** across the subtree) and archives/deletes every descendant.
   - A child can be archived alone without affecting its parent. A parent may archive a clean descendant managed **Worktree** with no prompt; dirty managed **Worktrees** still ask once.
   - Reopening an archived **Code Session** restores **only that targeted session** (never auto-reopening descendants or forcing parent worktree recreation).
10. **Turn-scoped write lock consistency:** Giving a child the primary checkout is explicit and reuses Phase 6's turn-scoped `writer` lock on `code_session_mounts` (claimed on turn start, released on turn completion/stop/failure/crash recovery; concurrent writer turns from parent or siblings return `409`).

---

## 3. Data & Contract Changes

### 3.1 SQLite Migration v7 (`packages/storage/src/sqlite/migrations.ts`)
Builds on Phase 6's Migration v6 seams (`parent_code_session_id`, `lifecycle`, `brief_json`, `counterpart_code_session_id`).

| Table | Column | SQLite Type / Values | Default / Nullability / Notes |
| --- | --- | --- | --- |
| `code_sessions` *(altered)* | `spawn_grant_json` | `TEXT` | Nullable JSON (`CodeSpawnGrant`); set on spawned collaborative children so grant survives restart |
| `code_sessions` *(altered)* | `consult_completed_at` | `TEXT` | Nullable ISO-8601 UTC; set once when a **Consult** delivers its single final result |
| `code_sessions` *(altered)* | `unattended_spawn_count` | `INTEGER NOT NULL` | `0`; tracked on root `code_sessions` row (`parent_code_session_id IS NULL`) |

**Required indexes in Migration v7:**
- `CREATE INDEX IF NOT EXISTS idx_code_sessions_parent ON code_sessions(parent_code_session_id, created_at);`
- `CREATE INDEX IF NOT EXISTS idx_code_messages_counterpart ON code_messages(counterpart_code_session_id, created_at);`

### 3.2 Contracts (`packages/contracts`)

| File / Schema | Change | Exact Values / Shape |
| --- | --- | --- |
| `common.ts` — `WorkspaceSettingsSchema` | Extend object | Add `codeSpawnPause: z.number().int().min(1).max(100).default(8)`, `consultProviderProfileId: z.string().min(1).nullable().default(null)`, `consultModel: z.string().min(1).nullable().default(null)` |
| `approvals.ts` — `ApprovalCategorySchema` | Extend enum | Add `'code_split'`, `'code_spawn_continue'` |
| `approvals.ts` — `ResolveApprovalInputSchema` | Extend object | Add optional `editedSplit?: EditedSplitPayload` (accepted when resolving `code_split` approvals so user edits to child briefs/overrides/`allowPublishPr` persist atomically) |
| `code-sessions.ts` | Extend module | Add `CodeBriefSchema`: `{ goal: string, projectId: string, baseBranch?: string, owns: string[], constraints: string[], acceptanceCheck: string, sharedDecisions: string[] }`. Add `CodeSpawnGrantSchema`: `{ worktreeShell: boolean, allowCommit: boolean, allowPublishPr: boolean, allowedBranches: string[], allowedProjectIds: string[] }`. Add `SpawnChildSpecSchema`: `{ title: string, lifecycle: 'collaborative' \| 'consult', projectId: string, baseBranch?: string, branch?: string, usePrimaryWorktree?: boolean, readOnlyWorktreeIds?: string[], providerProfileId?: string, model?: string, effort?: string, brief: CodeBrief }`. Add `EditedSplitPayloadSchema`: `{ allowPublishPr: boolean, children: SpawnChildSpec[] }`. Extend `CodeSessionSchema` with `spawnGrant`, `consultCompletedAt`, `unattendedSpawnCount`, `childCount`. Add `CodeSessionTreeNodeSchema`, `CombinePullRequestInputSchema`, `CombinePullRequestResponseSchema`. |
| `ws.ts` — `WsEventTypeSchema` & `WsEventPayloadMap` | Add event types | `code_session.child_spawned`, `code_session.counterpart_message`, `code_session.consult_completed`, `code_session.spawn_paused`, `code_session.children_stopped` |

### 3.3 Daemon REST API (`apps/daemon`, control plane `43010`, Bearer auth)

| Endpoint | Request Payload / Query | Response (`2xx`) / Error Codes |
| --- | --- | --- |
| `GET /code-sessions/:id/tree` | `?includeArchived=true\|false` | `{ root: CodeSessionTreeNode }` (nested children with `lifecycle`, `runtimeState`, `consultCompletedAt`, `mounts`, `prStatus`, `pendingApprovalCount`) |
| `POST /code-sessions/:id/children` | `SpawnChildSpec & { allowPublishPr?: boolean (default true) }` | `201 { child, mounts, turnId }` — manual human child spawn (skips split **Approval**, resets root `unattended_spawn_count = 0`); `400` invalid project/brief; `409` if parent is archived or completed **Consult** |
| `POST /code-sessions/:id/stop-children` | — | `200 { stoppedSessionIds: string[] }` (cancels live turns on all descendants; leaves parent running) |
| `POST /code-sessions/:id/combine-pr` | `{ childSessionIds: string[], title?: string, baseBranch?: string, branch?: string }` | `202 { turnId, worktreeId }` — human-initiated request asking the parent to take/create a managed **Worktree**, merge named child branches, resolve conflicts, and open a combined PR (child PRs remain open) |
| `POST /code-sessions/:id/archive` *(extended)* | `{ forceDirty?: boolean }` | Same contract as Phase 6, extended to walk all descendants: checks dirty managed **Worktrees** across entire subtree in one `409 DIRTY_WORKTREES` payload, then stops live descendant turns and archives the full subtree |
| `DELETE /code-sessions/:id` *(extended)* | `{ forceDirty?: boolean }` | Same subtree walk, single dirty check, stop-descendants, and delete behavior |
| `POST /approvals/:id/resolve` *(extended)* | `{ decision, note?, editedSplit? }` | For `code_split`: on `approve_once`, spawns children using `editedSplit` (if supplied) or original proposal, appends a concise note of user edits to parent transcript, and resets `unattended_spawn_count = 0`. For `code_spawn_continue`: on `approve_once`, resets `unattended_spawn_count = 0` and resumes the paused spawn |

---

## 4. State Transitions & Edge Cases

### Lifecycles
- **Collaborative child:** `spawning` --(create managed Worktree + inject Brief)--> `active (idle/running/waiting_approval)` --(finishes/fails: posts result to parent, releases write lock)--> `active (idle)` --(archive/delete)--> `archived / deleted`
- **Consult:** `spawning` --(mount target Worktrees read-only + inject Brief & diff summary)--> `running` --(turn ends with 0 live sub-children)--> `completed` *(sets `consult_completed_at`, posts single result message to parent)* --(archive/delete)--> `archived / deleted`
- **Parent async notification queue:** Child finishes / fails / calls `message_code_session` → if parent is `running` or `waiting_approval`, enqueue notification; when parent reaches `idle`, coalesce queued/arriving notifications within a **2-second debounce window** into one wake turn.

### Edge Cases & Failure Modes

| Scenario | Expected Behavior |
| --- | --- |
| `spawn_code_session` called with **Consults only** under `code_default` | Spawn immediately with no split **Approval** (still counts toward `codeSpawnPause` and enforces registered **Project** check). |
| `spawn_code_session` called with **mixed** collaborative + **Consult** entries under `code_default` | Hold the **entire submitted set** behind one editable `code_split` **Approval** so the human sees and can edit the complete wave before launch. |
| Parent is `code_loose` and calls `spawn_code_session` | Skip `code_split` **Approval** and spawn immediately with `allowPublishPr: true`; publish guardrails (no force-push, no default branch, no outside **Projects**) and `codeSpawnPause` still apply. |
| Two parallel collaborative children in the same split declare overlapping `owns` paths | Do NOT silently drop either child; flag an inline overlap warning badge on the `code_split` **Approval** card (and include overlap info in the tool warning) so the human can edit `owns`, drop a child, or approve consciously. |
| User edits a child's **Brief**, swaps provider/model, removes a child, or unchecks **"Allow push & PR"** on the `code_split` card before approving | Persist the edited specs and `allowPublishPr` flag onto the spawned children; append a concise counterpart/system note summarizing the user's changes to the parent transcript so the parent knows what actually launched. |
| User denies a `code_split` **Approval** | Spawn zero children; resolve the tool call as denied; leave the parent waiting with the proposed split visible in its transcript. |
| **Consult** spawns its own sub-children before finishing | Do NOT mark the **Consult** `completed` while any of its sub-children are still running; once sub-children return and the **Consult** completes its final turn with 0 live sub-children, set `consult_completed_at` and deliver its single final result to its parent. |
| **Consult** targets a collaborative child's managed **Worktree** (`readOnlyWorktreeIds`) | Verify target worktree belongs to a session in the same root tree; mount strictly read-only (`ExecutionIsolator`); inject a compact `git status` + `git diff --stat` summary into opening context; auto-allow read-only `git status`/`diff`/`log`/`show`. |
| Collaborative child has `allowPublishPr: false` and tries `git push` or `gh pr create` | `ApprovalGate` forces `Approval` (`forceAsk`); local build/test/lint shell and `git commit` inside its managed **Worktree** still auto-run. |
| 3 children finish within 1.5 seconds of each other while parent is idle | Coalesce all 3 completion notifications inside the 2s debounce window into **one** parent wake turn listing all 3 outcomes (summary, branch, PR URL, remaining work). |
| Child finishes or fails while parent is mid-turn | Enqueue notification in parent's pending queue; do not interrupt parent's active turn; deliver coalesced notifications when parent turn becomes idle. |
| One parallel child fails mid-turn | Keep independent sibling children running; release the failed child's write lock; post failure summary to parent; do NOT auto-retry without parent/human action. |
| Child explicitly given primary checkout fails or is stopped mid-turn | Turn-scoped write lock releases back to `reader`; parent or another session can now claim `writer` cleanly without manual unlock. |
| Autonomous spawn chain hits `workspaces.settings.codeSpawnPause` (default `8`) | Persist count on root `code_sessions.unattended_spawn_count`; pause spawn and raise `code_spawn_continue` **Approval**; approving resets count to `0` and resumes; denying aborts the paused spawn. |
| Parent calls archive on a clean descendant vs. dirty descendant | Clean managed **Worktree** archives immediately with no prompt; any dirty managed **Worktree** returns `409 DIRTY_WORKTREES` listing every dirty managed **Worktree** across the targeted subtree so the user confirms once. |
| User archives/deletes a parent while descendants are still running | Check dirty managed **Worktrees** across the full subtree first (prompt once if dirty); on confirmation (or if clean), cancel all live descendant turns, remove managed **Worktrees** (except those still mounted by external sessions), and archive/delete the entire subtree. |
| User reopens an archived parent or archived child | Restore **only** the targeted session; reopening a parent leaves descendants in Archived; reopening a child whose parent is archived restores that child standalone and shows a muted link to its archived parent. |
| Child tries to call `message_code_session` with a sibling's ID, or a **Bot** calls `steer_code_session` on a tree it didn't launch | Refuse with `403` / tool error and create no `code_messages` row. |
| Daemon restarts while children are active or notifications were queued | `recovery.ts` marks streaming `code_messages` across all depths `'interrupted'`, releases all `writer` locks, expires pending approvals, and preserves `unattended_spawn_count` and `spawn_grant_json` intact in SQLite. |

---

## 5. Exact Touchpoints (Files / Tools / UI)

### Reuse / Extend (Do Not Duplicate)
- **Phase 6 Code Session foundation:** `packages/contracts/src/code-sessions.ts`, `packages/storage/src/repositories.ts`, `packages/storage/src/sqlite/{migrations.ts,provider.ts}`, `packages/acp/src/isolator.ts`, `apps/daemon/src/code/{git-worktree.ts,code-session-orchestrator.ts}`, `apps/daemon/src/approval-gate.ts`, `apps/daemon/src/harness-mcp.ts`, `apps/daemon/src/routes/code-sessions.ts`, `apps/daemon/src/recovery.ts`.
- **Phase 6 Desktop UI:** `apps/desktop/src/renderer/src/lib/stores/code-sessions.svelte.ts`, `apps/desktop/src/renderer/src/lib/components/code/{CodeRail.svelte,CodeSessionCanvas.svelte,CodeSessionBotCard.svelte}`, `apps/desktop/src/renderer/src/lib/components/approvals/*`.

### Packages / Files to Modify or Create
- **`packages/contracts`:** Edit `common.ts` (`WorkspaceSettingsSchema`), `approvals.ts` (`code_split`, `code_spawn_continue`, `editedSplit`), `code-sessions.ts` (`CodeBrief`, `CodeSpawnGrant`, `SpawnChildSpec`, `CodeSessionTreeNode`, combine-PR payloads), `ws.ts` (5 tree events).
- **`packages/storage`:** Edit `sqlite/migrations.ts` (Migration v7), `repositories.ts`, `sqlite/provider.ts` (subtree queries, root lookup, `incrementUnattendedSpawnCount` / `resetUnattendedSpawnCount`, counterpart message query returning `WHERE code_session_id = ? OR counterpart_code_session_id = ?`).
- **`packages/acp`:** Edit `isolator.ts` (enforce read-only Worktree mounts when a session has zero `writer` mounts / `lifecycle === 'consult'`).
- **`apps/daemon`:**
  - Add `src/code/orchestration-protocol.ts` `(new)` (concise built-in Orchestration Protocol prompt builder + **Brief** & review-**Consult** diff-summary opening context formatter + `owns` overlap detector).
  - Add `src/code/code-tree-orchestrator.ts` `(new)` (spawn batch coordination, `codeSpawnPause` tracking, editable `code_split` approval resolution, **Consult** auto-completion detector, async parent notification queue with 2s coalescing debounce, `stopChildren`, descendant archive/delete walk, combined PR flow).
  - Edit `src/code/code-session-orchestrator.ts` (inject Orchestration Protocol + **Brief**, hook turn completion/failure into `code-tree-orchestrator`, reset `unattended_spawn_count` on human message).
  - Edit `src/approval-gate.ts` (evaluate persisted `spawn_grant_json` for Worktree shell + commit + conditional push/PR; auto-allow read-only `git status`/`diff`/`log`/`show` on **Consult** read-only mounts; keep force-push/default-branch/outside-path `forceAsk`).
  - Edit `src/harness-mcp.ts` (expose `spawn_code_session` and `message_code_session` to **Code Session** provider processes; extend **Bot**'s `steer_code_session` and `read_code_session` to reach any session in a **Bot**-launched tree).
  - Edit `src/routes/code-sessions.ts`, `src/routes/approvals.ts` (forward `editedSplit`), `src/recovery.ts`, `src/server.ts`.
- **`apps/desktop`:**
  - Edit `src/renderer/src/lib/api/client.ts`, `src/renderer/src/lib/stores/code-sessions.svelte.ts`, `src/renderer/src/lib/components/code/{CodeRail.svelte,CodeSessionCanvas.svelte,CodeSessionBotCard.svelte}`, Settings view (expose `codeSpawnPause`, `consultProviderProfileId`, `consultModel`).
  - Add `src/renderer/src/lib/components/code/ManualChildModal.svelte` `(new)` and `src/renderer/src/lib/components/code/SplitApprovalCard.svelte` `(new)`.

### `singularity-harness` Tool Signatures (`apps/daemon/src/harness-mcp.ts`)

| Tool | Caller | Input Schema | Output Schema | Explicit Omissions |
| --- | --- | --- | --- | --- |
| `spawn_code_session` `(new)` | **Code Session** | `{ children: SpawnChildSpec[] }` *(1–12 entries)* | `{ status: 'spawned', children: { id, title, lifecycle, branch, worktreeId }[], overlapWarnings: string[] } \| { status: 'pending_approval', approvalId, overlapWarnings: string[] } \| { status: 'paused_spawn_limit', approvalId, unattendedSpawnCount }` | Refuses unregistered **Projects**; refuses sibling messaging; cannot set `code_loose` on children. |
| `message_code_session` `(new)` | **Code Session** | `{ targetCodeSessionId: string, contentMd: string }` | `{ messageId: string, delivered: 'queued' \| 'triggered' }` | Parent ↔ direct child only (refuses siblings); **never attaches tool traces**. |
| `steer_code_session` *(extended)* | **Bot** | `{ codeSessionId: string, message: string }` | `{ codeSessionId, turnId, status }` | Now reaches any session in a tree whose root has `linked_bot_id === callerBotId`; still cannot change provider/model/effort/policy. |
| `read_code_session` *(extended)* | **Bot** | `{ codeSessionId: string }` | Phase 6 output + `{ parentCodeSessionId, lifecycle, brief, children: { id, title, lifecycle, runtimeState, prStatus }[], latestCounterpartMessages: { id, fromId, toId, contentMd, createdAt }[] }` | **Omits child and root tool streams.** |

### Tree UX Contract (`apps/desktop`)
Follows [06-ui-ux-design.md](./06-ui-ux-design.md) (floating panes, hairline borders, quiet status, Light and Dark):

```text
┌──────────────────────────────────────────────────────────────────────────┐
│ ┌────────────────────┐                                                   │
│ │ ● ● ●              │   singularity / fix-auth  [Stop children] [Stop]  │
│ │ ✦ Singularity      │   ─────────────────────────────────────────────  │
│ │ [ Bots | Code ]    │   transcript (parent plan + quiet counterpart     │
│ │ ────────────────── │   messages + editable Split Approval card)        │
│ │  Approvals         │   ┌──────────────────────────────────────────┐   │
│ │                    │   │ children  ● api  ○ tests  ✦ review  [+ ] │   │
│ │  PROJECTS        + │   └──────────────────────────────────────────┘   │
│ │   singularity      │   composer                                        │
│ │     ● fix-auth     │                                                   │
│ │       ○ api        │   Inspector: selected Worktree                    │
│ │       ○ tests      │   files · diff · PR status · [Combine PRs…]      │
│ │       ✦ review     │                                                   │
│ │     ○ Archived     │                                                   │
│ └────────────────────┘                                                   │
└──────────────────────────────────────────────────────────────────────────┘
```

- **Code rail:** Nests children recursively under their parent with kind glyph (collaborative vs. **Consult**), running/waiting dot, and PR status icon. Archived descendants sit under Archived. An active child whose parent is archived renders under its **Project** with a muted parent badge.
- **Parent canvas:** Compact children strip above composer (`title`, kind, running/waiting/completed, PR status, `+` manual child button); clicking a child opens that child's canvas (with a one-click breadcrumb back to parent). **Stop children** appears beside **Stop** whenever any descendant has a live turn.
- **Counterpart messages:** Rendered once in both parent and child transcripts as a quiet hairline row with sender/recipient label and a jump control to open the counterpart session.
- **Editable `SplitApprovalCard`:** Lists every proposed child with inline-editable title, kind (`collaborative` | `consult`), **Project**, base branch, **Brief** (`goal`, `owns`, `constraints`, `acceptanceCheck`, `sharedDecisions`), and optional **Provider Profile** / model / effort overrides; displays an amber inline warning if two parallel collaborative children have overlapping `owns`; includes the **"Allow push & PR"** toggle (default on), per-child remove button, **Approve & Launch**, and **Deny**.
- **Manual child modal:** Opens **Brief** editor before starting (`collaborative` or **Consult**, optional target read-only `worktreeIds` for **Consult**, provider/model/effort overrides, optional "Allow push & PR" for collaborative).
- **Nested Bot card:** Conversation **Bot** card nests children beneath the root with running/waiting/PR status and aggregated pending tree **Approvals**; clicking any row opens that **Code Session**.

---

## 6. Ordered Milestones
Each milestone builds, typechecks, and passes tests independently.

1. **Milestone 1 — Contracts, Migration v7, and Tree Storage Queries:** Add `CodeBrief`, `CodeSpawnGrant`, `SpawnChildSpec`, `EditedSplitPayload`, `WorkspaceSettings` consult/pause defaults, `code_split`/`code_spawn_continue` approval categories, WS tree events, SQLite Migration v7, and subtree/counterpart-message/spawn-count repository methods.
   - *Owns:* `packages/contracts/src/**`, `packages/storage/src/**`
   - *Exit check:* Storage tests verify Migration v7 on fresh and v6 DBs, recursive subtree listing, single-row counterpart message retrieval for both parent and child, and root `unattended_spawn_count` increment/reset persistence.

2. **Milestone 2 — Orchestration Protocol, Scoped Spawn Grant, Read-Only Consult Isolation & Tree Runtime** *(depends on M1)*: Build `orchestration-protocol.ts` (prompt injection, **Brief** + diff-summary formatter, `owns` overlap detector), enforce read-only **Consult** mounts in `packages/acp/src/isolator.ts`, extend `ApprovalGate` for persisted `spawn_grant_json` (Worktree shell + commit + conditional push/PR) and read-only `git status`/`diff`/`log`/`show` on **Consults**, and implement `code-tree-orchestrator.ts` (spawn batching, `codeSpawnPause`, **Consult** auto-completion, 2s coalesced async parent wake queue, `stopChildren`, descendant archive/delete walk, combined PR flow).
   - *Owns:* `packages/acp/src/isolator.ts`, `apps/daemon/src/code/orchestration-protocol.ts` `(new)`, `apps/daemon/src/code/code-tree-orchestrator.ts` `(new)`, `apps/daemon/src/code/code-session-orchestrator.ts`, `apps/daemon/src/approval-gate.ts`
   - *Exit check:* Unit/integration tests prove Worktree-scoped shell auto-runs under spawn grant while force-push/default-branch/outside-path still ask, `allowPublishPr: false` blocks push/PR, **Consult** Seatbelt profile denies Worktree writes while allowing read-only `git diff`, 3 rapid child completions coalesce into 1 parent turn, and `codeSpawnPause` pauses at limit `8` across daemon restarts.

3. **Milestone 3 — Harness Tools, Tree REST/WS Routes & Recovery** *(depends on M2)*: Wire `spawn_code_session` and `message_code_session` for **Code Sessions** plus tree-wide **Bot** `steer_code_session` / `read_code_session` in `harness-mcp.ts`; add `/tree`, `/children`, `/stop-children`, `/combine-pr`, and editable `code_split` approval resolution routes; update `recovery.ts` and `server.ts`.
   - *Owns:* `apps/daemon/src/harness-mcp.ts`, `apps/daemon/src/routes/code-sessions.ts`, `apps/daemon/src/routes/approvals.ts`, `apps/daemon/src/recovery.ts`, `apps/daemon/src/server.ts`
   - *Exit check:* Daemon integration tests run full mocked-ACP trees end-to-end: manual child spawn, Consult-only auto-spawn, mixed batch split **Approval** with user edits, sibling messaging `403`, cross-provider review **Consult** on child Worktree, `Stop children`, descendant archive stopping live turns after one dirty check, targeted single-session reopen, and **Bot** steering a nested child without receiving tool streams.

4. **Milestone 4 — Tree UX, Editable Split Approval Card, Manual Child Modal & Nested Bot Card** *(depends on M3)*: Implement nested `CodeRail`, children strip + counterpart message rows + `Stop children` + `Combine PRs…` in `CodeSessionCanvas`, `ManualChildModal`, editable `SplitApprovalCard` (with `owns` overlap warning and "Allow push & PR" toggle), nested `CodeSessionBotCard`, and Workspace settings for `codeSpawnPause` / consult defaults.
   - *Owns:* `apps/desktop/src/**`
   - *Exit check:* Desktop store/component tests pass and Light + Dark visual checks against [06-ui-ux-design.md](./06-ui-ux-design.md) confirm nested rail, children strip, counterpart rows, editable split card, manual **Brief** modal, and nested **Bot** card.

---

## 7. Verification ("Done When")

### Automated Gates
- `mise exec -- pnpm build`
- `mise exec -- pnpm typecheck`
- `mise exec -- pnpm test`

### Behavioral Checks (Unit / Integration)
- `(M1)` Migration v7 upgrades a v6 DB cleanly; `code_messages` rows with `counterpart_code_session_id` appear in both sender and recipient transcript queries from a single DB row; `unattended_spawn_count` persists on the root row.
- `(M2)` Opening context of any **Code Session** with `spawn_code_session` includes the built-in Orchestration Protocol; spawned children receive their snapshot **Brief** (`goal`, `owns`, `constraints`, `acceptanceCheck`, `sharedDecisions`) and do not read a shared plan doc.
- `(M2)` Collaborative child with persisted `spawn_grant_json` runs build/test shell and `git commit` inside its managed **Worktree** without asking; when `allowPublishPr: true`, pushes and opens PR on its assigned branch while still forcing `Approval` on `--force`, pushing `default_branch`, or outside paths; when `allowPublishPr: false`, `git push` and `gh pr create` force `Approval`.
- `(M2)` **Consult** Seatbelt profile enforces read-only mounts on target **Worktrees** (including a sibling child's managed **Worktree**), injects git status/diff summary into opening context, auto-allows `git status`/`diff`/`log`/`show`, blocks commits/pushes, waits for any sub-children before setting `consult_completed_at`, and delivers exactly one result message to its parent.
- `(M2)` Parent policy/model/effort/**Session Handoff** changes do not propagate to children; 3 child completions within 2s coalesce into 1 parent wake turn; notifications arriving mid-turn queue until parent goes idle; one failing child does not stop independent siblings and releases its write lock (including on primary checkout).
- `(M2)` `unattended_spawn_count` reaches `codeSpawnPause` (default `8`), raises `code_spawn_continue` **Approval**, persists across restart, and resets to `0` on human message, manual spawn, or human **Approval**.
- `(M3)` Consult-only `spawn_code_session` spawns immediately under `code_default`; mixed or collaborative batch raises one `code_split` **Approval** with `owns` overlap warnings; resolving with `editedSplit` launches edited children and records user edits in parent transcript; `code_loose` parent skips `code_split` while honoring publish guardrails and `codeSpawnPause`.
- `(M3)` `message_code_session` refuses sibling or cross-tree IDs (`403`); `spawn_code_session` refuses unregistered **Projects** (`400`); **Bot** `steer_code_session` and `read_code_session` work on any session in a **Bot**-launched tree while omitting tool traces.
- `(M3)` Archiving a clean descendant from its parent needs no prompt; archiving/deleting a parent with dirty/running descendants returns one `409 DIRTY_WORKTREES` listing every dirty managed **Worktree**, then stops live descendant turns and archives/deletes the entire subtree on confirmation; reopening restores only the targeted session; `POST /combine-pr` merges named child branches in a parent **Worktree** while leaving child PRs open.
- `(M4)` Desktop tests verify nested tree state updates, editable `SplitApprovalCard` payload submission (including `allowPublishPr` toggle and overlap warning), `ManualChildModal`, counterpart message jump navigation, `Stop children`, and nested `CodeSessionBotCard`.

### Manual / Visual Checks
- Visually verify the nested Code rail, parent canvas children strip, quiet counterpart message rows, editable `SplitApprovalCard` (with overlap warning and "Allow push & PR" toggle), `ManualChildModal`, `Stop children`, and nested conversation **Bot** card in **both Light and Dark themes** via the `browser` subagent against [06-ui-ux-design.md](./06-ui-ux-design.md).
