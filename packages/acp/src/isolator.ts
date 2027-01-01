import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface IsolationPolicy {
  mode?: 'bot' | 'code_session';
  workspaceRoot: string;
  appInternalRoot: string;
  botHomeDir: string;
  botPrivateDir: string;
  otherBotHomes: string[];
  otherBotPrivateDirs: string[];
  sharedDir: string;
  extraReadWritePaths: string[];
  readOnlyExtraPaths?: string[];
  writableWorktreePaths?: string[];
  readOnlyWorktreePaths?: string[];
  gitMetadataWritePaths?: string[];
  sandboxRuntimeWritePaths?: string[];
  /** Provider-owned runtime/state directories allowed read-write across Seatbelt, ACP fs/*, and Approvals. */
  providerReadWritePaths?: string[];
  /** Conversation attachment directories or delegated single files the Bot may read. */
  conversationReadPaths?: string[];
}

export function buildCodeSessionIsolationPolicy(params: {
  workspaceRoot: string;
  appInternalRoot: string;
  writableWorktreePaths: string[];
  readOnlyWorktreePaths: string[];
  readOnlyExtraPaths?: string[];
  gitMetadataWritePaths?: string[];
  sandboxRuntimeWritePaths?: string[];
  providerReadWritePaths?: string[];
  conversationReadPaths?: string[];
  botHomeDir?: string;
  botPrivateDir?: string;
  sharedDir?: string;
  otherBotHomes?: string[];
  otherBotPrivateDirs?: string[];
}): IsolationPolicy {
  return {
    mode: 'code_session',
    workspaceRoot: params.workspaceRoot,
    appInternalRoot: params.appInternalRoot,
    botHomeDir: params.botHomeDir ?? '',
    botPrivateDir: params.botPrivateDir ?? '',
    otherBotHomes: params.otherBotHomes ?? [],
    otherBotPrivateDirs: params.otherBotPrivateDirs ?? [],
    sharedDir: params.sharedDir ?? '',
    extraReadWritePaths: [],
    writableWorktreePaths: params.writableWorktreePaths,
    readOnlyWorktreePaths: params.readOnlyWorktreePaths,
    ...(params.readOnlyExtraPaths && params.readOnlyExtraPaths.length > 0
      ? { readOnlyExtraPaths: params.readOnlyExtraPaths }
      : {}),
    ...(params.gitMetadataWritePaths && params.gitMetadataWritePaths.length > 0
      ? { gitMetadataWritePaths: params.gitMetadataWritePaths }
      : {}),
    ...(params.sandboxRuntimeWritePaths
      ? { sandboxRuntimeWritePaths: params.sandboxRuntimeWritePaths }
      : {}),
    ...(params.providerReadWritePaths && params.providerReadWritePaths.length > 0
      ? { providerReadWritePaths: params.providerReadWritePaths }
      : {}),
    ...(params.conversationReadPaths && params.conversationReadPaths.length > 0
      ? { conversationReadPaths: params.conversationReadPaths }
      : {}),
  };
}

export interface WrappedSpawnCommand {
  command: string;
  args: string[];
  cleanup?: () => void;
}

export interface ExecutionIsolator {
  readonly kind: 'macos-seatbelt' | 'linux-bwrap' | 'noop';
  wrapSpawn(command: string, args: string[], policy: IsolationPolicy): WrappedSpawnCommand;
}

export class NoopIsolator implements ExecutionIsolator {
  public readonly kind = 'noop' as const;

  wrapSpawn(command: string, args: string[]): WrappedSpawnCommand {
    return { command, args };
  }
}

export class SymlinkLoopError extends Error {
  constructor(targetPath: string) {
    super(`Symlink loop detected while resolving path: ${targetPath}`);
    this.name = 'SymlinkLoopError';
  }
}

function escapeSeatbeltString(value: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new Error(`Invalid control character in Seatbelt path: ${JSON.stringify(value)}`);
  }
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function escapeSeatbeltRegex(value: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new Error(`Invalid control character in Seatbelt regex path: ${JSON.stringify(value)}`);
  }
  return value.replace(/[.*+?^${}()|[\]\\"]/g, '\\$&');
}

function expandCanonicalPaths(dirs: string[]): string[] {
  const unique = new Set<string>();
  for (const dir of dirs) {
    if (!dir) continue;
    const abs = path.resolve(dir);
    unique.add(abs);
    try {
      const real = resolveRealPathSafe(abs);
      unique.add(real);
    } catch {
      // Keep absolute path if symlink resolution fails
    }
  }
  return Array.from(unique);
}

export const HARD_DENIED_SYSTEM_LITERALS = [
  '/etc/passwd',
  '/etc/master.passwd',
  '/etc/shadow',
  '/etc/sudoers',
] as const;

/**
 * Personal / credential trees a Node ACP agent does not need in order to boot.
 * Do not deny $HOME itself: Node realpath/module resolution lstats every
 * ancestor of cwd, including the home directory node.
 *
 * `~/Library/Keychains` stays in this list so ACP file tools and User Layer
 * symlink grants cannot read keychain databases. Seatbelt does not deny it:
 * provider CLIs need Security.framework read/write on the login keychain.
 */
function sensitiveHostReadDenyPaths(): { subpaths: string[]; literals: string[] } {
  const home = os.homedir();
  return {
    subpaths: [
      path.join(home, '.ssh'),
      path.join(home, '.gnupg'),
      path.join(home, '.aws'),
      path.join(home, '.kube'),
      path.join(home, '.docker'),
      path.join(home, 'Documents'),
      path.join(home, 'Desktop'),
      path.join(home, 'Downloads'),
      path.join(home, 'Pictures'),
      path.join(home, 'Movies'),
      path.join(home, 'Library', 'Keychains'),
      path.join(home, 'Library', 'Cookies'),
    ],
    literals: [path.join(home, '.netrc')],
  };
}

export function getHardDeniedHostRoots(opts?: {
  appInternalRoot?: string;
  workspaceRoot?: string;
}): { subpaths: string[]; literals: string[] } {
  const home = os.homedir();
  const sensitive = sensitiveHostReadDenyPaths();
  const defaultSingularityRoot = path.join(home, '.singularity');
  const defaultWorkspaceRoot = path.join(home, 'Singularity');

  const subpaths = Array.from(
    new Set(
      [
        ...sensitive.subpaths,
        defaultSingularityRoot,
        ...(opts?.appInternalRoot ? [opts.appInternalRoot] : []),
        opts?.workspaceRoot || defaultWorkspaceRoot,
      ].filter(Boolean),
    ),
  );
  const literals = Array.from(new Set([...sensitive.literals, ...HARD_DENIED_SYSTEM_LITERALS]));
  return { subpaths, literals };
}

export interface DangerousSandboxRootOptions {
  appInternalRoot?: string;
  workspaceRoot?: string;
  /** Allow Singularity-managed subdirs under appInternalRoot (worktrees/<projectId>/<slug> and agent-scratch/<id>). */
  allowManagedAppInternalSubdirs?: boolean;
  /** Allow <workspaceRoot>/shared (used internally by repo-less Code Sessions). */
  allowWorkspaceSharedDir?: boolean;
  /**
   * Allow granted Workspace Bot/service roots (`bots/<slug>`, `services`) used by
   * Bot-linked Code Sessions. Exact directory roots only — not `bots/` itself.
   */
  allowWorkspaceLinkedBotPaths?: boolean;
}

export type SandboxRootSafetyResult =
  { safe: true; resolved: string } | { safe: false; reason: string };

function isManagedAppInternalSubpath(resolvedCandidate: string, appInternalRoot: string): boolean {
  if (!appInternalRoot) return false;
  let realInternal: string;
  try {
    realInternal = resolveRealPathSafe(appInternalRoot);
  } catch {
    return false;
  }

  const worktreesRoot = path.join(realInternal, 'worktrees');
  if (isStrictSubpath(resolvedCandidate, worktreesRoot)) {
    const rel = path.relative(worktreesRoot, resolvedCandidate);
    const segments = rel.split(path.sep).filter(Boolean);
    if (segments.length >= 2) {
      return true;
    }
  }

  const scratchRoot = path.join(realInternal, 'agent-scratch');
  if (isStrictSubpath(resolvedCandidate, scratchRoot)) {
    const rel = path.relative(scratchRoot, resolvedCandidate);
    const segments = rel.split(path.sep).filter(Boolean);
    if (segments.length >= 1) {
      return true;
    }
  }

  return false;
}

/**
 * Validates that a candidate sandbox root (`cwd`, `projectRootPath`, `worktreePath`, etc.)
 * is NOT the filesystem root (`/`), user home root (`~` or its ancestors), or equal to,
 * inside, or an ancestor of `appInternalRoot` (`~/.singularity`), `workspaceRoot`
 * (`~/Singularity`), or any sensitive host credential/personal directory.
 */
export function checkSandboxRootSafety(
  candidatePath: string,
  opts?: DangerousSandboxRootOptions,
): SandboxRootSafetyResult {
  const trimmed = candidatePath.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) {
    return {
      safe: false,
      reason: 'Sandbox root path is empty or contains invalid control characters.',
    };
  }

  let resolved: string;
  try {
    resolved = resolveRealPathSafe(expandLeadingTilde(trimmed));
  } catch (err) {
    return {
      safe: false,
      reason: err instanceof Error ? err.message : `Unable to resolve path "${trimmed}".`,
    };
  }

  // Reject filesystem root (/)
  if (resolved === path.dirname(resolved)) {
    return {
      safe: false,
      reason: 'Filesystem root cannot be used as a working directory or sandbox root.',
    };
  }

  // Reject user home root (~) and any ancestor of it (e.g. /Users)
  try {
    const resolvedHome = resolveRealPathSafe(os.homedir());
    if (isSubpath(resolvedHome, resolved)) {
      return {
        safe: false,
        reason: 'Home directory or an ancestor of it cannot be used as a working directory.',
      };
    }
  } catch {
    return {
      safe: false,
      reason: `Unable to verify path "${trimmed}" against home directory.`,
    };
  }

  const home = os.homedir();
  const defaultSingularityRoot = path.join(home, '.singularity');
  const appInternalRoots = Array.from(
    new Set([opts?.appInternalRoot, defaultSingularityRoot].filter((v): v is string => Boolean(v))),
  );

  for (const internalRoot of appInternalRoots) {
    let resolvedInternal: string;
    try {
      resolvedInternal = resolveRealPathSafe(internalRoot);
    } catch {
      resolvedInternal = path.resolve(internalRoot);
    }

    if (
      opts?.allowManagedAppInternalSubdirs &&
      isManagedAppInternalSubpath(resolved, resolvedInternal)
    ) {
      continue;
    }

    if (isSubpath(resolved, resolvedInternal) || isSubpath(resolvedInternal, resolved)) {
      return {
        safe: false,
        reason: `Path "${trimmed}" overlaps Singularity internal directory "${internalRoot}" and cannot be used.`,
      };
    }
  }

  const workspaceRoot = opts?.workspaceRoot || path.join(home, 'Singularity');
  if (workspaceRoot) {
    let resolvedWorkspace: string;
    try {
      resolvedWorkspace = resolveRealPathSafe(workspaceRoot);
    } catch {
      resolvedWorkspace = path.resolve(workspaceRoot);
    }

    const sharedDir = path.join(resolvedWorkspace, 'shared');
    const isAllowedShared =
      Boolean(opts?.allowWorkspaceSharedDir) && matchesLiteralPath(resolved, sharedDir);
    const isAllowedLinkedBotPath =
      Boolean(opts?.allowWorkspaceLinkedBotPaths) &&
      isWorkspaceLinkedBotGrantRoot(resolved, resolvedWorkspace);

    if (
      !isAllowedShared &&
      !isAllowedLinkedBotPath &&
      (isSubpath(resolved, resolvedWorkspace) || isSubpath(resolvedWorkspace, resolved))
    ) {
      return {
        safe: false,
        reason: `Path "${trimmed}" overlaps Singularity Workspace "${workspaceRoot}" and cannot be used.`,
      };
    }
  }

  const sensitive = sensitiveHostReadDenyPaths();
  for (const sub of sensitive.subpaths) {
    if (!sub) continue;
    let resolvedSub: string;
    try {
      resolvedSub = resolveRealPathSafe(sub);
    } catch {
      resolvedSub = path.resolve(sub);
    }
    if (isSubpath(resolved, resolvedSub) || isSubpath(resolvedSub, resolved)) {
      return {
        safe: false,
        reason: `Path "${trimmed}" overlaps protected host directory "${sub}" and cannot be used.`,
      };
    }
  }

  for (const lit of [...sensitive.literals, ...HARD_DENIED_SYSTEM_LITERALS]) {
    if (!lit) continue;
    let resolvedLit: string;
    try {
      resolvedLit = resolveRealPathSafe(lit);
    } catch {
      resolvedLit = path.resolve(lit);
    }
    if (matchesLiteralPath(resolved, resolvedLit) || isSubpath(resolvedLit, resolved)) {
      return {
        safe: false,
        reason: `Path "${trimmed}" overlaps protected host path "${lit}" and cannot be used.`,
      };
    }
  }

  return { safe: true, resolved };
}

