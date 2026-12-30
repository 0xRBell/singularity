# Mechanical shift-left gates and architectural fitness suite

Singularity enforces coding, boundary, and workflow invariants mechanically through a unified `pnpm gate` pipeline—combining ESLint 9 flat config (cached, with `typescript-eslint` and `eslint-plugin-svelte`), Prettier, a Vitest architectural fitness suite (`pnpm gate:arch`), `knip` dead-code checks, spec-readiness validation (`pnpm gate:spec`), `lefthook` git hooks, and portable harness scripts (`scripts/gates/*`) wired into Claude Code and Antigravity—instead of relying on prose rules in `AGENTS.md` and human PR review.

## Considered Options

- **Prose rules in `AGENTS.md` + CI `build`/`typecheck`/`test` only**: Zero tooling overhead, but AI coding agents routinely drift across package boundaries, reintroduce Svelte 4 legacy syntax, or leave unused files until late human review.
- **Biome as the sole linter/formatter**: Faster cold runs on pure TypeScript, but incomplete `.svelte` template and Svelte 5 runes support causes blind spots and false positives in the workbench UI.
- **Split `oxlint` (TS) + ESLint (Svelte)**: Faster cold TS linting, but splits rules, ignores, and diagnostics across two linter stacks that agents must reason about separately.
- **Hard-block every production file edit behind a spec file**: Maximizes pre-edit gating, but creates severe friction on small bugfixes and incentivizes bypassing hooks.
- **Unified cached ESLint 9 + Vitest fitness tests + scoped pre-edit guard + hard stop/commit/CI gates (chosen)**: One linter model covering TS and Svelte 5 runes, executable tests encoding every ADR and `AGENTS.md` invariant, low-friction scoped pre-edit gating on high-leverage boundaries (`packages/contracts`, SQLite schema, ADRs, new packages), and identical hard enforcement at agent stop, git hooks, and CI.

## Consequences

- Architectural invariants (ADR-0001 no Electron in daemon/packages, ADR-0003 no `better-sqlite3` outside `packages/storage`, `packages/contracts` zero internal deps, acyclic dependency graphs, secret hygiene, and `GLOSSARY.md` `_Avoid_` term checks on UI/public surfaces) fail fast in `<2s` locally and in CI.
- All gate logic lives in harness-agnostic scripts under `scripts/gates/*` so Claude Code native hooks, Antigravity rules/skills, `lefthook`, and GitHub Actions invoke the exact same commands with zero drift.
- Rollout lands right after PR `#58` as a dedicated green-baseline phase before implementing the CLI and `/mcp` features, so the consolidation itself is built under live shift-left enforcement.
