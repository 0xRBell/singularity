> **Archived.** This spec is implemented. The code in `packages/*` and `apps/*` is the source of truth. Do not treat this file as current unless a task explicitly asks for it.

# Chat-Linked Code Sessions Header & Popover (SIN-9)

**One-liner:** Replace the bottom `CodeSessionBotCard` stack in chat with a single consolidated header summary chip and anchored floating popover scoped to `linkedConversationId`—the daemon owns persisted unlink (`linkedConversationId = null`) and `lastTurnStatus` projection; the desktop client owns chat-contextual grouping, urgency display, and triage actions while reusing SIN-3 **Primary Pull Request** glance primitives.
**Status:** Implemented
**Depends on:** Phase 6 ([07-code-sessions.md](./07-code-sessions.md)), SIN-3 ([11-code-session-pr-bindings.md](./11-code-session-pr-bindings.md)), [ADR-0010](../../docs/adr/0010-unlink-code-session-from-conversation.md).
**References:** [GLOSSARY.md](../../GLOSSARY.md), [ADR-0001](../../docs/adr/0001-decoupled-local-daemon.md), [ADR-0003](../../docs/adr/0003-swappable-storage-and-filesystem-boundary.md), [ADR-0010](../../docs/adr/0010-unlink-code-session-from-conversation.md), [06-ui-ux-design.md](../06-ui-ux-design.md), [07-code-sessions.md](./07-code-sessions.md), [08-orchestration.md](./08-orchestration.md), [11-code-session-pr-bindings.md](./11-code-session-pr-bindings.md), Linear `SIN-9`.

This spec supersedes the Phase 6 conversation **Bot** card layout (`CodeSessionBotCard.svelte` stacked in the chat scroll area) specified in [07-code-sessions.md](./07-code-sessions.md) §5.

---

## 1. Non-Goals & Scope Fence

- Do **NOT** modify `CodeRail.svelte`, `CodeSessionPrDisclosure.svelte`, or the global Code surface inventory (`SIN-3`). Chat-linked sessions share status and **Primary Pull Request** glance helpers with the rail without altering rail behavior.
- Do **NOT** add a nested hover popover (`CodeSessionPrDisclosure`) inside the chat sessions click popover. Multi-**Pull Request** bind/pin/unbind management stays in `CodeRail` and `WorktreeInspector`.
- Do **NOT** add inline launch provenance cards in the chat message stream or add a `linked_message_id` column. Launch provenance stays in the **Bot**'s existing `TurnTimeline` tool call; all live status lives exclusively in the header chip + popover.
- Do **NOT** add an inline prompt/steer text input or inline `Approve Once` / `Deny` buttons inside the chat popover. Direct prompting and full **Approval** review remain on the Code Session canvas (`CodeSessionCanvas.svelte`) and Approvals Inbox.
- Do **NOT** add a "Re-link to chat" action or allow `PATCH /code-sessions/:id` to set a non-null `linkedConversationId` in v1.
- Do **NOT** roll up **Thread**-linked **Code Sessions** into the parent **Channel** or **Direct Chat** header. Each conversation (**Direct Chat**, **Channel**, **Thread**) is strictly scoped to its own `linkedConversationId`.
- Do **NOT** render nested Phase 7 child **Code Sessions** as popover rows; filter to root sessions (`parentCodeSessionId === null`). A quiet descendant signal on the root row is specified in [08-orchestration.md](./08-orchestration.md).
- Do **NOT** add a 4th tab to `RightInspector.svelte` or add a second full-width top bar (`06-ui-ux-design.md`).
- Do **NOT** build a standalone mobile app. Document and implement CSS responsive bottom-sheet behavior at `< 640px` so the component degrades cleanly on narrow viewports and future mobile targets.

---

## 2. Invariants & Security Boundaries

Every rule below is a hard Pass/Fail invariant:

