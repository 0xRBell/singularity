# Automated Browser Inspection (`singularity-browser`)

**One-liner:** `packages/browser` owns the transport-agnostic CDP automation engine and `--remote-debugging-pipe` Chromium launcher; `apps/daemon` owns browser session lifecycle, URL/autonomy governance, screenshot artifacts, and the built-in `singularity-browser` **MCP Server**; the web renderer (`apps/desktop/src/renderer`) owns inline screenshot previews and browser settings. Zero Electron main-process involvement.
**Status:** Ready
**Depends on:** None (builds on existing internal HTTP MCP servers, `ApprovalGate`, `ImageProcessor`, and daemon HTTP/WS routes).
**References:** [`GLOSSARY.md`](../GLOSSARY.md), [`ADR-0001`](../docs/adr/0001-decoupled-local-daemon.md), [`ADR-0003`](../docs/adr/0003-swappable-storage-and-filesystem-boundary.md), [`ADR-0007`](../docs/adr/0007-attachments-live-on-the-workspace-filesystem.md), [`ADR-0019`](../docs/adr/0019-daemon-cdp-headless-browser.md), [`designs/ui-principles.md`](./ui-principles.md).

---

## 1. Non-Goals & Scope Fence

- **Do NOT** add any browser-hosting code or Electron `BrowserWindow` debugger bridges to `apps/desktop/src/main` (Electron stays a thin shell; browser inspection must work identically when Singularity is served directly as a web app or run headlessly via `launchd`).
- **Do NOT** implement live streaming preview / human takeover UI in Phase 1 (leave the CDP session + `BrowserHostBackend` seam so Phase 2 can stream `Page.startScreencast` frames over WebSocket to any web browser).
- **Do NOT** implement an automatic Chromium binary downloader in Phase 1 (leave `BrowserExecutableResolver` as a clean interface so a future one-click managed Chromium installer plugs in without changing `BrowserManager` or MCP tools).
- **Do NOT** implement persistent / named cookie profiles or credential injection into browser pages (all sessions use ephemeral CDP `BrowserContext`s disposed on close).
- **Do NOT** add `playwright`, `playwright-core`, `puppeteer`, or any bundled Chromium binary to `package.json`.
- **Do NOT** launch Chromium with `--remote-debugging-port` (TCP); use `--remote-debugging-pipe` (FDs 3/4) exclusively.
- **Do NOT** add Electron imports to `apps/daemon` or `packages/*`, or SQLite queries outside `packages/storage`.
- **Do NOT** add new values to `ApprovalCategorySchema` (`mcp_tool` already covers browser navigation approvals) or store raw base64 screenshot blobs inside SQLite `messages.blocks`.

---

## 2. Invariants & Security Boundaries

1. **100% Electron-free & service-standalone (ADR-0001, ADR-0019):** `packages/browser` and `apps/daemon` have zero Electron imports and zero runtime dependency on `apps/desktop`. Browser inspection works identically from Electron, a regular web browser, CLI, and unattended **Routines**.
2. **Zero exposed TCP debug ports:** `PipeCdpBrowserHost` spawns Chromium with `--headless=new --remote-debugging-pipe` and communicates exclusively over inherited anonymous pipes (FD 3 write, FD 4 read, `\0`-delimited JSON-RPC). Sandboxed **Agents** and local processes cannot attach to CDP over localhost.
3. **Never touch the user's personal browser profile:** Every spawned Chromium process uses a fresh ephemeral `--user-data-dir` under `os.tmpdir()` (`singularity-chromium-<random>`), deleted recursively on process exit and on daemon shutdown.
4. **Strict per-owner session isolation:**
   - Each **Agent** (`codeSessionId`) or **Bot** conversation (`botId:conversationId`) runs inside its own CDP `BrowserContext` (`Target.createBrowserContext({ disposeOnDetach: true })`), giving completely isolated cookies, `localStorage`, `IndexedDB`, and HTTP cache. Parallel child **Agents** never share tabs or browser state.
   - Closing a session calls `Target.disposeBrowserContext` to destroy all its targets and wipe ephemeral storage immediately.
5. **No OS popups, downloads, rogue windows, or modal hangs:**
   - `Browser.setDownloadBehavior({ behavior: 'deny', browserContextId })` blocks all file downloads.
   - `Browser.resetPermissions({ browserContextId })` keeps camera, microphone, geolocation, notifications, and clipboard-read denied.
   - CDP `Page.javascriptDialogOpening` events are captured into the session `dialogs` ring buffer and automatically dismissed (`Page.handleJavaScriptDialog({ accept: false })`) so `alert`/`confirm`/`prompt` never block a tool call.
   - Unrequested popup targets created via `window.open` / `target="_blank"` are either attached as managed tabs within the session tab cap (subject to the same URL guard) or closed immediately if the cap is exceeded or URL is blocked.
