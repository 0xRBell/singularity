# Parent surfaces show descendant Pull Requests

A **Pull Request Binding** stays on the **Code Session** that opened or updated that **Pull Request**. A parent surface also shows descendant bindings so the human can watch the tree from the parent row and parent canvas. Nested child rows still show that child's own bindings. Combining child branches into one **Pull Request** happens only when the human asks.

## Considered Options

- **Child rows only**: Matches the SIN-3 fence that forbade parent rollup, and hides descendant **Pull Request** status when the human stays on the parent.
- **Move bindings onto the parent**: Would make the opener lose its own association after archive and would break per-session pin and sticky unbind.
- **Keep bindings on the opener and roll glance up for display (chosen)**: Identity stays with the session that owns the **Pull Request**. Parent glance uses a human pin first, then the parent's own **Primary Pull Request**, then the most urgent descendant glance.

## Consequences

- Parent **Primary Pull Request** selection is implemented in code and supersedes the SIN-3 "no parent rollup" fence. The historical spec is [archive/08-orchestration.md](../../designs/archive/08-orchestration.md).
- Urgency order for descendant glance is `conflicts` > `checks_failing` > `changes_requested` > `checks_pending` > `ready` > `open` > `draft` > `merged` > `closed`.
- Child **Pull Requests** stay open when a combined **Pull Request** is opened. Archive and delete still leave the GitHub **Pull Request** untouched ([ADR-0005](./0005-managed-worktrees-follow-the-code-session.md), [ADR-0009](./0009-persist-pull-request-bindings.md)).
