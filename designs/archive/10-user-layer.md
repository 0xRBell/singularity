> **Archived.** This spec is implemented. The code in `packages/*` and `apps/*` is the source of truth. Do not treat this file as current unless a task explicitly asks for it.

# User Layer (`~/.agents/`) — Skills, Rules, MCP Servers, Hooks & Plugins

**One-liner:** Read-in-place **User Layer** loader for `~/.agents/`—the user's filesystem owns all files under `~/.agents/` (strictly read-only to Singularity); Singularity owns discovery, precedence, read-only sandbox grants, digest-gated **Capability Review** for executables, and DB-only approval/override state.
**Status:** Implemented
**Depends on:** Phases 1–5 (`packages/contracts`, `packages/storage`, `packages/acp`, `packages/plugins`, `apps/daemon`, `apps/desktop`). Independent of Phase 8 (**Attachments**).
**References:** [GLOSSARY.md](../../GLOSSARY.md), [ADR-0001](../../docs/adr/0001-decoupled-local-daemon.md), [ADR-0003](../../docs/adr/0003-swappable-storage-and-filesystem-boundary.md), [ADR-0008](../../docs/adr/0008-user-layer-and-trust-boundary.md), [03-plugins-and-standards.md](./03-plugins-and-standards.md), [05-persistence-and-daemon-api.md](./05-persistence-and-daemon-api.md), [06-ui-ux-design.md](../06-ui-ux-design.md), [07-code-sessions.md](./07-code-sessions.md).

---

## 1. Non-Goals & Scope Fence

- Do **NOT** copy, symlink, or sync any file from `~/.agents/` into `~/Singularity/` or `~/.singularity/plugins/`.
- Do **NOT** provide write/edit/delete actions against `~/.agents/` from the daemon API or Desktop UI (all overrides and approvals live strictly in SQLite).
- Do **NOT** load harness-specific directories or files: `commands/`, `workflows/`, `agents/`, `subagents/`, provider memory stores, or harness `settings.json` / `config.json`.
- Do **NOT** add multi-directory custom skill-path lists in v1 (keep the single `userAgentsEnabled` toggle seam on `WorkspaceSettings`; leave path resolution injectable via `PluginManagerOptions.userAgentsDir` for tests).
- Do **NOT** store raw `env` values, HTTP `headers`, or raw executable config JSON from `~/.agents/` in SQLite, audit logs, WebSocket payloads, or REST responses.
- Do **NOT** auto-activate executable surfaces (`.mcp.json`, `mcp.json`, `hooks/hooks.json`, or `plugins/*/` bundles containing executable code) without an explicit digest-matched approval.
- Do **NOT** modify `GLOSSARY.md` terms already settled or add `shadcn-svelte` / Electron imports in `apps/daemon`.
- Do **NOT** show a blocking startup modal when pending **User Layer** executables are discovered (surface them inline in **Plugins & MCP**).

---

## 2. Invariants & Security Boundaries

1. **Workspace tenancy & storage boundary:** Every row in `user_layer_items` carries `workspace_id` FK referencing `workspaces(id) ON DELETE CASCADE`. Only `packages/storage` executes SQL (`ADR-0003`).
2. **Strict read-in-place & zero mutation:** Singularity never creates, modifies, renames, chmods, or deletes any path inside `~/.agents/` or its symlink targets.
3. **Hard-deny precedence over symlinks and `readOnlyExtraPaths`:**
   - Hard-denied host trees (`~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.kube`, `~/Documents`, `~/Desktop`, `~/Downloads`, `~/Pictures`, `~/Movies`, `~/Library/Keychains`, `~/Library/Cookies`, `~/.netrc`, `/etc/passwd`, `/etc/master.passwd`, `/etc/shadow`, `/etc/sudoers`), `policy.appInternalRoot` (`~/.singularity/`), and all peer **Bot** `private/` directories (`policy.otherBotPrivateDirs`, and all `<workspaceRoot>/bots/*/private/` in `code_session` mode) MUST remain unreadable even if a symlink inside `~/.agents/` points inside them.
   - Conflicting symlinks are excluded from `readOnlyExtraPaths` and emit a non-fatal warning entry (`code: 'symlink_denied'`).
   - In macOS Seatbelt SBPL (last matching rule wins), `(allow file-read* (subpath ...))` for `readOnlyExtraPaths` MUST be emitted **before** all hard-deny rules, and `file-write*` MUST never be allowed on `readOnlyExtraPaths`.
