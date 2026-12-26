> **Archived.** This spec is implemented. The code in `packages/*` and `apps/*` is the source of truth. Do not treat this file as current unless a task explicitly asks for it.

# Chat UI: Clearer Visual Design & Chunked Progress Responses

**One-liner:** Singularity owns chronological turn-block persistence, deterministic step/status derivation, unified message rendering across all four desktop chat surfaces, GitHub PR link chips, and list-aware composing; **Drivers** continue emitting raw ACP `session/update` events unchanged.
**Status:** Implemented
**Depends on:** Core chat and **Code Session** pipelines (`packages/contracts`, `packages/storage`, `packages/acp`, `apps/daemon`, `apps/desktop`).
**References:** [GLOSSARY.md](../../GLOSSARY.md), [ADR-0001](../../docs/adr/0001-decoupled-local-daemon.md), [ADR-0002](../../docs/adr/0002-acp-first-provider-architecture.md), [ADR-0003](../../docs/adr/0003-swappable-storage-and-filesystem-boundary.md), [ADR-0014](../../docs/adr/0014-interleaved-turn-blocks.md), [06-ui-ux-design.md](../06-ui-ux-design.md), Linear `SIN-2`.

---

## 1. Non-Goals & Scope Fence
- Do **NOT** build a mobile UI or responsive mobile breakpoint (desktop enforces `minWidth: 960`; the narrowest chat surface is the `296–336px` **Thread** inspector).
- Do **NOT** split a single **Bot** or **Code Session** turn into multiple separate `Message` or `CodeMessage` rows (`ADR-0014`).
- Do **NOT** add an LLM summarizer call or require a custom prompt protocol to generate progress summaries (all step summaries and live status labels are derived deterministically from the ACP event stream).
- Do **NOT** drop `contentMd` from `Message`, `CodeMessage`, or SQLite (`ADR-0014` retains `contentMd` as a derived projection for search, previews, legacy readers, and **Session Handoff**).
- Do **NOT** implement chat **Attachments** upload or rendering (scoped separately in [09-attachments.md](../09-attachments.md)).
- Do **NOT** replace the Composer `<textarea>` with a `contenteditable` / WYSIWYG rich-text editor, and do **NOT** add a permanent keyboard-shortcut hint bar to the resting Composer.
- Do **NOT** convert non-GitHub PR URLs (GitLab, Bitbucket) or bare `#123` / `owner/repo#123` tokens without a full GitHub PR URL into PR chips.
- Do **NOT** add Shiki syntax highlighting to fenced code blocks in this spec.
- Do **NOT** import `better-sqlite3` outside `packages/storage` (`ADR-0003`) or Electron inside `apps/daemon` (`ADR-0001`).

---

## 2. Invariants & Security Boundaries
Every rule below is a hard Pass/Fail invariant:

1. **Chronological block persistence & `contentMd` projection (`ADR-0014`):** During every **Bot** and **Code Session** turn, every `message.delta` appends to the trailing `{ kind: 'text' }` block in `blocks` (or pushes a new `{ kind: 'text' }` block whenever a non-`'text'` block was pushed since the previous text delta), while continuing to maintain `contentMd` as the concatenated markdown projection. Legacy rows with `blocks` containing zero `'text'` blocks MUST remain valid and render gracefully (activity blocks above `contentMd`).
2. **Zero orphaned in-progress state:** When a turn ends via cancellation (`turn.interrupted` / `code_session.turn_interrupted`), failure (`turn.failed` / `code_session.turn_failed`), or daemon boot crash recovery (`markInFlightInterrupted`), every `tool_call` block (and nested `delegation.toolCalls` item) with `status === 'running'` MUST transition to `'cancelled'` (on interruption/recovery) or `'failed'` (on failure). No completed, interrupted, or failed turn may render an active spinner or *"Working…"* indicator.
3. **Structured turn failure without mutating `contentMd`:** On turn failure, `apps/daemon` MUST record the redacted error as a `{ kind: 'error', message }` block in `blocks` (and in the `turn.failed` / `code_session.turn_failed` payload) and MUST NOT append `\n\nError: ...` onto `contentMd`. Secrets remain redacted via existing daemon error redaction before persistence or broadcast.
4. **Unified rendering across all four chat surfaces:** **Direct Chats**, **Channels**, **Threads** (`compact` mode in `RightInspector`), and **Code Sessions** (`CodeSessionCanvas`) MUST all render turn timelines through the shared `TurnTimeline.svelte` component and `MarkdownContent.svelte` (including human messages in `TimelineEntry.svelte`). All Svelte components MUST use Svelte 5 pure runes (`$state`, `$derived`, `$effect`, `$props`, `{@render}`) and zero `{@html}`.
5. **Safe external links & GitHub PR chip matching:**
   - PR chips match only valid `http:`/`https:` URLs whose host is `github.com` (or `www.github.com`) and whose pathname matches `/^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?:\/.*)?$/`.
   - A markdown link is rendered as a PR chip ONLY when it is an autolink/bare URL or its link label equals the raw URL (trimmed); custom-labeled links like `[fix PR](https://github.com/org/repo/pull/42)` keep their author-written label as a normal link.
   - Clicking a PR chip opens the original full `href` strictly through `window.singularity.openExternal(href)` (`isSafeHref` enforced).
