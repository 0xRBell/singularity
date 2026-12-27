> **Archived.** This spec is implemented. The code in `packages/*` and `apps/*` is the source of truth. Do not treat this file as current unless a task explicitly asks for it.

# Attachments in Direct Chats, Channels, and Threads

**One-liner:** Human-uploaded chat **Attachments** stored as conversation-scoped files on the **Workspace** filesystem with SQLite metadata—Singularity owns ingest validation, ACL isolation, expiry cleanup, and multimodal ACP delivery; **Provider Profiles** receive `resource_link` paths and bounded `image` blocks per turn.
**Status:** Implemented
**Depends on:** Phases 1–5 (`packages/contracts`, `packages/storage`, `packages/acp`, `apps/daemon`, `apps/desktop`). Independent of Phase 6/7 (**Code Sessions** / **Orchestration**)—can ship before or after them.
**References:** [GLOSSARY.md](../../GLOSSARY.md), [ADR-0001](../../docs/adr/0001-decoupled-local-daemon.md), [ADR-0002](../../docs/adr/0002-acp-first-provider-architecture.md), [ADR-0003](../../docs/adr/0003-swappable-storage-and-filesystem-boundary.md), [ADR-0007](../../docs/adr/0007-attachments-live-on-the-workspace-filesystem.md), [01-acp-and-providers.md](./01-acp-and-providers.md), [02-bots-collaboration-and-filesystem.md](./02-bots-collaboration-and-filesystem.md), [05-persistence-and-daemon-api.md](./05-persistence-and-daemon-api.md), [ui-principles.md](../ui-principles.md).

---

## 1. Non-Goals & Scope Fence
- Do **NOT** add **Attachments** to **Code Session** composers or **Connector** inbound messages in v1 (out of scope until those surfaces opt in).
- Do **NOT** allow **Bots** to upload **Attachments** in v1.
- Do **NOT** add "attach existing **Workspace** path" ingress in v1 (composer upload via file picker, drag-and-drop, and paste only).
- Do **NOT** store raw file bytes or base64 in SQLite, HTTP message JSON responses, WebSocket payloads, **Session Handoff** archives, or lifecycle hook payloads (`ADR-0007`).
- Do **NOT** accept SVG, Office binaries (`.docx`, `.xlsx`, `.pptx`), archives (`.zip`, `.tar`, `.gz`), executables, or non-UTF-8 binaries in v1.
- Do **NOT** inline text file bodies or extract PDF text into ACP prompts or the `messages_fts` search index in v1 (`Cmd+K` indexes filenames only; **Bots** read text/PDF files from the **Workspace** path).
- Do **NOT** build an in-app PDF viewer in v1 (images open in an in-app lightbox; PDFs and text files open in the OS default app via `SingularityBridge.openAttachment`).
- Do **NOT** change **Bot** avatar storage (avatars remain small data URLs on the **Bot** record, unrelated to chat **Attachments**).
- Do **NOT** add `sharp` or native npm image bindings to `apps/daemon` (use the portable `ImageProcessor` seam backed by macOS `/usr/bin/sips`).

---

## 2. Invariants & Security Boundaries
Every rule below is a hard Pass/Fail invariant:

1. **Workspace tenancy & storage boundary:** Every new table (`attachments`, `attachment_deliveries`) carries `workspace_id` FK referencing `workspaces(id) ON DELETE CASCADE`. Only `packages/storage` queries SQLite (ADR-0003). Bytes live exclusively under `<workspaceRoot>/conversations/<conversationId>/attachments/<attachmentId>/<safeFilename>`.
2. **Magic-byte payload validation & hard limits:**
   - **Accepted images:** `png`, `jpeg`, `webp`, `gif` (verified by magic bytes); `heic` / `heif` (verified by magic bytes, converted to `image/jpeg` on ingest via `ImageProcessor`).
   - **Accepted documents:** `application/pdf` (verified by `%PDF-` magic bytes).
   - **Accepted text-like:** UTF-8 Markdown, source code, CSV, JSON, YAML, logs, and plain text (valid UTF-8 decode, zero NUL bytes, and no rejected binary/SVG signature).
   - **Rejected:** SVG (even though UTF-8 text—reject `<svg` / `image/svg+xml`), Office binaries, archives, executables, and non-UTF-8 binaries. Never trust filename extensions alone.
   - **Hard caps:** **10 MB** per **Attachment**, **8 Attachments** per message, **25 MB** total per message (enforced both client-side before send and server-side on upload and send).
   - **Filename sanitization:** Sanitize original filename to a single safe path segment (`assertPathWithin`, stripping path separators, `..`, control chars, NUL bytes; fallback `attachment.<ext>`). Bytes are keyed by `attachmentId` so duplicate filenames on one message never collide.