4. **Split trust boundary (passive vs. executable):**
   - Passive artifacts (`skills/*/SKILL.md`, `AGENTS.md`, `rules/*.md`, `references/`) activate automatically whenever `workspace.settings.userAgentsEnabled === true`.
   - Executable artifacts (`.mcp.json` / `mcp.json`, `hooks/hooks.json`, and `plugins/*/` bundles where `requiresReview === true`) remain `pending_review` until the user approves the exact current SHA-256 `definitionDigest`.
   - Any disk change that changes `definitionDigest` immediately resets the item to `pending_review` and excludes it from new **Sessions** and hook runs until re-approved.
5. **No raw secrets in persistence or logs:**
   - `user_layer_items` stores **only** approval digest and enable/disable state—zero `env`, `headers`, tokens, or raw JSON configs.
   - `${secret:KEY}` placeholders inside **User Layer** MCP configs resolve through `SecretStore`; literal env vars/headers from `~/.agents/` are injected **exclusively** into that target MCP child process or HTTP header (via the stdio-to-HTTP shim when `supportsMcpHttp === false`) and registered with `SecretRedactor`.
   - REST endpoints for the **User Layer** return `CapabilityReview` metadata (command, args, url, secret placeholder refs, **never** raw `env` or `headers` values).
   - Audit log actions (`user_layer.approved`, `user_layer.updated`, `user_layer.rescanned`) record only `itemKey`, `kind`, `digest`, and `enabled`.
6. **Layering & precedence:**
   - **Skills:** `bot` > `workspace` > `user` (direct `~/.agents/skills/*`, then `~/.agents/plugins/*` bundles) > `plugin` (installed Singularity **Plugins**).
   - **MCP Servers:** standalone **Workspace** **MCP Server** > `~/.agents/.mcp.json` (or `mcp.json`) > `~/.agents/plugins/*/` > installed **Plugin** (deduplicated by `config.id`, case-sensitive exact match).
   - **Rules:** `## User Rules (AGENTS.md)` is injected additively **before** **Workspace** and **Bot** `AGENTS.md` for **Bots** (never overriding Layer 1 Harness Preamble), and **before** mounted **Worktree** repo instruction files for **Code Sessions** (without injecting `~/Singularity/` workspace rules).
7. **Master toggle completeness:** When `workspace.settings.userAgentsEnabled === false`, zero **User Layer** **Skills**, **Rules**, **MCP Servers**, **Hooks**, **Plugins**, or `readOnlyExtraPaths` are injected into **Bots**, **Code Sessions**, or `harness-mcp.ts`.
8. **Prompt budget cap:** Total injected **User Layer** rules (`AGENTS.md` + active `rules/*.md`) are capped at **32,768 bytes** (UTF-8); overflow truncates cleanly on a line boundary and surfaces a visible warning (`code: 'rules_truncated'`).
9. **Hook root containment:** Relative script commands inside `~/.agents/hooks/hooks.json` resolve against `~/.agents/` via `assertHookWithinPluginRoot`; relative scripts inside `~/.agents/plugins/<dir>/` resolve against that plugin directory. Hooks keep the minimal safe environment (`PATH`, `HOME`, `TMPDIR`, `NODE_ENV`, `SINGULARITY_HOOK_EVENT`, `SINGULARITY_PLUGIN_ID`).
10. **Skill/rule consumers:** Enabled **User Layer** **Skills** and **Rules** apply to both **Bots** (respecting existing `bot.skillOverrides`) and **Code Sessions**.

---

## 3. Data & Contract Changes

### 3.1 SQLite Migration (Version `7`: `0007_user_layer_state` in `packages/storage/src/sqlite/migrations.ts`)

| Table | Column | SQLite Type / Values | Default / Nullability / Notes |
| --- | --- | --- | --- |
| `user_layer_items` `(new)` | `id` | `TEXT PRIMARY KEY` | UUID (`uli_<uuid>`) |
| `user_layer_items` | `workspace_id` | `TEXT NOT NULL` | FK `workspaces(id) ON DELETE CASCADE` |
| `user_layer_items` | `item_key` | `TEXT NOT NULL` | Stable key: `mcp:<id>`, `hooks:root`, or `plugin:<folderSlug>` |
| `user_layer_items` | `kind` | `TEXT NOT NULL` | `'mcp' \| 'hooks' \| 'plugin'` |
| `user_layer_items` | `enabled` | `INTEGER NOT NULL` | Default `1` (`boolean` mode); user opt-out toggle |
| `user_layer_items` | `approved_digest` | `TEXT` | Nullable lowercase SHA-256 hex (64 chars); `NULL` until approved |
| `user_layer_items` | `approved_at` | `TEXT` | Nullable ISO-8601 UTC |
| `user_layer_items` | `updated_at` | `TEXT NOT NULL` | ISO-8601 UTC |

