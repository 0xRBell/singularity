# Decoupled Local Headless Daemon

Singularity splits its runtime into a headless local daemon (exposing a local HTTP/WebSocket control plane) and an Electron + Svelte 5 desktop UI shell, rather than embedding orchestration inside Electron's main process. Because **Routines** (cron/webhooks) and always-on **Services** must survive closing the desktop window—and to preserve a clean path to CLI, web, and future multi-user clients—the runtime lifecycle cannot be coupled to a GUI process.

## Considered Options

- **Monolithic Electron main process**: Simpler initial IPC and single-process packaging, but couples background automation and process supervision to Electron's lifecycle and makes future headless/remote access require a rewrite.
- **Decoupled local daemon + Electron UI shell (chosen)**: Slightly more upfront wire-contract work (inspired by T3 Code), but cleanly isolates durable state, ACP subprocesses, and background automation from the renderer/tray shell.

## Consequences

- All daemon-to-UI communication goes through typed contracts over local HTTP/WebSocket with pluggable bearer-token auth middleware from day one.
- Electron manages daemon startup, health checking, and the macOS menu bar tray icon.
