# Bot Memory Lifecycle, Session Rotation & Memory Gardening

**One-liner:** Singularity owns **Bot** context-rot prevention—typed cognitive memory (**Semantic Memory**, **Procedural Memory**, **Episodic Memory**) kept strictly separate from **Working Memory**, ephemeral **Routine** **Sessions**, fail-open **Session Rotation**, overwrite-first Hot/Warm/Cold Markdown, weekly sandboxed **Memory Gardening**, and membership-scoped Warm search MCP tools—while underlying **Provider Profiles** execute bounded, fresh context windows.
**Status:** Implemented
**Depends on:** Phases 1–5 (`packages/contracts`, `packages/storage`, `packages/acp`, `apps/daemon`, `apps/web`). Independent of [`09-attachments.md`](./09-attachments.md).
**References:** [GLOSSARY.md](../GLOSSARY.md), [ADR-0001](../docs/adr/0001-decoupled-local-daemon.md), [ADR-0002](../docs/adr/0002-acp-first-provider-architecture.md), [ADR-0003](../docs/adr/0003-swappable-storage-and-filesystem-boundary.md), [ADR-0018](../docs/adr/0018-bot-memory-lifecycle-and-session-rotation.md), [ADR-0024](../docs/adr/0024-cognitive-bot-memory-types.md), [ui-principles.md](./ui-principles.md).

---

## 1. Non-Goals & Scope Fence

- Do **NOT** add vector databases, embeddings, or external RAG services (Warm search uses existing SQLite FTS5 `messages_fts` + filesystem scan over `memory/` and `shared/`).
- Do **NOT** apply **Session Rotation** or **Memory Gardening** to task-scoped **Agents** (`apps/daemon/src/code/*`)—**Agents** are already task-scoped fresh-context workers.
- Do **NOT** hardcode fixed required filenames (`PRIORITIES.md`, `DECISIONS.md`, `PREFERENCES.md`) inside `bots/<slug>/memory/`; keep `MEMORY.md` as the single capped Hot index. Recommended Warm directories are `semantic/`, `procedural/`, and `episodic/`; unclassified topic files remain valid.
- Do **NOT** store **Working Memory** (live conversation, **Session Handoff** tails, `handoff-*.md` transcripts) as durable **Semantic Memory**, **Procedural Memory**, or **Episodic Memory**.
- Do **NOT** allow **Memory Gardening** or distillation turns to read or write `bots/<slug>/private/`, `shared/`, `services/`, peer **Bot** homes, shell commands, or external **MCP Servers**.
- Do **NOT** permanently delete pruned memory items during **Memory Gardening**—always move pruned/completed/decayed notes into Cold `bots/<slug>/memory/archive/`.
- Do **NOT** alter ACP provider-native compaction handling (`packages/acp/src/compaction.ts`, manual `/compact`, auto-continue); **Session Rotation** complements provider compaction rather than replacing it.
- Do **NOT** expose other **Bots'** **Direct Chats** or unjoined **Channels** via `search_conversations`.
- Do **NOT** import `better-sqlite3` outside `packages/storage` (ADR-0003) or Electron inside `apps/daemon` (ADR-0001).

---

## 2. Cognitive Memory Architecture

Language-agent memory follows the CoALA split: short-term **Working Memory** plus three long-term stores. Singularity maps that triad onto the existing Hot/Warm/Cold Markdown tiers (ADR-0018, ADR-0024). Consolidation, salience gating, contradiction handling, and forgetting follow the extract-and-reconcile pattern (Mem0 ADD/UPDATE/DELETE/NOOP, with DELETE replaced by Cold archive) and the background sleep-time pass used by Letta and LangMem. **Memory Gardening** is that sleep-time pass.

### 2.1 Memory types