3. **Conversation-scoped ACL & sandbox isolation (`ExecutionIsolator`):**
   - `conversations/<directChatId>/attachments/**` → **Read-only** for that **Direct Chat**'s **Bot**; **Denied** for all other **Bots**.
   - `conversations/<channelOrThreadId>/attachments/**` → **Read-only** for member **Bots** of that **Channel** or parent **Channel**; **Denied** for non-member **Bots**.
   - **Bots** MUST NEVER write, rename, or delete any file under `conversations/**`. `~/.singularity/**` remains denied.
   - `delegate_to_bot` grants the target **Bot** read-only access to **only the specific forwarded Attachment files** for that turn—not the rest of the originating conversation directory.
4. **File Browser & Desktop isolation:**
   - `packages/storage/src/filesystem.ts` File Browser listing and workspace file search MUST exclude `conversations/` (humans open **Attachments** from the message timeline).
   - `apps/desktop` renderer reads bytes strictly via `GET /attachments/:id` (control plane `43010`, Bearer token)—never directly from the **Workspace** filesystem. Opening PDFs/text files in the OS default app goes through `SingularityBridge.openAttachment` in the Electron main process (authenticated fetch to temp + `shell.openPath`).
5. **Immutability, atomic binding & cleanup:**
   - Staged **Attachments** (`message_id IS NULL`) expire **24 hours** after upload (`expires_at`). Removing a composer chip deletes both the DB row and file immediately.
   - Binding staged **Attachments** to a message on `POST /conversations/:id/messages` MUST run inside one SQLite transaction verifying that every `attachmentId` belongs to `workspaceId` + `conversationId`, has `message_id IS NULL`, has not expired, and satisfies the 8-file / 25-MB message caps.
   - Once bound to a message, an **Attachment** is immutable and belongs to exactly one message. Deleting a **Channel** deletes its messages, `attachments` / `attachment_deliveries` rows, and on-disk `conversations/<id>/attachments/` files (including **Threads** under that **Channel**).
6. **ACP multimodal delivery & hook integrity:**
   - Every **Bot** turn with **Attachments** sends: (1) text naming each **Attachment**, MIME type, and **Workspace** path, (2) an ACP `resource_link` (`file://…`) for every **Attachment**, and (3) an ACP `image` block (base64 delivery copy resized to <= 2048 px long edge and <= 4 MB; original stays untouched on disk) only when `ProviderProfile.supportsMultimodal === true`.
   - Image pixel blocks in one turn stay within the 8-**Attachment** / 25-MB caps; any overflow still receives paths and `resource_link`s.
   - `attachment_deliveries` rows are written **only when a Bot turn completes successfully** (failed/interrupted turns do not mark attachments delivered).
   - `on_message` and `before_turn` lifecycle hooks receive **Attachment** metadata only (`id`, `filename`, `mimeType`, `byteSize`)—never bytes or base64. `before_turn` may rewrite prompt text, and Singularity attaches `resource_link` and `image` blocks *after* `before_turn` runs so hooks cannot strip them.

---

## 3. Data & Contract Changes

### 3.1 SQLite Migration (Next Sequential Version in `packages/storage/src/sqlite/migrations.ts`)