6. **Composer list & keyboard contract:**
   - `Enter` (without `Shift`, not IME-composing, no autocomplete popup open) sends the message.
   - `Shift+Enter` on a bullet (`- `, `* `) or numbered (`N. `) list line inserts a newline and continues the list (preserving leading indentation; incrementing `N + 1. ` for numbered lists). Pressing `Shift+Enter` on an **empty** list item removes that line's list marker instead of inserting another empty item.
   - `Tab` / `Shift+Tab` indents/outdents by 2 spaces when the cursor is on a list line and no `@`/`/` autocomplete popup is open. When an autocomplete popup is open, `Tab` retains its existing accept-candidate behavior.
   - The contextual hint (`Shift+Enter · next item`) appears in the composer footer ONLY while the cursor is on a list line; it is hidden in the resting composer.
   - Auto-grow adjusts textarea height from `rows` up to 8 rows (scrolling internally beyond 8 rows) while keeping `SkillComposerMirror` height and `scrollTop` synchronized.
7. **Visual craft & theme parity:** Both `singularity-light` and `singularity-dark` themes follow [06-ui-ux-design.md](../06-ui-ux-design.md): unboxed editorial prose for the final **Bot**/**Code Session** response, higher-contrast tonal human bubbles with subtle hairline borders, a distinct muted left work-rail grouping intermediate steps and active progress, and zero neon gradients, fake glassmorphism, or stacked badge clutter.

---

## 3. Data & Contract Changes

No SQLite DDL migration is required: `messages.blocks_json` and `code_messages.blocks_json` already persist `MessageBlock[]` as JSON.

### 3.1 Contract Additions (`packages/contracts`)

| File / Schema | Field / Variant | Type / Values | Default / Nullability / Notes |
| --- | --- | --- | --- |
| `packages/contracts/src/conversations.ts` — `MessageBlockSchema` | `kind: 'text'` `(new)` | `{ kind: 'text', text: string }` | Chronological prose segment interleaved with activity blocks. |
| `packages/contracts/src/conversations.ts` — `MessageBlockSchema` | `kind: 'error'` `(new)` | `{ kind: 'error', message: string }` | Structured redacted turn failure message; replaces appending `Error: ...` into `contentMd`. |
| `packages/contracts/src/conversations.ts` — `MessageBlockSchema` (`tool_call`) | `status` *(extended)* | `'running' \| 'completed' \| 'failed' \| 'denied' \| 'cancelled'` | Adds `'cancelled'` for interrupted/recovered in-flight tools. |
| `packages/contracts/src/conversations.ts` — `MessageBlockSchema` (`delegation.toolCalls[]`) | `status` *(extended)* | `'running' \| 'completed' \| 'failed' \| 'denied' \| 'cancelled'` | Adds `'cancelled'` for interrupted nested delegation tools. |
| `packages/contracts/src/ws.ts` — `TurnInterruptedPayloadSchema` | `message` *(optional)* | `MessageSchema.optional()` | Finalized message snapshot with in-flight tools marked `'cancelled'`. |
| `packages/contracts/src/ws.ts` — `TurnFailedPayloadSchema` | `message` *(optional)* | `MessageSchema.optional()` | Finalized message snapshot with in-flight tools marked `'failed'` and `{ kind: 'error' }` block appended. |
| `packages/contracts/src/ws.ts` — `CodeSessionTurnInterruptedPayloadSchema` | `message` *(optional)* | `CodeMessageSchema.optional()` | Same finalized snapshot semantics for **Code Sessions**. |
| `packages/contracts/src/ws.ts` — `CodeSessionTurnFailedPayloadSchema` | `message` *(optional)* | `CodeMessageSchema.optional()` | Same finalized snapshot semantics for **Code Sessions**. |

### 3.2 Shared Pure Turn-Block Helpers (`packages/contracts/src/turn-blocks.ts` `(new)`)

Exported from `packages/contracts/src/index.ts` and shared by `apps/daemon`, `packages/storage`, and `apps/desktop`:

| Function | Signature | Behavior |
| --- | --- | --- |
| `appendTextBlock` | `(blocks: readonly MessageBlock[], delta: string) => MessageBlock[]` | If `delta === ''`, returns `blocks` unchanged. If last block has `kind === 'text'`, returns a copy with `last.text + delta`; otherwise appends `{ kind: 'text', text: delta }`. |
| `finalizeInFlightBlocks` | `(blocks: readonly MessageBlock[], terminal: 'cancelled' \| 'failed') => MessageBlock[]` | Maps any `tool_call` with `status === 'running'` to `status: terminal`, and any `delegation` with `status === 'running'` to `status: 'failed'` (and its `running` `toolCalls` to `terminal`). Pure; returns original items when unchanged. |
| `stripTrailingErrorBlocks` | `(blocks: readonly MessageBlock[]) => MessageBlock[]` | Removes trailing `{ kind: 'error' }` blocks (used on `Resume` before continuing a turn). |
| `extractFinalResponseMd` | `(blocks: readonly MessageBlock[], fallbackContentMd: string) => string` | Returns the text of the final trailing `'text'` block(s) after the last non-`'text'` work block (`tool_call`, `thought`, `diff`, `delegation`); if no work blocks exist or no trailing text exists, returns `fallbackContentMd`. Used by the `Copy` action. |

**Serialization & backward compatibility:**
- `contentMd` continues to be updated on every `message.delta` (`contentMd + delta`, inserting `\n\n` only when concatenating two separate `'text'` blocks separated by tool work if the previous text did not end with whitespace, so plain-text projections stay readable).
- Existing persisted messages whose `blocks` contain no `'text'` blocks parse cleanly under `MessageBlockSchema` and fall back in `turn-timeline.ts` to rendering their activity blocks above `contentMd`.

---

## 4. State Transitions & Edge Cases

### Lifecycle
```
[Turn streaming]
  |--(message.delta)-------------------> appendTextBlock(blocks, delta) + update contentMd
  |--(thought.delta / tool / diff)-----> append/update activity block in blocks
  |--(turn.completed)------------------> status='completed', finalize any stray running tools
  |--(cancel / ACP crash)--------------> finalizeInFlightBlocks(blocks, 'cancelled'), status='interrupted'
  |--(turn.failed)---------------------> finalizeInFlightBlocks(blocks, 'failed') + push { kind:'error' }, status='failed'
  |--(daemon crash -> boot recovery)---> markInFlightInterrupted: status='interrupted' + finalizeInFlightBlocks('cancelled')
[Interrupted / Failed]
  |--(Resume)--------------------------> stripTrailingErrorBlocks(blocks) + strip legacy "\n\nError:" from contentMd -> [Turn streaming]
  |--(Retry)---------------------------> reset contentMd='', blocks=[] -> [Turn streaming]
```

### Edge Cases & Failure Modes

| Scenario | Expected Behavior |
| --- | --- |
| **Legacy message (no `'text'` blocks in `blocks_json`)** | `buildTurnTimeline()` detects zero `'text'` blocks: groups any activity blocks (`thought`, `tool_call`, `diff`) into a single completed work step above `contentMd` rendered as the final response. |
| **Text-only turn (zero tool calls, thoughts, or diffs)** | No work rail or step chrome renders; the message displays directly as clean unboxed editorial prose, identical to a crisp reply. |
| **Silent tool burst (model calls tools with zero narration before/between them)** | Consecutive `tool_call` / `thought` / `diff` blocks group into a deterministic step row with a concise generated summary (e.g., *"Read 3 files · Ran `pnpm test`"* or *"3 tool calls · 1 file diff"*), expandable in-place. |
| **Long turn (> 4 completed work steps)** | When completed, steps `1..(N-2)` fold behind a single inline toggle (*"Show M earlier steps"*) while the most recent 2 steps and the final response stay visible. Clicking expands all steps in-place. While streaming, the active step and most recent completed steps stay visible. |
| **Narrow Thread inspector (`compact={true}`, `296–336px`)** | Once a turn completes, all work steps default to collapsed into a single compact expandable summary row (*"Completed N steps · M tool calls"*) above the final response; while streaming, the active dynamic status row remains visible. |
| **Model `thought` blocks** | `thought` blocks stay collapsed by default inside their chronological step (expandable via the step row); they never expand inline as full paragraphs alongside `agent_message_chunk` narration. |
| **Mid-turn cancellation or ACP process crash** | `finalizeInFlightBlocks(blocks, 'cancelled')` runs before SQLite upsert and WS broadcast (`turn.interrupted` / `code_session.turn_interrupted` includes `message`). UI renders completed steps intact, shows cancelled tools with a muted cancelled badge, removes all active spinners, and renders a muted *"Stopped"* footer (plus `Resume`/`Retry` on unexpected crash). |
| **Mid-turn failure** | `finalizeInFlightBlocks(blocks, 'failed')` + `{ kind: 'error', message }` persisted and broadcast (`turn.failed` / `code_session.turn_failed` includes `message`). UI renders a structured error call-out footer with `Resume` / `Retry`; `contentMd` is untouched. |
| **Daemon hard crash mid-turn** | On next boot, `markInFlightInterrupted` in `packages/storage/src/sqlite/provider.ts` flips `status='streaming'` → `'interrupted'` AND runs `finalizeInFlightBlocks(blocks, 'cancelled')` on `blocks_json` for both `messages` and `code_messages`. |
| **WS reconnect / missed terminal event** | Replayed `turn.completed` / `turn.interrupted` / `turn.failed` carrying `message` replaces the local message wholesale (`upsertMessageInMap` / `upsertCodeMessageInMap`), preventing stale `running` state. |
| **`Copy` button on multi-step turn** | Copies `extractFinalResponseMd(message.blocks, message.contentMd)` (final response only, falling back to full text if no separate final answer exists). |
| **GitHub PR URL variants** | `https://github.com/org/repo/pull/123`, `.../pull/123/files`, `.../pull/123/commits`, `.../pull/123#discussion_r99`, and `[https://github.com/org/repo/pull/123](https://github.com/org/repo/pull/123)` all render as `<GitPullRequest icon> #123` with tooltip `org/repo#123` (plus subpath if present). `[see PR](https://github.com/org/repo/pull/123)` keeps label `see PR`. Non-GitHub URLs and bare `#123` stay unchanged. |
| **Composer list edge cases** | Indented lists (`  - item`, `  2. item`) preserve indentation on `Shift+Enter`; multi-digit numbers increment cleanly (`9. ` → `10. `); `Shift+Enter` on an empty item (`- `, `* `, `3. `) clears the marker to an empty line; `Shift+Enter` with a non-collapsed text selection replaces the selection first then applies list continuation; `Tab` when `@` or `/` autocomplete is open accepts the autocomplete item instead of indenting; IME composition (`event.isComposing`) bypasses list interception. |

---

## 5. Exact Touchpoints (Files / Tools / UI)

### Reuse / Extend
- **Contracts**: Extend `MessageBlockSchema` in `packages/contracts/src/conversations.ts` and terminal WS payloads in `packages/contracts/src/ws.ts`.
- **Markdown parser & renderer**: Extend `apps/desktop/src/renderer/src/lib/markdown.ts` (`InlineNode` union + `mapInlineToken`) and `apps/desktop/src/renderer/src/lib/components/chat/MarkdownContent.svelte`.
- **Event reducers**: Extend `apps/desktop/src/renderer/src/lib/stores/conversation-events.ts` and `apps/desktop/src/renderer/src/lib/stores/code-session-events.ts` (keep pure reducer tests in `conversation-events.test.ts` and `code-session-events.test.ts`).
- **Composer**: Extend `apps/desktop/src/renderer/src/lib/components/chat/Composer.svelte` and `apps/desktop/src/renderer/src/lib/components/chat/SkillComposerMirror.svelte` (keep `@`/`/` autocomplete and `promptHistory` intact).
- **External links**: Reuse `window.singularity.openExternal(href)` (`apps/desktop/src/preload/index.ts` → `apps/desktop/src/main/index.ts`).

### Packages / Files to Modify or Create
- **`packages/contracts`**:
  - `packages/contracts/src/conversations.ts` — add `'text'` & `'error'` block variants, add `'cancelled'` to `tool_call` & `delegation.toolCalls` status enums.
  - `packages/contracts/src/ws.ts` — add optional `message` field to `TurnInterruptedPayloadSchema`, `TurnFailedPayloadSchema`, `CodeSessionTurnInterruptedPayloadSchema`, `CodeSessionTurnFailedPayloadSchema`.
  - `packages/contracts/src/turn-blocks.ts` `(new)` & `packages/contracts/src/turn-blocks.test.ts` `(new)` — `appendTextBlock`, `finalizeInFlightBlocks`, `stripTrailingErrorBlocks`, `extractFinalResponseMd`.
  - `packages/contracts/src/index.ts` — re-export `turn-blocks.ts`.
- **`packages/storage`**:
  - `packages/storage/src/sqlite/provider.ts` — update `markInFlightInterrupted` (for both `messages` and `code_messages`) to run `finalizeInFlightBlocks(..., 'cancelled')` on `blocks_json`.
- **`apps/daemon`**:
  - `apps/daemon/src/orchestrator.ts` — append `'text'` blocks on `message.delta`, finalize in-flight blocks on `finalizeInterrupted` (`'cancelled'`) and `finalizeFailed` (`'failed'`), append `{ kind: 'error', message }` instead of mutating `contentMd`, include `message` in `turn.interrupted` / `turn.failed` broadcasts, strip trailing `'error'` blocks (and legacy `Error:` suffix) on `Resume`.
  - `apps/daemon/src/code/code-session-orchestrator.ts` — identical interleaving, finalization, structured error block, and `message` payload updates for **Code Sessions**.
- **`apps/desktop`**:
  - `apps/desktop/src/renderer/src/lib/markdown.ts` — add `prLink?: { owner: string; repo: string; number: number; subpath?: string }` metadata (or `{ kind: 'pr_link', ... }` variant) on `InlineNode` for matched GitHub PR URLs.
  - `apps/desktop/src/renderer/src/lib/components/chat/MarkdownContent.svelte` — render compact PR chip (`GitPullRequest` icon from `@lucide/svelte` + `#<number>`, `title="<owner>/<repo>#<number>"`, clickable via `handleLinkClick`).
  - `apps/desktop/src/renderer/src/lib/composer-lists.ts` `(new)` & `apps/desktop/src/renderer/src/lib/composer-lists.test.ts` `(new)` — pure functions `detectListLine(value, cursorPos)`, `handleListShiftEnter(value, selectionStart, selectionEnd)`, `handleListTab(value, selectionStart, selectionEnd, outdent)`.
  - `apps/desktop/src/renderer/src/lib/components/chat/Composer.svelte` & `SkillComposerMirror.svelte` — wire list keyboard handlers, auto-grow (2 → 8 rows), mirror height/scroll sync, and contextual `Shift+Enter · next item` micro-hint in composer footer.
  - `apps/desktop/src/renderer/src/lib/stores/conversation-events.ts` & `code-session-events.ts` — update `turn.delta` / `code_session.turn_delta` to call `appendTextBlock`, and `turn.interrupted` / `turn.failed` / `code_session.turn_interrupted` / `code_session.turn_failed` to upsert `p.message` when present (or call `finalizeInFlightBlocks` locally if absent).
  - `apps/desktop/src/renderer/src/lib/turn-timeline.ts` `(new)` & `apps/desktop/src/renderer/src/lib/turn-timeline.test.ts` `(new)` — pure projection from `(blocks, contentMd, status)` into:
    - `plan` (pinned checklist if present),
    - `workSteps`: ordered array of `{ id, narrationMd?, toolCalls, thoughts, diffs, summaryLabel, status }`,
    - `finalResponseMd`: trailing prose after the last work block (or `contentMd` when no work steps),
    - `activeStatusLabel`: dynamic label while `status === 'streaming'` (e.g., *"Reading `orchestrator.ts`…"*, *"Running `pnpm test`…"*, *"Editing `Composer.svelte`…"*, *"Thinking…"*, fallback *"Working…"*),
    - `errorMessage`: from `{ kind: 'error' }` block (or legacy fallback).
  - `apps/desktop/src/renderer/src/lib/components/chat/TurnTimeline.svelte` `(new)` — shared Svelte 5 renderer for the work rail, pinned plan, collapsible step rows (with raw tool I/O, thoughts, and diffs), long-turn folding (> 4 steps), compact **Thread** folding, live status row, unboxed final response, and terminal `Stopped` / `Error` footer.
  - `apps/desktop/src/renderer/src/lib/components/chat/TimelineEntry.svelte` — render human messages through `MarkdownContent.svelte`, replace `ToolDrawer` with `TurnTimeline.svelte`, update `Copy` to use `extractFinalResponseMd`, sharpen visual hierarchy (human bubble contrast/hairline, turn spacing).
  - `apps/desktop/src/renderer/src/lib/components/code/CodeSessionCanvas.svelte` — replace inline duplicated message/streaming markup with `TurnTimeline.svelte` + shared visual styling matching `TimelineEntry.svelte`.
  - `apps/desktop/src/renderer/src/lib/components/chat/ConversationView.svelte`, `workbench/ThreadView.svelte`, and `apps/desktop/src/renderer/src/app.css` — refined vertical turn rhythm, hairline separation, and work-rail tokens for both `singularity-light` and `singularity-dark`.

### UI / Surface Sketch

```text
                                     ┌──────────────────────────────────────┐
                                     │ Check PR [PR #123] and fix tests:    │
                                     │ 1. Repro failure                     │
                                     │ 2. Patch and verify                  │
                                     └──────────────────────────────────────┘
                                                                        16:20

[Avatar]  Engineer · Claude Sonnet · 16:20
  │  Let me inspect the failing test and the PR diff first.
  │  ▸ Read 2 files · Ran `pnpm test`  (1.8s)
  │
  │  Found the race condition in the reducer; patching now.
  │  ▸ Edited `conversation-events.ts` · 1 file diff  (0.6s)
  │
  │  ● Running `pnpm test`…                           <-- only while streaming

Fixed the reducer race from [PR #123] and verified the full suite passes.
  - Finalized in-flight tool blocks on cancel/error
  - Added regression tests in `conversation-events.test.ts`

[Copy]                                                     [Reply in Thread]
```

Composer footer when cursor is on a list line:
```text
┌───────────────────────────────────────────────────────────────────────────┐
│ 1. First item                                                             │
│ 2. Second item█                                                           │
│ [/] [@]     Shift+Enter · next item                ● Sonnet 4.5  [Send]   │
└───────────────────────────────────────────────────────────────────────────┘
```

---

## 6. Ordered Milestones

1. **Milestone 1 — Shared Turn-Block Contracts & Pure Helpers:** Add `'text'` and `'error'` block variants, `'cancelled'` tool status, optional terminal `message` snapshots on WS payloads, and `turn-blocks.ts` helpers in `packages/contracts`.
   - *Owns:* `packages/contracts/src/conversations.ts`, `packages/contracts/src/ws.ts`, `packages/contracts/src/turn-blocks.ts`, `packages/contracts/src/turn-blocks.test.ts`, `packages/contracts/src/index.ts`
   - *Exit check:* `mise exec -- pnpm --filter @singularity/contracts build && mise exec -- pnpm --filter @singularity/contracts test` passes with unit tests for all 4 helpers and Zod schemas.

2. **Milestone 2 — Daemon Interleaving, Finalization & Crash Recovery** *(depends on M1; parallel with M3 & M4)*: Update both Bot and Code Session orchestrators to persist interleaved `'text'` blocks, finalize in-flight tools on cancel/error, emit structured `'error'` blocks (never mutating `contentMd`), broadcast finalized `message` snapshots, and update SQLite boot recovery to cancel in-flight tools.
   - *Owns:* `packages/storage/src/sqlite/provider.ts`, `packages/storage/src/sqlite/provider.test.ts`, `apps/daemon/src/orchestrator.ts`, `apps/daemon/src/code/code-session-orchestrator.ts`, `apps/daemon/src/**/*.test.ts`
   - *Exit check:* `mise exec -- pnpm --filter @singularity/storage test && mise exec -- pnpm --filter @singularity/daemon test` passes, verifying interleaved persistence, cancel/failure finalization, `Resume` cleanup, and crash recovery.

3. **Milestone 3 — GitHub PR Chips in Markdown** *(depends on M1; parallel with M2 & M4)*: Extend `markdown.ts` and `MarkdownContent.svelte` to recognize GitHub PR URLs and render clickable `#<number>` chips with `<owner>/<repo>#<number>` tooltips while keeping custom-labeled links and external-link safety intact.
   - *Owns:* `apps/desktop/src/renderer/src/lib/markdown.ts`, `apps/desktop/src/renderer/src/lib/markdown.test.ts`, `apps/desktop/src/renderer/src/lib/components/chat/MarkdownContent.svelte`
   - *Exit check:* `mise exec -- pnpm --filter @singularity/desktop test` passes markdown PR-chip unit tests (bare URLs, subpaths/anchors, custom labels, non-GitHub URLs, unsafe schemes).

