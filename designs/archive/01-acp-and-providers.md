> **Archived.** This spec is implemented. The code in `packages/*` and `apps/*` is the source of truth. Do not treat this file as current unless a task explicitly asks for it.

# ACP Runtime, Multi-Provider Interleaving & Onboarding

Singularity runs every **Bot** through an ACP-first **Driver** architecture modeled on T3 Code's provider isolation ([ADR-0002](../../docs/adr/0002-acp-first-provider-architecture.md)). Users bring their existing subscriptions (`agy acp`, Claude Code, Codex, OpenCode, etc.) and can freely interleave providers within the same conversation or across multi-bot workflows.

---

## 1. Core Provider Abstractions

Separating protocol mechanics from account credentials and active runtime state prevents provider lock-in and lets a user run multiple subscriptions of the same tool side by side:

| Concept | Definition | Example |
| --- | --- | --- |
| **Driver** | Code or manifest integration for a specific CLI/ACP runtime; normalizes capability flags, launch args, auth checks, and quirks. | `agy`, `claude-acp`, `codex-acp`, `opencode`, `custom-acp` |
| **Provider Profile** | A configured account/subscription instance of a **Driver**, with its own command override, env/secret refs, default model, and health status. | *"Antigravity Personal"*, *"Claude Max (Work)"*, *"Codex Pro"* |
| **Session** | An active runtime binding of `(Bot, Provider Profile, ConversationContext)` backed by an ACP `sessionId` and subprocess handle. | `@Researcher` + *"Antigravity Personal"* in `#launch / Thread #12` |
| **Session Handoff** | Seamless transition of an ongoing conversation from one **Provider Profile** to another by seeding a fresh **Session** from Singularity's canonical transcript. | Switching turn 4 from *Antigravity* to *Claude Work* mid-thread |

---

## 2. Driver Contract (`packages/acp`)

All provider interactions in `apps/daemon` go through a single normalized `ProviderDriver` interface. Standard ACP binaries and official ACP adapters share a reusable `BaseAcpDriver` implementation so adding a new ACP-compliant CLI requires only a declarative spec or tiny subclass.

```ts
export interface DriverCapabilities {
  supportsLoadSession: boolean;
  supportsSystemPrompt: 'none' | 'append' | 'override';
  supportsMcpStdio: boolean;
  supportsMcpHttp: boolean;
  supportsMultimodal: boolean;
  supportsModelSelection: boolean;
  supportsPermissionRequests: boolean;
}

export interface ProviderDriver {
  readonly id: string;                 // e.g. 'agy', 'claude-acp', 'codex-acp'
  readonly displayName: string;
  readonly transport: 'acp-stdio' | 'custom';

  detectInstallation(): Promise<DetectionResult>;
  checkAuth(profile: ProviderProfile): Promise<AuthStatus>;
  buildAuthFlow(profile: ProviderProfile): AuthFlowSpec; // ACP authenticate | PTY command

  spawnSession(params: SpawnSessionParams): Promise<AcpSessionHandle>;
  resumeSession(params: ResumeSessionParams): Promise<AcpSessionHandle>;
}

export interface SpawnSessionParams {
  profile: ProviderProfile;
  botId: string;
  cwd: string;                         // Bot's home dir or target project dir
  mcpServers: ResolvedMcpServerConfig[];
  systemPrompt?: {
    mode: 'append' | 'override';
    text: string;
  };
  isolator: ExecutionIsolator;         // Wraps child_process spawn if enabled
  env: Record<string, string>;         // Strictly scoped to this profile
}
```

### Built-In Driver Registry (v1)

| Driver ID | Default Command | Auth Method | Notes |
| --- | --- | --- | --- |
| `agy` | `agy acp --stdio` | ACP `authenticate` / `agy auth login` PTY | Native Google Antigravity ACP CLI |
| `claude-acp` | `npx -y @agentclientprotocol/claude-agent-acp` (or local binary) | Existing `claude` CLI login / PTY `claude login` | Official ACP adapter for Claude Code subscriptions |
| `codex-acp` | `npx -y @agentclientprotocol/codex-acp` (or local binary) | Existing `codex` CLI login / PTY `codex login` | Official ACP adapter for OpenAI Codex subscriptions |
| `opencode` | `opencode acp` | OpenCode CLI auth / env | Native ACP support |
| `custom-acp` | User/Plugin-defined command + args | Optional auth command / env | Supports any ACP Registry or custom CLI |

---

## 3. ACP Protocol Integration Details

`BaseAcpDriver` speaks ACP JSON-RPC 2.0 over `stdin`/`stdout` (line-delimited JSON) while capturing `stderr` into per-session diagnostic logs.

### 3.1 Handshake & Capability Negotiation