| Table | Column | SQLite Type / Values | Default / Nullability / Notes |
| --- | --- | --- | --- |
| `attachments` `(new)` | `id` | `TEXT PRIMARY KEY` | UUID |
| `attachments` | `workspace_id` | `TEXT NOT NULL` | FK `workspaces(id) ON DELETE CASCADE` |
| `attachments` | `conversation_id` | `TEXT NOT NULL` | FK `conversations(id) ON DELETE CASCADE` (a **Thread** uses its own `conversation_id`) |
| `attachments` | `message_id` | `TEXT` | Nullable FK `messages(id) ON DELETE CASCADE` (`NULL` while staged) |
| `attachments` | `filename` | `TEXT NOT NULL` | Sanitized single path segment (e.g., `screenshot.jpg` after HEIC→JPEG) |
| `attachments` | `mime_type` | `TEXT NOT NULL` | Detected MIME (`image/png`, `image/jpeg`, `image/webp`, `image/gif`, `application/pdf`, `text/plain`, `text/markdown`, etc.) |
| `attachments` | `kind` | `TEXT NOT NULL` | `'image' \| 'pdf' \| 'text'` |
| `attachments` | `byte_size` | `INTEGER NOT NULL` | Stored file size in bytes (<= 10,485,760) |
| `attachments` | `relative_path` | `TEXT NOT NULL` | `conversations/<conversationId>/attachments/<id>/<filename>` |
| `attachments` | `created_at` | `TEXT NOT NULL` | ISO-8601 UTC |
| `attachments` | `expires_at` | `TEXT` | Nullable ISO-8601 UTC (`created_at + 24h` while staged; cleared to `NULL` on bind) |
| `attachment_deliveries` `(new)` | `workspace_id` | `TEXT NOT NULL` | FK `workspaces(id) ON DELETE CASCADE` |
| `attachment_deliveries` | `attachment_id` | `TEXT NOT NULL` | FK `attachments(id) ON DELETE CASCADE` |
| `attachment_deliveries` | `bot_id` | `TEXT NOT NULL` | FK `bots(id) ON DELETE CASCADE` |
| `attachment_deliveries` | `conversation_id` | `TEXT NOT NULL` | FK `conversations(id) ON DELETE CASCADE` |
| `attachment_deliveries` | `delivered_at` | `TEXT NOT NULL` | ISO-8601 UTC; `PRIMARY KEY (attachment_id, bot_id)` |
| `messages` *(altered)* | `attachment_names` | `TEXT NOT NULL` | Default `''`; space-separated filenames of bound **Attachments** set atomically on send |

**Required indexes & FTS trigger update:**
- `CREATE INDEX IF NOT EXISTS idx_attachments_conversation_message ON attachments(conversation_id, message_id, created_at);`
- `CREATE INDEX IF NOT EXISTS idx_attachments_staged_expiry ON attachments(expires_at) WHERE message_id IS NULL;`
- `CREATE INDEX IF NOT EXISTS idx_attachment_deliveries_bot_conv ON attachment_deliveries(bot_id, conversation_id);`
- Update `trg_messages_fts_insert` and `trg_messages_fts_update` so `messages_fts.content_md` indexes `trim(new.content_md || ' ' || new.attachment_names)` (backfilling existing rows cleanly on migration).

### 3.2 Contracts (`packages/contracts`)

| File / Schema | Change | Exact Values / Shape |
| --- | --- | --- |
| `conversations.ts` — `AttachmentKindSchema` `(new)` | New enum | `z.enum(['image', 'pdf', 'text'])` |
| `conversations.ts` — `AttachmentSchema` `(new)` | New schema | `{ id, workspaceId, conversationId, messageId: string \| null, filename, mimeType, kind, byteSize, createdAt, expiresAt: string \| null }` (note: never exposes raw bytes, base64, or host absolute path) |
| `conversations.ts` — `MessageSchema` | Extend object | Add `attachments: z.array(AttachmentSchema).default([])` |
| `conversations.ts` — `SendMessageInputSchema` | Relax & extend | Add `attachmentIds: z.array(z.string().min(1)).max(8).default([])`; refine so `contentMd.trim().length > 0 \|\| attachmentIds.length > 0` (allows Attachment-only messages) |
| `conversations.ts` — `UploadAttachmentResponseSchema` `(new)` | New schema | `{ attachment: AttachmentSchema }` |
| `ws.ts` — `MessageCreatedPayloadSchema` | Inherits `MessageSchema` | Automatically carries `message.attachments` metadata (zero bytes/base64) |