| Type | What belongs | What does not belong | Where it lives | Loaded automatically? |
| --- | --- | --- | --- | --- |
| **Working Memory** | Live **Session** context; bounded **Session Handoff** tail after rotation; open **Checklist** | Durable preferences, standing how-tos, dated lessons | Provider **Session** + rotation tail; Cold `memory/archive/handoff-*.md` | Yes, as the current **Session** / handoff pack. Never injected from `handoff-*.md` as Hot/Warm memory |
| **Semantic Memory** | Durable facts, user preferences, architectural/domain invariants | Chat recaps, one-off status, implementation trivia that belongs in a repository | Hot `MEMORY.md` Semantic section + Warm `memory/semantic/<topic>.md` | Hot index yes; Warm files listed, read when relevant |
| **Procedural Memory** | How-to workflows, verification steps, recurring pitfalls, tool-usage patterns | Full **Skill** bodies (those stay in `SKILL.md`); one-off command transcripts | Hot `MEMORY.md` Procedural section + Warm `memory/procedural/<topic>.md` | Same as Semantic |
| **Episodic Memory** | Significant dated events, decisions, and lessons with temporal grounding | Raw transcripts, Pull Request diff dumps, CSS tokens, “PR 42 is open” snapshots | Warm `memory/episodic/YYYY-MM-DD-<slug>.md` | Listed when active; decayed notes move to Cold archive |

**Working Priorities** may appear in the Hot index as current goals that must survive rotation. They are not a chat summary and not **Working Memory**.

### 2.2 Recommended filesystem layout

```text
bots/<slug>/memory/
  MEMORY.md                         # Hot index (capped)
  semantic/<topic>.md               # Semantic Memory
  procedural/<topic>.md             # Procedural Memory
  episodic/YYYY-MM-DD-<slug>.md     # Episodic Memory
  <legacy-topic>.md                 # Unclassified Warm files remain valid
  archive/                          # Cold: superseded notes, decayed episodes, handoff transcripts
```

Typed Warm files SHOULD sit one directory below `memory/` so the Hot file list (walk depth 2) still indexes them. Directories are recommended, not required. Existing unclassified files stay readable and writable.

### 2.3 Hot index (`MEMORY.md`)

Recommended sections, in order:

1. `## Semantic` — standing preferences and invariants
2. `## Procedural` — recurring how-tos and pitfalls, with pointers to Warm procedural files
3. `## Working Priorities` — current goals only
4. `## Topic Index` — pointers into `semantic/`, `procedural/`, `episodic/`, and unclassified Warm files

Hard cap remains **6,000 chars**. The index is a pointer-rich Hot cache, not a dumping ground for Warm detail.

### 2.4 Salience / durability gate

A note may enter durable memory only when it will still matter after the current conversation ends.

Write:

- a standing preference or invariant → **Semantic Memory**
- a reusable how-to, verification step, pitfall, or tool pattern → **Procedural Memory**
- a significant dated decision or lesson → **Episodic Memory**

Do **NOT** write:

- chat or thread summaries
- Pull Request changelogs or diff dumps
- CSS class names, tokens, or other repository trivia that belongs in code
- stale status snapshots (`PR 42 is open`, `build is running`)
- raw transcripts or **Session Handoff** tails

If nothing in a conversation segment passes the gate, distillation and live turns MUST leave durable memory unchanged (NOOP).

### 2.5 Consolidation, contradiction, and forgetting

Live writes, distillation, and **Memory Gardening** use four operations:

| Operation | When | Effect |
| --- | --- | --- |
| ADD | No equivalent durable note exists and the salience gate passes | Create or extend the typed Warm file and, if Hot-worthy, the matching `MEMORY.md` line |
| UPDATE | An existing note is the same fact with newer detail | Overwrite in place; never append a contradicting duplicate |
| SUPERSEDE | A newer fact replaces an older one and history should stay inspectable | Rewrite the active note; move the old wording to `memory/archive/` |
| NOOP | Candidate is duplicate, ephemeral, or fails the salience gate | Leave memory unchanged |

Contradiction rules:

- If the winner is clear (newer explicit human preference, superseded decision), UPDATE or SUPERSEDE.
- If the winner is not clear, do **NOT** guess. Leave both notes and flag the conflict for the human (`CONTRADICTIONS:` during gardening).

Forgetting / decay:

- **Episodic Memory** notes older than **90 days** SHOULD be archived unless they still bind a current decision.
- Before archiving an episode, promote any reusable lesson into **Procedural Memory** or any still-true fact into **Semantic Memory**.
- Completed **Working Priorities** leave the Hot index.
- Cold archive remains searchable with `search_memory({ includeArchive: true })` and is never auto-loaded.

Deduplication: near-identical notes merge into one canonical note. Gardening classifies unclassified Warm files into the recommended directories when the type is clear.

---

