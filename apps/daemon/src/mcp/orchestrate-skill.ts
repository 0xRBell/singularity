export const ORCHESTRATE_SKILL_NAME = 'singularity-orchestrate';
export const ORCHESTRATE_SKILL_RESOURCE_URI = 'singularity://skills/orchestrate';

export const MCP_SERVER_INSTRUCTIONS = [
  'Singularity MCP bridges external Harnesses to durable Singularity Agents and Runs.',
  'Call list_providers before starting new work.',
  'Use async: true on create_agent or resume_agent when running Agents in parallel, then collect results via get_run(run_id, wait_seconds) or subscribe to singularity://runs/{run_id}.',
  'Never retry create_agent on sync timeout fallback — the Run keeps executing in the background; follow up with get_run or subscribe to singularity://runs/{run_id}.',
  'If create_agent fails with worktree_busy, never retry the same writer mount blindly — retry with create_worktree: true for an isolated managed Worktree or role: "reader" for read-only access.',
  'On waiting_approval, surface dashboard_url and pending_approval to the human instead of retrying or cancelling.',
  `For multi-step workflows, read ${ORCHESTRATE_SKILL_RESOURCE_URI} or invoke the ${ORCHESTRATE_SKILL_NAME} prompt.`,
].join(' ');

export const ORCHESTRATE_SKILL_MARKDOWN = `---
name: singularity-orchestrate
description: Orchestrate multi-step or parallel Singularity Agents and Runs via MCP with safe Autonomy Policies, Worktree lock handling, async fan-out/fan-in, and recovery rules.
---

# singularity-orchestrate

Playbook for coordinating Singularity **Agents** and **Runs** through Singularity's MCP server without duplicating work, colliding on **Worktree** writer locks, stalling on **Approvals**, or losing **Agent** context.

## 1. Discover Before Starting

1. Call \`list_providers\` to verify which **Provider Profiles** are available, inspect \`auth_status\`, and review \`default_model\`, \`default_effort\`, and cached model catalogs.
2. Call \`list_agents\` (optionally filtered by \`cwd\`, \`provider\`, \`status\`, or \`harness_name\`) if you may be continuing prior work on the same repository.
3. Pass an absolute canonical \`cwd\` when targeting a local repository or directory, or omit \`cwd\` to spawn a repo-less scratch **Agent**.

## 2. Choose \`create_agent\` vs \`resume_agent\`

- **\`resume_agent\`**: Use for follow-up **Runs** on the same task, **Worktree**, and **Provider Profile**. Reuses the existing **Agent** and conversation context. Wait for any active **Run** to settle first (overlapping turns fail with \`agent_busy\`); archived **Agents** reject with \`AGENT_ARCHIVED\`.
- **\`create_agent\`**: Use for an isolated task, a different \`cwd\`, a different **Provider Profile**, or when running independent tasks in parallel.

## 3. Sync vs Async Execution (Fan-Out / Fan-In)

- **Single quick call:** Call \`create_agent\` or \`resume_agent\` with default sync behavior (falls back to background execution after \`timeout_seconds\`, default \`120\`s).
- **Parallel or long-running work:** Pass \`async: true\` so each call returns \`agent_id\`, \`run_id\`, \`dashboard_url\`, and \`resource_uri\` immediately without blocking.
  - Launch all independent **Agents** first.
  - Collect results via \`get_run(run_id, wait_seconds=...)\` (0–300s long-poll; attach \`_meta.progressToken\` for 5s keep-alive progress updates) or subscribe to \`singularity://runs/{run_id}\` for push notifications on \`waiting_approval\` and terminal states.

## 4. Handling \`worktree_busy\` (Single-Writer Worktree Lock)

Singularity enforces a single active \`writer\` **Agent** per **Worktree** so parallel edits never corrupt the same checkout.

If \`create_agent\` returns \`worktree_busy\` (with \`locking_agent_id\`):
- **Need to edit files in parallel?** Retry \`create_agent\` with \`create_worktree: true\` to spin up an isolated managed **Worktree** (returned in \`worktree_path\`).
- **Only reviewing, auditing, or reading code?** Retry \`create_agent\` with \`role: "reader"\` to mount the **Worktree** read-only concurrently without blocking the writer.
- **Want to continue the locking Agent's work?** Wait for its active **Run** to finish and call \`resume_agent\` instead.

## 5. Timeout Fallback Is Not Failure

If a sync \`create_agent\` or \`resume_agent\` call returns \`status: "running"\` (or \`next_action\` instructs you to call \`get_run\`):
- The **Run** is **still executing in the background**.
- **Do not** call \`create_agent\` again with the same prompt — that spawns duplicate work.
- Follow up with \`get_run(run_id, wait_seconds=...)\` or subscribe to \`singularity://runs/{run_id}\`.

## 6. Autonomy Policies

| Policy | Behavior |
| --- | --- |
| \`supervised\` | Default (\`code_default\`). Sensitive file writes and shell commands raise a pending **Approval** in the Singularity workbench UI. |
| \`auto\` | Unattended execution (\`code_loose\`). Refused with \`AUTO_POLICY_DISABLED\` unless the human has explicitly enabled *"Allow Harnesses to request Auto policy"* in Settings -> MCP. |

## 7. Handling Non-Completed States

- **\`waiting_approval\`**: Stop polling aggressively, do not retry, and do not cancel unless asked. Surface \`dashboard_url\` and \`pending_approval\` (\`id\`, \`category\`, \`title\`) so the human can approve or deny in the Singularity UI, then continue waiting via \`get_run\` or \`singularity://runs/{run_id}\`.
- **\`failed\` / \`interrupted\`**: Inspect \`error\` and \`stop_reason\` before retrying. Report the root cause; only retry with a deliberate change (or \`resume_agent\` if partial context is still useful).
- **\`cancelled\`**: Do not automatically restart unless the user asks.
- Use \`cancel_run(run_id)\` explicitly if an active **Run** is no longer needed or going down the wrong path.
`;
