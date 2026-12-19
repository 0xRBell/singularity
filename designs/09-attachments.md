# Attachments in Direct Chats, Channels, and Threads

This document specifies how a human adds an **Attachment** to a message in a **Direct Chat**, **Channel**, or **Thread**, how those bytes are stored, and how **Bots** receive them. Canonical vocabulary is [`GLOSSARY.md`](../GLOSSARY.md). The storage split is [`ADR-0003`](../docs/adr/0003-swappable-storage-and-filesystem-boundary.md). The Attachment persistence decision is [`ADR-0007`](../docs/adr/0007-attachments-live-on-the-workspace-filesystem.md).

**Code Session** composers and **Connector** inbound messages are out of scope until those surfaces exist. **Bots** do not upload **Attachments** in v1.

---

## 1. Product Contract

An **Attachment** is part of the message it was uploaded onto. After send it is:

1. Visible in the conversation timeline.
2. Durable across reload, `Cmd+K` filename search, **Session Handoff**, Resume, and Retry.
3. Delivered to the **Bot** that is supposed to act on it.

A message is valid with **Attachments** and empty text. Channel wake rules stay unchanged: a **Channel** message without `@mention`, `@all`, or a configured default responder does not start a **Bot** turn. When a **Bot** does run, it receives the **Attachments** it has not yet been given.

v1 ingress is composer upload only: file picker, drag-and-drop, and paste. Pointing at an existing **Workspace** path waits.

---

## 2. Allowed Payloads

| Kind | Accepted | Detection |
| --- | --- | --- |
| Image | `png`, `jpeg`, `webp`, `gif` | Magic bytes |
| Image | HEIC / HEIF | Magic bytes, then convert to JPEG on ingest |
| Document | PDF | Magic bytes |
| Text-like | UTF-8 Markdown, source, CSV, JSON, YAML, logs, and plain text | UTF-8 decode, no NUL bytes, and no rejected binary signature |

Rejected in v1: SVG, Office binaries, zips and other archives, executables, and non-UTF-8 binaries.

Limits:

- 10 MB per **Attachment**
- 8 **Attachments** per message
- 25 MB total per message

The composer rejects anything over those limits before send. Type checks use magic bytes for images and PDFs. Extension alone is not trusted.

---

## 3. Storage

**Attachment** bytes live on the **Workspace** filesystem. SQLite stores metadata only. Base64 is the ACP image wire format for a turn. It is not the store, the HTTP message payload, or the WebSocket payload.

```text
~/Singularity/
├── conversations/
│   └── <conversationId>/
│       └── attachments/
│           └── <attachmentId>/
│               └── <safeFilename>
├── shared/
├── bots/
└── services/
```

A **Thread** uses its own conversation id. Staged files that are not yet bound to a message live in that same conversation directory.

Each **Attachment** record carries:

- `id`, `workspaceId`, `conversationId`
- `messageId` (null while staged)
- `filename`, `mimeType`, `byteSize`
- `createdAt`, `expiresAt` (staged only)

The original filename is sanitized to a single path segment. Bytes are addressed by `attachmentId`, so two files with the same name on one message do not collide.

The File Browser does not list `conversations/`. Humans open an **Attachment** from the message. Deleting a **Channel** deletes its messages and their **Attachment** files. An **Attachment** is immutable after send and belongs to one message.

Staged **Attachments** expire 24 hours after upload if they are never bound to a message. Removing a composer chip deletes that staged file immediately.

Avatar images stay on the **Bot** record as small data URLs. That path is unrelated to chat **Attachments**.

---

## 4. Access Control

| Path | Member **Bot** of that conversation | Other **Bot** | Human |
| --- | --- | --- | --- |
| `conversations/<directChatId>/attachments/**` | Read-only for that **Direct Chat**'s **Bot** | Denied | Read via daemon |
| `conversations/<channelOrThreadId>/attachments/**` | Read-only for member **Bots** | Denied | Read via daemon |

**Bots** cannot write, rename, or delete **Attachment** files. `IsolationPolicy` and Seatbelt profiles grant read-only access to the conversation directories a **Bot** belongs to. `~/.singularity/**` stays denied.

A `delegate_to_bot` turn grants the target **Bot** read access to the specific forwarded **Attachment** files only. The rest of the originating conversation directory stays closed.

Desktop reads bytes through the authenticated daemon API, not by opening **Workspace** paths from the renderer.

---

## 5. Composer, Timeline, and Search

### 5.1 Composer

The Direct Chat, Channel, and Thread composers accept picker, drag-and-drop, and paste. Each added file uploads immediately into that conversation's staged directory. The composer shows a removable thumbnail or chip row above the textarea, with upload progress on the chip.