4. **Milestone 4 — List-Aware Auto-Growing Composer** *(parallel with M1, M2, M3)*: Implement pure list-editing logic (`composer-lists.ts`), wire `Shift+Enter` continuation/empty-exit and `Tab`/`Shift+Tab` indent/outdent into `Composer.svelte`, add smooth auto-grow (up to 8 rows) synced with `SkillComposerMirror.svelte`, and show the contextual `Shift+Enter · next item` micro-hint only on list lines.
   - *Owns:* `apps/desktop/src/renderer/src/lib/composer-lists.ts`, `apps/desktop/src/renderer/src/lib/composer-lists.test.ts`, `apps/desktop/src/renderer/src/lib/components/chat/Composer.svelte`, `apps/desktop/src/renderer/src/lib/components/chat/SkillComposerMirror.svelte`
   - *Exit check:* `mise exec -- pnpm --filter @singularity/desktop test` passes all `composer-lists.test.ts` cases and `mise exec -- pnpm --filter @singularity/desktop typecheck` passes.

5. **Milestone 5 — Desktop Streaming Reducers, Shared `TurnTimeline` & Visual Polish** *(depends on M1, M2, M3)*: Update `conversation-events.ts` and `code-session-events.ts`, add `turn-timeline.ts` + `TurnTimeline.svelte`, unify `TimelineEntry.svelte` (including human message Markdown) and `CodeSessionCanvas.svelte`, and apply Light/Dark visual polish across `ConversationView.svelte`, `ThreadView.svelte`, and `app.css`.
   - *Owns:* `apps/desktop/src/renderer/src/lib/stores/conversation-events.ts`, `apps/desktop/src/renderer/src/lib/stores/conversation-events.test.ts`, `apps/desktop/src/renderer/src/lib/stores/code-session-events.ts`, `apps/desktop/src/renderer/src/lib/stores/code-session-events.test.ts`, `apps/desktop/src/renderer/src/lib/turn-timeline.ts`, `apps/desktop/src/renderer/src/lib/turn-timeline.test.ts`, `apps/desktop/src/renderer/src/lib/components/chat/TurnTimeline.svelte`, `apps/desktop/src/renderer/src/lib/components/chat/TimelineEntry.svelte`, `apps/desktop/src/renderer/src/lib/components/code/CodeSessionCanvas.svelte`, `apps/desktop/src/renderer/src/lib/components/chat/ConversationView.svelte`, `apps/desktop/src/renderer/src/lib/components/workbench/ThreadView.svelte`, `apps/desktop/src/renderer/src/app.css`
   - *Exit check:* Full workspace build, typecheck, and test suite pass, plus Light/Dark visual verification across all four chat surfaces.