1. **Package boundaries:** Only `packages/storage` executes SQL ([ADR-0003](../../docs/adr/0003-swappable-storage-and-filesystem-boundary.md)). `apps/daemon` never imports Electron ([ADR-0001](../../docs/adr/0001-decoupled-local-daemon.md)). `apps/desktop` mutates session links exclusively through the authenticated daemon REST API and receives live updates over WebSocket.
2. **Unlink boundary ([ADR-0010](../../docs/adr/0010-unlink-code-session-from-conversation.md)):** Unlinking from chat clears **only** `linked_conversation_id = NULL`. It MUST NOT clear `linked_bot_id`, MUST NOT stop a running turn, MUST NOT dismiss or resolve pending **Approvals**, and MUST NOT archive the **Code Session** or modify **Worktrees**.
3. **Human-only unlink mutation:** `PATCH /code-sessions/:id` with `linkedConversationId: null` requires `actor.kind === 'human'`. Non-human actors receive `403`. Setting a non-null `linkedConversationId` via `PATCH` is rejected with `400` by schema validation.
4. **Bot steering respects unlink:** `steer_code_session` in `apps/daemon/src/harness-mcp.ts` authorizes strictly via `codeSession.linkedBotId === session.botId` and MUST NOT modify or re-populate `linkedConversationId`.
5. **Single live status surface:** `ConversationView.svelte` and `ThreadView.svelte` render zero `CodeSessionBotCard` instances in the message timeline or above the composer.
6. **Workspace tenancy & conversation scoping:** Chat queries filter by `session.linkedConversationId === conversation.id` and `session.parentCodeSessionId === null`. `lastTurnStatus` queries in `packages/storage` filter strictly within the session's `workspace_id` / `code_session_id`.
7. **Zero layout shift (CLS):** The conversation header maintains its fixed `min-h-13` height whether `0` or `N` **Code Sessions** are linked; summary counts use `font-mono-tabular`; spawning, status transitions, and leave/return never auto-open the popover or shift composer height.
8. **Terminology consistency:** UI copy uses **"Unlink from chat"** (never *"Dismiss"*, *"Hide"*, or *"Delete"*) for clearing `linkedConversationId`, and **"Reference Code Session"** (never *"Link Code Session"*) for **Code Session References** in the composer (`CodeSessionRefPicker.svelte`).

---

## 3. Data & Contract Changes

No SQLite schema migration is required. `code_sessions.linked_conversation_id` is already nullable (`ON DELETE SET NULL`), and `code_messages` already indexes `(code_session_id, created_at, id)`.

### 3.1 Contracts (`packages/contracts`)

| File / Schema | Change | Exact Values / Shape |
| --- | --- | --- |
| `code-sessions.ts` — `CodeSessionLastTurnStatusSchema` `(new)` | Enum | `z.enum(['completed', 'interrupted', 'failed'])`; exported type `CodeSessionLastTurnStatus` |
| `code-sessions.ts` — `CodeSessionSummarySchema` | Extend | Add `lastTurnStatus: CodeSessionLastTurnStatusSchema.nullable().default(null)` |
| `code-sessions.ts` — `GetCodeSessionResponseSchema` | Extend | Add `lastTurnStatus: CodeSessionLastTurnStatusSchema.nullable().default(null)` |
| `code-sessions.ts` — `UpdateCodeSessionInputSchema` | Extend | Add `linkedConversationId: z.null().optional()` (only `null` is valid; any non-null string fails validation with `400`) |
| `ws.ts` — `CodeSessionUpdatedPayloadSchema` | Extend | Add `lastTurnStatus: CodeSessionLastTurnStatusSchema.nullable().optional()` |

### 3.2 Storage (`packages/storage`)

| Interface / Method | Signature | Semantics |
| --- | --- | --- |
| `CodeMessageRepository.getLatestProviderStatus` `(new)` | `(codeSessionId: string) => Promise<CodeSessionLastTurnStatus \| null>` | Selects the single newest `code_messages` row where `code_session_id = ?` and `author_kind = 'provider'` ordered by `created_at DESC, id DESC`. Returns `null` if no row exists or if that row's `status === 'streaming'`; otherwise returns `'completed' \| 'interrupted' \| 'failed'`. |
| `CodeMessageRepository.getLatestProviderStatusesByWorkspace` `(new)` | `(workspaceId: string) => Promise<Record<string, CodeSessionLastTurnStatus>>` | Single SQL query returning a map from `code_session_id` to its latest `author_kind = 'provider'` status for all sessions in `workspaceId` whose newest provider row has `status IN ('completed', 'interrupted', 'failed')`. Sessions with no provider rows or whose latest provider row is `'streaming'` are omitted from the map (mapped to `null` by callers). |

