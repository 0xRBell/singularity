> **Archived.** This spec is implemented. The code in `packages/*` and `apps/*` is the source of truth. Do not treat this file as current unless a task explicitly asks for it.

# Unified Workbench & Bot-Managed Autonomous SDLC

**One-liner:** Merge the `Bots` and `Code` surfaces into one unified workbench and upgrade **Bots** into direct managers over uniform **Code Session** trees—the daemon owns automatic read-only **Project** visibility for **Bots**, batch **Code Session** dispatch with editable `code_dispatch` **Approvals**, Auto start posture on authorized dispatches, turn-initiator-gated batched **Bot** auto-wakes with persisted cycle/spawn budgets, `message_manager`, and **Checklist**-enriched status reads; the desktop client owns the unified Left Rail, the context-scoped Right Rail `Sessions` panel replacing the SIN-9 floating popover, inline dispatch editing, cycle-limit banners, and one-click `← Back` breadcrumbs.
**Status:** Implemented
**Depends on:** Phase 6 ([07-code-sessions.md](./07-code-sessions.md)), Phase 7 ([08-orchestration.md](./08-orchestration.md)), SIN-3 ([11-code-session-pr-bindings.md](./11-code-session-pr-bindings.md)), SIN-6 ([12-session-checklists.md](./12-session-checklists.md)), SIN-9 ([12-chat-linked-code-sessions.md](./12-chat-linked-code-sessions.md)).
**References:** [GLOSSARY.md](../../GLOSSARY.md), [ADR-0001](../../docs/adr/0001-decoupled-local-daemon.md), [ADR-0003](../../docs/adr/0003-swappable-storage-and-filesystem-boundary.md), [ADR-0004](../../docs/adr/0004-singularity-owns-the-code-session-tree.md), [ADR-0005](../../docs/adr/0005-managed-worktrees-follow-the-code-session.md), [ADR-0006](../../docs/adr/0006-children-receive-a-brief.md), [ADR-0010](../../docs/adr/0010-unlink-code-session-from-conversation.md), [ADR-0013](../../docs/adr/0013-parent-pull-request-rollup.md), [ADR-0016](../../docs/adr/0016-bots-manage-code-session-trees.md), [ADR-0017](../../docs/adr/0017-dispatched-code-sessions-start-in-auto.md), [06-ui-ux-design.md](../06-ui-ux-design.md), [08-orchestration.md](./08-orchestration.md), [12-chat-linked-code-sessions.md](./12-chat-linked-code-sessions.md).

This spec supersedes:
- The Phase 6 `[ Bots | Code ]` surface switch in [07-code-sessions.md](./07-code-sessions.md).
- The Phase 7 fences in [08-orchestration.md](./08-orchestration.md) that restricted **Bots** to single Supervised root launches, root-only `steer_code_session`, and zero **Bot** auto-wakes.
- The SIN-9 fences in [12-chat-linked-code-sessions.md](./12-chat-linked-code-sessions.md) that kept chat-linked **Code Sessions** in a transient floating click popover (`ChatCodeSessionsMenu.svelte`) and forbade a `Sessions` tab on `RightInspector.svelte`.

Latest applied SQLite migration prior to this spec is v10 (`0010_code_session_tree`).

---

## 1. Non-Goals & Scope Fence

- Do **NOT** allow **Code Sessions** to join **Channels** or **Threads** as `@mention`-able Swarm-style participants, or allow sibling **Code Sessions** to message each other directly ([ADR-0016](../../docs/adr/0016-bots-manage-code-session-trees.md)). **Channels** remain Human + **Bot** collaboration spaces.
- Do **NOT** introduce a second **Code Session** kind (`Consult`, `Planner`, `Reviewer`), reusable named "Worker Role Presets", or glossary terms named `Orchestrator` or `Managed Session` ([ADR-0016](../../docs/adr/0016-bots-manage-code-session-trees.md)).
- Do **NOT** grant **Bots** write access to any registered **Project** or **Worktree** during normal **Bot** turns. All repository edits remain strictly inside **Code Sessions** under per-**Worktree** write locks (existing Phase 6 single-`@bot` mention directly on a **Code Session** canvas is unchanged).
- Do **NOT** add a built-in issue tracker, ticket entity, or Kanban board inside Singularity. Work intake remains Conversations, **Routines**, and **MCP Servers**.
- Do **NOT** add a separate per-**Bot** dispatch-approval toggle beside `AutonomyPolicy`. Upfront plan gating maps strictly onto `ask | workspace_auto` vs. `full_auto` ([ADR-0017](../../docs/adr/0017-dispatched-code-sessions-start-in-auto.md)).
- Do **NOT** auto-merge branches or auto-close child/dispatched **Pull Requests**. Combined **Pull Requests** remain human-initiated (`POST /code-sessions/:id/combine-pr`).
- Do **NOT** leak raw **Code Session** tool-call blocks or streams into **Bot** wake turns, `read_code_session`, or `list_code_sessions`.
- Do **NOT** add inline steering text inputs, live transcripts, or diff viewers inside the `296–336px` Right Rail `Sessions` cards. Users chat with the managing **Bot** in the center canvas or click a card to open `CodeSessionCanvas.svelte`.
- Do **NOT** change human root **Code Session** launch defaults on `NewCodeSessionView.svelte` (still starts Supervised `code_default` unless the human chooses Auto).
- Do **NOT** implement SIN-7 provider-native subagents.

---

## 2. Invariants & Security Boundaries

Every rule below is a hard Pass/Fail invariant:

1. **Unified workbench surface:** `apps/desktop` has no `Bots | Code` segmented switch (`WorkbenchSurface` removed). One unified Left Rail renders pinned `Approvals`, a collapsible `Bots & Channels` section at the top, `Projects` with nested **Code Sessions** below, and a compact footer utility bar (`Routines`, `Services`, `More Tools`, `Settings`, `Theme`).
2. **Bot read-only repository boundary ([ADR-0016](../../docs/adr/0016-bots-manage-code-session-trees.md)):** On every **Bot** turn (`orchestrator.ts` `buildIsolationPolicy`), Singularity automatically appends to `readOnlyWorktreePaths`: (a) the primary checkout `rootPath` of every registered **Project** in the **Workspace**, and (b) the path of every mounted managed **Worktree** belonging to active **Code Sessions** whose tree root has `linkedBotId === bot.id`. Writes to those paths MUST be denied at both ACP `fs/*` / `singularity-harness` `write_text_file` (`checkPathAccess`) and OS Seatbelt (`deny file-write*`). Protected `~/.singularity/**` (except exact mounted **Worktree** subpaths via `appendAncestorMetadataAllows`), peer `private/**`, and host credential trees remain denied.
3. **Unified `launch_code_session` & `code_dispatch` authorization ([ADR-0017](../../docs/adr/0017-dispatched-code-sessions-start-in-auto.md)):** `launch_code_session` accepts `sessions` (1–12 entries, each requiring `title`, `projectId`, and a structured `brief`). Unregistered `projectId` fails with `400` and creates nothing. Explicit `branch` already checked out in another **Worktree** fails with `409 BRANCH_CHECKED_OUT` and creates nothing. Overlapping `owns` across a batch produces `overlapWarnings` and does not block.
   - When the calling **Bot** has `autonomyPolicy.mode === 'ask'` or `'workspace_auto'`, `launch_code_session` creates zero **Code Sessions** and raises **one** editable `code_dispatch` **Approval** (`botId = bot.id`, `conversationId = session.conversationId`). `approve_always` MUST be rejected (`400`) on `code_dispatch`. `approve_once` launches using `editedSplit` if supplied (otherwise the proposed payload), records a concise summary of human edits in the conversation, and resets `bot_autonomous_state`. `deny` launches zero **Code Sessions**.
   - When the calling **Bot** has `autonomyPolicy.mode === 'full_auto'`, `launch_code_session` skips `code_dispatch` and launches immediately, bounded by `workspaces.settings.codeSpawnPause` (default `8`) tracked via `bot_autonomous_state.unattended_dispatch_count`. Exceeding `codeSpawnPause` pauses and raises a `code_spawn_continue` **Approval** (`botId = bot.id`, `conversationId = session.conversationId`).