### 3.3 Daemon REST API (`apps/daemon`, control plane `43010`, Bearer auth)

| Endpoint | Request Payload | Response (`2xx`) / Error Codes |
| --- | --- | --- |
| `POST /conversations/:id/attachments` | `multipart/form-data` with single `file` field | `201 { attachment }`; `400` missing file / invalid multipart; `404` unknown conversation; `413` > 10 MB; `415` disallowed magic bytes / SVG / non-UTF-8 binary / unsupported HEIC on non-macOS; `422` staged count/size exceeds limit |
| `DELETE /conversations/:id/attachments/:attachmentId` | — | `200 { deleted: true }`; `404` unknown; `409` if already bound to a sent message (`message_id IS NOT NULL`) |
| `GET /attachments/:id` | — | `200` raw file bytes with `Content-Type: <mime_type>`, `Content-Disposition: inline; filename="<safe>"`, `Cache-Control: private, max-age=3600`, `X-Content-Type-Options: nosniff`; `404` if missing or expired |
| `POST /conversations/:id/messages` *(extended)* | `{ contentMd, attachmentIds? }` | `201/202` message with bound `attachments[]`; `400` empty text & empty `attachmentIds`, or invalid/wrong-conversation `attachmentId`; `409` already bound or expired `attachmentId`; `422` > 8 attachments or > 25 MB total |
| `GET /conversations/:id/messages` *(extended)* | Existing pagination query | Each message includes `attachments: Attachment[]` |

---

## 4. State Transitions & Edge Cases

### Lifecycle
`staged (message_id = NULL, expires_at = +24h)` --(composer chip removed OR 24h expiry sweeper)--> `deleted (row + file removed)`
`staged` --(atomic bind in POST /messages)--> `bound (immutable, expires_at = NULL)` --(Bot turn completes)--> `delivered (per-Bot row in attachment_deliveries)` --(Channel deleted)--> `deleted (row + file removed)`

### Edge Cases & Failure Modes