### 3.3 Daemon REST API (`apps/daemon`, control plane `43010`, Bearer auth)

| Endpoint | Request Payload / Query | Response (`2xx`) / Error Codes |
| --- | --- | --- |
| `GET /code-sessions` | existing `?status=...&projectId=...` | `{ codeSessions: CodeSessionSummary[] }` — each summary includes `lastTurnStatus` from `getLatestProviderStatusesByWorkspace`. |
| `GET /code-sessions/:id` | — | `GetCodeSessionResponse` — includes `lastTurnStatus` from `getLatestProviderStatus`. |
| `PATCH /code-sessions/:id` | existing fields plus optional `linkedConversationId: null` | `200 { codeSession, handoffTriggered }`. Clears `linkedConversationId` to `null` (preserving `linkedBotId`), persists via `codeSessions.upsert`, and broadcasts `code_session.updated`. Returns `403` if `linkedConversationId !== undefined` and `actor.kind !== 'human'`; `400` if `linkedConversationId` is a non-null value; `404` if session does not exist in workspace. Allowed when `status === 'archived'` and while a turn is `running` or `waiting_approval`. |

---

## 4. State Transitions & Edge Cases

### Lifecycle

- **Conversation Link:** `linked (linkedConversationId = convId)` --(human `PATCH { linkedConversationId: null }`)--> `unlinked (linkedConversationId = null; linkedBotId unchanged)`
- **`lastTurnStatus` projection:**
  - `null` (new session or turn `streaming`) --(`turn_completed`)--> `'completed'`
  - `null` --(`turn_failed`)--> `'failed'`
  - `null` --(`turn_interrupted` or daemon crash recovery)--> `'interrupted'`
  - `'completed' | 'failed' | 'interrupted'` --(`turn_started`)--> `null` (while `runtimeState === 'running'`)
- **Chat row urgency tier (derived on client):**
  1. `waiting_approval` (`pendingApprovalCount > 0` or `runtimeState === 'waiting_approval'`)
  2. `running` (`runtimeState === 'running'`)
  3. `failed` (`runtimeState === 'idle'` and `lastTurnStatus === 'failed'`)
  4. `interrupted` (`runtimeState === 'idle'` and `lastTurnStatus === 'interrupted'`)
  5. `idle` (`runtimeState === 'idle'` and `lastTurnStatus === 'completed' | null`)

### Edge Cases & Failure Modes

