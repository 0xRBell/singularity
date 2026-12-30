# Shift-Left Mechanical Gates (`pnpm gate`)

**One-liner:** Root tooling (`eslint.config.mjs`, `.prettierrc.json`, `knip.json`, `lefthook.yml`) owns fast static lint, formatting, and dead-code enforcement; `tests/architecture/` owns executable Vitest architectural fitness checks encoding `AGENTS.md` and ADRs; `scripts/gates/` owns harness-agnostic pre-edit, post-edit, spec-readiness, and stop gates wired identically into Claude Code, Antigravity, git hooks, and CI.
**Status:** Implemented
**Depends on:** PR `#58` (`feat(daemon,web,desktop): serve standalone web UI from daemon and shrink Electron to thin shell`, migrating renderer UI to `apps/web` / `@singularity/web`).
**References:** [`AGENTS.md`](../AGENTS.md), [`GLOSSARY.md`](../GLOSSARY.md), [`ADR-0001`](../docs/adr/0001-decoupled-local-daemon.md), [`ADR-0003`](../docs/adr/0003-swappable-storage-and-filesystem-boundary.md), [`ADR-0021`](../docs/adr/0021-daemon-served-web-ui-and-cookie-session-auth.md), [`ADR-0023`](../docs/adr/0023-mechanical-shift-left-gates.md).

---

## 1. Non-Goals & Scope Fence

- **Do NOT** install Biome, `oxlint`, or `shadcn-svelte` (per [ADR-0023](../docs/adr/0023-mechanical-shift-left-gates.md), Singularity standardizes on one cached ESLint 9 flat config for TS + Svelte 5 plus Prettier).
- **Do NOT** add Playwright or headless browser E2E visual tests into `pnpm gate` in this phase (visual Light/Dark verification remains part of Definition of Done via the browser subagent; leave a clean script seam for future `gate:visual` if adopted later).
- **Do NOT** rename legacy internal `CodeSession` TypeScript identifiers, REST route paths, or SQLite table names in this phase (the glossary fitness test allowlists internal code symbols and enforces `GLOSSARY.md` `_Avoid_` rules on user-facing UI strings and new public schemas).
- **Do NOT** hard-block every production file edit behind a spec file (the pre-edit guard is strictly scoped to high-leverage architectural boundaries defined in §2.5 so everyday bugfixes stay fast).
- **Do NOT** alter runtime daemon, desktop, or web feature behavior in this phase beyond minimal lint, formatting, and dead-code cleanups needed to establish a 100% green `pnpm gate` baseline.
- **Do NOT** create native hook configs for harnesses not targeted here (Cursor, Codex, OpenCode); those tools are covered universally by `lefthook` and `pnpm gate`.

---

## 2. Invariants & Security Boundaries

1. **Single source of truth across agents, git, and CI:** Local development, `lefthook`, Claude Code hooks, Antigravity rules (`AGENTS.md`), and `.github/workflows/ci.yml` invoke the exact same root commands (`pnpm gate:fast` / `pnpm gate`) and scripts (`scripts/gates/*`). No CI-only or hook-only check definitions.
2. **Toolchain pinning:** Every gate script and CI step executes under `mise` (`node 24.24.0`, `pnpm 12.30.1`) with zero global tool assumptions outside `devDependencies`.
3. **Svelte 5 runes mechanical enforcement:** ESLint (`eslint-plugin-svelte` + `typescript-eslint`) fails on Svelte 4 legacy syntax (`export let`, `$:`, `<slot>`, `createEventDispatcher`) across all `.svelte` files in `apps/web` and `apps/desktop`.
4. **Executable architectural fitness (`pnpm gate:arch`, Vitest, target `<2s`):** Fails automatically on any of the following violations:
   - **SQLite isolation (ADR-0003):** Any import or `require` of `better-sqlite3` outside `packages/storage/**`.
   - **Headless daemon & standalone web isolation (ADR-0001, ADR-0021):** Any import or `require` of `electron` inside `apps/daemon/**`, `apps/web/**`, `apps/cli/**`, or `packages/**`.
   - **Desktop bridge isolation (ADR-0021):** Any direct reference to `window.singularity` in `apps/web/src/**` outside `apps/web/src/lib/desktop-bridge.ts` (and its tests).
   - **Contracts zero internal deps:** Any import of `@singularity/*` inside `packages/contracts/**`.
   - **Acyclic dependency graph:** Any cycle in workspace package dependencies (`package.json`) or static runtime TypeScript module import graphs across `packages/*/src` and `apps/*/src` (parsed via the TypeScript compiler API, ignoring `import type` / `export type` references).
   - **Secret hygiene:** No HTTP route handler in `apps/daemon/src/routes/**` serializes raw `daemon.token` file contents or raw `secretStore.get(...)` return values in responses; no ACP subprocess spawner in `packages/acp/src/**` spreads unfiltered `process.env` into agent child processes without passing through the explicit env sanitizer.
   - **Glossary copy hygiene:** User-facing text nodes and `title`/`aria-label`/`placeholder` attributes in `.svelte` files must not use banned `GLOSSARY.md` `_Avoid_` UI labels (`"Code Session"`, `"Code Sessions"`, `"Direct Message"`, `"Todo list"`, `"Permission mode"`).
