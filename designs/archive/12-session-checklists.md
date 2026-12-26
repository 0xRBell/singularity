> **Archived.** This spec is implemented. The code in `packages/*` and `apps/*` is the source of truth. Do not treat this file as current unless a task explicitly asks for it.

# Live Agent Checklists (SIN-6)

**One-liner:** Persist and display a live, agent-maintained **Checklist** docked above the Composer across **Code Sessions**, **Direct Chats**, **Channels**, and **Threads**—providers own item content and progress via native ACP `plan` updates (plus Driver-side normalization of raw checklist tool calls); Singularity owns persistence, lifecycle transitions, **Session Handoff** carry-over, and human read-only presentation/dismissal.
**Status:** Implemented
**Depends on:** Phase 6 ([07-code-sessions.md](./07-code-sessions.md)), [11-chat-ui-and-chunked-responses.md](./11-chat-ui-and-chunked-responses.md), [ADR-0014](../../docs/adr/0014-interleaved-turn-blocks.md), [ADR-0015](../../docs/adr/0015-native-acp-agent-driven-checklists.md).
**References:** [GLOSSARY.md](../../GLOSSARY.md), [ADR-0001](../../docs/adr/0001-decoupled-local-daemon.md), [ADR-0002](../../docs/adr/0002-acp-first-provider-architecture.md), [ADR-0003](../../docs/adr/0003-swappable-storage-and-filesystem-boundary.md), [ADR-0006](../../docs/adr/0006-children-receive-a-brief.md), [ADR-0015](../../docs/adr/0015-native-acp-agent-driven-checklists.md), [06-ui-ux-design.md](../06-ui-ux-design.md), Linear `SIN-6`.

---

## 1. Non-Goals & Scope Fence

- Do **NOT** add a Singularity **MCP Server** tool (in `singularity-harness` or `singularity-code-git`) for creating or editing **Checklists** ([ADR-0015](../../docs/adr/0015-native-acp-agent-driven-checklists.md)).
- Do **NOT** allow humans to add, edit, reorder, or toggle **Checklist** item checkboxes. Human interactions are strictly expand, collapse, and dismiss (`×`) when idle ([ADR-0015](../../docs/adr/0015-native-acp-agent-driven-checklists.md)).
- Do **NOT** create a shared **Checklist** across parent and child **Code Sessions** or roll up child **Checklists** onto a parent ([ADR-0006](../../docs/adr/0006-children-receive-a-brief.md)).
- Do **NOT** stack multiple simultaneous **Checklists** in a **Channel** or let consulted `@bot` replies inside a **Code Session** overwrite or clear the **Code Session** provider's **Checklist**.
- Do **NOT** modify `read_code_session` / `formatSnapshotForBot`, `WorktreeInspector.svelte`, `CodeRail.svelte` rows, or `LeftRail.svelte` rows.
- Do **NOT** add a separate SQLite table for historical checklists. Historical per-turn `{ kind: 'plan' }` blocks remain stored inside `messages.blocks_json` and `code_messages.blocks_json` for audit/history, while the active **Checklist** lives on the durable parent record (`conversations.checklist_json` and `code_sessions.checklist_json`).
- Do **NOT** touch legacy unused `apps/desktop/src/renderer/src/lib/components/chat/ToolDrawer.svelte`.

---

## 2. Invariants & Security Boundaries

Every rule below is a hard Pass/Fail invariant:

1. **Workspace tenancy & isolation:** Every **Checklist** read, write, dismiss, and boot-recovery operation is scoped by `workspaceId` via its owning `conversations` or `code_sessions` row. Dismissing a conversation or **Code Session** from another workspace returns `404`.
2. **Package boundaries:** Only `packages/storage` executes SQL ([ADR-0003](../../docs/adr/0003-swappable-storage-and-filesystem-boundary.md)). `apps/daemon` never imports Electron ([ADR-0001](../../docs/adr/0001-decoupled-local-daemon.md)). `packages/contracts` has zero internal workspace dependencies.
3. **Secret redaction:** Every incoming **Checklist** item title is passed through the orchestrator's `redactText` before persistence or WebSocket broadcast so raw secrets never enter SQLite or the renderer.
4. **Non-empty persisted value:** A persisted non-null `Checklist` always has `items.length >= 1`. Empty updates (`steps: []`) and human dismissal persist `NULL` (`checklist: null`), never `{ items: [] }`.
5. **Upsert non-clobber:** `ConversationRepository.upsert()` and `CodeSessionRepository.upsert()` MUST NOT overwrite `checklist_json` on conflict (same pattern as `pinned_pr_*` on `code_sessions`). All mutations to `checklist_json` go exclusively through `setChecklist()` and `finalizeInFlightChecklists()`.
6. **Human-only dismissal while idle:** `DELETE /api/v1/conversations/:id/checklist` and `DELETE /api/v1/code-sessions/:id/checklist` require `actor.kind === 'human'` (`403` for non-human actors) and require the target surface to have no running turn (`409` if a turn is running).
7. **Consult isolation in Code Sessions:** `@bot` consults invoked via `CodeSessionOrchestrator.launchBotConsultTurn` / `TurnOrchestrator.runBotCodeSessionConsult` MUST NOT write, finalize, or clear `code_sessions.checklist_json` or broadcast `code_session.checklist_updated`.
8. **Single visual home & work-rail suppression:** `TurnTimeline.svelte` never renders an inline `PLAN` card. Recognized raw checklist tool calls (`TodoWrite`, `update_plan`, `update_steps`, `todowrite`, `todo_write`) intercepted in `AcpSessionRuntime` are normalized to `plan.updated` and NEVER emitted as `tool.started`, `tool.output`, or `tool.completed`.
9. **No orphaned in-flight indicators:** On turn completion, interruption, failure, or daemon boot crash recovery, any remaining `in_progress` item in the matching turn's **Checklist** (and any stored `{ kind: 'plan' }` block) transitions to `pending` (completion/interrupt/recovery) or `failed` (error). Never fabricate `completed` on turn completion.
10. **Corrupt JSON resilience:** Malformed `checklist_json` in SQLite deserializes safely to `null` rather than throwing during list/get hydration.

