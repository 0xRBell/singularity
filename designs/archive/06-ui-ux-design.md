> **Archived.** This spec is implemented. The code in `packages/*` and `apps/*` is the source of truth. Current UI craft lives in [`../ui-principles.md`](../ui-principles.md). Do not treat this file as current unless a task explicitly asks for it.

# Desktop UI/UX Design (Electron + Svelte 5 + daisyUI v5)

Singularity's desktop client (`apps/desktop`) is designed to feel like a calm, sleek, native macOS workbench—combining obsidian dark / alabaster light surfaces, floating rounded chrome with crisp `1px` hairlines, a restrained cobalt blue focal accent, and an atmospheric deep-cobalt radial ambient glow—explicitly rejecting heavy double headers, boxy wireframes, and loud neon AI-wrapper clutter.

---

## 1. Frontend Tech Stack & Svelte 5 Standards

| Layer | Choice | Notes |
| --- | --- | --- |
| **Desktop Shell** | `electron-vite` (Electron) | Strict security: `contextIsolation: true`, `nodeIntegration: false`, typed preload bridge |
| **UI Framework** | **Svelte 5** (Runes mode) | Pure runes (`$state`, `$derived`, `$effect`, `$props`) + Snippets (`{@render}`); zero Svelte 4 legacy syntax |
| **Component System** | **daisyUI v5** (Tailwind CSS v4 plugin) + optional headless `bits-ui` later | Semantic daisyUI theme tokens (`singularity-dark`, `singularity-light`), soft pill buttons/badges/inputs, plus lightweight local Svelte 5 wrappers in `src/renderer/src/lib/components/ui/` |
| **Embedded PTY** | `xterm.js` (minimal theme) | Used strictly inside onboarding/provider login drawers and Service terminal inspection |
| **Markdown & Diffs** | Safe deterministic Markdown + Shiki/unified diff renderer | Clean monospace code & diff drawers matching light/dark surface tokens |
| **Icons** | `@lucide/svelte` (1.5px stroke) | Crisp, consistent iconography for navigation and Bot avatars |

### Vendored Svelte 5 Reference (`llms.txt`)
During Phase 0 scaffolding, fetch and commit Svelte 5's official LLM documentation from `https://svelte.dev/docs/svelte/llms.txt` to:

```text
.agents/references/svelte-5-llms.txt
```

This is an optional on-demand reference for Svelte 5 runes and snippet syntax. It is not required reading on every task.

---

## 2. Visual System & Craft Rules

### Explicit Anti-Patterns (Never Ship These)
- No rainbow/purple-cyan neon gradients, animated aurora orbs, or sparkle-emoji chrome (one subtle, static deep-cobalt radial ambient wash behind the canvas focal point is intentional).
- No heavy full-width stacked top chrome bars or double headers squeezing the canvas.
- No cramped iMessage chat bubbles for long technical assistant outputs, and no stacked pill-badge clutter repeated on every Bot reply.
- No unrequested modal popups or giant decorative empty-state illustrations.

### Surface Hierarchy, Radii & Color System (daisyUI v5 Themes)
Built on custom daisyUI v5 themes (`singularity-dark` default + `singularity-light`) using high-craft obsidian/charcoal (dark) and alabaster/white (light) surfaces, ultra-subtle `1px` hairline borders (`base-content/8` in dark, `base-content/7` in light), generous rounded floating panes (`rounded-2xl` / `--radius-box: 1rem`, `--radius-field: 0.75rem`, `--radius-selector: 9999px`), and a crisp **cobalt blue** `--color-primary` pop of color:

| Token Role | `singularity-light` Intent | `singularity-dark` Intent |
| --- | --- | --- |
| `bg-base-100` (Canvas background) | Crisp alabaster (`oklch(98.4% 0.003 260)`) | Deep obsidian (`oklch(11.8% 0.005 260)`) |
| `bg-base-200` (Floating Left Rail / Composer / Floating Inspector) | Pure elevated white (`oklch(100% 0 0)`) with whisper-light shadow & hairline | Elevated matte charcoal (`oklch(15.6% 0.006 260)`) with `1px` hairline |
| `bg-base-300` (Active pills / Hover fills / Nested chips) | Cool whisper tint (`oklch(94.5% 0.006 260)`) | Soft charcoal lift (`oklch(21.5% 0.008 260)`) |
| `text-base-content` / muted opacity scales | High-contrast ink (`base-content`, `/70`, `/45`) | Crisp off-white (`base-content`, `/70`, `/45`) |
| `primary` & Semantic Accents | Vibrant cobalt blue (`oklch(54% 0.215 262)`) for send actions, active indicator dots, and subtle focal highlights; emerald (`success`), amber (`warning`), rose (`error`) | Luminous cobalt blue (`oklch(60% 0.21 262)`) with matching restrained semantic states |

