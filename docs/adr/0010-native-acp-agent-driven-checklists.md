# Native-ACP, agent-driven Checklists

A **Checklist** shows the live work steps an agent plans and checks off during a **Code Session**, **Direct Chat**, **Channel**, or **Thread**. Singularity drives **Checklists** exclusively from native ACP `plan` updates (plus **Driver**-side normalization of raw checklist tool calls such as `TodoWrite`, `update_plan`, `update_steps`, and `todowrite`), persists the active **Checklist** in storage, and keeps it read-only for the human (expand, collapse, and dismiss when idle). Singularity does not inject a competing checklist **MCP Server** tool or allow human item edits.

## Considered Options

- **Inject a Singularity MCP checklist tool**: Works on **Drivers** without a built-in checklist mechanism, and competes with the native tools (`TodoWrite`, `update_plan`, `update_steps`) that frontier models are already trained to call.
- **Shared human + agent editable todo list**: Lets the human add or toggle items directly, and creates merge/clobber conflicts every time an agent emits a full-list ACP `plan` replacement (plus requires feeding human diffs back into prompts).
- **Native ACP `plan` + tool-call normalization, human read-only (chosen)**: Zero tool competition, zero clobber conflicts, and consistent live progress across every surface.

## Consequences

- Recognized raw checklist tool calls are normalized into **Checklist** updates and suppressed from the turn work rail so they do not duplicate progress as noisy tool pills.
- **Drivers** that neither emit ACP `plan` nor call a recognized checklist tool simply do not display a **Checklist** strip until their runtime supports one.
- **Checklists** remain scoped to a single **Code Session** or conversation; parent/child **Code Session** coordination still relies on **Briefs** and transcripts ([ADR-0006](./0006-children-receive-a-brief.md)).
