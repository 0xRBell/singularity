> **Archived.** This spec is implemented. The code in `packages/*` and `apps/*` is the source of truth. Do not treat this file as current unless a task explicitly asks for it.

# Code Session Pull Request Bindings and Rail Glance (SIN-3)

**One-liner:** Persist **Pull Request Binding** identity on each **Code Session** and show **Primary Pull Request** glance status on the Code left rail—Singularity owns binding, pin, sticky unbind, glance derivation, and rail disclosure; GitHub via host `gh` owns live **Pull Request** status.
**Status:** Implemented
**Depends on:** Phase 6 ([07-code-sessions.md](./07-code-sessions.md)), [ADR-0005](../../docs/adr/0005-managed-worktrees-follow-the-code-session.md), [ADR-0009](../../docs/adr/0009-persist-pull-request-bindings.md).
**References:** [GLOSSARY.md](../../GLOSSARY.md), [ADR-0001](../../docs/adr/0001-decoupled-local-daemon.md), [ADR-0003](../../docs/adr/0003-swappable-storage-and-filesystem-boundary.md), [ADR-0005](../../docs/adr/0005-managed-worktrees-follow-the-code-session.md), [ADR-0009](../../docs/adr/0009-persist-pull-request-bindings.md), [06-ui-ux-design.md](../06-ui-ux-design.md), [07-code-sessions.md](./07-code-sessions.md), Linear `SIN-3`. Chat **Pull Request** chips remain `SIN-2`.

This spec supersedes the Phase 6 fence in [07-code-sessions.md](./07-code-sessions.md) that forbade stored pull-request tables. Binding identity and last display snapshots are stored. GitHub remains the live status source. The `gh` CLI remains the only GitHub client.

---

## 1. Non-Goals & Scope Fence

- Do **NOT** restyle or rebind `WorktreeInspector.svelte`, `CodeSessionBotCard.svelte`, or chat markdown **Pull Request** chips (`SIN-2`). Keep `GET /code-sessions/:id/pr-status` and `code_session.pr_updated` for those surfaces.
- Do **NOT** add GitLab, Bitbucket, or other forge clients. Use whatever GitHub host `gh` already uses for that repo, including GitHub Enterprise. Do **NOT** add Enterprise setup UI.
- Do **NOT** bind from chat URLs, transcript scraping, or GitHub webhooks. Do **NOT** parse `pull_request` events on webhook port `43020`.
- Do **NOT** add `bind_pr` or any bind/unbind/pin harness or `singularity-code-git` tool. Agents auto-bind only by opening or updating a **Pull Request** through existing `open_pull_request` / human `POST .../pr`.
- Do **NOT** move a **Pull Request Binding** off the **Code Session** that opened or updated it. Parent display rollup is specified in [08-orchestration.md](./08-orchestration.md) and [ADR-0013](../../docs/adr/0013-parent-pull-request-rollup.md). Nested child rail rows still show that child’s own bindings.
- Do **NOT** add an in-app **Pull Request** browser. Activating a listed **Pull Request** opens its GitHub URL with existing `window.singularity.openExternal`.
- Do **NOT** poll `gh` while the desktop window is unfocused.
- Do **NOT** store raw `gh` credentials, tokens, or full `statusCheckRollup` JSON in SQLite.
- Do **NOT** change archive/delete **Worktree** cleanup in [ADR-0005](../../docs/adr/0005-managed-worktrees-follow-the-code-session.md). Session delete removes association rows only.

---

## 2. Invariants & Security Boundaries

Every rule below is a hard Pass/Fail invariant:

1. **Workspace tenancy:** `code_session_pull_requests` and `code_session_pull_request_unbinds` carry non-null `workspace_id` FK `workspaces(id) ON DELETE CASCADE` and `code_session_id` FK `code_sessions(id) ON DELETE CASCADE`.
2. **Package boundaries:** Only `packages/storage` executes SQL (ADR-0003). `apps/daemon` never imports Electron (ADR-0001). The renderer never shells out to `gh` or `git`.
3. **Identity:** A **Pull Request Binding** is unique per `(code_session_id, host, owner, repo, number)`. `owner` and `repo` are stored lowercase. Identity is the base repo from the **Pull Request** URL, including fork **Pull Requests**.
4. **Status source of truth:** Live glance inputs come from `gh`. SQLite snapshot fields are display-only when a refresh fails. A successful refresh overwrites snapshot identity display fields (`owner`, `repo`, `url`, `title`, `head_ref_name`) from GitHub.
5. **Human-only association mutations:** `POST` bind, unbind, pin, and unpin require `actor.kind === 'human'`. Any other actor receives `403`. These actions do **not** require the **Worktree** writer lock and remain allowed while a turn is `running` and while the **Code Session** is `archived`.
6. **Sticky unbind:** After a human unbind, current-branch lookup MUST NOT recreate that binding. The sticky row is cleared only by human rebind or by this **Code Session** opening or updating that same **Pull Request**.
7. **GitHub confirmation:** Manual bind MUST confirm the **Pull Request** with `gh` before inserting a row. Failed confirmation inserts nothing.
8. **No secret leakage:** REST, WS, list payloads, and `read_code_session` never include `gh` tokens or host credential paths.
9. **Existing PR path stays:** Inspector and **Bot** card continue to use per-**Worktree** `getPullRequestStatus(worktreePath)`. Bindings are additive.
10. **Concurrency cap:** At most **4** `gh` **Pull Request** lookups run at once in the daemon process.

---

## 3. Data & Contract Changes

### 3.1 SQLite Migration v8 (`packages/storage/src/sqlite/migrations.ts`)

| Table | Column | SQLite Type / Values | Default / Nullability / Notes |
| --- | --- | --- | --- |
| `code_sessions` *(altered)* | `pinned_pr_host` | `TEXT` | Nullable. All four pin columns are null together or set together. |
| `code_sessions` | `pinned_pr_owner` | `TEXT` | Nullable, lowercase |
| `code_sessions` | `pinned_pr_repo` | `TEXT` | Nullable, lowercase |
| `code_sessions` | `pinned_pr_number` | `INTEGER` | Nullable, `> 0` |
| `code_session_pull_requests` `(new)` | `id` | `TEXT PRIMARY KEY` | `cspr_<uuid>` |
| `code_session_pull_requests` | `workspace_id` | `TEXT NOT NULL` | FK `workspaces(id) ON DELETE CASCADE` |
| `code_session_pull_requests` | `code_session_id` | `TEXT NOT NULL` | FK `code_sessions(id) ON DELETE CASCADE` |
| `code_session_pull_requests` | `host` | `TEXT NOT NULL` | GitHub host, e.g. `github.com` |
| `code_session_pull_requests` | `owner` | `TEXT NOT NULL` | Lowercase |
| `code_session_pull_requests` | `repo` | `TEXT NOT NULL` | Lowercase |
| `code_session_pull_requests` | `number` | `INTEGER NOT NULL` | `> 0` |
| `code_session_pull_requests` | `url` | `TEXT NOT NULL` | Canonical **Pull Request** URL |
| `code_session_pull_requests` | `title` | `TEXT NOT NULL` | Last snapshot |
| `code_session_pull_requests` | `state` | `TEXT NOT NULL` | `'OPEN' \| 'CLOSED' \| 'MERGED'` |
| `code_session_pull_requests` | `is_draft` | `INTEGER NOT NULL` | `0 \| 1` |
| `code_session_pull_requests` | `review_decision` | `TEXT` | Nullable |
| `code_session_pull_requests` | `checks_status` | `TEXT` | `'passing' \| 'failing' \| 'pending' \| 'unknown'` or null |
| `code_session_pull_requests` | `mergeable` | `TEXT` | Nullable `'MERGEABLE' \| 'CONFLICTING' \| 'UNKNOWN'` |
| `code_session_pull_requests` | `merge_state_status` | `TEXT` | Nullable GitHub `mergeStateStatus` |
| `code_session_pull_requests` | `head_ref_name` | `TEXT` | Nullable |
| `code_session_pull_requests` | `base_ref_name` | `TEXT` | Nullable |
| `code_session_pull_requests` | `github_updated_at` | `TEXT` | Nullable ISO-8601 |
| `code_session_pull_requests` | `origin` | `TEXT NOT NULL` | `'lookup' \| 'session_action' \| 'manual'` |
| `code_session_pull_requests` | `fetched_at` | `TEXT NOT NULL` | ISO-8601 of last successful `gh` read |
| `code_session_pull_requests` | `created_at` | `TEXT NOT NULL` | ISO-8601 |
| `code_session_pull_request_unbinds` `(new)` | `workspace_id` | `TEXT NOT NULL` | FK `workspaces(id) ON DELETE CASCADE` |
| `code_session_pull_request_unbinds` | `code_session_id` | `TEXT NOT NULL` | FK `code_sessions(id) ON DELETE CASCADE` |
| `code_session_pull_request_unbinds` | `host` | `TEXT NOT NULL` | |
| `code_session_pull_request_unbinds` | `owner` | `TEXT NOT NULL` | Lowercase |
| `code_session_pull_request_unbinds` | `repo` | `TEXT NOT NULL` | Lowercase |
| `code_session_pull_request_unbinds` | `number` | `INTEGER NOT NULL` | |
| `code_session_pull_request_unbinds` | `unbound_at` | `TEXT NOT NULL` | ISO-8601 |
| `code_session_pull_request_unbinds` | PK | | `PRIMARY KEY (code_session_id, host, owner, repo, number)` |

