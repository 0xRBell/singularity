# Bot durable memory is typed as semantic, procedural, and episodic

Singularity keeps **Bot** durable memory on the **Workspace** filesystem, and now classifies that memory by cognitive type so **Memory Gardening** and distillation stop filling `MEMORY.md` with chat summaries, Pull Request changelogs, and stale status snapshots. **Semantic Memory**, **Procedural Memory**, and **Episodic Memory** are the durable triad; **Session Handoff** remains **Working Memory** and is never treated as a long-term note. ADR-0018 still owns **Session Rotation**, fail-open distillation, and sandboxed gardening; this decision replaces the earlier “freeform Warm topics only” layout with a recommended typed layout that stays backward compatible with unclassified files.

## Considered Options

- **Keep freeform Warm topic files with no type split**: Flexible, and already implemented, but **Bots** and distillation turns treated every durable write as a generic note. The Hot index accumulated conversation recaps, implementation trivia, and expired status.
- **Hardcode required filenames (`PRIORITIES.md`, `DECISIONS.md`, `PREFERENCES.md`)**: Already rejected in ADR-0018. Role-specific **Bots** still need freeform topic names inside each type.
- **Adopt a vector store or hosted memory service (Mem0, MemGPT/Letta archival DB)**: Strong extraction and search, but it would hide **Bot** memory from the **Workspace** filesystem and break ADR-0003.
- **Recommended cognitive directories plus salience-gated writes (chosen)**: `memory/semantic/`, `memory/procedural/`, and `memory/episodic/` classify Warm notes. `MEMORY.md` stays the capped Hot index. Unclassified files remain valid so existing **Bots** keep working. Distillation and gardening apply ADD / UPDATE / SUPERSEDE / NOOP, archive instead of deleting, and refuse non-durable residue.

## Consequences

- Live **Bot** turns, silent distillation, and **Memory Gardening** write a note only when it will still matter after the current conversation ends.
- **Episodic Memory** is dated and decays: gardening archives episodic notes older than 90 days unless they still bind a current decision, after promoting reusable lessons into **Procedural Memory** or **Semantic Memory**.
- Contradictions are overwritten in place when the winner is clear, superseded into `memory/archive/` when history should stay inspectable, and flagged to the human when the winner is not clear.
- The workbench **Bot** memory panel groups files by cognitive type so a human can see what the **Bot** retains.
