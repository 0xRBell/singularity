> **Archived.** This spec is implemented. The code in `packages/*` and `apps/*` is the source of truth. Do not treat this file as current unless a task explicitly asks for it.

# Bots, Multi-Bot Collaboration & Workspace Filesystem

This document specifies how **Bots** are modeled, how human-to-bot and bot-to-bot collaboration works across **Direct Chats**, **Channels**, and **Threads**, how system prompts are layered, and how the **Workspace** filesystem enforces `home/private` boundaries through a toggleable isolation seam.

Coding work on a repository is a **Code Session**, not a **Bot** turn. Phase 6 is [`07-code-sessions.md`](./07-code-sessions.md). Phase 7 nesting is [`08-orchestration.md`](./08-orchestration.md). Human **Attachments** on conversation messages are specified in [`09-attachments.md`](../09-attachments.md).

---

## 1. Bot Identity & Configuration Model

A **Bot** is a persistent teammate owned by the **Workspace**, not an ephemeral chat preset.

```ts
export interface Bot {
  id: string;
  workspaceId: string;
  slug: string;                        // URL/mention handle, e.g. 'researcher' -> @researcher
  name: string;                        // Display name, e.g. 'Researcher'
  description: string;                 // Short role summary shown to human & peer Bots
  avatar: {
    kind: 'icon' | 'emoji' | 'image';
    value: string;                     // Lucide icon name, emoji, or local asset path
    accentToken?: string;              // Subtle neutral/muted accent token for avatar ring
  };
  defaultProviderProfileId: string;
  defaultModel?: string;
  instructions: string;                // Bot-specific prompt instructions
  overrideBasePrompt: boolean;         // false = append to App Base Prompt; true = replace App Base
  autonomyPolicy: AutonomyPolicy;      // Ask | Workspace-Auto | Full-Auto + allowlists
  isolationEnabled: boolean;           // true = use ExecutionIsolator; false = NoopIsolator opt-out
  mcpOverrides: Record<string, boolean>;   // Per-Bot enable/disable over app-level MCP Servers
  skillOverrides: Record<string, boolean>; // Per-Bot enable/disable over app-level Skills
  archivedAt?: string;
  createdAt: string;
  updatedAt: string;
}
```

---

## 2. Conversation Topology & Addressing Rules

Singularity models three conversation surfaces, all sharing one canonical message log and **Actor** model:

1. **Direct Chat** (`kind: 'direct_chat'`): Every **Bot** automatically has one dedicated 1:1 **Direct Chat** with the human. Every message you send there routes directly to that **Bot** (no `@mention` needed).
2. **Channel** (`kind: 'channel'`): A shared space with a name (e.g., `#launch`, `#engineering`), optional topic, and a membership list of **Bots**.
   - **Addressing rule**: In multi-bot **Channels**, posting a message *without* a mention does **not** trigger every **Bot** (preventing accidental dogpiles when taking notes). Bots wake only when:
     - Explicitly mentioned (`@researcher`, `@coder`),
     - Addressed with `@all` (wakes all **Bots** in the **Channel**), or
     - The **Channel** has an optional `defaultResponderBotId` configured.
3. **Thread** (`kind: 'thread'`): Branched off any parent message in a **Channel** or **Direct Chat** to contain subtasks or multi-bot handoffs without cluttering the parent timeline.
   - Inside a **Thread** started with a specific **Bot**, follow-up replies can either mention `@botname` or continue addressing the last active **Bot** in that **Thread** (with an explicit indicator in the composer showing who will respond).

---

## 3. Multi-Bot `@botname` Collaboration & Orchestration

### 3.1 Dual Trigger Mechanism (Natural Mentions + Structured Harness Tools)

**Bots** can collaborate in two complementary ways:

1. **Natural `@botname` Mentions (Parsed from Visible Messages)**:
   - When a **Bot** completes (or posts) a message in a **Channel** or **Thread** containing `@<bot-slug>`, the Orchestrator parses valid handles while **ignoring** mentions inside fenced code blocks, inline code spans, URLs, and email addresses.
   - Mentioned **Bots** (provided they belong to the **Channel**, or if explicitly invited) are enqueued to run on that **Channel**/**Thread** with visibility into the conversation history.
2. **Built-In Harness MCP Server (`singularity-harness`)**:
   - Singularity automatically injects an internal, daemon-hosted MCP server into every **Bot**'s ACP **Session** so **Bots** have deterministic, structured tools regardless of which underlying **Driver** they run on:
     - `list_bots()` — discover peer **Bots**, handles, and role descriptions.
     - `ping_bot({ botSlug, message, channelId?, threadId? })` — explicitly hand off a task in a **Channel** or **Thread**.
     - `delegate_to_bot({ botSlug, task, providerProfileId? })` — invoke a peer **Bot** for a focused subtask and await its structured response.
     - `list_services()` / `call_service(...)` / `propose_service(...)` — interact with deterministic **Services** ([`04-routines-and-services.md`](./04-routines-and-services.md)).
     - `workspace_browse({ scope })` — list accessible paths in `shared/` and peer **Bot** homes (respecting `private/` exclusions).
     - `read_text_file({ path, line?, limit? })` / `write_text_file({ path, content })` — ACL-guarded file IO (same `checkPathAccess` matrix as ACP `fs/*`). Isolated **Bots** must use these (or ACP `fs/*`) instead of native Read/Write.

### 3.2 Direct Chat Inline Delegation

When you are in a 1:1 **Direct Chat** with `@Architect` and `@Architect` calls `delegate_to_bot({ botSlug: 'researcher', task: '...' })`:
- Singularity records the delegated task and executes `@Researcher`'s turn inside `@Researcher`'s **Direct Chat** (reusing `@Researcher`'s **Direct Chat** **Session** and linking both messages with `parentDelegationId`), so `@Researcher`'s chat shows the full exchange, tool calls, and maintains conversational continuity for follow-ups.
- In parallel, the originating conversation renders a **collapsible inline Delegation Card** showing `@Researcher`'s live status, tool calls, returned summary, and a quick link to jump into `@Researcher`'s **Direct Chat**.

### 3.3 Concurrency, Queueing & Mid-Turn Steering

- **Cross-Bot Parallelism**: If a message mentions `@architect @reviewer`, both **Bots** start immediately in parallel, each streaming its own live message bubble.
- **Same-Bot Serialization**: A single `(Bot, ConversationContext)` executes one turn at a time. New messages targeting a **Bot** that is already mid-turn enter a per-session queue shown subtly above the composer, with two explicit actions:
  - **Queue (default)**: deliver right after the current turn completes.
  - **Steer / Interrupt**: send ACP `session/cancel` to stop the active turn cleanly and immediately run the new instruction.

### 3.4 Loop Protection & Kill Switch

Every root trigger (human message, **Routine** firing, or **Connector** event) mints a `traceId` with `hopCount = 0`:
- Each bot-to-bot ping or delegation increments `hopCount` on that `traceId`.
- When `hopCount >= workspace.maxAutonomousHops` (default `6`, configurable in Settings), the Orchestrator **pauses** the chain and surfaces an inline banner: *"Autonomous hop limit (6) reached — `@writer` wants to ping `@reviewer`"* with **Continue (+6 hops)** and **Stop** actions.
- A persistent **Stop All** kill switch (toolbar + `Cmd+Shift+.`) cancels all active ACP turns across the **Channel** or **Workspace** immediately via `session/cancel`.

---

## 4. System Prompt Layering

Singularity composes every **Bot**'s effective system prompt from four ordered layers so defaults stay small, safe, and predictable while remaining fully customizable:

```text
┌────────────────────────────────────────────────────────────────────┐
│ Shared prefix (identical for every Bot)                            │
│  - How to apply `/skill-name` and when to read SKILL.md            │
│  - When to use a Routine, preCheck, and target fields              │
│  - How to author, register, and call a Service                     │
├────────────────────────────────────────────────────────────────────┤
│ Layer 1: Harness Preamble (non-editable, minimal)                  │
│  - Your handle (@slug), workspace paths (home, private, shared)    │
│  - @botname syntax, delegation tool conventions, privacy boundary  │
├────────────────────────────────────────────────────────────────────┤
│ Layer 2: App Base Prompt (user-editable, small safe default)       │
│  - Global workspace preferences, tone, safety/verification habits  │
│  - Omitted ONLY if bot.overrideBasePrompt === true                 │
├────────────────────────────────────────────────────────────────────┤
│ Layer 3: Bot Instructions (per-Bot, appended)                      │
│  - Role, expertise, domain workflows, output conventions           │
├────────────────────────────────────────────────────────────────────┤
│ Layer 4: Dynamic Context (computed per Session / Turn)             │
│  - Active Channel name & topic, peer Bot roster                    │
│  - Enabled Skill index (names + descriptions + paths)              │
│  - Routine trigger payload (if woken by a Routine)                 │
└────────────────────────────────────────────────────────────────────┘
```

### Default App Base Prompt (Small Safe Default)

```text
Be concise, accurate, and transparent about actions taken.
Never fabricate tool outputs, file contents, or external facts.
Prefer deterministic scripts or existing Services for repetitive work.
Respect workspace file boundaries and store sensitive personal scratch files inside your private/ directory.
```

*(Delivery via ACP `session/new` `systemPrompt` capability with fallback to synced `AGENTS.md` + initial-turn header is detailed in [`01-acp-and-providers.md`](./01-acp-and-providers.md#32-system-prompt-delivery-strategy).)*

---

## 5. Workspace Filesystem Layout & Access Policy

Singularity strictly separates opaque application internals from the transparent user-facing **Workspace**:

### 5.1 Internal App Directory (`~/.singularity/`)

Owned exclusively by `apps/daemon`; never directly exposed as a writable **Bot** workspace:

```text
~/.singularity/
├── config.json           # Workspace path, daemon port, preferences
├── daemon.token          # Auto-generated local bearer token (0600)
├── singularity.db        # Default SQLite database (WAL mode)
├── logs/                 # Daemon, ACP driver stderr, and Service ring logs
├── plugins/              # Installed Plugin bundles & manifests
└── run/                  # Daemon PID / Unix socket / runtime lock
```

### 5.2 Visible Workspace Directory (Default: `~/Singularity/`)

User-chosen during onboarding; plain files inspectable in Finder, VS Code, or Git:

```text
~/Singularity/
├── AGENTS.md             # Optional user-authored workspace-wide rules
├── shared/               # Team artifacts, handoff docs, shared skills
│   └── skills/           # Workspace-scoped SKILL.md folders
├── bots/
│   ├── researcher/       # @researcher's home directory (cwd default)
│   │   ├── memory/       # Durable cross-session notes & memory files
│   │   ├── skills/       # Bot-local SKILL.md overrides (optional)
│   │   ├── artifacts/    # Public outputs peer Bots can browse
│   │   └── private/      # Strictly private to @researcher
│   └── coder/            # @coder's home directory
│       ├── memory/
│       ├── artifacts/
│       └── private/      # Strictly private to @coder
├── services/
│   └── rss-watcher/      # Code & manifest for a deterministic Service
└── conversations/
    └── <conversationId>/
        └── attachments/  # Human Attachments; hidden from the File Browser
```

### 5.3 Cross-Bot Access Matrix

| Path | Owning **Bot** (`@A`) | Peer **Bot** (`@B`) | Human User |
| --- | --- | --- | --- |
| `shared/**` | Read / Write | Read / Write | Read / Write |
| `bots/A/**` (outside `private/`) | Read / Write | **Read-Only** | Read / Write |
| `bots/A/private/**` | Read / Write | **Denied** | Read / Write |
| `services/**` | Read / Write | Read / Write | Read / Write |
| `conversations/<id>/attachments/**` | **Read-Only** if the **Bot** belongs to that conversation | **Denied** | Read via daemon |
| `~/.singularity/**` | **Denied** | **Denied** | Read / Write |

---

## 6. Toggleable `ExecutionIsolator` Seam

Because real ACP agents spawn shell commands directly inside their subprocess (bypassing ACP `fs/*` RPCs), Singularity enforces the access matrix at two layers—while keeping OS sandboxing behind a clean, removable interface so it can be toggled off per **Bot** or dropped cleanly if macOS sandbox friction ever degrades UX:

```ts
export interface IsolationPolicy {
  workspaceRoot: string;
  appInternalRoot: string;             // ~/.singularity (always denied to Bot subprocess)
  botHomeDir: string;                  // ~/Singularity/bots/<slug>
  botPrivateDir: string;               // ~/Singularity/bots/<slug>/private
  otherBotHomes: string[];             // Read-only allowed
  otherBotPrivateDirs: string[];       // Explicitly denied
  sharedDir: string;                   // Read-write allowed
  extraReadWritePaths: string[];       // Optional user-granted project repos outside Workspace
}

export interface ExecutionIsolator {
  readonly kind: 'macos-seatbelt' | 'linux-bwrap' | 'noop';
  wrapSpawn(
    command: string,
    args: string[],
    policy: IsolationPolicy,
  ): { command: string; args: string[]; cleanup?: () => void };
}
```

### Two-Layer Enforcement
1. **ACP `fs/*` & Harness MCP Guard (Always On)**: Every ACP `fs/read_text_file` / `fs/write_text_file` and `singularity-harness` `read_text_file` / `write_text_file` / `workspace_browse` call resolves symlinks (`fs.realpath`) and checks the path against `IsolationPolicy`. Isolated **Bots** must use these tools; native Read/Write that resolves outside the policy is hard-denied at `session/request_permission` even in `full_auto`.
2. **OS Subprocess Sandbox (`MacOsSeatbeltIsolator`, Toggleable)**:
   - On macOS, generates a temporary Seatbelt `.sb` profile for `sandbox-exec` that allows standard execution + network + reading system libs/CLI auth caches (including `lstat` of `$HOME`, which Node module resolution requires), denies `file-read*` of credential/personal trees (`~/.ssh`, `~/Documents`, `~/Library/Keychains`, `/etc/passwd`, …) then re-allows `workspaceRoot` / `extraReadWritePaths` / `sandboxRuntimeWritePaths`, allows RW inside `botHomeDir`, `sharedDir`, `/tmp`, and `extraReadWritePaths`, allows RO on `otherBotHomes`, and explicitly adds `(deny file-read* file-write* (subpath "<otherBotPrivateDir>"))` and `(deny file-read* file-write* (subpath "~/.singularity"))`.
   - **Escape Hatches**:
     - Per-Bot toggle (`bot.isolationEnabled = false`) switches that **Bot** to `NoopIsolator`.
     - Global Settings toggle disables OS sandboxing workspace-wide while retaining Layer 1 (`fs/*` + MCP ACLs).
     - If a Seatbelt denial occurs during a tool call, stderr hints are surfaced clearly in the tool drawer so the user knows immediately whether to grant an `extraReadWritePath` or toggle isolation off.