---

## 3. Data & Contract Changes

### 3.1 SQLite Migration v9 (`packages/storage/src/sqlite/migrations.ts`)

| Table | Column | SQLite Type | Default / Nullability / Notes |
| --- | --- | --- | --- |
| `conversations` *(altered)* | `checklist_json` | `TEXT` | Nullable, default `NULL`. Serialized `Checklist` JSON when active; `NULL` when empty/cleared/dismissed. |
| `code_sessions` *(altered)* | `checklist_json` | `TEXT` | Nullable, default `NULL`. Serialized `Checklist` JSON when active; `NULL` when empty/cleared/dismissed. |

Migration entry `{ version: 9, name: '0009_session_checklists', sql: ... }` appends directly after `0008_code_session_pull_requests`. Existing v8 databases upgrade in place with `NULL` values; fresh databases apply v1–v9. No backfill job is required.

Drizzle table definitions in `packages/storage/src/sqlite/schema.ts` add `checklistJson: text('checklist_json')` to `conversationsTable` and `codeSessionsTable`.

### 3.2 Contracts (`packages/contracts`)

| File / Symbol | Change | Exact Values / Shape |
| --- | --- | --- |
| `checklists.ts` `(new)` — `ChecklistItemStatusSchema` | Enum | `'pending' \| 'in_progress' \| 'completed' \| 'skipped' \| 'failed'` |
| `checklists.ts` `(new)` — `ChecklistItemSchema` | Object | `{ title: z.string().min(1), status: ChecklistItemStatusSchema }` |
| `checklists.ts` `(new)` — `ChecklistSchema` | Object | `{ items: z.array(ChecklistItemSchema).min(1), actorBotId: z.string().nullable().default(null), actorBotSlug: z.string().nullable().default(null), turnId: z.string().nullable().default(null), updatedAt: z.string().datetime() }` |
| `checklists.ts` `(new)` — helpers | Exported pure functions | `isChecklistItemResolved(status)`, `isChecklistResolved(checklist)`, `countResolvedChecklistItems(checklist)`, `finalizeChecklistInFlight(checklist, terminal: 'pending' \| 'failed', nowIso: string): Checklist \| null`, `areChecklistItemsEqual(a, b)` |
| `index.ts` | Re-export | `export * from './checklists.js';` |
| `conversations.ts` — `ConversationSchema` | Extend | Add `checklist: ChecklistSchema.nullable().optional()` (hydrated as `Checklist \| null` by `packages/storage`, matching existing post-v1 nullable columns) |
| `conversations.ts` — `MessageBlockSchema` (`'plan'`) | Widen status | Change `steps[].status` enum to `ChecklistItemStatusSchema` |
| `code-sessions.ts` — `CodeSessionSchema` | Extend | Add `checklist: ChecklistSchema.nullable().optional()` (hydrated as `Checklist \| null` by `packages/storage`; inherited by `CodeSessionSummarySchema` and embedded inside `GetCodeSessionResponseSchema.codeSession`) |
| `providers.ts` — `TurnEventSchema` (`'plan.updated'`) | Widen status | Change `steps[].status` enum to `ChecklistItemStatusSchema` |
| `turn-blocks.ts` — `finalizeInFlightBlocks` | Extend | For `{ kind: 'plan' }` blocks, transition any `step.status === 'in_progress'` to `'pending'` when `terminal === 'cancelled'` or `'failed'` when `terminal === 'failed'` |
| `ws.ts` — `WsEventTypeSchema`, payload schemas, `WsEventPayloadMap` | Add 2 events | `'conversation.checklist_updated'`: `{ conversationId: string, checklist: Checklist \| null }`; `'code_session.checklist_updated'`: `{ codeSessionId: string, checklist: Checklist \| null }` |

