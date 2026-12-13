import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface IsolationPolicy {
  workspaceRoot: string;
  appInternalRoot: string;
  botHomeDir: string;
  botPrivateDir: string;
  otherBotHomes: string[];
  otherBotPrivateDirs: string[];
  sharedDir: string;
  extraReadWritePaths: string[];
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
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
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

export function buildSeatbeltProfile(policy: IsolationPolicy): string {
  const lines: string[] = [
    '(version 1)',
    '(allow default)',
  ];

  const denyReadWriteDirs = expandCanonicalPaths([
    policy.appInternalRoot,
    ...policy.otherBotPrivateDirs,
  ]);

  for (const resolved of denyReadWriteDirs) {
    lines.push(
      `(deny file-read* file-write* (subpath "${escapeSeatbeltString(resolved)}"))`,
    );
  }

  const denyWriteDirs = expandCanonicalPaths(policy.otherBotHomes);
  for (const resolved of denyWriteDirs) {
    lines.push(`(deny file-write* (subpath "${escapeSeatbeltString(resolved)}"))`);
  }

  return `${lines.join('\n')}\n`;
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
  const absolute = baseDir
    ? path.resolve(baseDir, targetPath)
    : path.resolve(targetPath);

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
        const resolvedTarget = path.resolve(path.dirname(cursor), linkTarget);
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

function isSubpath(candidate: string, parentDir: string): boolean {
  const resolvedParent = resolveRealPathSafe(parentDir);
  if (candidate === resolvedParent) return true;
  const prefix = resolvedParent.endsWith(path.sep)
    ? resolvedParent
    : `${resolvedParent}${path.sep}`;
  return candidate.startsWith(prefix);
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
    resolved = resolveRealPathSafe(targetPath, baseDir ?? policy.botHomeDir);
  } catch (err) {
    return {
      allowed: false,
      resolvedPath: targetPath,
      reason: err instanceof Error ? err.message : String(err),
    };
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
      ...policy.extraReadWritePaths,
    ].filter(Boolean);

    const inAllowedRw = rwRoots.some((root) => isSubpath(resolved, root));
    if (!inAllowedRw) {
      return {
        allowed: false,
        resolvedPath: resolved,
        reason: `Write access denied outside bot home, shared directory, and granted paths: ${resolved}`,
      };
    }
  }

  return { allowed: true, resolvedPath: resolved };
}