## 3. Invariants & Security Boundaries

Every rule below is a hard Pass/Fail invariant:

1. **Workspace tenancy & storage boundary:** All persistence columns/tables carry `workspace_id` scoping and live strictly behind `packages/storage` Repository interfaces (ADR-0003). Memory files remain transparent Markdown on the **Workspace** filesystem under `bots/<slug>/memory/` with Cold archives under `bots/<slug>/memory/archive/`. Provider-native directories (`~/.grok/`, `~/.gemini/`, `~/.claude/`, `~/.codex/`) MUST NOT store **Bot** durable memory. `private/` stays isolated.
2. **Tiered memory caps & Cold exclusion:**
   - **Hot tier (`MEMORY.md`):** Auto-injected into Dynamic Context on **Session** spawn, hard-capped at **6,000 chars** (`MAX_MEMORY_INDEX_CHARS = 6_000`, read cap `24 * 1024` bytes).
   - **Warm index (`memoryFiles`):** Sorted list of up to **30** active relative file paths in `bots/<slug>/memory/` (`MAX_MEMORY_INDEX_FILES = 30`).
   - **Cold exclusion:** Files under `memory/archive/**` and files matching `/^handoff-.*\.md$/i` MUST be excluded from `memoryFiles` and never auto-loaded into Dynamic Context.
   - **Budget-pressure hint:** When `MEMORY.md` exceeds **80%** of `MAX_MEMORY_INDEX_CHARS` (> 4,800 chars) OR active topic files exceed **30**, Dynamic Context MUST include a concise budget-pressure notice reminding the **Bot** to consolidate, classify, and prune.
3. **Cognitive write gate:** System-prompt memory instructions, silent distillation, and **Memory Gardening** MUST instruct the **Bot** to write only salience-gated **Semantic Memory**, **Procedural Memory**, or **Episodic Memory**, and MUST forbid chat summaries, Pull Request changelogs, CSS tokens, stale status snapshots, and raw transcripts as durable memory.
4. **Working Memory separation:** **Session Handoff** after rotation MUST describe the injected tail as **Working Memory** and MUST point durable recall at `memory/` typed notes. `handoff-*.md` files remain Cold/working artifacts, excluded from the Warm index.
5. **Ephemeral Routine isolation:** A **Routine** with `target.sessionMode === 'fresh'` (the default for new **Routines**) MUST execute in a fresh ephemeral ACP **Session** that is closed immediately upon turn completion and MUST NOT overwrite or mutate the destination conversation's `SessionPointer` (`direct_chat`, `channel`, or `run_log`).
6. **Distillation & Gardening sandbox:** Both silent distillation turns and **Memory Gardening** runs MUST execute in ephemeral **Sessions** with unattended permissions restricted **exclusively** to `workspace_browse`, `read_text_file`, and `write_text_file` targeting paths strictly inside `bots/<slug>/memory/` (verified via `realpath` prefix containment). Any shell call, external MCP tool, or path outside `bots/<slug>/memory/` (including `bots/<slug>/private/` and `shared/`) MUST be denied automatically without prompting the human.
7. **Fail-open rotation:** A failed, timed-out (default **60 s** distillation timeout), or cancelled distillation turn MUST NEVER block a human turn or prevent **Session Rotation**. Singularity archives the pre-rotation transcript to `bots/<slug>/memory/archive/`, rotates to a fresh **Session**, injects the bounded **Session Handoff** tail, and records a non-fatal notice on the rotation block.
8. **Zero-turn skip guard:** Automatic and manual distillation MUST be skipped (zero LLM turns spent) when `turnsSinceRotation < 4` (configurable min threshold, default `4`), performing a clean **Session** reset directly.
9. **Warm search ACLs:**
   - `search_conversations` MUST filter SQLite FTS5 (`messages_fts`) results to `workspace_id = ?` AND `conversation_id IN (<conversations where calling Bot is a member>)`. It MUST NEVER return messages from another **Bot**'s **Direct Chat** or an unjoined **Channel**/**Thread**.
   - `search_memory` MUST search only within the calling **Bot**'s `bots/<slug>/memory/` (including `archive/` only when `includeArchive: true`) and `shared/`, validating every resolved path with `realpath` containment and rejecting symlinks escaping the allowed roots. It MUST NEVER search `private/`, `~/.singularity/`, or peer **Bot** homes. Typed directories `semantic/`, `procedural/`, and `episodic/` are ordinary Warm paths under `memory/` and MUST be searchable.
