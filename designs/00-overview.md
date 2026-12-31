# Singularity — Architecture Overview

Singularity is a local-first, macOS-first collaborative desktop workbench where a human works alongside a team of persistent AI **Bots** powered by bring-your-own-subscription agent runtimes via the Agent Client Protocol (ACP).

> **Canonical Vocabulary**: All domain terms bolded across `designs/` follow [`GLOSSARY.md`](../GLOSSARY.md). Architectural decisions with lasting trade-offs are recorded in [`docs/adr/`](../docs/adr/).

---

## 1. Design Principles

1. **Bring Your Own Subscription (BYO-Sub) via ACP**: Users connect existing agent CLIs and subscriptions (`agy acp`, Claude Code, Codex, OpenCode, etc.) instead of paying metered LLM API token costs ([ADR-0002](../docs/adr/0002-acp-first-provider-architecture.md)).
2. **Persistent Teammates, Not Disposable Chats**: Each **Bot** has a durable identity, instructions, **Autonomy Policy**, home directory, and default **Provider Profile**, collaborating with you and peer **Bots** in **Direct Chats**, **Channels**, and **Threads**.
3. **Multi-Provider Interleaving**: Conversations are owned by Singularity, not locked to a single vendor. You or a **Bot** can switch or delegate across **Provider Profiles** mid-workflow via **Session Handoffs**.
4. **Deterministic-First Automation**: **Routines** (cron, webhook, local events) can run cheap deterministic pre-check scripts before waking an LLM **Bot**, and supervised always-on **Services** handle continuous workloads without burning subscription turns.
5. **Local-First with Multi-User Seams**: v1 is built strictly for a single human user with zero auth friction, while baking in `workspaceId`, typed **Actor** identities, and pluggable daemon auth middleware so multi-user and remote clients can layer on cleanly later.
6. **Transparent Storage & Swappable Persistence**: Structured state sits behind typed Repository interfaces (SQLite default), while **Bot** home files, **Skills**, **Plugins**, and **Service** code live transparently on the local filesystem ([ADR-0003](../docs/adr/0003-swappable-storage-and-filesystem-boundary.md)).
7. **High-Craft Desktop UX**: The desktop client is built with Electron, Svelte 5, Tailwind CSS v4, and daisyUI v5 as a crisp, keyboard-first native workbench—free of generic AI-wrapper visual clutter.

---

## 2. High-Level System Architecture

Singularity splits into a headless local daemon (`apps/daemon`) that directly serves the standalone Svelte 5 workbench (`apps/web`) over HTTP, paired with a thin optional Electron desktop shell (`apps/desktop`) ([ADR-0001](../docs/adr/0001-decoupled-local-daemon.md), [ADR-0021](../docs/adr/0021-daemon-served-web-ui-and-cookie-session-auth.md)).

```mermaid
flowchart TB
    subgraph Web["apps/web (Vite + Svelte 5 + daisyUI v5)"]
        UI["Svelte 5 Workbench UI\n(Served by Daemon on :43010;\nincludes Harnesses & Settings MCP)"]
        Bridge["desktopBridge Adapter"]
    end

    subgraph Desktop["apps/desktop (Thin Electron Shell)"]
        Win["BrowserWindow -> Daemon URL"]
        Tray["macOS Menu Bar Tray & Direct WS Sync"]
        Preload["Minimal Typed Preload Bridge"]
    end

    subgraph CLI["apps/cli (singularity CLI)"]
        CliBin["singularity CLI & stdio MCP Bridge\n(Zero Electron / Zero SQLite)"]
    end

    subgraph Daemon["apps/daemon (Headless Local Control Plane)"]
        API["HTTP + WebSocket + /mcp API & Static UI\n(Pluggable Auth + HttpOnly Cookie)"]
        Orch["Conversation, @mention &\nAgent Run Orchestrator"]
        ACP["ACP Manager & Driver Registry\n(packages/acp)"]
        Plug["Plugin, MCP, Skill &\nHook Manager (packages/plugins)"]
        Rout["Routine Scheduler &\nWebhook Receiver (:43020)"]
        Sup["Process Supervisor\n(Always-On Services)"]
        Appr["Autonomy Policy &\nApproval Queue"]
        Repo["Storage Repositories\n(packages/storage)"]
    end

    subgraph External["Local OS & Runtimes"]
        DB[("SQLite DB (Default)\nWAL + FTS5\n~/.singularity/")]
        FS["Workspace Filesystem\n~/Singularity/\n(shared, bots, services)"]
        Keychain["OS Keychain\n(SecretStore)"]
        Harnesses["External MCP Harnesses\n(Claude Code, Codex, Cursor)"]
        Agents["ACP Agent Subprocesses\n(agy, claude-agent-acp, codex-acp)"]
        MCPs["MCP Servers\n(stdio / Streamable HTTP)"]
        Services["Supervised Services\n(Node / Python / Shell)"]
        Tunnel["Optional Tunnel Ingress\n(Cloudflare / Tailscale / ngrok)"]
    end

    UI <-->|"Same-Origin HTTP / WS"| API
    Win -.->|"Loads + Seeds Cookie"| UI
    Tray <-->|"Bearer HTTP / WS + Lifecycle"| API
    Harnesses <-->|"stdio JSON-RPC"| CliBin
    CliBin <-->|"Bearer HTTP (/mcp & /api/v1/*)"| API
    Harnesses -.->|"Bearer Streamable HTTP (/mcp)"| API
    Bridge -.->|"Optional Native Hooks"| Preload
    API --> Orch
    API --> Appr
    API --> Rout
    API --> Sup
    API --> Plug

    Orch --> ACP
    Orch --> Repo
    Orch --> Appr
    Rout --> Orch
    Rout --> Sup
    Tunnel -.->|"External Webhooks"| Rout

    ACP -->|"JSON-RPC stdio\n(+ ExecutionIsolator)"| Agents
    ACP --> Plug
    Plug --> MCPs
    Plug --> Keychain
    Sup --> Services
    Repo --> DB
    Agents <--> FS
    Services <--> FS
```