### 3.3 Repository Interfaces (`packages/storage/src/repositories.ts`)

| Repository | Method `(new)` | Signature & Behavior |
| --- | --- | --- |
| `ConversationRepository` | `setChecklist` | `setChecklist(conversationId: string, checklist: Checklist \| null): Promise<void>` — updates only `checklist_json` on `conversations` where `id = conversationId` (`NULL` when `checklist` is `null`). |
| `ConversationRepository` | `finalizeInFlightChecklists` | `finalizeInFlightChecklists(workspaceId: string, nowIso: string): Promise<number>` — loads non-null `checklist_json` rows for `workspaceId`, applies `finalizeChecklistInFlight(parsed, 'pending', nowIso)`, updates changed rows, returns count of updated rows. |
| `CodeSessionRepository` | `setChecklist` | `setChecklist(codeSessionId: string, checklist: Checklist \| null): Promise<void>` — updates only `checklist_json` on `code_sessions` where `id = codeSessionId`. |
| `CodeSessionRepository` | `finalizeInFlightChecklists` | `finalizeInFlightChecklists(workspaceId: string, nowIso: string): Promise<number>` — same recovery logic scoped to `code_sessions` in `workspaceId`. |

### 3.4 REST API Endpoints (`apps/daemon`)

| Endpoint `(new)` | Auth / Actor Gate | Status Codes & Response Payload |
| --- | --- | --- |
| `DELETE /api/v1/conversations/:id/checklist` | Bearer auth + `ctx.actor.kind === 'human'` | `200 { conversationId: string, checklist: null }` (idempotent if already `null`); `403 { error, code: 'FORBIDDEN' }` for non-human actor; `404 { error, code: 'NOT_FOUND' }` if missing or wrong workspace; `409 { error, code: 'TURN_RUNNING' }` if any turn is active in that conversation. |
| `DELETE /api/v1/code-sessions/:id/checklist` | Bearer auth + `ctx.actor.kind === 'human'` | `200 { codeSessionId: string, checklist: null }` (idempotent if already `null`); `403 { error, code: 'FORBIDDEN' }` for non-human actor; `404 { error, code: 'NOT_FOUND' }` if missing or wrong workspace; `409 { error, code: 'TURN_RUNNING' }` if the **Code Session** provider turn is running. |

No REST endpoint exists for creating, editing, or toggling individual **Checklist** items.

---

## 4. State Transitions & Edge Cases

### Lifecycle

```
[Empty (null)]
  --(plan.updated with steps.length >= 1)--> [Open (active, >=1 item not completed/skipped)]
  --(plan.updated with all completed/skipped)--> [Resolved (all items completed/skipped)]

[Open]
  --(plan.updated with steps.length >= 1)--> [Open] or [Resolved]
  --(plan.updated with steps: [])--> [Empty (null)]
  --(turn.completed | turn.interrupted | boot recovery; turnId matches)--> [Open (in_progress -> pending)]
  --(turn.failed; turnId matches)--> [Open (in_progress -> failed)]
  --(new turn starts)--> [Open (preserved unchanged until agent emits update)]
  --(human dismiss while idle)--> [Empty (null)]

[Resolved]
  --(new turn starts on owning surface)--> [Empty (null)] (auto-cleared before prompting ACP)
  --(human dismiss while idle)--> [Empty (null)]
  --(plan.updated with steps.length >= 1)--> [Open] or [Resolved]
  --(plan.updated with steps: [])--> [Empty (null)]
```

### Edge Cases & Failure Modes

