# Daemon-Served Web UI & Thin Electron Shell (SIN-13)

**One-liner:** `apps/web` (`@singularity/web`) owns the standalone Svelte 5 workbench UI and typed `desktopBridge` capability adapter; `apps/daemon` owns static UI asset serving, SPA fallback, HMAC `HttpOnly; SameSite=Strict` cookie session auth, one-time `#code` bootstrap exchange, same-origin `Host`/`Origin`/CORS hardening, and local CLI flags; `apps/desktop` shrinks to a thin Electron shell (window, macOS tray synced directly over daemon HTTP/WS, daemon lifecycle, cookie seeding, native dialogs/reveal, and a static offline recovery page).
**Status:** Implemented
**Depends on:** None (builds on existing `apps/daemon` Hono/WS server, `LocalTokenAuthStrategy`, `DaemonLifecycleManager`, and Svelte 5 workbench UI).
**References:** [`GLOSSARY.md`](../GLOSSARY.md), [`ADR-0001`](../docs/adr/0001-decoupled-local-daemon.md), [`ADR-0019`](../docs/adr/0019-daemon-cdp-headless-browser.md), [`ADR-0021`](../docs/adr/0021-daemon-served-web-ui-and-cookie-session-auth.md), [`designs/00-overview.md`](./00-overview.md), [`designs/ui-principles.md`](./ui-principles.md), [`designs/browser-inspection.md`](./browser-inspection.md).

---

## 1. Non-Goals & Scope Fence

