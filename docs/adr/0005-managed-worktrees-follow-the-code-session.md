# Managed Worktrees follow the Code Session

Archiving or deleting a **Code Session** removes only the **Worktrees** that session created under `~/.singularity/worktrees/`. The primary checkout and any checkout the user mounted are unmounted and left on disk. `git worktree remove` does not delete the local branch, the remote branch, or the GitHub pull request. A dirty managed **Worktree** requires confirmation, and removal waits while another **Code Session** still has it mounted. Archiving or deleting a parent does the same to every descendant. A child can be archived on its own; human-initiated archive may proceed on any clean managed **Worktree**, while autonomous MCP `archive_code_session` calls from a **Bot** or parent **Agent** are additionally refused when the subtree has an `OPEN` **Pull Request** or unpushed/unmerged local commits so active review work is not prematurely vacuumed (`AgentVacuumService` handles merged/closed cleanup automatically).

## Considered Options

- **Keep managed Worktrees until a separate delete**: Survives an accidental archive, and leaves checkouts behind after the **Code Session** is gone.
- **Remove every mounted Worktree, including the primary checkout**: Matches "clean up on archive" literally, and would delete the user's real repository.
- **Allow autonomous MCP archive on any clean working tree**: Led **Bots** and parent **Agents** to archive children immediately after committing or opening a **Pull Request**, hiding active PR rows and removing **Worktrees** before review or CI fixes.

## Consequences

- Uncommitted work in a managed **Worktree** is the only data archive can destroy, and only after confirmation.
- Autonomous MCP `archive_code_session` refuses `OPEN` **Pull Requests** (`409 OPEN_PULL_REQUEST`) and unpushed/unmerged commits (`409 UNINTEGRATED_COMMITS`), while human archive via the UI remains unrestricted on clean **Worktrees**.
- Reopening an archived **Code Session** restores its transcript. Managed **Worktrees** are created again from branches that still exist. A checkout the user mounted is mounted again when that path is still on disk.