| Scenario | Expected Behavior |
| --- | --- |
| Human unlinks a **Code Session** that is already unlinked (`linkedConversationId === null`) | `200` idempotent no-op; returns current `codeSession` and broadcasts `code_session.updated`. |
| Human unlinks a **Code Session** while `running` or `waiting_approval` | Succeeds immediately (`200`) with no confirmation dialog. Live turn keeps running, writer lock is untouched, pending **Approvals** remain actionable in Approvals Inbox and `CodeRail`, and the session disappears from the chat popover. |
| Human unlinks an `archived` **Code Session** from the popover's archived footer | Succeeds (`200`); `status` stays `'archived'`; row disappears from the archived footer. |
| **Bot** calls `steer_code_session` after human unlinked the **Code Session** | Authorized via `linkedBotId`; turn starts normally; `linkedConversationId` stays `null` (does NOT re-attach to chat). |
| Non-human actor calls `PATCH /code-sessions/:id` with `linkedConversationId: null` | Rejected with `403`. |
| Caller sends `PATCH /code-sessions/:id` with `linkedConversationId: "conv_other"` | Rejected with `400` by `UpdateCodeSessionInputSchema`. |
| Last active linked **Code Session** is unlinked or archived while the popover is open | Close the popover immediately when active count drops to `0` so no orphan popover floats without its trigger chip. |
| Daemon crashes/restarts while a linked **Code Session** was `running` | `recovery.ts` marks the in-flight `code_messages` row `'interrupted'`; on hydrate `getLatestProviderStatusesByWorkspace` returns `'interrupted'`, so the chat chip surfaces an error-accent indicator instead of silently looking `idle`. |
| Turn 1 failed, then Turn 2 starts and is still `running` | `turn_started` clears `lastTurnStatus` to `null` in client state, and `getLatestProviderStatus` returns `null` while newest provider row is `'streaming'`; chip shows `running` (cobalt), not `failed`. |
| User leaves a conversation and returns later | Popover always resets to **closed** on conversation switch; header chip reflects live daemon state immediately; sessions that finished while away stay visible as `idle` until unlinked or archived. |
| Conversation has 0 messages and only `archived` linked **Code Sessions** | Header chip is hidden; `isEmptyHero` evaluates `activeLinkedSessions.length === 0` so the empty hero state is not blocked by old archived sessions. |
| `Stop` or `Unlink` REST call fails (daemon offline / 500) | Keep the popover open, stop the row spinner, and render an inline `role="alert"` error message inside the popover so the user can retry. |
| Clicking **Reference in composer** when session is already staged or 10 refs are staged | If already staged, button is disabled and shows a check indicator (idempotent; does not duplicate); if 10 **Code Session References** are already staged, button is disabled with tooltip `"Maximum 10 Code Session References per message"`. |
| Multi-session conversation with 2 active + 5 idle + 2 archived sessions | Header chip shows `2 running · 7 sessions`; popover shows **Active** (2, expanded), **Idle (5)** (collapsed by default because `attention > 0 && idle > 3`), and footer `Show 2 archived` (collapsed by default). |
| Direct Chat linked session whose `linkedBotId` differs from the **Direct Chat**'s **Bot** | Show `@slug` attribution chip for that mismatched row; omit **Bot** attribution when `linkedBotId === directChatBotId` or `linkedBotId === null`. |

---

## 5. Exact Touchpoints (Files / Tools / UI)

### Reuse / Extend (Do Not Duplicate)
- **Contracts:** `packages/contracts/src/code-sessions.ts` (`CodeSessionSummarySchema`, `GetCodeSessionResponseSchema`, `UpdateCodeSessionInputSchema`), `packages/contracts/src/ws.ts` (`CodeSessionUpdatedPayloadSchema`).
- **Storage:** `packages/storage/src/repositories.ts` (`CodeMessageRepository`), `packages/storage/src/sqlite/provider.ts` (`codeMessages` implementation).
- **Daemon:** `apps/daemon/src/code/code-session-orchestrator.ts` (`listCodeSessions`, `getCodeSession`, `updateCodeSession`, `broadcastUpdated`), `apps/daemon/src/routes/code-sessions.ts` (`PATCH /:id`), `apps/daemon/src/harness-mcp.ts` (`execSteerCodeSession` — verify unchanged behavior with tests).
- **Desktop stores & Pull Request glance helpers:** `apps/desktop/src/renderer/src/lib/pull-request-glance.ts` (`getPullRequestGlanceIconKey`, `getPullRequestGlanceColorClass`, `getPullRequestGlanceLabel`, `formatPrExtraCount`), `apps/desktop/src/renderer/src/lib/stores/code-sessions.svelte.ts`, `apps/desktop/src/renderer/src/lib/stores/code-session-events.ts`, `apps/desktop/src/renderer/src/lib/stores/approvals.svelte.ts` (`pendingForCodeSession`), `apps/desktop/src/renderer/src/lib/stores/ui.svelte.ts` (`selectCodeSession`).
- **UI primitives:** `floating-panel` / `floating-pill` surface classes, `BotAvatar.svelte`, `Badge.svelte`, `@lucide/svelte` icons already used on the Code surface. Follow [06-ui-ux-design.md](../06-ui-ux-design.md). Read [`.agents/references/svelte-5-llms.txt`](../../.agents/references/svelte-5-llms.txt) before editing Svelte components.