- **Do NOT** implement macOS `launchd` LaunchAgent plist management (`DaemonServiceManager`) in this spec (deferred; preserve `WorkspaceSettings.launchAtLogin` and keep Electron's `app.setLoginItemSettings` behind `desktopBridge.setLaunchAtLogin` until daemon-owned `launchd` ships).
- **Do NOT** implement native OS or browser Web Push notifications in this spec (deferred; preserve Electron main's direct daemon WS client and `desktopBridge` capability seam).
- **Do NOT** implement npm/`npx` package publishing or global CLI distribution in this spec (deferred; preserve the `singularity-daemon` `bin` entry and bundled `<daemonDir>/web` static lookup).
- **Do NOT** implement multi-user authentication, Tailscale/tunnel TLS termination, or remote device pairing in this spec (deferred; preserve pluggable `AuthStrategy`, `workspaceId`, `ActorRef`, `--host` + `--allow-non-loopback`, `SINGULARITY_ALLOWED_HOSTS`, and `X-Forwarded-Proto: https` → `; Secure` cookie detection).
- **Do NOT** implement path-based client URL routing (`/chat/:id`, `/agents/:id`, browser Back/Forward) in this spec (deferred; keep existing `uiStore` navigation while shipping daemon SPA fallback so URL routes can layer on later without daemon changes).
- **Do NOT** build a daemon-backed server-side filesystem directory picker modal for browsers (browsers hide native **Browse** buttons and rely on existing path text inputs).
- **Do NOT** serve static UI assets, auth endpoints, or cookies from the isolated webhook listener (`WebhookReceiverServer`, default `:43020`).
- **Do NOT** add Electron imports to `apps/daemon`, `apps/web`, or `packages/*`, or SQLite queries outside `packages/storage`.
- **Do NOT** add SQLite schema migrations for browser sessions (cookie sessions use stateless HMAC-SHA256 tokens derived from `daemon.token` plus an in-memory `jti` revocation set for explicit Sign Out).
- **Do NOT** keep or reintroduce `?token=` query-parameter auth, `VITE_DAEMON_TOKEN`, or `sessionStorage`/`localStorage` daemon token persistence.

---

## 2. Invariants & Security Boundaries

1. **Control-plane vs. webhook isolation:** Static UI serving, SPA fallback, and `/api/v1/auth/*` mount **only** on `apps/daemon`'s control plane (`:43010`). `WebhookReceiverServer` (`:43020`) serves only `GET /health` and `POST /hooks/:slug`.
2. **Zero raw `daemon.token` in URLs, logs, WS query strings, or browser JS storage:**
   - `/api/v1/ws` accepts only `Authorization: Bearer <token>` OR a valid `singularity_session` `HttpOnly` cookie; `?token=` query parameters are ignored/rejected with `401`.
   - `apps/web` never reads `?token=`, `VITE_DAEMON_TOKEN`, or `sessionStorage`/`localStorage` for daemon credentials.
   - Bootstrap codes (`bstrap_<32 random bytes hex>`, 5-minute TTL, single-use, in-memory only) are minted **only** when `--open` is passed or `process.stdout.isTTY` is true, are never written to `~/.singularity/logs/daemon.log`, and are passed exclusively via URL fragment (`/#code=<otp>`).
   - Session cookies carry a signed payload derived via domain-separated HMAC-SHA256 (`key = HMAC-SHA256(daemonToken, 'singularity:web-session:v1')`) — never raw `daemon.token`.
3. **Unauthenticated static shell, authenticated data plane:**
   - `GET /`, `/assets/*`, static root files, and SPA fallback routes on `:43010` serve static build files with zero **Workspace** data injected into HTML.
   - All `/api/v1/*` routes (except `POST /api/v1/auth/session`, `POST /api/v1/auth/exchange`, and `POST /api/v1/auth/logout`) and `/api/v1/ws` require a valid `RequestContext` from `AuthStrategy` via `Authorization: Bearer` or a valid `singularity_session` cookie.
4. **Anti-DNS-rebinding (`Host` header allowlist):**
   - Every HTTP request and WebSocket upgrade on `:43010` must carry a `Host` header matching the active allowlist: for loopback binds, `127.0.0.1:<port>`, `localhost:<port>`, `[::1]:<port>` (plus bare hostname without port only if listening on port `80`/`443`); when bound non-loopback via `--allow-non-loopback`, also `<boundHost>:<port>` and any comma-separated hosts from `SINGULARITY_ALLOWED_HOSTS`. Missing or disallowed `Host` headers return `403 { error: 'Forbidden host' }` (HTTP) or `HTTP/1.1 403 Forbidden` (WS upgrade).
5. **Anti-CSRF / anti-CSWSH (`Origin` & `Sec-Fetch-Site`):**
   - For any request authenticated via the `singularity_session` cookie (not `Authorization: Bearer`):
     - Non-safe HTTP methods (`POST`, `PUT`, `PATCH`, `DELETE`) under `/api/v1/*` (including `POST /api/v1/auth/logout`) must pass same-origin verification: if `Origin` is present, its host must match the validated `Host` header; if `Sec-Fetch-Site` is present, it must be `'same-origin'` or `'none'`; requests carrying neither a matching `Origin` nor `Sec-Fetch-Site: same-origin` are rejected with `403 { error: 'Cross-origin request blocked' }`.
     - WebSocket upgrades on `/api/v1/ws` authenticated by cookie must carry an `Origin` whose host matches the validated `Host` header (and `Sec-Fetch-Site`, if present, must be `'same-origin'`); otherwise reject with `HTTP/1.1 403 Forbidden`.
   - `Authorization: Bearer` clients (CLI, Electron main, tests) bypass cookie-CSRF checks (still subject to `Host` allowlist).
6. **CORS lockdown & strict security headers:**
   - Wildcard `http://localhost:*`, `http://127.0.0.1:*`, and `app://singularity` CORS allowances are removed by default. Cross-origin CORS headers are emitted only for exact origins listed in `SINGULARITY_ALLOWED_ORIGINS` (comma-separated, empty by default).
   - Served UI HTML and static asset responses emit:
     - `X-Frame-Options: DENY`
     - `X-Content-Type-Options: nosniff`
     - `Referrer-Policy: no-referrer`
     - `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self' data:; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'`
   - Static asset resolution canonicalizes paths via `path.resolve` + prefix containment (`resolved.startsWith(root + path.sep)`), rejecting null bytes, dotfiles, symlinks escaping `webDir`, and `..` traversal with `404`.
7. **Auth endpoint brute-force resistance:**
   - `POST /api/v1/auth/session` and `POST /api/v1/auth/exchange` verify secrets with `crypto.timingSafeEqual`, consume bootstrap codes atomically before validation completes (at most 1 attempt per code), and enforce a sliding-window per-IP rate limit of max **10 failed attempts per 60 seconds** (`429 { error: 'Too many authentication attempts' }` with `Retry-After` header).
8. **Non-loopback bind guardrail:**
   - `apps/daemon` refuses to bind any host outside `127.0.0.1`, `localhost`, or `::1` unless `--allow-non-loopback` or `SINGULARITY_ALLOW_NON_LOOPBACK=1` is set (exiting non-zero before binding). When opted in, it prints a cleartext-HTTP warning to stderr.
   - Session cookies automatically append `; Secure` whenever the request arrives over HTTPS or has `X-Forwarded-Proto: https`.
9. **Package boundaries & zero Electron leakage:**
   - `apps/web` has zero Electron imports and zero direct `window.singularity` references outside `apps/web/src/lib/desktop-bridge.ts`.
   - `apps/daemon` has zero Electron imports ([`ADR-0001`](../docs/adr/0001-decoupled-local-daemon.md)).
   - `apps/desktop` has zero Svelte/renderer build pipeline and stages `apps/web/dist` once under `extraResources/daemon/web` (no duplicate UI copy in `app.asar`).
   - SIN-14's `URL_BLOCKED_CONTROL_PLANE` guard on `:43010` ([`ADR-0019`](../docs/adr/0019-daemon-cdp-headless-browser.md)) stays strictly intact.

---

## 3. Data & Contract Changes

### 3.1 Shared Contracts (`packages/contracts`)

| File / Symbol | Field / Export | Type / Values | Default / Nullability / Notes |
| --- | --- | --- | --- |
| `packages/contracts/src/auth.ts` *(new)* | `CreateAuthSessionInputSchema` | `z.object({ token: z.string().trim().min(1) })` | Used by browser Unlock screen (`POST /api/v1/auth/session`). Electron main may omit body and pass `Authorization: Bearer`. |
| `packages/contracts/src/auth.ts` *(new)* | `ExchangeBootstrapCodeInputSchema` | `z.object({ code: z.string().trim().min(1) })` | Used by `POST /api/v1/auth/exchange`. |
| `packages/contracts/src/auth.ts` *(new)* | `AuthSessionResultSchema` | `z.object({ ok: z.literal(true), expiresAt: z.string().datetime() })` | Returned by `/auth/session` and `/auth/exchange`. Never returns raw `daemon.token` or signing keys. |
| `packages/contracts/src/auth.ts` *(new)* | `AuthStatusResponseSchema` | `z.object({ authenticated: z.literal(true), mode: z.enum(['cookie', 'bearer']), actor: ActorRefSchema, workspaceId: z.string().min(1) })` | Returned by `GET /api/v1/auth/status`. |
| `packages/contracts/src/ws.ts` | `WsEventTypeSchema` | Add `'workspace.settings_updated'` | Broadcast on `PATCH /api/v1/system/settings`. |
| `packages/contracts/src/ws.ts` | `WorkspaceSettingsUpdatedPayloadSchema` | `z.object({ workspace: WorkspaceSchema })` | Added to `WsEventPayloadMap['workspace.settings_updated']`. |
| `packages/contracts/src/index.ts` | Re-export `./auth.js` | — | — |

No SQLite schema migrations are required.

### 3.2 Daemon Auth & Session Wire Contract (`apps/daemon`, `:43010` only)

| Endpoint | Auth | Request / Response | Notes |
| --- | --- | --- | --- |
| `POST /api/v1/auth/session` | Public (rate-limited, `Host`-guarded) | Body `{ token }` OR `Authorization: Bearer <token>` → `200 AuthSessionResult` + `Set-Cookie: singularity_session=<payload>.<hmac>; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000` (+ `; Secure` on HTTPS). `401` on invalid token; `429` on rate limit. | Cookie payload: base64url JSON `{ v: 1, jti: string, iat: number, exp: number }` (`exp = iat + 2_592_000` s = 30 days). |
| `POST /api/v1/auth/exchange` | Public (rate-limited, `Host`-guarded) | Body `{ code }` → consumes single-use bootstrap code (5 min TTL), sets same `singularity_session` cookie, returns `200 AuthSessionResult`. `401` if missing/expired/replayed; `429` on rate limit. | Code deleted atomically on first lookup regardless of validity. |
| `POST /api/v1/auth/logout` | Cookie (CSRF-checked) or Bearer | Records cookie `jti` in in-memory revocation map, emits `Set-Cookie: singularity_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`, returns `200 { ok: true }`. | Idempotent. |
| `GET /api/v1/auth/status` | Standard `AuthMiddleware` (Cookie or Bearer) | `200 AuthStatusResponse` (`mode: 'cookie' \| 'bearer'`). | Used by `apps/web` Settings to determine whether to show **Sign Out**. |

### 3.3 Daemon Static UI & SPA Fallback Contract (`apps/daemon`, `:43010` only)

| Path Pattern | Method | Behavior | Cache-Control |
| --- | --- | --- | --- |
| `/api/*`, `/internal/*` | Any | Handled by API/internal routers; unmatched returns JSON `404 { error: 'Not found' }`. | Unchanged |
| `/assets/*` | `GET`, `HEAD` | Serves hashed Vite build files inside `webDir/assets/`; missing file returns `404` (never `index.html`). | `private, max-age=31536000, immutable` |
| Static file with extension (e.g. `/favicon.png`, `/robots.txt`) | `GET`, `HEAD` | Serves exact file inside `webDir` if present; missing file returns `404` (never `index.html`). | `no-cache` |
| Any other non-API path (e.g. `/`, `/settings`, `/chat/123`) | `GET`, `HEAD` | Serves `webDir/index.html` with security headers; if `webDir` missing/unbuilt returns `503` plain text with build instructions. | `no-cache` |

### 3.4 Daemon CLI Contract (`apps/daemon/src/index.ts`)

| Flag | Env Var Fallback | Default | Notes |
| --- | --- | --- | --- |
| `--port <n>` | `SINGULARITY_PORT` | `config.json` `port` (`43010`) | Integer `1024..65535`; invalid exits non-zero. |
| `--host <host>` | `SINGULARITY_HOST` | `config.json` `host` (`127.0.0.1`) | Non-loopback rejected unless `--allow-non-loopback`. |
| `--web-dir <path>` | `SINGULARITY_WEB_DIR` | Auto-resolved: `<daemonDir>/web` → `apps/web/dist` | Missing dir does not crash boot (`503` on `/`). |
| `--open` / `--no-open` | — | `false` | Opens `http://<displayHost>:<port>/#code=<otp>` in OS default browser. |
| `--allow-non-loopback` | `SINGULARITY_ALLOW_NON_LOOPBACK=1` | `false` | Opt-in for non-loopback `--host`; emits cleartext HTTP warning to stderr. |

### 3.5 Electron Preload Contract (`apps/desktop/src/preload/index.ts`)

| Member | Change | Signature / Notes |
| --- | --- | --- |
| `getDaemonConfig` | **Removed** | Web UI is same-origin; Electron seeds `HttpOnly` cookie from main. |
| `updateTrayState` | **Removed** | Electron main subscribes directly to daemon HTTP + WS. |
| `onTrayAction` | **Narrowed** | `listener: (action: { type: 'navigate'; view: 'approvals' \| 'routines' \| 'services' \| 'settings' }) => void` (`stop_all` executes directly in Electron main). |
| `retryLoadWorkbench` | **Added** | `() => Promise<DaemonLifecycleStatus>` — invoked from static offline recovery page to re-ensure daemon, re-seed cookie, and navigate to daemon URL. |
| `platform`, `getDaemonStatus`, `restartDaemon`, `setLaunchAtLogin`, `quitApp`, `selectDirectory`, `openExternal`, `revealWorkspacePath`, `openAttachment` | **Kept** | `revealWorkspacePath` fixes `resolveAuthoritativeWorkspaceRoot()` to call `GET /api/v1/system/workspace` and read `data.rootPath`. |

---

## 4. State Transitions & Edge Cases

### Browser Auth Lifecycle (`apps/web`)

```text
[Bootstrapping] --(URL hash has #code=<otp>)--> [ExchangingCode]
  [ExchangingCode] --(POST /api/v1/auth/exchange 200)--> [Online] (hash stripped via history.replaceState)
  [ExchangingCode] --(401 / 429)-----------------------> [Locked (inline error)]
  [ExchangingCode] --(network error / 5xx)-------------> [Offline]

[Bootstrapping] --(no #code; GET /api/v1/system/health)-->
  --(200)------------------> [Online]
  --(401)------------------> [Locked]
  --(network error / 5xx)--> [Offline]

[Locked] --(user submits token -> POST /api/v1/auth/session 200)--> [Online]
[Online] --(any API 401 OR Sign Out -> POST /api/v1/auth/logout)--> [Locked] (WS disconnected)
```

### Electron Window & Main-Process Daemon Sync Lifecycle (`apps/desktop`)

```text
[Booting]
  --(ensureRunning() online + POST /api/v1/auth/session cookie seeded)--> [WorkbenchLoaded (daemonUrl or devUrl)]
  --(ensureRunning() offline/error OR seed/did-fail-load)---------------> [OfflineFallback (static offline.html)]

[OfflineFallback] --(Retry or Tray Restart online + cookie seeded)--> [WorkbenchLoaded]
[WorkbenchLoaded] --(window close while !isQuitting)-----------------> [HiddenInTray] (main WS stays connected)
[WorkbenchLoaded | HiddenInTray] --(daemon restart / token rotate)---> main re-reads daemon.token, reconnects WS, re-seeds cookie
```

### Edge Cases & Failure Modes

| Scenario | Expected Behavior |
| --- | --- |
| Bootstrap `#code=<otp>` opened twice or shared across two tabs | First `POST /api/v1/auth/exchange` atomically deletes the code and succeeds (`200` + cookie); second request receives `401` and shows Unlock screen with `"Sign-in link expired or already used."` |
| Bootstrap `#code=<otp>` expired (> 5 min) | Deleted on lookup, returns `401`, UI strips hash and shows Unlock screen with clear expired-link error. |
| Daemon restarts while browser tabs are open | Stateless HMAC cookie derived from `daemon.token` remains valid; `DaemonClient` WS reconnects and resyncs with zero Unlock prompt. |
| `~/.singularity/daemon.token` is rotated or regenerated | Existing HMAC cookies fail verification (`401`); browser tabs disconnect WS and transition to **Unlock Singularity**; Electron main detects WS close/401, re-reads `daemon.token`, re-seeds `BrowserWindow` cookie, and reconnects its own WS. |
| User opens `http://127.0.0.1:43010` directly in Chrome/Safari with no cookie | Static SPA loads, `GET /api/v1/system/health` returns `401`, UI renders **Unlock Singularity** (never the misleading "Local Daemon Offline" screen). |
| Daemon is unreachable or crashes on Electron launch | Electron loads static `offline.html` showing `daemonStatus.lastError`, **Retry / Restart Daemon**, and **Quit**; succeeds and navigates to daemon URL as soon as health passes + cookie seeds. |
| Vite dev (`127.0.0.1:5173`) proxies `/api` to `:43010` under strict `Host`/`Origin` rules | `apps/web/vite.config.ts` proxy sets `changeOrigin: true` and rewrites `Origin` to `http://127.0.0.1:<daemonPort>` for HTTP and WS; daemon keeps strict security checks with zero dev bypasses. |
| Electron dev (`pnpm dev`) loads `http://127.0.0.1:5173` | Electron main obtains cookie from `POST http://127.0.0.1:<daemonPort>/api/v1/auth/session` and seeds `singularity_session` for the loaded window origin (`http://127.0.0.1:5173`), so Vite's proxy forwards it transparently. |
| `apps/daemon` starts when `apps/web/dist` has not been built | Daemon starts cleanly, serves `/api/v1/*` and `/api/v1/ws` normally, and returns `503` on `GET /` with exact build command (`mise exec -- pnpm --filter @singularity/web build`). |
| Missing hashed chunk (`/assets/app-OLD.js`) or path traversal (`/../../daemon.token`, `/%2e%2e/daemon.token`) | Returns `404` (never `index.html`, never reads outside `webDir`). |
| DNS rebinding (`Host: attacker.example:43010`) | Rejected before routing/WS upgrade with `403`. |
| Cross-origin browser request from `http://localhost:3000` with or without cookie | CORS denies by default (no `Access-Control-Allow-Origin`); mutating cookie requests and cookie WS upgrades rejected with `403`. |
| Brute-force token/code guessing (> 10 failures / 60 s from one IP) | Returns `429` with `Retry-After`; valid attempts resume once window slides. |
| Non-loopback `--host 0.0.0.0` without `--allow-non-loopback` | Refuses to start with exit code `1` and error stating `--allow-non-loopback` is required. |
| User clicks **Stop All Bots** in Electron tray while window is hidden or closed | Electron main executes `POST /api/v1/system/stop-all` directly via Bearer auth without waking or depending on a renderer window. |
| User clicks **Open Approvals / Routines / Services** in Electron tray when window is destroyed | Electron main creates/shows window, waits for `did-finish-load` if freshly loaded, then delivers `singularity:tray-action`. |
| User toggles `keepDaemonOnQuit` in Settings from a regular browser tab while Electron tray is open | Daemon broadcasts `workspace.settings_updated` over WS; Electron main updates `daemonManager.setKeepDaemonOnQuit(...)` and tray Quit label immediately. |
| User clicks **Sign Out** in browser Settings | `POST /api/v1/auth/logout` revokes `jti` and clears cookie; `apps/web` disconnects WS and transitions to **Unlock Singularity**. |

---

## 5. Exact Touchpoints (Files / Tools / UI)

### Reuse / Extend (Do Not Duplicate)
- **Daemon auth & request context:** Extend [`apps/daemon/src/auth.ts`](../apps/daemon/src/auth.ts) (`AuthStrategy`, `LocalTokenAuthStrategy`, `RequestContext`, `extractBearerToken`, `ensureLocalDaemonToken`) rather than building a parallel auth middleware. Add `authMode?: 'cookie' | 'bearer'` on `RequestContext`.
- **Daemon server & routes:** Extend [`apps/daemon/src/server.ts`](../apps/daemon/src/server.ts) (`createDaemonContext`, `startDaemonServer`, `DaemonServerOptions`) and [`apps/daemon/src/routes/system.ts`](../apps/daemon/src/routes/system.ts). Keep `WebhookReceiverServer` ([`apps/daemon/src/automation/webhook-server.ts`](../apps/daemon/src/automation/webhook-server.ts)) completely separate.
- **Electron lifecycle & tray model:** Reuse [`apps/desktop/src/main/daemon-lifecycle.ts`](../apps/desktop/src/main/daemon-lifecycle.ts) (`DaemonLifecycleManager`, `resolveDaemonPort`, `defaultDaemonEntryCandidates`) and [`apps/desktop/src/main/tray.ts`](../apps/desktop/src/main/tray.ts) / [`tray-model.ts`](../apps/desktop/src/main/tray-model.ts).
- **Web UI primitives & design tokens:** Follow [`designs/ui-principles.md`](./ui-principles.md); reuse existing `Button.svelte`, `Badge.svelte`, `floating-panel`, `ambient-glow-hero`, `font-mono-tabular`, and `singularity-dark` / `singularity-light` tokens for `UnlockScreen.svelte` and the Settings Daemon Status card.

### Packages / Files to Create or Modify

1. **`packages/contracts`**
   - Create `packages/contracts/src/auth.ts` *(new)* — `CreateAuthSessionInputSchema`, `ExchangeBootstrapCodeInputSchema`, `AuthSessionResultSchema`, `AuthStatusResponseSchema`.
   - Modify `packages/contracts/src/ws.ts` — add `'workspace.settings_updated'` event type and `WorkspaceSettingsUpdatedPayloadSchema`.
   - Modify `packages/contracts/src/index.ts` — re-export `./auth.js`.
   - Update `packages/contracts/src/contracts.test.ts` — cover new auth & settings WS schemas.

2. **`apps/daemon`**
   - Modify `apps/daemon/package.json` — add `"bin": { "singularity-daemon": "./dist/index.js" }`.
   - Modify `apps/daemon/src/auth.ts` — add `authMode: 'cookie' | 'bearer'` to `RequestContext`, add `SessionCookieManager` (domain-separated HMAC-SHA256 signing/verification, 30-day `exp`, cookie parsing/serialization, in-memory `jti` revocation set), `BootstrapCodeStore` (5-min TTL, atomic single-use consume), and `AuthRateLimiter` (10 failures / 60 s per IP).
   - Create `apps/daemon/src/security.ts` *(new)* — `isLoopbackHost`, `buildAllowedHosts`, `validateHostHeader`, `validateCookieCsrf`, `resolveAllowedCorsOrigins`, `STATIC_SECURITY_HEADERS`, `isHttpsRequest`.
   - Create `apps/daemon/src/routes/auth.ts` *(new)* — `createAuthRoutes` mounting `POST /session`, `POST /exchange`, `POST /logout`, `GET /status`.
   - Create `apps/daemon/src/web-assets.ts` *(new)* — `resolveWebAssetsDir`, canonical containment check, MIME map, static asset + SPA fallback Hono handler (`503` when `webDir` absent, strict `404` on `/assets/*` and extensioned misses, `Cache-Control` + security headers).
   - Modify `apps/daemon/src/routes/system.ts` — broadcast `workspace.settings_updated` via `wsHub` inside `PATCH /settings` after persisting `saved`.
   - Modify `apps/daemon/src/server.ts` — accept `webDir?: string | null`, `allowedHosts?: string[]`, `allowedOrigins?: string[]`, `sessionCookies?: SessionCookieManager`, `bootstrapCodes?: BootstrapCodeStore` in `DaemonServerOptions`; mount `Host` guard, tightened CORS, `/api/v1/auth` routes, cookie + Bearer auth middleware with CSRF enforcement, static UI/SPA fallback routes (after `/api/*` and `/internal/*`); update `/api/v1/ws` upgrade to enforce `Host` + cookie CSRF + Cookie-or-Bearer auth and **remove `?token=`**.
   - Modify `apps/daemon/src/index.ts` — parse CLI flags (`--port`, `--host`, `--web-dir`, `--open`, `--no-open`, `--allow-non-loopback`), enforce non-loopback guardrail, resolve `webDir`, mint bootstrap code strictly for `--open` or `process.stdout.isTTY` (never written to log files), print clickable `#code=<otp>` URL on TTY, optionally launch default browser when `--open` is passed.
   - Create unit/integration tests: `apps/daemon/src/auth-web.test.ts` *(new)* (cookie HMAC/expiry/rotation/revocation, bootstrap single-use/TTL, rate limit, `Host` DNS rebinding, CSRF/CSWSH, CORS lockdown, static serving, SPA fallback, path traversal, CLI non-loopback refusal, webhook `:43020` isolation).
   - Update existing WS integration tests (11 files) to pass `{ headers: { Authorization: \`Bearer ${token}\` } }` instead of `?token=`:
     - `apps/daemon/src/attachments/orchestrator.test.ts`
     - `apps/daemon/src/automation/automation.test.ts`
     - `apps/daemon/src/checklists.test.ts`
     - `apps/daemon/src/code/code-sessions.test.ts`
     - `apps/daemon/src/code/harness-code-sessions.test.ts`
     - `apps/daemon/src/collaboration.test.ts`
     - `apps/daemon/src/phase5.test.ts`
     - `apps/daemon/src/plugins.test.ts`
     - `apps/daemon/src/server.test.ts`
     - `apps/daemon/src/session-rotation.test.ts`
     - `apps/daemon/src/turn-blocks-interleaving.test.ts`

3. **`apps/web`** *(new workspace package `@singularity/web`)*
   - Create `apps/web/package.json` *(new)* — scripts `dev`, `build`, `preview`, `typecheck` (`svelte-check --tsconfig ./tsconfig.json`), `test` (`vitest run`), `clean`; Svelte 5, Tailwind v4, daisyUI v5, Vite, `@singularity/contracts`, Lucide, fonts, `marked`, `clsx`, `tailwind-merge`.
   - Create `apps/web/vite.config.ts` *(new)* — `$lib` alias, `tailwindcss()`, `svelte()`, dev server on `127.0.0.1:5173` proxying `/api` (HTTP + `ws: true`) to `http://127.0.0.1:${process.env.SINGULARITY_PORT ?? '43010'}` with `changeOrigin: true` and `Origin` header rewrite so strict daemon `Host`/`Origin` checks pass in dev without daemon bypasses.
   - Create `apps/web/svelte.config.js` *(new)*, `apps/web/tsconfig.json` *(new)*, `apps/web/index.html` *(new)*, `apps/web/src/vite-env.d.ts` *(new)* (drop `VITE_DAEMON_TOKEN` / `VITE_DAEMON_URL`).
   - Move `apps/desktop/src/renderer/src/**` → `apps/web/src/**` (kept untouched in `apps/desktop` until M3 so M2 verifies cleanly in isolation, then removed from `apps/desktop` in M3).
   - Create `apps/web/src/lib/desktop-bridge.ts` *(new)* + `apps/web/src/lib/desktop-bridge.test.ts` *(new)* — single typed adapter around `window.singularity` exposing:
     - `isDesktop: boolean`, `platform: string | null`, `hasMacInsetTitlebar: boolean` (`isDesktop && platform === 'darwin'`)
     - `canSelectDirectory`, `canRevealWorkspacePath`, `canManageDesktopLifecycle`
     - `selectDirectory()`, `revealWorkspacePath(relPath)`, `openExternal(url)` (falls back to `window.open(url, '_blank', 'noopener,noreferrer')`), `openAttachment(id, filename, fallbackBlobUrl)`
     - `getDaemonStatus()`, `restartDaemon()`, `setLaunchAtLogin(enabled)`, `quitApp(opts)`, `onTrayAction(listener)`
   - Modify `apps/web/src/lib/api/client.ts` & `client.test.ts` — default base URL `''` (same-origin), `credentials: 'same-origin'` on `fetch`, remove `resolveBrowserDaemonConfig` / `?token=` / `sessionStorage` / `VITE_DAEMON_TOKEN`, add `extractBootstrapCodeFromHash(loc, historyObj)`, `exchangeBootstrapCode(code)`, `createAuthSession(token)`, `logoutAuthSession()`, `getAuthStatus()`, connect WS to `${wsProtocol}//${window.location.host}/api/v1/ws` (with optional `afterSeq`, zero `?token=`), emit `onUnauthorized` callback on HTTP `401`.
   - Create `apps/web/src/lib/components/workbench/UnlockScreen.svelte` *(new)* — neutral Light/Dark card matching [`designs/ui-principles.md`](./ui-principles.md) (`floating-panel`, `ambient-glow-hero`) with password-masked token input, **Unlock** submit (`Enter`), inline error state (`401`/`429`), and copyable `cat ~/.singularity/daemon.token` command hint.
   - Modify `apps/web/src/lib/stores/ui.svelte.ts` (`DaemonConnectionState = 'connecting' | 'locked' | 'online' | 'offline'`) & `workspace.svelte.ts` (capture `authRequired: boolean` on `401`, apply `workspace.settings_updated` WS event).
   - Modify `apps/web/src/App.svelte` — handle `#code=<otp>` bootstrap exchange on mount, render `UnlockScreen` when `connectionState === 'locked'`, remove `updateTrayState` `$effect`, switch `onTrayAction` to `desktopBridge.onTrayAction`, gate collapsed sidebar floating pill offset (`left-24` when `desktopBridge.hasMacInsetTitlebar`, `left-3` otherwise) and top drag-strip visibility.
   - Refactor all remaining `window.singularity` & macOS traffic-light call sites to `desktopBridge`:
     - `apps/web/src/lib/components/workbench/LeftRail.svelte` — render top `h-8` traffic-light spacer only when `desktopBridge.hasMacInsetTitlebar` (otherwise `pt-3`).
     - `apps/web/src/lib/components/workbench/WorkspaceTabBar.svelte`, `ConversationView.svelte`, `CodeSessionCanvas.svelte` — reduce collapsed-rail left gutter when `!desktopBridge.hasMacInsetTitlebar` (`w-24` instead of `w-48`).
     - `apps/web/src/lib/components/onboarding/OnboardingWizard.svelte` — hide **Browse** button when `!desktopBridge.canSelectDirectory`; hide **Start Singularity at login** toggle when `!desktopBridge.canManageDesktopLifecycle`.
     - `apps/web/src/lib/components/workbench/SettingsView.svelte` — hide desktop-only toggles (`Keep daemon running on quit`, `Start Singularity at login`) and `Restart Daemon` / `Quit Singularity` when `!desktopBridge.canManageDesktopLifecycle`; in browser mode show a read-only **Daemon Status** card (`window.location.origin`, `health.version`, `health.uptimeSec`) plus a **Sign Out** button when `authStatus.mode === 'cookie'`.
     - `apps/web/src/lib/components/workbench/FileBrowser.svelte`, `PluginsTab.svelte`, `CodeRail.svelte`, `NewCodeSessionView.svelte`, `MarkdownContent.svelte`, `MessageAttachments.svelte`, `AgentWakeCard.svelte`, `CodeSessionHoverPopover.svelte`, `WorktreeInspector.svelte` — switch to `desktopBridge`.

4. **`apps/desktop` & Root `package.json`**
   - Delete `apps/desktop/src/renderer/**`, `apps/desktop/vite.web.config.ts`, `apps/desktop/svelte.config.js`, `apps/desktop/tsconfig.web.json`.
   - Modify `apps/desktop/package.json` — remove Svelte/Tailwind/daisyUI/marked/font deps; keep `@singularity/contracts`, add `ws` (`^8.23.3`) + `@types/ws` (`^8.5.14`); update `dev` (`electron-vite --ignoreConfigWarning dev`), `build` (`electron-vite --ignoreConfigWarning build`), `typecheck` (`tsc --noEmit -p tsconfig.node.json --composite false`).
   - Modify `apps/desktop/electron.vite.config.ts` — keep `main` and `preload` only (drop `renderer` block and Svelte/Tailwind plugins).
   - Modify `apps/desktop/tsconfig.json` — reference `./tsconfig.node.json` only.
   - Create `apps/desktop/src/main/daemon-sync.ts` *(new)* + `apps/desktop/src/main/daemon-sync.test.ts` *(new)* — lightweight HTTP + `ws` client (using `Authorization: Bearer <daemon.token>` re-read on reconnect) that hydrates `approvals`, `routines`, `services`, and `workspace.settings.keepDaemonOnQuit`, applies live WS events (`approval.created`, `approval.resolved`, `routine.*`, `service.status_changed`, `workspace.settings_updated`), updates `SingularityTray` + `daemonManager.setKeepDaemonOnQuit(...)`, and executes `stopAll()` directly via `POST /api/v1/system/stop-all`.
   - Create `apps/desktop/src/main/offline.html` *(new)* — self-contained static HTML/CSS recovery page (respects `prefers-color-scheme` Light/Dark, zero external assets/builds) showing daemon error, **Retry / Restart Daemon** (`window.singularity.retryLoadWorkbench()`), and **Quit** (`window.singularity.quitApp()`).
   - Modify `apps/desktop/src/main/index.ts` — seed `BrowserWindow` session cookie via `POST http://127.0.0.1:<port>/api/v1/auth/session` (Bearer auth) into `win.webContents.session.cookies` for the target app origin; load `process.env.ELECTRON_RENDERER_URL` (dev) or `http://127.0.0.1:<port>` (prod); load `offline.html` on boot failure or `did-fail-load`; update `isAllowedRendererNavigation` to permit only the active target origin (plus `offline.html` file URL); wire `DaemonSyncClient`; remove `singularity:get-daemon-config` and `singularity:update-tray-state` IPC handlers; add `singularity:retry-load-workbench`; fix `resolveAuthoritativeWorkspaceRoot` to query `GET /api/v1/system/workspace` and read `data.rootPath`.
   - Modify `apps/desktop/src/preload/index.ts` & `index.d.ts` — shrink bridge per §3.5.
   - Modify `apps/desktop/scripts/stage-daemon.mjs` — copy `apps/web/dist` into `apps/desktop/build/daemon/web` (fail fast if `apps/web/dist/index.html` is missing).
   - Modify root `package.json` — add `"dev:web": "pnpm --filter @singularity/web dev"`, update `"dev"` to build `@singularity/daemon...`, start `apps/web` Vite dev (`127.0.0.1:5173`), and run `ELECTRON_RENDERER_URL=http://127.0.0.1:5173 pnpm --filter @singularity/desktop dev`, and ensure `"build"` builds `packages/*`, `apps/web`, `apps/daemon`, `apps/desktop`.

5. **Documentation Alignment (Milestone 4)**
   - Update [`designs/browser-inspection.md`](./browser-inspection.md) UI paths (`apps/desktop/src/renderer` → `apps/web`).
   - Update [`designs/00-overview.md`](./00-overview.md) monorepo tree, diagram, and status.
   - Update [`AGENTS.md`](../AGENTS.md) UI section (`apps/web` vs `apps/desktop` thin shell).

### UI Surface (`apps/web`)
Follow [`designs/ui-principles.md`](./ui-principles.md) (neutral Light/Dark surfaces, `1px` hairlines, quiet chrome, zero neon gradients):
- **`UnlockScreen.svelte` (`connectionState === 'locked'`)**:
  - Centered `floating-panel` (`max-w-md`) inside `ambient-glow-hero`, matching the existing offline panel geometry.
  - States: `idle` (password input autofocused, **Unlock** button disabled when empty), `submitting` (spinner + disabled controls), `error` (`401` invalid/expired message or `429` rate-limit message in `text-error`), `copied` (1.5 s check flash on copy button for `cat ~/.singularity/daemon.token`).
  - Keyboard: `Enter` submits; focus ring visible on all interactive controls.
- **`SettingsView.svelte` (Browser vs. Desktop)**:
  - Desktop (`desktopBridge.canManageDesktopLifecycle === true`): retains existing lifecycle toggles + `Local Daemon Lifecycle` card (`Restart Daemon`, `Quit Singularity`).
  - Browser (`desktopBridge.canManageDesktopLifecycle === false`): hides Electron-only toggles; renders a **Daemon Connection** card showing origin URL (`window.location.origin`), version, uptime, status badge (`Online`), and a **Sign Out** secondary button (shown when `authStatus.mode === 'cookie'`).
- **Browser Chrome (`LeftRail`, `App`, `WorkspaceTabBar`, `ConversationView`, `CodeSessionCanvas`)**:
  - When `!desktopBridge.hasMacInsetTitlebar`, remove the `32px` top traffic-light spacer in `LeftRail` and place the collapsed reopen pill at `top-3 left-3` with matching tighter header gutters so browsers have balanced, flush spacing.

---

## 6. Ordered Milestones

1. **Milestone 1 — Contracts, Daemon Cookie/Bootstrap Auth, Security Hardening, Static UI Serving & CLI:** Add `packages/contracts/src/auth.ts` and `workspace.settings_updated` WS event; implement HMAC `HttpOnly; SameSite=Strict` cookie sessions, single-use `#code` bootstrap store, rate limiting, `Host` allowlist, cookie CSRF/CSWSH checks, tightened CORS, CSP/security headers, static asset + SPA fallback handler (`503` when unbuilt), CLI flags + non-loopback guardrail, and remove `?token=` from `/api/v1/ws` (migrating the 11 daemon WS test files to `Authorization: Bearer`).
   - *Owns:* `packages/contracts/**`, `apps/daemon/**`
   - *Exit check:* `mise exec -- pnpm --filter @singularity/contracts test && mise exec -- pnpm --filter @singularity/daemon build && mise exec -- pnpm --filter @singularity/daemon typecheck && mise exec -- pnpm --filter @singularity/daemon test` pass.

2. **Milestone 2 — Extract Standalone `apps/web` (`@singularity/web`) with Cookie Auth, Unlock Screen & `desktopBridge`** *(depends on M1)*: Create `apps/web` from the existing Svelte 5 workbench with plain Vite + same-origin `/api` dev proxy, central `desktopBridge` adapter (gating macOS inset titlebar padding and hiding unsupported native actions in browsers), same-origin cookie `DaemonClient`, `#code=<otp>` fragment exchange, `UnlockScreen.svelte`, browser Settings Daemon Status + Sign Out card, and full `apps/web` unit tests.
   - *Owns:* `apps/web/**`
   - *Exit check:* `mise exec -- pnpm --filter @singularity/web build && mise exec -- pnpm --filter @singularity/web typecheck && mise exec -- pnpm --filter @singularity/web test` pass, and standalone `apps/daemon` serves `apps/web/dist` at `http://127.0.0.1:43010`.

3. **Milestone 3 — Thin Electron Shell, Direct Daemon Tray Sync & Packaging** *(depends on M1, M2)*: Remove `apps/desktop/src/renderer/**` and Svelte/Vite renderer build from `apps/desktop`; implement `DaemonSyncClient` in Electron main for live tray state + `Stop All`; seed `BrowserWindow` cookie via `POST /api/v1/auth/session` and load daemon-served URL (or dev Vite URL) with static `offline.html` fallback; shrink preload bridge; fix `resolveAuthoritativeWorkspaceRoot` (`/api/v1/system/workspace` + `data.rootPath`); update `stage-daemon.mjs` to bundle `apps/web/dist` into `build/daemon/web`; update root `package.json` scripts.
   - *Owns:* `apps/desktop/**`, `package.json`
   - *Exit check:* `mise exec -- pnpm build && mise exec -- pnpm typecheck && mise exec -- pnpm test` pass across the entire workspace.

4. **Milestone 4 — Docs Alignment & Visual Verification** *(depends on M3)*: Update `designs/browser-inspection.md` paths (`apps/desktop/src/renderer` → `apps/web`), update `designs/00-overview.md` and `AGENTS.md`, run Light/Dark visual verification in standalone browser and Electron, and mark `designs/daemon-served-ui.md` `Implemented`.
   - *Owns:* `designs/00-overview.md`, `designs/browser-inspection.md`, `designs/daemon-served-ui.md`, `AGENTS.md`
   - *Exit check:* Full workspace `build`, `typecheck`, `test` + visual checks pass, and `git grep "apps/desktop/src/renderer" AGENTS.md designs/00-overview.md designs/browser-inspection.md` returns zero matches.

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
- `(M1)` `POST /api/v1/auth/session` rejects invalid tokens (`401`), accepts valid `{ token }` or `Authorization: Bearer`, sets `HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000` cookie (plus `; Secure` when `X-Forwarded-Proto: https`), and never returns raw `daemon.token` in body or cookie.
- `(M1)` Signed `singularity_session` cookie authenticates `/api/v1/*` and `/api/v1/ws` across a simulated daemon restart using the same `daemon.token`, immediately fails with `401` if `daemon.token` rotates, and fails with `401` after `POST /api/v1/auth/logout` revokes its `jti`.
- `(M1)` `POST /api/v1/auth/exchange` succeeds once for a valid `BootstrapCodeStore` code, immediately rejects a second/concurrent attempt (`401`), and rejects expired codes (> 5 min) (`401`).
- `(M1)` Auth rate limiter returns `429` with `Retry-After` on the 11th failed attempt within 60 s from the same IP on `/api/v1/auth/session` or `/api/v1/auth/exchange`.
- `(M1)` `/api/v1/ws` rejects `?token=<validToken>` with `401`, accepts `Authorization: Bearer <validToken>`, and accepts valid `singularity_session` cookie with matching same-origin `Origin`.
- `(M1)` `Host` header guard rejects `Host: evil.example:43010` with `403` on both HTTP and WS upgrade; cookie CSRF guard rejects `POST /api/v1/*` and WS upgrades carrying cookie + `Origin: http://localhost:3000` (or `Sec-Fetch-Site: cross-site`) with `403` while allowing `Authorization: Bearer` clients without `Origin`.
- `(M1)` Default CORS emits no `Access-Control-Allow-Origin` for `http://localhost:3000` or `app://singularity`; emits it only for origins explicitly configured in `SINGULARITY_ALLOWED_ORIGINS`.
- `(M1)` Static serving on `:43010` serves `index.html` (`Cache-Control: no-cache`, CSP, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`) on `/` and unknown document routes (`/chat/123`), serves `/assets/*` with `immutable` caching, returns `404` for missing `/assets/missing.js` and path-traversal attempts (`/../daemon.token`), returns JSON `404` on `/api/v1/nonexistent` and `/internal/nonexistent`, and returns `503` on `/` when `webDir` is missing.
- `(M1)` `WebhookReceiverServer` (`:43020`) returns `404` for `/`, `/assets/*`, and `/api/v1/auth/session` (strict port isolation).
- `(M1)` `PATCH /api/v1/system/settings` broadcasts `workspace.settings_updated` over `WsHub`.
- `(M1)` Daemon CLI refuses `--host 0.0.0.0` without `--allow-non-loopback` (non-zero exit), allows it with `--allow-non-loopback` + warning, and never mints or logs a bootstrap code when `isTTY` is false and `--open` is unset.
- `(M2)` `extractBootstrapCodeFromHash` extracts `#code=<otp>` and strips it via `history.replaceState` before calling `POST /api/v1/auth/exchange`; `DaemonClient` sends zero `?token=` query params, uses `credentials: 'same-origin'`, and transitions UI to `locked` on `401` (distinct from `offline` on network failure).
- `(M2)` `desktopBridge` returns `hasMacInsetTitlebar: false`, `canSelectDirectory: false`, `canRevealWorkspacePath: false`, `canManageDesktopLifecycle: false` in browser mode and `true` (on darwin) when `window.singularity` is present; zero files under `apps/web/src` reference `window.singularity` outside `desktop-bridge.ts`.
- `(M2)` `UnlockScreen` submits token to `POST /api/v1/auth/session`, displays inline `401`/`429` errors, and transitions to hydrated workbench on `200`; browser `SettingsView` hides Electron lifecycle toggles and triggers `POST /api/v1/auth/logout` on **Sign Out**.
- `(M3)` `DaemonSyncClient` connects with `Authorization: Bearer`, updates `TrayStateSnapshot` on `approval.*`, `routine.*`, `service.status_changed`, and `workspace.settings_updated` (`keepDaemonOnQuit`) with zero `BrowserWindow` open, executes `Stop All` via `POST /api/v1/system/stop-all`, and reconnects with fresh `daemon.token` after restart.
- `(M3)` Electron main seeds `singularity_session` cookie via `POST /api/v1/auth/session` before loading daemon URL, falls back to `offline.html` on daemon boot failure, restricts `will-navigate` to the active app origin, and resolves `revealWorkspacePath` via `GET /api/v1/system/workspace` (`data.rootPath`).
- `(M3)` `apps/desktop/scripts/stage-daemon.mjs` stages `apps/web/dist` into `apps/desktop/build/daemon/web`, and `apps/desktop/out` contains zero renderer bundle.
- `(M3)` Zero Electron imports exist in `apps/daemon/**` or `apps/web/**`.

### Manual / Visual Checks
- **Standalone browser mode (no Electron):** Start `apps/daemon` with `--open` after building `apps/web`; verify the browser opens `http://127.0.0.1:43010/#code=<otp>`, immediately strips the hash, unlocks with zero prompts, survives a page refresh and daemon restart, and signs out cleanly to the **Unlock Singularity** screen.
- **Light & Dark theme visual audit (browser + Electron):** Visually verify `UnlockScreen`, `LeftRail` (expanded & collapsed top-left chrome with no dead macOS traffic-light gap in browser, proper traffic-light clearance in Electron), `OnboardingWizard`, `FileBrowser`, and `SettingsView` (Daemon Connection + Sign Out card in browser; lifecycle card in Electron) in both `singularity-light` and `singularity-dark` themes.
- **Electron offline recovery & tray-only operation:** Launch Electron with a broken/blocked daemon port to confirm `offline.html` renders cleanly in Light/Dark and recovers on **Retry**; close the Electron window to tray, trigger an **Approval** or toggle `keepDaemonOnQuit` from a regular browser tab, and confirm the macOS tray badge/menu updates live without opening the Electron window.