### Ambient Radial Glow
- **Hero / Empty Conversations & Onboarding**: A single static, deeply restrained radial cobalt wash (`radial-gradient` softly blending cobalt blue into the canvas at low opacity) centered behind the greeting and floating composer.
- **Active Reading & Workbench Views**: Softly dimmed (~20–30% intensity) so long technical prose, diffs, and tables remain effortlessly legible while retaining atmospheric depth.

### Typography & Motion
- **UI & Prose**: `-apple-system` SF Pro / Inter with disciplined hierarchy (`13px` sidebar/meta, `14px` body prose, light/regular `28px` tracking-tight hero greetings on empty views).
- **Code, Diffs, Logs, Ports & Timestamps**: JetBrains Mono / SF Mono with `font-variant-numeric: tabular-nums` so streaming logs, cron times, and status tables never jitter.
- **Motion**: Fast, purposeful transitions (`120ms–160ms ease-out`) for drawer toggles and focus rings—no bouncy springs or idle animations except a subtle 6px breathing pulse on actively thinking **Bots**.

### Native macOS Shell Details
- Hidden-inset titlebar (`titleBarStyle: 'hiddenInset'`) with **no full-width top bar**. macOS traffic lights (`trafficLightPosition: { x: 22, y: 22 }`) sit seamlessly inside the top-left corner of the floating Left Rail; when the rail is collapsed, a compact floating reopen + search pill sits cleanly beside the traffic lights, and the top edge of the canvas acts as an invisible drag region.
- **Menu Bar Tray Icon**: Displays a tiny indicator dot when an **Approval** is waiting or a **Service** crashed; menu exposes *Open Singularity*, *Pending Approvals (N)*, *Active Services*, *Stop All Bots*, and *Quit*.

---

## 3. Spatial Architecture — Floating Streamlined Workbench

```text
┌───────────────────────────────────────────────────────────────────────────────────┐
│ ┌────────────────────┐                                            [■ Stop] [≡ ◫] │
│ │ ● ● ●              │                                                            │
│ │ ✦ Singularity  🔍◧ │                (Subtle cobalt radial glow)                 │
│ │ ────────────────── │                                                            │
│ │  Approvals     (2) │                    Welcome back — @bot                     │
│ │  Routines          │                                                            │
│ │  Services      (2) │       ┌────────────────────────────────────────────┐       │
│ │  ··· More        ▸ │       │ Ask @bot anything...                       │       │
│ │                    │       │                                            │       │
│ │  CHANNELS        + │       │  /                    ● ModelName     [↑]  │       │
│ │   # launch         │       └────────────────────────────────────────────┘       │
│ │   # engineering    │                                                            │
│ │                    │          ▸ Summarize what you can help with                │
│ │  BOTS            + │          ▸ Inspect our Workspace files                     │
│ │   ● Researcher     │                                                            │
│ │   ● Writer         │                                                            │
│ │   ● Builder        │       (Right Inspector is collapsed by default;            │
│ │                    │        opens on demand as a matching floating card)        │
│ │ ────────────────── │                                                            │
│ │ ● Workspace   ⚙ ☀ │                                                            │
│ └────────────────────┘                                                            │
└───────────────────────────────────────────────────────────────────────────────────┘
```