| Scenario | Expected Behavior |
| --- | --- |
| **Driver emits both native ACP `plan` and a raw `TodoWrite`/`update_plan`/`update_steps` tool call** | `AcpSessionRuntime` tracks `lastEmittedChecklistSteps` per turn. The raw tool call is suppressed from `tool.*` events; if its parsed steps match `lastEmittedChecklistSteps` via `areChecklistItemsEqual`, the duplicate `plan.updated` is dropped. |
| **Raw checklist `tool_call` streams `rawInput` on `tool_call_update` instead of initial `tool_call`** | `AcpSessionRuntime` inserts `callId` into `suppressedChecklistToolCallIds` on `tool_call`. On `tool_call_update` for a suppressed `callId`, it inspects `update.rawInput` (if present), normalizes & emits `plan.updated`, and suppresses `tool.output` / `tool.completed`. On terminal tool status (`completed`/`failed`/`denied`), `callId` is removed from the set; all turn state resets in `prompt()` `finally`. |
| **Unparseable or missing `rawInput` on a recognized checklist tool call** | `extractChecklistStepsFromToolInput` returns `null` (distinct from `[]`), emitting nothing and leaving the existing **Checklist** untouched rather than falsely clearing it. |
| **Agent explicitly clears its checklist (`entries: []`, `todos: []`, `plan: []`, `steps: []`)** | Normalizer returns `[]` → emits `{ type: 'plan.updated', steps: [] }` → orchestrator persists `checklist: null` and broadcasts `*.checklist_updated` with `checklist: null`. |
| **Blank/whitespace-only item titles in ACP payload** | Entries whose trimmed title is empty are dropped. If an update originally had entries (`rawCount > 0`) and every entry was blank, treat as invalid/no-op rather than clearing; if the input array itself was empty (`rawCount === 0`), clear the checklist. |
| **Concurrent metadata edit (`PATCH /conversations/:id` or `PATCH /code-sessions/:id`) while turn updates Checklist** | `upsert()` never writes `checklist_json` on conflict; `setChecklist()` writes only `checklist_json`. Neither clobbers the other. |
| **Two Bots run concurrently in a Channel (`@all`)** | Single Checklist slot on the **Channel**; most recent `plan.updated` wins and sets `actorBotId`, `actorBotSlug`, and `turnId`. Turn completion/interrupt/failure only finalizes the stored **Checklist** when `checklist.turnId === completedTurnId` so Bot A finishing never alters Bot B's newer **Checklist**. |
| **Human `@bot` consult inside a Code Session** | `launchBotConsultTurn` / `runBotCodeSessionConsult` neither auto-clears nor overwrites `code_sessions.checklist_json` and never emits `code_session.checklist_updated`. |
| **Human clicks Dismiss while a turn starts concurrently** | Daemon checks active turn state before clearing; if a turn is already running, returns `409 TURN_RUNNING` and the client leaves the live **Checklist** intact. |
| **Daemon crash / restart mid-turn** | `runBootCrashRecovery` calls `conversations.finalizeInFlightChecklists` and `codeSessions.finalizeInFlightChecklists`, flipping any `in_progress` items to `pending`, so no pulsing spinner survives reboot. |
| **Session Handoff mid-task** | `buildHandoffContextPack` (Conversations) and `buildCodeSessionHandoffContext` (**Code Sessions**) inject `formatChecklistForHandoff(checklist)` when the **Checklist** is non-null and unresolved. Resolved or null **Checklists** add zero tokens. |
| **Archived Code Session** | `code_sessions.checklist_json` stays persisted on archive (not wiped). `CodeSessionCanvas.svelte` hides `ChecklistStrip` whenever `isArchived` is true; reopening the **Code Session** restores visibility if a **Checklist** is present. |
| **WebSocket disconnect / resync gap** | `App.svelte`'s `resyncActiveState()` re-hydrates `conversationsStore` (`GET /conversations`) and `codeSessionsStore` (`GET /code-sessions` + `GET /code-sessions/:id`), both of which return the authoritative `checklist` field. |
| **Corrupt `checklist_json` in SQLite** | `parseChecklistJson` catches JSON/Zod parse errors and returns `null`, logging no crash and keeping list/get endpoints operational. |

---

## 5. Exact Touchpoints (Files / Tools / UI)

### Reuse / Extend
- **`packages/storage/src/sqlite/provider.ts` (`pinned_pr_*` pattern)**: Follow the exact conflict-safe pattern used by `PullRequestBindingRepository.setPin` so `upsert()` leaves `checklist_json` untouched.
- **`packages/contracts/src/turn-blocks.ts` (`finalizeInFlightBlocks`)**: Extend in place for `{ kind: 'plan' }` blocks instead of adding a parallel block finalizer.
- **`packages/acp/src/handoff.ts` (`buildHandoffContextPack`)**: Extend with `checklist?: Checklist | null` and export `formatChecklistForHandoff` so `CodeSessionOrchestrator.buildCodeSessionHandoffContext` reuses the exact same formatter.
- **`apps/desktop/src/renderer/src/lib/stores/conversation-events.ts` & `code-session-events.ts`**: Extend existing pure WS event reducers rather than adding a new store.
- **`apps/desktop/src/renderer/src/lib/components/chat/ConversationView.svelte` queued-turns card styling**: Match the floating rounded container aesthetic (`border-base-content/8 bg-base-200/85`, `.font-mono-tabular`, `1px` hairlines) defined in [06-ui-ux-design.md](../06-ui-ux-design.md).

### Packages & Files