**Constraints & indexes:**
- `UNIQUE (workspace_id, item_key)` (`idx_user_layer_items_ws_key`)
- `CREATE INDEX IF NOT EXISTS idx_user_layer_items_ws_kind ON user_layer_items(workspace_id, kind);`
- **No migration on `workspaces`:** `userAgentsEnabled` lives inside existing `workspaces.settings_json` via `WorkspaceSettingsSchema`.

### 3.2 Shared Contracts (`packages/contracts`)

| File / Schema | Change | Exact Values / Shape |
| --- | --- | --- |
| `common.ts` — `WorkspaceSettingsSchema` | Extend | Add `userAgentsEnabled: z.boolean().default(true)` |
| `plugins.ts` — `SkillSourceLayerSchema` | Extend enum | `z.enum(['bot', 'workspace', 'user', 'plugin'])` |
| `plugins.ts` — `DiscoveredSkillSchema.shadowedBy` | Extend enum | `z.enum(['bot', 'workspace', 'user']).optional()` |
| `plugins.ts` — `RulesScopeSchema` | Extend enum | `z.enum(['workspace', 'bot', 'user'])` |
| `plugins.ts` — `RulesDocumentSchema` | Extend | Add `readOnly: z.boolean().default(false)`, `truncated: z.boolean().default(false)`, `sources: z.array(z.object({ path: z.string(), label: z.string(), byteSize: z.number().int().nonnegative() })).optional()` |
| `plugins.ts` — `UserLayerItemKindSchema` `(new)` | New enum | `z.enum(['mcp', 'hooks', 'plugin'])` |
| `plugins.ts` — `UserLayerReviewStatusSchema` `(new)` | New enum | `z.enum(['approved', 'pending_review', 'disabled'])` |
| `plugins.ts` — `UserLayerWarningSchema` `(new)` | New schema | `{ code: z.enum(['symlink_denied', 'symlink_loop', 'parse_error', 'rules_truncated', 'plugin_shadowed', 'mcp_shadowed']), path: z.string(), message: z.string() }` |
| `plugins.ts` — `UserLayerExecutableItemSchema` `(new)` | New schema | `{ itemKey, kind: UserLayerItemKindSchema, name, sourcePath, digest, status: UserLayerReviewStatusSchema, enabled: z.boolean(), approvedDigest: string \| null, approvedAt: string \| null, shadowedBy?: z.enum(['workspace', 'user_mcp']), review: CapabilityReviewSchema }` |
| `plugins.ts` — `UserLayerSummarySchema` `(new)` | New schema | `{ enabled: z.boolean(), rootPath: string, exists: z.boolean(), scannedAt: string, skillCount: number, rules: { exists: boolean, fileCount: number, byteSize: number, truncated: boolean, sources: Array<{ path: string, label: string, byteSize: number }> }, executables: UserLayerExecutableItemSchema[], warnings: UserLayerWarningSchema[] }` |
| `plugins.ts` — `ApproveUserLayerItemInputSchema` `(new)` | New schema | `{ digest: z.string().regex(/^[a-f0-9]{64}$/), enabled: z.boolean().optional() }` |
| `plugins.ts` — `UpdateUserLayerItemInputSchema` `(new)` | New schema | `{ enabled: z.boolean() }` |
| `ws.ts` — `UserLayerUpdatedPayloadSchema` `(new)` | New event payload | `{ workspaceId: string, enabled: boolean, pendingReviewCount: number, skillCount: number, warningCount: number, scannedAt: string }` (WS event type `'user_layer.updated'`; zero secrets/env/headers) |

### 3.3 Storage Repository (`packages/storage/src/repositories.ts`)

Extend `PluginRepository` (no parallel repo needed):
- `listUserLayerItems(workspaceId: string): Promise<UserLayerItemRecord[]>`
- `getUserLayerItem(workspaceId: string, itemKey: string): Promise<UserLayerItemRecord | null>`
- `upsertUserLayerItem(item: UserLayerItemRecord): Promise<UserLayerItemRecord>`
- `deleteUserLayerItem(workspaceId: string, itemKey: string): Promise<void>`

(`UserLayerItemRecord` type exported from `@singularity/contracts`.)

