# Embed external MCP server and CLI in the TypeScript daemon

Singularity consolidates the standalone Go `singularity-mcp` service into the TypeScript monorepo by mounting an external Streamable HTTP MCP route (`/mcp`) directly on `apps/daemon` (`@modelcontextprotocol/sdk`) and shipping a first-class `singularity` CLI (`apps/cli`, including `serve`, `start|stop|restart|status|logs`, `stdio`, `open`, and `mcp-config`), while keeping `apps/desktop` as an optional thin Electron shell. External **Harness** invocations create first-class **Agents** with durable **Runs**, expose a clean-break Agent-vocabulary MCP surface (`list_providers`, `create_agent`, `resume_agent`, `get_run`, `list_agents`, `cancel_run`), auto-register git `cwd`s as **Projects**, and reuse Singularity's existing two-tier **Autonomy Policy** (**Supervised** / **Auto**).

## Considered Options

- **Keep `singularity-mcp` as a separate Go binary alongside `apps/daemon`**: Avoided a Go-to-TypeScript port, but duplicated ACP pooling, SQLite state, **Provider Profile** catalogs, **Checklists**, **Approvals**, and the web dashboard across two processes and databases.
- **Backwards-compatible MCP tool names (`create_session`, `resume_session`, `list_sessions`)**: Preserved existing `singularity-mcp` client prompts, but leaked the forbidden "Session" terminology into a domain where durable workers are **Agents** and **Session** means the live ACP process.
- **Reject unregistered `cwd`s or keep them unlinked**: Prevented automatic **Project** creation, but either added friction for external **Harnesses** or forfeited PR bindings and diff tooling on local repos.
- **Add a third `read-only` Agent Autonomy Policy**: Matched `singularity-mcp`'s fail-closed default, but introduced a new policy mode outside Singularity's existing **Supervised** (`code_default`) / **Auto** (`code_loose`) model; rejected in favor of keeping the two-tier model with **Supervised** default and explicit opt-in for Harness-requested **Auto**.
- **Embed `/mcp` in `apps/daemon` with unified Agents and `apps/cli` (chosen)**: One daemon, one SQLite database, one warm ACP pool, one **Approval** queue, and one workbench UI, with `singularity stdio` providing zero-config auth and daemon auto-start for stdio **Harnesses**.

## Consequences

- The standalone Go `singularity-mcp` repository is retired once feature parity is reached in `singularity`.
- External `/mcp` is strictly fenced to **Agent** and **Run** orchestration (no **Bot**, **Channel**, **Routine**, **Service**, or **Workspace** CRUD) and requires the local daemon bearer token on `:43010`; webhooks remain isolated on `:43020`.
- `harness` becomes a typed **Actor** kind so **Harness**-spawned **Agents** and **Runs** are attributed distinctly from humans and **Bots**, excluded from `CodeRail`, and surfaced in a dedicated pinned **Harnesses** view that opens the unified **Agent** workspace.
- Passing a git subdirectory or linked worktree resolves via git common-dir to one canonical **Project** and mounts that checkout as a `mounted` **Worktree**; non-git directories run as Seatbelt-confined repo-less **Agents** without creating a **Project**.
- Single-writer **Worktree** locks remain strictly enforced: concurrent `create_agent` calls on a busy `cwd` fail fast with `worktree_busy` unless the **Harness** explicitly requests `create_worktree: true` or `role: "reader"`.
- **Harness**-spawned **Agents** default to **Supervised** (`code_default`), cannot request **Auto** (`code_loose`) unless explicitly enabled in Settings, and apply a configurable unattended **Approval** timeout (default `300s`).