---

## 3. Monorepo Layout (`pnpm`)

Singularity uses a `pnpm` workspace monorepo so domain contracts, storage adapters, ACP drivers, and plugin tooling remain decoupled and independently testable.

```text
singularity/
├── GLOSSARY.md                     # Canonical domain vocabulary
├── designs/                        # Current map and UI craft
│   └── archive/                    # Completed implementation specs
├── docs/
│   └── adr/                        # Architecture Decision Records
├── .agents/
│   └── references/                 # Vendored agent references (e.g. svelte-5-llms.txt)
├── apps/
│   ├── daemon/                     # Headless Node/TS control plane server, /mcp server + static UI host
│   ├── cli/                        # Standalone singularity CLI & stdio MCP bridge (@singularity/cli)
│   ├── web/                        # Standalone Vite + Svelte 5 + daisyUI v5 workbench UI (incl. Harnesses view)
│   └── desktop/                    # Thin Electron shell (main + preload + tray + packaging)
├── packages/
│   ├── contracts/                  # Shared Zod schemas, domain types, HTTP/WS wire contracts
│   ├── storage/                    # Swappable Repository interfaces + default SQLite adapter
│   ├── acp/                        # ACP JSON-RPC client, Driver registry, Session Handoff, ExecutionIsolator
│   └── plugins/                    # Plugin manifest loader, MCP client/config, Skills, Hooks, Connector SDK
├── package.json
├── pnpm-workspace.yaml
└── tsconfig.base.json
```

### Package Dependency Rules

- `packages/contracts` has **zero** internal dependencies (pure TypeScript + Zod).
- `packages/storage`, `packages/acp`, and `packages/plugins` depend only on `packages/contracts` (never on `apps/daemon` or Electron).
- `apps/daemon` composes `packages/*`, serves `apps/web/dist` and the external `/mcp` Streamable HTTP server on `:43010`, and has **zero** Electron imports so it can run headless via CLI or `launchd`.
- `apps/cli` depends only on `packages/contracts`, has **zero** Electron imports and **zero** direct SQLite queries, and coordinates with `apps/daemon` via HTTP/lifecycle helpers (or spawns `apps/daemon/dist/index.js`).
- `apps/web` depends only on `packages/contracts` (for typed HTTP/WS client bindings), has **zero** Electron imports, and feature-detects optional desktop capabilities via `desktopBridge`.
- `apps/desktop` is a thin Electron shell (`main` + `preload` + packaging) that depends only on `packages/contracts` (plus `ws` for direct main-process tray sync) and never touches SQLite or ACP subprocesses directly.

---

## 4. Cross-Cutting Architectural Seams

### 4.1 Future Multi-User Readiness (Zero v1 Friction)

Even though v1 is strictly single-user local-first, three lightweight seams are baked in from day one:

1. **Workspace Scoping**: Every persistent record carries a `workspaceId` (defaulting to a single local **Workspace** in v1).
2. **Typed Actor Identity**: Every message, **Agent**, **Run**, **Approval**, **Routine** run, and audit event references a typed `ActorRef` (`{ kind: 'human' | 'bot' | 'routine' | 'service' | 'connector' | 'harness', id: string }`) instead of hardcoding a boolean `isUser` flag. External **Harnesses** use the `harness` **Actor** kind.
3. **Pluggable Daemon Auth Middleware**: All HTTP/WS/MCP routes pass through an `AuthMiddleware` that resolves a `RequestContext` (`actorId`, `workspaceId`, `scopes`). In v1, CLI, external **Harness** (`/mcp`), and Electron main clients authenticate with a locally generated bearer token stored in `~/.singularity/daemon.token` (mode `0600`), while browsers and Electron's `BrowserWindow` authenticate via an `HttpOnly; SameSite=Strict` HMAC-SHA256 session cookie derived from `daemon.token` ([ADR-0021](../docs/adr/0021-daemon-served-web-ui-and-cookie-session-auth.md)). Multi-user OAuth/JWT or remote pairing swaps only the middleware implementation.