**Required indexes in Migration v8:**
- `CREATE UNIQUE INDEX uq_code_session_pull_requests_identity ON code_session_pull_requests(code_session_id, host, owner, repo, number);`
- `CREATE INDEX idx_code_session_pull_requests_session ON code_session_pull_requests(code_session_id);`

Existing v7 databases upgrade in place. Fresh databases apply v1–v8. No backfill job: first hydrate lookup creates bindings.

### 3.2 Contracts (`packages/contracts`)

| File / Schema | Change | Exact Values / Shape |
| --- | --- | --- |
| `code-sessions.ts` — `PullRequestStatusSchema` | Add optional fields | `mergeable?: 'MERGEABLE' \| 'CONFLICTING' \| 'UNKNOWN'`, `mergeStateStatus?: string` |
| `code-sessions.ts` — `PullRequestGlanceSchema` `(new)` | Enum | `'merged' \| 'closed' \| 'draft' \| 'conflicts' \| 'checks_failing' \| 'changes_requested' \| 'checks_pending' \| 'ready' \| 'open'` |
| `code-sessions.ts` — `PullRequestBindingOriginSchema` `(new)` | Enum | `'lookup' \| 'session_action' \| 'manual'` |
| `code-sessions.ts` — `PullRequestBindingSchema` `(new)` | Object | `{ host, owner, repo, number, url, title, state, isDraft, reviewDecision, checksStatus, mergeable, mergeStateStatus, headRefName, baseRefName, githubUpdatedAt, origin, fetchedAt, glance }` |
| `code-sessions.ts` — `CodeSessionSummarySchema` | Extend | Add `pullRequestBindings: PullRequestBinding[]` (default `[]`), `pinnedPullRequest: { host, owner, repo, number } \| null` (default `null`), `primaryPullRequest: PullRequestBinding \| null` (default `null`) |
| `code-sessions.ts` — `GetCodeSessionResponseSchema` | Extend | Same three fields as summary |
| `code-sessions.ts` — bind/unbind/pin inputs `(new)` | Objects | `BindPullRequestInput`: `{ ref: string }`. `PullRequestIdentityInput`: `{ host?: string, owner: string, repo: string, number: number }`. Responses return the updated summary association fields. |
| `code-sessions.ts` — `RefreshCodeSessionPullRequestsInputSchema` `(new)` | Object | `{ refresh?: boolean }` default false |
| `ws.ts` | Add event | `'code_session.pull_requests_updated'` payload `{ codeSessionId, pullRequestBindings, pinnedPullRequest, primaryPullRequest }` |