5. **Scoped pre-edit architectural guard (`scripts/gates/pre-edit.mjs`):**
   - Applies **only** when the target path matches one of these high-leverage boundaries:
     - `packages/contracts/src/**` (excluding `*.test.ts`)
     - `packages/storage/src/sqlite/schema.ts` or `packages/storage/src/sqlite/migrations.ts`
     - `docs/adr/**`
     - Creating or editing `apps/*/package.json` or `packages/*/package.json`
   - Passes (exit `0`) when **either**:
     1. At least one non-archived spec in `designs/*.md` (excluding `00-overview.md` and `ui-principles.md`) has `Status: Ready` or `Status: In Progress` AND passes `pnpm gate:spec`, **or**
     2. A local gitignored acknowledgment file `.singularity-gate-ack.json` exists with a non-empty `reason` and matching `branch` (created via `pnpm gate:ack --reason "<why>"` for intentional small schema/contract maintenance), **or**
     3. The edited path is outside the boundary list above (always passes immediately in `<50ms`).
   - Blocks (exit `2` with concrete remediation on stderr) otherwise. Never bypasses `gate:arch`, `lint`, `typecheck`, or `test` at Stop, git hook, or CI time.
6. **Spec readiness check (`pnpm gate:spec`):** Validates every non-archived spec file in `designs/*.md` (excluding `00-overview.md` and `ui-principles.md`):
   - Must declare `**Status:**` in `{Draft, Ready, In Progress, Implemented, Superseded}`.
   - When `Status` is `Ready` or `In Progress`, must contain headings matching `## 1. Non-Goals`, `## 2. Invariants`, `## 6. Ordered Milestones`, and `## 7. Verification`, and must contain zero bare `TBD` markers outside fenced code blocks and inline code spans.
7. **Dead-code & dependency hygiene (`pnpm gate:deadcode` via `knip`):** Unused source files, unused non-entrypoint exports, and unlisted or unused workspace dependencies fail `pnpm gate`.
8. **Loop-safe agent stop gate (`scripts/gates/stop-gate.mjs`):**
   - Exits `0` immediately when Claude Code stdin indicates `stop_hook_active: true` (preventing infinite retry loops) or when `git status --porcelain` shows zero modified/untracked files under `apps/`, `packages/`, `scripts/`, or `tests/`.
   - Otherwise runs `pnpm gate:fast`; exits `2` with failing output on stderr if red.

---

## 3. Data & Contract Changes

### 3.1 Root `package.json` Scripts