6. **URL & control-plane guard (enforced pre-navigation AND on redirects):**
   - Only `http:` and `https:` schemes are permitted. `file:`, `chrome:`, `devtools:`, `javascript:`, `data:`, and `about:` (except initial blank target creation) are rejected.
   - Direct navigation or redirect to Singularity's own live daemon host+port (`127.0.0.1:<daemonPort>`, `localhost:<daemonPort>`, `[::1]:<daemonPort>`) is unconditionally refused with `URL_BLOCKED_CONTROL_PLANE`. Other loopback ports (e.g., `127.0.0.1:5173`, `localhost:3000`) are permitted.
   - Every tab enables CDP `Fetch.enable({ patterns: [{ requestStage: 'Request', resourceType: 'Document' }] })` so server redirects (`301`/`302`), `<meta http-equiv="refresh">`, and JS `window.location` navigations are intercepted BEFORE leaving Chromium and failed with `BlockedByClient` if they violate the URL or origin approval policy.
7. **Autonomy Policy & Approval enforcement:**
   - Built-in `singularity-browser` enforces its own fine-grained `ApprovalGate` checks inside the daemon and auto-allows at the ACP transport layer (matching `singularity-code-git` and `singularity-harness` to avoid double-prompting).
   - **Loopback origins** (`localhost`, `127.0.0.1`, `[::1]`, excluding the live daemon port): auto-allowed in **Bot** `workspace_auto` / `full_auto` and **Agent** `code_default` / `code_loose`. In **Bot** `ask` mode, the first navigation to a loopback origin requests an `mcp_tool` **Approval** (domain-scoped Approve Always via `PolicyRule` `category: 'mcp_tool'`, `pattern: 'singularity-browser:origin:<origin>'`).
   - **External origins** (non-loopback `http:` / `https:`): auto-allowed in **Bot** `full_auto` and **Agent** `code_loose` (or when matched by an explicit `allow` `PolicyRule` for that origin); requires an `mcp_tool` **Approval** in **Bot** `ask` / `workspace_auto` and **Agent** `code_default`. Explicit `deny` rules always refuse.
8. **Resource caps & process hygiene:**
   - Chromium is launched **lazily** on the first browser tool call (zero idle RAM when browser inspection is unused).
   - Hard limits: max **6** concurrent browser sessions globally per daemon, max **4** tabs per session, idle session TTL **10 minutes** (reaped every 60 s), and immediate teardown when the owning **Agent** stops/archives/deletes or **Bot** session closes.
   - When active sessions drop to `0` for **2 minutes**, the headless Chromium process is gracefully shut down (`Browser.close`, falling back to `SIGTERM` -> `SIGKILL` after 3 s) and its temp `--user-data-dir` removed.
   - `daemon.close()` always kills the Chromium child process and deletes its temp profile directory.
