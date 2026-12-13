# Swappable Storage Repository and Filesystem Source-of-Truth Split

Singularity stores structured application state behind typed Repository interfaces in `packages/storage` (with SQLite via Drizzle in WAL + FTS5 mode as the default adapter), while keeping **Bot** home directories, shared files, **Skills**, **Plugins**, and **Service** source code directly on the local filesystem. This preserves a clean swap boundary for users who want Postgres, LibSQL, or custom persistence without rewriting domain logic, while allowing ACP agents and users to inspect and edit files natively with standard tools.

## Considered Options

- **Direct SQLite/Drizzle queries across the daemon**: Faster to write initially, but couples domain orchestration to SQLite and makes user-swappable persistence impractical.
- **Database-backed virtual filesystem (blobs in SQLite)**: Simplifies cross-bot ACLs, but breaks native ACP agent tooling, Git workflows, and direct user file inspection.
- **Repository-abstracted DB + plain local filesystem (chosen)**: Keeps structured metadata queryable and swappable while treating the local **Workspace** directory as the transparent source of truth for artifacts and files.

## Consequences

- Every storage consumer in `apps/daemon` depends only on `packages/storage` interfaces, never on SQLite-specific APIs directly.
- Sensitive credentials are never stored in either SQLite or Workspace files; they live in the OS Keychain via `SecretStore` and are referenced by opaque IDs in the database.