1. Spawn the driver subprocess via `ExecutionIsolator.wrapSpawn(...)` (see [`02-bots-collaboration-and-filesystem.md`](./02-bots-collaboration-and-filesystem.md)).
2. Send `initialize` advertising Singularity's `clientCapabilities`:
   - `fs.readTextFile` & `fs.writeTextFile`: enabled and guarded by Singularity's path ACL (`bots/<other>/private/` denied; peer `bots/<other>/` read-only).
   - `terminal`: optional client-managed terminal execution (also wrapped by `ExecutionIsolator`).
3. Inspect `agentCapabilities` returned by the agent:
   - Record `loadSession`, `sessionCapabilities.systemPrompt`, supported MCP transports, and `promptCapabilities.image` (`supportsMultimodal`).
   - Chat **Attachment** delivery uses that flag: image pixels go out as ACP `image` blocks only when it is true. See [`09-attachments.md`](../09-attachments.md).
4. If the agent signals `auth_required`, emit an auth challenge event to the UI instead of silently failing.

### 3.2 System Prompt Delivery Strategy

Because ACP agents vary in capability adoption:

1. **Primary path**: If `agentCapabilities.sessionCapabilities.systemPrompt` is advertised, pass the composed prompt via `session/new` (`systemPrompt: { mode: 'append' | 'override', content: [{ type: 'text', text }] }`).
2. **Fallback path**: If the agent does not advertise `systemPrompt`, Singularity:
   - Materializes the stable layers into a managed instruction file inside the **Bot**'s home dir (e.g., `.singularity-instructions.md` / synced `AGENTS.md` section), **and**
   - Prepends a concise `<system_context>` header to the first `session/prompt` turn of that **Session**.

### 3.3 Event Normalization

ACP notifications (`session/update`, tool calls, plans, file diffs, `session/request_permission`) are normalized by `packages/acp` into Singularity's canonical `TurnEvent` union before persisting or broadcasting over WebSocket:

- `turn.started` / `turn.completed` / `turn.failed` / `turn.interrupted`
- `message.delta` (streaming markdown text)
- `thought.delta` (collapsible reasoning trace, if emitted)
- `plan.updated` (structured step checklist)
- `tool.started` / `tool.output` / `tool.completed`
- `diff.proposed` (file path + unified diff)
- `approval.requested` / `approval.resolved` (mapped directly from ACP `session/request_permission`)

### 3.4 Permission Bridging

When an ACP agent sends `session/request_permission`, `packages/acp` pauses the JSON-RPC response and delegates to the daemon's **Autonomy Policy** evaluator ([`04-routines-and-services.md`](./04-routines-and-services.md)):
- If auto-approved by policy, respond immediately with the matching allow option and write an audit entry.
- If human review is required, enqueue an **Approval** record, push an inline Action Card to the UI over WebSocket, and resolve the JSON-RPC request once the human clicks **Approve**, **Approve Always (Rule)**, or **Deny**.

---

## 4. Session Lifecycle, Pooling & Crash Recovery

### 4.1 Session Scoping

Every active conversation context gets its own isolated ACP **Session** keyed by:

```text
sessionKey = (workspaceId, botId, contextType, contextId)
where contextType ∈ {'direct_chat', 'channel', 'thread', 'routine_run'}
```

- A **Bot** working simultaneously in `#launch` and its **Direct Chat** runs two independent **Sessions** so prompt histories never cross-contaminate.
- Cross-conversation long-term memory lives explicitly as files in the **Bot**'s home directory (`bots/<slug>/memory/`), not inside ephemeral provider session state.

### 4.2 Process Lifecycle & Idle Reaping

- **Warm Pool**: Active **Sessions** remain warm in memory for instant follow-up turns.
- **Idle Eviction**: After a configurable idle TTL (default 15 minutes with no active turn), the daemon records the ACP `sessionId` in storage and cleanly terminates the subprocess to save RAM.
- **Lazy Rehydration**: On the next message, the daemon re-spawns the driver and calls `session/load` (if supported by the Driver). If `session/load` fails or is unsupported, it seamlessly falls back to **Session Handoff** from Singularity's canonical transcript.

### 4.3 Crash & Restart Recovery

- Every streamed delta is buffered and checkpointed to storage periodically and on tool boundaries.
- If an ACP subprocess exits unexpectedly (non-zero exit, OOM, broken pipe) or the daemon restarts mid-turn:
  1. The active turn is marked `interrupted` with partial output preserved and error diagnostics attached.
  2. The UI displays an unobtrusive inline banner with **Resume** (tries `session/load`, else **Session Handoff** with a "continue where you left off" prompt) and **Retry Turn**.

---

## 5. Multi-Provider Interleaving & Session Handoff

Because Singularity owns the canonical message log for every **Direct Chat**, **Channel**, and **Thread**, switching **Provider Profiles** mid-conversation works uniformly across all Drivers.

