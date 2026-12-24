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
7. **High-Craft Desktop UX**: The desktop client is built with Electron, Svelte 5, and `shadcn-svelte` as a crisp, keyboard-first native workbench—free of generic AI-wrapper visual clutter.

---

## 2. High-Level System Architecture

Singularity splits into a headless local daemon (`apps/daemon`) and an Electron desktop client (`apps/desktop`), inspired by T3 Code's server/client separation ([ADR-0001](../docs/adr/0001-decoupled-local-daemon.md)).

```mermaid
flowchart TB
    subgraph Desktop["apps/desktop (Electron + Svelte 5 + shadcn-svelte)"]
        UI["Svelte 5 Workbench UI"]
        Tray["macOS Menu Bar Tray & Lifecycle Shell"]
        Preload["Typed Preload Bridge"]
    end

    subgraph Daemon["apps/daemon (Headless Local Control Plane)"]
        API["HTTP + WebSocket API\n(Pluggable Auth Middleware)"]
        Orch["Conversation & @mention\nOrchestrator"]
        ACP["ACP Manager & Driver Registry\n(packages/acp)"]
        Plug["Plugin, MCP, Skill &\nHook Manager (packages/plugins)"]
        Rout["Routine Scheduler &\nWebhook Receiver"]
        Sup["Process Supervisor\n(Always-On Services)"]
        Appr["Autonomy Policy &\nApproval Queue"]
        Repo["Storage Repositories\n(packages/storage)"]
    end

    subgraph External["Local OS & Runtimes"]
        DB[("SQLite DB (Default)\nWAL + FTS5\n~/.singularity/")]
        FS["Workspace Filesystem\n~/Singularity/\n(shared, bots, services)"]
        Keychain["OS Keychain\n(SecretStore)"]
        Agents["ACP Agent Subprocesses\n(agy, claude-agent-acp, codex-acp)"]
        MCPs["MCP Servers\n(stdio / Streamable HTTP)"]
        Services["Supervised Services\n(Node / Python / Shell)"]
        Tunnel["Optional Tunnel Ingress\n(Cloudflare / Tailscale / ngrok)"]
    end

    UI <-->|"HTTP / WebSocket"| API
    Tray -->|"Spawn / Health / Launchd"| Daemon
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
├── designs/                        # Architecture & UX design docs (00–06)
├── docs/
│   └── adr/                        # Architecture Decision Records
├── .agents/
│   └── references/                 # Vendored agent references (e.g. svelte-5-llms.txt)
├── apps/
│   ├── daemon/                     # Headless Node/TS control plane server
│   └── desktop/                    # electron-vite + Svelte 5 + shadcn-svelte app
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
- `apps/daemon` composes `packages/*` and has **zero** Electron imports so it can run headless via CLI or `launchd`.
- `apps/desktop` depends only on `packages/contracts` (for typed HTTP/WS client bindings) and never touches SQLite or ACP subprocesses directly.

---

## 4. Cross-Cutting Architectural Seams

### 4.1 Future Multi-User Readiness (Zero v1 Friction)

Even though v1 is strictly single-user local-first, three lightweight seams are baked in from day one:

1. **Workspace Scoping**: Every persistent record carries a `workspaceId` (defaulting to a single local **Workspace** in v1).
2. **Typed Actor Identity**: Every message, **Approval**, **Routine** run, and audit event references a typed `ActorRef` (`{ kind: 'human' | 'bot' | 'routine' | 'service' | 'connector', id: string }`) instead of hardcoding a boolean `isUser` flag.
3. **Pluggable Daemon Auth Middleware**: All HTTP/WS routes pass through an `AuthMiddleware` that resolves a `RequestContext` (`actorId`, `workspaceId`, `scopes`). In v1, the desktop app authenticates automatically using a locally generated bearer token stored in `~/.singularity/daemon.token` (mode `0600`). Multi-user OAuth/JWT or remote pairing swaps only the middleware implementation.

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

| Document | Scope |
| --- | --- |
| [`00-overview.md`](./00-overview.md) | System architecture, monorepo layout, cross-cutting seams, roadmap |
| [`01-acp-and-providers.md`](./01-acp-and-providers.md) | **Drivers**, **Provider Profiles**, ACP integration, **Session Handoff**, first-run onboarding |
| [`02-bots-collaboration-and-filesystem.md`](./02-bots-collaboration-and-filesystem.md) | **Bots**, **Direct Chats**, **Channels**, **Threads**, `@botname` routing, prompt layering, **Workspace** layout & `ExecutionIsolator` |
| [`03-plugins-and-standards.md`](./03-plugins-and-standards.md) | **Plugins**, **MCP Servers**, **Skills** (`SKILL.md`), `AGENTS.md`, Lifecycle Hooks, **Connectors**, `SecretStore` |
| [`04-routines-and-services.md`](./04-routines-and-services.md) | **Routines** (cron/webhook/events), tunnel ingress, **Services** Process Supervisor, **Autonomy Policies** & **Approval** Queue |
| [`05-persistence-and-daemon-api.md`](./05-persistence-and-daemon-api.md) | Swappable Storage Repositories, SQLite (Drizzle/WAL/FTS5) schema, local HTTP/WS control plane |
| [`06-ui-ux-design.md`](./06-ui-ux-design.md) | Electron + Svelte 5 + daisyUI v5 workbench, visual system, wireframes, key flows, Svelte 5 `llms.txt` setup |
| [`07-code-sessions.md`](./07-code-sessions.md) | Phase 6: **Projects**, **Worktrees**, root **Code Sessions**, **Autonomy Policy**, pull-request status, and the **Bot** card |
| [`08-orchestration.md`](./08-orchestration.md) | Phase 7: parent/child **Code Sessions**, **Briefs**, spawn **Approvals**, nested tree UX, and parent **Pull Request** rollup |
| [`09-attachments.md`](./09-attachments.md) | Human **Attachments** on **Direct Chat**, **Channel**, and **Thread** messages: storage, ACL, composer/timeline, and ACP delivery |
| [`11-code-session-pr-bindings.md`](./11-code-session-pr-bindings.md) | SIN-3: **Pull Request Binding**, Code rail glance, and multi-**Pull Request** disclosure |

---

## 6. Recommended Build Phases

1. **Phase 0 — Workspace & Foundation**: Initialize `pnpm` monorepo, vendor Svelte 5 `llms.txt`, scaffold `packages/contracts`, `packages/storage` (SQLite Drizzle adapter + migrations), and skeleton `apps/daemon` + `apps/desktop`.
2. **Phase 1 — Vertical Slice (Single Bot + ACP)**: Implement `packages/acp` (JSON-RPC stdio client + `agy`/`claude`/`codex` Drivers), first-run onboarding wizard, Workspace creation, 1:1 **Direct Chat**, streaming diffs/tools, and inline **Approval** cards.
3. **Phase 2 — Multi-Bot Collaboration & Filesystem**: Add **Channels**, **Threads**, `@botname` mention parser + harness delegation MCP server, hop-budget loop guard, mid-thread **Session Handoff**, Workspace File Browser, and toggleable `ExecutionIsolator`.
4. **Phase 3 — Plugins & Harness Standards**: Implement `packages/plugins` (`singularity-plugin.json` + `.agents`/Claude compatibility loader), app-level **MCP Server** injection with `SecretStore`, **Skills** (`SKILL.md`), `AGENTS.md` + `systemPrompt` layering, and Lifecycle Hooks.
5. **Phase 4 — Routines, Services & Connectors**: Build cron/webhook/event **Routine** engine with deterministic pre-checks, optional tunnel ingress, always-on **Service** Process Supervisor with live logs, tray lifecycle/`launchd`, and initial **Connector** SDK.
6. **Phase 5 — Polish & Hardening**: Keyboard-first `Cmd+K` palette, FTS5 global search, crash-recovery polish, performance profiling, and UX refinement.
7. **Phase 6 — Code Sessions**: **Projects**, managed **Worktrees**, the Code surface, root **Code Sessions**, and **Bot** launch and steer of a root. Spec: [`07-code-sessions.md`](./07-code-sessions.md). Depends on Phases 1–3. Leave the parent/child schema seams in §10 of that doc. Do not implement [`08-orchestration.md`](./08-orchestration.md).
8. **Phase 7 — Orchestration**: Parent/child **Code Sessions** of one type, **Briefs**, split **Approvals**, nested tree UX, and parent **Pull Request** rollup. Spec: [`08-orchestration.md`](./08-orchestration.md). Depends on Phase 6.

Each of those two phases is a separate implementation input. Phase 6 is done when a person and a **Bot** can run a root **Code Session** on the Code surface. Phase 7 starts only after that surface already works.