### Packages / Files to Modify or Create
- **`packages/contracts`:** Edit `src/code-sessions.ts`, `src/ws.ts`, `src/contracts.test.ts`.
- **`packages/storage`:** Edit `src/repositories.ts`, `src/sqlite/provider.ts`, `src/sqlite/provider.test.ts`.
- **`apps/daemon`:** Edit `src/routes/code-sessions.ts`, `src/code/code-session-orchestrator.ts`, `src/code/code-sessions.test.ts`, `src/code/harness-code-sessions.test.ts`.
- **`apps/desktop`:**
  - Add `src/renderer/src/lib/chat-code-sessions.ts` `(new)` and `src/renderer/src/lib/chat-code-sessions.test.ts` `(new)` (pure view-model projection, urgency sort, header summary formatter, grouping, and Bot attribution rules).
  - Add `src/renderer/src/lib/components/chat/ChatCodeSessionsMenu.svelte` `(new)` (header summary chip + anchored floating popover / responsive `< 640px` bottom sheet).
  - Edit `src/renderer/src/lib/stores/code-session-events.ts`, `src/renderer/src/lib/stores/code-session-events.test.ts`, `src/renderer/src/lib/stores/code-sessions.svelte.ts`.
  - Edit `src/renderer/src/lib/components/chat/ConversationView.svelte`, `src/renderer/src/lib/components/workbench/ThreadView.svelte`, `src/renderer/src/lib/components/chat/CodeSessionRefPicker.svelte`.
  - Delete `src/renderer/src/lib/components/code/CodeSessionBotCard.svelte` (and remove `projectCodeSessionBotCard` / `CodeSessionBotCardSummary` / `CodeSessionBotCardWorktree` from `code-session-events.ts` and its superseded test block from `code-session-events.test.ts`).

### Interaction Model vs. Global Code Rail (`CodeRail.svelte` / SIN-3)

| Surface | Scope | Responsibility | Pull Request Display |
| --- | --- | --- | --- |
| **Chat Header Chip + Popover** (`ChatCodeSessionsMenu.svelte`) | Contextual slice: `linkedConversationId === currentConversation.id && parentCodeSessionId === null` | At-a-glance status for **Code Sessions** spawned from this conversation; fast Open, Reference in composer, Stop, and Unlink from chat | **Primary Pull Request** glance icon, color, `#number`, `+N` extra count, plain tooltip (reusing `pull-request-glance.ts`); no nested hover popover |
| **Global Code Left Rail** (`CodeRail.svelte`) | Workspace-wide inventory across all **Projects** (human-started, **Bot**-linked, unlinked, and archived) | Full navigation, **Project** registration, new session creation, archived tree, multi-**Pull Request** hover disclosure (`CodeSessionPrDisclosure`) | **Primary Pull Request** glance + hover/focus disclosure with bind/unbind/pin |

### UI / Surface Contract (`apps/desktop`)

```text
Header (ConversationView):
  #engineering  3 Bots   [ ● 1 approval · 2 running ▾ ]              [■ Stop All] [📁 ◫]
                         ┌─────────────────────────────────────────┐
                         │ CODE SESSIONS                       4   │
                         │                                         │
                         │ ACTIVE                                  │
                         │ ● Fix auth redirect   [1 Approval] ◆#42 │
                         │   singularity/fix-auth · Waiting · @bld │
                         │   [Ref] [■] [Unlink]                    │
                         │ ● Add migration tests         ◆#45 +1   │
                         │   singularity/add-tests · Running · @qa │
                         │                                         │
                         │ ▸ Idle (2)                              │
                         │ ─────────────────────────────────────── │
                         │ ▸ Show 1 archived                       │
                         └─────────────────────────────────────────┘
```

#### Header Summary Chip (`ChatCodeSessionsMenu.svelte`)
- **Hidden** when `activeSessions.length === 0` (even if `archivedSessions.length > 0`).
- **Tone & indicator** (highest urgency across `activeSessions` wins):
  1. Any `waiting_approval`: `border-warning/30 bg-warning/12 text-warning`, solid amber dot (`bg-warning`).
  2. Else any `running`: `border-primary/25 bg-primary/10 text-primary`, pulsing cobalt dot (`bg-primary animate-pulse`).
  3. Else any `failed` or `interrupted`: `border-error/25 bg-error/10 text-error`, solid rose dot (`bg-error`).
  4. Else (all `idle`): `border-base-content/10 bg-base-200/80 text-base-content/70`, hollow neutral dot (`border border-base-content/35`).