### 3.4 Daemon REST API (`apps/daemon`, control plane `43010`, Bearer auth)

Mounted at `/api/v1/user-layer`:

| Endpoint | Request Payload | Response (`2xx`) / Error Codes |
| --- | --- | --- |
| `GET /user-layer` | — | `200 { userLayer: UserLayerSummary }` |
| `POST /user-layer/rescan` | — | `200 { userLayer: UserLayerSummary }` (forces disk rescan, updates hooks/watcher, invalidates warm **Sessions** if content changed) |
| `POST /user-layer/items/:itemKey/approve` | `{ digest, enabled?: boolean }` (`:itemKey` URL-encoded) | `200 { item: UserLayerExecutableItem, userLayer: UserLayerSummary }`; `404` unknown item; `409` if `digest !== currentDigest` (file changed on disk before user clicked approve) |
| `PATCH /user-layer/items/:itemKey` | `{ enabled: boolean }` (`:itemKey` URL-encoded) | `200 { item: UserLayerExecutableItem, userLayer: UserLayerSummary }`; `404` unknown item |

Existing routes updated:
- `GET /skills`: includes `sourceLayer: 'user'` and `shadowedBy: 'user'` when `userAgentsEnabled === true`.
- `GET /rules?scope=user`: returns the combined read-only **User Layer** `RulesDocument` (`scope: 'user'`, `readOnly: true`, `truncated`, `sources`). `PUT /rules` with `scope: 'user'` returns `403 { error: 'User Layer rules (~/.agents/) are read-only' }`.
- `PATCH /settings` (existing workspace settings endpoint): toggling `settings.userAgentsEnabled` restarts/stops the `~/.agents/` watcher, refreshes hooks, invalidates warm **Sessions**, and broadcasts `user_layer.updated`.

---

## 4. State Transitions & Edge Cases

### Executable Item Lifecycle

`[Undiscovered]` --(found on disk; `requiresReview === true`)--> `[pending_review]`
`[pending_review]` --(`POST /approve` with matching SHA-256 `digest`)--> `[approved]`
`[approved]` --(disk edit changes `definitionDigest`)--> `[pending_review]`
`[approved | pending_review]` --(`PATCH { enabled: false }`)--> `[disabled]`
`[disabled]` --(`PATCH { enabled: true }`, digest still matches `approved_digest`)--> `[approved]`
`[disabled]` --(`PATCH { enabled: true }`, `approved_digest === null` or mismatched)--> `[pending_review]`
`[any]` --(removed from disk)--> `[Unloaded]` (DB row retained inert so re-adding the same item preserves prior `disabled` state or matching `approved_digest`; omitted from active `executables` list)

### Digest Definition (`computeExecutableDigest`)
- Canonical JSON serialization (object keys sorted recursively) hashed with SHA-256 hex:
  - `mcp`: `{ kind: 'mcp', config: { id, transport, command, args, env, url, headers } }`
  - `hooks`: `{ kind: 'hooks', hooks: sortedHooks }` (each: `{ event, matcher, command, timeoutMs, failMode }`)
  - `plugin`: `{ kind: 'plugin', pluginId, executables: { mcpServers, hooks, connectors, drivers } }`

### Edge Cases & Failure Modes