10. **Per-Bot concurrency safety:** **Session Rotation**, distillation, and **Memory Gardening** for a given `(workspaceId, botId)` MUST serialize with active turns on that target so a gardening or distillation run never races a concurrent write to `MEMORY.md` or corrupts a streaming turn.
11. **Human inspection:** The workbench **Bot** memory panel MUST group active files by cognitive type (Hot index, Semantic, Procedural, Episodic, Unclassified) and keep Cold `archive/` separate, so a human can see what the **Bot** retains.

---

## 4. Data & Contract Changes

Existing SQLite, HTTP, and MCP contracts from the original implementation remain in force. This overhaul does not add tables or change wire shapes. Cognitive type is derived from the relative path.

### 4.1 SQLite Migration (`version: 14` in `packages/storage/src/sqlite/migrations.ts`)

Unchanged from the original implementation: `sessions.turn_count` / `rotated_at` / `last_rotated_message_id`, `bots.memory_settings_json` / `last_gardened_at` / `last_garden_summary`, and `memory_garden_runs`.

### 4.2 Shared Contracts (`packages/contracts/src/`)

Unchanged: `SessionRotationPolicySchema`, `BotMemorySettingsSchema`, `BotMemoryOverviewSchema` (`activeFiles: string[]`), `session_rotation` blocks, and WS events `session.rotated` / `bot.memory_gardened`. Clients classify `activeFiles` by path prefix:

| Path | Type |
| --- | --- |
| `MEMORY.md` | Hot index |
| `semantic/**` | **Semantic Memory** |
| `procedural/**` | **Procedural Memory** |
| `episodic/**` | **Episodic Memory** |
| `archive/**` | Cold archive |
| `handoff-*.md` | **Working Memory** artifact (excluded from active files) |
| any other active `*.md` | Unclassified Warm file |

### 4.3 HTTP API Endpoints (`apps/daemon/src/routes/`)

Unchanged paths and payloads: `POST /conversations/:id/rotate-session`, `GET /bots/:id/memory`, `GET/PUT/DELETE /bots/:id/memory/file`, `POST /bots/:id/memory/garden`. Nested writes such as `semantic/preferences.md` remain valid because parent directories are created on PUT.

### 4.4 Harness MCP Tools (`apps/daemon/src/harness-mcp.ts`)

| Tool Name | Input Schema | Output | Explicit Omissions |
| --- | --- | --- | --- |
| `search_memory` | `{ query: string, scope?: 'bot' \| 'shared' \| 'all', includeArchive?: boolean, limit?: number (1..20, default 8) }` | `{ hits: Array<{ path, scope: 'bot' \| 'archive' \| 'shared', lineNumber, snippet }> }` | Never searches `private/`, `~/.singularity/`, peer **Bot** homes, or files > 512 KB. Description MUST mention Semantic / Procedural / Episodic Warm notes. |
| `search_conversations` | `{ query: string, conversationId?: string, limit?: number (1..20, default 8) }` | `{ hits: Array<{ messageId, conversationId, conversationTitle, conversationKind, actorLabel, createdAt, snippet }> }` | Never returns messages from conversations the calling **Bot** is not a member of; omits raw tool-call blocks. This is **Working Memory** / transcript recall, not durable memory. |

### 4.5 Prompt & consolidation writers

| Writer | Required behavior |
| --- | --- |
| `composeSystemPromptParts` Layer 1 | Teach the cognitive triad, recommended layout, salience gate, overwrite-in-place, and **Working Memory** separation |
| Silent distillation (`orchestrator.ts`) | Extract only salience-gated typed notes; NOOP when nothing durable happened; never write a chat summary into `MEMORY.md` |
| `MemoryGardener` | Classify, consolidate, decay episodic notes older than 90 days, promote lessons, archive residue, keep Hot caps, flag unresolved contradictions |
| `buildHandoffContextPack` (`reason: 'session_rotation'`) | Label the tail as **Working Memory**; durable notes live in typed `memory/` files |

---

## 5. State Transitions & Edge Cases