| Scenario | Expected Behavior |
| --- | --- |
| File has `.png` extension but contains SVG, ZIP, or executable bytes | Reject on upload with `415` based on magic-byte & SVG signature inspection; write nothing to disk or SQLite. |
| HEIC / HEIF image uploaded on macOS vs. non-macOS host | On macOS, `SipsImageProcessor` converts to JPEG before storing (`mime_type = 'image/jpeg'`, `.jpg` filename, checked against 10 MB cap after conversion). On non-macOS without a configured backend, reject with `415` naming HEIC conversion unavailability. |
| Two files with identical filename (e.g., `image.png`) pasted onto one message | Store under separate `<attachmentId>/image.png` directories; both bind cleanly with zero overwrite. |
| User sends message with `attachmentIds` and empty `contentMd` | Valid; persist `content_md = ''`, bind attachments, index `attachment_names` in `messages_fts`, render without an empty text bubble. |
| Attachment uploaded to a **Channel** with no `@mention`, `@all`, or default responder | Message persists with its **Attachments**; no **Bot** turn starts; on a later `@bot` mention in that **Channel**, that **Bot** receives all previously unseen **Attachments** in the conversation. |
| `POST /messages` passes an `attachmentId` from another conversation, already bound to another message, or expired | Reject atomically inside the transaction (`400` cross-conversation / `409` already bound or expired); create no message and bind zero attachments. |
| Staged file abandoned in composer (user closes app or switches chats) | Daemon runs staged-expiry sweeper on startup and hourly interval, deleting expired (`expires_at <= now`, `message_id IS NULL`) DB rows and on-disk directories. |
| File write succeeds on upload, DB insert fails (or vice versa) | Clean up the orphaned file on DB error so no orphan bytes remain under `conversations/`. |
| **Provider Profile** has `supportsMultimodal === false` | Message still sends and renders; ACP prompt includes text list + `resource_link` blocks + short note that image pixels were omitted; no `image` blocks sent. |
| Image exceeds 2048 px on long edge or > 4 MB when building ACP `image` block | `ImageProcessor` generates an in-memory/temp delivery copy resized/compressed to <= 2048 px and <= 4 MB for the JSON-RPC payload; original file on disk stays untouched. |
| **Bot** turn receives > 8 unseen **Attachments** (or > 25 MB of unseen images) accumulated across prior silent messages | Attach image pixel blocks up to the 8-image / 25-MB per-turn cap (newest first); include text listing and `resource_link` for all remaining unseen **Attachments**. |
| **Bot** turn crashes, times out, or is stopped mid-turn | Do NOT insert `attachment_deliveries` rows; Retry or the next turn automatically re-delivers those unseen **Attachments**. |
| **Thread** starts off a parent message that has **Attachments** | First **Bot** turn in the **Thread** receives the parent message's **Attachments** (plus any new **Thread** **Attachments**). |
| `delegate_to_bot` forwards a triggering human turn that had **Attachments** | Target **Bot**'s `IsolationPolicy` grants read-only access to those exact **Attachment** file paths only (never the whole originating conversation dir) and delivers them in the delegation turn. |
| **Session Handoff** occurs on a conversation with **Attachments** | `buildHandoffContextPack` lists filenames and **Workspace** paths for messages in the handoff window (never embedding bytes/base64); ACP `image` pixels are sent only for **Attachments** on the current triggering message. |
| `before_turn` lifecycle hook rewrites prompt text | Hook receives metadata only; Singularity appends `resource_link` and `image` blocks *after* `before_turn` completes so hooks cannot strip them. |
| **Channel** is deleted (`deleteChannel`) | Deletes the **Channel**, its **Threads**, messages, `attachments`/`attachment_deliveries` rows, and removes `conversations/<id>/` directories for every deleted conversation ID. |
| Upload chip still in progress or failed when user hits Send | Composer blocks Send until every remaining chip finishes uploading or is dismissed; failed chips show inline Retry and Dismiss actions. |

---

## 5. Exact Touchpoints (Files / Tools / UI)

### Reuse / Extend (Do Not Duplicate)
- **Contracts:** `packages/contracts/src/conversations.ts` (`SendMessageInputSchema`, `MessageSchema`), `packages/contracts/src/providers.ts` (`supportsMultimodal`), `packages/contracts/src/ws.ts` (`MessageCreatedPayloadSchema`).
- **Storage & filesystem:** `packages/storage/src/repositories.ts` (`StorageRepositories`, `ConversationRepository.deleteChannel`, `MessageRepository.search`), `packages/storage/src/sqlite/{migrations.ts,provider.ts}`, `packages/storage/src/filesystem.ts` (`WorkspaceFilesystemPaths`, `assertPathWithin`, file tree & search walkers).
- **ACP & isolation:** `packages/acp/src/session.ts` (`prompt()`), `packages/acp/src/driver.ts` (`supportsMultimodal`), `packages/acp/src/isolator.ts` (`IsolationPolicy`, `buildSeatbeltProfile`), `packages/acp/src/handoff.ts` (`buildHandoffContextPack`).
- **Daemon:** `apps/daemon/src/orchestrator.ts` (`TurnOrchestrator` turn building, Retry, Resume, `ping_bot`, `delegate_to_bot`, handoff), `apps/daemon/src/plugin-manager.ts` (`on_message`, `before_turn`), `apps/daemon/src/routes/conversations.ts`, `apps/daemon/src/server.ts`.
- **Desktop:** `apps/desktop/src/preload/{index.ts,index.d.ts}` (`SingularityBridge`), `apps/desktop/src/main/index.ts` (IPC handlers), `apps/desktop/src/renderer/src/lib/api/client.ts`, `apps/desktop/src/renderer/src/lib/stores/conversations.svelte.ts`, `apps/desktop/src/renderer/src/lib/components/chat/*`.