| Scenario | Expected Behavior |
| --- | --- |
| `~/.agents/` does not exist | Return `exists: false`, empty lists, zero errors, zero warnings; watcher attaches only if directory appears (no crash on `ENOENT`). |
| Malformed `.mcp.json`, `mcp.json`, or `hooks/hooks.json` | Skip only the malformed file, emit `UserLayerWarning { code: 'parse_error', path, message }`, keep all valid **Skills**, **Rules**, and other items active. |
| Both `.mcp.json` and `mcp.json` exist in `~/.agents/` | Load `.mcp.json` first; merge any non-colliding IDs from `mcp.json` (`.mcp.json` wins on duplicate `id` with `mcp_shadowed` warning). |
| Symlink in `~/.agents/skills/<name>` points to valid repo dir outside `~/.agents/` | Follow symlink for discovery, add resolved real target directory to `readOnlyExtraPaths`, allow `read_text_file` & Seatbelt read-only access. |
| Symlink points into `~/.ssh`, `~/.singularity/`, `~/Library/Keychains`, or peer **Bot** `private/` | Hard-deny check rejects target; exclude from `readOnlyExtraPaths`; emit `symlink_denied` warning; read remains blocked in both `checkPathAccess` and Seatbelt. |
| Symlink loop in `~/.agents/` | `resolveRealPathSafe` throws `SymlinkLoopError`; skip entry and emit `symlink_loop` warning. |
| Executable file changes between UI render and Approve click | `POST /user-layer/items/:itemKey/approve` returns `409 Conflict` with latest `review` + `digest`; UI refreshes card without approving stale commands. |
| Standalone **Workspace** **MCP Server** has same `config.id` as `~/.agents/.mcp.json` | Standalone **Workspace** server wins; **User Layer** item is annotated `shadowedBy: 'workspace'` with `mcp_shadowed` warning and NOT injected into **Sessions**. |
| `rules/*.md` total size exceeds 32,768 bytes | Include `AGENTS.md` first, then `rules/*.md` in lexicographic filename order; truncate at the last newline within 32,768 bytes; set `truncated: true` and emit `rules_truncated` warning. |
| `rules/*.md` has YAML frontmatter `alwaysApply: false` | Skip that file cleanly (still allow frontmatter-less `.md` files and `alwaysApply: true`). |
| Nested `~/.agents/plugins/<dir>/` contains executable code | Load in place via `loadPluginFromDirectory`; do NOT copy to `~/.singularity/plugins/`. Passive skills in it activate immediately (below direct `~/.agents/skills/`, above installed **Plugins**); executable MCP/hooks stay `pending_review` until approved. |
| Installed **Plugin** vs **User Layer** skill name collision | Direct `~/.agents/skills/` wins over `~/.agents/plugins/*/`, which wins over installed **Plugins**; **Workspace** and **Bot** win over all **User Layer** skills. Lower-layer duplicates get `shadowedBy: 'user'` (or `'workspace'`/`'bot'`). |
| Rapid multi-file save inside `~/.agents/` | `LocalPluginWatcher` debounces reloads (existing default debounce), recomputes snapshot hash, skips session invalidation if effective prompt/MCP/hooks/paths didn't change, and resets any changed executable digest to `pending_review`. |
| Daemon restarts while an approved item is unchanged on disk | Approval row in `user_layer_items` matches current SHA-256 digest → item loads as `approved` immediately without re-prompting. |
| `userAgentsEnabled` toggled `false` mid-run | Stop watcher, unregister **User Layer** hooks, remove `readOnlyExtraPaths`, invalidate warm **Sessions**, broadcast `user_layer.updated`. |
| `references/` exists under `~/.agents/` | Include resolved real path of `~/.agents/references/` (if not hard-denied) in `readOnlyExtraPaths` so **Skills** and **Rules** can reference shared docs read-only. |

---

## 5. Exact Touchpoints (Files / Tools / UI)

- **Reuse / extend:**
  - `packages/plugins/src/loader.ts` — reuse `parseMcpJsonSnippet`, `parseCompatHooksJson`, `loadPluginFromDirectory`, `buildCapabilityReview`.
  - `packages/plugins/src/skills.ts` — extend `discoverSkills` and `parseSkillFrontmatter` (reuse YAML frontmatter parser for `rules/*.md` `alwaysApply`).
  - `packages/plugins/src/rules.ts` — extend `resolveRulesPath` / `readRulesDocument` (reject writes when `scope === 'user'`).
  - `packages/plugins/src/hooks.ts` — reuse `HookRunner` & `assertHookWithinPluginRoot` (pass `~/.agents/` or plugin dir as `pluginRoot`).
  - `packages/plugins/src/mcp.ts` — extend `resolveBotMcpServers` to accept optional pre-merged **User Layer** servers with precedence and literal-env redaction.
  - `packages/plugins/src/installer.ts` — reuse `LocalPluginWatcher` for watching `~/.agents/`.
  - `packages/acp/src/isolator.ts` — extend `IsolationPolicy`, `sensitiveHostReadDenyPaths`, `checkPathAccess`, `buildSeatbeltProfile`, `buildCodeSessionSeatbeltProfile`.
  - `apps/desktop/src/renderer/src/lib/components/plugins/CapabilityReviewCard.svelte` — reuse inline for pending **User Layer** executables (add optional `mode?: 'install' | 'user_layer'` / `onApprove` / `onCancel` label support).

