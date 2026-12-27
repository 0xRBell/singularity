# Read-in-place User Layer with split trust boundary

Singularity reads the **User Layer** (`~/.agents/`) directly in place as a read-only source rather than copying or syncing files into the **Workspace** or `~/.singularity/`. Passive artifacts (`skills/*/SKILL.md`, `AGENTS.md`, `rules/*.md`, `references/`) activate automatically when enabled, while executable surfaces (`.mcp.json` / `mcp.json`, `hooks/hooks.json`, and `plugins/*/` bundles with executable code) stay pending behind **Capability Review** until approved by exact definition digest. Raw **MCP Server** env values and headers discovered from disk are never persisted in SQLite; Singularity stores only approval digests and enable/disable overrides, injecting resolved values only into the target child process with log redaction.

## Considered Options

- **Copy/sync `~/.agents/` into `~/Singularity/shared/`**: Avoids opening isolation read grants outside the **Workspace**, but drifts from other harnesses, duplicates files, and risks leaking secrets into **Workspace** files.
- **Auto-activate all `~/.agents/` executables**: Matches zero-friction CLI behavior, but bypasses Singularity's **Capability Review** gate whenever another tool or repo drops or modifies `.mcp.json` or `hooks/hooks.json`.
- **Import `~/.agents/.mcp.json` rows into SQLite**: Simplifies reusing the existing `mcp_servers` table, but would persist raw literal tokens/headers from external configs inside SQLite.
- **Allow symlink targets to bypass hard denies**: Ensures arbitrary symlinked files load, but would let a symlink in `~/.agents/` expose `~/.ssh`, `~/.singularity/`, Keychains, or peer **Bot** `private/` directories.

## Consequences

- Isolated **Bots** and **Code Sessions** receive read-only access (`read_text_file` and Seatbelt) to `~/.agents/` and resolved symlink target directories discovered inside it, while ACP/User Layer hard denies (`~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.kube`, `~/Library/Keychains`, `~/.singularity/`, and peer **Bot** `private/` dirs) remain absolute; conflicting symlinks stay denied with a warning. Seatbelt grants the provider process login-Keychain access separately ([ADR-0018](./0018-sandboxed-providers-use-login-keychain.md)).
- Any edit that changes the executable definition digest of a **User Layer** **MCP Server**, hook, or **Plugin** resets it to `pending_review` until re-approved.
- The **User Layer** is strictly read-only from Singularity's UI; editing remains in the user's editor or other harnesses, while Singularity tracks enable/disable state, per-**Bot** overrides, and approval digests.
