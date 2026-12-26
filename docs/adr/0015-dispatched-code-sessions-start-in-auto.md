# Dispatched and spawned Code Sessions start in Auto

Both child **Code Sessions** spawned by a parent **Code Session** and root **Code Sessions** dispatched by a **Bot** start in Auto (`code_loose`) with Code Mode `'off'` (or `'unsupported'`). Authorization happens upfront at dispatch/spawn time rather than per shell command: an `ask` or `workspace_auto` **Bot** (or a Supervised parent **Code Session**) raises one editable upfront **Approval** (`code_dispatch` or `code_split`), while a `full_auto` **Bot** (or an Auto parent **Code Session**) skips that gate and launches immediately, bounded by unattended spawn/cycle limits. Human-launched roots from the UI keep the explicit launch picker and Supervised (`code_default`) default.

## Considered Options

- **Bot-dispatched roots always start Supervised (`code_default`) (previous ADR-0012)**: Forced human approval on routine shell, commit, and publish commands inside every **Bot**-dispatched **Code Session** even after the human had already reviewed and approved the **Brief** and model picks, blocking end-to-end autonomous execution.
- **Children inherit the parent's Supervised/Auto posture**: Made Supervised parent splits unusable by multiplying per-child command **Approvals**.
- **Persisted spawn grants on Supervised sessions**: Added a second permission object alongside Auto with overlapping semantics.
- **Dispatched and spawned Code Sessions start in Auto once authorized (chosen)**: Uses upfront dispatch/split authorization (mapped cleanly onto existing **Autonomy Policy** with zero new permission knobs) while keeping ordinary **Worktree** execution frictionless.

## Consequences

- Daemon creation sets `autonomyPolicy: 'code_loose'` only on authorized **Bot** dispatches and parent child spawns; a **Bot** still cannot `PATCH` an arbitrary **Code Session** to `code_loose` (`403`).
- `ApprovalGate` continues to `forceAsk` on force-push (`-f`, `--force`, `--force-with-lease`, `+` refspec), pushing a **Project** `default_branch`, and writes outside mounted **Worktrees** for every Auto **Code Session**.
- A human can still switch any individual **Code Session** back to Supervised (`code_default`) on its canvas without affecting siblings, parents, or the managing **Bot**.
- Changing provider (**Session Handoff**), model, effort, or Auto/Supervised on one **Code Session** never propagates to other sessions in the tree.