| Script | Exact Command | Purpose & Target Time |
| --- | --- | --- |
| `lint` | `eslint --cache --cache-location .cache/eslint .` | Unified TS + Svelte 5 lint (`<3s` warm) |
| `lint:fix` | `eslint --cache --cache-location .cache/eslint --fix .` | Auto-fix safe lint issues |
| `format` | `prettier --write .` | Format TS, JS, Svelte, JSON, CSS, HTML, YAML (`.md` excluded via `.prettierignore`) |
| `format:check` | `prettier --check .` | Verify formatting with zero mutations |
| `gate:arch` | `vitest run --config tests/architecture/vitest.config.ts` | Executable architectural fitness tests (`<2s`) |
| `gate:spec` | `node scripts/gates/spec-check.mjs` | Validate active specs in `designs/*.md` (`<200ms`) |
| `gate:deadcode` | `knip` | Detect unused files, exports, and deps |
| `gate:ack` | `node scripts/gates/ack.mjs` | Write gitignored `.singularity-gate-ack.json` for scoped boundary maintenance |
| `gate:fast` | `pnpm lint && pnpm gate:arch && pnpm gate:spec && pnpm typecheck` | Edit/stop/pre-push mechanical gate |
| `gate` | `pnpm format:check && pnpm lint && pnpm gate:arch && pnpm gate:spec && pnpm gate:deadcode && pnpm build && pnpm typecheck && pnpm test` | Full pre-merge & CI parity gate |

### 3.2 Portable Gate Script Contracts (`scripts/gates/*` *(new)*)

| Script | Invocation Modes | Exit Codes | Behavior |
| --- | --- | --- | --- |
| `scripts/gates/spec-check.mjs` | CLI: `node scripts/gates/spec-check.mjs [--strict-all] [file...]` | `0` pass, `1` violation | Scans `designs/*.md` (excluding `00-overview.md`, `ui-principles.md`, `designs/archive/**`), enforces §2.6. |
| `scripts/gates/pre-edit.mjs` | Claude Code `PreToolUse` (reads JSON `{ tool_name, tool_input: { file_path } }` on stdin) **or** CLI: `--file <path>` | `0` allow, `2` block (stderr message) | Checks §2.5 boundary allow/block rules. |
| `scripts/gates/post-edit.mjs` | Claude Code `PostToolUse` (reads JSON `{ tool_input: { file_path } }` on stdin) **or** CLI: `--file <path>` | `0` pass or non-code skip, `2` feedback on lint error | Runs `eslint --cache <file>` only for `.ts`, `.mts`, `.js`, `.mjs`, `.svelte` files under `apps/`, `packages/`, `scripts/`, `tests/`. |
| `scripts/gates/stop-gate.mjs` | Claude Code `Stop` (reads JSON `{ stop_hook_active }` on stdin) **or** CLI: `--force` | `0` allow stop, `2` block stop (stderr summary) | Runs `pnpm gate:fast` when code files changed and `stop_hook_active !== true`. |
| `scripts/gates/ack.mjs` | CLI: `node scripts/gates/ack.mjs --reason "<text>"` | `0` written, `1` invalid args | Writes `{ branch, reason, createdAt }` to gitignored `.singularity-gate-ack.json`. |

### 3.3 Hook & CI Configurations

| File | Surface | Trigger & Command |
| --- | --- | --- |
| `.claude/settings.json` *(new)* | Claude Code native hooks | `PreToolUse` (`Edit\|Write` → `node scripts/gates/pre-edit.mjs`), `PostToolUse` (`Edit\|Write` → `node scripts/gates/post-edit.mjs`), `Stop` (`node scripts/gates/stop-gate.mjs`). |
| `lefthook.yml` *(new)* | Universal git hooks (all harnesses + humans) | `pre-commit`: staged `eslint --cache`, staged `prettier --check`, `pnpm gate:arch`. `pre-push`: `pnpm gate:fast`. |
| `.github/workflows/ci.yml` | GitHub Actions CI | Replaces separate `build`/`typecheck`/`test` steps with `mise exec -- pnpm gate`. |
| `.gitignore` | Local git ignores | Add `.cache/` and `.singularity-gate-ack.json`. |

---

## 4. State Transitions & Edge Cases

### Gate Execution Flow