Send stays blocked until every remaining chip has finished uploading or been removed. A failed chip can be retried or dismissed. A message with only **Attachments** can be sent.

### 5.2 Timeline

Human messages keep their current bubble. Image **Attachments** render as inline previews. Text files and PDFs render as compact chips. An Attachment-only message renders with no empty text bubble.

Click opens the **Attachment**: images in an in-app lightbox; text files and PDFs with the OS default app. There is no in-app PDF viewer in v1.

### 5.3 Search

`Cmd+K` matches **Attachment** filenames. File contents and PDF text stay out of the FTS index in v1. The message FTS document includes `content_md` plus the filenames of **Attachments** bound to that message.

---

## 6. Daemon API

All routes stay on the control plane (`43010`) behind the existing bearer token. Upload bodies are bounded by the per-message limits in §2.

- `POST /conversations/:id/attachments` — stage one file for that conversation; returns **Attachment** metadata
- `DELETE /conversations/:id/attachments/:attachmentId` — delete a staged **Attachment**
- `GET /attachments/:id` — download bytes for timeline preview, lightbox, or OS open
- `POST /conversations/:id/messages` — existing send, plus `attachmentIds`. `contentMd` may be empty when `attachmentIds` is non-empty
- `GET /conversations/:id/messages` — each message includes its `attachments` array

`message.created` WebSocket payloads include **Attachment** metadata. They do not include bytes or base64.

`SendMessageInput` today requires non-empty `contentMd`. That constraint is lifted for Attachment-only messages.

---

## 7. Delivery to Bots

Today `session/prompt` sends a single text block. ACP requires every agent to accept `text` and `resource_link`. Image blocks are optional and advertised as `promptCapabilities.image`, which Singularity already maps to `supportsMultimodal`.

On a **Bot** turn, Singularity builds a multimodal prompt:

1. Text that names each **Attachment**, its MIME type, and its **Workspace** path.
2. An ACP `resource_link` (`file://…`) for every **Attachment**.
3. For each image, an ACP `image` block when the **Provider Profile** supports images.

The original file stays on disk. The ACP `image` block uses a delivery copy capped at 2048 px on the long edge and about 4 MB. Base64 exists only inside that turn's JSON-RPC payload.

If the **Provider Profile** cannot accept images, the message still sends and still renders. The **Bot** receives the path and `resource_link`, plus a short prompt note that pixels were not sent.

Text files and PDFs are opened from the conversation path. v1 does not inline file bodies or extract PDF text into the prompt.

### 7.1 Which Attachments a turn receives

A **Bot** turn receives:

- **Attachments** on the triggering message
- Earlier **Attachments** in that conversation that this **Bot** has not yet received
- When a **Thread** starts, **Attachments** on the parent message
- On `ping_bot`, the same unseen-**Attachment** rule as any other turn in that **Channel** or **Thread**
- On `delegate_to_bot`, the **Attachments** the delegating **Bot** was given for the triggering human turn

Image pixels on one turn stay within the 8 **Attachment** / 25 MB caps. Paths and `resource_link`s can cover any remainder.

The daemon records which **Bot** has received which **Attachment** so a later mention can deliver a screenshot that was posted with no wake.

### 7.2 Session Handoff, Resume, and Retry

The **Session Handoff** pack lists **Attachment** filenames and **Workspace** paths for messages in the handoff window. Image pixels are re-sent only for **Attachments** on the current triggering message.

Resume and Retry re-deliver that message's **Attachments** the same way as the original turn.

The handoff archive transcript, when written, records **Attachment** names and paths. It does not embed bytes.

---

## 8. Lifecycle Hooks

`on_message` includes **Attachment** metadata: id, filename, MIME type, and size. It does not receive raw bytes or base64.

`before_turn` may rewrite the text prompt and may read **Attachment** metadata. Image and `resource_link` blocks are attached after the hook runs. A hook cannot strip them.

---

## 9. Implementation Seams

Work lands on the existing package boundaries:

- `packages/contracts` — `Attachment` schema, `attachmentIds` on send, message `attachments[]`
- `packages/storage` — **Attachment** repository, files under the **Workspace** conversation directory, FTS filename indexing, Channel-delete cleanup
- `packages/acp` — multimodal `session/prompt` content blocks; `supportsMultimodal` finally consulted at prompt time
- `apps/daemon` — staging, download, ACL, delivery tracking, handoff/resume/delegate/ping wiring, hook payloads
- `apps/desktop` — composer staging UI, timeline previews, lightbox, `Cmd+K` filename hits

Definition of done follows [`AGENTS.md`](../AGENTS.md): tests for allowlists, limits, ACL, delivery, and handoff; `mise exec -- pnpm build`, `typecheck`, and `test`; Light and Dark visual verification of composer chips, timeline previews, and the lightbox.