| Package | File | Action | Notes |
| --- | --- | --- | --- |
| `packages/contracts` | `src/checklists.ts` | `(new)` | Schemas + pure helpers (`isChecklistItemResolved`, `isChecklistResolved`, `countResolvedChecklistItems`, `finalizeChecklistInFlight`, `areChecklistItemsEqual`) |
| `packages/contracts` | `src/checklists.test.ts` | `(new)` | Unit tests for schemas and all pure helpers |
| `packages/contracts` | `src/index.ts`, `src/conversations.ts`, `src/code-sessions.ts`, `src/providers.ts`, `src/ws.ts`, `src/turn-blocks.ts`, `src/turn-blocks.test.ts` | Modify | Wire `Checklist` into Conversation/CodeSession/WS/TurnEvent/MessageBlock and `finalizeInFlightBlocks` |
| `packages/storage` | `src/sqlite/migrations.ts`, `src/sqlite/schema.ts`, `src/repositories.ts`, `src/sqlite/provider.ts`, `src/sqlite/provider.test.ts` | Modify | Migration v9, column mapping, `setChecklist`, `finalizeInFlightChecklists`, upsert non-clobber |
| `packages/acp` | `src/checklist-normalizer.ts` | `(new)` | `isChecklistToolName`, `normalizeChecklistStatus`, `extractChecklistStepsFromToolInput`, `normalizePlanEntries` |
| `packages/acp` | `src/__tests__/checklist-normalizer.test.ts` | `(new)` | Unit tests covering all 4 tool names, status aliases, empty vs invalid payloads, blank titles |
| `packages/acp` | `src/events.ts`, `src/session.ts`, `src/handoff.ts`, `src/__tests__/acp-runtime.test.ts`, `src/__tests__/handoff.test.ts` | Modify | Widen `plan.updated`, normalize & suppress raw checklist tool calls, deduplicate, add `formatChecklistForHandoff` |
| `apps/daemon` | `src/orchestrator.ts`, `src/code/code-session-orchestrator.ts`, `src/recovery.ts`, `src/routes/conversations.ts`, `src/routes/code-sessions.ts` | Modify | Auto-clear on turn start if resolved, persist+broadcast on `plan.updated`, finalize on completion/interrupt/fail/boot recovery, handoff injection, consult isolation, `DELETE .../checklist` routes |
| `apps/daemon` | `src/checklists.test.ts` | `(new)` | Integration tests for REST routes, WS broadcasts, lifecycle transitions, Channel multi-bot race, Code Session `@bot` consult isolation, handoff, and boot recovery |
| `apps/desktop` | `src/renderer/src/lib/api/client.ts`, `src/renderer/src/lib/api/types.ts`, `src/renderer/src/lib/api/client.test.ts` | Modify | `dismissConversationChecklist`, `dismissCodeSessionChecklist`, export `Checklist` / `ChecklistItem` types |
| `apps/desktop` | `src/renderer/src/lib/stores/conversation-events.ts`, `conversations.svelte.ts`, `code-session-events.ts`, `code-sessions.svelte.ts`, `conversation-events.test.ts`, `code-session-events.test.ts` | Modify | Handle `conversation.checklist_updated` & `code_session.checklist_updated`, expose `dismissChecklist` |
| `apps/desktop` | `src/renderer/src/lib/turn-timeline.ts`, `turn-timeline.test.ts`, `src/renderer/src/lib/components/chat/TurnTimeline.svelte` | Modify | Remove `plan` from `TurnTimelineModel` and delete inline `data-testid="turn-plan"` block |
| `apps/desktop` | `src/renderer/src/lib/checklist-strip.ts`, `src/renderer/src/lib/checklist-strip.test.ts` | `(new)` | Pure UI state/summary helper (resolved count, collapsed preview text, auto-collapse transition logic) |
| `apps/desktop` | `src/renderer/src/lib/components/chat/ChecklistStrip.svelte` | `(new)` | Pure Svelte 5 runes component rendering docked strip |
| `apps/desktop` | `src/renderer/src/lib/components/chat/ConversationView.svelte`, `src/renderer/src/lib/components/code/CodeSessionCanvas.svelte`, `src/renderer/src/lib/components/workbench/ThreadView.svelte` | Modify | Mount `ChecklistStrip` docked above the Composer |

### ACP Normalization Contract (`packages/acp/src/checklist-normalizer.ts` `(new)`)

- **Tool name matching** (`isChecklistToolName(rawName: string): boolean`):
  Normalize `rawName` by trimming, lowercasing, stripping any leading MCP prefix `mcp__[^_]+__` if present, and replacing `[\s-]+` with `_`. Match exact allowlist: `todowrite`, `todo_write`, `update_plan`, `update_steps`.
- **Payload extraction** (`extractChecklistStepsFromToolInput(rawInput: unknown): ChecklistItem[] | null`):
  If `rawInput` is a JSON string, parse it safely; if not a plain object, return `null`. Locate the first array property among `['todos', 'plan', 'steps', 'items', 'entries']`. If none is an array, return `null`.
  - If the array is empty (`length === 0`), return `[]` (explicit clear).
  - Map each object entry's title from first non-empty trimmed string in `content ?? title ?? step`, and status via `normalizeChecklistStatus(entry.status)`:
    - `'in_progress' | 'in-progress' | 'inprogress' | 'running' | 'active'` → `'in_progress'`
    - `'completed' | 'complete' | 'done'` → `'completed'`
    - `'skipped' | 'skip' | 'cancelled' | 'canceled'` → `'skipped'`
    - `'failed' | 'fail' | 'error'` → `'failed'`
    - `'pending' | 'todo' | 'not_started' | 'open'` or unrecognized/missing → `'pending'`
  - If all entries had blank titles (original array was non-empty, mapped array is empty), return `null` (invalid payload; do not clear).
