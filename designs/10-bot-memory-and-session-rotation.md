# Bot Memory Lifecycle, Session Rotation & Memory Gardening

**One-liner:** Singularity owns **Bot** context-rot prevention—ephemeral **Routine** **Sessions**, manual and automatic **Session Rotation** with fail-open memory distillation, overwrite-first tiered memory with weekly sandboxed **Memory Gardening**, and membership-scoped Warm search MCP tools—while underlying **Provider Profiles** execute bounded, fresh context windows.
**Status:** Implemented
**Depends on:** Phases 1–5 (`packages/contracts`, `packages/storage`, `packages/acp`, `apps/daemon`, `apps/desktop`). Independent of [`09-attachments.md`](./09-attachments.md).
**References:** [GLOSSARY.md](../GLOSSARY.md), [ADR-0001](../docs/adr/0001-decoupled-local-daemon.md), [ADR-0002](../docs/adr/0002-acp-first-provider-architecture.md), [ADR-0003](../docs/adr/0003-swappable-storage-and-filesystem-boundary.md), [ADR-0018](../docs/adr/0018-bot-memory-lifecycle-and-session-rotation.md), [ui-principles.md](./ui-principles.md).

---

## 1. Non-Goals & Scope Fence

- Do **NOT** add vector databases, embeddings, or external RAG services (Warm search uses existing SQLite FTS5 `messages_fts` + filesystem scan over `memory/` and `shared/`).
- Do **NOT** apply **Session Rotation** or **Memory Gardening** to task-scoped **Agents** (`apps/daemon/src/code/*`)—**Agents** are already task-scoped fresh-context workers.
- Do **NOT** hardcode fixed required filenames (`PRIORITIES.md`, `DECISIONS.md`, `PREFERENCES.md`) inside `bots/<slug>/memory/`; keep `MEMORY.md` as the single capped Hot index with recommended sections and freeform Warm topic files (`memory/<topic>.md`).
- Do **NOT** allow **Memory Gardening** or distillation turns to read or write `bots/<slug>/private/`, `shared/`, `services/`, peer **Bot** homes, shell commands, or external **MCP Servers**.
- Do **NOT** permanently delete pruned memory items during **Memory Gardening**—always move pruned/completed notes into Cold `bots/<slug>/memory/archive/`.
- Do **NOT** alter ACP provider-native compaction handling (`packages/acp/src/compaction.ts`, manual `/compact`, auto-continue); **Session Rotation** complements provider compaction rather than replacing it.
- Do **NOT** expose other **Bots'** **Direct Chats** or unjoined **Channels** via `search_conversations`.
- Do **NOT** import `better-sqlite3` outside `packages/storage` (ADR-0003) or Electron inside `apps/daemon` (ADR-0001).

---

## 2. Invariants & Security Boundaries

Every rule below is a hard Pass/Fail invariant:

1. **Workspace tenancy & storage boundary:** All new persistence columns/tables carry `workspace_id` scoping and live strictly behind `packages/storage` Repository interfaces (ADR-0003). Memory files remain transparent Markdown on the **Workspace** filesystem under `bots/<slug>/memory/` with Cold archives under `bots/<slug>/memory/archive/`.
2. **Tiered memory caps & Cold exclusion:**
   - **Hot tier (`MEMORY.md`):** Auto-injected into Dynamic Context on **Session** spawn, hard-capped at **6,000 chars** (`MAX_MEMORY_INDEX_CHARS = 6_000`, read cap `24 * 1024` bytes).
   - **Warm index (`memoryFiles`):** Sorted list of up to **30** active relative file paths in `bots/<slug>/memory/` (`MAX_MEMORY_INDEX_FILES = 30`).
   - **Cold exclusion:** Files under `memory/archive/**` and files matching `/^handoff-.*\.md$/i` MUST be excluded from `memoryFiles` and never auto-loaded into Dynamic Context.
   - **Budget-pressure hint:** When `MEMORY.md` exceeds **80%** of `MAX_MEMORY_INDEX_CHARS` (> 4,800 chars) OR active topic files exceed **30**, Dynamic Context MUST include a concise budget-pressure notice reminding the **Bot** to consolidate/prune.
