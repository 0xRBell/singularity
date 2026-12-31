# Plan-to-Build action for plan-style Agents

**One-liner:** The daemon owns eligibility, Brief rewrite, and continue-or-spawn execution for a human **Build** click; `apps/web` owns the Agents panel and canvas confirm UI.
**Status:** Implemented
**Depends on:** Bot-dispatched roots with snapshot Briefs ([ADR-0006](../docs/adr/0006-children-receive-a-brief.md), [ADR-0016](../docs/adr/0016-bots-manage-code-session-trees.md), [ADR-0017](../docs/adr/0017-dispatched-code-sessions-start-in-auto.md)).
**References:** [`GLOSSARY.md`](../GLOSSARY.md), [`designs/ui-principles.md`](./ui-principles.md), [`docs/adr/0003-swappable-storage-and-filesystem-boundary.md`](../docs/adr/0003-swappable-storage-and-filesystem-boundary.md).

## 1. Non-Goals & Scope Fence

- Do NOT add a Bot conversation plan-ready card in MVP. Phase 2 may add a daemon-authored conversation block.
- Do NOT add a Bot MCP `build_code_session` tool. Bots keep `steer_code_session` and `launch_code_session`.
- Do NOT show **Build** on child Agents or on the Code rail in MVP.
- Do NOT raise a `code_dispatch` Approval from **Build**. The human click is the authorization.
- Do NOT change `code_dispatch`, human `POST /api/v1/code-sessions` Supervised default, or `steer_code_session`.
- Do NOT add `planArtifactPaths` to `CodeBriefSchema` in MVP. Artifact paths stay in `owns`, transcript text, and a daemon read of the linked Bot `artifacts/` directory.
- Do NOT implement the right-rail Threads plan as part of this feature. That remains a later Build target.

## 2. Invariants & Security Boundaries

- UI copy uses **Agent** titles. Raw `cs_*` ids stay out of labels, titles, and `aria-label`s.
- `POST /api/v1/code-sessions/:id/build` is human-only. Any other actor receives `403`.
- The daemon re-checks eligibility. UI hiding is not authorization.
- Eligible Agents are active roots with `briefJson.delivery === 'none'`, `runtimeState === 'idle'`, `lastTurnStatus === 'completed'`, `pendingApprovalCount === 0`, no Pull Request Binding, and `implementationStartedAt === null`.
- Continue rewrites stored `briefJson` to the implementation Brief before the turn starts, so later system prompts no longer say `delivery: none`.
- Continue on a Bot-linked Agent records `lastTurnInitiator: 'bot'` so the managing Bot still wakes (ADR-0016 exception for this human-authorized continuation).
- Spawn creates a sibling root (`parentCodeSessionId: null`) through `createDispatchedRootSession`, starts Auto (`code_loose`), and copies `linkedBotId` / `linkedConversationId`.
- Spawn does not call Bot `launch_code_session` and does not use human `POST /code-sessions`.
- Only `packages/storage` executes SQL (ADR-0003).
- Plan artifact reads are limited to `.md` files under the Workspace `bots/*/artifacts/` directory.
- Force-push, default-branch push, and writes outside mounted Worktrees still raise the existing Approval flow.

## 3. Data & Contract Changes

| Table / Type / Endpoint | Field / Signature | Type / Values | Default / Nullability / Notes |
| --- | --- | --- | --- |
| `code_sessions` | `implementation_started_at` | `TEXT` | Nullable. Set when Build succeeds. |
| `code_sessions` | `implementation_code_session_id` | `TEXT` | Nullable. Self on continue; new Agent id on spawn. |
| `CodeSession` | `implementationStartedAt` | `string \| null` | Default `null`. |
| `CodeSession` | `implementationCodeSessionId` | `string \| null` | Default `null`. |
| `BuildCodeSessionInput` | `mode` | `'continue' \| 'spawn'` | Required. |
| `BuildCodeSessionInput` | `delivery` | `'open_pr' \| 'draft_pr' \| 'branch_only'` | Default `'open_pr'`. |
| `BuildCodeSessionInput` | `projectId`, `baseBranch`, `providerProfileId`, `model`, `effort`, `note`, `title` | optional | `note` max 2000. `projectId` required when spawn needs a repo and the plan Agent has no mount. |
| `POST /api/v1/code-sessions/:id/build` | body / response | `BuildCodeSessionInput` / `BuildCodeSessionResponse` | Human only. `202` on success. |
| `BuildCodeSessionResponse` | `mode`, `planCodeSession`, `codeSession`, `mounts`, `turnId` | existing session types | `codeSession` is the same id on continue. |

Migration `0019_code_session_plan_build` adds the two columns. Existing rows read back as `null`.

Error codes: `403 FORBIDDEN`, `404 NOT_FOUND`, `409 TURN_RUNNING`, `409 ARCHIVED`, `409 INVALID_STATE` for ineligible Agents, `400 INVALID_STATE` for spawn without a registered Project when a repo is required.

## 4. State Transitions & Edge Cases

Eligible idle plan Agent --(human Start Build, continue)--> same Agent, rewritten Brief, implementation turn running, Build hidden.

Eligible idle plan Agent --(human Start Build, spawn)--> plan Agent stays `delivery: none` with Build hidden; new Auto root starts the implementation Brief.