9. **Artifact isolation & Workspace boundary (ADR-0007):**
   - Screenshot files are written under `<workspaceRoot>/browser-artifacts/<ownerScope>/<artifactId>.<ext>` (never under `~/.singularity/`).
   - `browser-artifacts` is excluded from `listWorkspaceTree` alongside `conversations` and `code-sessions`.
   - Each owning **Agent** / **Bot** receives read-only Seatbelt access to `<workspaceRoot>/browser-artifacts/<ownerScope>` only (never sibling owners' directories).
   - Artifact files older than **7 days** (or exceeding a **500 MB** cap, oldest-first) are swept automatically by `BrowserArtifactSweeper`.
10. **Opt-out & global kill switch:**
    - `WorkspaceSettings.browserInspectionEnabled` (default `true`) toggles injection of `singularity-browser` workspace-wide.
    - Per-**Bot** opt-out uses existing `Bot.mcpOverrides['singularity-browser'] === false` (no new Bot schema column needed).

---

## 3. Data & Contract Changes

### 3.1 Workspace Settings & Wire Contracts (`packages/contracts`)

| File / Schema | Field / Export | Type / Values | Default / Notes |
| --- | --- | --- | --- |
| `packages/contracts/src/common.ts` (`WorkspaceSettingsSchema`) | `browserInspectionEnabled` | `z.boolean()` | `.default(true)`. |
| `packages/contracts/src/common.ts` (`WorkspaceSettingsSchema`) | `browserExecutablePath` | `z.string().trim().min(1).nullable()` | `.default(null)`. Optional override for Chromium executable path; null = auto-detect. Rejects null bytes (`\0`). |
| `packages/contracts/src/browser.ts` *(new)* | `BrowserRuntimeStatusSchema` | `{ enabled: boolean, available: boolean, running: boolean, executablePath: string \| null, browserName: string \| null, source: 'setting' \| 'env' \| 'system' \| 'playwright_cache' \| null, activeSessions: number, activeTabs: number, maxSessions: number, error: string \| null }` | Returned by `GET /api/v1/browser/status`. |
| `packages/contracts/src/browser.ts` *(new)* | `BrowserScreenshotArtifactMetaSchema` | `{ artifactId: string, artifactPath: string, artifactUrl: string, mimeType: 'image/jpeg' \| 'image/png', width: number, height: number, byteSize: number, url: string, title: string, colorScheme: 'light' \| 'dark' \| 'no-preference', fullPage: boolean, capturedAt: string }` | Serialized in the text content block of `browser_screenshot` MCP results and parsed by the UI to render inline thumbnails. |
| `packages/contracts/src/index.ts` | Re-export `./browser.js` | — | — |

### 3.2 Workspace Filesystem (`packages/storage`)

| File / Symbol | Change | Details |
| --- | --- | --- |
| `packages/storage/src/filesystem.ts` (`WorkspaceFilesystemPaths`) | Add `browserArtifactsDir: string` | Resolved as `path.join(resolvedRoot, 'browser-artifacts')` in `resolveWorkspacePaths`. |
| `packages/storage/src/filesystem.ts` (`listWorkspaceTree`) | Exclude `'browser-artifacts'` | Same exclusion rule as `'conversations'` and `'code-sessions'` (throws `excluded` if queried directly; omitted from root tree listing). |
| `packages/storage/src/filesystem.ts` | Add `resolveBrowserArtifactPath(workspaceRoot, ownerScope, artifactId, ext)` *(new)* | Validates `ownerScope` (`^[a-zA-Z0-9_-]{1,96}$`), `artifactId` (`^ba_[a-zA-Z0-9_-]{8,64}$`), `ext` (`'jpg' \| 'png'`), and asserts `assertPathWithin`. |

### 3.3 Daemon HTTP Endpoints (`apps/daemon`)

| Endpoint | Auth | Request / Response | Notes |
| --- | --- | --- | --- |
| `POST /internal/mcp/browser` | Per-session bearer token (`sbm_<random>`) | MCP JSON-RPC `2024-11-05` (`initialize`, `notifications/initialized`, `tools/list`, `tools/call`) | Same router pattern as `/internal/mcp/code-git` and `/internal/mcp/code-session`. |
| `GET /api/v1/browser/status` | Standard `AuthMiddleware` | `200 BrowserRuntimeStatus` | Reports executable detection, live process state, and session/tab counts. |
| `GET /api/v1/browser/artifacts/:artifactId` | Standard `AuthMiddleware` | `200` image stream (`Content-Type: image/jpeg \| image/png`, `Cache-Control: private, max-age=3600`) or `404` | Resolves artifact within the caller's `workspaceId` under `<workspaceRoot>/browser-artifacts/*/<artifactId>.{jpg,png}`. Rejects invalid `artifactId` with `400`. |

No SQLite schema migrations are required in Phase 1 (browser sessions are ephemeral runtime resources; screenshot metadata rides in the persisted `tool_call.output` text block and pixels live on the Workspace filesystem).

---

## 4. State Transitions & Edge Cases

### Lifecycle

```text
Headless Chromium Process (daemon singleton):
  [Stopped]  --(first browser session open + executable resolved)--> [Starting] --(pipe ready)--> [Running]
  [Running]  --(0 active sessions for 2 min | daemon.close())------> [Stopping] --(exit + rm tmp profile)--> [Stopped]
  [Running]  --(unexpected crash / pipe EOF)-----------------------> [Stopped]  (all active sessions closed, next navigate lazily respawns)

Browser Session (per ownerKey):
  [None]   --(first browser_navigate / browser_tabs new)--> [Active]  (Target.createBrowserContext)
  [Active] --(idle > 10m | owner turn/session ends | browser_close | process exit)--> [Closed] (Target.disposeBrowserContext)
```

### Edge Cases & Failure Modes

| Scenario | Expected Behavior |
| --- | --- |
| No Chromium-based browser found on host (and `browserExecutablePath` unset) | Tool returns MCP `isError: true` with code `BROWSER_EXECUTABLE_NOT_FOUND` and actionable message listing supported browsers (Chrome, Chromium, Brave, Edge) and the `Settings → Browser Inspection` path override. |
| Configured `browserExecutablePath` does not exist or is not executable | Fails before spawn with `BROWSER_EXECUTABLE_INVALID` (never falls back silently to an unconfigured binary when the user explicitly pinned a path). |
| Chromium crashes unexpectedly mid-turn (`exit` / pipe EOF) | All pending CDP promises reject with `BROWSER_PROCESS_EXITED`, active sessions are marked closed, temp profile is cleaned up; the next `browser_navigate` lazily spawns a fresh Chromium process cleanly. |
| Concurrent calls from the same **Agent** / **Bot** | Per-tab FIFO command queue serializes mutating CDP operations (`navigate`, `click`, `type`, `emulate`, `screenshot`) so snapshots/refs and viewport state never race. |
| Concurrent first-time session creation by parallel child **Agents** | Single-flight `ensureBrowserStarted()` promise ensures only ONE headless Chromium process is spawned even if 4 child **Agents** call `browser_navigate` simultaneously. |
| Parallel child **Agents** hitting global session cap (6) | Evicts the oldest *idle* session (> 30 s since last command) via `Target.disposeBrowserContext`; if all 6 are actively executing, returns `BROWSER_CAPACITY_REACHED`. |
| Stale element `ref` (e.g., `e12` after DOM re-render or navigation) | `CdpPageController` checks the current snapshot epoch + `DOM.resolveNode` validity; if stale or detached, returns `STALE_ELEMENT_REF` instructing the model to call `browser_snapshot` again (never silently clicks wrong coordinates). |
| Element obscured, zero-size, or offscreen on `browser_click` / `browser_type` | Calls `DOM.scrollIntoViewIfNeeded` first, re-computes box model center, and returns `ELEMENT_NOT_INTERACTABLE` if still zero-sized or disconnected. |
| Redirect from `http://localhost:5173` to `https://evil.example` or `http://127.0.0.1:43010` | `Fetch.requestPaused` (Document stage) checks URL policy + approved origins before the request proceeds; control-plane port or forbidden scheme fails immediately (`BlockedByClient`, `URL_BLOCKED_CONTROL_PLANE`); unapproved external redirect fails with `NAVIGATION_APPROVAL_REQUIRED` (prompting `ApprovalGate` on explicit navigate or surfacing the target URL cleanly). |
| Page opens `alert()` / `confirm()` / `prompt()` | Auto-dismissed (`accept: false`) via `Page.handleJavaScriptDialog`, recorded in `browser_inspect` under `dialogs`, and never hangs the active tool call. |
| `browser_screenshot` exceeds size/edge limits | Daemon passes raw PNG/JPEG through existing `ImageProcessor.resizeForDelivery` (`<= 2048px` edge, `<= 4 MB`) for the inline MCP `image` block while storing the compressed deliverable artifact on disk (JPEG quality 85 by default, PNG if explicitly requested and `<= 4 MB`). |
| `browser_evaluate` throws, returns non-serializable value (DOM node, circular ref), or hangs | Evaluated with `awaitPromise: true`, `returnByValue: true`, hard timeout (`10_000 ms` default, max `30_000 ms`), and `64 KB` serialized output cap. Unserializable results return `EVALUATE_UNSERIALIZABLE`; timeouts return `EVALUATE_TIMEOUT`. |
| User clicks **Stop** on a turn mid-browser call | Pending CDP RPC and wait promises reject immediately via `AbortSignal`; in-flight `browser_wait` exits cleanly without leaving orphan timers. |
| User updates `browserExecutablePath` in Settings while Chromium is running | `BrowserManager` gracefully closes the idle/existing Chromium process on next session boundary (or immediately if 0 active sessions) so the new path takes effect without restarting the daemon. |

---

## 5. Exact Touchpoints (Files / Tools / UI)

### Reuse / Extend (Do Not Duplicate)
- **Internal MCP server pattern:** Follow [`apps/daemon/src/code/code-git-mcp.ts`](../apps/daemon/src/code/code-git-mcp.ts) and [`apps/daemon/src/code/code-session-mcp.ts`](../apps/daemon/src/code/code-session-mcp.ts) (session-scoped token map, Hono JSON-RPC handler, injected via `mcpServers` and proxied by [`packages/plugins/bin/http-mcp-proxy.mjs`](../packages/plugins/bin/http-mcp-proxy.mjs) when `supportsMcpHttp === false`).
- **Image resizing:** Reuse `ImageProcessor` / `createDefaultImageProcessor` from [`apps/daemon/src/attachments/image-processor.ts`](../apps/daemon/src/attachments/image-processor.ts).
- **Artifact sweeping:** Follow [`apps/daemon/src/attachments/sweeper.ts`](../apps/daemon/src/attachments/sweeper.ts) timer + unref lifecycle pattern.
- **Approval enforcement:** Extend [`apps/daemon/src/approval-gate.ts`](../apps/daemon/src/approval-gate.ts) (`evaluateCodeSessionPolicy` and `ApprovalGate.evaluatePolicy`) with a self-gated `singularity-browser` allowlist at the ACP transport layer (just like `CODE_GIT_SELF_GATED_TOOLS` and `isHarnessMcp`), while `BrowserMcpServer` calls `ApprovalGate` internally for origin checks.
- **Image lightbox & Blob URL fetching:** Reuse [`AttachmentLightbox.svelte`](../apps/desktop/src/renderer/src/lib/components/chat/AttachmentLightbox.svelte) and the authenticated Blob URL pattern from [`MessageAttachments.svelte`](../apps/desktop/src/renderer/src/lib/components/chat/MessageAttachments.svelte) + [`apps/desktop/src/renderer/src/lib/api/client.ts`](../apps/desktop/src/renderer/src/lib/api/client.ts) (`DaemonClient`).

### Packages / Files to Create or Modify

1. **`packages/contracts`**
   - Modify `packages/contracts/src/common.ts` (`browserInspectionEnabled`, `browserExecutablePath`), `packages/contracts/src/index.ts`.
   - Create `packages/contracts/src/browser.ts` *(new)*.
2. **`packages/storage`**
   - Modify `packages/storage/src/filesystem.ts` (`browserArtifactsDir`, `listWorkspaceTree` exclusion, `resolveBrowserArtifactPath`).
   - Update `packages/storage/src/filesystem.test.ts`.
3. **`packages/browser`** *(new workspace package `@singularity/browser`)*
   - `packages/browser/package.json` *(new)*, `packages/browser/tsconfig.json` *(new)*.
   - `packages/browser/src/transport.ts` *(new)* — `CdpSessionTransport`, `BrowserContextHandle`, `BrowserTabHandle`, `BrowserHostBackend` interfaces.
   - `packages/browser/src/executable.ts` *(new)* — `BrowserExecutableResolver` + default resolver checking:
     1. Configured `browserExecutablePath`
     2. `process.env.SINGULARITY_BROWSER_BIN`
     3. Platform Chromium paths (macOS `/Applications/` & `~/Applications/`: Google Chrome, Google Chrome Canary, Chromium, Brave Browser, Microsoft Edge; Linux `PATH`: `chromium`, `chromium-browser`, `google-chrome`, `google-chrome-stable`; Windows standard Chrome/Edge install paths)
     4. Cached Playwright Chromium (`~/Library/Caches/ms-playwright/chromium-*/...` on macOS, `~/.cache/ms-playwright/chromium-*/...` on Linux)
   - `packages/browser/src/pipe-host.ts` *(new)* — `PipeCdpBrowserHost` implementing `BrowserHostBackend` over `child_process.spawn` `--headless=new --remote-debugging-pipe` (FD 3/4 `\0`-framed CDP multiplexer, `flatten: true` session routing, ephemeral `--user-data-dir` lifecycle, single-flight launch, idle browser reaper, `Browser.setDownloadBehavior` + `Browser.resetPermissions`, graceful + forced shutdown).
   - `packages/browser/src/url-policy.ts` *(new)* — scheme allowlist, loopback detection, live daemon port block, origin normalization.
   - `packages/browser/src/snapshot.ts` *(new)* — `Accessibility.getFullAXTree` pruning, compact indented text formatter, `@ref` (`e1`, `e2`, …) -> `backendDOMNodeId` epoch map.
   - `packages/browser/src/page-controller.ts` *(new)* — high-level CDP operations (`navigate`, `snapshot`, `screenshot`, `click`, `type`, `pressKey`, `select`, `hover`, `scroll`, `wait`, `emulate`, `inspect`, `evaluate`), Document-stage `Fetch.enable` redirect guard, console/exception/network/dialog ring buffers (capped at 200 entries each), per-tab FIFO queue.
   - `packages/browser/src/index.ts` *(new)* + unit tests `packages/browser/src/*.test.ts` *(new)* with mock `CdpSessionTransport` and mock pipe framing tests.
4. **`apps/daemon`**
   - Add `"@singularity/browser": "workspace:*"` to `apps/daemon/package.json` (automatically staged into packaged builds by [`apps/desktop/scripts/stage-daemon.mjs`](../apps/desktop/scripts/stage-daemon.mjs)).
   - Create `apps/daemon/src/browser/browser-manager.ts` *(new)* — wraps `BrowserHostBackend` (`PipeCdpBrowserHost` by default, injectable in tests), manages per-owner sessions, global concurrency cap (6), tab cap (4), 10-minute idle session reaper, URL policy + `ApprovalGate` integration, screenshot resizing + artifact persistence under `<workspaceRoot>/browser-artifacts/<ownerScope>/`, and `BrowserArtifactSweeper`.
   - Create `apps/daemon/src/browser/browser-mcp.ts` *(new)* — `BrowserMcpServer` (`BROWSER_MCP_SERVER_NAME = 'singularity-browser'`, per-session `sbm_` tokens, 15 MCP tools).
   - Create `apps/daemon/src/routes/browser.ts` *(new)* — `GET /api/v1/browser/status`, `GET /api/v1/browser/artifacts/:artifactId`.
   - Modify `apps/daemon/src/server.ts` — instantiate `BrowserManager` (accepting optional `browserHost?: BrowserHostBackend` in `DaemonServerOptions` for tests) & `BrowserMcpServer`; mount `/internal/mcp/browser` and `/api/v1/browser`; wire `onSettingsUpdated` to refresh executable config; pass `browserMcp` & `browserManager` into `TurnOrchestrator` and `CodeSessionOrchestrator`; shut down cleanly in `close()`.
   - Modify `apps/daemon/src/approval-gate.ts` — self-gate `singularity-browser` at ACP transport layer (matching `singularity-code-git` / `singularity-harness`).
   - Modify `apps/daemon/src/orchestrator.ts` & `apps/daemon/src/code/code-session-orchestrator.ts` — inject `singularity-browser` MCP server when `workspace.settings.browserInspectionEnabled` is true (and for Bots, `bot.mcpOverrides['singularity-browser'] !== false`), grant read-only `conversationReadPaths` access to `<workspaceRoot>/browser-artifacts/<ownerScope>`, revoke token & close browser session on session teardown/archive/delete.
   - Modify `apps/daemon/src/system-prompt.ts` & `apps/daemon/src/code/orchestration-protocol.ts` — add concise 4-line browser inspection guidance (prefer `browser_snapshot` + `browser_inspect` + `browser_emulate` Light/Dark + `browser_screenshot`; never sleep in loops, use `browser_wait`).
5. **`apps/desktop/src/renderer`** *(pure web UI — zero Electron main-process edits)*
   - Modify `apps/desktop/src/renderer/src/lib/api/client.ts` — add `getBrowserStatus()` and `getBrowserArtifactBlobUrl(artifactId)`.
   - Modify `apps/desktop/src/renderer/src/lib/turn-timeline.ts` — classify `browser_*` tools under a `'browser'` category (clean step labels like `Inspecting localhost:5173`, `Captured screenshot`) and export `extractBrowserScreenshotArtifact(call: ToolCallBlock): BrowserScreenshotArtifactMeta | null`.
   - Modify `apps/desktop/src/renderer/src/lib/components/chat/TurnTimeline.svelte` & `ToolDrawer.svelte` — render an inline clickable screenshot thumbnail (with viewport + light/dark caption) directly under `browser_screenshot` tool calls, opening `AttachmentLightbox.svelte` on click.
   - Modify `apps/desktop/src/renderer/src/lib/components/workbench/SettingsView.svelte` — add **Browser Inspection** toggle (`browserInspectionEnabled`), detected browser status pill (`Ready · Google Chrome` / `Not found`), and optional custom `browserExecutablePath` input.

### Tool Signatures (`singularity-browser` MCP Server)

All tools accept optional `tabId?: string` (defaults to the session's active tab). The browser session and first tab open lazily on first `browser_navigate`.

| Tool | Input Schema (Key Fields) | Output |
| --- | --- | --- |
| `browser_navigate` | `{ url: string, tabId?: string, waitUntil?: 'load' \| 'domcontentloaded' \| 'networkidle', timeoutMs?: number, viewport?: ViewportInput, colorScheme?: 'light' \| 'dark' \| 'no-preference' }` | Text JSON: `{ tabId, url, title, status, loadMs, consoleErrorCount, pageErrorCount, failedRequestCount }`. |
| `browser_snapshot` | `{ tabId?: string, interactiveOnly?: boolean, selector?: string, maxDepth?: number }` | Compact text header (URL, title, viewport, colorScheme) + indented AX tree with `[eN]` refs (capped at 40 KB with truncation notice). Raw DOM HTML is intentionally NOT returned. |
| `browser_screenshot` | `{ tabId?: string, fullPage?: boolean, ref?: string, selector?: string, format?: 'jpeg' \| 'png' }` | Content array: `[ { type: 'text', text: JSON.stringify(BrowserScreenshotArtifactMeta) }, { type: 'image', data: base64, mimeType } ]`. |
| `browser_click` | `{ ref?: string, selector?: string, button?: 'left' \| 'right' \| 'middle', doubleClick?: boolean, tabId?: string }` | `{ ok: true, target, url }` (one of `ref` or `selector` required). |
| `browser_type` | `{ ref?: string, selector?: string, text: string, clear?: boolean, submit?: boolean, tabId?: string }` | `{ ok: true, target, length }`. |
| `browser_press_key` | `{ key: string, modifiers?: Array<'Alt' \| 'Control' \| 'Meta' \| 'Shift'>, tabId?: string }` | `{ ok: true, key }`. |
| `browser_select` | `{ ref?: string, selector?: string, value: string, tabId?: string }` | `{ ok: true, target, selectedValue }`. |
| `browser_hover` | `{ ref?: string, selector?: string, tabId?: string }` | `{ ok: true, target }`. |
| `browser_scroll` | `{ direction?: 'up' \| 'down' \| 'left' \| 'right', amount?: number, ref?: string, selector?: string, tabId?: string }` | `{ ok: true, scrollX, scrollY }`. |
| `browser_wait` | `{ selector?: string, text?: string, urlContains?: string, networkIdle?: boolean, timeoutMs?: number, tabId?: string }` | `{ ok: true, matched, elapsedMs }` (max timeout 30 000 ms). |
| `browser_emulate` | `{ preset?: 'desktop' \| 'tablet' \| 'mobile', viewport?: { width: number, height: number, deviceScaleFactor?: number, isMobile?: boolean }, colorScheme?: 'light' \| 'dark' \| 'no-preference', reducedMotion?: boolean, tabId?: string }` | `{ ok: true, viewport, colorScheme, reducedMotion }`. Presets: `desktop` (`1280×800`), `tablet` (`768×1024`), `mobile` (`390×844`, `isMobile: true`, `deviceScaleFactor: 2`). |
| `browser_inspect` | `{ include?: Array<'console' \| 'errors' \| 'network' \| 'dialogs'>, sinceLastCheck?: boolean, failedOnly?: boolean, tabId?: string }` | `{ console: [...], errors: [...], network: [...], dialogs: [...] }` (bounded ring buffers, max 200 each; never returns `Authorization` or `Cookie` header values). |
| `browser_evaluate` | `{ expression: string, timeoutMs?: number, tabId?: string }` | `{ ok: true, value }` (JSON-serialized, capped at 64 KB). |
| `browser_tabs` | `{ action: 'list' \| 'new' \| 'switch' \| 'close', tabId?: string, url?: string }` | `{ activeTabId, tabs: Array<{ tabId, url, title }> }`. |
| `browser_close` | `{}` | `{ ok: true, closedTabs }` — closes the caller's browser session immediately. |

### UI Surface (`apps/desktop/src/renderer`)
Follow [`designs/ui-principles.md`](./ui-principles.md) (hairline borders, neutral Light/Dark surfaces, quiet chrome, zero modal popups on tool completion):
- **TurnTimeline / ToolDrawer screenshot preview:**
  - When a completed `browser_screenshot` `tool_call` parses via `extractBrowserScreenshotArtifact`, show a compact rounded thumbnail (`max-h-44 max-w-[280px]`, `1px` `border-base-content/10`, `rounded-xl`) with a subtle mono caption (`1280×800 · dark · localhost:5173`).
  - States: `loading` (subtle neutral skeleton box), `loaded` (clickable image opening `AttachmentLightbox.svelte` with `Escape` close & Download), `error` / expired artifact (`Screenshot unavailable` muted mono fallback, no broken image icon).
  - Keyboard accessible (`<button type="button">` with visible focus ring).
- **SettingsView (`Browser Inspection` section):**
  - Toggle switch bound to `workspace.settings.browserInspectionEnabled`.
  - Live status pill (`Ready · Google Chrome` / `Running · 1 tab` / `No Chromium browser detected`).
  - Optional mono text input for `browserExecutablePath` (placeholder: `Auto-detect (Chrome, Chromium, Brave, Edge)`).

---

## 6. Ordered Milestones

1. **Milestone 1 — Contracts & Storage Artifacts Foundation:** Add `packages/contracts/src/browser.ts`, `WorkspaceSettings.browserInspectionEnabled` + `browserExecutablePath`, and `packages/storage` `browser-artifacts` path resolution + `listWorkspaceTree` exclusion.
   - *Owns:* `packages/contracts/**`, `packages/storage/**`
   - *Exit check:* `mise exec -- pnpm --filter @singularity/contracts test && mise exec -- pnpm --filter @singularity/storage test` pass.

2. **Milestone 2 — CDP Engine & Headless Pipe Launcher (`packages/browser`)** *(depends on M1)*: Create `@singularity/browser` with `CdpSessionTransport` / `BrowserHostBackend`, `BrowserExecutableResolver`, `PipeCdpBrowserHost` (`--headless=new --remote-debugging-pipe`, FD 3/4 `\0` framing, `Target.createBrowserContext()` isolation, single-flight launch, idle process reaper, temp profile cleanup), URL policy guard, AX-tree snapshotter + `@ref` epoch registry, `CdpPageController` (navigation, Document-stage `Fetch.enable` redirect guard, input, waits, emulation, console/network/dialog ring buffers, evaluate, screenshots), and unit tests (plus an optional real-Chromium smoke test gated on executable availability).
   - *Owns:* `packages/browser/**`
   - *Exit check:* `mise exec -- pnpm --filter @singularity/browser build && mise exec -- pnpm --filter @singularity/browser test` pass.

3. **Milestone 3 — Daemon Browser Manager, MCP Server & Approval Wiring** *(depends on M1, M2)*: Implement `BrowserManager` (caps, idle reaper, `ApprovalGate` origin enforcement, `ImageProcessor` resizing, `BrowserArtifactSweeper`), `BrowserMcpServer` (`/internal/mcp/browser`), `/api/v1/browser/*` routes, `server.ts` wiring + shutdown cleanup, `ApprovalGate` transport self-gating, `TurnOrchestrator` + `CodeSessionOrchestrator` injection + Seatbelt read-only artifact path grant, and system-prompt guidance.
   - *Owns:* `apps/daemon/package.json`, `apps/daemon/src/browser/**`, `apps/daemon/src/routes/browser.ts`, `apps/daemon/src/server.ts`, `apps/daemon/src/approval-gate.ts`, `apps/daemon/src/orchestrator.ts`, `apps/daemon/src/code/code-session-orchestrator.ts`, `apps/daemon/src/system-prompt.ts`, `apps/daemon/src/code/orchestration-protocol.ts`
   - *Exit check:* `mise exec -- pnpm --filter @singularity/daemon build && mise exec -- pnpm --filter @singularity/daemon test` pass including end-to-end MCP tool + approval + artifact HTTP tests with a mock `BrowserHostBackend`.

4. **Milestone 4 — Renderer UI (Inline Screenshot Previews & Settings)** *(depends on M1, M3; can also start pure helper work in parallel with M3 after M1)*: Add `DaemonClient` browser methods, `turn-timeline.ts` browser tool formatting + `extractBrowserScreenshotArtifact`, inline clickable screenshot thumbnails + `AttachmentLightbox` in `TurnTimeline.svelte` / `ToolDrawer.svelte`, and the `SettingsView.svelte` toggle, status badge, and optional executable path input.
   - *Owns:* `apps/desktop/src/renderer/**`
   - *Exit check:* `mise exec -- pnpm --filter @singularity/desktop typecheck && mise exec -- pnpm --filter @singularity/desktop test` pass + Light/Dark visual verification.

---

## 7. Verification ("Done When")

### Automated Gates
```bash
mise exec -- pnpm build
mise exec -- pnpm typecheck
mise exec -- pnpm test
```
All three must pass with zero errors or warnings.

### Behavioral Checks (Unit / Integration)
- `(M1)` `WorkspaceSettingsSchema.parse({})` defaults `browserInspectionEnabled: true` and `browserExecutablePath: null`; rejects null bytes in `browserExecutablePath`; `listWorkspaceTree` omits `browser-artifacts` and throws `excluded` when queried directly; `resolveBrowserArtifactPath` rejects traversal (`..`), bad `artifactId`, and bad `ownerScope`.
- `(M2)` `BrowserExecutableResolver` respects precedence (`setting` > `env` > `system` > `playwright_cache`) and returns `BROWSER_EXECUTABLE_INVALID` if an explicitly configured path is missing instead of silently falling back.
- `(M2)` `PipeCdpBrowserHost` spawns with `--headless=new` and `--remote-debugging-pipe` (never `--remote-debugging-port`), uses a fresh temp `--user-data-dir` deleted on exit, deduplicates concurrent launches via single-flight, routes `flatten: true` `sessionId` events cleanly across parallel `BrowserContext`s, reaps idle browser process after 2 min at 0 sessions, and rejects in-flight RPCs cleanly with `BROWSER_PROCESS_EXITED` on unexpected exit.
- `(M2)` `url-policy` allows `http://localhost:5173` and `https://example.com`, rejects `file://`, `chrome://`, `javascript:`, `data:`, and rejects `http://127.0.0.1:<daemonPort>` / `http://localhost:<daemonPort>` with `URL_BLOCKED_CONTROL_PLANE`.
- `(M2)` AX-tree snapshot assigns deterministic `[e1]`, `[e2]` refs, invalidates stale refs with `STALE_ELEMENT_REF` after navigation/DOM change, caps output at 40 KB, and excludes `Authorization` / `Cookie` headers from `browser_inspect` network output.
- `(M2)` `CdpPageController` serializes concurrent commands per tab, blocks disallowed redirects via Document-stage `Fetch.requestPaused`, auto-dismisses JS dialogs without hanging, enforces `browser_evaluate` timeout + 64 KB cap, and applies `desktop`/`tablet`/`mobile` + `light`/`dark` emulation via CDP.
- `(M3)` Calling any `singularity-browser` tool when no Chromium binary is detected returns `BROWSER_EXECUTABLE_NOT_FOUND`.
- `(M3)` Loopback navigation auto-allows in `workspace_auto` and `code_default`, prompts in Bot `ask` mode; external origin navigation prompts in `workspace_auto` and `code_default`, respects domain-scoped Approve Always, and re-checks cross-origin redirects.
- `(M3)` `singularity-browser` is injected into both **Agents** and **Bots** when `browserInspectionEnabled === true`, omitted when disabled globally or via `bot.mcpOverrides['singularity-browser'] === false`, and proxied via `http-mcp-proxy.mjs` when a **Driver** has `supportsMcpHttp: false`.
- `(M3)` Global session cap (6) evicts oldest idle session or returns `BROWSER_CAPACITY_REACHED`; idle reaper and **Agent** archive/stop dispose the `BrowserContext` and clear storage.
- `(M3)` `browser_screenshot` resizes via `ImageProcessor`, returns both MCP `text` (valid `BrowserScreenshotArtifactMeta`) and MCP `image` blocks, writes under `<workspaceRoot>/browser-artifacts/<ownerScope>/`, grants read-only Seatbelt access only to the owner's scope, serves bytes via authenticated `GET /api/v1/browser/artifacts/:artifactId`, and sweeps expired files via `BrowserArtifactSweeper`.
- `(M3)` `apps/daemon` and `packages/browser` contain zero Electron imports, and `apps/desktop/src/main` has zero browser-host coupling.
- `(M4)` `extractBrowserScreenshotArtifact` extracts valid metadata and ignores non-browser or malformed tool outputs; `TurnTimeline` renders loading, loaded thumbnail -> `AttachmentLightbox`, and missing-artifact fallback cleanly; `SettingsView` toggles `browserInspectionEnabled`, displays live detected browser status, and saves `browserExecutablePath`.

### Manual / Visual Checks
- Run `apps/daemon` **standalone without Electron** (`mise exec -- pnpm dev:daemon`) + web UI (`mise exec -- pnpm --filter @singularity/desktop dev:web`) in a normal browser, confirm Settings shows `Ready · <detected Chromium>` and an **Agent** can run `browser_navigate`, `browser_emulate({ colorScheme: 'dark' })`, `browser_snapshot`, `browser_inspect`, and `browser_screenshot` end-to-end with zero focus stealing and clean Chromium process exit after idle/shutdown.
- Visually inspect the rendered inline screenshot thumbnail, `AttachmentLightbox`, and Settings controls in both **Light** (`singularity-light`) and **Dark** (`singularity-dark`) themes (using `singularity-browser` itself once built).
