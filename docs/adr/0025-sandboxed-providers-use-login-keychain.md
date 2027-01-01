# Sandboxed provider processes may use the login Keychain

Isolated **Bots** and **Code Sessions** still cannot Read or Write Keychain files through ACP tools, but Seatbelt grants the provider process read/write on `~/Library/Keychains` so Claude, Antigravity, and similar CLIs can use the macOS login Keychain instead of falling back to token files. This supersedes the Seatbelt half of the Keychain hard deny in [ADR-0008](./0008-user-layer-and-trust-boundary.md).

## Considered Options

- **Keep Seatbelt denying `~/Library/Keychains` (previous)**: Preserved a blanket credential-tree deny, but made `security default-keychain` fail inside the sandbox so provider CLIs treated a valid login as missing and wrote fallback token files.
- **Run provider processes unsandboxed**: Restores Keychain access the way a local T3 Code server does, but drops kernel enforcement of **Bot** `private/` dirs, `~/.ssh`, and `~/.singularity`.
- **Have the daemon read each provider Keychain item and inject a token**: Keeps Seatbelt Keychain-denied, but is brittle across providers and can split refresh state between Keychain and file storage.
- **Seatbelt Keychain grant with ACP file-tool deny (chosen)**: Lets the sandboxed provider process talk to Security.framework, while `checkPathAccess` / `isHardDeniedPath` still block harness Read/Write and User Layer symlink grants into the Keychain databases.

## Consequences

- Bot and Code Session Seatbelt profiles allow `file-read*` and `file-write*` on `~/Library/Keychains`. Login and token refresh both need writes.
- A sandboxed shell can invoke `/usr/bin/security` against login-Keychain items that `security` is allowed to read. `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.kube`, Cookies, and `~/.singularity` stay Seatbelt-denied.
- User Layer symlink targets that resolve into `~/Library/Keychains` remain excluded from `readOnlyExtraPaths`.
