# Desktop UI/UX Design (Electron + Svelte 5 + shadcn-svelte)

Singularity's desktop client (`apps/desktop`) is designed to feel like a refined, native macOS engineering workbench—inspired by the calm precision of Linear, Raycast, and thoughtful Slack ergonomics—explicitly rejecting generic "AI wrapper" visual slop.

---

## 1. Frontend Tech Stack & Svelte 5 Standards

| Layer | Choice | Notes |
| --- | --- | --- |
| **Desktop Shell** | `electron-vite` (Electron) | Strict security: `contextIsolation: true`, `nodeIntegration: false`, typed preload bridge |
| **UI Framework** | **Svelte 5** (Runes mode) | Pure runes (`$state`, `$derived`, `$effect`, `$props`) + Snippets (`{@render}`); zero Svelte 4 legacy syntax |
| **Component System** | `shadcn-svelte` (Svelte 5 / `bits-ui`) + Tailwind CSS | Open-code local components in `src/renderer/src/lib/components/ui/` |
| **Embedded PTY** | `xterm.js` (minimal theme) | Used strictly inside onboarding/provider login drawers and Service terminal inspection |
| **Markdown & Diffs** | Shiki (syntax highlighting) + unified diff renderer | Clean monospace code & diff drawers matching light/dark surface tokens |
| **Icons** | `lucide-svelte` (1.5px stroke) | Crisp, consistent iconography for navigation and Bot avatars |

### Vendored Svelte 5 Reference (`llms.txt`)
During Phase 0 scaffolding, fetch and commit Svelte 5's official LLM documentation from `https://svelte.dev/docs/svelte/llms.txt` to:

```text
.agents/references/svelte-5-llms.txt
```

This ensures every human and coding agent working on `apps/desktop` has offline ground truth for Svelte 5 runes, snippet syntax, and `shadcn-svelte` v1 idioms.

---

## 2. Visual System & "Anti-AI-Slop" Craft Rules

### Explicit Anti-Patterns (Never Ship These)
- No purple/cyan/indigo neon gradients, glowing orbs, animated aurora backgrounds, or sparkle-emoji chrome.
- No fake heavy glassmorphism blurs over busy content.
- No cramped rounded iMessage chat bubbles for long technical outputs.
- No unrequested modal popups or giant decorative empty-state illustrations.

### Surface Hierarchy & Color System
Built strictly on restrained neutral tokens (mapped to `shadcn-svelte` CSS variables) supporting crisp **Light** and **Dark** themes synchronized to macOS appearance:

| Token Role | Light Mode Intent | Dark Mode Intent |
| --- | --- | --- |
| `--surface-chrome` (Left Rail / Titlebar) | `#F7F7F8` cool off-white | `#111113` deep charcoal |
| `--surface-canvas` (Center Stream) | `#FFFFFF` pure paper | `#161618` quiet slate |
| `--surface-elevated` (Cards / Drawers / Popovers) | `#FAFAFB` / `#FFFFFF` | `#1C1C1F` |
| `--border-hairline` | `1px solid rgba(0,0,0,0.08)` | `1px solid rgba(255,255,255,0.08)` |
| `--text-primary` / `--text-muted` | High-contrast ink `#141416` / `#66666E` | Crisp `#EDEDEF` / `#8A8A94` |
| **Semantic Status Accents** *(used sparingly)* | Emerald (healthy/running), Amber (pending **Approval** / needs login), Rose (failed / **Stop All**), Slate-Blue (focus ring / active selection) | Same restrained semantic palette adjusted for dark contrast |

### Typography & Motion
- **UI & Prose**: Inter / Geist Sans (or `-apple-system` SF Pro on macOS) with disciplined hierarchy (`13px` sidebar/meta, `14px` body prose, tight tracking on headers).
- **Code, Diffs, Logs, Ports & Timestamps**: JetBrains Mono / SF Mono with `font-variant-numeric: tabular-nums` so streaming logs, cron times, and status tables never jitter.
- **Motion**: Fast, purposeful transitions (`120ms–160ms ease-out`) for drawer toggles and focus rings—no bouncy springs or idle animations except a subtle 6px breathing pulse on actively thinking **Bots**.

### Native macOS Shell Details
- Hidden-inset titlebar (`titleBarStyle: 'hiddenInset'`) with clean drag region and proper spacing around macOS traffic lights.
- **Menu Bar Tray Icon**: Displays a tiny indicator dot when an **Approval** is waiting or a **Service** crashed; menu exposes *Open Singularity*, *Pending Approvals (N)*, *Active Services*, *Stop All Bots*, and *Quit*.

---

## 3. Spatial Architecture — 3-Zone Desktop Workbench

