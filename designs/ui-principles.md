# UI Design Principles

Singularity's desktop client (`apps/desktop`) is a calm, native macOS workbench. Implemented layout, views, and flows live in the app. This file is the current craft reference: visual language, tokens, type, motion, and what never ships.

Use glossary terms from [`GLOSSARY.md`](../GLOSSARY.md). Verify rendered UI in both Light and Dark themes against the current desktop app.

## Intent

- Crisp neutral surfaces in Light and Dark.
- Hairline borders, floating panes, restrained cobalt accent.
- Keyboard-first. Quiet chrome. No AI-wrapper clutter.

## Never Ship

- Rainbow or purple-cyan neon gradients, animated aurora orbs, sparkle-emoji chrome, or fake glassmorphism.
- Heavy full-width stacked top bars or double headers.
- Cramped chat bubbles for long technical assistant output, or stacked pill badges on every **Bot** reply.
- Unrequested modal popups or giant decorative empty-state illustrations.
- Idle decorative motion. The only standing exception is a subtle pulse on an actively thinking **Bot**.

## Surfaces, Color, and Type

Themes are `singularity-light` and `singularity-dark` on daisyUI v5.

| Role | Intent |
| --- | --- |
| Canvas | Alabaster in Light, deep obsidian in Dark |
| Floating rails, composer, inspector | Elevated white or matte charcoal with a `1px` hairline |
| Active pills, hover, nested chips | A quiet lift from the canvas |
| Text | High-contrast ink or off-white, with muted `/70` and `/45` for secondary copy |
| Accent | Cobalt for send, active indicators, and focal highlights. Emerald, amber, and rose stay semantic |

Radii stay generous: floating panes around `rounded-2xl`, fields a bit tighter, selectors fully pill-shaped.

A single static, low-opacity cobalt radial wash may sit behind empty conversation and onboarding heroes. Dim it on active reading and workbench views so prose, diffs, and tables stay legible.

- UI and prose: SF Pro / Inter. About `13px` for sidebar and meta, `14px` for body, a light tracking-tight hero greeting on empty views.
- Code, diffs, logs, ports, and timestamps: JetBrains Mono / SF Mono with tabular numbers.
- Motion: fast `120ms–160ms ease-out` for drawers and focus rings. No bouncy springs.

## Shell

- Hidden-inset titlebar. No full-width top bar. Traffic lights sit in the floating left rail.
- The menu bar tray can show a quiet indicator when an **Approval** is waiting or a **Service** crashed.
- `Cmd+K` opens the command palette. `Cmd+B` toggles the left rail. `Cmd+\` toggles the inspector.

## When Changing UI

1. Match existing `apps/desktop` components, tokens, and density.
2. Keep Light and Dark in parity.
3. Follow Svelte 5 runes and daisyUI v5. Do not install `shadcn-svelte`.