### Keyboard-First Ergonomics
- `Cmd+K` — Global Command Palette (FTS5 message search, including **Attachment** filenames, jump to **Bot** / **Channel** / **Project** / **Code Session** / **Routine** / **Service** / File, trigger actions like *"New Bot"*, *"Switch Provider"*). The **Bots** / **Code** rail switch, Code canvas, nested children, **Brief** editor, and split **Approval** are implemented; treat the desktop Code surface in `apps/desktop` as authoritative.
- `Cmd+B` — Toggle Floating Left Rail.
- `Cmd+\` — Toggle Floating Right Inspector (closed by default).
- `Cmd+Shift+.` — **Stop All** kill switch.
- `Cmd+1..9` — Quick-jump across pinned **Channels**, **Direct Chats**, and **Approvals Inbox**.

---

## 4. Key Views & Interaction Flows

### 4.1 Conversation Canvas (Direct Chats, Channels & Threads)
- **Centered Empty-State Hero**: Empty **Direct Chats** and **Channels** render zero top header chrome, centering the Bot/Channel greeting, the sleek floating composer over the ambient cobalt glow, and 2–3 understated context-aware starter prompts underneath (clicking a starter pre-fills and focuses the composer without auto-sending). Once messages exist, the layout smoothly anchors the composer to the bottom with a whisper-quiet top context title (`#channel` or `Bot Name`, clickable to open Details in the Inspector).
- **Editorial Timeline**: User messages sit in soft, borderless elevated `rounded-2xl` tonal bubbles, while **Bot** replies render as airy, unboxed full-width prose with quiet inline muted metadata (`Bot Name · Model · 10:14`) rather than stacked pill badges on every message. Secondary actions (`Copy`, `Reply in Thread`) appear cleanly on hover (remaining visible when a Thread exists). When chat **Attachments** ship, image files render as inline previews and text files and PDFs render as compact chips. That work is not yet implemented. Spec: [`09-attachments.md`](../09-attachments.md).
- **Session Handoff Marker**: Whenever a turn switches **Provider Profiles** mid-conversation, a subtle hairline divider with a soft pill reads `Handoff → Claude Work` so interleaving is always transparent without clutter.
- **Collapsible Execution Drawers**: Tool calls, reasoning traces, ACP plan checklists, and file diffs collapse cleanly into a single scannable hairline-bordered pill (`▸ 4 tool calls · 2 file diffs`) that expands on click into soft `rounded-2xl` cards with structured inputs/outputs and unified diffs.
- **Direct Chat Inline Delegation Cards**: When `@Architect` delegates to `@Researcher` inside a 1:1 **Direct Chat**, a clean nested surface card displays `@Researcher`'s live status, collapsible tool trace, and returned answer right inside the timeline.
- **Sleek Floating Composer**:
  - Elevated `rounded-2xl` surface (`bg-base-200`, `1px` hairline border, soft ambient shadow, cobalt `focus-within` ring) with zero keyboard-hint clutter.
  - Minimal `/` (Skills) and `@` (Mentions in Channels) quick triggers on the left; compact `● ModelName` picker pill (subtle cobalt dot + model name + reasoning tag) right beside the circular cobalt **Send** button on the right, plus `Steer` / `Stop` controls only while a turn is active.
  - `@` opens instant **Bot** autocomplete; `/` opens enabled **Skills** autocomplete.
  - **Attachments** enter by picker, drag-and-drop, or paste. Staged files appear as a removable thumbnail/chip row above the textarea. Send stays blocked while any chip is still uploading or failed.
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
    │       ├── ui/             # daisyUI v5 Svelte 5 wrappers (Button, Badge)
    │       ├── chat/           # DirectChatView, TimelineEntry, MarkdownContent, ToolDrawer
    │       ├── workbench/      # LeftRail, RightInspector, CommandPalette, FileBrowser
    │       ├── automation/     # RoutineEditor, ServiceLogs, TunnelConfig
    │       └── onboarding/     # 3-step setup wizard + EmbeddedTerminal
    └── App.svelte
```

- **Single Source of Truth**: Every `.svelte.ts` store hydrates from the daemon REST API on mount and applies real-time `WsEventEnvelope` patches using `$state` maps/arrays and `$derived` selectors (e.g., `$derived` pending approval counts, `$derived` active streaming bubbles per conversation).
- **Zero Business Logic in Renderer**: All orchestration, `@botname` parsing, policy checks, and ACP lifecycle stay strictly in `apps/daemon`; the Svelte 5 client is a fast, reactive projection of daemon state.