```text
[Agent plans edit]
   --(PreToolUse: pre-edit.mjs)-->
      [Non-boundary path] -------------------------> Allow (0)
      [Boundary path + valid Ready/In-Progress spec] -> Allow (0)
      [Boundary path + matching .singularity-gate-ack.json] -> Allow (0)
      [Boundary path + neither] -------------------> Block (2 + remediation)

[Agent writes file]
   --(PostToolUse: post-edit.mjs)-->
      [Non-code file] -----------------------------> Skip (0)
      [Code file, eslint clean] -------------------> Pass (0)
      [Code file, eslint error] -------------------> Feedback (2 + diagnostics)

[Agent finishes / Human commits or pushes]
   --(Stop hook / lefthook pre-commit / pre-push / CI)-->
      [Clean code tree or stop_hook_active=true] --> Pass (0)
      [Dirty tree, pnpm gate:fast green] ----------> Pass (0)
      [Dirty tree, pnpm gate:fast red] ------------> Block (2 / non-zero)
```

### Edge Cases & Failure Modes

| Scenario | Expected Behavior |
| --- | --- |
| `pre-edit.mjs` receives invalid/empty stdin (e.g. tool payload format change) | Logs a warning to stderr and exits `0` (fails open on parser error rather than bricking the editor), while logging a clear diagnostic; unit tests lock the expected Claude Code JSON payload shape. |
| Agent attempts to edit `packages/contracts/src/common.ts` with no active spec and no ack | `pre-edit.mjs` exits `2` with message explaining the boundary rule, listing `designs/*.md` readiness requirement, and citing `pnpm gate:ack --reason "..."` for small maintenance changes. |
| `designs/*.md` contains a `Status: Draft` spec with `TBD` placeholders | `pnpm gate:spec` allows `TBD` in `Draft` specs (exit `0`), but fails (`exit 1`) on `TBD` or missing required sections once `Status` is `Ready` or `In Progress`. |
| `Stop` hook triggers a second time while Claude Code is already fixing a Stop failure (`stop_hook_active: true`) | `stop-gate.mjs` detects `stop_hook_active === true` and exits `0` so the agent never enters an infinite stop loop. |
| `.singularity-gate-ack.json` created on branch `A`, user switches to branch `B` | `pre-edit.mjs` compares stored `branch` against current `git rev-parse --abbrev-ref HEAD`; mismatch invalidates the ack and blocks until refreshed for branch `B`. |
| `pnpm install` has not been run yet in a fresh worktree | `post-edit.mjs`, `stop-gate.mjs`, and `lefthook` detect missing `node_modules/.bin/eslint` and print `Run "mise exec -- pnpm install" before executing gates` rather than an unhandled `ENOENT` stack trace. |
| Existing repo code violates newly enabled ESLint / Prettier / `knip` rules on day one | Resolved cleanly in M1 and M2 (zero global rule disabling; any genuine framework/tooling exception uses a targeted inline comment or documented `knip.json` entry with rationale). |
| TypeScript `import type` cycle between two files | The cycle fitness test inspects runtime imports/re-exports (ignoring `import type` / `export type`), avoiding false positives on pure type references while catching every runtime circular dependency. |

---

## 5. Exact Touchpoints (Files / Tools / UI)

- **Reuse / extend:**
  - Root `package.json` (`build`, `typecheck`, `test` scripts remain intact and are composed by `pnpm gate`).
  - `tsconfig.base.json` and per-package `tsconfig.json` files (used by `typescript-eslint` and the TypeScript AST import analyzer in `gate:arch`).
  - `.github/workflows/ci.yml` (existing `macos-latest` + `jdx/mise-action@v2` workflow).
  - `AGENTS.md` (add concise Mechanical Gates section instructing Antigravity and all harnesses to run `pnpm gate:fast` / `pnpm gate` and respect boundary specs).