```text
┌───────────────────────────────────────────────────────────────────────────────────┐
│ ● ● ●   Singularity   [ ⌘K Jump / Search... ]      [● 2 Services] [■ Stop All]    │
├────────────────────┬─────────────────────────────────────────┬────────────────────┤
│ LEFT RAIL (240px)  │ CENTER CANVAS (flex-1, max-w editorial) │ RIGHT INSPECTOR    │
│                    │                                         │ (340px, toggleable)│
│  Inbox & Approvals │  # launch · 3 Bots            [Files]   │                    │
│   └ Pending    (2) │ ─────────────────────────────────────── │  Thread / Files /  │
│                    │                                         │  Live Service Logs │
│  CHANNELS        + │  [You] 10:14                            │                    │
│   # launch         │  @researcher pull competitor pricing    │  📁 ~/Singularity  │
│   # engineering    │  and hand off summary to @writer        │   ├─ shared/       │
│                    │                                         │   ├─ bots/         │
│  BOTS (Direct)   + │  [R] @researcher · Antigravity   10:14  │   │  ├─ researcher/│
│   ● Researcher     │  ▸ 3 tool calls · 1 file written        │   │  │  🔒 private/│
│   ● Writer         │  Found 4 pricing tiers. Saved table to  │   │  └─ writer/    │
│   ● Builder        │  shared/pricing.md. @writer ready for   │   └─ services/     │
│                    │  the launch announcement draft.         │                    │
│  ───────────────── │                                         │                    │
│  Routines          │  [W] @writer · Claude Work       10:15  │                    │
│  Services      (2) │  ┌───────────────────────────────────┐  │                    │
│  Workspace Files   │  │ ⚠ Approval Required · Write File  │  │                    │
│  Plugins & MCP     │  │ Write shared/launch-post.md       │  │                    │
│  Providers         │  │ [Approve Once] [Always] [Deny]    │  │                    │
│  Settings          │  └───────────────────────────────────┘  │                    │
│                    │                                         │                    │
│                    │ ─────────────────────────────────────── │                    │
│                    │  Message #launch (@ to mention)...      │                    │
│                    │  [⚡ Claude Work ▾] [📎]        [Send ⏎] │                    │
└────────────────────┴─────────────────────────────────────────┴────────────────────┘
```

