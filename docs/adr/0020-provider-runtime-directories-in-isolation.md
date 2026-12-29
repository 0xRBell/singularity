# Provider runtime directories are read-write inside isolation

Isolated **Bots** and **Agents** allow read and write access to the active **Provider Profile**'s runtime directories (such as `~/.gemini`, `~/.grok`, `~/.claude`, `~/.codex`, and OpenCode XDG directories) across macOS Seatbelt, ACP `fs/*` path checks, and **Approval** evaluation. Each **Provider Profile** inherits its **Driver**'s standard directories by default and can override them in the Providers view for non-standard install locations.

## Considered Options

- **Keep provider directories Seatbelt-only and hard-deny in ACP/Approvals (previous)**: Prevented native Read/Write/shell tools from touching `~/.gemini` or `~/.grok`, causing repeated **Approval** prompts or cancelled turns whenever provider runtimes read or wrote their own plans, scratch files, transcripts, or state.
- **Add per-path allowlist exceptions (like Grok compaction only)**: Brittle across providers and versions as CLIs evolve their internal directory layouts.
- **Allow all provider directories globally for every Session**: Unnecessarily widens write access to other providers' configs and tokens when a **Session** only uses one **Driver**.
- **Per-Provider Profile read-write directories with hard-deny guardrails (chosen)**: Grants each **Session** read/write access to its active **Provider Profile**'s directories while rejecting relative paths, `/`, `$HOME`, broad OS/shared container roots (`/tmp`, `/var`, `~/.config`, `~/Library/Application Support`), **Workspace** paths, read-only **User Layer** (`~/.agents`) or read-only mounts, and hard-denied credential/internal trees (`~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.kube`, `~/Library/Keychains` in ACP, `~/Library/Cookies`, `~/.singularity`, peer **Bot** `private/`).

## Consequences

- Built-in **Drivers** declare default provider directories (`~/.gemini`, `~/.claude`, `~/.codex`, `~/.grok`, `~/.local/share/opencode`, `~/.config/opencode`, `~/.cache/opencode`), respecting standard home override env vars (`GEMINI_CLI_HOME`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GROK_HOME`, `XDG_DATA_HOME`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`).
- **Trade-off**: Granting read/write access to a **Driver**'s own directory means the active **Session** can read and write provider-local files stored there (including provider-local configs or token files when stored on disk). `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.kube`, `~/Library/Keychains` (ACP), `~/Library/Cookies`, `~/.singularity`, `~/.agents` (write), **Workspace** walls, and peer **Bot** `private/` directories remain denied.
- **Provider Profiles** persist an optional `providerDirs` override (`null` inherits **Driver** defaults; an array replaces them, and `[]` disables Agent read/write access while built-in **Drivers** retain Seatbelt runtime write access so the CLI process itself can still boot). Changing `providerDirs` invalidates warm **Sessions** so updated isolation rules apply on the next turn.
- Hard denies remain last-match-wins in Seatbelt (both `file-read*` and `file-write*` on sensitive host trees), and `isProviderReadWritePath` rejects hard-denied paths, read-only grants, attachment walls, and peer homes so symlinks or misconfigured paths cannot bypass isolation boundaries.
- Durable **Bot** memory still lives under `bots/<slug>/memory/` (or `private/`), and **Agent** deliverables still live in mounted **Worktrees** or shared scratch.