### 5.1 How Interleaving Can Be Triggered

1. **Manual Composer Switch**: The user clicks the Provider Profile pill in the composer (e.g., switching `@Architect` from *Antigravity Personal* to *Claude Work* for a specific tricky refactor turn).
2. **Per-Bot Specialization**: `@Researcher` (on *Antigravity*) pings `@Coder` (on *Claude Work*) who pings `@Reviewer` (on *Codex*) inside the same **Channel** or **Thread**.
3. **Workflow / Routine Override**: A **Routine** or delegation tool specifies an explicit `providerProfileId` override for a single step.

### 5.2 Session Handoff Sequence

```mermaid
sequenceDiagram
    participant User
    participant Orch as Orchestrator
    participant Store as Storage (Canonical Log)
    participant OldS as Session A (Antigravity)
    participant NewS as Session B (Claude Work)

    User->>Orch: Send turn with Profile = "Claude Work"
    Orch->>Store: Read active session for (Bot, Thread)
    Note over Orch: Active session uses "Antigravity" != "Claude Work"
    Orch->>OldS: Park / flush pending state
    Orch->>Store: Load canonical transcript + pinned summary + file refs
    Orch->>Orch: Build deterministic Handoff Context Pack
    Orch->>NewS: session/new (cwd, mcpServers, systemPrompt)
    Orch->>NewS: session/prompt (Handoff Context Pack + User turn)
    NewS-->>Orch: Stream TurnEvents
    Orch->>Store: Persist message + update active session pointer
    Orch-->>User: Stream reply with subtle "Handoff → Claude Work" badge
```

### 5.3 Deterministic Handoff Context Pack

To keep handoffs fast, token-efficient, and faithful without needing an extra LLM summarization call on every switch:
- **Recent Window**: Verbatim last *N* messages (configurable, default last 12 turns or ~12k chars) with **Actor** attribution (`[Human]`, `[@Researcher]`, `[@Coder]`) and key tool outcomes (file paths edited, command exit summaries — not raw multi-megabyte stdout). Messages in that window also list **Attachment** filenames and **Workspace** paths. Image pixels are re-sent only for **Attachments** on the current triggering message ([`09-attachments.md`](../09-attachments.md)).
- **Older History**: Rolling compact summary (if the thread exceeded the recent window) plus a pointer to the full archived transcript file in the **Workspace** if the new **Provider Profile** wants to inspect older turns.
- **Explicit Handoff Header**: Tells the new **Session** which **Bot** it is, which **Channel**/**Thread** it is continuing, and that control was handed off from the previous **Provider Profile**.

---

## 6. First-Run Onboarding & Provider Auth Flow

When `apps/desktop` launches and the daemon reports `initialized: false`, Singularity runs a focused 3-step setup flow (every step remains re-accessible later under **Settings**):

### Step 1 — Workspace Initialization
- User confirms or picks the visible **Workspace** directory (default `~/Singularity`).
- Daemon initializes `~/.singularity/` (SQLite DB, migrations, local bearer token) and scaffolds `~/Singularity/{shared,bots,services,conversations}`.
- Optional toggle: *"Start Singularity background daemon at login"* (`launchd`).

### Step 2 — ACP Provider Detection & Login
1. **Auto-Scan**: Daemon scans `$PATH`, standard Homebrew/npm/pnpm/bun paths, and known CLI locations for `agy`, `claude`, `codex`, `opencode`, etc.
2. **Status Badges**: Each detected provider displays:
   - `Installed & Authenticated` (green — ready immediately)
   - `Installed — Needs Login` (amber — one-click login)
   - `Adapter Available` (install/run via `npx` or local package manager)
   - `+ Add Custom ACP Provider` (command, args, env vars)
3. **Interactive Login**:
   - If the Driver supports ACP `authenticate` with browser OAuth, launch the OAuth URL in the user's default browser and wait for callback confirmation.
   - Otherwise, open a clean embedded PTY terminal drawer inside the onboarding card running the CLI's native login command (e.g., `claude login`, `codex login`, `agy auth login`) so the user never leaves the app.
4. **Live Handshake Verification**: Runs `initialize` → `session/new` (dry probe) and displays detected capabilities (model list, `systemPrompt`, `loadSession`, MCP support). Users can add multiple **Provider Profiles** right here or add more later.

### Step 3 — Create Starter Bot(s)
- User creates their first **Bot** (name, handle `@slug`, icon/avatar, short instructions, default **Provider Profile**, **Autonomy Policy**) or picks from 1–2 crisp optional starter presets (e.g., `@Generalist` and `@Builder`).
- Completing Step 3 creates the **Bot**'s home directory, persists `initialized: true`, and drops the user directly into the workbench.
