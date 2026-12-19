# Attachments live on the Workspace filesystem

Chat **Attachments** are stored as conversation-scoped files under the **Workspace** root, with metadata on the message in SQLite. Base64 is used only when sending an ACP `image` block to a **Provider Profile**. This keeps **Attachment** bytes inspectable on disk, out of the message log and WebSocket stream, and aligned with [`ADR-0003`](./0003-swappable-storage-and-filesystem-boundary.md).

## Considered Options

- **Base64 on the message row**: Matches **Bot** avatar storage and the ACP image wire format, but inflates SQLite, HTTP, WebSocket, and **Session Handoff** payloads, and hides the file from native tools.
- **SQLite blobs**: Keeps bytes behind the repository boundary, and repeats the database-filesystem rejection in ADR-0003.
- **`shared/attachments/`**: Simple for **Bots** to read, and leaks **Direct Chat** files to every **Bot**.
- **App-internal files under `~/.singularity/`**: Keeps the **Workspace** tree clean, and is denied to isolated **Bots**, so every turn would need a second delivery path.

## Consequences

- **Direct Chat** **Attachments** stay out of `shared/`. Member **Bots** get read-only access to the conversation directory.
- The File Browser does not list `conversations/`. Humans open **Attachments** from the message through the daemon.
- ACP `resource_link` points at the stored file. Image pixels are a delivery copy on the turn, not a second persisted original.
