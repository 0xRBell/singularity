# Singularity — Agent Instructions

## Canonical Sources of Truth
- **Domain Vocabulary**: [`GLOSSARY.md`](./GLOSSARY.md) — use these exact terms in code, APIs, UI copy, and docs.
- **Architecture Decisions**: [`docs/adr/`](./docs/adr/) — do not violate recorded ADRs without an explicit superseding ADR.
- **Design Specs**: [`designs/00-overview.md`](./designs/00-overview.md) through [`designs/11-code-session-pr-bindings.md`](./designs/11-code-session-pr-bindings.md).
- Always inspect existing code across `packages/*` and `apps/*` and extend established abstractions rather than duplicating them.

## Toolchain & Commands
This repo manages Node 24 and pnpm 12 via [`mise.toml`](./mise.toml). Always run JS/TS commands through `mise`:

```bash
mise exec -- pnpm install
mise exec -- pnpm build
mise exec -- pnpm typecheck
mise exec -- pnpm test
mise exec -- pnpm dev
```

## Architecture & Security Invariants
- **Package boundaries**:
  - `packages/contracts` holds shared Zod schemas and wire types (zero internal workspace deps).
  - `packages/storage` owns all persistence behind typed Repository interfaces — **never** import `better-sqlite3` or query SQLite directly outside `packages/storage` (ADR-0003).
  - `apps/daemon` is a headless Node/TS server — **never** import Electron inside `apps/daemon` (ADR-0001).
  - `apps/desktop` communicates with `apps/daemon` strictly via HTTP/WebSocket + typed preload bridge.
- **Multi-user & OS seams**: Keep `workspaceId`, typed `ActorRef` (`human | bot | routine | service | connector`), pluggable daemon auth middleware, `ExecutionIsolator`, and `SecretStore` intact.
- **Secrets & isolation**: Never store raw secrets in SQLite or Workspace files, never return raw secret values from REST endpoints, and never export secrets into general Bot shell environments. External webhook tunnels must only ever target the isolated webhook port (`43020`), never the control plane (`43010`).

## Desktop UI & Svelte 5 Rules (`apps/desktop`)
- Stack: `electron-vite` + **Svelte 5** (strict Runes mode) + Tailwind CSS v4 + **daisyUI v5** (do **not** install `shadcn-svelte`).
- **Mandatory Svelte 5 reference**: Read [`.agents/references/svelte-5-llms.txt`](./.agents/references/svelte-5-llms.txt) before writing or refactoring Svelte components. Use pure runes (`$state`, `$derived`, `$effect`, `$props`) and snippets (`{@render}`) — zero Svelte 4 legacy syntax (`export let`, `$:`, `<slot>`).
- **Visual craft**: Follow [`designs/06-ui-ux-design.md`](./designs/06-ui-ux-design.md) strictly — crisp neutral surfaces in both Light and Dark modes, hairline borders, intentional typography, zero neon gradients, fake glassmorphism, or AI-wrapper clutter.

## Definition of Done
Before considering any phase or feature complete:
1. Add/update unit and integration tests covering new behavior and edge cases.
2. Confirm `mise exec -- pnpm build`, `mise exec -- pnpm typecheck`, and `mise exec -- pnpm test` all pass with zero errors or warnings.
3. For any UI changes, visually verify rendered views in both Light and Dark themes (via the `browser` subagent) against `designs/06-ui-ux-design.md`.