- **Native ACP `plan` entries** (`normalizePlanEntries(entries: unknown): ChecklistItem[] | null`):
  Same empty/blank/status rules on `update.entries` (`e.content ?? e.title`).

### UI Surface (`ChecklistStrip.svelte` `(new)`)

Follow [06-ui-ux-design.md](../06-ui-ux-design.md) tokens (`bg-base-200/85`, `border-base-content/8`, `rounded-2xl` default / `rounded-xl` compact, `.font-mono-tabular`, `1.5px` `@lucide/svelte` icons, both `singularity-light` and `singularity-dark`, pure Svelte 5 runes, zero `{@html}`).

- **Placement**:
  - `ConversationView.svelte`: inside `composerBox()` directly above `{#if queuedTurns.length > 0}`. Update `isEmptyHero` so `Boolean(conversation?.checklist)` exits empty hero.
  - `CodeSessionCanvas.svelte`: inside the bottom `max-w-[760px]` dock inside the `{:else}` (non-archived) branch directly above `<Composer>`. Hidden when `isArchived === true`.
  - `ThreadView.svelte`: inside `<div class="mt-2 shrink-0 pt-2">` directly above `{#if queuedTurns.length > 0}` with `compact={true}`.
- **States**:
  - **Empty (`checklist === null`)**: Renders nothing (zero DOM height, zero placeholder chrome).
  - **Active / Open (main canvas, `compact={false}`)**: Starts **expanded** (list container capped at `max-h-[148px] overflow-y-auto`, ~5–6 compact rows). Clicking header toggles collapse/expand.
  - **Active / Open (narrow `ThreadView`, `compact={true}`)**: Starts **collapsed** to a 1-line summary bar; clicking expands upward (same `max-h-[148px]` cap).
  - **Resolved (all items `completed` or `skipped`)**: Automatically collapses to the 1-line summary bar (`5/5 · All 5 done`) upon transitioning from open → resolved (even if previously expanded; user can click to inspect).
  - **Idle vs Running dismiss**: Quiet `×` button (`data-testid="checklist-dismiss"`) appears on the right side of the header **only when `!isRunning`**. Disabled while dismiss request is in flight.
  - **Channel attribution**: When `showActorAttribution && checklist.actorBotSlug`, render a quiet `@slug` label in the header.
- **Status visual mapping**:
  - `completed`: `Check` (`text-success`) + muted strikethrough title
  - `skipped`: `Minus` (`text-base-content/40`) + muted strikethrough title
  - `in_progress`: `h-1.5 w-1.5 rounded-full bg-primary` (`animate-pulse` **only** when `isRunning`) + medium-weight primary text
  - `failed`: `AlertCircle` (`text-error`) + `text-error/90`
  - `pending`: hollow `h-2 w-2 rounded-full border border-base-content/30` + `text-base-content/80`

```
Expanded (active on main canvas):
┌────────────────────────────────────────────────────────────────┐
│ ▾ [✓] Checklist  2/5   @builder                            [×] │  <- [×] only when idle
├────────────────────────────────────────────────────────────────┤
│ ✓  Add Checklist schemas and migration v9                      │  (completed, strikethrough)
│ ✓  Normalize ACP plan and tool calls                           │  (completed, strikethrough)
│ ●  Wire daemon lifecycle and dismiss routes                    │  (in_progress, pulsing if running)
│ ○  Build docked ChecklistStrip component                       │  (pending)
│ ○  Run build, typecheck, and visual verification               │  (pending)
└────────────────────────────────────────────────────────────────┘
  [ Composer ...                                                 ]

Collapsed (auto-collapsed when resolved, or default in ThreadView):
┌────────────────────────────────────────────────────────────────┐
│ ▸ [✓] 5/5 · All 5 done                                     [×] │
└────────────────────────────────────────────────────────────────┘
```

---

## 6. Ordered Milestones

1. **Milestone 1 — Contracts & SQLite Storage Foundation:** Add `Checklist` schemas and pure lifecycle helpers in `packages/contracts`, widen `MessageBlockSchema`/`TurnEventSchema`/`WsEventTypeSchema`, update `finalizeInFlightBlocks`, add SQLite Migration v9 (`checklist_json` on `conversations` and `code_sessions`), and implement conflict-safe `setChecklist` + `finalizeInFlightChecklists` repository methods with unit tests.
   - *Owns:* `packages/contracts/src/checklists.ts`, `packages/contracts/src/checklists.test.ts`, `packages/contracts/src/index.ts`, `packages/contracts/src/conversations.ts`, `packages/contracts/src/code-sessions.ts`, `packages/contracts/src/providers.ts`, `packages/contracts/src/ws.ts`, `packages/contracts/src/turn-blocks.ts`, `packages/contracts/src/turn-blocks.test.ts`, `packages/storage/src/sqlite/migrations.ts`, `packages/storage/src/sqlite/schema.ts`, `packages/storage/src/repositories.ts`, `packages/storage/src/sqlite/provider.ts`, `packages/storage/src/sqlite/provider.test.ts`
   - *Exit check:* `mise exec -- pnpm --filter @singularity/contracts build && mise exec -- pnpm --filter @singularity/contracts test && mise exec -- pnpm --filter @singularity/storage build && mise exec -- pnpm --filter @singularity/storage test` passes.