`computePullRequestGlance(status)` lives in `packages/contracts/src/code-sessions.ts` and is the only glance implementation. First match wins:

1. `state === 'MERGED'` → `merged`
2. `state === 'CLOSED'` → `closed`
3. `isDraft === true` → `draft`
4. `mergeable === 'CONFLICTING'` OR `mergeStateStatus === 'DIRTY'` → `conflicts`
5. `checksStatus === 'failing'` → `checks_failing`
6. `reviewDecision === 'CHANGES_REQUESTED'` → `changes_requested`
7. `checksStatus === 'pending'` → `checks_pending`
8. `state === 'OPEN'` AND NOT draft AND (`reviewDecision === 'APPROVED'` OR `reviewDecision` is null/undefined) AND `checksStatus` is not `failing` or `pending` → `ready`
9. else → `open`

`reviewDecision === 'REVIEW_REQUIRED'` is `open` unless a higher rule matches. `checksStatus === 'unknown'` or omitted does not block `ready`.

**Primary Pull Request selection** (`selectPrimaryPullRequest(bindings, pin, defaultHeadRefName)`):
1. If pin matches a current binding, that binding is primary.
2. Else if `defaultHeadRefName` is non-null, bindings whose `headRefName` equals that branch; if several, the one with latest `githubUpdatedAt` (tie: higher `number`).
3. Else latest binding with `state === 'OPEN'` by `githubUpdatedAt` (includes drafts).
4. Else latest binding by `githubUpdatedAt`.
5. Empty bindings → `null`.

**Default Worktree:** among current mounts ordered by `mountedAt` ascending, the first `worktree.origin === 'managed'`, else the earliest mount. Live HEAD is `git symbolic-ref --short HEAD` in that **Worktree** path. If the path is missing, HEAD is detached, or the session has no mounts, `defaultHeadRefName` is `null`.

### 3.3 Daemon REST API (`apps/daemon`, control plane `43010`, Bearer auth)

| Endpoint | Request Payload / Query | Response (`2xx`) / Error Codes |
| --- | --- | --- |
| `GET /code-sessions` | existing query | Existing `{ codeSessions }` with association fields from SQLite snapshots. MUST NOT wait on `gh`. |
| `GET /code-sessions/:id` | — | Existing detail plus association fields from SQLite snapshots. |
| `POST /code-sessions/pull-requests/refresh` | `{ refresh?: boolean }` | `200 { ok: true }`. Starts hydrate/focus refresh for all workspace **Code Sessions** (active and archived). Honors 30s cache unless `refresh: true`. Cap 4. Broadcasts `code_session.pull_requests_updated` as each session finishes. |
| `POST /code-sessions/:id/pull-requests/bind` | `{ ref: string }` | `200` association fields. `400` invalid ref. `404` session or **Pull Request** not found. `403` non-human. `502` `gh` unavailable. |
| `POST /code-sessions/:id/pull-requests/unbind` | `{ host?, owner, repo, number }` | `200` association fields. `404` if that binding is absent. `403` non-human. |
| `POST /code-sessions/:id/pull-requests/pin` | `{ host?, owner, repo, number }` | `200` association fields. `404` if not currently bound. `403` non-human. Replaces any previous pin. |
| `POST /code-sessions/:id/pull-requests/unpin` | — | `200` association fields. No-op success if already unpinned. `403` non-human. |
| `GET /code-sessions/:id/pr-status` | existing | Unchanged worktree map for inspector / **Bot** card. Also fetches `mergeable,mergeStateStatus` into `PullRequestStatus`. |

Omitted `host` defaults to the host `gh` uses for that repo, else `github.com`.

Register `POST /code-sessions/pull-requests/refresh` on the `/api/v1/code-sessions` router **before** `/:id` routes so `pull-requests` is not captured as a session id.

### 3.4 `gh` lookup rules (`apps/daemon/src/code/git-worktree.ts`)

Keep existing 30s TTL and 5s timeout. Add:

- `listPullRequestsForHead(worktreePath, headRefName)` → `gh pr list --head <headRefName> --state open --json number,title,url,state,isDraft,reviewDecision,statusCheckRollup,headRefName,baseRefName,updatedAt,mergeable,mergeStateStatus`. If that list is empty, `gh pr list --head <headRefName> --state all --limit 20` with the same JSON fields, then keep the single most recently `updatedAt` item whose `state` is `MERGED` or `CLOSED`.
- `getPullRequestByIdentity({ host, owner, repo, number })` → `gh pr view <number> --repo <host>/<owner>/<repo> --json` the same fields. Cache key: `identity:<host>/<owner>/<repo>#<number>`.
- Existing `getPullRequestStatus(worktreePath)` adds `mergeable,mergeStateStatus` to `--json`.
- Resolve `host/owner/repo` for a worktree with `gh repo view --json nameWithOwner,url` in that worktree (or stored identity after archive).

Current-branch auto-bind for a session: for each mount whose path exists, read live HEAD; skip detached HEAD and missing paths; list **Pull Requests** for that head; insert missing bindings with `origin = 'lookup'` unless a sticky unbind exists.

Refresh bound **Pull Requests** by identity, including archived sessions and sessions whose managed **Worktree** directories were removed.

---

## 4. State Transitions & Edge Cases

### Lifecycle

- Unbound --(lookup / session open-or-update / human bind)--> Bound
- Bound --(human unbind)--> Unbound + sticky unbind row
- Sticky unbind --(human bind OR this session open/update of that **Pull Request**)--> Bound, sticky row deleted
- Unpinned --(human pin of a current binding)--> Pinned
- Pinned --(human unpin OR unbind of the pinned **Pull Request**)--> Unpinned
- Session delete --(delete **Code Session**)--> association rows and pin gone; GitHub **Pull Request** unchanged

### Edge Cases & Failure Modes

| Scenario | Expected Behavior |
| --- | --- |
| Duplicate human bind of an already bound **Pull Request** | `200` no-op. Existing row and origin stay. |
| Human bind of a sticky-unbound **Pull Request** | Clear sticky row, insert/refresh binding with `origin = 'manual'`. |
| Lookup finds a sticky-unbound **Pull Request** | Skip insert. |
| Session `open_pull_request` / human `POST .../pr` for a sticky-unbound **Pull Request** | Clear sticky row, bind with `origin = 'session_action'`. |
| Head branch has one or more `OPEN` **Pull Requests** | Bind every `OPEN` one, including drafts. Do not auto-bind older `MERGED`/`CLOSED` ones. |
| Head branch has no `OPEN` **Pull Request** | Bind the single most recently updated `MERGED` or `CLOSED` **Pull Request** for that head. |
| New `OPEN` **Pull Request** appears after a `MERGED` binding already exists | Keep the merged binding. Add the open ones. Recompute primary. |
| Worktree switches branch | Keep existing bindings. Add lookup results for the new live HEAD. |
| Two **Code Sessions** mount the same branch | Each session gets its own binding rows for the same identity. |
| Idle session, all mounts `reader` | Primary matching uses **Default Worktree**, not `role === 'writer'`. |
| Archived session, managed **Worktree** directory gone | Skip branch lookup for missing paths. Refresh existing bindings by identity. Glance still shows. |
| GitHub 404 / inaccessible on refresh | Keep binding and last snapshot. Do not auto-unbind. Rail keeps last glance. |
| `gh` missing, unauthenticated, timeout, or non-GitHub remote | Refresh fails. List/rail still return snapshots. Manual bind returns `502`. No rail error badge. |
| Invalid bind ref, issue URL, or non-PR text | `400`. Disclosure shows inline error. No row inserted. |
| Pin identity not currently bound | `404`. Pin unchanged. |
| Unbind of pinned **Pull Request** | Delete binding, insert sticky unbind, clear pin, recompute primary. |
| `GET /code-sessions` during in-flight refresh | Returns current snapshots immediately. Later WS updates replace them. |
| Concurrent bind and lookup of the same identity | Unique index wins. Second insert is treated as duplicate no-op. |
| Daemon restart | Bindings, pins, sticky unbinds, and snapshots reload from SQLite. Next hydrate refresh updates from GitHub. |
| Focus refresh while 30s cache is fresh | Skip `gh` for those identities. |
| Window unfocused | No refresh timer and no `gh` fan-out. |
| Chat message contains a **Pull Request** URL | No bind. |
| Non-human bind/unbind/pin/unpin | `403`. |