### Keyboard-First Ergonomics
- `Cmd+K` — Global Command Palette (FTS5 message search, jump to **Bot** / **Channel** / **Routine** / **Service** / File, trigger actions like *"New Bot"*, *"Switch Provider"*).
- `Cmd+B` — Toggle Left Rail.
- `Cmd+\` — Toggle Right Inspector.
- `Cmd+Shift+.` — **Stop All** kill switch.
- `Cmd+1..9` — Quick-jump across pinned **Channels**, **Direct Chats**, and **Approvals Inbox**.

---

## 4. Key Views & Interaction Flows

### 4.1 Conversation Canvas (Direct Chats, Channels & Threads)
- **Editorial Timeline**: Full-width structured entries (Avatar + `@handle` + subtle muted **Provider Profile** pill + timestamp), avoiding cramped chat bubbles so tables, markdown, and code diffs breathe naturally.
- **Session Handoff Marker**: Whenever a turn switches **Provider Profiles** mid-conversation, a subtle hairline divider reads `Handoff → Claude Work (context synced)` so interleaving is always transparent without clutter.
- **Collapsible Execution Drawers**: Tool calls, reasoning traces, ACP plan checklists, and file diffs collapse cleanly into a single scannable summary bar (`▸ 4 tool calls · 2 files edited · 3.2s`) that expands on click into structured inputs/outputs and Shiki unified diffs.
- **Direct Chat Inline Delegation Cards**: When `@Architect` delegates to `@Researcher` inside a 1:1 **Direct Chat**, a clean nested surface card displays `@Researcher`'s live status, collapsible tool trace, and returned answer right inside the timeline.
- **Smart Composer**:
  - `@` opens instant **Bot** autocomplete (showing avatar, role, and active **Provider Profile**).
  - `/` opens enabled **Skills** autocomplete.
  - Compact **Provider Profile switcher pill** right inside the composer lets you override the provider for the next turn (triggering automatic **Session Handoff**).
  - If the target **Bot** is mid-turn, a slim bar above the composer shows queued messages with **Send Queued** and **Steer / Interrupt** buttons.
- **Interrupted & Loop-Guard Banners**:
  - Crashed turn → inline banner with **Resume** and **Retry Turn**.
  - Autonomous hop budget reached → inline banner showing which **Bot** wants to ping whom, with **Continue (+6 hops)** and **Stop**.

### 4.2 Unified Approvals Inbox
- Dedicated view (plus inline Action Cards in chat) showing every pending **Approval** across interactive turns, background **Routines**, and **Bot**-authored **Services**.
- Each card clearly presents: requesting **Bot**, origin (**Channel** / **Routine** / **Service**), exact command or file diff / `service.json` manifest, and `Approve Once`, `Approve Always` (creates scoped policy rule), and `Deny` (with optional note).
- Supports fast keyboard triage (`J`/`K` navigate, `A` approve once, `D` deny).

### 4.3 Routines & Services Workbench
- **Routines View**:
  - Clean table + right-hand detail editor: trigger type badge (`Cron`, `Webhook`, `File Watch`, `Service Event`), human-readable schedule (e.g., *"Every 15 min"*), pre-check script indicator, target **Bot** or **Service**, enable toggle, and **Run Now** button.
  - Webhook editor displays localhost URL, active tunnel URL (if configured), auth mode/secret ref, and a built-in **Test Payload** sender.
  - Run history timeline clearly distinguishes `succeeded`, `skipped (pre-check)`, `waiting_approval`, and `failed` runs, linking directly to any **Bot** output message.
- **Services View**:
  - Live list of supervised **Services** with status dot (`running`, `stopped`, `crashed`), runtime pill (`Node`, `Python`, `Shell`), assigned `localhost:<port>`, `autostart` toggle, and **Start / Stop / Restart** controls.
  - Clicking a **Service** opens a crisp monospace live log viewer (streaming via WebSocket) alongside its `service.json` manifest and quick-open in editor.

### 4.4 Workspace Files Inspector
- Tree view rooted at `~/Singularity/` with clear visual boundaries:
  - `shared/` (team badge)
  - `bots/<slug>/` (with subtle lock indicator on `private/` clarifying *"Visible to you & owning Bot only; blocked for peer Bots"*)
  - `services/<slug>/`
- Clicking any markdown, JSON, or code file opens a clean read/edit preview in the Inspector, with a quick **"Reveal in Finder"** / **"Open in Editor"** button.

### 4.5 Plugins, MCP Servers, Skills & Providers
- **Providers**: Manage **Provider Profiles** across **Drivers**, view live capability chips (`systemPrompt`, `loadSession`, `MCP`), run **Test Connection**, or re-authenticate in the embedded PTY drawer.
- **Plugins & MCP**: Install from local folder, Git URL, or catalog URL; inspect the **Capability Review Card** before enabling; manage app-level **MCP Servers** with live health probes and a clean per-**Bot** enable/disable matrix; manage Keychain secrets via masked inputs (`SecretStore`).
- **Skills & Prompt Settings**: Inspect discovered `SKILL.md` packages by precedence layer (`Bot` → `Workspace` → `Plugin`), edit the global **App Base Prompt**, and toggle global or per-**Bot** OS sandboxing (`ExecutionIsolator`).

### 4.6 First-Run Onboarding Flow
- Full-window centered single-card stepper (max-width `580px`, calm neutral canvas, subtle step indicator `1 / 3`):
  1. **Workspace**: Confirm `~/Singularity` (or pick folder) + optional *"Start daemon at login"* toggle.
  2. **Connect Providers**: Live CLI scan list (`agy`, `claude`, `codex`, `opencode`, `+ Custom`), inline login via OAuth or slide-down `xterm.js` PTY terminal, and green **Verified** handshake check.
  3. **First Bot**: Name, `@handle`, Lucide icon/emoji picker, instructions, default **Provider Profile**, and **Autonomy Policy** (or one-click starter template) → **Launch Workbench**.

---

## 5. Svelte 5 Reactive State Architecture

To keep the UI snappy and decoupled from Electron internals:

```text
apps/desktop/src/
├── main/                       # Electron main process, tray, daemon spawner, IPC
├── preload/                    # Minimal typed contextBridge exposing daemon URL + token + native dialogs
└── renderer/src/
    ├── lib/
    │   ├── api/                # Typed fetch + WebSocket client (using packages/contracts)
    │   ├── stores/             # Svelte 5 rune stores (*.svelte.ts)
    │   │   ├── workspace.svelte.ts
    │   │   ├── conversations.svelte.ts
    │   │   ├── approvals.svelte.ts
    │   │   ├── routines.svelte.ts
    │   │   ├── services.svelte.ts
    │   │   └── ui.svelte.ts    # Active pane, inspector mode, Cmd+K palette
    │   └── components/
    │       ├── ui/             # shadcn-svelte primitives
    │       ├── chat/           # Timeline, Composer, ToolDrawer, ApprovalCard, DelegationCard
    │       ├── workbench/      # LeftRail, RightInspector, CommandPalette, FileBrowser
    │       ├── automation/     # RoutineEditor, ServiceLogs, TunnelConfig
    │       └── onboarding/     # 3-step setup wizard + EmbeddedTerminal
    └── App.svelte
```

- **Single Source of Truth**: Every `.svelte.ts` store hydrates from the daemon REST API on mount and applies real-time `WsEventEnvelope` patches using `$state` maps/arrays and `$derived` selectors (e.g., `$derived` pending approval counts, `$derived` active streaming bubbles per conversation).
- **Zero Business Logic in Renderer**: All orchestration, `@botname` parsing, policy checks, and ACP lifecycle stay strictly in `apps/daemon`; the Svelte 5 client is a fast, reactive projection of daemon state.