4. **Auto start posture on authorized dispatch ([ADR-0017](../../docs/adr/0017-dispatched-code-sessions-start-in-auto.md)):** Every **Code Session** launched via authorized **Bot** dispatch is created by the daemon with `parentCodeSessionId: null`, `lifecycle: 'collaborative'`, `autonomyPolicy: 'code_loose'`, `codeMode: 'off'` (when supported by its **Provider Profile**, else `'unsupported'`), its own managed **Worktree**, `briefJson` persisted, `linkedBotId: bot.id`, `linkedConversationId: conversationId`, and `lastTurnInitiator: 'bot'`. A **Bot** still receives `403` if attempting to `PATCH /code-sessions/:id` to `autonomyPolicy: 'code_loose'`. Existing Auto publish `forceAsk` guardrails (force-push, pushing `default_branch`, out-of-**Worktree** paths) remain unchanged.
5. **Brief Skills validation & opening injection:** `CodeBrief.skills` (default `[]`) names optional **Skills** by exact `name`. Every named **Skill** MUST exist and be enabled in the **Workspace** catalog at dispatch/spawn time (and on `editedSplit` resolution); unknown or disabled **Skill** names fail validation (`400`) and create no **Code Session**. Valid **Skills** are injected with their resolved `SKILL.md` absolute paths into the **Code Session** opening **Brief** context (`formatBriefOpeningContext`).
6. **Provider/model/effort resolution for Bot-dispatched Code Sessions:** Resolution order per dispatched session: (1) explicit override on the session spec (or `editedSplit`), (2) managing **Bot**'s `defaultCodeProviderProfileId` / `defaultCodeModel` / `defaultCodeReasoningLevel` (if configured), (3) resolved **Provider Profile**'s `childDefaultModel` / `childDefaultReasoningLevel`, (4) resolved **Provider Profile**'s `defaultModel` / `defaultReasoningLevel`. Changing provider (**Session Handoff**), model, effort, or Auto/Supervised on one **Code Session** never propagates to siblings, children, or the managing **Bot**.
7. **Tree-wide Bot steering & `message_manager` boundary:** A **Bot** may `steer_code_session` and `read_code_session` **any** **Code Session** (root or descendant) whose tree root has `linkedBotId === bot.id`. Cross-tree or unowned session IDs return `403`. `steer_code_session` cannot alter provider/model/effort/policy and sets `lastTurnInitiator = 'bot'`. `message_manager` on `singularity-code-session` is authorized ONLY for a root **Code Session** (`parentCodeSessionId === null`) with non-null `linkedBotId`; child **Code Sessions** and unowned roots fail with `403` and persist no wake.
8. **Turn-initiator-gated batched Bot auto-wakes:** Singularity persists `last_turn_initiator` (`'human' | 'bot' | 'parent'`) on each **Code Session** turn start: human REST prompt sets `'human'`, **Bot** dispatch/`steer_code_session` sets `'bot'`, parent spawn/`message_code_session` sets `'parent'`. Auto-wake of `linkedBotId` fires ONLY when:
   - a root **Code Session** (`parentCodeSessionId === null`, `linkedBotId !== null`) completes or fails a turn with `lastTurnInitiator === 'bot'`, OR
   - that root **Code Session** explicitly calls `message_manager`.
   Manual `'human'` turns on a **Code Session** canvas NEVER enqueue a **Bot** auto-wake. Pending wakes for `(botId, targetConversationId)` coalesce into **one** batched **Bot** turn when that **Bot**'s conversation session is idle (zero polling, zero raw tool-call blocks).
9. **Unlink & Channel wake preservation ([ADR-0010](../../docs/adr/0010-unlink-code-session-from-conversation.md)):** Unlinking a **Code Session** (`linkedConversationId = null`) preserves `linkedBotId`. Subsequent **Bot** auto-wakes for an unlinked **Code Session** resolve their destination to the managing **Bot**'s **Direct Chat** and MUST NOT re-populate `linkedConversationId`. When a **Bot** wakes in a **Channel**, normal **Channel** `@mention` routing and `maxAutonomousHops` limits apply.
10. **Persisted autonomous cycle & dispatch budgets:** Each delivered batched **Bot** auto-wake increments `bot_autonomous_state.cycle_count` by `1` (regardless of how many **Code Sessions** were batched into that wake). Before delivering a wake when `cycle_count >= workspaces.settings.botAutonomousCycleLimit` (default `6`, `1..50`), Singularity sets `cycle_paused = 1`, leaves running **Code Sessions** untouched, retains queued `bot_pending_wakes`, and broadcasts `bot.cycle_limit_reached`.
    - Human `Continue` resets `cycle_count = 0`, `cycle_paused = 0`, broadcasts `bot.cycle_resumed`, and immediately delivers queued wakes.
    - Human `Dismiss` clears queued `bot_pending_wakes` for `(botId, conversationId)`, sets `cycle_paused = 0`, and broadcasts `bot.cycle_dismissed`.
    - Any human message sent in `conversationId`, human **Approval** resolution in `conversationId`, or human manual dispatch resets `cycle_count = 0`, `cycle_paused = 0`, and `unattended_dispatch_count = 0` for that `(botId, conversationId)`.
11. **Crash & restart durability:** `bot_pending_wakes`, `bot_autonomous_state`, `code_sessions.last_turn_initiator`, and pending `code_dispatch` **Approvals** survive daemon restart. On boot recovery (`recovery.ts`), expired `code_dispatch` **Approvals** are re-proposed with their original payload, and queued `bot_pending_wakes` resume delivery (respecting `botAutonomousCycleLimit`).
12. **Thin, non-prescriptive SDLC protocol:** `system-prompt.ts` includes a concise, byte-identical shared `## Code Session Management` section stating available tools, read-only **Project** inspection, small-vs-wave sizing, ~2-retry escalation guidance, and summary-only expectations — zero rigid role pipelines or persona boilerplate.
13. **Workspace tenancy & package boundaries:** Every new SQLite table carries non-null `workspace_id`. Only `packages/storage` executes SQL ([ADR-0003](../../docs/adr/0003-swappable-storage-and-filesystem-boundary.md)). `apps/daemon` never imports Electron ([ADR-0001](../../docs/adr/0001-decoupled-local-daemon.md)). Desktop never shells out to `git` or `gh`. Raw secrets are never written to SQLite or returned by REST.

---

## 3. Data & Contract Changes

### 3.1 SQLite Migration v11 (`packages/storage/src/sqlite/migrations.ts`)

