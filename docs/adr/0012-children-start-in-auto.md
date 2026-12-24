# Children start in Auto

A spawned child **Code Session** starts in Auto (`code_loose`) with Code Mode off. Supervised children would raise an **Approval** for ordinary shell, commit, and publish work on every child, which makes a wave of children unusable. A human can still switch one child back to Supervised (`code_default`) on that child's canvas. Force-push and pushing a **Project** `default_branch` still ask, matching Auto on a root.

## Considered Options

- **Children inherit the parent's Supervised/Auto posture**: A Supervised parent would spawn Supervised children, and the human would approve each child's ordinary commands.
- **Persisted spawn grants on Supervised children**: Grants would auto-allow Worktree shell, commit, and optional publish while the child stayed Supervised. That added a second permission object beside Auto.
- **Children start in Auto (chosen)**: Spawn is the permission event. A Supervised parent still raises one editable `code_split` **Approval** before the wave launches. An Auto parent skips that **Approval**.

## Consequences

- Only a human API call may switch a root to Auto. Child spawn is the daemon writing Auto at create time, not a **Bot** or parent flipping `code_loose`.
- There is no `spawn_grant_json` and no "Allow push & PR" toggle. Auto children may push and open a **Pull Request** on their own branch.
- Changing Auto, model, effort, or **Session Handoff** on one session stays local to that session.
