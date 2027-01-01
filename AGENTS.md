# Singularity — Agent Instructions

## Sources of Truth
- **Implemented behavior**: the code in `packages/*` and `apps/*` is the source of truth. Inspect existing code and extend established abstractions rather than duplicating them.
- **Domain Vocabulary**: [`GLOSSARY.md`](./GLOSSARY.md) — use these exact terms in code, APIs, UI copy, and docs.
- **Architecture Decisions**: [`docs/adr/`](./docs/adr/) — do not violate recorded ADRs without an explicit superseding ADR.
- **Current map**: [`designs/00-overview.md`](./designs/00-overview.md).
- **Unfinished plans**: specs that are not yet implemented live in [`designs/`](./designs/). Read one only when the task is that unfinished work.
- **Archive**: [`designs/archive/`](./designs/archive/) holds completed implementation specs. Do not read that directory unless a task explicitly asks for those historical specs.

## Toolchain & Commands
This repo manages Node 24 and pnpm 12 via [`mise.toml`](./mise.toml). Always run JS/TS commands through `mise`:

```bash
mise exec -- pnpm install
mise exec -- pnpm build
mise exec -- pnpm typecheck
mise exec -- pnpm test
mise exec -- pnpm dev
```

## Mechanical Gates (Shift-Left)
Run these shared gates locally (matching `lefthook`, Claude Code hooks, and CI):
- **Fast edit-loop check**: `mise exec -- pnpm gate:fast` (`lint` + `gate:arch` + `gate:spec` + `typecheck`).
- **Full pre-merge / CI parity gate**: `mise exec -- pnpm gate` (`format:check` + `lint` + `gate:arch` + `gate:spec` + `gate:deadcode` + `build` + `typecheck` + `test`).
- **Spec readiness & boundary guard**: `mise exec -- pnpm gate:spec` validates active specs in `designs/*.md`. High-leverage architectural boundaries (`packages/contracts/src/**` excluding `*.test.ts`, `packages/storage/src/sqlite/schema.ts`, `packages/storage/src/sqlite/migrations.ts`, `docs/adr/**`, and `apps/*/package.json` or `packages/*/package.json`) require either a valid `Ready`/`In Progress` spec in `designs/*.md` that names that boundary, or an explicit branch acknowledgment via `mise exec -- pnpm gate:ack --reason "<why>"` for small maintenance edits.

## Architecture & Security Invariants
- **Package boundaries**:
  - `packages/contracts` holds shared Zod schemas and wire types (zero internal workspace deps).
  - `packages/storage` owns all persistence behind typed Repository interfaces — **never** import `better-sqlite3` or query SQLite directly outside `packages/storage` (ADR-0003).
  - `apps/daemon` is a headless Node/TS server that serves `apps/web`'s built UI over HTTP on `:43010` — **never** import Electron inside `apps/daemon` or `apps/web` (ADR-0001, ADR-0021).
  - `apps/web` is the standalone Svelte 5 workbench UI (`@singularity/web`); keep all optional desktop checks behind `apps/web/src/lib/desktop-bridge.ts`.
  - `apps/desktop` is a thin Electron shell (`main` + `preload` + packaging) loading the daemon-served URL and syncing tray state directly with `apps/daemon` via HTTP/WebSocket + typed preload bridge.
- **Multi-user & OS seams**: Keep `workspaceId`, typed `ActorRef` (`human | bot | routine | service | connector | harness`), pluggable daemon auth middleware, `ExecutionIsolator`, and `SecretStore` intact.
- **Secrets & isolation**: Never store raw secrets in SQLite or Workspace files, never return raw secret values from REST endpoints, and never export secrets into general Bot shell environments. External webhook tunnels must only ever target the isolated webhook port (`43020`), never the control plane (`43010`).

## Web UI & Svelte 5 Rules (`apps/web`)
- Stack: Vite + **Svelte 5** (strict Runes mode) + Tailwind CSS v4 + **daisyUI v5** (do **not** install `shadcn-svelte`).
- Use pure runes (`$state`, `$derived`, `$effect`, `$props`) and snippets (`{@render}`) — zero Svelte 4 legacy syntax (`export let`, `$:`, `<slot>`).
- Never reference `window.singularity` directly outside `apps/web/src/lib/desktop-bridge.ts`; feature-detect desktop capabilities so browser mode works cleanly without Electron.
- For UI craft, consult [`designs/ui-principles.md`](./designs/ui-principles.md) when changing workbench views: crisp neutral surfaces in both Light and Dark modes, hairline borders, intentional typography, interaction and **Bot** work rules, zero neon gradients, fake glassmorphism, or AI-wrapper clutter.
- [`.agents/references/svelte-5-llms.txt`](./.agents/references/svelte-5-llms.txt) is an optional on-demand Svelte 5 reference. Do not read it on every task.

## Definition of Done
Before considering any phase or feature complete:
1. Add/update unit and integration tests covering new behavior and edge cases.
2. Confirm `mise exec -- pnpm gate` (which encompasses `format:check`, `lint`, `gate:arch`, `gate:spec`, `gate:deadcode`, `build`, `typecheck`, and `test`) passes with zero errors or warnings.
3. For any UI changes, visually verify rendered views in both Light and Dark themes (via the `browser` subagent) against the current workbench UI in `apps/web`.
