# ACP-First BYO-Subscription Provider Architecture

Singularity executes **Bots** through the Agent Client Protocol (ACP) via thin **Driver** adapters and configurable **Provider Profiles**, rather than calling model APIs directly via pay-per-token SDKs. This lets users bring their existing AI subscriptions (`agy acp`, Claude Code via `claude-agent-acp`, Codex via `codex-acp`, etc.) without paying raw API token rates, while enabling multi-provider interleaving across a unified session and permission interface.

## Considered Options

- **Direct LLM API SDKs (Vercel AI SDK / provider SDKs)**: Full low-level control over prompts and tool loops, but forces users to pay metered API costs and requires rebuilding agent tool loops from scratch.
- **ACP-first Driver layer (chosen)**: Reuses mature coding-agent runtimes and users' existing subscriptions while isolating provider quirks behind a **Driver** interface (modeled on T3 Code) so non-ACP drivers remain possible if ever needed.

## Consequences

- Cross-provider interleaving inside a single conversation requires Singularity-managed **Session Handoffs** backed by Singularity's own canonical message store, since an ACP **Session** belongs to a single provider subprocess.
- System prompt delivery uses ACP's `systemPrompt` capability where advertised and falls back to initial-turn/instruction-file injection otherwise.