### Session Rotation Lifecycle
`[Active / Parked Session]` --(`manual /reset` OR `wake with idle > idleRotateHours` OR `turnCount >= maxTurnsPerSession`)--> `[Rotating]`
`[Rotating]` --(`turnCount >= distillMinTurns`)--> `[Distilling (ephemeral, memory-only sandbox, 60s timeout, salience-gated typed writes)]`
`[Distilling]` --(`completed` OR `failed/timeout (fail-open)`)--> `[Archive transcript to memory/archive/ + Evict ACP handle + Reset turnCount=0 + Spawn Fresh Session with MEMORY.md + bounded Working Memory tail]`

### Memory Gardening Lifecycle
`[Idle]` --(`cron due` OR `manual Garden Now`)--> `[Snapshot memory/]`
`[Snapshot memory/]` --(`0 active files`)--> `[skipped, zero LLM turns]`
`[Snapshot memory/]` --(`>= 1 active file`)--> `[Sandboxed cognitive garden: classify, consolidate, decay, archive residue, flag contradictions]`

### Edge Cases & Failure Modes

| Scenario | Expected Behavior |
| --- | --- |
| **Distillation fails or times out (> 60 s)** | Kill ephemeral distillation handle, log warning, archive transcript to `memory/archive/handoff-<convId>-<ts>.md`, rotate to fresh **Session** with deterministic **Session Handoff** tail, emit `session_rotation` block with `distilled: false, distillationSkippedReason: 'failed' \| 'timeout'`. Human's turn proceeds unblocked. |
| **Distillation finds only chatter** | Durable memory stays unchanged (NOOP). Rotation still archives the transcript and injects the **Working Memory** tail. |
| **Manual rotation while Bot turn is streaming** | Return `409 Conflict` (`"Bot is currently mid-turn; wait for completion or cancel before rotating"`). Never evict a busy session out from under an active stream. |
| **Manual rotation when `turnCount < distillMinTurns` (e.g., 2 turns)** | Skip LLM distillation (`distilled: false, distillationSkippedReason: 'below_min_turns'`), evict ACP session, clear `acpSessionId`, reset `turnCount = 0`, emit `session_rotation` block. |
| **Multi-Bot Channel automatic rotation** | Evaluated independently per `(botId, channelId)` on that **Bot**'s next wake; rotating `@botA` never evicts or resets `@botB`'s session. |
| **Memory Gardening overlaps an active chat turn or manual garden click** | Manual `POST /bots/:id/memory/garden` returns `409` if a run is already `running` for that **Bot**. Scheduled gardening defers by 60 s (up to 5 retries) if the **Bot** currently has an active streaming turn, then skips until next schedule if still busy. |
| **Daemon asleep during scheduled Sunday 03:00 gardening** | On daemon startup (and hourly check), if `gardening.enabled === true` and `lastGardenedAt` is older than the most recent scheduled cron occurrence (or `null` and **Bot** has >= 1 file in `memory/`), enqueue a catch-up gardening run staggered by 15 s per **Bot**. |
| **Bot has no files in `memory/` when gardening fires** | Short-circuit with zero LLM turns, record run status `'skipped'` (`"No memory files to garden"`), update `lastGardenedAt`. |
| **Gardening finds contradictions in `memory/`** | If the winner is clear, UPDATE or SUPERSEDE. If not, do not silently guess; if `notifyOnContradictions === true`, Singularity posts one concise message to the **Bot**'s **Direct Chat** listing the conflicting facts and asking the human which rule wins. |
| **Legacy unclassified Warm files** | Remain active and listed under Unclassified. Gardening SHOULD classify them when the type is clear. The Hot index and HTTP API continue to accept them. |
| **Episodic note older than 90 days that still binds a decision** | Keep it active, or promote the still-true decision into **Semantic Memory** and archive the episode. |
| **Chat summary / PR changelog already in `MEMORY.md`** | Gardening MUST remove it from the Hot index and either promote any durable residue into a typed note or archive the residue. |
| **Corrupted / oversized `MEMORY.md` (> 6,000 chars) or symlink escape** | Truncate injected Hot content at 6,000 chars with budget-pressure notice; ignore symlinks resolving outside `bots/<slug>/memory/`. |
| **Existing Routine without `sessionMode` field** | Zod default resolves to `'fresh'`; `recentContextMessages` defaults to `3` for `direct_chat`/`channel` and `0` for `run_log`. |

