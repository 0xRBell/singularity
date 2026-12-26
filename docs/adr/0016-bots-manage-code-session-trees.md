# Bots directly manage uniform Code Session trees

Singularity keeps a single uniform **Code Session** type (no Consult type, read-only review type, or Orchestrator mode), while **Bots** act as first-class managers over **Code Session** trees: a **Bot** holds automatic read-only access to registered **Projects** and its managed **Worktrees** for planning and review, dispatches 1–12 root **Code Sessions** with snapshot **Briefs** and optional **Skills**, steers any **Code Session** in a tree it manages, and receives persisted, batched auto-wakes on root completions, failures, and explicit escalations. **Code Sessions** remain isolated to their own **Worktrees** for all repository writes and do **not** join **Channels** as peer-to-peer `@mention` participants.

## Considered Options

- **Collaborative children plus Consults**: Added two session types, two completion rules, and a hard read-only review UX that duplicated **Code Sessions**.
- **Passive Bot outside the Code Session tree (previous ADR-0011)**: **Bots** could only launch a single Supervised root, steer the root only, and never auto-wake or read registered **Projects**. Running an autonomous SDLC required an extra middleman planner **Code Session** and manual polling.
- **Swarm-style Channel message board for Code Sessions**: Letting active **Code Sessions** join **Channels** and `@mention` each other freely increases transparency, and risks runaway multi-hop chatter and context bloat on finite-budget subscriptions.
- **Persistent specialist SWE Bots (`@planner`, `@coder`, `@reviewer`)**: Hardcoding fixed engineering roles into persistent **Bots** fights stronger frontier models that can fluidly solo or split work on demand.
- **Provider-native subagents as the tree**: Each **Driver** owns a different subagent tree invisible to **Bots** ([ADR-0004](./0004-singularity-owns-the-code-session-tree.md)); stays separate (SIN-7).
- **One Code Session type managed directly by Bots (chosen)**: Combines persistent conversational **Bots** (memory, preferences, human touchpoint) with lightweight, on-the-fly **Code Sessions** configured per **Brief** (provider, model, effort, **Skills**), keeping token spend bounded through hub-and-spoke batched wakes and summary-only boundaries.

## Consequences

- `lifecycle` remains on `code_sessions` and is always written `'collaborative'`.
- All repository writes stay strictly inside **Code Sessions** under per-**Worktree** write locks; **Bots** only get read-only access to already-registered **Projects** and managed **Worktrees** of trees they own.
- **Channels** remain Human + **Bot** collaboration spaces (with normal `@mention` and `maxAutonomousHops` rules); **Code Sessions** communicate upward only (to a parent **Code Session** via `message_code_session`, or from a **Bot**-managed root to its managing **Bot** via `message_manager`).
- **Bot** auto-wakes fire only on **Bot**-initiated/steered turns or explicit `message_manager` escalations (never on manual human turns on a **Code Session** canvas) and are bounded by a persisted unattended cycle limit (`botAutonomousCycleLimit`).
- There is no glossary term named `Orchestrator` or `Managed Session`. The **Bot** conversation and parent transcript remain the living plans ([ADR-0006](./0006-children-receive-a-brief.md)).