### Packages / Files to Modify or Create
- **`packages/contracts`:** Edit `conversations.ts`, `index.ts`.
- **`packages/storage`:** Edit `repositories.ts` (add `AttachmentRepository` interface), `sqlite/migrations.ts` (next sequential migration), `sqlite/provider.ts` (implement `AttachmentRepository`, transactional bind on message creation, `messages` hydration with `attachments[]`, `deleteChannel` filesystem cleanup), `filesystem.ts` (add `conversationsDir` path helper, `resolveConversationAttachmentPath`, exclude `conversations/` from File Browser tree & workspace file search).
- **`packages/acp`:**
  - Edit `session.ts` (add `PromptContentBlock` union: `text` | `resource_link` | `image`; extend `prompt(content: string | PromptContentBlock[], turnId?: string)`).
  - Edit `isolator.ts` (add `readOnlyPaths: string[]` to `IsolationPolicy` for conversation attachment dirs & delegated single-file grants; ensure `conversations/**` stays strictly read-only for **Bots** and denied for non-member **Bots**).
  - Edit `handoff.ts` (include attachment filenames + **Workspace** paths in `buildHandoffContextPack` without bytes).
- **`apps/daemon`:**
  - Add `src/attachments/image-processor.ts` `(new)` (`ImageProcessor` interface + `SipsImageProcessor` macOS `/usr/bin/sips` implementation for HEIC→JPEG and <=2048px/<=4MB resize + unsupported-platform fallback).
  - Add `src/attachments/payload-validator.ts` `(new)` (magic-byte sniffing for PNG/JPEG/WebP/GIF/HEIC/PDF, SVG/archive/executable rejection, strict UTF-8 / NUL-byte check, single-segment filename sanitizer).
  - Add `src/attachments/sweeper.ts` `(new)` (startup + hourly expired staged-attachment cleanup).
  - Add `src/routes/attachments.ts` `(new)` (`POST /conversations/:id/attachments`, `DELETE /conversations/:id/attachments/:attachmentId`, `GET /attachments/:id`).
  - Edit `src/routes/conversations.ts` (pass `attachmentIds` on send, return `attachments[]`), `src/orchestrator.ts` (multimodal prompt builder, unseen delivery tracking written on turn completion, Thread parent inheritance, `ping_bot`, `delegate_to_bot` single-file read grant, Retry/Resume, `on_message` / `before_turn` hook ordering), `src/server.ts` (mount attachment routes + start sweeper).
- **`apps/desktop`:**
  - Edit `src/preload/index.ts`, `src/preload/index.d.ts`, `src/main/index.ts` (add `openAttachment(attachmentId, filename)` IPC fetching from daemon `GET /attachments/:id` to temp + `shell.openPath`).
  - Edit `src/renderer/src/lib/api/client.ts` (`uploadAttachment`, `deleteStagedAttachment`, `getAttachmentBlobUrl`, `sendMessage` with `attachmentIds`), `src/renderer/src/lib/stores/conversations.svelte.ts`, `src/renderer/src/lib/components/chat/*` (composer picker/drop/paste + chip row, timeline previews/chips without empty bubble).
  - Add `src/renderer/src/lib/components/chat/AttachmentLightbox.svelte` `(new)` (in-app image lightbox with Escape/click-outside close and download/open affordance).

