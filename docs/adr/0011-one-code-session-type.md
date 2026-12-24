# One Code Session type

A parent **Code Session** and a child **Code Session** are the same kind of record. Singularity does not keep a separate Consult type, a read-only review role, or an Orchestrator mode. Every **Code Session** can spawn children, receive a **Brief**, and keep working after a turn ends. A **Bot** launches and steers a root **Code Session** and can read the tree; the **Bot** is not a parent in that tree.

## Considered Options

- **Collaborative children plus Consults**: Consults would finish after one result and run with a hard read-only sandbox. That split created two session types, two completion rules, and a review UX the human did not want.
- **Provider-native subagents as the tree**: Each **Driver** would own a different tree, and **Bots** would not see it ([ADR-0004](./0004-singularity-owns-the-code-session-tree.md)). Provider-native subagents stay a separate concern (SIN-7).
- **One Code Session type (chosen)**: Parent and child share spawn, messaging, **Worktree** isolation, and lifecycle. Depth is uncapped. Messaging stays parent ↔ direct child.

## Consequences

- `lifecycle` remains on `code_sessions` and is always written `'collaborative'`. Phase 7 does not write `'consult'`.
- Isolation is per-session **Worktree** write ownership. A session inspects another live branch with `git diff`, `git log`, and `git show`. It does not check out a branch another **Worktree** already holds.
- There is no glossary term named Orchestrator. The parent transcript remains the plan ([ADR-0006](./0006-children-receive-a-brief.md)).