export function isDangerousSandboxRoot(
  candidatePath: string,
  opts?: DangerousSandboxRootOptions,
): boolean {
  return !checkSandboxRootSafety(candidatePath, opts).safe;
}

function resolveSafeWorktreeSeatbeltPaths(
  rawPaths: readonly string[] | undefined,
  policy: IsolationPolicy,
): string[] {
  if (!rawPaths || rawPaths.length === 0) return [];
  const safeRoots: string[] = [];
  const safetyOpts: DangerousSandboxRootOptions = {
    appInternalRoot: policy.appInternalRoot,
    workspaceRoot: policy.workspaceRoot,
    allowManagedAppInternalSubdirs: true,
    allowWorkspaceSharedDir: policy.mode === 'code_session',
    allowWorkspaceLinkedBotPaths: policy.mode === 'code_session',
  };
  for (const raw of rawPaths) {
    if (!raw) continue;
    escapeSeatbeltString(raw);
    if (checkSandboxRootSafety(raw, safetyOpts).safe) {
      safeRoots.push(raw);
    }
  }
  return expandCanonicalPaths(safeRoots);
}

function loginKeychainDirs(): string[] {
  return expandCanonicalPaths([path.join(os.homedir(), 'Library', 'Keychains')]);
}

function seatbeltSensitiveReadDenySubpaths(): string[] {
  const keychainDirs = new Set(loginKeychainDirs().map((dir) => normalizeForComparison(dir)));
  return sensitiveHostReadDenyPaths().subpaths.filter((subpath) => {
    const candidates = expandCanonicalPaths([subpath]);
    return !candidates.some((candidate) => keychainDirs.has(normalizeForComparison(candidate)));
  });
}

/**
 * Provider CLIs store OAuth logins in the macOS login keychain. Seatbelt must
 * allow Security.framework to read and write `~/Library/Keychains`; a read-only
 * grant is not enough for login or token refresh. ACP `checkPathAccess` still
 * denies these paths so harness Read/Write cannot dump `login.keychain-db`.
 */
function appendLoginKeychainSeatbeltRules(lines: string[]): void {
  for (const resolved of loginKeychainDirs()) {
    lines.push(`(allow file-read* file-write* (subpath "${escapeSeatbeltString(resolved)}"))`);
  }
}

/**
 * Last-match-wins Seatbelt denies for credential/personal host trees and
 * sensitive `/etc` files. Login Keychains stay omitted so the later Keychain
 * grant can remain in effect.
 */
function appendSeatbeltSensitiveHardDenies(lines: string[]): void {
  const sensitive = sensitiveHostReadDenyPaths();
  for (const resolved of expandCanonicalPaths(seatbeltSensitiveReadDenySubpaths())) {
    lines.push(`(deny file-read* file-write* (subpath "${escapeSeatbeltString(resolved)}"))`);
  }
  for (const resolved of expandCanonicalPaths(sensitive.literals)) {
    lines.push(`(deny file-read* file-write* (literal "${escapeSeatbeltString(resolved)}"))`);
  }
  for (const resolved of expandCanonicalPaths([...HARD_DENIED_SYSTEM_LITERALS])) {
    lines.push(`(deny file-read* file-write* (literal "${escapeSeatbeltString(resolved)}"))`);
  }
}

function seatbeltGrantContainsHardDeniedRoot(
  resolvedGrant: string,
  policy: IsolationPolicy,
): boolean {
  const sensitive = sensitiveHostReadDenyPaths();
  const protectedRoots = [
    ...sensitive.subpaths,
    ...sensitive.literals,
    ...HARD_DENIED_SYSTEM_LITERALS,
    policy.appInternalRoot,
    ...(policy.otherBotPrivateDirs ?? []),
  ].filter(Boolean);

  for (const root of protectedRoots) {
    try {
      const resolvedRoot = resolveRealPathSafe(root);
      if (
        isSubpath(resolvedRoot, resolvedGrant) &&
        !matchesLiteralPath(resolvedGrant, resolvedRoot)
      ) {
        return true;
      }
    } catch {
      // Ignore unresolvable optional roots
    }
  }
  return false;
}

function isUnsafeSeatbeltGrantPath(candidate: string, policy: IsolationPolicy): boolean {
  if (!candidate) return true;
  let resolved: string;
  try {
    resolved = resolveRealPathSafe(candidate);
  } catch {
    return true;
  }
  return (
    isHardDeniedPath(resolved, policy) || seatbeltGrantContainsHardDeniedRoot(resolved, policy)
  );
}

function resolveSafeGitMetadataSeatbeltPaths(
  gitMetadataWritePaths: string[] | undefined,
  policy: IsolationPolicy,
): string[] {
  const safe: string[] = [];
  for (const raw of gitMetadataWritePaths ?? []) {
    if (!raw) continue;
    escapeSeatbeltString(raw);
    if (!isUnsafeSeatbeltGrantPath(raw, policy)) {
      safe.push(raw);
    }
  }
  return expandCanonicalPaths(safe);
}

function appendMountedWorktreeSeatbeltRules(lines: string[], policy: IsolationPolicy): void {
  const readOnlyRoots = resolveSafeWorktreeSeatbeltPaths(policy.readOnlyWorktreePaths, policy);
  const writableRoots = resolveSafeWorktreeSeatbeltPaths(policy.writableWorktreePaths, policy);
  appendAncestorMetadataAllows(lines, policy.appInternalRoot, [...readOnlyRoots, ...writableRoots]);

  for (const resolved of readOnlyRoots) {
    lines.push(`(deny file-write* (subpath "${escapeSeatbeltString(resolved)}"))`);
    lines.push(`(allow file-read* (subpath "${escapeSeatbeltString(resolved)}"))`);
  }

  for (const resolved of writableRoots) {
    lines.push(`(allow file-read* file-write* (subpath "${escapeSeatbeltString(resolved)}"))`);
  }
}

/**
 * Seatbelt is last-match-wins. Re-apply hard denies after every later allow
 * (runtime/extra reallows, worktrees, git metadata, attachments, compaction,
 * Keychain) so poisoned grants cannot reopen sensitive trees.
 *
 * Managed worktrees live under `appInternalRoot`, so they are re-granted after
 * the internal deny and before the final sensitive denies.
 */
function appendLastMatchIsolationDenies(lines: string[], policy: IsolationPolicy): void {
  if (policy.appInternalRoot) {
    for (const resolved of expandCanonicalPaths([policy.appInternalRoot])) {
      lines.push(`(deny file-read* file-write* (subpath "${escapeSeatbeltString(resolved)}"))`);
    }
  }

  for (const resolved of expandCanonicalPaths(policy.otherBotPrivateDirs ?? [])) {
    lines.push(`(deny file-read* file-write* (subpath "${escapeSeatbeltString(resolved)}"))`);
  }

  if (policy.mode !== 'code_session') {
    for (const resolved of expandCanonicalPaths(policy.otherBotHomes ?? [])) {
      lines.push(`(deny file-write* (subpath "${escapeSeatbeltString(resolved)}"))`);
    }
  }

  appendMountedWorktreeSeatbeltRules(lines, policy);

  // Worktree allows would otherwise reopen writes to `.git/hooks` and `.git/config`
  // when the git dir lives inside a writable mount. Re-apply scoped git grants last.
  if (policy.mode === 'code_session') {
    appendGitMetadataSeatbeltRules(lines, policy.gitMetadataWritePaths, policy);
  }

  if (hasLinkedBotHome(policy)) {
    if (policy.botPrivateDir) {
      for (const resolved of expandCanonicalPaths([policy.botPrivateDir])) {
        lines.push(`(allow file-read* file-write* (subpath "${escapeSeatbeltString(resolved)}"))`);
      }
    }
    for (const resolved of expandCanonicalPaths(policy.otherBotPrivateDirs ?? [])) {
      lines.push(`(deny file-read* file-write* (subpath "${escapeSeatbeltString(resolved)}"))`);
    }
  }

  appendSeatbeltSensitiveHardDenies(lines);
}