### UI / Surface Contract (`apps/desktop`)
Follows [ui-principles.md](../ui-principles.md) (hairline borders, neutral surfaces, Light and Dark):
- **Composer (Direct Chat, Channel, Thread):** Attach button (file picker), full-composer drag-and-drop overlay, and clipboard paste (images/files). Removable thumbnail/chip strip sits directly above the textarea showing upload progress, inline client-side limit error banners, and Retry/Dismiss on failed chips. Send stays disabled while any chip is uploading or failed; Attachment-only sends are enabled once all chips succeed.
- **Timeline:** Human messages keep their existing bubble; images render as crisp inline thumbnails (max aspect-preserved grid); PDFs and text files render as compact filename + size chips; Attachment-only messages render previews/chips cleanly with **no empty text bubble**.
- **Open actions:** Clicking an image opens `AttachmentLightbox.svelte` (authenticated blob from `GET /attachments/:id`); clicking a PDF or text chip invokes `window.singularity.openAttachment(id, filename)`.
- **`Cmd+K` Search:** Matching **Attachment** filenames return the parent message hit via existing `messages_fts` search results.

---

## 6. Ordered Milestones
Shared contracts and storage land first (M1), enabling clean vertical slices afterward. Each milestone builds, typechecks, and passes tests independently.

1. **Milestone 1 — Contracts, Storage Migration, Attachment Repository & File Browser Exclusion:** Add `AttachmentSchema` / `SendMessageInputSchema` updates in `packages/contracts`, add the next sequential SQLite migration (`attachments`, `attachment_deliveries`, `messages.attachment_names`, updated `messages_fts` triggers), implement `AttachmentRepository` + transactional send-bind + `deleteChannel` file cleanup in `packages/storage`, and exclude `conversations/` from `filesystem.ts` File Browser & file search.
   - *Owns:* `packages/contracts/src/**`, `packages/storage/src/**`
   - *Exit check:* Storage tests verify migration upgrade, transactional bind (rejecting cross-conversation/expired/already-bound IDs), `messages_fts` filename search hits, `conversations/` File Browser exclusion, and `deleteChannel` removing on-disk attachment directories.

2. **Milestone 2 — Payload Validation, `ImageProcessor` (`sips`), Staging/Download Routes & Expiry Sweeper** *(depends on M1; parallel with M3)*: Implement magic-byte/UTF-8 validator (rejecting SVG/Office/zip/executables), `ImageProcessor` (`SipsImageProcessor` on macOS), `/conversations/:id/attachments` + `/attachments/:id` routes, and the 24h expiry sweeper.
   - *Owns:* `apps/daemon/src/attachments/**` `(new)`, `apps/daemon/src/routes/attachments.ts` `(new)`, `apps/daemon/src/routes/conversations.ts`, `apps/daemon/src/server.ts`
   - *Exit check:* Route/unit tests verify magic-byte spoofing rejection (`415`), SVG rejection (`415`), size/count limits (`413`/`422`), HEIC→JPEG conversion, duplicate filename isolation, staged delete (`200` staged / `409` bound), expiry sweep cleanup, and authenticated `GET /attachments/:id`.

3. **Milestone 3 — ACP Multimodal Prompt Blocks, Read-Only Isolation & Handoff Context** *(depends on M1; parallel with M2)*: Extend `packages/acp/src/session.ts` `prompt()` for `text` + `resource_link` + `image` blocks, extend `isolator.ts` for read-only conversation attachment dirs and delegated single-file grants, and update `handoff.ts` (`buildHandoffContextPack`) to list attachment filenames & paths without bytes.
   - *Owns:* `packages/acp/src/session.ts`, `packages/acp/src/isolator.ts`, `packages/acp/src/handoff.ts`, `packages/acp/src/__tests__/**`
   - *Exit check:* ACP unit tests prove `session/prompt` emits valid `text` + `resource_link` + `image` blocks, Seatbelt profiles grant read-only access strictly to member conversation dirs (or single delegated file) while denying write and non-member dirs, and handoff packs list paths with zero base64.