- **Files to create *(new)*:**
  - `eslint.config.mjs` *(new)* — ESLint 9 flat config using `@eslint/js`, `typescript-eslint`, `eslint-plugin-svelte`, `svelte-eslint-parser`, `eslint-config-prettier`, and `globals`.
  - `.prettierrc.json` *(new)* and `.prettierignore` *(new)* — Prettier with `prettier-plugin-svelte` matching current repo style (`singleQuote: true`, `semi: true`, `printWidth: 100`, `trailingComma: 'all'`).
  - `knip.json` *(new)* — workspace-aware `knip` configuration covering `apps/*`, `packages/*`, `evals/*`, `scripts/gates/*`, and `tests/architecture/*`.
  - `tests/architecture/vitest.config.ts` *(new)* — standalone fast Vitest config for `pnpm gate:arch`.
  - `tests/architecture/package-boundaries.test.ts` *(new)* — tests ADR-0001, ADR-0003, `packages/contracts` zero internal deps, and package/module runtime import cycles.
  - `tests/architecture/security-hygiene.test.ts` *(new)* — tests secret return redaction in `apps/daemon/src/routes/**` and env sanitization in `packages/acp/src/**`.
  - `tests/architecture/glossary-copy.test.ts` *(new)* — tests `.svelte` UI copy against `GLOSSARY.md` `_Avoid_` terms.
  - `scripts/gates/spec-check.mjs` *(new)*
  - `scripts/gates/pre-edit.mjs` *(new)*
  - `scripts/gates/post-edit.mjs` *(new)*
  - `scripts/gates/stop-gate.mjs` *(new)*
  - `scripts/gates/ack.mjs` *(new)*
  - `tests/architecture/gate-scripts.test.ts` *(new)* — unit tests exercising `spec-check`, `pre-edit`, `post-edit`, `stop-gate`, and `ack` across all §4 scenarios.
  - `lefthook.yml` *(new)* — `pre-commit` and `pre-push` hooks (`"prepare": "lefthook install"` guarded for CI).
  - `.claude/settings.json` *(new)* — Claude Code native hooks pointing at `scripts/gates/*`.
- **Files to modify:**
  - `package.json` — add devDependencies (`eslint`, `@eslint/js`, `typescript-eslint`, `eslint-plugin-svelte`, `svelte-eslint-parser`, `eslint-config-prettier`, `globals`, `prettier`, `prettier-plugin-svelte`, `knip`, `lefthook`) and §3.1 scripts.
  - `.github/workflows/ci.yml` — run `mise exec -- pnpm gate`.
  - `.gitignore` — ignore `.cache/` and `.singularity-gate-ack.json`.
  - `AGENTS.md` — add Mechanical Gates section referencing `pnpm gate:fast`, `pnpm gate`, `pnpm gate:spec`, and `pnpm gate:arch`.
- **UI / surface:** None.

---

## 6. Ordered Milestones

1. **Milestone 1 — Unified ESLint 9 (TS + Svelte 5), Prettier & Dev-Tooling Baseline:** Add all Phase 1 devDependencies (`eslint`, `prettier`, `knip`, `lefthook`, plugins) and leaf `package.json` scripts (`lint`, `lint:fix`, `format`, `format:check`, `gate:arch`, `gate:spec`, `gate:deadcode`, `gate:ack`), configure `eslint.config.mjs`, `.prettierrc.json`, `.prettierignore`, and `.gitignore`, and resolve existing lint/formatting baseline across all workspaces so `pnpm lint` and `pnpm format:check` pass with zero errors.
   - *Owns:* `eslint.config.mjs`, `.prettierrc.json`, `.prettierignore`, `.gitignore`, `package.json` (devDependencies & leaf scripts), `pnpm-lock.yaml`, and lint/format baseline cleanups across `apps/**` and `packages/**`.
   - *Exit check:* `mise exec -- pnpm lint && mise exec -- pnpm format:check && mise exec -- pnpm build && mise exec -- pnpm typecheck && mise exec -- pnpm test` exits `0`.

2. **Milestone 2 — Executable Architectural Fitness Suite & `knip`** *(depends on M1; parallel with M3)*: Implement `tests/architecture/` (`package-boundaries.test.ts`, `security-hygiene.test.ts`, `glossary-copy.test.ts`, `vitest.config.ts`) and `knip.json`; fix or document any pre-existing dead exports or unused dependencies so `gate:arch` and `gate:deadcode` pass green.
   - *Owns:* `tests/architecture/vitest.config.ts`, `tests/architecture/package-boundaries.test.ts`, `tests/architecture/security-hygiene.test.ts`, `tests/architecture/glossary-copy.test.ts`, `knip.json`, and dead-code cleanups inside `apps/**` / `packages/**`.
   - *Exit check:* `mise exec -- pnpm gate:arch && mise exec -- pnpm gate:deadcode` exits `0` (`gate:arch` completes in `<2s`).

