<div align="center">

<img src="docs/assets/banner.jpg" alt="Singularity — featuring Horizon" width="100%" />

# Singularity

**A local-first desktop workbench where you work alongside a team of persistent AI Bots, powered by the agent subscriptions you already have.**

[![CI](https://img.shields.io/github/actions/workflow/status/0xRBell/singularity/ci.yml?branch=main&label=CI&logo=github)](https://github.com/0xRBell/singularity/actions/workflows/ci.yml)
[![License](https://img.shields.io/github/license/0xRBell/singularity)](./LICENSE)
[![Release](https://img.shields.io/github/v/release/0xRBell/singularity?include_prereleases&sort=semver)](https://github.com/0xRBell/singularity/releases)
[![Node](https://img.shields.io/badge/node-%E2%89%A522-339933?logo=nodedotjs&logoColor=white)](./mise.toml)
[![pnpm](https://img.shields.io/badge/pnpm-%E2%89%A510-F69220?logo=pnpm&logoColor=white)](./mise.toml)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)](./tsconfig.base.json)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](#contributing)
[![Stars](https://img.shields.io/github/stars/0xRBell/singularity?style=flat&logo=github)](https://github.com/0xRBell/singularity/stargazers)

[Overview](#overview) · [Features](#features) · [Architecture](#architecture) · [Getting Started](#getting-started) · [Development](#development) · [Docs](#documentation) · [Contributing](#contributing)

</div>

> [!WARNING]
> Singularity is in **early development (pre-alpha)**. APIs, storage formats, and UI are changing quickly and nothing is stable yet.

## Overview

Singularity is a macOS-first desktop app for collaborating with AI **Bots**: persistent teammates with their own identity, instructions, permissions, and home directory. Instead of paying metered API token costs, you connect agent CLIs and subscriptions you already own (Antigravity, Claude Code, Codex, OpenCode, and others) through the [Agent Client Protocol (ACP)](https://agentclientprotocol.com).

Conversations belong to Singularity, not to a vendor, so you can hand work between providers mid-workflow.

## Features

- **Bring your own subscription**: ACP-first provider architecture with no per-token billing.
- **Persistent Bots**: durable teammates you reach through Direct Chats, Channels, and Threads.
- **Multi-provider interleaving**: Session Handoffs rehydrate a conversation on another Provider Profile.
- **Routines and Services**: cron, webhook, and event triggers with cheap deterministic pre-checks, plus supervised always-on local processes that cost no LLM turns.
- **Autonomy Policies**: per-Bot control over which actions run automatically and which need your approval.
- **Extensible**: Plugins bundle MCP Servers, Skills, hooks, and Connectors.
- **Local-first**: SQLite by default behind swappable repositories, with transparent files on disk and secrets in the OS keychain.
- **High-craft UI**: keyboard-first Electron + Svelte 5 workbench with Light and Dark themes.

## Architecture

Singularity is split into a headless local daemon and an Electron desktop client that talk over HTTP and WebSocket ([ADR-0001](./docs/adr/0001-decoupled-local-daemon.md)).

```mermaid
flowchart LR
    UI["apps/desktop<br/>Electron + Svelte 5"] <-->|"HTTP / WS"| D["apps/daemon<br/>Hono control plane"]
    D --> ACP["packages/acp"] --> Agents["ACP agent CLIs"]
    D --> PL["packages/plugins"] --> MCP["MCP servers"]
    D --> ST["packages/storage"] --> DB[("SQLite")]
    D -.-> C["packages/contracts<br/>Zod schemas"]
```

| Path | Purpose |
| --- | --- |
| `apps/daemon` | Headless Node/TypeScript server. Never imports Electron. |
| `apps/desktop` | Electron + Svelte 5 + Tailwind v4 + daisyUI client. |
| `packages/contracts` | Shared Zod schemas and wire types (no internal deps). |
| `packages/storage` | All persistence behind typed Repository interfaces (SQLite default). |
| `packages/acp` | ACP client, Driver registry, Session Handoff, ExecutionIsolator. |
| `packages/plugins` | Plugin manifests, MCP config, Skills, Hooks, Connector SDK. |

## Getting Started

### Prerequisites

- macOS (primary target)
- [mise](https://mise.jdx.dev) (installs the pinned Node 22 and pnpm 10)
- At least one ACP-compatible agent CLI, for example `agy`, Claude Code, or Codex

### Install and run

```bash
git clone https://github.com/0xRBell/singularity.git
cd singularity
mise install
mise exec -- pnpm install
mise exec -- pnpm dev        # starts the daemon and the desktop app
```

Pre-built releases are not available yet.

## Development

All JS/TS commands run through `mise` so you use the pinned toolchain.

| Command | Description |
| --- | --- |
| `mise exec -- pnpm dev` | Run daemon and desktop together |
| `mise exec -- pnpm dev:daemon` | Run only the daemon (watch mode) |
| `mise exec -- pnpm dev:desktop` | Run only the desktop app |
| `mise exec -- pnpm build` | Build all packages and apps |
| `mise exec -- pnpm typecheck` | Type-check the whole workspace |
| `mise exec -- pnpm test` | Run all Vitest suites |
| `mise exec -- pnpm clean` | Remove build output |

### Ground rules

- **Vocabulary**: use the exact terms in [`GLOSSARY.md`](./GLOSSARY.md) in code, APIs, UI copy, and docs.
- **ADRs**: do not violate [`docs/adr/`](./docs/adr/) without a superseding ADR.
- **Boundaries**: only `packages/storage` touches SQLite; the daemon never imports Electron; the desktop talks to the daemon only through HTTP/WS and the typed preload bridge.
- **Security**: never store raw secrets in SQLite or workspace files, never return them from REST endpoints, and never export them into Bot shell environments. Webhook tunnels may target only the webhook port (`43020`), never the control plane (`43010`).
- **Desktop UI**: strict Svelte 5 runes (no `export let`, `$:`, or `<slot>`), and follow [`designs/06-ui-ux-design.md`](./designs/06-ui-ux-design.md).

## Documentation

- [Glossary](./GLOSSARY.md)
- [Architecture decisions](./docs/adr/)
- Design specs: [Overview](./designs/00-overview.md) · [ACP & Providers](./designs/01-acp-and-providers.md) · [Bots & Collaboration](./designs/02-bots-collaboration-and-filesystem.md) · [Plugins](./designs/03-plugins-and-standards.md) · [Routines & Services](./designs/04-routines-and-services.md) · [Persistence & API](./designs/05-persistence-and-daemon-api.md) · [UI/UX](./designs/06-ui-ux-design.md)

## Contributing

Contributions are welcome. Please:

1. Open an issue to discuss significant changes first.
2. Branch from `main` and keep changes focused.
3. Add or update tests, then make sure `pnpm build`, `pnpm typecheck`, and `pnpm test` pass with no errors or warnings.
4. For UI changes, check both Light and Dark themes.

## License

Released under the [MIT License](./LICENSE).