- **Packages / files to modify or create:**
  - `packages/contracts/src/common.ts`, `packages/contracts/src/plugins.ts`, `packages/contracts/src/ws.ts`
  - `packages/storage/src/repositories.ts`, `packages/storage/src/sqlite/schema.ts`, `packages/storage/src/sqlite/migrations.ts`, `packages/storage/src/sqlite/provider.ts`
  - `packages/plugins/src/user-layer.ts` `(new)`, `packages/plugins/src/skills.ts`, `packages/plugins/src/rules.ts`, `packages/plugins/src/mcp.ts`, `packages/plugins/src/hooks.ts`, `packages/plugins/src/index.ts`
  - `packages/acp/src/isolator.ts`
  - `apps/daemon/src/plugin-manager.ts`, `apps/daemon/src/routes/plugins.ts`, `apps/daemon/src/server.ts`, `apps/daemon/src/system-prompt.ts`, `apps/daemon/src/orchestrator.ts`, `apps/daemon/src/code/code-session-orchestrator.ts`, `apps/daemon/src/harness-mcp.ts`
  - `apps/desktop/src/renderer/src/lib/api/types.ts`, `apps/desktop/src/renderer/src/lib/api/client.ts`, `apps/desktop/src/renderer/src/lib/stores/plugins.svelte.ts`
  - `apps/desktop/src/renderer/src/lib/components/plugins/PluginsView.svelte`, `apps/desktop/src/renderer/src/lib/components/plugins/SkillsRulesTab.svelte`, `apps/desktop/src/renderer/src/lib/components/plugins/PluginsTab.svelte`, `apps/desktop/src/renderer/src/lib/components/plugins/McpServersTab.svelte`, `apps/desktop/src/renderer/src/lib/components/plugins/CapabilityReviewCard.svelte`
  - `apps/desktop/src/renderer/src/lib/components/chat/SkillAutocomplete.svelte`, `apps/desktop/src/renderer/src/lib/components/chat/ConversationView.svelte`

- **UI / surface (following [06-ui-ux-design.md](../06-ui-ux-design.md), Svelte 5 pure Runes):**
  - Read [`.agents/references/svelte-5-llms.txt`](../../.agents/references/svelte-5-llms.txt) before editing Svelte files.
  - **Plugins & MCP header (`PluginsView.svelte`):** Place the `~/.agents` master toggle (`userAgentsEnabled`) next to **Refresh / Rescan**, plus a compact warn badge when `pendingReviewCount > 0`.
  - **Inline review cards (`PluginsTab.svelte` / `McpServersTab.svelte`):** Render pending **User Layer** executables inline using `CapabilityReviewCard` with **Approve** and **Disable** buttons; render approved items with a neutral `User (~/.agents)` read-only badge and Enable/Disable toggle (no Delete button).
  - **Skills & Rules (`SkillsRulesTab.svelte`):** Update precedence line to `Bot > Workspace > User > Plugin`; add `User` badge tone (distinct neutral/info badge) and `Shadowed by User`; add `User (~/.agents) — Read-only` option to the Rules viewer dropdown showing loaded `sources` list, read-only textarea, and `rules_truncated` / `symlink_denied` warning banners when present.
  - **Composer autocomplete (`SkillAutocomplete.svelte`):** Support `sourceLayer: 'user'` badge.
  - **Empty / disabled / error states:** When `userAgentsEnabled === false`, show a calm inline note ("User Layer disabled"). When `~/.agents/` does not exist, show zero errors and the empty path hint.

```text
Plugins & MCP   [2 pending review]          [~/.agents: ON]  [Refresh]
───────────────────────────────────────────────────────────────────────
[Plugins]  [MCP Servers]  [Skills & Rules]  [Secrets]

┌─ Pending User Layer Review (~/.agents/.mcp.json) ───────────────────┐
│  github  ·  stdio: npx -y @modelcontextprotocol/server-github       │
│  [Approve]   [Disable]                                              │
└─────────────────────────────────────────────────────────────────────┘
```

- **System prompt update (`apps/daemon/src/system-prompt.ts`):**
  - Insert `## User Rules (AGENTS.md)` before `## Workspace Rules (AGENTS.md)` when `userRules` is non-empty.
  - Clarify in Layer 1 that read-only **User Layer** (`~/.agents/`) **Skills** and **Rules** are supported while Singularity Harness rules and **Bot** memory directories still take precedence over provider-native memory/rule stores.

---

## 6. Ordered Milestones

1. **Milestone 1 — Contracts & SQLite Storage (`user_layer_items` + `userAgentsEnabled`):** Add all §3.2 Zod schemas/enums, migration v7 (`0007_user_layer_state`), and `PluginRepository` CRUD methods.
   - *Owns:* `packages/contracts/src/{common,plugins,ws}.ts`, `packages/contracts/src/contracts.test.ts`, `packages/storage/src/{repositories.ts,sqlite/schema.ts,sqlite/migrations.ts,sqlite/provider.ts,sqlite/provider.test.ts}`
   - *Exit check:* `mise exec -- pnpm --filter @singularity/contracts --filter @singularity/storage build && mise exec -- pnpm --filter @singularity/contracts --filter @singularity/storage test` passes.