---

## 7. Verification ("Done When")

### Automated Gates
- `mise exec -- pnpm build`
- `mise exec -- pnpm typecheck`
- `mise exec -- pnpm test`

### Behavioral Checks (Unit / Integration)
- `(M1)` `appendTextBlock` merges consecutive text deltas into one `'text'` block and starts a new `'text'` block after any `tool_call`, `thought`, or `diff` block.
- `(M1)` `finalizeInFlightBlocks` converts `'running'` `tool_call` (and nested `delegation.toolCalls`) statuses to `'cancelled'` or `'failed'` without altering already-completed/denied tools.
- `(M1)` `extractFinalResponseMd` returns only the trailing prose after the last work block on multi-step turns, and falls back to `contentMd` on text-only or legacy turns.
- `(M2)` Bot and Code Session orchestrators persist chronological `'text'` + `'tool_call'` + `'text'` sequences in `blocks_json` while keeping `contentMd` populated.
- `(M2)` Cancelling a Bot or Code Session turn mid-tool persists `status: 'interrupted'` with in-flight tools marked `'cancelled'` and broadcasts `message` in the interrupted payload.
- `(M2)` Failing a Bot or Code Session turn persists `status: 'failed'`, marks in-flight tools `'failed'`, appends a redacted `{ kind: 'error', message }` block, leaves `contentMd` free of `Error:` suffixes, and `Resume` strips the trailing `'error'` block.
- `(M2)` `markInFlightInterrupted` in `packages/storage` flips both `messages` and `code_messages` rows from `'streaming'` to `'interrupted'` and rewrites any `'running'` tool blocks in `blocks_json` to `'cancelled'`.
- `(M3)` `parseMarkdownBlocks` turns `https://github.com/org/repo/pull/123`, `.../pull/123/files`, and `[https://github.com/org/repo/pull/123](https://github.com/org/repo/pull/123)` into PR chip nodes (`#123`, `org/repo`), preserves custom-labeled links (`[fix PR](...)`) as regular links, and ignores non-GitHub URLs, bare `#123`, and non-`http(s)` schemes.
- `(M4)` `handleListShiftEnter` continues `- `, `* `, and numbered (`1. ` → `2. `, `9. ` → `10. `) lists preserving indentation, clears empty list markers on second `Shift+Enter`, and handles non-collapsed selections.
- `(M4)` `handleListTab` indents/outdents list lines by 2 spaces without interfering when `@`/`/` autocomplete is open.
- `(M5)` `conversation-events.ts` and `code-session-events.ts` interleave `'text'` blocks during live streaming and apply finalized `message` snapshots on `turn.interrupted` / `turn.failed` leaving zero `'running'` tools.
- `(M5)` `buildTurnTimeline` groups silent tool bursts into deterministic 1-line summaries, derives dynamic `activeStatusLabel` (with *"Working…"* fallback), keeps `thought` blocks collapsed inside their step, folds > 4 completed steps, collapses steps by default in `compact` **Thread** mode, and handles legacy rows with zero `'text'` blocks.

### Manual / Visual Checks
- Visually inspect rendered **Direct Chat**, **Channel**, **Thread** (`296–336px` Right Inspector), and **Code Session** views in both `singularity-light` and `singularity-dark` themes (via the `browser` subagent) against [06-ui-ux-design.md](../06-ui-ux-design.md):
  - Multi-step streaming turn shows dynamic live status row, discrete completed steps on the work rail, and unboxed final prose.
  - Cancelled and failed mid-turn states show zero orphaned spinners and clear terminal footers.
  - GitHub PR links render as compact clickable `#<number>` chips in both human and **Bot**/**Code Session** messages.
  - Composer auto-grows cleanly while typing a multi-line numbered list with `Shift+Enter`, shows the contextual `Shift+Enter · next item` hint only on list lines, and hides it when resting.