3. **Ephemeral Routine isolation:** A **Routine** with `target.sessionMode === 'fresh'` (the default for new **Routines**) MUST execute in a fresh ephemeral ACP **Session** that is closed immediately upon turn completion and MUST NOT overwrite or mutate the destination conversation's `SessionPointer` (`direct_chat`, `channel`, or `run_log`).
4. **Distillation & Gardening sandbox:** Both silent distillation turns and **Memory Gardening** runs MUST execute in ephemeral **Sessions** with unattended permissions restricted **exclusively** to `workspace_browse`, `read_text_file`, and `write_text_file` targeting paths strictly inside `bots/<slug>/memory/` (verified via `realpath` prefix containment). Any shell call, external MCP tool, or path outside `bots/<slug>/memory/` (including `bots/<slug>/private/` and `shared/`) MUST be denied automatically without prompting the human.
5. **Fail-open rotation:** A failed, timed-out (default **60 s** distillation timeout), or cancelled distillation turn MUST NEVER block a human turn or prevent **Session Rotation**. Singularity archives the pre-rotation transcript to `bots/<slug>/memory/archive/`, rotates to a fresh **Session**, injects the bounded **Session Handoff** tail, and records a non-fatal notice on the rotation block.
6. **Zero-turn skip guard:** Automatic and manual distillation MUST be skipped (zero LLM turns spent) when `turnsSinceRotation < 4` (configurable min threshold, default `4`), performing a clean **Session** reset directly.
7. **Warm search ACLs:**
   - `search_conversations` MUST filter SQLite FTS5 (`messages_fts`) results to `workspace_id = ?` AND `conversation_id IN (<conversations where calling Bot is a member>)`. It MUST NEVER return messages from another **Bot**'s **Direct Chat** or an unjoined **Channel**/**Thread**.
   - `search_memory` MUST search only within the calling **Bot**'s `bots/<slug>/memory/` (including `archive/` only when `includeArchive: true`) and `shared/`, validating every resolved path with `realpath` containment and rejecting symlinks escaping the allowed roots. It MUST NEVER search `private/`, `~/.singularity/`, or peer **Bot** homes.
8. **Per-Bot concurrency safety:** **Session Rotation**, distillation, and **Memory Gardening** for a given `(workspaceId, botId)` MUST serialize with active turns on that target so a gardening or distillation run never races a concurrent write to `MEMORY.md` or corrupts a streaming turn.

---

## 3. Data & Contract Changes

### 3.1 SQLite Migration (`version: 14` in `packages/storage/src/sqlite/migrations.ts`)

| Table | Column | SQLite Type / Values | Default / Nullability / Notes |
| --- | --- | --- | --- |
| `sessions` *(altered)* | `turn_count` | `INTEGER NOT NULL` | Default `0`; incremented on each completed **Bot** turn in this **Session**, reset to `0` on **Session Rotation** |
| `sessions` *(altered)* | `rotated_at` | `TEXT` | Nullable ISO-8601 UTC timestamp of the last **Session Rotation** |
| `sessions` *(altered)* | `last_rotated_message_id` | `TEXT` | Nullable message ID boundary so the next distillation only reads messages created after the previous rotation |
| `bots` *(altered)* | `memory_settings_json` | `TEXT NOT NULL` | Default `'{}'`; JSON-serialized `BotMemorySettings` (rotation overrides + gardening schedule) |
| `bots` *(altered)* | `last_gardened_at` | `TEXT` | Nullable ISO-8601 UTC timestamp of last completed **Memory Gardening** run |
| `bots` *(altered)* | `last_garden_summary` | `TEXT` | Nullable short summary (<= 500 chars) of last **Memory Gardening** outcome |
| `memory_garden_runs` `(new)` | `id` | `TEXT PRIMARY KEY` | `mg_<uuid>` |
| `memory_garden_runs` | `workspace_id` | `TEXT NOT NULL` | FK `workspaces(id) ON DELETE CASCADE` |
| `memory_garden_runs` | `bot_id` | `TEXT NOT NULL` | FK `bots(id) ON DELETE CASCADE` |
| `memory_garden_runs` | `trigger` | `TEXT NOT NULL` | `'scheduled' \| 'manual'` |
| `memory_garden_runs` | `status` | `TEXT NOT NULL` | `'running' \| 'completed' \| 'failed' \| 'skipped'` |
| `memory_garden_runs` | `summary` | `TEXT NOT NULL` | Default `''` |
| `memory_garden_runs` | `files_updated` | `INTEGER NOT NULL` | Default `0` |
| `memory_garden_runs` | `files_archived` | `INTEGER NOT NULL` | Default `0` |
| `memory_garden_runs` | `contradictions_flagged` | `INTEGER NOT NULL` | Default `0` |
| `memory_garden_runs` | `error` | `TEXT` | Nullable error string |
| `memory_garden_runs` | `started_at` | `TEXT NOT NULL` | ISO-8601 UTC |
| `memory_garden_runs` | `finished_at` | `TEXT` | Nullable ISO-8601 UTC |

