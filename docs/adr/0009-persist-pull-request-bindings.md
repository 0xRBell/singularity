# Persist Pull Request Binding identity

**Code Session** rail glance and archive both need a durable association to a GitHub **Pull Request**. Live `gh pr view` on a mounted **Worktree** checkout cannot survive archive, branch changes, or more than one matching **Pull Request**. Singularity persists **Pull Request Binding** identity (`owner/repo` + number) and a last display snapshot. GitHub remains the live source of status.

## Considered Options

- **Keep live checkout lookup only**: Matches the Phase 6 fence against stored pull-request tables, and loses glance state after archive removes a managed **Worktree**.
- **Persist full GitHub status as source of truth**: Makes the rail fast offline, and drifts from GitHub.
- **Persist identity plus last snapshot (chosen)**: Bindings survive refresh and archive. Status still refreshes from `gh`.

## Consequences

- Phase 6’s “no stored pull-request tables” rule no longer applies to binding identity and display snapshots.
- Archive and delete still leave the GitHub **Pull Request** itself untouched ([ADR-0005](./0005-managed-worktrees-follow-the-code-session.md)).