function buildCodeSessionSeatbeltProfile(policy: IsolationPolicy): string {
  const lines: string[] = ['(version 1)', '(allow default)', '(deny file-write*)'];

  // Allow writes to safe system/temp locations, PTY devices, and driver runtime paths
  const allowWriteLiterals = ['/dev/null', '/dev/tty', '/dev/ptmx', '/dev/dtracehelper'];
  for (const lit of allowWriteLiterals) {
    lines.push(`(allow file-write* (literal "${escapeSeatbeltString(lit)}"))`);
  }
  lines.push('(allow file-write* (regex #"^/dev/ttys[0-9]+$"))');

  const allowWriteSubpaths = expandCanonicalPaths([
    '/tmp',
    '/private/tmp',
    '/var/folders',
    '/private/var/folders',
    os.tmpdir(),
    ...(policy.sandboxRuntimeWritePaths ?? []),
  ]);
  for (const resolved of allowWriteSubpaths) {
    lines.push(`(allow file-write* (subpath "${escapeSeatbeltString(resolved)}"))`);
  }

  // Allow provider runtime/state directories (e.g. ~/.gemini, ~/.grok, ~/.claude, ~/.codex)
  // BEFORE readOnlyExtraPaths and all hard-deny rules so last-match-wins keeps credential,
  // internal, and workspace trees strictly denied.
  for (const resolved of resolveSafeProviderSeatbeltPaths(policy)) {
    lines.push(`(allow file-read* file-write* (subpath "${escapeSeatbeltString(resolved)}"))`);
  }

  // Emit readOnlyExtraPaths (e.g., ~/.agents/) BEFORE all hard-deny rules so
  // last-match-wins keeps credential/internal/workspace trees strictly denied
  // while denying writes even if nested under an allowed write root (e.g. /tmp).
  const readOnlyExtraRoots = expandCanonicalPaths(policy.readOnlyExtraPaths ?? []);
  for (const resolved of readOnlyExtraRoots) {
    lines.push(`(deny file-write* (subpath "${escapeSeatbeltString(resolved)}"))`);
    lines.push(`(allow file-read* (subpath "${escapeSeatbeltString(resolved)}"))`);
  }

  // Deny read+write on ~/Singularity/bots, shared, and services (do NOT allow workspaceRoot)
  // unless this Code Session is linked to a Bot and inherits that Bot's Workspace grants.
  if (policy.workspaceRoot && !hasLinkedBotHome(policy)) {
    const denyWorkspaceTrees = expandCanonicalPaths([
      path.join(policy.workspaceRoot, 'bots'),
      path.join(policy.workspaceRoot, 'shared'),
      path.join(policy.workspaceRoot, 'services'),
    ]);
    for (const resolved of denyWorkspaceTrees) {
      lines.push(`(deny file-read* file-write* (subpath "${escapeSeatbeltString(resolved)}"))`);
    }

    // Re-allow ONLY explicitly granted enabled Workspace Skill directories strictly inside
    // <workspaceRoot>/shared/skills/ (AFTER denying shared/, BEFORE sensitive-host and
    // appInternalRoot denies so those hard denies always win). Emit exact ancestor
    // file-read-metadata literals for shared/ and shared/skills/ so realpath/lstat works
    // without allowing listing shared/ or reading sibling files.
    if (policy.readOnlyExtraPaths && policy.readOnlyExtraPaths.length > 0) {
      const sharedDir = path.join(policy.workspaceRoot, 'shared');
      const sharedSkillsDir = path.join(sharedDir, 'skills');
      const sharedSkillsRoots = expandCanonicalPaths([sharedSkillsDir]);
      const isLexicallyStrictInsideSharedSkills = (absPath: string): boolean => {
        const normCandidate = normalizeForComparison(absPath);
        return sharedSkillsRoots.some((root) => {
          const normRoot = normalizeForComparison(root);
          const prefix = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`;
          return normCandidate.startsWith(prefix);
        });
      };

      const verifiedSkillSubpaths: string[] = [];
      const verifiedSkillSymlinkLiterals: string[] = [];
      const ancestorTargets: string[] = [];

      for (const rawExtra of policy.readOnlyExtraPaths) {
        if (!rawExtra) continue;
        const absExtra = path.resolve(rawExtra);
        let realExtra: string;
        try {
          realExtra = resolveRealPathSafe(absExtra);
        } catch {
          continue;
        }
        if (isHardDeniedPath(realExtra, policy)) {
          continue;
        }

        if (isStrictSubpath(realExtra, sharedSkillsDir)) {
          verifiedSkillSubpaths.push(absExtra);
          ancestorTargets.push(absExtra, realExtra);
        } else if (isLexicallyStrictInsideSharedSkills(absExtra)) {
          verifiedSkillSymlinkLiterals.push(absExtra);
          try {
            const parentReal = resolveRealPathSafe(path.dirname(absExtra));
            const canonicalLink = path.join(parentReal, path.basename(absExtra));
            verifiedSkillSymlinkLiterals.push(canonicalLink);
            ancestorTargets.push(absExtra, canonicalLink);
          } catch {
            ancestorTargets.push(absExtra);
          }
        }
      }

      if (ancestorTargets.length > 0) {
        appendAncestorMetadataAllows(lines, sharedDir, expandCanonicalPaths(ancestorTargets));
      }
      for (const lit of Array.from(new Set(verifiedSkillSymlinkLiterals))) {
        lines.push(`(allow file-read* (literal "${escapeSeatbeltString(lit)}"))`);
      }
      for (const resolved of expandCanonicalPaths(verifiedSkillSubpaths)) {
        lines.push(`(deny file-write* (subpath "${escapeSeatbeltString(resolved)}"))`);
        lines.push(`(allow file-read* (subpath "${escapeSeatbeltString(resolved)}"))`);
      }
    }
  }

  if (policy.workspaceRoot && hasLinkedBotHome(policy)) {
    for (const resolved of expandCanonicalPaths([policy.workspaceRoot])) {
      lines.push(`(allow file-read* (subpath "${escapeSeatbeltString(resolved)}"))`);
    }
    const botsDir = path.join(policy.workspaceRoot, 'bots');
    for (const resolved of expandCanonicalPaths([botsDir])) {
      lines.push(`(deny file-write* (subpath "${escapeSeatbeltString(resolved)}"))`);
      lines.push(
        `(deny file-read* file-write* (regex #"^${escapeSeatbeltRegex(resolved)}/[^/]+/private(/|$)"))`,
      );
    }
    for (const resolved of expandCanonicalPaths(
      [
        policy.botHomeDir,
        policy.botPrivateDir,
        policy.sharedDir,
        workspaceServicesDir(policy),
      ].filter(Boolean),
    )) {
      lines.push(`(allow file-read* file-write* (subpath "${escapeSeatbeltString(resolved)}"))`);
    }
    for (const resolved of expandCanonicalPaths(policy.otherBotPrivateDirs ?? [])) {
      lines.push(`(deny file-read* file-write* (subpath "${escapeSeatbeltString(resolved)}"))`);
    }
    for (const resolved of expandCanonicalPaths(policy.otherBotHomes ?? [])) {
      lines.push(`(deny file-write* (subpath "${escapeSeatbeltString(resolved)}"))`);
      lines.push(`(allow file-read* (subpath "${escapeSeatbeltString(resolved)}"))`);
    }
  }

  // Deny credential/personal host trees and sensitive /etc files.
  // Login Keychains are omitted here and granted at the end of the profile.
  const sensitive = sensitiveHostReadDenyPaths();
  for (const resolved of expandCanonicalPaths(seatbeltSensitiveReadDenySubpaths())) {
    lines.push(`(deny file-read* (subpath "${escapeSeatbeltString(resolved)}"))`);
    lines.push(`(deny file-write* (subpath "${escapeSeatbeltString(resolved)}"))`);
  }
  for (const resolved of expandCanonicalPaths(sensitive.literals)) {
    lines.push(`(deny file-read* (literal "${escapeSeatbeltString(resolved)}"))`);
    lines.push(`(deny file-write* (literal "${escapeSeatbeltString(resolved)}"))`);
  }
  for (const resolved of expandCanonicalPaths([...HARD_DENIED_SYSTEM_LITERALS])) {
    lines.push(`(deny file-read* (literal "${escapeSeatbeltString(resolved)}"))`);
    lines.push(`(deny file-write* (literal "${escapeSeatbeltString(resolved)}"))`);
  }

  // Deny read+write on appInternalRoot (SQLite DB, secrets, daemon token, etc.)
  if (policy.appInternalRoot) {
    for (const resolved of expandCanonicalPaths([policy.appInternalRoot])) {
      lines.push(`(deny file-read* file-write* (subpath "${escapeSeatbeltString(resolved)}"))`);
    }
  }

  // CRITICAL LAST-MATCH-WINS ORDERING: re-allow mounted worktrees AFTER appInternalRoot
  // and sensitive-path deny rules because managed worktrees live under
  // <appInternalRoot>/worktrees/<projectId>/<slug>/.
  // Filter out any dangerous/hard-denied roots defensively so misconfigured writableRoots
  // can never override appInternalRoot or sensitive host denies.
  appendMountedWorktreeSeatbeltRules(lines, policy);

  if (hasLinkedBotHome(policy)) {
    if (policy.botPrivateDir) {
      for (const resolved of expandCanonicalPaths([policy.botPrivateDir])) {
        lines.push(`(allow file-read* file-write* (subpath "${escapeSeatbeltString(resolved)}"))`);
      }
    }
    for (const resolved of expandCanonicalPaths(policy.otherBotPrivateDirs ?? [])) {
      lines.push(`(deny file-read* file-write* (subpath "${escapeSeatbeltString(resolved)}"))`);
    }
  }

  // Defense-in-depth denies for sensitive credential/personal host trees and system literals
  // AFTER writable/read-only worktree subpath rules so last-match-wins keeps them denied
  // until later git/attachment/compaction/Keychain grants. Those grants are followed by
  // appendLastMatchIsolationDenies so they cannot reopen hard-denied trees.
  appendSeatbeltSensitiveHardDenies(lines);

  // Linked git worktrees store index/refs/objects/logs in the repo's common .git dir.
  // Allow scoped writes there while keeping hooks/ and config write-denied (last-match-wins)
  // so a sandboxed agent cannot plant host-executed hooks or rewrite remotes/helpers.
  appendGitMetadataSeatbeltRules(lines, policy.gitMetadataWritePaths, policy);
  appendConversationAttachmentSeatbeltRules(lines, policy);
  appendGrokCompactionSeatbeltRules(lines, policy);
  appendLoginKeychainSeatbeltRules(lines);
  appendLastMatchIsolationDenies(lines, policy);

  return `${lines.join('\n')}\n`;
}

/**
 * Allows `file-read-metadata` (`lstat` traversal) only on exact ancestor directories
 * between `appInternalRoot` and a mounted worktree (e.g., `~/.singularity`,
 * `~/.singularity/worktrees`, `~/.singularity/worktrees/<projectId>`).
 * Does NOT allow listing those directories or reading any sibling files (like SQLite DB).
 */
function appendAncestorMetadataAllows(
  lines: string[],
  appInternalRoot: string,
  targetPaths: string[],
): void {
  if (!appInternalRoot || targetPaths.length === 0) return;
  const internalRoots = expandCanonicalPaths([appInternalRoot]);
  const allowedLiterals = new Set<string>();

  for (const internalRoot of internalRoots) {
    const prefix = internalRoot.endsWith(path.sep) ? internalRoot : `${internalRoot}${path.sep}`;
    const normInternal = normalizeForComparison(internalRoot);
    const normPrefix = normalizeForComparison(prefix);

    for (const target of targetPaths) {
      const normTarget = normalizeForComparison(target);
      if (!normTarget.startsWith(normPrefix)) continue;
      let cursor = path.dirname(target);
      while (cursor !== path.dirname(cursor)) {
        const normCursor = normalizeForComparison(cursor);
        if (normCursor === normInternal) {
          allowedLiterals.add(cursor);
          break;
        }
        if (!normCursor.startsWith(normPrefix)) break;
        allowedLiterals.add(cursor);
        cursor = path.dirname(cursor);
      }
    }
  }

  for (const literalPath of allowedLiterals) {
    lines.push(`(allow file-read-metadata (literal "${escapeSeatbeltString(literalPath)}"))`);
  }
}

function appendGitMetadataSeatbeltRules(
  lines: string[],
  gitMetadataWritePaths: string[] | undefined,
  policy: IsolationPolicy,
): void {
  const gitDirs = resolveSafeGitMetadataSeatbeltPaths(gitMetadataWritePaths, policy);
  for (const resolved of gitDirs) {
    lines.push(`(allow file-read* file-write* (subpath "${escapeSeatbeltString(resolved)}"))`);
    lines.push(
      `(deny file-write* (subpath "${escapeSeatbeltString(path.join(resolved, 'hooks'))}"))`,
    );
    lines.push(
      `(deny file-write* (literal "${escapeSeatbeltString(path.join(resolved, 'config'))}"))`,
    );
    lines.push(
      `(deny file-write* (literal "${escapeSeatbeltString(path.join(resolved, 'config.lock'))}"))`,
    );
  }
}

export function buildSeatbeltProfile(policy: IsolationPolicy): string {
  if (policy.mode === 'code_session') {
    return buildCodeSessionSeatbeltProfile(policy);
  }

  const lines: string[] = ['(version 1)', '(allow default)', '(deny file-write*)'];

  // Explicitly allow writes to safe system/temp locations, PTY devices, and granted Workspace paths
  const allowWriteLiterals = ['/dev/null', '/dev/tty', '/dev/ptmx', '/dev/dtracehelper'];
  for (const lit of allowWriteLiterals) {
    lines.push(`(allow file-write* (literal "${escapeSeatbeltString(lit)}"))`);
  }
  lines.push('(allow file-write* (regex #"^/dev/ttys[0-9]+$"))');

  const allowWriteSubpaths = expandCanonicalPaths([
    '/tmp',
    '/private/tmp',
    '/var/folders',
    '/private/var/folders',
    os.tmpdir(),
    policy.botHomeDir,
    policy.botPrivateDir,
    policy.sharedDir,
    workspaceServicesDir(policy),
    ...policy.extraReadWritePaths,
    ...(policy.sandboxRuntimeWritePaths ?? []),
  ]);
  for (const resolved of allowWriteSubpaths) {
    lines.push(`(allow file-write* (subpath "${escapeSeatbeltString(resolved)}"))`);
  }

  // Allow provider runtime/state directories BEFORE readOnlyExtraPaths, peer Bot,
  // appInternalRoot, and sensitive-host denies so hard denies always win.
  for (const resolved of resolveSafeProviderSeatbeltPaths(policy)) {
    lines.push(`(allow file-read* file-write* (subpath "${escapeSeatbeltString(resolved)}"))`);
  }

  // Emit readOnlyExtraPaths (e.g., ~/.agents/) BEFORE all hard-deny rules and do NOT
  // include them in reallowReadSubpaths so last-match-wins keeps hard-denied trees
  // strictly denied while denying writes even if nested under an allowed write root.
  const readOnlyExtraRoots = expandCanonicalPaths(policy.readOnlyExtraPaths ?? []);
  for (const resolved of readOnlyExtraRoots) {
    lines.push(`(deny file-write* (subpath "${escapeSeatbeltString(resolved)}"))`);
    lines.push(`(allow file-read* (subpath "${escapeSeatbeltString(resolved)}"))`);
  }

  // Deny reading or writing any Bot's private/ directory (including future Bots),
  // then re-allow this Bot's own private/ directory.
  const botsDir = path.join(policy.workspaceRoot, 'bots');
  for (const resolved of expandCanonicalPaths([botsDir])) {
    lines.push(`(deny file-write* (subpath "${escapeSeatbeltString(resolved)}"))`);
    lines.push(
      `(deny file-read* file-write* (regex #"^${escapeSeatbeltRegex(resolved)}/[^/]+/private(/|$)"))`,
    );
  }
  for (const resolved of expandCanonicalPaths([policy.botHomeDir, policy.botPrivateDir])) {
    lines.push(`(allow file-read* file-write* (subpath "${escapeSeatbeltString(resolved)}"))`);
  }

  // Explicit final denies (last matching rule wins in macOS Seatbelt SBPL)
  const denyReadWriteDirs = expandCanonicalPaths([
    policy.appInternalRoot,
    ...policy.otherBotPrivateDirs,
  ]);

  for (const resolved of denyReadWriteDirs) {
    lines.push(`(deny file-read* file-write* (subpath "${escapeSeatbeltString(resolved)}"))`);
  }

  const denyWriteDirs = expandCanonicalPaths(policy.otherBotHomes);
  for (const resolved of denyWriteDirs) {
    lines.push(`(deny file-write* (subpath "${escapeSeatbeltString(resolved)}"))`);
  }

  // Host-wide default still allows most of $HOME (agents must lstat it to boot).
  // Deny only credential/personal trees, then re-allow Workspace + granted paths
  // in case the Workspace lives under one of those trees.
  // Login Keychains are omitted here and granted at the end of the profile.
  const sensitive = sensitiveHostReadDenyPaths();
  for (const resolved of expandCanonicalPaths(seatbeltSensitiveReadDenySubpaths())) {
    lines.push(`(deny file-read* (subpath "${escapeSeatbeltString(resolved)}"))`);
    lines.push(`(deny file-write* (subpath "${escapeSeatbeltString(resolved)}"))`);
  }
  for (const resolved of expandCanonicalPaths(sensitive.literals)) {
    lines.push(`(deny file-read* (literal "${escapeSeatbeltString(resolved)}"))`);
    lines.push(`(deny file-write* (literal "${escapeSeatbeltString(resolved)}"))`);
  }
  for (const resolved of expandCanonicalPaths([...HARD_DENIED_SYSTEM_LITERALS])) {
    lines.push(`(deny file-read* (literal "${escapeSeatbeltString(resolved)}"))`);
    lines.push(`(deny file-write* (literal "${escapeSeatbeltString(resolved)}"))`);
  }

  const reallowReadSubpaths = expandCanonicalPaths([
    policy.workspaceRoot,
    policy.botHomeDir,
    policy.botPrivateDir,
    policy.sharedDir,
    workspaceServicesDir(policy),
    ...policy.otherBotHomes,
    ...policy.extraReadWritePaths,
    ...(policy.sandboxRuntimeWritePaths ?? []),
  ]);
  for (const resolved of reallowReadSubpaths) {
    lines.push(`(allow file-read* (subpath "${escapeSeatbeltString(resolved)}"))`);
  }

  // Last-match-wins: explicitly grant read-only or read-write access to attached Code Session
  // Worktrees / Project roots (including managed worktrees under <appInternalRoot>/worktrees/...).
  appendMountedWorktreeSeatbeltRules(lines, policy);

  appendConversationAttachmentSeatbeltRules(lines, policy);
  appendGrokCompactionSeatbeltRules(lines, policy);
  appendLoginKeychainSeatbeltRules(lines);
  // Re-deny sensitive trees after runtime/extra reallows, worktrees, attachments,
  // compaction, and Keychain grants so later allows cannot reopen hard-denied paths.
  appendLastMatchIsolationDenies(lines, policy);

  return `${lines.join('\n')}\n`;
}

function appendConversationAttachmentSeatbeltRules(lines: string[], policy: IsolationPolicy): void {
  if (!policy.workspaceRoot) return;
  const conversationsRoot = path.join(policy.workspaceRoot, 'conversations');
  const codeSessionsRoot = path.join(policy.workspaceRoot, 'code-sessions');
  for (const resolved of expandCanonicalPaths([conversationsRoot, codeSessionsRoot])) {
    lines.push(`(deny file-read* file-write* (subpath "${escapeSeatbeltString(resolved)}"))`);
  }
  const allowed = expandCanonicalPaths(policy.conversationReadPaths ?? []);
  appendAncestorMetadataAllows(lines, conversationsRoot, allowed);
  appendAncestorMetadataAllows(lines, codeSessionsRoot, allowed);
  for (const resolved of allowed) {
    lines.push(`(deny file-write* (subpath "${escapeSeatbeltString(resolved)}"))`);
    lines.push(`(allow file-read* (subpath "${escapeSeatbeltString(resolved)}"))`);
    lines.push(`(deny file-write* (literal "${escapeSeatbeltString(resolved)}"))`);
    lines.push(`(allow file-read* (literal "${escapeSeatbeltString(resolved)}"))`);
  }
}

export class MacOsSeatbeltIsolator implements ExecutionIsolator {
  public readonly kind = 'macos-seatbelt' as const;

  wrapSpawn(command: string, args: string[], policy: IsolationPolicy): WrappedSpawnCommand {
    const profileContent = buildSeatbeltProfile(policy);
    const filename = `singularity-seatbelt-${crypto.randomUUID()}.sb`;
    const profilePath = path.join(os.tmpdir(), filename);
    fs.writeFileSync(profilePath, profileContent, { encoding: 'utf8', mode: 0o600 });

    return {
      command: 'sandbox-exec',
      args: ['-f', profilePath, command, ...args],
      cleanup: () => {
        try {
          fs.rmSync(profilePath, { force: true });
        } catch {
          // Best-effort cleanup of temp seatbelt profile
        }
      },
    };
  }
}

export function createExecutionIsolator(enabled: boolean): ExecutionIsolator {
  if (!enabled) {
    return new NoopIsolator();
  }
  if (process.platform === 'darwin') {
    return new MacOsSeatbeltIsolator();
  }
  return new NoopIsolator();
}

export function detectSeatbeltDenial(stderrLines: string[]): string | undefined {
  for (let i = stderrLines.length - 1; i >= 0; i--) {
    const line = stderrLines[i];
    if (!line) continue;
    const isSandboxExecNotFound =
      line.includes('sandbox-exec') && /No such file or directory|ENOENT/i.test(line);
    if (isSandboxExecNotFound) {
      continue;
    }
    if (
      line.includes('sandbox-exec') ||
      /deny\(\d+\)\s+file-(?:read|write)/i.test(line) ||
      (line.includes('Operation not permitted') && line.includes('EPERM'))
    ) {
      return `Sandbox restriction detected (${line.trim()}). Grant an extraReadWritePath or disable isolation for this Bot if needed.`;
    }
  }
  return undefined;
}

const MAX_SYMLINK_DEPTH = 40;

export function resolveRealPathSafe(
  targetPath: string,
  baseDir?: string,
  visited: Set<string> = new Set(),
): string {
  const absolute = baseDir ? path.resolve(baseDir, targetPath) : path.resolve(targetPath);

  const missingSegments: string[] = [];
  let cursor = absolute;

  while (true) {
    let lstat: fs.Stats | undefined;
    try {
      lstat = fs.lstatSync(cursor);
    } catch {
      lstat = undefined;
    }

    if (lstat) {
      if (lstat.isSymbolicLink() && !fs.existsSync(cursor)) {
        if (visited.has(cursor) || visited.size >= MAX_SYMLINK_DEPTH) {
          throw new SymlinkLoopError(targetPath);
        }
        const nextVisited = new Set(visited);
        nextVisited.add(cursor);
        const linkTarget = fs.readlinkSync(cursor);
        let parentReal = path.dirname(cursor);
        try {
          parentReal = fs.realpathSync(parentReal);
        } catch {
          // Keep dirname if parent cannot be resolved
        }
        const resolvedTarget = path.resolve(parentReal, linkTarget);
        const realTarget = resolveRealPathSafe(resolvedTarget, undefined, nextVisited);
        return missingSegments.length > 0
          ? path.join(realTarget, ...missingSegments.reverse())
          : realTarget;
      }

      let realBase: string;
      try {
        realBase = fs.realpathSync(cursor);
      } catch (err) {
        if (
          err &&
          typeof err === 'object' &&
          'code' in err &&
          (err as { code?: string }).code === 'ELOOP'
        ) {
          throw new SymlinkLoopError(targetPath);
        }
        throw err;
      }
      return missingSegments.length > 0
        ? path.join(realBase, ...missingSegments.reverse())
        : realBase;
    }

    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return absolute;
    }
    missingSegments.push(path.basename(cursor));
    cursor = parent;
  }
}

const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';

function normalizeForComparison(p: string): string {
  return CASE_INSENSITIVE_FS ? p.toLowerCase() : p;
}

/** `<workspaceRoot>/services`, the read-write Service tree beside `shared/` and `bots/`. */
function workspaceServicesDir(policy: IsolationPolicy): string {
  if (!policy.workspaceRoot) return '';
  return path.join(policy.workspaceRoot, 'services');
}

function hasLinkedBotHome(policy: Pick<IsolationPolicy, 'mode' | 'botHomeDir'>): boolean {
  return policy.mode === 'code_session' && Boolean(policy.botHomeDir);
}

function isLinkedBotWritablePath(resolved: string, policy: IsolationPolicy): boolean {
  if (!hasLinkedBotHome(policy)) return false;
  return [policy.botHomeDir, policy.botPrivateDir, policy.sharedDir, workspaceServicesDir(policy)]
    .filter(Boolean)
    .some((root) => isSubpath(resolved, root));
}

/**
 * Exact Workspace grant roots a Bot-linked Code Session may mount:
 * `<workspace>/services` or `<workspace>/bots/<slug>` (not `bots/` itself).
 */
function isWorkspaceLinkedBotGrantRoot(resolvedCandidate: string, workspaceRoot: string): boolean {
  if (!workspaceRoot) return false;
  let resolvedWorkspace: string;
  try {
    resolvedWorkspace = resolveRealPathSafe(workspaceRoot);
  } catch {
    resolvedWorkspace = path.resolve(workspaceRoot);
  }
  const servicesDir = path.join(resolvedWorkspace, 'services');
  if (matchesLiteralPath(resolvedCandidate, servicesDir)) {
    return true;
  }
  const botsDir = path.join(resolvedWorkspace, 'bots');
  let resolvedBots: string;
  try {
    resolvedBots = resolveRealPathSafe(botsDir);
  } catch {
    resolvedBots = path.resolve(botsDir);
  }
  const normCandidate = normalizeForComparison(resolvedCandidate);
  const normBots = normalizeForComparison(resolvedBots);
  const prefix = normBots.endsWith(path.sep) ? normBots : `${normBots}${path.sep}`;
  if (!normCandidate.startsWith(prefix)) return false;
  const segments = normCandidate.slice(prefix.length).split(path.sep).filter(Boolean);
  return segments.length === 1;
}

function isGrantedWorkspacePath(
  resolved: string,
  roots: readonly string[],
  workspaceRoot: string,
): boolean {
  return roots.some((root) => {
    if (!root) return false;
    let resolvedRoot: string;
    try {
      resolvedRoot = resolveRealPathSafe(root);
    } catch {
      resolvedRoot = path.resolve(root);
    }
    if (
      !isWorkspaceLinkedBotGrantRoot(resolvedRoot, workspaceRoot) &&
      !(workspaceRoot && matchesLiteralPath(resolvedRoot, path.join(workspaceRoot, 'shared')))
    ) {
      return false;
    }
    return isSubpath(resolved, resolvedRoot);
  });
}

export function expandLeadingTilde(targetPath: string): string {
  if (targetPath === '~') {
    return os.homedir();
  }
  if (targetPath.startsWith('~/')) {
    return path.join(os.homedir(), targetPath.slice(2));
  }
  return targetPath;
}

function broadProviderContainerRoots(): string[] {
  const home = os.homedir();
  return [
    '/tmp',
    '/private/tmp',
    '/var',
    '/private/var',
    '/var/folders',
    '/private/var/folders',
    os.tmpdir(),
    '/opt',
    '/Applications',
    '/Volumes',
    path.join(home, 'Library', 'Application Support'),
    path.join(home, 'Library', 'Caches'),
    path.join(home, 'Library', 'Preferences'),
    path.join(home, '.config'),
    path.join(home, '.local'),
    path.join(home, '.local', 'share'),
    path.join(home, '.cache'),
  ];
}

const SYSTEM_OS_SUBTREE_DENIES = ['/System', '/usr', '/bin', '/sbin'] as const;

export type ProviderDirValidationResult =
  { valid: true; normalized: string; resolved: string } | { valid: false; reason: string };

/**
 * Validates a user-configured or driver-supplied provider directory path.
 * Accepts absolute paths and `~/...` subpaths while rejecting relative paths,
 * filesystem root, `$HOME` (or its ancestors), broad shared container roots
 * (`/tmp`, `/var`, `~/.config`, `~/Library/Application Support`, etc.),
 * read-only User Layer (`~/.agents`) or read-only mounts, hard-denied
 * credential/internal trees, and ancestors that would expose protected trees.
 */
export function validateProviderDirPath(
  rawPath: string,
  policy?: Partial<
    Pick<
      IsolationPolicy,
      | 'mode'
      | 'workspaceRoot'
      | 'appInternalRoot'
      | 'otherBotPrivateDirs'
      | 'readOnlyExtraPaths'
      | 'readOnlyWorktreePaths'
    >
  >,
): ProviderDirValidationResult {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return { valid: false, reason: 'Provider directory path cannot be empty.' };
  }
  if (/[\r\n\0]/.test(trimmed)) {
    return {
      valid: false,
      reason: 'Provider directory path cannot contain control characters.',
    };
  }
  if (trimmed === '~') {
    return {
      valid: false,
      reason:
        'Home directory (~) cannot be used as a provider directory; specify a subdirectory such as ~/.gemini.',
    };
  }
  if (trimmed.startsWith('~//')) {
    return {
      valid: false,
      reason: `Provider directory "${trimmed}" has an invalid tilde prefix; use ~/ followed by a relative subpath.`,
    };
  }
  if (trimmed.startsWith('~/')) {
    if (trimmed.slice(2).trim().length === 0) {
      return {
        valid: false,
        reason: 'Provider directory must name a subdirectory under ~/.',
      };
    }
  } else if (!path.isAbsolute(trimmed)) {
    return {
      valid: false,
      reason: `Provider directory "${trimmed}" must be an absolute path or start with ~/.`,
    };
  }

  const expanded = expandLeadingTilde(trimmed);
  let resolved: string;
  try {
    resolved = resolveRealPathSafe(expanded);
  } catch (err) {
    return {
      valid: false,
      reason: err instanceof Error ? err.message : `Unable to resolve path "${trimmed}".`,
    };
  }

  if (resolved === path.dirname(resolved)) {
    return {
      valid: false,
      reason: 'Filesystem root cannot be used as a provider directory.',
    };
  }

  try {
    const resolvedHome = resolveRealPathSafe(os.homedir());
    if (isSubpath(resolvedHome, resolved)) {
      return {
        valid: false,
        reason: 'Home directory or an ancestor of it cannot be used as a provider directory.',
      };
    }
  } catch {
    return {
      valid: false,
      reason: `Unable to verify path "${trimmed}" against home directory.`,
    };
  }

  // Reject broad OS/shared container roots themselves (subdirectories like ~/.config/opencode remain valid)
  for (const broadRoot of broadProviderContainerRoots()) {
    if (!broadRoot) continue;
    if (matchesLiteralPath(resolved, broadRoot)) {
      return {
        valid: false,
        reason: `Provider directory "${trimmed}" is too broad; specify a provider-specific subdirectory.`,
      };
    }
  }

  // Reject OS system subtrees and the read-only User Layer (~/.agents)
  const userAgentsRoot = path.join(os.homedir(), '.agents');
  for (const deniedSubtree of [...SYSTEM_OS_SUBTREE_DENIES, userAgentsRoot]) {
    if (
      isSubpath(resolved, deniedSubtree) ||
      isSubpath(resolveRealPathSafe(deniedSubtree), resolved)
    ) {
      return {
        valid: false,
        reason: `Provider directory "${trimmed}" overlaps a protected or read-only directory and cannot be allowed.`,
      };
    }
  }

  const defaultSingularityRoot = path.join(os.homedir(), '.singularity');
  const appInternalRoots = Array.from(
    new Set(
      [policy?.appInternalRoot, defaultSingularityRoot].filter((v): v is string => Boolean(v)),
    ),
  );
  for (const internalRoot of appInternalRoots) {
    if (
      isHardDeniedPath(resolved, {
        ...policy,
        appInternalRoot: internalRoot,
        denyAllBotPrivateDirs: true,
      })
    ) {
      return {
        valid: false,
        reason: `Provider directory "${trimmed}" overlaps a protected path and cannot be allowed.`,
      };
    }
  }

  if (policy?.workspaceRoot && isSubpath(resolved, policy.workspaceRoot)) {
    return {
      valid: false,
      reason: `Provider directory "${trimmed}" cannot be inside the Singularity Workspace.`,
    };
  }

  // Reject overlap with read-only grants (User Layer extra paths or read-only Worktrees)
  const readOnlyRoots = [
    ...(policy?.readOnlyExtraPaths ?? []),
    ...(policy?.readOnlyWorktreePaths ?? []),
  ].filter(Boolean);
  for (const roRoot of readOnlyRoots) {
    try {
      const resolvedRo = resolveRealPathSafe(roRoot);
      if (isSubpath(resolved, resolvedRo) || isSubpath(resolvedRo, resolved)) {
        return {
          valid: false,
          reason: `Provider directory "${trimmed}" cannot overlap read-only path "${roRoot}".`,
        };
      }
    } catch {
      // Ignore unresolvable optional root
    }
  }

  // Reject ancestors of protected roots (e.g. ~/Library, /etc, or the Workspace root)
  const sensitive = sensitiveHostReadDenyPaths();
  const protectedRoots: string[] = [
    ...sensitive.subpaths,
    ...sensitive.literals,
    ...HARD_DENIED_SYSTEM_LITERALS,
    ...appInternalRoots,
    ...(policy?.workspaceRoot ? [policy.workspaceRoot] : []),
    ...(policy?.otherBotPrivateDirs ?? []),
  ];
  for (const protectedRoot of protectedRoots) {
    if (!protectedRoot) continue;
    try {
      const resolvedProtected = resolveRealPathSafe(protectedRoot);
      if (isSubpath(resolvedProtected, resolved)) {
        return {
          valid: false,
          reason: `Provider directory "${trimmed}" cannot contain protected path "${protectedRoot}".`,
        };
      }
    } catch {
      // Ignore unresolvable optional root
    }
  }

  return { valid: true, normalized: trimmed, resolved };
}

function resolveSafeProviderSeatbeltPaths(policy: IsolationPolicy): string[] {
  const rawPaths = policy.providerReadWritePaths ?? [];
  if (rawPaths.length === 0) return [];
  const validExpanded: string[] = [];
  for (const raw of rawPaths) {
    if (!raw) continue;
    // Fail loudly on SBPL control characters (same contract as extraReadWritePaths)
    escapeSeatbeltString(raw);
    const check = validateProviderDirPath(raw, policy);
    if (check.valid) {
      validExpanded.push(expandLeadingTilde(check.normalized));
    }
  }
  return expandCanonicalPaths(validExpanded);
}

export function isProviderReadWritePath(
  candidatePath: string,
  policy?: IsolationPolicy,
  baseDir?: string,
): boolean {
  if (!candidatePath || candidatePath.includes('\0')) {
    return false;
  }
  const rawRoots = policy?.providerReadWritePaths;
  if (!policy || !rawRoots || rawRoots.length === 0) {
    return false;
  }

  let resolved: string;
  try {
    resolved = resolveRealPathSafe(expandLeadingTilde(candidatePath), baseDir);
  } catch {
    return false;
  }

  if (isHardDeniedPath(resolved, policy)) {
    return false;
  }

  // Never let providerReadWritePaths upgrade a read-only grant (User Layer or read-only Worktree) to RW
  for (const roRoot of [
    ...(policy.readOnlyExtraPaths ?? []),
    ...(policy.readOnlyWorktreePaths ?? []),
  ]) {
    if (roRoot && isSubpath(resolved, roRoot)) {
      return false;
    }
  }

  if (policy.workspaceRoot) {
    const conversationsRoot = path.join(policy.workspaceRoot, 'conversations');
    const codeSessionsRoot = path.join(policy.workspaceRoot, 'code-sessions');
    if (isSubpath(resolved, conversationsRoot) || isSubpath(resolved, codeSessionsRoot)) {
      return false;
    }
  }

  for (const peerHome of policy.otherBotHomes ?? []) {
    if (peerHome && isSubpath(resolved, peerHome)) {
      return false;
    }
  }

  for (const rawRoot of rawRoots) {
    if (!rawRoot) continue;
    const validated = validateProviderDirPath(rawRoot, policy);
    if (!validated.valid) continue;
    if (isSubpath(resolved, validated.resolved)) {
      return true;
    }
  }

  return false;
}

/**
 * Grok persists compaction transcripts under
 * `$GROK_HOME/agent-host/projects/<project>/agent-transcripts/<id>/compaction/`.
 * Those writes sit outside mounted worktrees, so isolation must grant them
 * or a rejected Write cancels the whole turn.
 */
export function grokHomeDirs(): string[] {
  const homes = new Set<string>();
  const envHome = process.env.GROK_HOME?.trim();
  if (envHome) {
    homes.add(path.resolve(envHome));
  }
  homes.add(path.resolve(os.homedir(), '.grok'));
  return expandCanonicalPaths(Array.from(homes));
}

export function isGrokCompactionPath(candidatePath: string): boolean {
  if (!candidatePath || candidatePath.includes('\0')) {
    return false;
  }

  let resolved: string;
  try {
    resolved = resolveRealPathSafe(candidatePath);
  } catch {
    return false;
  }

  const normCandidate = normalizeForComparison(resolved);
  for (const home of grokHomeDirs()) {
    const projectsRoot = path.join(home, 'agent-host', 'projects');
    let resolvedProjects: string;
    try {
      resolvedProjects = resolveRealPathSafe(projectsRoot);
    } catch {
      resolvedProjects = path.resolve(projectsRoot);
    }
    const normProjects = normalizeForComparison(resolvedProjects);
    const prefix = normProjects.endsWith(path.sep) ? normProjects : `${normProjects}${path.sep}`;
    if (!normCandidate.startsWith(prefix)) {
      continue;
    }
    const parts = normCandidate.slice(prefix.length).split(path.sep).filter(Boolean);
    if (parts.length >= 4 && parts[1] === 'agent-transcripts' && parts[3] === 'compaction') {
      return true;
    }
    if (
      parts.length >= 6 &&
      parts[1] === 'agent-transcripts' &&
      parts[3] === 'subagents' &&
      parts[5] === 'compaction'
    ) {
      return true;
    }
  }
  return false;
}

function appendGrokCompactionSeatbeltRules(lines: string[], policy: IsolationPolicy): void {
  for (const home of grokHomeDirs()) {
    if (isUnsafeSeatbeltGrantPath(home, policy)) {
      continue;
    }
    const projectsRoot = path.join(home, 'agent-host', 'projects');
    if (isUnsafeSeatbeltGrantPath(projectsRoot, policy)) {
      continue;
    }
    for (const resolved of expandCanonicalPaths([projectsRoot])) {
      if (isUnsafeSeatbeltGrantPath(resolved, policy)) {
        continue;
      }
      const escaped = escapeSeatbeltRegex(resolved);
      lines.push(
        `(allow file-read* file-write* (regex #"^${escaped}/[^/]+/agent-transcripts/[^/]+/compaction(/.*)?$"))`,
      );
      lines.push(
        `(allow file-read* file-write* (regex #"^${escaped}/[^/]+/agent-transcripts/[^/]+/subagents/[^/]+/compaction(/.*)?$"))`,
      );
      // Creating compaction/ requires write on the conversation transcript directory.
      lines.push(`(allow file-write* (regex #"^${escaped}/[^/]+/agent-transcripts/[^/]+$"))`);
      lines.push(
        `(allow file-write* (regex #"^${escaped}/[^/]+/agent-transcripts/[^/]+/subagents/[^/]+$"))`,
      );
    }
  }
}

function isSubpath(candidate: string, parentDir: string): boolean {
  const resolvedParent = normalizeForComparison(resolveRealPathSafe(parentDir));
  const normCandidate = normalizeForComparison(candidate);
  if (normCandidate === resolvedParent) return true;
  const prefix = resolvedParent.endsWith(path.sep)
    ? resolvedParent
    : `${resolvedParent}${path.sep}`;
  return normCandidate.startsWith(prefix);
}

function isStrictSubpath(candidate: string, parentDir: string): boolean {
  const resolvedParent = normalizeForComparison(resolveRealPathSafe(parentDir));
  const normCandidate = normalizeForComparison(candidate);
  const prefix = resolvedParent.endsWith(path.sep)
    ? resolvedParent
    : `${resolvedParent}${path.sep}`;
  return normCandidate.startsWith(prefix);
}

function matchesLiteralPath(resolvedCandidate: string, literalPath: string): boolean {
  const normCandidate = normalizeForComparison(resolvedCandidate);
  if (normCandidate === normalizeForComparison(path.resolve(literalPath))) {
    return true;
  }
  try {
    return normCandidate === normalizeForComparison(resolveRealPathSafe(literalPath));
  } catch {
    return false;
  }
}

export function isHardDeniedPath(
  candidatePath: string,
  policy?: Partial<
    Pick<
      IsolationPolicy,
      | 'mode'
      | 'workspaceRoot'
      | 'appInternalRoot'
      | 'otherBotPrivateDirs'
      | 'botHomeDir'
      | 'botPrivateDir'
    >
  > & {
    denyAllBotPrivateDirs?: boolean;
  },
): boolean {
  if (!candidatePath || candidatePath.includes('\0')) {
    return true;
  }

  let resolved: string;
  try {
    resolved = resolveRealPathSafe(candidatePath);
  } catch {
    return true;
  }

  const sensitive = sensitiveHostReadDenyPaths();
  try {
    if (sensitive.subpaths.some((sub) => sub && isSubpath(resolved, sub))) {
      return true;
    }
    if (sensitive.literals.some((lit) => lit && matchesLiteralPath(resolved, lit))) {
      return true;
    }
    if (HARD_DENIED_SYSTEM_LITERALS.some((lit) => matchesLiteralPath(resolved, lit))) {
      return true;
    }
    if (policy?.appInternalRoot && isSubpath(resolved, policy.appInternalRoot)) {
      return true;
    }
    if (policy?.otherBotPrivateDirs?.some((privDir) => privDir && isSubpath(resolved, privDir))) {
      return true;
    }
    if (policy?.workspaceRoot) {
      if (policy.mode === 'code_session') {
        const botsTree = path.join(policy.workspaceRoot, 'bots');
        const sharedTree = path.join(policy.workspaceRoot, 'shared');
        const sharedSkillsTree = path.join(sharedTree, 'skills');
        const servicesTree = path.join(policy.workspaceRoot, 'services');
        if (policy.botHomeDir) {
          const ownPrivate = policy.botPrivateDir || path.join(policy.botHomeDir, 'private');
          if (!isSubpath(resolved, ownPrivate) && isSubpath(resolved, botsTree)) {
            const resolvedBotsDir = normalizeForComparison(resolveRealPathSafe(botsTree));
            const prefix = resolvedBotsDir.endsWith(path.sep)
              ? resolvedBotsDir
              : `${resolvedBotsDir}${path.sep}`;
            const normCandidate = normalizeForComparison(resolved);
            if (normCandidate.startsWith(prefix)) {
              const segments = normCandidate.slice(prefix.length).split(path.sep);
              if (segments.length >= 2 && segments[1] === 'private') {
                return true;
              }
            }
          }
        } else {
          if (isSubpath(resolved, botsTree) || isSubpath(resolved, servicesTree)) {
            return true;
          }
          if (isSubpath(resolved, sharedTree) && !isStrictSubpath(resolved, sharedSkillsTree)) {
            return true;
          }
        }
      }
      if (policy.denyAllBotPrivateDirs) {
        const botsDir = path.join(policy.workspaceRoot, 'bots');
        const resolvedBotsDir = normalizeForComparison(resolveRealPathSafe(botsDir));
        const prefix = resolvedBotsDir.endsWith(path.sep)
          ? resolvedBotsDir
          : `${resolvedBotsDir}${path.sep}`;
        const normCandidate = normalizeForComparison(resolved);
        if (normCandidate.startsWith(prefix)) {
          const segments = normCandidate.slice(prefix.length).split(path.sep);
          if (segments.length >= 2 && segments[1] === 'private') {
            return true;
          }
        }
      }
    }
  } catch {
    return true;
  }

  return false;
}

export interface PathAccessResult {
  allowed: boolean;
  resolvedPath: string;
  reason?: string;
}

export function checkPathAccess(
  targetPath: string,
  mode: 'read' | 'write',
  policy: IsolationPolicy,
  baseDir?: string,
): PathAccessResult {
  if (!targetPath || targetPath.includes('\0')) {
    return {
      allowed: false,
      resolvedPath: targetPath,
      reason: 'Invalid path: empty or contains NUL byte',
    };
  }

  let resolved: string;
  try {
    const defaultBase =
      policy.mode === 'code_session'
        ? (baseDir ??
          policy.writableWorktreePaths?.[0] ??
          policy.readOnlyWorktreePaths?.[0] ??
          policy.botHomeDir)
        : (baseDir ?? policy.botHomeDir);
    resolved = resolveRealPathSafe(expandLeadingTilde(targetPath), defaultBase);
  } catch (err) {
    return {
      allowed: false,
      resolvedPath: targetPath,
      reason: err instanceof Error ? err.message : String(err),
    };
  }

  const readOnlyExtraRoots = (policy.readOnlyExtraPaths ?? []).filter(Boolean);
  const inReadOnlyExtra = readOnlyExtraRoots.some((root) => isSubpath(resolved, root));

  if (policy.workspaceRoot) {
    const conversationsRoot = path.join(policy.workspaceRoot, 'conversations');
    const codeSessionsRoot = path.join(policy.workspaceRoot, 'code-sessions');
    if (isSubpath(resolved, conversationsRoot) || isSubpath(resolved, codeSessionsRoot)) {
      if (mode === 'write') {
        return {
          allowed: false,
          resolvedPath: resolved,
          reason: `Write access denied under Attachments directory: ${resolved}`,
        };
      }
      const allowed = (policy.conversationReadPaths ?? []).some(
        (root) => root && isSubpath(resolved, root),
      );
      if (!allowed) {
        return {
          allowed: false,
          resolvedPath: resolved,
          reason: `Read access denied to Attachments: ${resolved}`,
        };
      }
      return { allowed: true, resolvedPath: resolved };
    }
  }

  if (isGrokCompactionPath(resolved) || isProviderReadWritePath(resolved, policy)) {
    return { allowed: true, resolvedPath: resolved };
  }

  if (policy.mode === 'code_session') {
    const safeRootOpts: DangerousSandboxRootOptions = {
      appInternalRoot: policy.appInternalRoot,
      workspaceRoot: policy.workspaceRoot,
      allowManagedAppInternalSubdirs: true,
      allowWorkspaceSharedDir: true,
      allowWorkspaceLinkedBotPaths: true,
    };
    const writableRoots = (policy.writableWorktreePaths ?? []).filter(
      (root) => Boolean(root) && checkSandboxRootSafety(root, safeRootOpts).safe,
    );
    const readOnlyRoots = (policy.readOnlyWorktreePaths ?? []).filter(
      (root) => Boolean(root) && checkSandboxRootSafety(root, safeRootOpts).safe,
    );

    const isExplicitManagedInternal =
      Boolean(policy.appInternalRoot) &&
      isManagedAppInternalSubpath(resolved, policy.appInternalRoot) &&
      !isHardDeniedPath(resolved, { ...policy, appInternalRoot: '' });
    const sharedDirPath = policy.workspaceRoot ? path.join(policy.workspaceRoot, 'shared') : '';
    const isExplicitRepoLessShared =
      Boolean(sharedDirPath) &&
      isSubpath(resolved, sharedDirPath) &&
      writableRoots.some((root) => {
        try {
          return matchesLiteralPath(resolveRealPathSafe(root), sharedDirPath);
        } catch {
          return false;
        }
      }) &&
      !isHardDeniedPath(resolved, { ...policy, workspaceRoot: '' });
    const isExplicitLinkedBotGrant =
      Boolean(policy.workspaceRoot) &&
      isGrantedWorkspacePath(
        resolved,
        [...writableRoots, ...readOnlyRoots],
        policy.workspaceRoot,
      ) &&
      !isHardDeniedPath(resolved, { ...policy, workspaceRoot: '', botHomeDir: '' });

    // Check hard-denied paths BEFORE checking inWritable/inReadOnly so misconfigured
    // writableRoots (e.g. ~/.singularity, ~/.ssh, ~, /) can NEVER grant access to
    // hard-denied trees. Legitimate managed worktrees / agent-scratch dirs under
    // <appInternalRoot> and repo-less shared/ mounts are explicitly carved out above.
    if (
      !isExplicitManagedInternal &&
      !isExplicitRepoLessShared &&
      !isExplicitLinkedBotGrant &&
      isHardDeniedPath(resolved, policy)
    ) {
      return {
        allowed: false,
        resolvedPath: resolved,
        reason: `${mode === 'write' ? 'Write' : 'Read'} access denied to hard-denied path: ${resolved}`,
      };
    }

    const inWritable = writableRoots.some((root) => isSubpath(resolved, root));
    const inReadOnly = readOnlyRoots.some((root) => isSubpath(resolved, root));

    if (mode === 'write') {
      if (inWritable) {
        return { allowed: true, resolvedPath: resolved };
      }
      if (inReadOnly) {
        return {
          allowed: false,
          resolvedPath: resolved,
          reason: `Write access denied to read-only mounted worktree: ${resolved}`,
        };
      }
      if (isLinkedBotWritablePath(resolved, policy) && !isHardDeniedPath(resolved, policy)) {
        return { allowed: true, resolvedPath: resolved };
      }
      if (inReadOnlyExtra) {
        return {
          allowed: false,
          resolvedPath: resolved,
          reason: `Write access denied to read-only extra path: ${resolved}`,
        };
      }
      return {
        allowed: false,
        resolvedPath: resolved,
        reason: `Write access denied outside writable mounted worktrees: ${resolved}`,
      };
    }

    if (inWritable || inReadOnly) {
      return { allowed: true, resolvedPath: resolved };
    }
    if (inReadOnlyExtra) {
      if (isHardDeniedPath(resolved, policy)) {
        return {
          allowed: false,
          resolvedPath: resolved,
          reason: `Read access denied to hard-denied path: ${resolved}`,
        };
      }
      return { allowed: true, resolvedPath: resolved };
    }
    if (
      hasLinkedBotHome(policy) &&
      policy.workspaceRoot &&
      isSubpath(resolved, policy.workspaceRoot)
    ) {
      return { allowed: true, resolvedPath: resolved };
    }
    return {
      allowed: false,
      resolvedPath: resolved,
      reason: `Read access denied outside mounted worktrees: ${resolved}`,
    };
  }

  // Check explicitly granted Worktree / Project paths BEFORE rejecting
  // appInternalRoot, since managed Worktrees live under <appInternalRoot>/worktrees/...
  // Defensively filter out dangerous/hard-denied worktree roots first.
  const botSafeRootOpts: DangerousSandboxRootOptions = {
    appInternalRoot: policy.appInternalRoot,
    workspaceRoot: policy.workspaceRoot,
    allowManagedAppInternalSubdirs: true,
    allowWorkspaceSharedDir: false,
  };
  const isBotManagedInternal =
    Boolean(policy.appInternalRoot) &&
    isManagedAppInternalSubpath(resolved, policy.appInternalRoot) &&
    !isHardDeniedPath(resolved, { ...policy, appInternalRoot: '' });
  const allowBotWorktreeCheck = isBotManagedInternal || !isHardDeniedPath(resolved, policy);

  if (allowBotWorktreeCheck) {
    const botWritableWorktrees = (policy.writableWorktreePaths ?? []).filter(
      (root) => Boolean(root) && checkSandboxRootSafety(root, botSafeRootOpts).safe,
    );
    if (botWritableWorktrees.some((root) => isSubpath(resolved, root))) {
      return { allowed: true, resolvedPath: resolved };
    }

    const botReadOnlyWorktrees = (policy.readOnlyWorktreePaths ?? []).filter(
      (root) => Boolean(root) && checkSandboxRootSafety(root, botSafeRootOpts).safe,
    );
    if (botReadOnlyWorktrees.some((root) => isSubpath(resolved, root))) {
      if (mode === 'write') {
        return {
          allowed: false,
          resolvedPath: resolved,
          reason: `Write access denied to read-only mounted worktree: ${resolved}`,
        };
      }
      return { allowed: true, resolvedPath: resolved };
    }
  }

  if (policy.appInternalRoot && isSubpath(resolved, policy.appInternalRoot)) {
    return {
      allowed: false,
      resolvedPath: resolved,
      reason: `Access denied to app internal directory: ${policy.appInternalRoot}`,
    };
  }

  for (const privDir of policy.otherBotPrivateDirs) {
    if (privDir && isSubpath(resolved, privDir)) {
      return {
        allowed: false,
        resolvedPath: resolved,
        reason: `Access denied to peer bot private directory: ${privDir}`,
      };
    }
  }

  for (const peerHome of policy.otherBotHomes) {
    if (peerHome && isSubpath(resolved, peerHome)) {
      if (mode === 'write') {
        return {
          allowed: false,
          resolvedPath: resolved,
          reason: `Write access denied to read-only peer bot home: ${peerHome}`,
        };
      }
      return { allowed: true, resolvedPath: resolved };
    }
  }

  if (mode === 'write') {
    const rwRoots = [
      policy.botHomeDir,
      policy.botPrivateDir,
      policy.sharedDir,
      workspaceServicesDir(policy),
      ...policy.extraReadWritePaths,
    ].filter(Boolean);

    const inAllowedRw = rwRoots.some((root) => isSubpath(resolved, root));
    if (!inAllowedRw) {
      if (inReadOnlyExtra) {
        return {
          allowed: false,
          resolvedPath: resolved,
          reason: `Write access denied to read-only extra path: ${resolved}`,
        };
      }
      return {
        allowed: false,
        resolvedPath: resolved,
        reason: `Write access denied outside bot home, shared directory, services directory, and granted paths: ${resolved}`,
      };
    }
    return { allowed: true, resolvedPath: resolved };
  }

  const readRoots = [
    policy.workspaceRoot,
    policy.botHomeDir,
    policy.botPrivateDir,
    policy.sharedDir,
    ...policy.otherBotHomes,
    ...policy.extraReadWritePaths,
  ].filter(Boolean);

  const inAllowedRead = readRoots.some((root) => isSubpath(resolved, root));
  if (inAllowedRead) {
    return { allowed: true, resolvedPath: resolved };
  }

  if (inReadOnlyExtra) {
    if (isHardDeniedPath(resolved, policy)) {
      return {
        allowed: false,
        resolvedPath: resolved,
        reason: `Read access denied to hard-denied path: ${resolved}`,
      };
    }
    return { allowed: true, resolvedPath: resolved };
  }

  return {
    allowed: false,
    resolvedPath: resolved,
    reason: `Read access denied outside Workspace and granted paths: ${resolved}`,
  };
}

export class PathAccessDeniedError extends Error {
  readonly resolvedPath: string;

  constructor(result: PathAccessResult) {
    super(result.reason ?? 'Path access denied by isolation policy');
    this.name = 'PathAccessDeniedError';
    this.resolvedPath = result.resolvedPath;
  }
}

export function sliceTextFileLines(raw: string, line?: number, limit?: number): string {
  if (line === undefined && limit === undefined) return raw;
  const lines = raw.split('\n');
  const start = Math.max(0, (line ?? 1) - 1);
  const end = limit !== undefined ? start + limit : lines.length;
  return lines.slice(start, end).join('\n');
}

function resolveGuardedPath(
  targetPath: string,
  mode: 'read' | 'write',
  baseDir: string,
  policy?: IsolationPolicy,
): string {
  if (!policy) {
    return path.resolve(baseDir, targetPath);
  }
  const check = checkPathAccess(targetPath, mode, policy, baseDir);
  if (!check.allowed) {
    throw new PathAccessDeniedError(check);
  }
  return check.resolvedPath;
}

/** macOS `open(2)` flag: fail if any path component is a symlink. */
const DARWIN_O_NOFOLLOW_ANY = 0x20000000;

function errnoCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function isSymlinkOpenError(err: unknown): boolean {
  const code = errnoCode(err);
  return code === 'ELOOP' || code === 'EMLINK';
}

function denyGuardedPath(resolvedPath: string, reason: string): never {
  throw new PathAccessDeniedError({
    allowed: false,
    resolvedPath,
    reason,
  });
}

function linuxFdChildPath(fd: number, child: string): string {
  return `/proc/self/fd/${fd}/${child}`;
}

async function realpathOfOpenHandle(handle: fs.promises.FileHandle): Promise<string | undefined> {
  if (process.platform === 'linux') {
    return fs.promises.realpath(`/proc/self/fd/${handle.fd}`);
  }
  return undefined;
}

async function assertOpenedHandleAllowed(
  handle: fs.promises.FileHandle,
  mode: 'read' | 'write',
  policy: IsolationPolicy,
  checkedPath: string,
): Promise<string> {
  const stat = await handle.stat();
  if (!stat.isFile()) {
    denyGuardedPath(checkedPath, `Guarded ${mode} requires a regular file: ${checkedPath}`);
  }

  const openedPath = await realpathOfOpenHandle(handle);
  if (!openedPath) {
    return checkedPath;
  }
  const check = checkPathAccess(openedPath, mode, policy);
  if (!check.allowed) {
    throw new PathAccessDeniedError(check);
  }
  return check.resolvedPath;
}

async function ensureLinuxParentDirs(canonicalFile: string): Promise<void> {
  const parent = path.dirname(canonicalFile);
  const parts = parent.split('/').filter(Boolean);
  let dir = await fs.promises.open('/', fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    for (const part of parts) {
      const child = linuxFdChildPath(dir.fd, part);
      let next: fs.promises.FileHandle;
      try {
        next = await fs.promises.open(
          child,
          fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
        );
      } catch (err) {
        if (errnoCode(err) !== 'ENOENT') {
          if (isSymlinkOpenError(err)) {
            denyGuardedPath(
              canonicalFile,
              `Write access denied after symlink swap in parent path: ${canonicalFile}`,
            );
          }
          throw err;
        }
        await fs.promises.mkdir(child);
        next = await fs.promises.open(
          child,
          fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
        );
      }
      await dir.close();
      dir = next;
    }
  } finally {
    await dir.close();
  }
}

async function ensureDarwinParentDirs(canonicalFile: string): Promise<void> {
  const parent = path.dirname(canonicalFile);
  const parts = parent.split(path.sep).filter(Boolean);
  let current: string = path.sep;
  for (const part of parts) {
    current = path.join(current, part);
    try {
      const existing = await fs.promises.lstat(current);
      if (existing.isSymbolicLink() || !existing.isDirectory()) {
        denyGuardedPath(
          canonicalFile,
          `Write access denied after symlink swap in parent path: ${canonicalFile}`,
        );
      }
    } catch (err) {
      if (errnoCode(err) !== 'ENOENT') throw err;
      await fs.promises.mkdir(current);
      const created = await fs.promises.lstat(current);
      if (created.isSymbolicLink() || !created.isDirectory()) {
        denyGuardedPath(
          canonicalFile,
          `Write access denied after symlink swap in parent path: ${canonicalFile}`,
        );
      }
    }

    try {
      const dirHandle = await fs.promises.open(
        current,
        fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | DARWIN_O_NOFOLLOW_ANY,
      );
      await dirHandle.close();
    } catch (err) {
      if (isSymlinkOpenError(err) || errnoCode(err) === 'ENOTDIR') {
        denyGuardedPath(
          canonicalFile,
          `Write access denied after symlink swap in parent path: ${canonicalFile}`,
        );
      }
      throw err;
    }
  }
}

async function ensureGuardedParentDirs(canonicalFile: string): Promise<void> {
  if (process.platform === 'linux') {
    await ensureLinuxParentDirs(canonicalFile);
    return;
  }
  if (process.platform === 'darwin') {
    await ensureDarwinParentDirs(canonicalFile);
    return;
  }
  await fs.promises.mkdir(path.dirname(canonicalFile), { recursive: true });
}

function guardedOpenFlags(baseFlags: number): number {
  if (process.platform === 'darwin') {
    return baseFlags | DARWIN_O_NOFOLLOW_ANY;
  }
  if (process.platform === 'linux') {
    return baseFlags | fs.constants.O_NOFOLLOW;
  }
  return baseFlags;
}

async function openGuardedExistingFile(
  canonicalPath: string,
  mode: 'read' | 'write',
): Promise<fs.promises.FileHandle> {
  const access = mode === 'read' ? fs.constants.O_RDONLY : fs.constants.O_RDWR;
  try {
    return await fs.promises.open(canonicalPath, guardedOpenFlags(access));
  } catch (err) {
    if (isSymlinkOpenError(err)) {
      denyGuardedPath(
        canonicalPath,
        `${mode === 'write' ? 'Write' : 'Read'} access denied after symlink swap: ${canonicalPath}`,
      );
    }
    throw err;
  }
}

async function openGuardedFileForWrite(canonicalPath: string): Promise<fs.promises.FileHandle> {
  try {
    return await openGuardedExistingFile(canonicalPath, 'write');
  } catch (err) {
    if (errnoCode(err) !== 'ENOENT') throw err;
  }

  try {
    return await fs.promises.open(
      canonicalPath,
      guardedOpenFlags(fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL),
      0o666,
    );
  } catch (err) {
    if (isSymlinkOpenError(err)) {
      denyGuardedPath(canonicalPath, `Write access denied after symlink swap: ${canonicalPath}`);
    }
    if (errnoCode(err) === 'EEXIST') {
      return openGuardedExistingFile(canonicalPath, 'write');
    }
    throw err;
  }
}

async function withGuardedFileHandle<T>(
  canonicalPath: string,
  mode: 'read' | 'write',
  policy: IsolationPolicy,
  fn: (handle: fs.promises.FileHandle, openedPath: string) => Promise<T>,
): Promise<T> {
  const handle =
    mode === 'read'
      ? await openGuardedExistingFile(canonicalPath, 'read')
      : await openGuardedFileForWrite(canonicalPath);
  try {
    const openedPath = await assertOpenedHandleAllowed(handle, mode, policy, canonicalPath);
    return await fn(handle, openedPath);
  } finally {
    await handle.close();
  }
}

async function readTextFileLineRange(
  source: string | fs.promises.FileHandle,
  line?: number,
  limit?: number,
): Promise<string> {
  if (line === undefined && limit === undefined) {
    return typeof source === 'string'
      ? fs.promises.readFile(source, 'utf8')
      : source.readFile('utf8');
  }

  const start = Math.max(0, (line ?? 1) - 1);
  const end = limit !== undefined ? start + limit : Number.POSITIVE_INFINITY;
  const stream =
    typeof source === 'string'
      ? fs.createReadStream(source, { encoding: 'utf8' })
      : source.createReadStream({ encoding: 'utf8', autoClose: false });
  const collected: string[] = [];
  let currentLine = 0;
  let remainder = '';
  let sawAnyByte = false;

  try {
    for await (const chunk of stream) {
      sawAnyByte = true;
      remainder += chunk;
      let newlineAt = remainder.indexOf('\n');
      while (newlineAt !== -1) {
        if (currentLine >= start && currentLine < end) {
          collected.push(remainder.slice(0, newlineAt));
        }
        currentLine += 1;
        remainder = remainder.slice(newlineAt + 1);
        if (currentLine >= end) {
          stream.destroy();
          return collected.join('\n');
        }
        newlineAt = remainder.indexOf('\n');
      }
    }
  } finally {
    stream.destroy();
  }

  // Match String.prototype.split('\n'): a trailing newline yields a final empty line,
  // and an empty file yields a single empty line.
  if (currentLine >= start && currentLine < end) {
    collected.push(remainder);
  } else if (!sawAnyByte && start === 0 && (limit === undefined || limit > 0)) {
    collected.push('');
  }
  return collected.join('\n');
}

export async function readGuardedTextFile(params: {
  targetPath: string;
  baseDir: string;
  policy?: IsolationPolicy;
  line?: number;
  limit?: number;
}): Promise<{ content: string; resolvedPath: string }> {
  const resolvedPath = resolveGuardedPath(params.targetPath, 'read', params.baseDir, params.policy);
  if (!params.policy) {
    return {
      content: await readTextFileLineRange(resolvedPath, params.line, params.limit),
      resolvedPath,
    };
  }

  return withGuardedFileHandle(resolvedPath, 'read', params.policy, async (handle, openedPath) => {
    return {
      content: await readTextFileLineRange(handle, params.line, params.limit),
      resolvedPath: openedPath,
    };
  });
}

export async function writeGuardedTextFile(params: {
  targetPath: string;
  baseDir: string;
  content: string;
  policy?: IsolationPolicy;
}): Promise<{ resolvedPath: string }> {
  const resolvedPath = resolveGuardedPath(
    params.targetPath,
    'write',
    params.baseDir,
    params.policy,
  );
  if (!params.policy) {
    await fs.promises.mkdir(path.dirname(resolvedPath), { recursive: true });
    await fs.promises.writeFile(resolvedPath, params.content, 'utf8');
    return { resolvedPath };
  }

  await ensureGuardedParentDirs(resolvedPath);
  return withGuardedFileHandle(resolvedPath, 'write', params.policy, async (handle, openedPath) => {
    await handle.truncate(0);
    await handle.writeFile(params.content, 'utf8');
    return { resolvedPath: openedPath };
  });
}