---

## 5. Exact Touchpoints (Files / Tools / UI)

### Reuse / Extend (Do Not Duplicate)
- **Storage:** `packages/storage/src/repositories.ts` (`StorageRepositories`, `CodeSessionRepository`), `packages/storage/src/sqlite/migrations.ts`, `packages/storage/src/sqlite/schema.ts`, `packages/storage/src/sqlite/provider.ts`.
- **Contracts:** `packages/contracts/src/code-sessions.ts` (`PullRequestStatusSchema`, `CodeSessionSummarySchema`, `GetCodeSessionResponseSchema`), `packages/contracts/src/ws.ts`, `packages/contracts/src/index.ts`, `packages/contracts/src/contracts.test.ts`.
- **Daemon git/`gh`:** `apps/daemon/src/code/git-worktree.ts` (`getPullRequestStatus`, `openOrEditPullRequest`, `invalidatePrCache`, `getCurrentBranch`, 30s cache, 5s timeout), `apps/daemon/src/code/code-session-orchestrator.ts` (`listCodeSessions`, `getCodeSession`, `getPrStatus`, `openOrEditPullRequest`, `refreshPrStatusesAndBroadcast`, `buildCodeSessionContextSnapshot`, `addMount`, turn completion), `apps/daemon/src/routes/code-sessions.ts`, `apps/daemon/src/harness-mcp.ts` (`read_code_session` / `execReadCodeSession`).
- **Desktop:** `apps/desktop/src/renderer/src/lib/api/client.ts`, `apps/desktop/src/renderer/src/lib/api/types.ts`, `apps/desktop/src/renderer/src/lib/stores/code-sessions.svelte.ts` (`hydrate`), `apps/desktop/src/renderer/src/lib/stores/code-session-events.ts`, `apps/desktop/src/renderer/src/App.svelte`, `apps/desktop/src/renderer/src/lib/components/code/CodeRail.svelte`, `WorktreeInspector.svelte` `openPrUrl` / `window.singularity.openExternal`.
- **UI primitives:** existing `floating-panel` chrome, `Button.svelte`, Lucide icons already used on the Code surface. Follow [06-ui-ux-design.md](../06-ui-ux-design.md). Read [`.agents/references/svelte-5-llms.txt`](../../.agents/references/svelte-5-llms.txt) before editing Svelte.

### Packages / Files to Modify or Create
- **`packages/contracts`:** Edit `code-sessions.ts`, `ws.ts`, `contracts.test.ts`.
- **`packages/storage`:** Edit `repositories.ts`, `sqlite/migrations.ts`, `sqlite/schema.ts`, `sqlite/provider.ts`, `sqlite/provider.test.ts`. Add `PullRequestBindingRepository` `(new)` on `StorageRepositories`.
- **`apps/daemon`:** Edit `git-worktree.ts`, `git-worktree.test.ts`, `code-session-orchestrator.ts`, `code-sessions.test.ts`, `routes/code-sessions.ts`, `harness-mcp.ts`, `harness-code-sessions.test.ts`. Add `apps/daemon/src/code/pull-request-bindings.ts` `(new)` for parse/bind/primary/refresh orchestration helpers if that keeps the orchestrator from growing another thousand lines.
- **`apps/desktop`:** Edit `client.ts`, `client.test.ts`, `types.ts`, `code-sessions.svelte.ts`, `code-session-events.ts`, `code-session-events.test.ts`, `App.svelte`, `CodeRail.svelte`. Add `apps/desktop/src/renderer/src/lib/components/code/CodeSessionPrDisclosure.svelte` `(new)` and `apps/desktop/src/renderer/src/lib/pull-request-glance.ts` `(new)` for labels, colors, and icons.