2. **Milestone 2 — User Layer Loader, Precedence & Digest** *(depends on M1; parallel with M3)*: Implement `packages/plugins/src/user-layer.ts` (`scanUserLayer`, `computeExecutableDigest`, `readUserRulesDocument` with 32 KB cap + `alwaysApply: false`), extend `skills.ts` (`bot > workspace > user > plugin`), `rules.ts` (read-only `user` scope guard), `mcp.ts` (precedence + literal env redaction), and `hooks.ts` (user root support).
   - *Owns:* `packages/plugins/src/{user-layer.ts,skills.ts,rules.ts,mcp.ts,hooks.ts,index.ts,plugins.test.ts}`
   - *Exit check:* `mise exec -- pnpm --filter @singularity/plugins build && mise exec -- pnpm --filter @singularity/plugins test` passes with symlink, 32 KB truncation, digest, and precedence tests.

3. **Milestone 3 — Isolation Boundary & Hard-Deny Helper** *(depends on M1; parallel with M2)*: Add `readOnlyExtraPaths?: string[]` and `isHardDeniedPath()` to `packages/acp/src/isolator.ts`; update `checkPathAccess`, `buildSeatbeltProfile`, and `buildCodeSessionSeatbeltProfile` so read-only extra paths work for both **Bots** and **Code Sessions** while hard denies always win (last-match-wins in Seatbelt) and writes stay denied.
   - *Owns:* `packages/acp/src/isolator.ts`, `packages/acp/src/__tests__/isolator.test.ts`
   - *Exit check:* `mise exec -- pnpm --filter @singularity/acp build && mise exec -- pnpm --filter @singularity/acp test` passes with hard-deny override-resistance and write-denial assertions.

4. **Milestone 4 — Daemon Wiring (`PluginManager`, Routes, Prompts, Orchestrators, MCP)** *(depends on M2, M3)*: Wire `PluginManager` (injectable `userAgentsDir`, DB approval state, `LocalPluginWatcher` live reload, WS `user_layer.updated`, secret-free audit logs), `/api/v1/user-layer` routes, `GET /rules?scope=user` / `403` on `PUT`, `system-prompt.ts` (`## User Rules (AGENTS.md)`), `orchestrator.ts` (skills, rules, `readOnlyExtraPaths` + warm-session fingerprint), `code-session-orchestrator.ts` (skills, rules, **User Layer** MCP servers, `readOnlyExtraPaths`), and `harness-mcp.ts` (`readOnlyExtraPaths`).
   - *Owns:* `apps/daemon/src/{plugin-manager.ts,server.ts,system-prompt.ts,orchestrator.ts,harness-mcp.ts,routes/plugins.ts,code/code-session-orchestrator.ts,plugins.test.ts,system-prompt.test.ts,code/code-sessions.test.ts}`
   - *Exit check:* `mise exec -- pnpm --filter @singularity/daemon build && mise exec -- pnpm --filter @singularity/daemon test` passes.

5. **Milestone 5 — Desktop UI (`apps/desktop`)** *(depends on M4)*: Update API client/types, `pluginsStore`, `PluginsView.svelte` (toggle + pending count badge), `CapabilityReviewCard.svelte`, `PluginsTab.svelte`, `McpServersTab.svelte`, `SkillsRulesTab.svelte`, `SkillAutocomplete.svelte`, and `ConversationView.svelte` to expose the **User Layer** read-only with inline review cards and warnings.
   - *Owns:* `apps/desktop/src/renderer/src/lib/{api/types.ts,api/client.ts,api/client.test.ts,stores/plugins.svelte.ts,components/plugins/PluginsView.svelte,components/plugins/PluginsTab.svelte,components/plugins/McpServersTab.svelte,components/plugins/SkillsRulesTab.svelte,components/plugins/CapabilityReviewCard.svelte,components/chat/SkillAutocomplete.svelte,components/chat/ConversationView.svelte}`
   - *Exit check:* `mise exec -- pnpm --filter @singularity/desktop build && mise exec -- pnpm --filter @singularity/desktop test` passes, plus Light & Dark visual verification.

---

## 7. Verification ("Done When")

