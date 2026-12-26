> **Archived.** This spec is implemented. The code in `packages/*` and `apps/*` is the source of truth. Do not treat this file as current unless a task explicitly asks for it.

# Routines, Deterministic Services & Autonomy Governance

Singularity separates automation into two composable first-class primitives—**Routines** (triggers that execute deterministic checks or wake **Bots**) and **Services** (always-on supervised deterministic runtimes)—governed by per-**Bot** **Autonomy Policies** and a unified **Approval** Queue.

---

## 1. Routines (Cron, Webhook & Event Triggers)

A **Routine** turns recurring checks, external webhooks, and local events into repeatable, auditable runs—while allowing cheap deterministic pre-checks so polling never wastes provider subscriptions.

```ts
export interface Routine {
  id: string;
  workspaceId: string;
  name: string;
  enabled: boolean;
  trigger:
    | { kind: 'cron'; expression: string; timezone: string; overlapPolicy: 'skip' | 'queue' }
    | { kind: 'webhook'; slug: string; authMode: 'hmac-sha256' | 'bearer'; secretRef: string }
    | { kind: 'file_watch'; path: string; events: ('create' | 'modify' | 'delete')[]; debounceMs: number }
    | { kind: 'service_event'; serviceId: string; eventType: string };
  preCheck?: {
    runtime: 'node' | 'python' | 'shell';
    scriptPath: string;                // Relative to Workspace root
    timeoutMs: number;                 // Default 15_000
  };
  target:
    | { kind: 'bot'; botId: string; destination: { kind: 'channel' | 'direct_chat' | 'run_log'; id?: string }; promptTemplate: string; providerProfileId?: string }
    | { kind: 'service'; serviceId: string; endpoint: string; method: 'POST' | 'GET' };
  unattendedApprovalMode: 'pause_and_notify' | 'deny_on_timeout' | 'scoped_allowlist';
  approvalTimeoutMs?: number;
  createdAt: string;
  updatedAt: string;
}
```

### 1.1 Deterministic Pre-Check Escalation Pattern

```mermaid
flowchart LR
    Trigger["Trigger Fires\n(Cron / Webhook / Event)"] --> Pre{"Pre-Check\nScript Configured?"}
    Pre -- "No" --> Target["Execute Target\n(Wake Bot or Call Service)"]
    Pre -- "Yes" --> RunPre["Run Deterministic Script\n(stdin = trigger JSON)"]
    RunPre --> Dec{"stdout JSON:\n{ wake: boolean }"}
    Dec -- "wake: false" --> Skip["Record Run: skipped\n(0 LLM turns spent)"]
    Dec -- "wake: true" --> Target
```

- Example: A cron **Routine** runs every 5 minutes, executes a 20-line Python pre-check script querying RSS/GitHub/a local **Service**, and only returns `{ "wake": true, "payload": { "newItems": [...] } }` when something actually changed.
- Every execution (including `skipped` pre-checks) creates an auditable `RoutineRun` record with duration, exit code, stdout/stderr, and link to any resulting **Bot** message or **Session**.

### 1.2 Webhook Receiver & Optional Tunnel Ingress

To guarantee that external webhooks can never reach Singularity's internal control plane:
- **Dedicated Webhook Listener**: Webhooks are served on a **separate** localhost port (default `127.0.0.1:43020`, path `/hooks/:slug`) completely isolated from the daemon control plane API (`127.0.0.1:43010`).
- **Authentication**: Every webhook requires either an `X-Singularity-Signature` (HMAC-SHA256 using a `SecretStore`-backed secret) or `Authorization: Bearer <secret>` (with constant-time comparison and configurable provider presets for GitHub/Stripe HMAC header formats).
- **Localhost by Default + Pluggable Tunnel Ingress**: By default, webhooks accept local requests only. In **Settings → Webhook Ingress**, the user can optionally bind a local tunnel provider (**Cloudflare Tunnel** `cloudflared`, **Tailscale Funnel**, or **ngrok**) targeting **only** `127.0.0.1:43020`. Singularity manages the tunnel subprocess status and displays the exact public webhook URL per **Routine** with one-click copy and test-fire.

---

## 2. Deterministic Services (Always-On Local Runtimes)

**Services** allow you—and your **Bots**—to build and run persistent deterministic scripts or lightweight microservices (data collectors, local scrapers, sync workers, lightweight HTTP APIs, dashboard backends) continuously without consuming LLM turns.

### 2.1 Service Manifest (`~/Singularity/services/<slug>/service.json`)

```json
{
  "id": "rss-watcher",
  "name": "RSS Feed Watcher",
  "description": "Polls engineering blogs and exposes /items + emits new_item events.",
  "runtime": "node",
  "command": "tsx",
  "args": ["src/index.ts"],
  "autostart": true,
  "portMode": "auto",
  "healthCheck": {
    "kind": "http",
    "path": "/health",
    "intervalMs": 15000,
    "timeoutMs": 3000
  },
  "restartPolicy": {
    "maxRestarts": 5,
    "windowMs": 60000,
    "backoffBaseMs": 1000
  },
  "secrets": ["FEED_API_KEY"]
}
```

### 2.2 Daemon Process Supervisor