### `read_code_session` (`apps/daemon/src/harness-mcp.ts`)
Keep today’s per-**Worktree** `prStatus`. Add:
- `pullRequestBindings`
- `pinnedPullRequest`
- `primaryPullRequest`

Do **NOT** add bind/unbind/pin tools. Do **NOT** change `CodeSessionBotCard.svelte`.

### UI / Surface Contract (`apps/desktop`)

```text
┌────────────────────┐
│ ● fix-auth    ◆ +1 │  ← runtime dot, title, glance icon, extra count
│ ○ add-tests        │  ← no binding: no glance chrome
└────────────────────┘
         ┌──────────────────────────────────┐
         │ #42  Fix auth redirect     Ready │
         │ 0xRBell/singularity              │
         │ #41  Earlier attempt      Merged │
         │ Bind owner/repo#number or URL    │
         └──────────────────────────────────┘
```

- **Row:** Keep runtime/archived dot, truncated title, pending-approval count. When `primaryPullRequest` is non-null, show a glance icon colored by §3.2 mapping: `ready` → `text-success`; `checks_pending` and `changes_requested` → `text-warning`; `conflicts` and `checks_failing` → `text-error`; `merged` → `text-primary`; `draft`, `open`, `closed` → `text-base-content/45`. Icons: Draft `GitPullRequestDraft`, Open-family (`open`, `ready`, `checks_pending`, `checks_failing`, `changes_requested`, `conflicts`) `GitPullRequest`, Merged `GitMerge`, Closed `GitPullRequestClosed`. If `pullRequestBindings.length > 1`, show quiet `+N` where `N = length - 1`. Accessible name includes the short label.
- **Short labels:** `Draft`, `Open`, `Checks pending`, `Checks failing`, `Changes requested`, `Conflicts`, `Ready`, `Merged`, `Closed`.
- **Empty:** No binding → no icon and no `+N`.
- **Disclosure:** Opens immediately on pointer hover or keyboard focus. `floating-panel` to the right of the row. Lists **Primary Pull Request** first, then remaining bindings by `githubUpdatedAt` descending. Each item: `#number`, title truncated to 48 characters, `owner/repo`, short glance label. Full title in `title` / accessible name. Separate controls: open GitHub, pin or unpin, unbind. Bind field accepts `owner/repo#number` or a GitHub **Pull Request** URL (`/pull/<number>`). Enter submits. Invalid input shows inline error in the disclosure.
- **Focus group:** Row + disclosure are one focus group. Escape closes. Blur closes only when focus leaves both. Pointer may move onto the list without closing. Row click still selects the **Code Session**. Activating the **Pull Request** link opens GitHub via `openExternal`.
- **Archived rows:** Same glance and disclosure actions.
- **Loading:** Paint snapshot glance immediately. No rail error badge when refresh fails. No stale badge.
- **Hydrate / focus:** `codeSessionsStore.hydrate()` loads list snapshots, then `POST /code-sessions/pull-requests/refresh`. `App.svelte` listens for window `focus` and `document.visibilitychange` becoming visible, and calls the same refresh. Apply `code_session.pull_requests_updated` in `code-session-events.ts`.

---

## 6. Ordered Milestones

1. **Milestone 1 — Contracts, Migration v8, Storage, Glance Function:** Add binding schemas, glance helper, primary selector, WS event, Migration v8, Drizzle tables, and `PullRequestBindingRepository`. Extend `CodeSessionSummary` / get-detail types with default empty association fields so existing list/get keep compiling.
   - *Owns:* `packages/contracts/src/**`, `packages/storage/src/**`
   - *Exit check:* Storage tests prove v7→v8 upgrade, unique identity, cascade delete with the **Code Session**, pin columns, and sticky-unbind primary key. Contract tests prove glance precedence and primary selection, including pin, **Default Worktree** head match, and empty bindings.