3. **Milestone 3 — Portable Gate Scripts, Spec Validator & Harness/Git Hooks** *(depends on M1; parallel with M2)*: Implement `scripts/gates/{spec-check,pre-edit,post-edit,stop-gate,ack}.mjs`, unit tests in `tests/architecture/gate-scripts.test.ts`, `.claude/settings.json`, `lefthook.yml`, and `AGENTS.md` updates.
   - *Owns:* `scripts/gates/**`, `tests/architecture/gate-scripts.test.ts`, `.claude/settings.json`, `lefthook.yml`, `AGENTS.md`.
   - *Exit check:* `mise exec -- pnpm gate:spec && mise exec -- pnpm vitest run tests/architecture/gate-scripts.test.ts` exits `0`.

4. **Milestone 4 — Unified `pnpm gate` & CI Parity** *(depends on M2, M3)*: Wire `gate:fast`, `gate`, and `prepare` (`lefthook install` guarded against `CI=true`) in root `package.json`, update `.github/workflows/ci.yml` to execute `mise exec -- pnpm gate`, and run full verification.
   - *Owns:* `package.json` (composite `gate*` / `prepare` scripts), `.github/workflows/ci.yml`.
   - *Exit check:* `mise exec -- pnpm gate` exits `0` end-to-end with zero errors or warnings.

---

## 7. Verification ("Done When")

### Automated Gates
- `mise exec -- pnpm gate`
- `mise exec -- pnpm gate:fast`

### Behavioral Checks (Unit / Integration)
- `(M1)` Synthetic `.svelte` fixture containing `export let foo`, `$: bar = foo`, or `<slot />` fails `pnpm lint` via `eslint-plugin-svelte`.
- `(M1)` Existing workspace files pass `pnpm lint` and `pnpm format:check` with zero errors and zero warnings.
- `(M2)` `package-boundaries.test.ts` passes on the real repo and rejects synthetic violations for: (a) `better-sqlite3` imported in `apps/daemon`, (b) `electron` imported in `apps/daemon` or `packages/*`, (c) `@singularity/*` imported in `packages/contracts`, and (d) a 2-file runtime circular import (while permitting `import type`-only cycles).
- `(M2)` `security-hygiene.test.ts` passes on the real repo and rejects synthetic route serialization of raw `daemon.token` / `secretStore.get` or raw `...process.env` spreading in ACP spawners.
- `(M2)` `glossary-copy.test.ts` passes on the real repo and rejects synthetic `.svelte` UI text containing `"Code Session"` or `"Todo list"`.
- `(M2)` `pnpm gate:deadcode` (`knip`) exits `0` with zero unreported unused files, exports, or dependencies.
- `(M3)` `gate-scripts.test.ts` verifies `spec-check.mjs` accepts `Draft` specs with `TBD`, rejects `Ready`/`In Progress` specs missing required sections or containing `TBD`, and ignores `designs/archive/**`, `00-overview.md`, and `ui-principles.md`.
- `(M3)` `gate-scripts.test.ts` verifies `pre-edit.mjs` allows non-boundary edits immediately, blocks boundary edits when neither a valid active spec nor a matching-branch `.singularity-gate-ack.json` exists (exit `2`), allows boundary edits when a valid `Ready` spec or matching-branch ack exists (exit `0`), and rejects stale-branch acks.
- `(M3)` `gate-scripts.test.ts` verifies `post-edit.mjs` skips `.md`/`.json` files (`0`) and surfaces ESLint failures (`2`) on touched `.ts`/`.svelte` files.
- `(M3)` `gate-scripts.test.ts` verifies `stop-gate.mjs` exits `0` immediately when `stop_hook_active: true` or when no code files are dirty, and exits `2` when `gate:fast` fails on dirty code files.
- `(M4)` `.github/workflows/ci.yml` executes `mise exec -- pnpm gate` and `lefthook` hooks invoke `eslint`, `prettier`, `gate:arch`, and `gate:fast` cleanly without erroring when `CI=true`.
