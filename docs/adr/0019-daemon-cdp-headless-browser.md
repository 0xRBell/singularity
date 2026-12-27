# Daemon-Owned Headless Chromium via CDP Pipe (`packages/browser`)

Singularity provides built-in automated browser inspection to **Bots** and **Agents** via a daemon-hosted **MCP Server** (`singularity-browser`) backed by a transport-agnostic Chrome DevTools Protocol (CDP) engine (`packages/browser`) that launches an isolated headless Chromium process directly from `apps/daemon` over `--headless=new --remote-debugging-pipe` (FDs 3/4, zero TCP ports) using an auto-detected local Chromium-based browser or user-configured executable path. Because Singularity is moving toward serving the full app from a background daemon/**Service** with Electron reduced to a thin optional wrapper, browser inspection cannot depend on Electron being open or hosting browser windows.

## Considered Options

- **Electron-hosted `BrowserWindow` + `webContents.debugger` over reverse WS**: Reuses Electron's bundled Chromium with zero external browser dependency, but couples browser inspection to the Electron desktop shell and breaks whenever Singularity is used via a regular web browser, headless `launchd` daemon, or unattended **Routines**.
- **Bundle Playwright + Playwright Chromium in `apps/daemon`**: Mature auto-waiting and locator APIs, but adds a ~300 MB duplicate browser packaging/download burden and heavier dependency surface when CDP over a pipe covers accessibility snapshots, input, waits, emulation, network/console capture, and screenshots directly.
- **Launch Chromium with `--remote-debugging-port` (loopback TCP)**: Simpler WebSocket client setup, but exposes an unauthenticated local TCP CDP port accessible to sandboxed **Agents** or other local processes.
- **Daemon-owned `packages/browser` CDP engine + `--remote-debugging-pipe` over FDs 3/4 (chosen)**: 100% standalone inside the headless daemon (works with thin Electron wrapper, regular web browser, CLI, and **Routines**), zero TCP ports exposed, fast per-owner isolation via CDP `Target.createBrowserContext()`, zero duplicate browser binary download on machines with Chrome/Chromium/Brave/Edge installed, pure Node unit tests with mock `CdpTransport`, and a direct CDP `Page.startScreencast` seam for browser-agnostic live viewing later.

## Consequences

- `apps/desktop/src/main` requires zero browser-hosting code and stays a thin wrapper.
- `packages/browser` owns both the transport-agnostic CDP page controller (`CdpSessionTransport`) and the Node `PipeCdpBrowserHost` adapter (`--headless=new --remote-debugging-pipe` with an ephemeral `--user-data-dir` temp directory, never touching the user's personal browser profile).
- A single lazily spawned headless Chromium process hosts multiple isolated `BrowserContext`s (one per **Agent** or **Bot** conversation), with automatic idle reaping when no browser sessions remain active.
- If a host machine has no auto-detected Chromium-based browser (Chrome, Chromium, Brave, Edge, or cached Playwright Chromium), the user can point `WorkspaceSettings.browserExecutablePath` (or `SINGULARITY_BROWSER_BIN`) at any Chromium binary; a future managed-download helper can plug into the same `BrowserExecutableResolver` seam without changing MCP tools or daemon orchestration.
- Screenshot artifacts live on the **Workspace** filesystem under `browser-artifacts/` (excluded from the File Browser, matching [`ADR-0007`](./0007-attachments-live-on-the-workspace-filesystem.md)) and are delivered both as inline resized MCP `image` blocks and via authenticated daemon HTTP routes for inline UI previews.