4. **Milestone 4 — Orchestrator Multimodal Delivery, Unseen Tracking & Lifecycle Hooks** *(depends on M2 & M3)*: Wire `TurnOrchestrator` for multimodal prompt assembly (`supportsMultimodal` check, <=2048px/<=4MB delivery resize, 8-image/25-MB pixel cap), unseen-attachment delivery tracking written only on turn completion, Thread parent attachment inheritance, `ping_bot`, `delegate_to_bot` single-file scoping, Retry/Resume re-delivery, and `on_message`/`before_turn` metadata + post-hook block attachment.
   - *Owns:* `apps/daemon/src/orchestrator.ts`, `apps/daemon/src/plugin-manager.ts`, `apps/daemon/src/attachments/delivery.test.ts` `(new)`
   - *Exit check:* Daemon integration tests prove unseen attachments in silent Channel messages deliver on a later `@bot` mention, failed turns do not mark attachments delivered (Retry re-delivers), `supportsMultimodal: false` omits pixels cleanly, `delegate_to_bot` isolates read access to forwarded files only, and `before_turn` cannot strip `resource_link`/`image` blocks.

5. **Milestone 5 — Desktop Composer Upload, Timeline Previews, Lightbox & OS Open Bridge** *(depends on M2; can start once M2 routes exist and finish integration with M4)*: Add `openAttachment` IPC in Electron main/preload, add upload/delete/blob API client methods, build composer picker/drag-drop/paste + progress/retry/dismiss chip strip, render timeline image previews & PDF/text chips without empty bubbles, add `AttachmentLightbox.svelte`, and verify `Cmd+K` filename search jumps to the message.
   - *Owns:* `apps/desktop/src/**`
   - *Exit check:* Desktop unit/store tests pass and Light + Dark visual checks against the current desktop UI in `apps/desktop` confirm composer chips (uploading/error/ready), timeline image/chip rendering, attachment-only messages, and lightbox.

---

## 7. Verification ("Done When")

### Automated Gates
- `mise exec -- pnpm build`
- `mise exec -- pnpm typecheck`
- `mise exec -- pnpm test`

### Behavioral Checks (Unit / Integration)
- `(M1)` Next sequential SQLite migration upgrades cleanly; `POST /messages` binds attachments atomically and rejects cross-conversation (`400`), already-bound (`409`), or expired (`409`) IDs; `messages_fts` matches bound attachment filenames in `Cmd+K` search; File Browser excludes `conversations/`; `deleteChannel` deletes DB rows and on-disk attachment directories for the channel and its threads.
- `(M2)` Magic-byte validation accepts PNG/JPEG/WebP/GIF/HEIC(→JPEG)/PDF/UTF-8 text and rejects spoofed extensions, SVG, ZIP, Office binaries, executables, and non-UTF-8 binaries (`415`); enforces 10 MB/file (`413`), 8 files/msg (`422`), and 25 MB/msg (`422`); duplicate filenames do not overwrite; staged removal deletes file immediately; bound deletion returns `409`; expiry sweeper removes >24h staged files.
- `(M3)` `session/prompt` sends `text`, `resource_link` (`file://`), and `image` blocks; Seatbelt profile grants read-only access to member conversation attachment dirs (and single forwarded file on `delegate_to_bot`) while denying writes, non-member conversations, and `~/.singularity/**`; `buildHandoffContextPack` includes filenames/paths with zero base64.
- `(M4)` Unseen **Attachments** from silent **Channel** messages deliver on later `@bot` mention or `ping_bot`; **Thread** first turn receives parent message **Attachments**; `supportsMultimodal: false` sends paths + `resource_link` + note without `image` blocks; oversized images resize to <=2048 px / <=4 MB without mutating the original file; failed/interrupted turns do NOT record `attachment_deliveries` so Retry re-delivers; `before_turn` receives metadata only and cannot strip `image`/`resource_link` blocks; WebSocket `message.created` contains metadata only (no bytes/base64).
- `(M5)` Composer blocks Send during active/failed uploads, supports Retry/Dismiss on failed chips, allows Attachment-only messages, renders no empty text bubble, opens images in `AttachmentLightbox`, and opens PDFs/text via `SingularityBridge.openAttachment` without renderer filesystem access.

### Manual / Visual Checks
- Visually verify composer chip states (uploading, ready, failed), timeline image previews, PDF/text chips, Attachment-only messages, and `AttachmentLightbox` in **both Light and Dark themes** via the `browser` subagent against the current desktop UI in `apps/desktop`.