- **Summary text rules** (`formatChatCodeSessionsChipLabel`, deterministic):
  - Collect non-zero attention segments in priority order:
    - `waitingApprovalsTotal > 0` → `${waitingApprovalsTotal} approval${waitingApprovalsTotal === 1 ? '' : 's'}` (sum of pending approvals across active linked sessions; if a session has `runtimeState === 'waiting_approval'` with count `0` before hydration, count at least `1`)
    - `runningCount > 0` → `${runningCount} running`
    - `errorCount > 0` (idle sessions with `failed` or `interrupted`) → `${errorCount} failed` (if all are `interrupted` and 0 `failed`, `${errorCount} interrupted`)
  - If attention segments are non-empty: join up to the first 2 segments with ` · `. If `idleCount > 0` and only 1 attention segment is present, append ` · ${activeSessions.length} sessions`; if 2+ attention segments are present and `activeSessions.length > attentionSessionCount`, append ` (+${idleCount})`.
  - If no attention segments (all `idle`): `${activeSessions.length} Code Session${activeSessions.length === 1 ? '' : 's'}`.
  - Compact `thread` variant (`ThreadView.svelte`): shows status dot + concise count (`${activeSessions.length}` when all idle, `${waitingApprovalsTotal}` in warning tone when approvals wait, `${runningCount}` in primary tone when running, `${errorCount}` in error tone when failed/interrupted), with the full `formatChatCodeSessionsChipLabel` string in `title` and `aria-label`.
- Clicking the chip always toggles the popover (including when `activeSessions.length === 1`).

#### Anchored Floating Popover
- **Desktop `header` variant**: `w-[360px]`, `max-h-[min(420px,65vh)]`, `floating-panel rounded-2xl border border-base-content/10 bg-base-200/95 backdrop-blur-md`, anchored below the chip and viewport-clamped (`left`/`top` computed from trigger `getBoundingClientRect()`, clamped within `8px` viewport margin).
- **Narrow `thread` variant** (`RightInspector` is `296–336px`): anchored below the **Thread** header chip, clamped to viewport with `w-[min(304px,calc(100vw-16px))]` so it never clips inside `RightInspector`.
- **Responsive `< 640px` (mobile / narrow viewport)**: header chip maintains `min-h-[44px] min-w-[44px]` touch target; open popover renders as a fixed bottom sheet (`inset-x-0 bottom-0 rounded-t-2xl max-h-[70dvh]`) over a subtle backdrop scrim (`bg-black/35`), with `min-h-[44px]` action buttons and always-visible row actions (`@media (pointer: coarse)`). Never blocks the composer when closed.
- **Grouping & ordering**:
  - Sort `activeSessions` by urgency (`waiting_approval` → `running` → `failed` → `interrupted` → `idle`), then `updatedAt DESC`, then `id`.
  - When both attention sessions (`attentionGroup.length > 0`) and calm idle sessions (`idleGroup.length > 0`) exist: render **Active** section and collapsible **Idle (N)** section. Default **Idle** to collapsed iff `attentionGroup.length > 0 && idleGroup.length > 3`; user toggle overrides until conversation switches.
  - When only attention sessions or only idle sessions exist: render a flat sorted list with no redundant subheader.
  - If `archivedSessions.length > 0`: render a subtle border-top footer toggle (`Show N archived` / `Hide N archived`), collapsed by default, listing archived linked sessions sorted by `updatedAt DESC` with **Open** and **Unlink from chat** actions (no **Stop** button).