| Table | Column | SQLite Type / Constraints | Default / Nullability / Notes |
| --- | --- | --- | --- |
| `bots` *(altered)* | `default_code_provider_profile_id` | `TEXT` | Nullable. Optional default **Provider Profile** for **Code Sessions** dispatched by this **Bot**. |
| `bots` *(altered)* | `default_code_model` | `TEXT` | Nullable. Optional default model for dispatched **Code Sessions**. |
| `bots` *(altered)* | `default_code_reasoning_level` | `TEXT` | Nullable. Optional default reasoning effort for dispatched **Code Sessions**. |
| `code_sessions` *(altered)* | `last_turn_initiator` | `TEXT CHECK (last_turn_initiator IS NULL OR last_turn_initiator IN ('human', 'bot', 'parent'))` | Nullable (`NULL`). Updated on every turn start. |
| `bot_pending_wakes` `(new)` | `id` | `TEXT PRIMARY KEY` | `bpw_<uuid>` |
| `bot_pending_wakes` | `workspace_id` | `TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE` | Tenancy key. |
| `bot_pending_wakes` | `bot_id` | `TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE` | Target managing **Bot**. |
| `bot_pending_wakes` | `conversation_id` | `TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE` | Resolved destination conversation (`linkedConversationId` or **Bot**'s **Direct Chat**). |
| `bot_pending_wakes` | `source_code_session_id` | `TEXT NOT NULL REFERENCES code_sessions(id) ON DELETE CASCADE` | Originating root **Code Session**. |
| `bot_pending_wakes` | `kind` | `TEXT NOT NULL CHECK (kind IN ('completed', 'failed', 'escalation'))` | Wake trigger kind. |
| `bot_pending_wakes` | `payload_json` | `TEXT NOT NULL` | JSON summary (`{ title, summary, branch, diffStat, primaryPr, checklistProgress, error?, message? }`). Zero tool blocks. |
| `bot_pending_wakes` | `created_at` | `TEXT NOT NULL` | ISO-8601 UTC. |
| `bot_autonomous_state` `(new)` | `workspace_id` | `TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE` | Tenancy key. |
| `bot_autonomous_state` | `bot_id` | `TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE` | Composite PK `(bot_id, conversation_id)`. |
| `bot_autonomous_state` | `conversation_id` | `TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE` | Composite PK `(bot_id, conversation_id)`. |
| `bot_autonomous_state` | `cycle_count` | `INTEGER NOT NULL DEFAULT 0` | Persisted unattended auto-wake count. |
| `bot_autonomous_state` | `cycle_paused` | `INTEGER NOT NULL DEFAULT 0 CHECK (cycle_paused IN (0, 1))` | `1` when waiting on human Continue/Dismiss. |
| `bot_autonomous_state` | `unattended_dispatch_count` | `INTEGER NOT NULL DEFAULT 0` | Persisted unattended `full_auto` dispatch session count against `codeSpawnPause`. |
| `bot_autonomous_state` | `updated_at` | `TEXT NOT NULL` | ISO-8601 UTC. |

**Required indexes in Migration v11 (`0011_bot_managed_sdlc`):**
- `CREATE INDEX IF NOT EXISTS idx_bot_pending_wakes_target ON bot_pending_wakes(bot_id, conversation_id, created_at);`
- `CREATE INDEX IF NOT EXISTS idx_bot_autonomous_state_conv ON bot_autonomous_state(workspace_id, conversation_id);`

Existing v10 databases upgrade in place; fresh databases apply v1–v11. `workspaces.settings_json` gains `botAutonomousCycleLimit` via `WorkspaceSettingsSchema` default; no SQL column change is needed on `workspaces`.

### 3.2 Contracts (`packages/contracts`)

| File / Schema | Change | Exact Values / Shape |
| --- | --- | --- |
| `common.ts` — `WorkspaceSettingsSchema` | Extend | Add `botAutonomousCycleLimit: z.number().int().min(1).max(50).default(6)` |
| `bots.ts` — `BotSchema`, `CreateBotInputSchema`, `UpdateBotInputSchema` | Extend | Add `defaultCodeProviderProfileId: z.string().min(1).nullable().optional().default(null)`, `defaultCodeModel: z.string().nullable().optional().default(null)`, `defaultCodeReasoningLevel: z.string().nullable().optional().default(null)` (nullable optional on create/update inputs) |
| `code-brief.ts` — `CodeBriefSchema` | Extend | Add `skills: z.array(z.string().trim().min(1)).default([])` |
| `code-brief.ts` — `SpawnChildSpecSchema` | Extend | Add optional `branch: z.string().trim().min(1).optional()` (used by both `code_split` and `code_dispatch` so `EditedSplitPayloadSchema` stays shared) |
| `code-brief.ts` — `BotDispatchSessionSpecSchema`, `BotDispatchInputSchema` `(new)` | Add | `BotDispatchSessionSpecSchema = SpawnChildSpecSchema.extend({ projectId: z.string().min(1) })`; `BotDispatchInputSchema = z.object({ sessions: z.array(BotDispatchSessionSpecSchema).min(1).max(12) })` |
| `code-sessions.ts` — `CodeSessionTurnInitiatorSchema` `(new)` | Add | `z.enum(['human', 'bot', 'parent'])` |
| `code-sessions.ts` — `CodeSessionSchema` | Extend | Add `lastTurnInitiator: CodeSessionTurnInitiatorSchema.nullable().default(null)` |
| `code-sessions.ts` — `ChecklistProgressSummarySchema` `(new)` | Add | `{ total: number, completed: number, inProgress: number, currentStepTitle: string \| null }` |
| `approvals.ts` — `ApprovalCategorySchema` | Extend | Add `'code_dispatch'` |
| `ws.ts` — `WsEventTypeSchema` & payload schemas | Extend | Add `'bot.cycle_limit_reached'`, `'bot.cycle_resumed'`, `'bot.cycle_dismissed'`; `BotCyclePausedStateSchema = { conversationId, botId, botSlug, cycleCount, cycleLimit, pendingWakeCount, sessionTitles: string[] }` |

### 3.3 Storage Repositories (`packages/storage`)

| Interface / Method | Signature | Semantics |
| --- | --- | --- |
| `BotPendingWakeRepository` `(new)` | `insert(wake)`, `listByTarget(botId, conversationId)`, `listByWorkspace(workspaceId)`, `deleteByIds(ids)`, `deleteByTarget(botId, conversationId)` | CRUD over `bot_pending_wakes` ordered by `created_at ASC, id ASC`. |
| `BotAutonomousStateRepository` `(new)` | `get(botId, conversationId)`, `listPausedByConversation(workspaceId, conversationId)`, `listPausedByWorkspace(workspaceId)`, `incrementCycleCount(workspaceId, botId, conversationId)`, `setCyclePaused(workspaceId, botId, conversationId, paused)`, `incrementUnattendedDispatchCount(workspaceId, botId, conversationId, by)`, `reset(botId, conversationId)`, `resetForConversation(workspaceId, conversationId)` | Atomic counters and pause flags over `bot_autonomous_state`. |
| `CodeSessionRepository.setLastTurnInitiator` `(new)` | `(codeSessionId: string, initiator: CodeSessionTurnInitiator) => Promise<void>` | Updates `last_turn_initiator` on turn start. |

### 3.4 Daemon REST API (`apps/daemon`, control plane `43010`, Bearer auth)

| Endpoint | Request Payload / Query | Response (`2xx`) / Error Codes |
| --- | --- | --- |
| `GET /api/v1/conversations/:id/bot-cycles` `(new)` | — | `200 { pausedCycles: BotCyclePausedState[] }` — hydrates paused cycle banners for `conversationId`. `404` if conversation missing. |
| `POST /api/v1/conversations/:id/bot-cycles/:botId/continue` `(new)` | — | Human-only (`403` non-human). Resets `cycle_count = 0`, `cycle_paused = 0`, broadcasts `bot.cycle_resumed`, delivers queued `bot_pending_wakes`. `200 { ok: true, deliveredCount }`. `404` if conversation/Bot missing. |
| `POST /api/v1/conversations/:id/bot-cycles/:botId/dismiss` `(new)` | — | Human-only (`403` non-human). Deletes queued `bot_pending_wakes` for `(botId, conversationId)`, clears `cycle_paused = 0`, broadcasts `bot.cycle_dismissed`. `200 { ok: true, dismissedCount }`. |
| `POST /api/v1/approvals/:id/resolve` *(extended)* | `{ decision, note?, editedSplit? }` | Extended for `code_dispatch` (rejects `approve_always` with `400`; `approve_once` validates **Projects** / branches / **Skills**, launches Auto roots from `editedSplit ?? payload.children`, resets `bot_autonomous_state`, appends concise launch note if edited; `deny` creates nothing) and for **Bot** `code_spawn_continue` (resets `unattended_dispatch_count = 0` and launches paused dispatch on `approve_once`; aborts on `deny`). |
| `POST /api/v1/bots`, `PATCH /api/v1/bots/:id` *(extended)* | Existing inputs + optional `defaultCodeProviderProfileId`, `defaultCodeModel`, `defaultCodeReasoningLevel` | Validates `defaultCodeProviderProfileId` belongs to workspace (`400` if invalid). |

---

## 4. State Transitions & Edge Cases

### Lifecycles

- **Bot Dispatch (Plan-then-Run):** `Bot calls launch_code_session` --(`ask | workspace_auto`)--> `code_dispatch Approval (pending)` --(human `approve_once` + optional `editedSplit`)--> `1–12 Auto root Code Sessions (lastTurnInitiator='bot')`
- **Bot Dispatch (`full_auto`):** `Bot calls launch_code_session` --(`full_auto` & within `codeSpawnPause`)--> `1–12 Auto root Code Sessions (lastTurnInitiator='bot')`
  - If `unattended_dispatch_count + sessions.length > codeSpawnPause`: `code_spawn_continue Approval (pending)` --(human `approve_once`)--> reset count to `0` & launch.
- **Bot Auto-Wake:** `Root Code Session finishes/fails (lastTurnInitiator='bot') OR calls message_manager` --> insert `bot_pending_wakes` row (destination = `linkedConversationId` if present & unarchived/existing, else **Bot** **Direct Chat**) --> if target **Bot** session is busy, stay queued --> when idle:
  - if `cycle_count >= botAutonomousCycleLimit`: set `cycle_paused = 1`, broadcast `bot.cycle_limit_reached`, hold rows.
  - else: increment `cycle_count += 1`, delete drained wake rows, start **one** batched **Bot** turn with compact summaries.

### Edge Cases & Failure Modes

| Scenario | Expected Behavior |
| --- | --- |
| `ask` or `workspace_auto` **Bot** calls `launch_code_session` with 1–12 sessions | Raises one editable `code_dispatch` **Approval** (`botId` + `conversationId`). Creates zero **Code Sessions** until approved. |
| Human edits **Briefs**, swaps provider/model/effort, adds/removes **Skills**, or removes a session on `code_dispatch` card, then approves | Re-validates **Projects**, branches, and **Skills**; creates the edited sessions in Auto (`code_loose`); appends a concise human-edits note in the conversation; resets `bot_autonomous_state`. If all sessions were removed (`0` left), Approve button is disabled and daemon returns `400`. |
| Human denies `code_dispatch` **Approval** | Launches zero **Code Sessions**; resolves the approval `'denied'`; leaves the proposal visible in the conversation. |
| `full_auto` **Bot** dispatches sessions exceeding `codeSpawnPause` (default `8`) | Persists `unattended_dispatch_count`; raises `code_spawn_continue` with the pending dispatch payload; creates zero sessions until approved. |
| Dispatched session specifies unregistered `projectId` or unknown/disabled **Skill** in `brief.skills` | Rejects with `400` and creates zero **Code Sessions** (even if other entries in the batch are valid). |
| Dispatched session specifies `branch` already checked out in another **Worktree** | Rejects with `409 BRANCH_CHECKED_OUT` and creates zero **Code Sessions**. |
| Two sessions in a **Bot** dispatch declare overlapping `owns` paths | Allowed; returns `overlapWarnings` in tool output and displays an amber warning banner on the `code_dispatch` card. |
| **Bot** attempts to write inside a registered **Project** or managed **Worktree** during a normal **Bot** turn | Denied by both ACP `fs/*` / `write_text_file` (`checkPathAccess`) and Seatbelt (`deny file-write*`). Reads and `git diff`/`log`/`show` succeed. |
| Human opens a **Bot**-managed **Code Session** canvas and sends a manual prompt | Sets `lastTurnInitiator = 'human'`. When that turn finishes or fails, zero `bot_pending_wakes` rows are created and the managing **Bot** is NOT woken. |
| Root **Code Session** calls `message_manager` during a human-initiated or **Bot**-initiated turn | Inserts a `bot_pending_wakes` row (`kind: 'escalation'`) and wakes (or queues for) the managing **Bot**, subject to `botAutonomousCycleLimit`. |
| Child **Code Session** (`parentCodeSessionId !== null`) or unowned root (`linkedBotId === null`) calls `message_manager` | Rejected with `403`; no wake row inserted. |
| 3 **Bot**-managed root **Code Sessions** finish while the **Bot** is idle or mid-turn | Coalesced into **one** batched **Bot** wake turn listing all 3 outcomes + any still-running managed roots; increments `cycle_count` by `1` (not `3`). |
| `botAutonomousCycleLimit` reached while 2 other **Code Sessions** are still running | Sets `cycle_paused = 1`, broadcasts `bot.cycle_limit_reached`, holds wake rows, and does **NOT** cancel running **Code Sessions**. |
| Human clicks **Continue** on cycle-limit banner (or sends any message in that conversation) | Resets `cycle_count = 0` and `cycle_paused = 0`; delivers any queued wakes in one batched turn (if human sent a new message, queued wakes are attached as context or delivered cleanly right after). |
| Human clicks **Dismiss** on cycle-limit banner | Deletes queued wakes for `(botId, conversationId)`, clears `cycle_paused = 0`, keeps `cycle_count` unchanged, leaves **Bot** idle. |
| Human unlinks a **Code Session** from `#engineering` (`linkedConversationId = null`), then its **Bot**-initiated turn finishes | Auto-wake routes to the managing **Bot**'s **Direct Chat**, never re-populates `linkedConversationId` ([ADR-0010](../../docs/adr/0010-unlink-code-session-from-conversation.md)). |
| **Bot** calls `steer_code_session` on a child **Code Session** whose root has `linkedBotId === bot.id` | Succeeds, sets `lastTurnInitiator = 'bot'` on that child (note: child completion still wakes its parent **Code Session** per Phase 7, not the **Bot** directly). |
| **Bot** calls `steer_code_session` on a **Code Session** owned by another **Bot** or unowned | Rejected with `403`. |
| **Bot** wakes in a **Channel** and `@mentions` a peer **Bot** | Standard **Channel** mention routing runs with `maxAutonomousHops` enforcement. |
| Daemon restarts while `code_dispatch` is pending or `bot_pending_wakes` are queued | `recovery.ts` marks streaming messages interrupted, releases writer locks, expires then re-proposes pending `code_dispatch` **Approvals** with original payload, preserves `bot_autonomous_state`, and drains non-paused `bot_pending_wakes` on boot. |
| **Bot** dispatches fresh wave while user is viewing that **Bot**/**Channel** | `RightInspector` auto-opens to `sessions` tab unless the user already closed `RightInspector` during this conversation visit. |
| User clicks a Right Rail `Sessions` card, then clicks `← Back` | Navigates to `CodeSessionCanvas` and back to the exact **Direct Chat** / **Channel** / **Thread** (with `RightInspector` restored cleanly). |
| Narrow viewport (`< 640px`) when clicking header `Sessions` pill | Opens `ConversationCodeSessionsPanel` as a responsive slide-up bottom sheet with `>= 44px` touch targets and backdrop scrim. |

---

## 5. Exact Touchpoints (Files / Tools / UI)

### Reuse / Extend (Do Not Duplicate)

- **Contracts & helpers:** `packages/contracts/src/code-brief.ts`, `packages/contracts/src/code-sessions.ts`, `packages/contracts/src/approvals.ts`, `packages/contracts/src/bots.ts`, `packages/contracts/src/common.ts`, `packages/contracts/src/ws.ts`, `packages/acp/src/isolator.ts` (`readOnlyWorktreePaths` + `appendAncestorMetadataAllows` — already built, reuse directly without duplicating sandbox logic).
- **Daemon code & orchestration:** `apps/daemon/src/orchestrator.ts` (`buildIsolationPolicy`, turn execution, `continueTrace` pattern), `apps/daemon/src/code/{code-session-orchestrator.ts,code-tree-orchestrator.ts,code-session-mcp.ts,orchestration-protocol.ts}`, `apps/daemon/src/harness-mcp.ts`, `apps/daemon/src/system-prompt.ts`, `apps/daemon/src/approval-gate.ts`, `apps/daemon/src/recovery.ts`, `apps/daemon/src/routes/{approvals.ts,bots.ts,conversations.ts}`.
- **Desktop views, stores & helpers:** `apps/desktop/src/renderer/src/lib/chat-code-sessions.ts` (keep and extend urgency sort, chip label formatter, grouping, Bot attribution), `apps/desktop/src/renderer/src/lib/pull-request-glance.ts`, `apps/desktop/src/renderer/src/lib/code-session-tree.ts`, `apps/desktop/src/renderer/src/lib/stores/{ui.svelte.ts,code-sessions.svelte.ts,conversations.svelte.ts,approvals.svelte.ts}`, `apps/desktop/src/renderer/src/lib/components/code/{CodeRail.svelte,SplitApprovalCard.svelte,CodeSessionCanvas.svelte}`, `apps/desktop/src/renderer/src/lib/components/workbench/{LeftRail.svelte,RightInspector.svelte,NewBotModal.svelte,SettingsView.svelte,ThreadView.svelte}`, `apps/desktop/src/renderer/src/lib/components/chat/ConversationView.svelte`, `apps/desktop/src/renderer/src/lib/components/approvals/ApprovalCard.svelte`.
- Follow [06-ui-ux-design.md](../06-ui-ux-design.md) and read [`.agents/references/svelte-5-llms.txt`](../../.agents/references/svelte-5-llms.txt) before editing Svelte components.

### Packages / Files to Modify, Create, or Remove

- **`packages/contracts`:** Edit `src/common.ts`, `src/bots.ts`, `src/code-brief.ts`, `src/code-sessions.ts`, `src/approvals.ts`, `src/ws.ts`, `src/contracts.test.ts`.
- **`packages/storage`:** Edit `src/sqlite/migrations.ts` (Migration v11), `src/sqlite/schema.ts` (Drizzle tables & columns for `bots`, `code_sessions`, `bot_pending_wakes`, `bot_autonomous_state`), `src/repositories.ts`, `src/sqlite/provider.ts`, `src/sqlite/provider.test.ts`.
- **`apps/daemon`:**
  - Add `src/bot-sdlc-orchestrator.ts` `(new)` — Bot batch dispatch, `code_dispatch` approval & resolution, `full_auto` dispatch + `codeSpawnPause`, **Brief** `skills` resolution, `bot_pending_wakes` enqueue/coalesce/deliver, `botAutonomousCycleLimit` pause/continue/dismiss, and `message_manager` handler.
  - Edit `src/code/orchestration-protocol.ts` — inject resolved `brief.skills` paths into `formatBriefOpeningContext`; add concise `BOT_SDLC_PROTOCOL` section (or in `system-prompt.ts`).
  - Edit `src/code/code-session-orchestrator.ts` — persist `lastTurnInitiator`, accept `briefJson` + `autonomyPolicy: 'code_loose'` on authorized Bot dispatch, validate `brief.skills`, hook root completion/failure (when `lastTurnInitiator === 'bot'`) into `BotSdlcOrchestrator`.
  - Edit `src/code/code-tree-orchestrator.ts` — validate `brief.skills` on child spawn & `resolveCodeSplit`.
  - Edit `src/code/code-session-mcp.ts` — add `message_manager` tool (root + `linkedBotId` guard).
  - Edit `src/orchestrator.ts` — inject registered **Projects** + owned managed **Worktrees** into `readOnlyWorktreePaths` in `buildIsolationPolicy`; expose internal wake-turn runner for `BotSdlcOrchestrator`; reset `bot_autonomous_state` on human message in a conversation.
  - Edit `src/system-prompt.ts` — append shared `## Code Session Management` section to `SHARED_PROCEDURE_SECTIONS` and list registered **Projects** (name, id, rootPath, defaultBranch) compactly in Dynamic Context so **Bots** know which repos exist without an extra round-trip.
  - Edit `src/approval-gate.ts` — reject `approve_always` on `code_dispatch`.
  - Edit `src/harness-mcp.ts` — upgrade `launch_code_session` to `BotDispatchInputSchema` (`sessions: [1..12]`); extend `steer_code_session` to any node in a **Bot**-owned tree; enrich `read_code_session` and `list_code_sessions` with `checklistProgress`, `pendingApprovalCount`, `lastTurnStatus`, and `primaryPullRequest`.
  - Edit `src/harness-control-plane.ts` — allow `create_bot` / `update_bot` to read/write `defaultCodeProviderProfileId`, `defaultCodeModel`, `defaultCodeReasoningLevel`.
  - Edit `src/routes/{approvals.ts,bots.ts,conversations.ts}`, `src/recovery.ts`, `src/server.ts`.
- **`apps/desktop`:**
  - Edit `src/renderer/src/lib/api/client.ts`, `src/renderer/src/lib/chat-code-sessions.ts`, `src/renderer/src/lib/code-session-tree.ts`.
  - Edit `src/renderer/src/lib/stores/{ui.svelte.ts,conversations.svelte.ts,conversation-events.ts,code-sessions.svelte.ts,code-session-events.ts}`.
  - Edit `src/renderer/src/App.svelte`, `src/renderer/src/lib/components/workbench/{LeftRail.svelte,RightInspector.svelte,NewBotModal.svelte,SettingsView.svelte,ThreadView.svelte,CommandPalette.svelte}`.
  - Edit `src/renderer/src/lib/components/code/{CodeRail.svelte,CodeSessionCanvas.svelte,SplitApprovalCard.svelte}`.
  - Edit `src/renderer/src/lib/components/chat/ConversationView.svelte` and `src/renderer/src/lib/components/approvals/ApprovalCard.svelte`.
  - Add `src/renderer/src/lib/components/workbench/ConversationCodeSessionsPanel.svelte` `(new)` and `src/renderer/src/lib/components/chat/ConversationSessionsChip.svelte` `(new)`.
  - Delete `src/renderer/src/lib/components/chat/ChatCodeSessionsMenu.svelte` (replaced by `ConversationSessionsChip.svelte` + `ConversationCodeSessionsPanel.svelte`).

### MCP Tool Signatures

#### `singularity-harness` (`apps/daemon/src/harness-mcp.ts`)

| Tool | Caller | Input Schema | Output Schema | Explicit Omissions |
| --- | --- | --- | --- | --- |
| `launch_code_session` *(upgraded)* | **Bot** | `{ sessions: BotDispatchSessionSpec[] }` (1–12 entries: `title`, `projectId`, `brief: { goal, owns, constraints, acceptanceCheck, sharedDecisions, skills? }`, optional `baseBranch`, `branch`, `providerProfileId`, `model`, `effort`) | `{ status: 'launched', sessions: { id, title, projectId, branch, worktreeId, turnId }[], overlapWarnings: string[] } \| { status: 'pending_approval', approvalId, overlapWarnings: string[] } \| { status: 'paused_spawn_limit', approvalId, unattendedDispatchCount }` | Refuses unregistered `projectId` (`400`), unknown/disabled **Skills** (`400`), checked-out `branch` (`409`). Cannot set `autonomyPolicy` directly. |
| `steer_code_session` *(extended)* | **Bot** | `{ codeSessionId: string, message: string }` | `{ codeSessionId, turnId, status }` | Allowed for any session (root or child) in a tree whose root has `linkedBotId === bot.id`; refuses other trees (`403`). Cannot alter provider/model/effort/policy. |
| `read_code_session` *(extended)* | **Bot** | `{ codeSessionId: string }` | Phase 7 output + `{ lastTurnStatus, lastTurnInitiator, pendingApprovalCount, checklistProgress, primaryPullRequest, children: { id, title, runtimeState, lastTurnStatus, pendingApprovalCount, checklistProgress, prStatus, primaryPullRequest }[] }` | Omits all raw tool-call blocks and streams. |
| `list_code_sessions` *(extended)* | **Bot** | `{ projectId?: string, status?: 'active' \| 'archived' \| 'all', mineOnly?: boolean }` | `{ codeSessions: { id, parentCodeSessionId, title, projectId, status, runtimeState, lastTurnStatus, linkedBotId, linkedConversationId, pendingApprovalCount, childCount, checklistProgress, primaryPullRequest, updatedAt }[] }` | Omits transcripts, diffs, and tool streams so standups stay compact. |

#### `singularity-code-session` (`apps/daemon/src/code/code-session-mcp.ts`)

| Tool | Caller | Input Schema | Output Schema | Explicit Omissions |
| --- | --- | --- | --- | --- |
| `message_manager` `(new)` | Root **Code Session** (`parentCodeSessionId === null` & `linkedBotId !== null`) | `{ contentMd: string, kind?: 'escalation' \| 'update' }` | `{ wakeId: string, delivered: 'queued' \| 'triggered' \| 'paused_cycle_limit' }` | Refuses child **Code Sessions** and unowned roots (`403`). Never attaches raw tool streams. |

### UI / Surface Contract (`apps/desktop`)

Follow [06-ui-ux-design.md](../06-ui-ux-design.md): floating panes, hairline borders, quiet status, Light (`singularity-light`) and Dark (`singularity-dark`).

```text
┌────────────────────────────────────────────────────────────────────────────────────────┐
│ ┌──────────────────────┐                                ┌────────────────────────────┐ │
│ │ ● ● ●                │  @em  [● 2 running · 1 appr ◫] │ [Sessions|Details|Thr|Fil] │ │
│ │ ✦ Singularity  🔍 ◧  │  ───────────────────────────── │ ────────────────────────── │ │
│ │ ──────────────────── │  transcript + inline           │ CODE SESSIONS · @em     3  │ │
│ │  Approvals       (1) │  [Approval · Dispatch 3 ...]   │                            │ │
│ │ ──────────────────── │  + [Cycle limit reached banner]│ ● Fix auth redirect  ◆#42  │ │
│ │  ▾ BOTS & CHANNELS + │                                │   3/6 · Writing tests      │ │
│ │    # engineering     │                                │   singularity/fix-auth     │ │
│ │    ● Engineering Mgr │                                │   [1 Approval]  [Ref] [■]  │ │
│ │    ● Researcher      │                                │   ▸ 2 children (1 running) │ │
│ │ ──────────────────── │                                │                            │ │
│ │  PROJECTS       ✎  + │                                │ ● Add migration tests      │ │
│ │   singularity        │                                │   1/4 · Updating schema    │ │
│ │     ● fix-auth @em   │  ┌──────────────────────────┐  │                            │ │
│ │       ▸ api          │  │ Ask @em for an update... │  │ ▸ Show 2 archived          │ │
│ │     ○ Archived (2)   │  └──────────────────────────┘  └────────────────────────────┘ │
│ │ ──────────────────── │                                                               │
│ │ ● Ws   ⏱ ⛭ ⋯  ⚙  ☀  │                                                               │
│ └──────────────────────┘                                                               │
└────────────────────────────────────────────────────────────────────────────────────────┘
```

- **Unified Left Rail (`LeftRail.svelte` + `CodeRail.svelte` refactored into the `Projects` section):**
  - Remove `[ Bots | Code ]` segmented tablist.
  - Top: single pinned `Approvals` row (pending amber badge when `> 0`).
  - Collapsible **`Bots & Channels`** section (persisted via `localStorage` key `singularity.leftRail.teamCollapsed`): `+` button opens a compact popover with *New Bot* and *New Channel*. When collapsed, the header shows a quiet live indicator (`pulsing cobalt dot + N active` or amber dot when any **Bot** is `waiting_approval`).
  - Scrollable **`Projects`** body below: header with `✎` (*New Agent*, shown when `projects.length > 0`) and `+` (*Add Project*). Empty state (`0` projects): one quiet `+ Add Project` row. Each **Project** lists **only direct standalone human-started repo Agents** (`excludeConversationManaged: true` — Bot-spawned and conversation-linked **Agents** live strictly inside their owning conversation's tab strip, `+` picker, `Agents` composer tray, and Right Rail rather than cluttering the Left Rail).
  - Bottom footer: online status dot + Workspace name, plus compact icon buttons for `Routines` (`Clock`), `Services` (`Server` with green running / red crashed status dot), `More Tools` (`MoreHorizontal` popover: `Plugins & MCP`, `Providers`, `Workspace Files`), `Settings` (`Settings`), and `Theme` (`Sun`/`Moon`).
- **Context-Scoped Right Rail `Agents` (`RightInspector.svelte`, `ConversationCodeSessionsPanel.svelte` `(new)`, `ConversationSessionsChip.svelte` `(new)`):**
  - `RightInspector` adds `Agents` alongside `Details | Thread | Files` (and shows `Worktree | Agents` when inspecting a repo-mounted **Agent** tab, or `Agents` directly for a repo-less fresh-context **Agent**).
  - `ConversationSessionsChip` replaces `ChatCodeSessionsMenu` in `ConversationView` and `ThreadView` headers: hidden at `0` active **Agents** (including archived-only), keeps exact urgency tone/label rules from `chat-code-sessions.ts` (`N Agents`), and toggles `RightInspector` open/closed on `Agents` (`aria-expanded`).
  - Auto-open: when a fresh **Bot**-dispatched wave arrives (`code_session.created`) matching the open conversation/Bot, open `RightInspector` to `Agents` unless the user explicitly closed the inspector during this visit to that conversation.
  - Scope: **Direct Chat** shows active root **Agents** where `linkedBotId === bot.id` (grouped *This chat* vs. *From Channels* when both exist); **Channel** / **Thread** shows active root **Agents** where `linkedConversationId === conversation.id` with `@bot` attribution. Collapsed `Archived` footer at bottom.
  - Cards: status dot, title, live **Checklist** progress line (`completed/total · currentStepTitle` when checklist exists), branch or `Fresh context` for repo-less **Agents**, **Primary Pull Request** glance, pending **Approval** badge, expandable child **Agents** list (collapsed by default unless a child is `running` or `waiting_approval`), hover actions (`Ref`, `Stop`, `Unlink` in Channel/Thread or `Archive`). Clicking any card in a **Direct Chat** or **Channel** opens/focuses its **Agent** as a tab in `WorkspaceTabBar.svelte` (keeping `RightInspector` on `Agents` for master-detail browsing, with a `Worktree | Agents` tab switcher on repo-mounted **Agents**); clicking from a **Thread** retains the `← Back to ... thread` breadcrumb on `CodeSessionCanvas`.
  - Narrow viewport (`< 640px`): clicking `ConversationSessionsChip` renders `ConversationCodeSessionsPanel` in a fixed bottom sheet (`max-h-[70dvh]`, scrim, `>= 44px` touch targets).
- **Center-Pane Tab Strip, `+` Search Picker & Composer `Agents` Tray (`WorkspaceTabBar.svelte` `(new)`, `ComposerSessionsTray.svelte` `(new)`):**
  - `WorkspaceTabBar` pins the active conversation (**Bot** Direct Chat or **Channel**) as Tab 1 and appends strictly on-click **Agent** tabs beside it (`● Title ×`, hover/middle-click close without stopping or archiving the **Agent**, per-conversation tab memory). Clicking `+` directly beside the last tab opens a compact `Search agents` popover listing scoped active **Agents** (with relative age and click-to-open-tab) plus `+ New Agent` (supporting both repo-mounted and repo-less fresh-context **Agents**). For standalone **Agent** trees opened from `Projects`, the same strip pins the root parent and opens clicked children as tabs.
  - `ComposerSessionsTray` sits directly above the chat composer when `activeCount > 0`: a quiet `● Agents N` pill toggles a compact tray listing scoped active roots (and expandable children) with live **Checklist** progress, **Primary Pull Request** glance or `Fresh context`, and `Tab` badges; clicking any row opens or focuses its tab in `WorkspaceTabBar`.
  - **Repo-less Fresh-Context Agents**: `projectId` is optional on both Bot dispatch (`BotDispatchSessionSpecSchema` / `launch_code_session`) and human creation (`CreateCodeSessionInputSchema`). Repo-less **Agents** run in an isolated scratch directory (`<appInternalRoot>/agent-scratch/<id>`) with read-write access to `workspace/shared/` and read-only access to registered **Projects**, while keeping `singularity.db`, `daemon.token`, and every **Bot's** `private/` denied.
- **Dispatch Approval, Cycle Banner, Bot Defaults & Settings:**
  - `SplitApprovalCard.svelte` handles both `code_split` and `code_dispatch` (editable title, **Project**, base branch, **Brief** fields, **Skills** selector chips, provider/model/effort overrides, `owns` overlap warning, per-session remove, **Approve & Launch** / **Deny**). Rendered inline in `ConversationView` via `ApprovalCard` and in `ApprovalsInbox`.
  - `ConversationView.svelte` renders a calm warning banner for any paused cycle (`bot.cycle_limit_reached` / hydrated `GET /bot-cycles`) with **Continue (+N)** and **Dismiss** buttons.
  - `NewBotModal.svelte` adds a collapsible **"Implementor Defaults"** section (`defaultCodeProviderProfileId`, `defaultCodeModel`, `defaultCodeReasoningLevel`) and an optional one-click **"Engineering Manager"** starter instructions snippet (plain editable markdown).
  - `SettingsView.svelte` adds **Bot Autonomous Cycle Limit** (`botAutonomousCycleLimit`, `1–50`, default `6`) beside `maxAutonomousHops` and `codeSpawnPause`.

---

## 6. Ordered Milestones

Each milestone compiles, typechecks, and passes tests independently. `Owns:` sets are strictly disjoint.

1. **Milestone 1 — Contracts, Migration v11 & Autonomous State Storage:** Add `botAutonomousCycleLimit`, **Bot** implementor defaults, `CodeBrief.skills`, `BotDispatchInputSchema`, `CodeSessionTurnInitiatorSchema`, `ChecklistProgressSummarySchema`, `code_dispatch`, cycle WS events, SQLite Migration v11 (`0011_bot_managed_sdlc`), `BotPendingWakeRepository`, `BotAutonomousStateRepository`, and `setLastTurnInitiator`.
   - *Owns:* `packages/contracts/src/**`, `packages/storage/src/**`
   - *Exit check:* Contract tests validate all new/extended schemas; storage tests verify Migration v11 on fresh and v10 DBs, `bot_pending_wakes` FIFO queue operations, `bot_autonomous_state` atomic increment/pause/reset, and `last_turn_initiator` persistence.

2. **Milestone 2 — Bot Read-Only Repo Policy, `BotSdlcOrchestrator`, Brief Skills & `message_manager`** *(depends on M1)*: Inject registered **Projects** + owned managed **Worktrees** into **Bot** `readOnlyWorktreePaths`, build `BotSdlcOrchestrator` (batch dispatch, `code_dispatch` approval & edited resolution, `full_auto` + `codeSpawnPause`, coalesced auto-wakes gated by `lastTurnInitiator`, `botAutonomousCycleLimit` pause/continue/dismiss), validate/inject `brief.skills`, add thin `## Code Session Management` prompt section, and add `message_manager` to `singularity-code-session`.
   - *Owns:* `apps/daemon/src/bot-sdlc-orchestrator.ts` `(new)`, `apps/daemon/src/code/**`, `apps/daemon/src/orchestrator.ts`, `apps/daemon/src/system-prompt.ts`, `apps/daemon/src/approval-gate.ts`
   - *Exit check:* Daemon unit/integration tests verify Bot read-only repo access + write denial, Plan-then-Run `code_dispatch` edits + Auto start, `full_auto` + `codeSpawnPause`, human-takeover wake suppression, coalesced batched wakes (`1` cycle for 3 roots), `botAutonomousCycleLimit` pause/continue/dismiss, unlink wake to **Direct Chat**, `brief.skills` validation/injection, and `message_manager` authorization.

3. **Milestone 3 — Harness MCP Tools, REST Routes & Boot Recovery** *(depends on M2)*: Upgrade `launch_code_session`, lift `steer_code_session` to owned trees, enrich `read_code_session` & `list_code_sessions` with **Checklist** / **Approval** / **Pull Request** summaries, expose `bot-cycles` REST endpoints and extended `approvals`/`bots` routes, wire `create_bot`/`update_bot` implementor defaults, and update `recovery.ts` to re-propose expired `code_dispatch` **Approvals** and drain persisted `bot_pending_wakes`.
   - *Owns:* `apps/daemon/src/harness-mcp.ts`, `apps/daemon/src/harness-control-plane.ts`, `apps/daemon/src/routes/**`, `apps/daemon/src/recovery.ts`, `apps/daemon/src/server.ts`
   - *Exit check:* End-to-end mocked-ACP daemon tests prove full `@em` SDLC loop (read repo → plan → `code_dispatch` approval → Auto engineers run → batched auto-wake → tree steer → `message_manager` escalation → standup via `list_code_sessions`), cross-tree `403`, human-only `bot-cycles` routes (`403` non-human), and crash recovery of expired `code_dispatch` + queued **Bot** wakes.

4. **Milestone 4 — Unified Workbench Rail, Right Rail Sessions & Dispatch UX** *(depends on M1; parallel with M2/M3; visual verification after M3)*: Remove `[ Bots | Code ]` surface switch, ship unified `LeftRail.svelte` (pinned `Approvals`, collapsible `Bots & Channels`, `Projects` & nested **Code Sessions** with `@bot` chips, compact footer utility bar), replace `ChatCodeSessionsMenu.svelte` with `ConversationSessionsChip.svelte` + `RightInspector` `ConversationCodeSessionsPanel.svelte` (auto-open on fresh dispatch, expandable children, responsive `< 640px` bottom sheet), add `← Back` breadcrumb on `CodeSessionCanvas.svelte`, generalize `SplitApprovalCard.svelte` for `code_dispatch` + **Skills**, render paused-cycle banners in `ConversationView.svelte`, add Bot implementor defaults + starter snippet in `NewBotModal.svelte`, and add `botAutonomousCycleLimit` in `SettingsView.svelte`.
   - *Owns:* `apps/desktop/src/**`
   - *Exit check:* Desktop unit/store tests pass; Light and Dark visual checks verify the unified rail (expanded & collapsed `Bots & Channels`), Right Rail `Sessions` panel, `← Back` breadcrumb, inline `code_dispatch` card, paused-cycle banner, Bot implementor defaults, Settings cycle limit, and `< 640px` bottom sheet.

---

## 7. Verification ("Done When")

### Automated Gates

- `mise exec -- pnpm build`
- `mise exec -- pnpm typecheck`
- `mise exec -- pnpm test`

### Behavioral Checks (Unit / Integration)

- `(M1)` `WorkspaceSettingsSchema.parse({}).botAutonomousCycleLimit === 6`; rejects `0` and `51`.
- `(M1)` `BotSchema` and `CreateBotInputSchema` / `UpdateBotInputSchema` accept nullable `defaultCodeProviderProfileId`, `defaultCodeModel`, `defaultCodeReasoningLevel`.
- `(M1)` `CodeBriefSchema` defaults `skills` to `[]`; `BotDispatchInputSchema` enforces `1–12` sessions with required `projectId`; `ApprovalCategorySchema` accepts `'code_dispatch'`.
- `(M1)` Migration v11 upgrades a v10 DB cleanly and creates fresh DBs cleanly; `bot_pending_wakes` preserves FIFO order and deletes cleanly; `bot_autonomous_state` tracks `cycle_count`, `cycle_paused`, and `unattended_dispatch_count` per `(botId, conversationId)` and resets cleanly.
- `(M2)` Isolated **Bot** `buildIsolationPolicy` includes registered **Projects** and owned managed **Worktrees** in `readOnlyWorktreePaths`; `checkPathAccess` allows reads and denies writes on those paths while keeping `~/.singularity/singularity.db`, `daemon.token`, and peer `private/` denied.
- `(M2)` `ask` / `workspace_auto` **Bot** dispatch creates one pending `code_dispatch` **Approval** and zero **Code Sessions**; `approve_once` with `editedSplit` launches edited sessions in `code_loose` with own managed **Worktrees**, `briefJson`, `linkedBotId`, `linkedConversationId`, and `lastTurnInitiator === 'bot'`; `deny` creates zero sessions; `approve_always` fails with `400`.
- `(M2)` `full_auto` **Bot** dispatch skips `code_dispatch`, launches in `code_loose`, increments `unattended_dispatch_count`, and pauses with `code_spawn_continue` when exceeding `codeSpawnPause`.
- `(M2)` Unknown or disabled `brief.skills` fails dispatch/spawn with `400` and creates nothing; valid `brief.skills` appear with resolved `SKILL.md` paths in `formatBriefOpeningContext`.
- `(M2)` Dispatched model/effort resolution follows override > Bot `defaultCode*` > profile `childDefault*` > profile `default*`; unregistered `projectId` returns `400`; checked-out `branch` returns `409 BRANCH_CHECKED_OUT`; overlapping `owns` warns without blocking.
- `(M2)` Human prompt on a **Bot**-managed **Code Session** sets `lastTurnInitiator = 'human'` and does NOT enqueue a **Bot** auto-wake when the turn finishes or fails.
- `(M2)` Three **Bot**-initiated root **Code Sessions** finishing coalesce into **one** batched **Bot** wake turn omitting tool streams and increment `cycle_count` by `1`.
- `(M2)` Hitting `botAutonomousCycleLimit` sets `cycle_paused = 1`, broadcasts `bot.cycle_limit_reached`, holds wakes, leaves running **Code Sessions** running; `Continue` resets `cycle_count = 0` and delivers queued wakes; `Dismiss` clears queued wakes and leaves **Bot** idle; any human message resets `cycle_count = 0` and `unattended_dispatch_count = 0`.
- `(M2)` Unlinked **Code Session** (`linkedConversationId = null`) wakes the managing **Bot** in its **Direct Chat** without modifying `linkedConversationId`; **Channel** wake honors `@mention` and `maxAutonomousHops`.
- `(M2)` `message_manager` succeeds for a root with `linkedBotId`, fails with `403` for a child **Code Session** or unowned root.
- `(M3)` `launch_code_session` via `singularity-harness` executes batch dispatch; `steer_code_session` succeeds on owned root and child **Code Sessions**, refuses cross-tree with `403`, and sets `lastTurnInitiator = 'bot'`; `PATCH /code-sessions/:id` with `code_loose` by a **Bot** still returns `403`.
- `(M3)` `read_code_session` and `list_code_sessions` include `checklistProgress`, `pendingApprovalCount`, `lastTurnStatus`, and `primaryPullRequest` and omit raw tool-call blocks.
- `(M3)` `POST /conversations/:id/bot-cycles/:botId/continue` and `/dismiss` reject non-human callers (`403`); `GET /conversations/:id/bot-cycles` returns persisted paused state.
- `(M3)` `runBootCrashRecovery` re-proposes expired `code_dispatch` **Approvals** with original payload and drains non-paused `bot_pending_wakes` while preserving `bot_autonomous_state`.
- `(M4)` Desktop unit/store tests verify removal of `activeSurface`, persisted `Bots & Channels` collapse state + collapsed active indicator, `ConversationCodeSessionsPanel` Direct Chat vs. Channel scoping and child expansion rules, `ConversationSessionsChip` auto-open & dismissal respect, `returnContext` `← Back` navigation, `SplitApprovalCard` `code_dispatch` editing + **Skills** selection, paused-cycle banner actions, Bot implementor defaults, and `SettingsView` `botAutonomousCycleLimit`.

### Manual / Visual Checks

- Visually verify in **both Light (`singularity-light`) and Dark (`singularity-dark`) themes** via the `browser` subagent against [06-ui-ux-design.md](../06-ui-ux-design.md):
  - Unified Left Rail with `Bots & Channels` expanded and collapsed (including live thinking/approval dot on collapsed header), `Projects` & nested **Code Sessions** with subtle `@bot` chips, `0`-project empty state, and compact footer utility icons (`Routines`, `Services` status dot, `More Tools` popover, `Settings`, `Theme`).
  - **Direct Chat** with `@em` and **Channel** `#engineering` showing `ConversationSessionsChip` toggling the Right Rail `Sessions` panel (with live **Checklist** step, **Primary Pull Request** glance, approval jump, expandable children, and `Archived` footer).
  - Clicking a Right Rail card opens `CodeSessionCanvas` with `← Back to @em` / `← Back to #engineering` breadcrumb and `WorktreeInspector`, and clicking `← Back` returns cleanly.
  - Inline editable `code_dispatch` **Approval** card (with overlap warning, **Skills** chips, model/effort pickers) and paused autonomous cycle banner (**Continue** / **Dismiss**).
  - `NewBotModal` **Implementor Defaults** section + Engineering Manager starter snippet, and `SettingsView` **Bot Autonomous Cycle Limit** input.
  - Narrow viewport (`< 640px`): clicking the header `Sessions` chip opens the responsive bottom sheet with `>= 44px` touch targets and zero composer obstruction.