| Scenario | Expected Behavior |
| --- | --- |
| Second Build after success | `409 INVALID_STATE`. No second turn. |
| Build while a turn is running | UI hides Build. Stale POST returns `409 TURN_RUNNING`. |
| `delivery` is `open_pr`, `draft_pr`, `branch_only`, or Brief is null | `409 INVALID_STATE`. |
| Last turn failed or interrupted | `409 INVALID_STATE`. |
| Pending Approval | `409 INVALID_STATE`. |
| Archived Agent | `409 ARCHIVED`. |
| Child Agent | `409 INVALID_STATE`. |
| Non-human actor | `403`. |
| Spawn without Project when the plan Agent has no mount and implementation needs a repo | `400 INVALID_STATE`. Repo-less spawn stays allowed when the plan Agent is repo-less. |
| Plan artifact unreadable | Fall back to original `owns` plus the artifact path in the implementation message. |
| Continue model/effort change | Apply through the existing session patch before the turn. |
| Crash after spawn create and before marking the plan Agent | Plan Agent may still show Build; a retry is refused if the new Agent already exists only after `implementationStartedAt` is set. Mark the plan Agent immediately after spawn create. |

## 5. Exact Touchpoints (Files / Tools / UI)

- **Reuse / extend:** `createDispatchedRootSession`, `sendMessage` (`initiator` override already exists), `parseStoredBrief`, `formatBriefOpeningContext`, `updateCodeSession`, `ModelPicker`, `Button`, Agents panel row, canvas header.
- **Packages / files:**
  - `packages/contracts/src/code-sessions.ts`, `packages/contracts/src/plan-build.ts` *(new)*
  - `packages/storage/src/sqlite/schema.ts`, `migrations.ts`, `provider.ts`
  - `apps/daemon/src/code/plan-build.ts` *(new)*, `code-session-orchestrator.ts`, `routes/code-sessions.ts`
  - `apps/web/src/lib/plan-build.ts` *(new)*, `api/client.ts`, `stores/code-sessions.svelte.ts`, `components/code/PlanBuildPopover.svelte` *(new)*, `CodeSessionCanvas.svelte`, `ConversationCodeSessionsPanel.svelte`
- **Tool / CLI / API signatures:** `POST /api/v1/code-sessions/:id/build`. No MCP Build tool.
- **UI / surface:**
  - Agents panel: persistent **Build** on eligible root rows. Accessible name `Build {title}`.
  - Canvas header: **Build** left of the overflow menu.
  - Confirm popover: title `Build {Agent title}`, plan path when known, Continue this Agent / New Agent, delivery, ModelPicker, optional note, **Start Build**, **Cancel**.
  - Copy: `Starts implementation from the approved plan. Force-push, default-branch push, and writes outside the Worktree still ask for Approval.`
  - Default mode: Continue when the Agent has a mount; New Agent when repo-less.

## 6. Ordered Milestones

1. **Milestone 1 — Contracts, migration, eligibility:** Add Build schemas, session fields, migration `0019`, shared eligibility helpers, and Brief derivation.
   - *Owns:* `packages/contracts`, `packages/storage`, `apps/daemon/src/code/plan-build.ts`, matching unit tests, `designs/plan-to-build.md`
   - *Exit check:* Unit tests cover eligible `delivery: none`, hidden running/`open_pr`/already-built, and right-rail Brief rewrite fixtures.
2. **Milestone 2 — Daemon Build route:** Continue rewrite + implementation turn; spawn sibling root; human-only refusals.
   - *Owns:* `apps/daemon/src/code/code-session-orchestrator.ts`, `apps/daemon/src/routes/code-sessions.ts`, daemon integration tests
   - *Exit check:* Continue rewrites `briefJson.delivery` to `open_pr`; spawn creates a second root; Bot actor `403`; running Agent `409`.
3. **Milestone 3 — Canvas and Agents panel UI:** Build buttons, confirm popover, store/client method, open the implementing Agent.
   - *Owns:* `apps/web`
   - *Exit check:* Helper tests cover visibility; canvas and panel call the same store method; typecheck passes.
4. **Milestone 4 — Visual QA and gate:** Light and Dark checks plus full gate.
   - *Owns:* verification only, plus spec status
   - *Exit check:* `mise exec -- pnpm gate` passes; Light and Dark show Build only on eligible idle plan Agents.

## 7. Verification ("Done When")

### Automated Gates

- `mise exec -- pnpm gate`

### Behavioral Checks (Unit / Integration)

- `(M1)` `delivery: none` + idle + completed last turn is eligible; running, `open_pr`, already-built, child, archived, and pending Approval are not.
- `(M1)` Continue Brief rewrite drops `delivery: none`, cites the plan artifact, and attaches `implement-spec` when the plan has ordered milestones and the Skill is enabled.
- `(M1)` Migration `0019` round-trips `implementationStartedAt` / `implementationCodeSessionId`; upgraded rows read `null`.
- `(M2)` Continue stores implementation delivery and starts one turn whose message cites the plan path.
- `(M2)` After continue, stored Brief delivery is `open_pr` and `lastTurnInitiator` is `bot` on Bot-linked Agents.
- `(M2)` Spawn creates a second root linked to the same Bot and conversation, starts Auto, and hides Build on the plan Agent.
- `(M2)` Non-human `POST .../build` returns `403`. Running Agent returns `409`. Build does not create a `code_dispatch` Approval.
- `(M3)` Eligible idle plan Agent is Build-visible; running or already-built Agents are not. UI copy uses the Agent title.

### Manual / Visual Checks

- Light and Dark: eligible idle plan Agent shows **Build** on the canvas header and Agents panel row; running plan Agent does not; after Build the button is gone; New Agent appears as its own row.