### Automated Gates
- `mise exec -- pnpm build` — zero errors or warnings
- `mise exec -- pnpm typecheck` — zero errors or warnings
- `mise exec -- pnpm test` — zero failing tests

### Behavioral Checks (Unit / Integration)
- `(M1)` `WorkspaceSettingsSchema` defaults `userAgentsEnabled` to `true`; `SkillSourceLayerSchema` accepts `'user'`; `DiscoveredSkillSchema.shadowedBy` accepts `'user'`; `user_layer_items` enforces unique `(workspace_id, item_key)` and stores zero raw env/header fields.
- `(M2)` `discoverSkills` resolves precedence `bot > workspace > user (direct) > user (plugin) > plugin (installed)` with accurate `shadowedBy` tags and `bot.skillOverrides`.
- `(M2)` `readUserRulesDocument` reads `AGENTS.md` then sorted `rules/*.md`, skips dotfiles/non-`.md`/`alwaysApply: false`, truncates cleanly at **32,768 bytes** with `truncated: true` and `rules_truncated` warning.
- `(M2)` `scanUserLayer` handles missing `~/.agents/` (`exists: false`, zero errors), malformed `.mcp.json` / `hooks/hooks.json` (`parse_error` warning while valid items load), `.mcp.json` winning over `mcp.json`, and symlink loops (`symlink_loop` warning).
- `(M2)` `computeExecutableDigest` changes on any edit to command, args, env, url, headers, matcher, timeoutMs, or failMode and stays stable across key reordering.
- `(M3)` `checkPathAccess` allows `mode: 'read'` and denies `mode: 'write'` on `readOnlyExtraPaths` in both `bot` and `code_session` modes.
- `(M3)` `isHardDeniedPath` and Seatbelt SBPL (both Bot and Code Session profiles) keep `~/.ssh`, `~/.singularity/`, `~/Library/Keychains`, `~/Documents`, and peer **Bot** `private/` denied even when passed inside `readOnlyExtraPaths`.
- `(M4)` Passive **User Layer** **Skills** and **Rules** activate automatically; executable MCP/hooks/plugins remain `pending_review` and excluded from **Sessions** and hook runs until approved with matching digest.
- `(M4)` Editing an approved `.mcp.json` or `hooks/hooks.json` on disk changes its digest, resets status to `pending_review`, and causes `POST /user-layer/items/:itemKey/approve` with a stale digest to return `409 Conflict`.
- `(M4)` SQLite `user_layer_items`, `mcp_servers`, `audit_logs`, HTTP responses, and WS `user_layer.updated` payloads contain **zero** raw literal env/header secret values from `~/.agents/.mcp.json`; literal env values pass only to the scoped MCP config and are redacted by `SecretRedactor`.
- `(M4)` Standalone **Workspace** **MCP Server** shadows colliding `~/.agents/.mcp.json` `config.id` (`mcp_shadowed` warning); **Code Sessions** receive approved **User Layer** **MCP Servers**, **Skills**, and **User Rules** without `~/Singularity/` workspace rules.
- `(M4)` Isolated **Bot** `read_text_file` (via `harness-mcp.ts`) can read `~/.agents/skills/<name>/SKILL.md`, a valid symlink target outside `~/.agents/`, and `~/.agents/references/*`, while symlink targets inside `~/.ssh` or `~/.singularity/` fail with `symlink_denied` warning and access-denied error.
- `(M4)` `PUT /rules` with `scope: 'user'` returns `403`.
- `(M4)` Setting `userAgentsEnabled: false` removes all **User Layer** **Skills**, **Rules**, **MCP Servers**, **Hooks**, and `readOnlyExtraPaths` and stops the `~/.agents/` watcher.
- `(M4)` Watcher debounces edits in `~/.agents/`, reloads changes, invalidates warm **Sessions**, and emits `user_layer.updated`.
- `(M5)` `SkillsRulesTab.svelte`, `PluginsTab.svelte`, `McpServersTab.svelte`, `PluginsView.svelte`, and `SkillAutocomplete.svelte` render `'user'` badges, read-only rules view, master toggle, warnings, and inline `CapabilityReviewCard` approve/disable actions (stale `409` refreshes card cleanly).

### Manual / Visual Checks
- Visually inspect **Plugins & MCP** (`Plugins`, `MCP Servers`, `Skills & Rules` tabs with pending review card, `User` badge, truncation/symlink warnings, and read-only rules viewer) and composer `/` autocomplete in both **Light** and **Dark** modes via the `browser` subagent against [06-ui-ux-design.md](../06-ui-ux-design.md).