**Index:** `CREATE INDEX IF NOT EXISTS idx_memory_garden_runs_bot_started ON memory_garden_runs(workspace_id, bot_id, started_at DESC);`

### 3.2 Shared Contracts (`packages/contracts/src/`)

| File / Schema | Field / Signature | Type / Values | Default / Nullability / Notes |
| --- | --- | --- | --- |
| `common.ts` → `SessionRotationPolicySchema` `(new)` | `idleRotateHours` | `number \| null` (int, `1..720`) | Default `24` (applies to `direct_chat` and `channel`; ignored for `thread`) |
| `common.ts` → `SessionRotationPolicySchema` | `maxTurnsPerSession` | `number \| null` (int, `5..500`) | Default `40` (applies to `direct_chat`, `channel`, and `thread`) |
| `common.ts` → `SessionRotationPolicySchema` | `distillMinTurns` | `number` (int, `1..50`) | Default `4`; skip LLM distillation if `turnCount < distillMinTurns` |
| `common.ts` → `SessionRotationPolicySchema` | `handoffTailMessages` | `number` (int, `0..20`) | Default `6` (max 6,000 chars) injected into the fresh **Session** after rotation |
| `common.ts` → `WorkspaceSettingsSchema` | `sessionRotation` | `SessionRotationPolicySchema` | Prefault `{}` (workspace-wide defaults) |
| `bots.ts` → `MemoryGardeningPolicySchema` `(new)` | `enabled` | `boolean` | Default `true` |
| `bots.ts` → `MemoryGardeningPolicySchema` | `cron` | `string` | Default `'0 3 * * 0'` (Sunday 03:00 local time) |
| `bots.ts` → `MemoryGardeningPolicySchema` | `notifyOnContradictions` | `boolean` | Default `true` (posts to **Bot**'s **Direct Chat** only when contradictions need human input) |
| `bots.ts` → `BotMemorySettingsSchema` `(new)` | `rotationOverride` | `SessionRotationPolicySchema.partial().nullable()` | Default `null` (inherits **Workspace** defaults) |
| `bots.ts` → `BotMemorySettingsSchema` | `gardening` | `MemoryGardeningPolicySchema` | Prefault `{}` |
| `bots.ts` → `BotSchema` / `CreateBotInputSchema` / `UpdateBotInputSchema` | `memorySettings`, `lastGardenedAt`, `lastGardenSummary` | `BotMemorySettings`, `string \| null`, `string \| null` | Prefault `{}` / `null` / `null` |
| `providers.ts` → `SessionPointerSchema` | `turnCount`, `rotatedAt`, `lastRotatedMessageId` | `number`, `string \| null`, `string \| null` | Default `0`, `null`, `null` |
| `automation.ts` → `RoutineTargetSchema` (`kind: 'bot'`) | `sessionMode` | `'fresh' \| 'reuse'` | Default `'fresh'` for new **Routines** (existing stored rows without the field deserialize to `'fresh'` via Zod default) |
| `automation.ts` → `RoutineTargetSchema` (`kind: 'bot'`) | `recentContextMessages` | `number` (int, `0..12`) | Default `3` for `direct_chat`/`channel`, `0` for `run_log` (capped at 3,000 chars) |
| `conversations.ts` → `MessageBlockSchema` | `kind: 'session_rotation'` `(new)` | `{ kind: 'session_rotation', botId: string, botSlug: string, reason: 'manual' \| 'idle_age' \| 'turn_limit', distilled: boolean, distillationSkippedReason?: 'below_min_turns' \| 'failed' \| 'timeout', archivePath?: string }` | Rendered as a subtle inline timeline divider |
| `ws.ts` → WS event union | `session.rotated`, `bot.memory_gardened` `(new)` | Structured payloads with `conversationId`/`botId`, `reason`, `distilled`, `summary` | Broadcast to workspace clients |

### 3.3 HTTP API Endpoints (`apps/daemon/src/routes/`)

| Endpoint | Request Body / Query | Response | Notes |
| --- | --- | --- | --- |
| `POST /conversations/:id/rotate-session` `(new)` | `{ botId?: string, skipDistillation?: boolean }` | `{ rotated: Array<{ botId, botSlug, distilled, skippedReason?, archivePath? }> }` | In a **Direct Chat**, rotates that **Bot**. In a **Channel**/**Thread**, rotates all member **Bots** with an active/parked session (or only `botId` if supplied). |
| `GET /bots/:id/memory` `(new)` | Query `includeArchive?: boolean` | `{ indexPath, indexContent, indexChars, indexMaxChars, activeFiles, activeFilesCap, archiveFiles, budgetPressure, memorySettings, lastGardenedAt, lastGardenSummary, recentRuns }` | Returns **Bot** memory metadata & `MEMORY.md` contents (never returns `private/`). |
| `GET /bots/:id/memory/file` `(new)` | Query `path: string` (relative to `memory/`) | `{ path, content, byteSize, updatedAt }` | Strict `realpath` containment inside `bots/<slug>/memory/`. `403` on traversal. |
| `PUT /bots/:id/memory/file` `(new)` | `{ path: string, content: string }` | `{ path, byteSize, updatedAt }` | Writes UTF-8 file inside `bots/<slug>/memory/`; max 256 KB. |
| `DELETE /bots/:id/memory/file` `(new)` | Query `path: string` | `{ ok: true, archivedPath?: string }` | Deletes file or moves to `archive/` if `archive=true`. |
| `POST /bots/:id/memory/garden` `(new)` | `{}` | `{ run: MemoryGardenRun }` | Triggers an immediate manual **Memory Gardening** pass (returns `409` if already running for this **Bot**). |

### 3.4 Harness MCP Tools (`apps/daemon/src/harness-mcp.ts`)

| Tool Name | Input Schema | Output | Explicit Omissions |
| --- | --- | --- | --- |
| `search_memory` `(new)` | `{ query: string, scope?: 'bot' \| 'shared' \| 'all', includeArchive?: boolean, limit?: number (1..20, default 8) }` | `{ hits: Array<{ path, scope: 'bot' \| 'archive' \| 'shared', lineNumber, snippet }> }` | Never searches `private/`, `~/.singularity/`, peer **Bot** homes, or files > 512 KB. |
| `search_conversations` `(new)` | `{ query: string, conversationId?: string, limit?: number (1..20, default 8) }` | `{ hits: Array<{ messageId, conversationId, conversationTitle, conversationKind, actorLabel, createdAt, snippet }> }` | Never returns messages from conversations the calling **Bot** is not a member of; omits raw tool-call blocks. |

---

## 4. State Transitions & Edge Cases

### Session Rotation Lifecycle
`[Active / Parked Session]` --(`manual /reset` OR `wake with idle > idleRotateHours` OR `turnCount >= maxTurnsPerSession`)--> `[Rotating]`
`[Rotating]` --(`turnCount >= distillMinTurns`)--> `[Distilling (ephemeral, memory-only sandbox, 60s timeout)]`
`[Distilling]` --(`completed` OR `failed/timeout (fail-open)`)--> `[Archive transcript to memory/archive/ + Evict ACP handle + Reset turnCount=0 + Spawn Fresh Session with MEMORY.md + bounded tail]`

### Edge Cases & Failure Modes

| Scenario | Expected Behavior |
| --- | --- |
| **Distillation fails or times out (> 60 s)** | Kill ephemeral distillation handle, log warning, archive transcript to `memory/archive/handoff-<convId>-<ts>.md`, rotate to fresh **Session** with deterministic **Session Handoff** tail, emit `session_rotation` block with `distilled: false, distillationSkippedReason: 'failed' \| 'timeout'`. Human's turn proceeds unblocked. |
| **Manual rotation while Bot turn is streaming** | Return `409 Conflict` (`"Bot is currently mid-turn; wait for completion or cancel before rotating"`). Never evict a busy session out from under an active stream. |
| **Manual rotation when `turnCount < distillMinTurns` (e.g., 2 turns)** | Skip LLM distillation (`distilled: false, distillationSkippedReason: 'below_min_turns'`), evict ACP session, clear `acpSessionId`, reset `turnCount = 0`, emit `session_rotation` block. |
| **Multi-Bot Channel automatic rotation** | Evaluated independently per `(botId, channelId)` on that **Bot**'s next wake; rotating `@botA` never evicts or resets `@botB`'s session. |
| **Memory Gardening overlaps an active chat turn or manual garden click** | Manual `POST /bots/:id/memory/garden` returns `409` if a run is already `running` for that **Bot**. Scheduled gardening defers by 60 s (up to 5 retries) if the **Bot** currently has an active streaming turn, then skips until next schedule if still busy. |
| **Daemon asleep during scheduled Sunday 03:00 gardening** | On daemon startup (and hourly check), if `gardening.enabled === true` and `lastGardenedAt` is older than the most recent scheduled cron occurrence (or `null` and **Bot** has >= 1 file in `memory/`), enqueue a catch-up gardening run staggered by 15 s per **Bot**. |
| **Bot has no files in `memory/` when gardening fires** | Short-circuit with zero LLM turns, record run status `'skipped'` (`"No memory files to garden"`), update `lastGardenedAt`. |
| **Gardening finds contradictions in `memory/`** | Gardener leaves a concise `## Open Contradictions` note or does not silently guess; if `notifyOnContradictions === true`, Singularity posts one concise message to the **Bot**'s **Direct Chat** listing the conflicting facts and asking the human which rule wins. |
| **Corrupted / oversized `MEMORY.md` (> 6,000 chars) or symlink escape** | Truncate injected Hot content at 6,000 chars with budget-pressure notice; ignore symlinks resolving outside `bots/<slug>/memory/`. |
| **Existing Routine without `sessionMode` field** | Zod default resolves to `'fresh'`; `recentContextMessages` defaults to `3` for `direct_chat`/`channel` and `0` for `run_log`. |

---

## 5. Exact Touchpoints (Files / Tools / UI)

- **Reuse / extend:**
  - `packages/acp/src/handoff.ts` (`buildHandoffContextPack`, `formatArchivedTranscript`) — reuse for post-rotation tail injection and Cold archival to `bots/<slug>/memory/archive/`.
  - `packages/acp/src/session-pool.ts` (`SessionPool.evict`, `SessionPool.acquire`) — reuse for evicting rotated handles; add ephemeral one-shot spawn helper without inserting into the persistent pool.
  - `packages/storage/src/sqlite/provider.ts` (`messages_fts` search query) — extend `MessageRepository.search` with an optional `conversationIds?: string[]` filter instead of writing a second FTS query.
  - `apps/daemon/src/automation/cron.ts` (`nextCronDate` / cron parser) — reuse for **Memory Gardening** scheduling and missed-run catch-up.
  - `apps/daemon/src/approval-gate.ts` — reuse scoped allowlist/deny evaluation for the memory-only distillation/gardening sandbox.
- **Packages / files:**
  - `packages/contracts/src/`: `common.ts`, `bots.ts`, `providers.ts`, `automation.ts`, `conversations.ts`, `ws.ts`, `index.ts`.
  - `packages/storage/src/`: `sqlite/migrations.ts` (v14), `repositories.ts` (add `MemoryGardenRunRepository`, extend `SessionRepository` & `MessageRepository.search`), `sqlite/provider.ts`.
  - `packages/acp/src/`: `handoff.ts` (support custom archive path + compact rotation tail).
  - `apps/daemon/src/`:
    - `system-prompt.ts` (update Hot memory instructions to enforce **overwrite-in-place**, `MEMORY.md` recommended structure, and budget-pressure warning).
    - `orchestrator.ts` (update `MAX_MEMORY_INDEX_CHARS = 6_000`, `MAX_MEMORY_INDEX_FILES = 30`, exclude `archive/` from `walk`, implement `shouldRotateSession`, `rotateConversationSession`, silent distillation runner, ephemeral `sessionMode: 'fresh'` execution path in `triggerRoutineBotTurn`).
    - `automation/memory-gardener.ts` `(new)` (scheduler hook, catch-up logic, sandboxed ephemeral gardening runner, contradiction notification to **Direct Chat**).
    - `automation/routine-engine.ts` (pass `sessionMode` and `recentContextMessages` through to `triggerRoutineBotTurn`).
    - `harness-mcp.ts` & `harness-control-plane.ts` (register `search_memory` and `search_conversations` with strict ACLs).
    - `routes/conversations.ts` (`POST /conversations/:id/rotate-session`), `routes/bots.ts` (`GET/PUT/DELETE /bots/:id/memory*`, `POST /bots/:id/memory/garden`).
    - `server.ts` (wire `MemoryGardener` lifecycle on startup/shutdown).
  - `apps/desktop/src/renderer/src/lib/`:
    - API client + WS store handlers for `session.rotated` and `bot.memory_gardened`.
    - `components/chat/ConversationView.svelte` & `DirectChatView.svelte` (header **"Compact & Fresh Session"** action + `/reset` composer shortcut).
    - `components/chat/TimelineEntry.svelte` (render `session_rotation` block as a crisp hairline inline divider).
    - `components/workbench/BotMemoryPanel.svelte` `(new)` wired into Bot Settings (`SettingsView.svelte` / `RightInspector.svelte`) — shows `MEMORY.md` budget meter, inline editor for `MEMORY.md` & topic files, read-only `archive/` browser, **Memory Gardening** toggle/cron + last-run status + **"Garden Now"** button.
    - `components/automation/RoutineModal.svelte` (`Session Mode` selector + `Recent Context Messages` input).
- **UI craft reference:** Follow [`designs/ui-principles.md`](./ui-principles.md) (crisp neutral surfaces in Light & Dark themes, hairline borders, daisyUI v5 + Tailwind v4, pure Svelte 5 runes).

---

## 6. Ordered Milestones

1. **Milestone 1 — Contracts, SQLite v14 & Storage Repositories:** Add Zod schemas (`SessionRotationPolicySchema`, `BotMemorySettingsSchema`, `MemoryGardeningPolicySchema`, `session_rotation` block, `RoutineTarget.sessionMode`, WS events), SQLite migration v14, `MemoryGardenRunRepository`, `SessionPointer` turn-count/rotation fields, and `conversationIds` ACL filter on `MessageRepository.search`.
   - *Owns:* `packages/contracts/src/*`, `packages/storage/src/*`
   - *Exit check:* `mise exec -- pnpm --filter @singularity/contracts --filter @singularity/storage test` passes covering migration v14, schema defaults, and membership-filtered FTS5 search.

2. **Milestone 2 — Tiered Hot/Warm/Cold Prompt Hygiene & Warm Search MCP Tools** *(depends on M1; parallel with M3)*: Update `system-prompt.ts` (overwrite-in-place rules, recommended `MEMORY.md` sections, 80% budget-pressure hint), update `buildBotMemoryContext` (`6_000` chars / `30` files / exclude `archive/`), and register `search_memory` + `search_conversations` in `harness-mcp.ts` / `harness-control-plane.ts`.
   - *Owns:* `apps/daemon/src/system-prompt.ts`, `apps/daemon/src/system-prompt.test.ts`, `apps/daemon/src/harness-mcp.ts`, `apps/daemon/src/harness-control-plane.ts`, `apps/daemon/src/harness-control-plane.test.ts`
   - *Exit check:* Unit/integration tests verify 6k char cap, `archive/` exclusion, budget-pressure hint, and ACL isolation of `search_memory` & `search_conversations`.

3. **Milestone 3 — Ephemeral Routine Sessions & Chat Session Rotation with Fail-Open Distillation** *(depends on M1; parallel with M2)*: Implement `sessionMode: 'fresh'` ephemeral execution for **Routines**, automatic idle-age/turn-limit + manual `POST /conversations/:id/rotate-session` rotation, memory-only sandboxed distillation with 60 s timeout and `< 4` turn skip guard, Cold archival to `memory/archive/`, and `session_rotation` timeline blocks.
   - *Owns:* `packages/acp/src/handoff.ts`, `packages/acp/src/session-pool.ts`, `apps/daemon/src/orchestrator.ts`, `apps/daemon/src/automation/routine-engine.ts`, `apps/daemon/src/routes/conversations.ts`, `apps/daemon/src/session-rotation.test.ts` *(new)*
   - *Exit check:* Integration tests verify fresh **Routine** runs leave destination `SessionPointer` untouched, automatic & manual rotation distill/archive/reset cleanly, and distillation failure fails open without blocking the user turn.

4. **Milestone 4 — Memory Gardening Service & Bot Memory HTTP API** *(depends on M1, M3)*: Build `apps/daemon/src/automation/memory-gardener.ts` (weekly cron + missed-run catch-up + zero-file short-circuit + strict `memory/` sandbox + contradiction notification to **Direct Chat**), wire into `server.ts`, and expose `GET/PUT/DELETE /bots/:id/memory*` and `POST /bots/:id/memory/garden` in `routes/bots.ts`.
   - *Owns:* `apps/daemon/src/automation/memory-gardener.ts` *(new)*, `apps/daemon/src/automation/memory-gardener.test.ts` *(new)*, `apps/daemon/src/routes/bots.ts`, `apps/daemon/src/server.ts`
   - *Exit check:* Tests verify scheduled + manual gardening, `memory/` sandbox denial of external paths/shell, `archive/` preservation, `409` concurrency guard, and contradiction notification.

5. **Milestone 5 — Desktop UI Surfaces** *(depends on M3, M4)*: Add **"Compact & Fresh Session"** header button + `session_rotation` inline divider in chat views, build `BotMemoryPanel.svelte` (editor, budget meter, `archive/` viewer, gardening schedule & **"Garden Now"**), and add `Session Mode` + `Recent Context Messages` controls to `RoutineModal.svelte`.
   - *Owns:* `apps/desktop/src/**`
   - *Exit check:* `mise exec -- pnpm build`, `mise exec -- pnpm typecheck`, `mise exec -- pnpm test` pass, and all three UI surfaces are visually verified in Light and Dark themes.

---

## 7. Verification ("Done When")

### Automated Gates
- `mise exec -- pnpm build`
- `mise exec -- pnpm typecheck`
- `mise exec -- pnpm test`

### Behavioral Checks (Unit / Integration)
- `(M1)` SQLite migration v14 upgrades cleanly from v13; existing **Routines** without `sessionMode` parse as `'fresh'`; `MessageRepository.search` with `conversationIds` excludes messages outside the allowed set.
- `(M2)` `buildBotMemoryContext` caps `MEMORY.md` at 6,000 chars, caps active files at 30, excludes `memory/archive/**` and `handoff-*.md`, and triggers the budget-pressure hint above 80% / >30 files.
- `(M2)` `search_memory` denies symlinks escaping `memory/`/`shared/` and never reads `private/`; `search_conversations` never returns hits from another **Bot**'s **Direct Chat** or an unjoined **Channel**.
- `(M3)` A `sessionMode: 'fresh'` **Routine** posts to its destination (`direct_chat`/`channel`/`run_log`), includes up to `recentContextMessages` (default 3 / 0), closes its ephemeral ACP handle, and leaves the destination's `SessionPointer` unchanged.
- `(M3)` **Direct Chat**/**Channel** auto-rotates when idle > `idleRotateHours` (24h) or `turnCount >= maxTurnsPerSession` (40); **Thread** ignores `idleRotateHours` and rotates only on `maxTurnsPerSession`.
- `(M3)` Rotation skips distillation when `turnCount < 4`; when distillation fails or times out, rotation still succeeds fail-open with a `session_rotation` block and deterministic **Session Handoff** tail; manual rotation during an active stream returns `409`.
- `(M3)` Multi-**Bot** **Channel** manual reset rotates all member **Bots** (or only `botId` when specified), and automatic wake rotation affects only the waking **Bot**.
- `(M4)` **Memory Gardening** denies any tool call outside `bots/<slug>/memory/`, archives pruned notes under `memory/archive/`, short-circuits with zero LLM turns on empty `memory/`, runs missed-schedule catch-up on daemon startup, returns `409` on overlapping runs, and posts to the **Bot**'s **Direct Chat** only when contradictions are flagged.
- `(M4)` `GET/PUT/DELETE /bots/:id/memory/file` rejects path traversal (`../private/secret.md`) with `403`.

### Manual / Visual Checks
- `(M5)` Verify in Light and Dark themes via the `browser` subagent: (1) **"Compact & Fresh Session"** header action and inline `session_rotation` divider in **Direct Chat** and **Channel**, (2) **Bot** Settings Memory panel (`MEMORY.md` budget meter, file editor, `archive/` list, **"Garden Now"** button & status), and (3) `RoutineModal` `Session Mode` toggle.
