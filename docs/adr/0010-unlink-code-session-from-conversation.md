# Unlink Code Session from conversation

When a **Bot** launches a **Code Session** from a **Direct Chat**, **Channel**, or **Thread**, Singularity links it to both the **Bot** (for steering ownership) and the conversation (for chat visibility). Removing a **Code Session** from a chat's session list persists an explicit unlink that clears only the conversation link (`linkedConversationId = null`), while keeping the **Bot** link (`linkedBotId`), live execution, pending **Approvals**, and Code rail presence intact. Subsequent **Bot** steering respects the unlink and does not silently re-attach the **Code Session** to the conversation.

## Considered Options

- **View-only UI dismissal**: Keeps the conversation link in storage and hides the session in local UI state, risking stale client state across reloads and surprising resurfaces when status changes.
- **Archive from chat**: Archives the **Code Session** and cleans up managed **Worktrees**, which is destructive and can trigger dirty-**Worktree** prompts when the human only wanted to declutter a conversation.
- **Clear conversation link only (chosen)**: Durable across reloads, non-destructive even while running, and cleanly separates chat clutter management from **Bot** steering authority and **Code Session** lifecycle.

## Consequences

- Unlinking works immediately without a confirmation dialog, even when a **Code Session** is `running` or `waiting_approval`.
- Unlinked **Code Sessions** remain reachable in the global Code rail, `Cmd+K`, and as **Code Session References** in the chat composer.
- **Bot** steering continues to authorize solely against `linkedBotId` and never overwrites a cleared `linkedConversationId`.