`apps/daemon` ships a built-in Process Supervisor managing all registered **Services**:

- **Supported Runtimes**: Node/TypeScript (`node`, `tsx`, `bun`), Python (`uv run`, local `.venv`), or any executable binary/shell script.
- **Dynamic Port Allocation**: When `portMode: "auto"`, the Supervisor assigns a stable localhost port from a reserved range (`43100–43999`), injects `PORT` and `SINGULARITY_SERVICE_EVENT_URL` into the process environment, and records it in the internal Service Registry.
- **Health Checks & Crash Protection**: Runs periodic HTTP/TCP/script health checks; auto-restarts on unexpected exit with exponential backoff, tripping into a `crashed` circuit-breaker state (with UI alert) if it exceeds `maxRestarts` within `windowMs`.
- **Log Capture & Streaming**: Captures `stdout` and `stderr` into a rotating file (`~/.singularity/logs/services/<slug>.log`, capped e.g. 10 MB per service) plus an in-memory ring buffer streamed live over WebSocket to the UI Inspector.
- **Service-to-Routine Events**: A running **Service** can POST structured JSON events to `SINGULARITY_SERVICE_EVENT_URL` (authenticated with an ephemeral per-process token) to trigger `service_event` **Routines**.

### 2.3 Bot-Authored Service Lifecycle

1. A **Bot** writes the service source code and `service.json` under `~/Singularity/services/<slug>/`. Writes under `shared/` and `services/` do not raise an **Approval**.
2. The **Bot** calls the `singularity-harness` MCP tool `propose_service({ slug, action: 'register' | 'update' | 'start' })`. This does not raise an **Approval**.
3. The Supervisor registers the **Service** and, when the action is `start`, starts it. Any **Bot** or **Routine** can then discover and invoke it deterministically via `list_services()` / `call_service(...)` or direct localhost HTTP.
4. `manage_service` (start, stop, restart, delete of an already registered **Service**) still raises an **Approval**.

---

## 3. Autonomy Policies & Unified Approval Queue

Because **Bots** act both interactively (in **Direct Chats** and **Channels**) and autonomously (via `@botname` chains and **Routines**), every sensitive action—whether from an ACP `session/request_permission` RPC or a `singularity-harness` tool—passes through one unified policy engine.

### 3.1 Per-Bot Autonomy Tiers

| Policy Mode | Auto-Approved Actions | Requires Human **Approval** |
| --- | --- | --- |
| `ask` | Read-only operations inside permitted **Workspace** paths. Writes under `shared/` and `services/`. `propose_service`. | Other file writes, shell commands, external MCP mutations, `manage_service`, sending external **Connector** messages. |
| `workspace_auto` *(recommended default)* | Reads/writes inside the **Bot**'s own home dir, `shared/`, and `services/`. `propose_service`. Read-only browsing of peer **Bot** homes, safe read-only MCP tools. | Shell commands outside allowlist, writes outside **Workspace**, destructive actions, `manage_service`, external writes. |
| `full_auto` | Everything except explicit deny rules (and `~/.singularity` / peer `private/` boundaries). | Only actions matching explicit deny/escalate rules or security Lifecycle Hooks. |

### 3.2 Scoped Allow/Deny Rules

Every **Bot**'s `AutonomyPolicy` supports fine-grained overrides:
- **Allowlists / Denylists** keyed by action category: `shell_prefix` (e.g., allow `git status`, `pnpm test`; deny `rm -rf`), `mcp_tool` (e.g., allow `github__list_issues`, ask on `github__merge_pull_request`), `path_glob`, or `service_action`.
- **One-Click Rule Creation**: Every **Approval** card offers:
  - **Approve Once**
  - **Approve Always (for this Bot)** → appends a scoped allow rule automatically
  - **Deny** (with optional short guidance message fed back to the **Bot**)

### 3.3 Unified Approval Queue & Unattended Behavior

- **Interactive Runs**: Pending **Approvals** render inline right inside the active **Direct Chat**, **Channel**, or **Thread** as crisp Action Cards *and* mirror into the global **Approvals Inbox** in the Left Rail (with unread badge count).
- **Code Sessions**: A **Code Session** has its own **Autonomy Policy** (`code_default` or `code_loose`). The **Bot** policy only governs launching and steering. Postures and the **Worktree** boundary are in [`07-code-sessions.md`](./07-code-sessions.md#5-autonomy-policy). Spawn grants are Phase 7 in [`08-orchestration.md`](./08-orchestration.md). **Approvals** from a **Code Session** use this same inbox and also render in that session.
- **Unattended Routine / Background Runs**:
  - `pause_and_notify` *(default)*: The ACP session pauses cleanly on `session/request_permission`, fires a macOS desktop notification (and optional **Connector** alert via `on_approval_requested` hook), and waits in the **Approvals Inbox**.
  - `deny_on_timeout`: If unanswered after `approvalTimeoutMs`, denies gracefully so the **Bot** can finish and report what it couldn't run.
  - `scoped_allowlist`: Allows a specific **Routine** to carry a narrow temporary allowlist (e.g., only `service:rss-watcher` and `write:shared/digests/*`) without elevating the **Bot** globally.
