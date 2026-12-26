> **Archived.** This spec is implemented. The code in `packages/*` and `apps/*` is the source of truth. Do not treat this file as current unless a task explicitly asks for it.

# Plugins, Harness Standards & Credential Vault

Singularity shares integrations at the app level across all **Bots** (with per-**Bot** enable/disable overrides) through a modular **Plugin** architecture in `packages/plugins`. Every standard agent-harness primitive—**MCP Servers**, **Skills**, `AGENTS.md` rules, Lifecycle Hooks, custom ACP **Drivers**, and external **Connectors**—plugs cleanly into one unified model.

---

## 1. Domain Boundaries

Per [`GLOSSARY.md`](../../GLOSSARY.md), four distinct primitives prevent overlap:

| Primitive | Role | Shared Scope |
| --- | --- | --- |
| **Plugin** | Installable, versioned package/bundle contributing any mix of the primitives below. | Installed at app level; enabled globally or per **Bot**. |
| **MCP Server** | External tool/resource server (`stdio` or Streamable HTTP/SSE) passed into ACP **Sessions**. | Configured once at app level; per-**Bot** toggle overrides. |
| **Skill** | Reusable instruction & procedure folder (`SKILL.md` open standard + optional scripts/assets). | App/Plugin/Workspace/Bot layers; progressive disclosure. |
| **Connector** | External I/O bridge linking third-party platforms (Slack, Discord, Telegram, Email, GitHub) into **Channels** or **Routines**. | App-level daemon service bound to target **Channels**/**Routines**. |

---

## 2. Plugin Architecture (`packages/plugins`)

### 2.1 Declarative Manifest (`singularity-plugin.json`)

Every native **Plugin** ships a declarative manifest at its root:

```json
{
  "$schema": "https://singularity.local/schemas/plugin-v1.json",
  "id": "acme.github-workbench",
  "name": "GitHub Workbench",
  "version": "1.0.0",
  "description": "GitHub MCP tools, PR review skills, and webhook connector.",
  "secrets": [
    {
      "key": "GITHUB_TOKEN",
      "label": "GitHub Personal Access Token",
      "required": true,
      "description": "Scoped token for repo and PR access."
    }
  ],
  "contributes": {
    "mcpServers": [
      {
        "id": "github",
        "transport": "stdio",
        "command": "npx",
        "args": ["-y", "@modelcontextprotocol/server-github"],
        "env": {
          "GITHUB_PERSONAL_ACCESS_TOKEN": "${secret:GITHUB_TOKEN}"
        }
      }
    ],
    "skills": ["./skills/pr-review", "./skills/issue-triage"],
    "hooks": [
      {
        "event": "before_tool",
        "matcher": "github__merge_pull_request",
        "command": "./hooks/require-ci-green.mjs",
        "timeoutMs": 5000
      }
    ],
    "drivers": [],
    "connectors": [
      {
        "id": "github-events",
        "entry": "./connectors/github-connector.mjs",
        "configSchema": "./connectors/schema.json"
      }
    ]
  }
}
```

### 2.2 Compatibility Loader (`.agents/` & Claude-Style Plugin Bundles)

To let users adopt the wider agent ecosystem immediately without rewriting manifests, `packages/plugins` includes a compatibility adapter that recognizes:
- Standalone **Skill** folders containing `SKILL.md` (with YAML frontmatter `name` & `description`).
- `.agents/` or Claude-style plugin layouts (`plugin.json`, `.mcp.json`, `skills/`, `hooks/`, `AGENTS.md`).
- Standard MCP JSON snippets (`{ "mcpServers": { ... } }`) imported directly in Settings.

### 2.3 Install Sources & Lifecycle

1. **Local Directory** (dev mode / symlinked — watches for manifest & `SKILL.md` changes and hot-reloads cleanly).
2. **Git Repository URL** (shallow-cloned into `~/.singularity/plugins/<id>` pinned to a tag or commit SHA; explicit "Update" button rather than silent auto-execution of upstream code).
3. **JSON Catalog / Registry** (curated or user-added URL pointing to a JSON index of plugins and ACP drivers).

**Security Gate on Install**: Installing any **Plugin** that defines executable code (`mcpServers` commands, `hooks`, `connectors`, or `drivers`) displays a clear **Capability Review Card** listing exact commands, requested secrets, and hook points before activation.

---

## 3. MCP Server Management

### 3.1 Supported Transports
- **`stdio`**: Daemon validates command availability and passes the resolved server descriptor (with scoped secrets) into ACP `session/new` (`mcpServers`).
- **Streamable HTTP / SSE**: Supports remote or local HTTP MCP servers with Bearer/OAuth header injection from `SecretStore`.

### 3.2 App-Level Sharing & Per-Bot Filtering
- Users configure each **MCP Server** once at the app level (along with its credentials and connection health test).
- By default, enabled app-level **MCP Servers** are available to all **Bots**, while each **Bot**'s `mcpOverrides` map lets the user opt out noisy or unnecessary servers (keeping context windows clean and tool surfaces tight).
- Singularity's own built-in `singularity-harness` MCP server (handling `@botname` delegation, workspace browsing, and **Service** interactions) is injected automatically alongside user-configured servers.

### 3.3 Capability Negotiation Fallback
If a specific ACP **Driver** does not advertise HTTP MCP transport support (`supportsMcpHttp: false`), `packages/plugins` automatically wraps the HTTP MCP endpoint through a lightweight local `stdio`-to-HTTP MCP proxy shim so every **Bot** gets identical tool access across all **Drivers**.

---

## 4. Agent Skills (`SKILL.md`) & Rules (`AGENTS.md`)

### 4.1 Skill Discovery Order (Highest Precedence Wins)
1. **Bot-local Skills**: `~/Singularity/bots/<slug>/skills/*/SKILL.md`
2. **Workspace Skills**: `~/Singularity/shared/skills/*/SKILL.md`
3. **Plugin Skills**: contributed by enabled **Plugins**

### 4.2 Progressive Disclosure
To avoid bloating every **Session**'s context window:
- A short, identical Skill-usage section leads the system prompt, followed by the same kind of Routine and Service procedures, so every **Bot** shares that cache prefix. It tells the **Bot** that `/skill-name` means read and follow that `SKILL.md` before acting, and that descriptions are how to choose which skill applies.
- Only each enabled **Skill**'s `name`, short `description`, and resolved file path are injected into Layer 4 (Dynamic Context), after the prompt has already diverged per **Bot**.
- When a task matches a **Skill**, the **Bot** reads the full `SKILL.md` (and any companion `references/` or `scripts/`) on demand.

### 4.3 `AGENTS.md` & Rule Synchronization
- Optional `~/Singularity/AGENTS.md` (workspace rules) and `~/Singularity/bots/<slug>/AGENTS.md` (bot rules) are respected natively by ACP agents and indexed in Singularity's UI editor so users can edit rules in one place or directly in their editor of choice.

---

## 5. Lifecycle Hooks

Plugins and power users can attach deterministic **Lifecycle Hooks** to intercept or augment daemon events without relying on prompt compliance:

| Hook Event | Trigger Point | Allowed Actions |
| --- | --- | --- |
| `before_turn` | Before sending a prompt to an ACP **Session** | Inject context note, rewrite metadata, or block. May read **Attachment** metadata; cannot strip ACP `image` or `resource_link` blocks ([`09-attachments.md`](../09-attachments.md)) |
| `after_turn` | After a **Bot** completes a turn | Log metrics, trigger follow-up event, post-process |
| `before_tool` | When an ACP agent requests permission or calls a harness tool | Auto-approve, escalate to human **Approval**, or deny with reason |
| `after_tool` | After tool completion | Audit, redact, or notify |
| `on_message` | Whenever any **Actor** posts a message | Custom routing, indexing, or external sync. Payload includes **Attachment** metadata, not bytes |

| `on_approval_requested` | When an **Approval** enters the queue | Forward push alert (e.g., to Slack/mobile via Connector) |
| `on_routine_trigger` | When a **Routine** fires | Enrich or filter payload |

### Hook Execution Contract
- Each hook receives a JSON payload on `stdin` and returns a JSON decision (`{ "action": "allow" | "deny" | "escalate" | "modify", "reason"?: string, "patch"?: ... }`) on `stdout` within a strict timeout (default `5000ms`).
- Hooks run inside the daemon with deterministic error handling (configurable `failOpen` vs. `failClosed`, defaulting to `failClosed` on security/permission hooks and `failOpen` with warning banner on informational hooks).

---

## 6. Connectors (External Platform Bridges)

**Connectors** run as managed plugin adapters inside `apps/daemon` bridging external platforms into Singularity's canonical **Channel** and **Routine** model:

```ts
export interface ConnectorAdapter {
  readonly id: string;
  start(ctx: ConnectorRuntimeContext): Promise<void>;
  stop(): Promise<void>;
  sendOutboundMessage(channelBinding: ChannelBinding, msg: OutboundMessage): Promise<void>;
  sendApprovalCard?(target: ApprovalTarget, approval: ApprovalRequest): Promise<void>;
  healthCheck(): Promise<{ ok: boolean; detail?: string }>;
}
```

- **Inbound**: External messages/events arrive as typed **Actor** (`kind: 'connector'`) events mapped to a target **Channel** or **Routine**.
- **Outbound**: **Bot** replies posted to a bound **Channel** sync back to the external thread.
- **Future Multi-User Seam**: Connectors already carry external sender metadata on `ActorRef`, making multi-user attribution and per-sender **Approval** routing natural in future versions.

---

## 7. SecretStore (OS Keychain Credential Vault)

All sensitive credentials (MCP tokens, Webhook HMAC secrets, Connector OAuth tokens, optional Provider env keys) are managed through `SecretStore`:

```ts
export interface SecretStore {
  get(secretRef: string): Promise<string | null>;
  set(secretRef: string, value: string): Promise<void>;
  delete(secretRef: string): Promise<void>;
  has(secretRef: string): Promise<boolean>;
}
```

### Security Invariants
1. **Never in SQLite or Workspace Files**: The database and plugin configs store only opaque placeholders (`${secret:GITHUB_TOKEN}` or `secretRef` IDs).
2. **macOS Keychain Default**: v1 stores secrets under the macOS Keychain service namespace `dev.singularity.secrets.<workspaceId>`, with an AES-256-GCM encrypted file fallback adapter for headless Linux environments.
3. **Least-Privilege Scoped Injection**: When resolving `${secret:...}` for an **MCP Server**, **Connector**, or **Provider Profile**, the secret value is injected **exclusively** into that specific child process's `env` or HTTP header—never exported into a **Bot**'s general shell environment where another tool or prompt injection could dump `printenv`.
4. **Log Redaction**: The daemon registers all resolved secret values in an active redaction filter that masks accidental occurrences in stdout/stderr logs and UI tool drawers.