2. **Milestone 2 — ACP Checklist Normalization, Suppression & Handoff Formatter** *(depends on M1; parallel with M4)*: Widen `AcpTurnEvent['plan.updated']`, build `checklist-normalizer.ts`, update `AcpSessionRuntime` to normalize native `plan` + suppress/normalize recognized raw checklist tool calls (`TodoWrite`, `update_plan`, `update_steps`, `todowrite`, `todo_write`) with per-turn deduplication, and add `formatChecklistForHandoff` to `handoff.ts`.
   - *Owns:* `packages/acp/src/events.ts`, `packages/acp/src/checklist-normalizer.ts`, `packages/acp/src/__tests__/checklist-normalizer.test.ts`, `packages/acp/src/session.ts`, `packages/acp/src/handoff.ts`, `packages/acp/src/__tests__/acp-runtime.test.ts`, `packages/acp/src/__tests__/handoff.test.ts`
   - *Exit check:* `mise exec -- pnpm --filter @singularity/acp build && mise exec -- pnpm --filter @singularity/acp test` passes.

3. **Milestone 3 — Daemon Orchestration, Boot Recovery & Dismiss REST Routes** *(depends on M1 and M2; parallel with M4)*: Wire Conversation and **Code Session** Checklist persistence, WS broadcast, auto-clear on turn start when resolved, turn-end/interrupt/fail finalization, `@bot` consult isolation in **Code Sessions**, **Session Handoff** injection, boot crash recovery in `recovery.ts`, and `DELETE .../checklist` REST routes with integration tests.
   - *Owns:* `apps/daemon/src/orchestrator.ts`, `apps/daemon/src/code/code-session-orchestrator.ts`, `apps/daemon/src/recovery.ts`, `apps/daemon/src/routes/conversations.ts`, `apps/daemon/src/routes/code-sessions.ts`, `apps/daemon/src/checklists.test.ts`
   - *Exit check:* `mise exec -- pnpm --filter @singularity/daemon build && mise exec -- pnpm --filter @singularity/daemon test` passes.

4. **Milestone 4 — Desktop Stores, `TurnTimeline` Cleanup & Docked `ChecklistStrip` UI** *(depends on M1; parallel with M2 and M3)*: Add `dismissConversationChecklist` / `dismissCodeSessionChecklist` to `DaemonClient`, handle `conversation.checklist_updated` and `code_session.checklist_updated` in stores, remove the duplicate inline `PLAN` card from `TurnTimeline`, build pure `checklist-strip.ts` helper + `ChecklistStrip.svelte` component, and dock it in `ConversationView.svelte`, `CodeSessionCanvas.svelte`, and `ThreadView.svelte`.
   - *Owns:* `apps/desktop/src/renderer/src/lib/api/client.ts`, `apps/desktop/src/renderer/src/lib/api/types.ts`, `apps/desktop/src/renderer/src/lib/api/client.test.ts`, `apps/desktop/src/renderer/src/lib/stores/conversation-events.ts`, `apps/desktop/src/renderer/src/lib/stores/conversations.svelte.ts`, `apps/desktop/src/renderer/src/lib/stores/code-session-events.ts`, `apps/desktop/src/renderer/src/lib/stores/code-sessions.svelte.ts`, `apps/desktop/src/renderer/src/lib/stores/conversation-events.test.ts`, `apps/desktop/src/renderer/src/lib/stores/code-session-events.test.ts`, `apps/desktop/src/renderer/src/lib/turn-timeline.ts`, `apps/desktop/src/renderer/src/lib/turn-timeline.test.ts`, `apps/desktop/src/renderer/src/lib/checklist-strip.ts`, `apps/desktop/src/renderer/src/lib/checklist-strip.test.ts`, `apps/desktop/src/renderer/src/lib/components/chat/TurnTimeline.svelte`, `apps/desktop/src/renderer/src/lib/components/chat/ChecklistStrip.svelte`, `apps/desktop/src/renderer/src/lib/components/chat/ConversationView.svelte`, `apps/desktop/src/renderer/src/lib/components/code/CodeSessionCanvas.svelte`, `apps/desktop/src/renderer/src/lib/components/workbench/ThreadView.svelte`
   - *Exit check:* `mise exec -- pnpm --filter @singularity/desktop typecheck && mise exec -- pnpm --filter @singularity/desktop test` passes.

5. **Milestone 5 — Full-Stack Verification & Theme Visual QA** *(depends on M3 and M4)*: Run workspace build, typecheck, and full test suite, and visually verify rendered **Checklist** states across Light and Dark themes.
   - *Owns:* Verification gate only (no new production contracts).
   - *Exit check:* All Automated Gates and Manual/Visual Checks in §7 pass with zero errors or warnings.