- **Row anatomy**:
  - **Line 1**: status dot + truncated `session.title` + right-aligned pending **Approval** warning badge (if `> 0`, clicking navigates to the session) + **Primary Pull Request** glance icon, color, `#number`, and `+N` extra count (reusing `pull-request-glance.ts`, plain `title` tooltip, no nested hover popover).
  - **Line 2**: primary **Worktree** branch (`font-mono-tabular`, fallback to **Project** name or `'HEAD'`, plus `+N` if `mounts.length > 1`) + non-idle status label (`Waiting Approval`, `Running`, `Failed`, `Interrupted`) + **Bot** attribution (`BotAvatar size="xs" showStatusBadge={false}` + `@slug`) shown in **Channels** and **Channel Threads** (omitted in **Direct Chats** unless `linkedBotId && linkedBotId !== directChatBotId`).
  - **Row actions** (visible on row hover / `focus-within`, always visible on coarse pointers):
    - **Reference in composer** (stages `session.id` into `referencedCodeSessionIds`; disabled with check icon if already staged, or disabled at max 10).
    - **Stop** (shown only while `running` or `waiting_approval`; calls `codeSessionsStore.stopSession(session.id)`).
    - **Unlink from chat** (calls `codeSessionsStore.unlinkFromConversation(session.id)` immediately with no modal).
  - **Row click**: selects the **Code Session** on the Code surface (`uiStore.selectCodeSession(session.id, projectId)` + `codeSessionsStore.openSession(session.id)`) and closes the popover.
- **Accessibility & Error States**:
  - Trigger button has `aria-haspopup="dialog"`, `aria-expanded={open}`, and descriptive `aria-label`.
  - Popover has `role="dialog"` and `aria-label="Linked Code Sessions"`.
  - `Escape` closes the popover and restores focus to the trigger button; clicking outside closes the popover.
  - Inline `role="alert"` error banner inside the popover if `Stop` or `Unlink` fails; popover stays open for retry.
  - Switching conversations resets `open`, `showArchived`, `idleExpandedOverride`, and `actionError`.

---

## 6. Ordered Milestones

Shared contracts and storage land first (M1), enabling daemon (M2) and desktop UI (M3) to execute in parallel with strictly disjoint write scopes.

1. **Milestone 1 — Contracts & Storage Last-Turn Status Projection:** Add `CodeSessionLastTurnStatusSchema`, extend `CodeSessionSummarySchema` / `GetCodeSessionResponseSchema` / `CodeSessionUpdatedPayloadSchema` with `lastTurnStatus`, extend `UpdateCodeSessionInputSchema` with `linkedConversationId: z.null().optional()`, and add `getLatestProviderStatus` + `getLatestProviderStatusesByWorkspace` to `CodeMessageRepository` and SQLite provider.
   - *Owns:* `packages/contracts/src/**`, `packages/storage/src/**`
   - *Exit check:* Contract tests verify `linkedConversationId: null` accepted and non-null rejected, plus `lastTurnStatus` defaults; storage tests verify latest provider status per session across empty, `streaming` → `null`, `completed`, `failed`, and `interrupted` histories.

2. **Milestone 2 — Daemon Persisted Unlink & `lastTurnStatus` Hydration** *(depends on M1; parallel with M3)*: Enforce human-only unlink on `PATCH /code-sessions/:id`, clear `linkedConversationId` while preserving `linkedBotId` and active turns in `updateCodeSession`, hydrate `lastTurnStatus` in `listCodeSessions` / `getCodeSession` / `broadcastUpdated`, and add harness tests proving `steer_code_session` works after unlink without re-linking.
   - *Owns:* `apps/daemon/src/**`
   - *Exit check:* Daemon integration tests verify human unlink (active, running, archived, idempotent), non-human `403`, non-null `400`, post-unlink Bot steering preserving `linkedConversationId === null`, and `lastTurnStatus` on list/get/WS updates.

3. **Milestone 3 — Chat Header Chip, Anchored Popover, Thread Support & Cleanup** *(depends on M1; parallel with M2)*: Build `chat-code-sessions.ts` view-model helper and `ChatCodeSessionsMenu.svelte`, wire `lastTurnStatus` WS transitions and `unlinkFromConversation` in stores, replace the bottom `CodeSessionBotCard` stack in `ConversationView.svelte`, mount the compact chip in `ThreadView.svelte`, rename `CodeSessionRefPicker.svelte` copy to `"Reference Code Session"`, and remove `CodeSessionBotCard.svelte`.
   - *Owns:* `apps/desktop/src/**`
   - *Exit check:* Desktop unit/store tests pass for `chat-code-sessions.ts` and `code-session-events.ts`; Light and Dark visual verification confirms header chip, popover states, Channel vs. Direct Chat attribution, ThreadView narrow pane, and zero bottom card stack against [06-ui-ux-design.md](../06-ui-ux-design.md).

---

