# Interleaved turn blocks with retained `contentMd` projection

A **Bot** or **Code Session** turn persists its chronological sequence of `'text'` segments alongside `'tool_call'`, `'thought'`, `'plan'`, `'diff'`, `'delegation'`, `'handoff'`, and `'code_session_ref'` entries in `blocks` (stored in `blocks_json`), while keeping `contentMd` populated on the same message row as a derived markdown projection. This preserves the exact interleaved order of narration and tool bursts from the ACP event stream across **Direct Chats**, **Channels**, **Threads**, and **Code Sessions** without breaking existing readers, search, or **Session Handoff** replay.

## Considered Options

- **Multiple separate message rows per turn**: Gives each chunk its own row in the timeline, but fragments author headers, **Thread** reply anchors, copy targets, and **Session Handoff** turn boundaries.
- **Drop `contentMd` and store text exclusively in `blocks`**: Avoids dual representation, but requires a breaking SQLite migration and forces every search, preview, and **Session Handoff** consumer to reconstruct prose from `blocks_json`.
- **Keep flat `contentMd` + separate unordered `blocks`**: Zero schema change, but permanently loses when narration occurred relative to tool calls, preventing chronological chunked progress rendering.

## Consequences

- `blocks` is the source of truth for rendering interleaved turn timelines when `'text'` blocks are present; legacy rows without `'text'` blocks fall back to rendering `blocks` above `contentMd`.
- `contentMd` remains populated for backward compatibility, search, previews, and **Session Handoff** rehydration, and is never mutated with raw `Error: ...` suffixes on turn failure (failure details live in structured turn/block state).
- Cancelling or failing a turn finalizes any in-flight `tool_call` block as `cancelled` or `failed` in `blocks` rather than leaving it `running`.