2. **Milestone 2 — Daemon bind, lookup, refresh, REST/WS, `read_code_session`** *(depends on M1; parallel with M3 after M1)*: Implement identity `gh` view/list, current-branch auto-bind, session-action bind after open/edit PR, human REST, refresh endpoint with cap 4, list/get snapshot fields, WS updates, turn-complete and mount lookup, archive-safe identity refresh, and extended `read_code_session`.
   - *Owns:* `apps/daemon/src/**`
   - *Exit check:* Daemon tests prove auto-bind of every open head **Pull Request**, merged fallback, sticky unbind, human-only `403`, duplicate bind no-op, 404 refresh keeps snapshot, `GET /code-sessions` returns snapshots without requiring live `gh`, and `read_code_session` returns bindings plus unchanged worktree `prStatus`.

3. **Milestone 3 — Code rail glance and disclosure** *(depends on M1; parallel with M2 after M1)*: Render glance icon, `+N`, disclosure, bind/pin/unbind, keyboard focus group, hydrate + window-focus refresh, and WS application. Leave inspector and **Bot** card visuals unchanged.
   - *Owns:* `apps/desktop/src/**`
   - *Exit check:* Desktop unit/store tests pass for glance mapping, `+N`, WS patch, and list rendering. Light + Dark visual checks confirm rail glance and disclosure against [06-ui-ux-design.md](../06-ui-ux-design.md).

---

## 7. Verification ("Done When")

### Automated Gates
- `mise exec -- pnpm build`
- `mise exec -- pnpm typecheck`
- `mise exec -- pnpm test`

### Behavioral Checks (Unit / Integration)
- `(M1)` Migration v8 upgrades a v7 DB without data loss; unique identity rejects a second insert of the same session **Pull Request**; deleting a **Code Session** deletes its bindings and sticky unbinds.
- `(M1)` `computePullRequestGlance` returns `merged`, `closed`, `draft`, `conflicts`, `checks_failing`, `changes_requested`, `checks_pending`, `ready`, and `open` for the §3.2 cases, including `REVIEW_REQUIRED` → `open` and unknown checks with `APPROVED` → `ready`.
- `(M1)` `selectPrimaryPullRequest` prefers pin, then **Default Worktree** head match, then latest `OPEN`, then latest binding.
- `(M2)` Lookup on a mounted head with two open **Pull Requests** binds both; with none open, binds the latest merged or closed one.
- `(M2)` Human unbind inserts a sticky row; later lookup does not rebind; human bind or session `openOrEditPullRequest` clears the sticky row and rebinds.
- `(M2)` Bind/unbind/pin/unpin from a non-human actor return `403`. Bind with an issue URL returns `400`. Bind when `gh` fails returns `502` and inserts nothing. Duplicate bind returns `200` and leaves one row.
- `(M2)` Refresh 404 keeps the binding and snapshot. `GET /code-sessions` includes snapshot association fields when `gh` is stubbed unavailable.
- `(M2)` After a successful `openOrEditPullRequest`, the session has a `session_action` binding. Adding a mount triggers lookup for that mount’s live HEAD.
- `(M2)` `read_code_session` still returns worktree `prStatus` and also returns `pullRequestBindings` and `primaryPullRequest`. No bind tool is registered.
- `(M2)` Concurrent refresh never exceeds 4 in-flight `gh` **Pull Request** lookups.
- `(M3)` Rail row with no bindings shows no glance icon. One binding shows icon. Two bindings show icon and `+1`. Accessible name includes the short label.
- `(M3)` Disclosure lists primary first, truncates titles at 48 characters, opens immediately on focus, stays open while focus moves into pin/unbind, and closes on Escape.
- `(M3)` `code_session.pull_requests_updated` replaces that session’s association fields. Window focus triggers refresh. Inspector still reads `prStatusBySession`.

### Manual / Visual Checks
- Visually verify Code rail glance, `+N`, empty rows, archived rows, and the disclosure (including bind error) in **both Light and Dark themes** against [06-ui-ux-design.md](../06-ui-ux-design.md).
- Confirm inspector PR badge and conversation **Bot** card are visually unchanged.
