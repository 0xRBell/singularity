# Singularity owns Bot memory lifecycle and Session Rotation

Singularity actively prevents **Bot** context rot by defaulting **Routines** to ephemeral **Sessions**, rotating aging **Direct Chat**, **Channel**, and **Thread** **Sessions** onto fresh context windows (with optional silent distillation into `bots/<slug>/memory/`), and running sandboxed **Memory Gardening** passes to prune and archive stale notes into Cold storage (`bots/<slug>/memory/archive/`). Relying solely on underlying ACP provider auto-compaction (`session/load` on an infinitely resumed session) lets lossy summaries and append-only memory contradictions accumulate across weeks and couples memory durability to vendor-specific compaction behavior.

## Considered Options

- **Rely on provider auto-compaction and manual `/compact` only**: Preserves a single continuous provider **Session** indefinitely, causing semantic drift, rising prompt latency/cost, and vendor-dependent summary loss when `session/load` resumes multi-week threads.
- **Hardcode fixed state filenames (`PRIORITIES.md`, `DECISIONS.md`, `PREFERENCES.md`)**: Imposes a one-size-fits-all layout that does not fit every **Bot** role; keeping `MEMORY.md` as the single capped Hot index with Warm topic files and overwrite-in-place rules stays flexible while enforcing bounded Hot context. ADR-0024 later classified those Warm files as **Semantic Memory**, **Procedural Memory**, and **Episodic Memory** without requiring fixed filenames.
- **Hard-delete pruned memory entries during Memory Gardening**: Risks irreversible loss of useful historical context; moving stale/completed items into a Cold `memory/archive/` directory keeps Hot/Warm tiers lean while remaining inspectable and searchable on demand.
- **Singularity-owned Session Rotation, distillation, and sandboxed Memory Gardening (chosen)**: Keeps **Bot** state portable across **Provider Profiles** (ADR-0002), transparent on the local filesystem (ADR-0003), and resilient to distillation failures by failing open onto deterministic **Session Handoff**.

## Consequences

- **Routines** default to `sessionMode: 'fresh'`, posting visible output to their chosen destination (`direct_chat`, `channel`, or `run_log`) while executing in an ephemeral **Session** that does not pollute the destination's live context window.
- Distillation and **Memory Gardening** run in ephemeral **Sessions** with unattended permissions strictly scoped to `bots/<slug>/memory/` (no shell, `private/`, `shared/`, or external **MCP Servers**), avoiding **Approval** deadlocks and side effects.
- Distillation is fail-open: if a distillation turn errors or times out, **Session Rotation** still proceeds onto a fresh **Session** using deterministic **Session Handoff** so human turns are never blocked.
- `search_conversations` in `singularity-harness` exposes SQLite FTS5 (`messages_fts`) to **Bots** strictly scoped to conversations the calling **Bot** is a member of, giving **Bots** Warm recall without auto-loading Cold transcripts.
