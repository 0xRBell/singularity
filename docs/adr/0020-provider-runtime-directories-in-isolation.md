# Provider runtime directories are read-write inside isolation

Isolated **Bots** and **Agents** allow read and write access to the active **Provider Profile**'s runtime directories (such as `~/.gemini`, `~/.grok`, `~/.claude`, `~/.codex`, and OpenCode XDG directories) across macOS Seatbelt, ACP `fs/*` path checks, and **Approval** evaluation. Each **Provider Profile** inherits its **Driver**'s standard directories by default and can override them in the Providers view for non-standard install locations.

## Considered Options

- **Keep provider directories Seatbelt-only and hard-deny in ACP/Approvals (previous)**: Prevented native Read/Write/shell tools from touching `~/.gemini` or `~/.grok`, causing repeated **Approval** prompts or cancelled turns whenever provider runtimes read or wrote their own plans, scratch files, transcripts, or state.
- **Add per-path allowlist exceptions (like Grok compaction only)**: Brittle across providers and versions as CLIs evolve their internal directory layouts.
- **Allow all provider directories globally for every Session**: Unnecessarily widens write access to other providers' configs and tokens when a **Session** only uses one **Driver**.
- **Per-Provider Profile read-write directories with hard-deny guardrails (chosen)**: Grants each **Session** read/write access to its active **Provider Profile**'s directories while rejecting relative paths, `/`, `$HOME`, **Workspace** paths, and hard-denied credential/internal trees (`~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.kube`, `~/Library/Keychains`, `~/Library/Cookies`, `~/.singularity`, peer **Bot** `private/`).

## Consequences

- Built-in **Drivers** declare default provider directories (`~/.gemini`, `~/.claude`, `~/.codex`, `~/.grok`, `~/.local/share/opencode`, `~/.config/opencode`, `~/.cache/opencode`), respecting standard home override env vars (`GEMINI_CLI_HOME`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GROK_HOME`).
- **Provider Profiles** persist an optional `providerDirs` override (`null` inherits **Driver** defaults; an array replaces them); changing `providerDirs` invalidates warm **Sessions** so updated isolation rules apply on the next turn.
- Hard denies remain last-match-wins in Seatbelt and checked first in `checkPathAccess` / `validateProviderDirPath`, so symlinks or misconfigured paths cannot expose `~/.ssh`, `~/.singularity`, or peer **Bot** `private/` directories.
- Durable **Bot** memory still lives under `bots/<slug>/memory/` (or `private/`), and **Agent** deliverables still live in mounted **Worktrees** or shared scratch.