---

## 7. Verification ("Done When")

### Automated Gates
- `mise exec -- pnpm build`
- `mise exec -- pnpm typecheck`
- `mise exec -- pnpm test`

### Behavioral Checks (Unit / Integration)
- `(M1)` `ChecklistSchema` rejects empty `items: []`, accepts all 5 statuses (`pending`, `in_progress`, `completed`, `skipped`, `failed`), and `isChecklistResolved` returns `true` only when every item is `completed` or `skipped`.
- `(M1)` `finalizeChecklistInFlight` transitions `in_progress` → `pending` or `failed`, leaves other statuses untouched, and returns `null` when no item is `in_progress`; `finalizeInFlightBlocks` does the same for `{ kind: 'plan' }` blocks.
- `(M1)` SQLite Migration v9 upgrades a v8 DB in place; `setChecklist` persists and clears `checklist_json` on both `conversations` and `code_sessions`; subsequent `upsert()` calls do NOT clobber `checklist_json`; corrupt `checklist_json` reads back as `null`; `finalizeInFlightChecklists` only touches rows in the requested `workspaceId`.
- `(M2)` `checklist-normalizer.test.ts` verifies `TodoWrite`, `update_plan`, `update_steps`, `todowrite`, and `todo_write` inputs (including JSON-stringified `rawInput`, status aliases, explicit empty array `[]` clear, and all-blank-title `null` rejection).
- `(M2)` `acp-runtime.test.ts` proves: (a) native ACP `plan` preserves `skipped` status, (b) recognized raw checklist `tool_call` (both inline `rawInput` and streamed via `tool_call_update`) emits `plan.updated` and emits ZERO `tool.started` / `tool.output` / `tool.completed` events, and (c) identical native ACP `plan` + raw tool call in the same turn emits only one `plan.updated`.
- `(M2)` `handoff.test.ts` proves `buildHandoffContextPack` includes `formatChecklistForHandoff` when an open **Checklist** is passed and omits it when `checklist` is `null` or fully resolved.
- `(M3)` `apps/daemon/src/checklists.test.ts` proves end-to-end:
  - Secret strings in incoming **Checklist** item titles are redacted before SQLite persistence and WS broadcast.
  - Open **Checklist** survives reload and persists across a subsequent turn until updated or cleared (`steps: []`).
  - Resolved (100% `completed`/`skipped`) **Checklist** auto-clears at the start of the next turn and broadcasts `*.checklist_updated` with `null`.
  - Turn completion, interruption, and failure finalize `in_progress` items (`pending` on completion/interrupt, `failed` on failure) only when `checklist.turnId === turnId` (multi-bot Channel concurrency safety).
  - `@bot` consult inside a **Code Session** does NOT overwrite or clear `code_sessions.checklist_json` or emit `code_session.checklist_updated`.
  - `CodeSessionOrchestrator.buildCodeSessionHandoffContext` includes an open **Checklist** and omits resolved/null ones.
  - `runBootCrashRecovery` flips persisted `in_progress` **Checklist** items to `pending` on both `conversations` and `code_sessions`.
  - `DELETE /api/v1/conversations/:id/checklist` and `DELETE /api/v1/code-sessions/:id/checklist` enforce `403` for non-human actors, `404` for wrong workspace, `409` while a turn is running, and `200` + persisted `null` + WS broadcast when idle.
- `(M4)` `turn-timeline.test.ts` proves `{ kind: 'plan' }` blocks do NOT populate a work rail or inline plan section.
- `(M4)` `conversation-events.test.ts` and `code-session-events.test.ts` prove `conversation.checklist_updated` and `code_session.checklist_updated` update and clear `checklist` cleanly; `client.test.ts` proves both `DELETE .../checklist` methods.
- `(M4)` `checklist-strip.test.ts` proves: hidden when null, expanded by default on main canvas when open, collapsed by default in `compact` mode (`ThreadView`), auto-collapses when transitioning open → resolved, respects manual toggle, resets manual toggle on `resetKey` change, and hides dismiss while `isRunning === true`.

### Manual / Visual Checks
- Visually inspect `ChecklistStrip` in both `singularity-light` and `singularity-dark` (via the `browser` subagent against `dev:web`) on:
  1. **Code Session** (active expanded with mixed statuses + scrolling >6 items, auto-collapsed resolved state with idle `×` dismiss, archived state hidden, reopened state restored),
  2. **Direct Chat** & **Channel** (with `@bot` attribution and stacked cleanly above `Queued turns`),
  3. **Thread** inside the narrow `296px` `RightInspector` (starts collapsed, expands cleanly without horizontal overflow).
- Confirm zero duplicate inline `PLAN` card in `TurnTimeline` and zero raw `TodoWrite`/`update_steps` pills in the work rail.