### 4.2 OS-Abstraction Seams (macOS-First, Portable Core)

All platform-specific behavior sits behind small interfaces so macOS ships cleanly first while Linux/Windows adapters can drop in later:

| Interface | macOS v1 Implementation | Future Linux / Windows |
| --- | --- | --- |
| `ExecutionIsolator` | macOS Seatbelt (`sandbox-exec`) profile generator + `NoopIsolator` toggle | Linux `bubblewrap` (`bwrap`) / Windows Job Object + AppContainer |
| `SecretStore` | macOS Keychain (`security` / native binding) | `libsecret` / encrypted file fallback / Windows Credential Manager |
| `DaemonServiceManager` | `launchd` LaunchAgent plist (`~/Library/LaunchAgents/`) | `systemd --user` unit / Windows Scheduled Task |
| `NativeNotifier` | Electron `Notification` + macOS badge count | Native OS notifications |

### 4.3 Lifecycle & Crash Recovery

- **Close-to-Tray Default**: Closing the Electron window hides the UI while keeping `apps/daemon`, **Routines**, and **Services** running in the macOS menu bar tray.
- **Quit Behavior**: Controlled by a persistent preference (*"Keep daemon running in background on quit"* vs. *"Stop daemon gracefully on quit"*), paired with an optional *"Start Singularity daemon at login"* (`launchd`) toggle.
- **Crash Recovery**:
  - On daemon startup, any in-flight **Bot** turn left open from a prior crash is reconciled to status `interrupted`, surfacing a one-click **Resume / Retry** action in the UI (using ACP `session/load` if supported, otherwise **Session Handoff**).
  - Any **Service** flagged `autostart: true` is automatically brought back up by the Process Supervisor.

---

## 5. Design Document Index

Implemented behavior lives in code. After a feature ships, treat `packages/*` and `apps/*` as authoritative.

### Current

| Document | Scope |
| --- | --- |
| [`00-overview.md`](./00-overview.md) | System architecture, monorepo layout, cross-cutting seams |
| [`ui-principles.md`](./ui-principles.md) | Visual principles, tokens, type, motion, interaction, **Bot** work, and UI anti-patterns |
| [`10-bot-memory-and-session-rotation.md`](./10-bot-memory-and-session-rotation.md) | **Implemented.** Cognitive **Bot** memory (**Semantic**, **Procedural**, **Episodic**, **Working**), **Session Rotation**, ephemeral **Routine** runs, **Memory Gardening**, and Warm search MCP tools |
| [`browser-inspection.md`](./browser-inspection.md) | **Ready.** Built-in automated browser inspection (`singularity-browser`, `packages/browser`, daemon-owned headless Chromium via CDP pipe) |
| [`plan-to-build.md`](./plan-to-build.md) | **Implemented.** Human **Build** action that starts implementation from an idle `delivery: none` plan Agent |
| [`daemon-served-ui.md`](./daemon-served-ui.md) | **Implemented.** Standalone `apps/web` served by `apps/daemon` on `:43010`, HMAC `HttpOnly` cookie session auth, and thin Electron shell (SIN-13) |
| [`shift-left-mechanical-gates.md`](./shift-left-mechanical-gates.md) | **Implemented.** Phase 1 shift-left mechanical gates (`pnpm gate`, ESLint 9 + Svelte 5, Prettier, Vitest architectural fitness suite, `knip`, `lefthook`, and portable harness hooks) |
| [`cli-and-mcp-server.md`](./cli-and-mcp-server.md) | **Implemented.** Phase 2 single `singularity` CLI (`apps/cli`), embedded external `/mcp` server on `apps/daemon`, durable **Runs**, `harness` **Actor** kind, and the **`Harnesses`** workbench view |

### Archive

Completed implementation specs live in [`archive/`](./archive/). Do not read that directory unless a task explicitly asks for those historical specs. The archive index is [`archive/README.md`](./archive/README.md).

---

## 6. Implementation Status

Phases 0–7, User Layer, chat UI, Pull Request bindings, chat-linked Code Sessions, Checklists, the unified workbench & Bot-managed **Agents**, chat **Attachments**, cognitive **Bot** memory / **Session Rotation** ([`10-bot-memory-and-session-rotation.md`](./10-bot-memory-and-session-rotation.md)), the daemon-served standalone web UI & thin Electron shell ([`daemon-served-ui.md`](./daemon-served-ui.md)), the Phase 1 shift-left mechanical gates ([`shift-left-mechanical-gates.md`](./shift-left-mechanical-gates.md)), and the Phase 2 single `singularity` CLI (`apps/cli`), embedded `/mcp` server & durable **Runs** on `apps/daemon`, `harness` **Actor** kind, pinned **`Harnesses`** workbench view + Settings → MCP panel in `apps/web` ([`cli-and-mcp-server.md`](./cli-and-mcp-server.md)), and the human **Build** action for plan-style Agents ([`plan-to-build.md`](./plan-to-build.md)) are implemented. Completed historical specs live in [`archive/`](./archive/).