---

## 6. Exact Touchpoints (Files / Tools / UI)

- **Reuse / extend:**
  - `packages/acp/src/handoff.ts` (`buildHandoffContextPack`, `formatArchivedTranscript`) — keep post-rotation tail injection; label that tail as **Working Memory**.
  - `packages/acp/src/session-pool.ts` (`SessionPool.evict`, `SessionPool.acquire`) — unchanged rotation/eviction.
  - `apps/daemon/src/automation/cron.ts` — unchanged gardening schedule.
  - `apps/daemon/src/approval-gate.ts` / `isMemoryOnlyPermissionAllowed` — unchanged memory-only sandbox.
  - Path-prefix classification helper in daemon + web; no new storage repository.
- **Packages / files:**
  - `apps/daemon/src/bot-memory.ts` `(new)` — `classifyBotMemoryPath`.
  - `apps/daemon/src/system-prompt.ts` / `system-prompt.test.ts` — cognitive write instructions.
  - `apps/daemon/src/orchestrator.ts` — salience-gated distillation prompt; budget-pressure copy; `buildBotMemoryContext` continues to index one-level typed directories.
  - `apps/daemon/src/automation/memory-gardener.ts` / `memory-gardener.test.ts` — cognitive gardening prompt.
  - `apps/daemon/src/harness-control-plane.ts` — `search_memory` description (registered through `harness-mcp.ts`).
  - `apps/daemon/src/routes/bots.ts` — nested typed paths already work; keep containment checks.
  - `apps/web/src/lib/bot-memory.ts` `(new)` + `BotMemoryPanel.svelte` — type grouping, type picker for new notes, human-readable explanations.
  - `docs/adr/0024-cognitive-bot-memory-types.md` `(new)`, `GLOSSARY.md`, this design.
- **UI craft reference:** Follow [`designs/ui-principles.md`](./ui-principles.md).

---

## 7. Ordered Milestones

The original five implementation milestones already landed. This overhaul is one cohesive follow-on:

1. **Cognitive architecture docs** — ADR-0024, glossary terms, this design.
2. **Write-path prompts** — system prompt, distillation, gardening, handoff copy.
3. **Inspection UI + search copy** — grouped **Bot** memory panel and `search_memory` description.
4. **Verification** — unit/integration tests, build, typecheck, package tests.

---

## 8. Verification ("Done When")

### Automated Gates
- `mise exec -- pnpm build`
- `mise exec -- pnpm typecheck`
- `mise exec -- pnpm test`

Package-scoped gates used during the overhaul:
- `mise exec -- pnpm --filter @singularity/daemon test`
- `mise exec -- pnpm --filter @singularity/acp test`
- `mise exec -- pnpm --filter @singularity/web test`

### Behavioral Checks (Unit / Integration)
- System prompt teaches Semantic / Procedural / Episodic writes, the salience gate, forbidden residue, recommended directories, and **Working Memory** separation from durable memory.
- Distillation prompt keeps the silent-distillation sandbox and adds typed salience-gated writes plus NOOP-on-chatter.
- Gardening prompt classifies notes, decays episodic files older than 90 days, archives chat-summary / Pull Request residue, and still lists `CONTRADICTIONS:` when needed.
- `classifyBotMemoryPath` maps `MEMORY.md`, `semantic/**`, `procedural/**`, `episodic/**`, `archive/**`, `handoff-*.md`, and legacy files.
- `buildBotMemoryContext` still caps `MEMORY.md` at 6,000 chars, caps active files at 30, excludes `memory/archive/**` and `handoff-*.md`, and indexes `semantic/<topic>.md`.
- `search_memory` still denies symlink/`private/` escapes and finds notes under typed Warm directories.
- `GET/PUT/DELETE /bots/:id/memory/file` still rejects path traversal with `403` and accepts nested typed paths.
- Session rotation, fail-open distillation, gardening sandbox denials, `409` concurrency, and contradiction notification remain intact.
- Session rotation handoff copy labels the tail as **Working Memory**.

### Manual / Visual Checks
- **Bot** Settings Memory panel in Light and Dark: type groups, Hot budget meter, editor, Cold archive, **Garden Now**. If an interactive browser is unavailable, verify the grouping helper with unit tests and inspect the Svelte markup.