## 7. Verification ("Done When")

### Automated Gates
- `mise exec -- pnpm build`
- `mise exec -- pnpm typecheck`
- `mise exec -- pnpm test`

### Behavioral Checks (Unit / Integration)
- `(M1)` `UpdateCodeSessionInputSchema` accepts `{ linkedConversationId: null }` and rejects `{ linkedConversationId: 'conv_1' }`.
- `(M1)` `CodeSessionSummarySchema` and `GetCodeSessionResponseSchema` default `lastTurnStatus` to `null` and accept `'completed' | 'interrupted' | 'failed'`.
- `(M1)` `codeMessages.getLatestProviderStatus` and `getLatestProviderStatusesByWorkspace` ignore `human`/`bot`/`bot_reply` messages, return `null` when the newest provider message is `'streaming'` (even if an earlier turn `'failed'`), and return `'completed' | 'interrupted' | 'failed'` for terminal provider turns.
- `(M2)` `PATCH /code-sessions/:id` with `{ linkedConversationId: null }` from a human clears `linkedConversationId` in SQLite, preserves `linkedBotId`, leaves a running turn active, works on `archived` sessions, is idempotent if already `null`, and broadcasts `code_session.updated` with `linkedConversationId: null` and `lastTurnStatus`.
- `(M2)` `PATCH /code-sessions/:id` with `{ linkedConversationId: null }` from a non-human actor returns `403`; non-null `linkedConversationId` returns `400`.
- `(M2)` After human unlink, `steer_code_session` by the owning **Bot** (`linkedBotId`) succeeds and leaves `linkedConversationId === null`.
- `(M2)` `GET /code-sessions` and `GET /code-sessions/:id` return `lastTurnStatus` accurately after turn completion, failure, interruption, crash recovery (`recovery.ts`), and while a new turn is streaming (`null`).
- `(M3)` `code-session-events.ts` updates `lastTurnStatus` to `null` on `code_session.turn_started`, `'completed'` on `code_session.turn_completed`, `'interrupted'` on `code_session.turn_interrupted`, `'failed'` on `code_session.turn_failed`, and preserves `linkedConversationId: null` on `code_session.updated`.
- `(M3)` `chat-code-sessions.ts` hides the chip at `0` active sessions (including archived-only), filters out child sessions (`parentCodeSessionId !== null`), escalates tone `warn > accent > err > neutral`, formats urgency labels deterministically, sorts `waiting_approval → running → failed → interrupted → idle` then `updatedAt DESC`, auto-collapses **Idle** iff `attention.length > 0 && idle.length > 3`, and enables **Bot** attribution in **Channels** / **Channel Threads** (and mismatched **Direct Chat** links) while omitting it in matching **Direct Chats**.
- `(M3)` `CodeSessionBotCard.svelte` is removed; `ConversationView.svelte` renders no linked session cards in the message scroll area and evaluates `isEmptyHero` against active linked sessions only; `CodeSessionRefPicker.svelte` uses `"Reference Code Session"` copy.

### Manual / Visual Checks
- Visually verify in **both Light and Dark themes** (`singularity-light` and `singularity-dark`) via the `browser` subagent against [06-ui-ux-design.md](../06-ui-ux-design.md):
  - **Direct Chat** with 1 active session and with 5+ mixed sessions (`waiting_approval`, `running`, `failed`, `> 3 idle`, plus `archived` footer) — confirm composer and message scroll have zero bottom card stack and zero header CLS.
  - **Channel** with sessions owned by multiple **Bots** — confirm `@slug` + avatar attribution renders cleanly without crowding **Primary Pull Request** glance badges or hover actions.
  - **Thread** inside `RightInspector` — confirm compact header chip and popover fit cleanly within the `296–336px` pane without horizontal clipping.
  - **Keyboard & error states** — confirm `Esc` closes the popover and restores focus to the trigger chip, **Reference in composer** stages the chip into the composer, **Unlink** removes the row immediately while keeping the session visible in `CodeRail`, and a simulated failed action displays an inline retryable alert without closing the popover.
  - **Narrow viewport (`< 640px`)** — confirm bottom-sheet presentation and `>= 44px` touch targets without obstructing the composer when dismissed.
