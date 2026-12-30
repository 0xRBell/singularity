import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACK_FILENAME, resolveGitBranch } from './ack.mjs';
import { checkDesignsDir } from './spec-check.mjs';

/**
 * Resolve a path to its canonical realpath, resolving the nearest existing ancestor
 * and preserving trailing non-existent segments (e.g. for not-yet-created Write targets).
 * @param {string} targetPath
 * @returns {string}
 */
export function resolveCanonicalPath(targetPath) {
  const resolved = path.resolve(targetPath);
  const trailingSegments = [];
  let current = resolved;

  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      return resolved;
    }
    trailingSegments.unshift(path.basename(current));
    current = parent;
  }

  try {
    const canonicalAncestor = fs.realpathSync(current);
    return trailingSegments.length > 0
      ? path.join(canonicalAncestor, ...trailingSegments)
      : canonicalAncestor;
  } catch {
    return resolved;
  }
}

/**
 * Normalize a file path to POSIX separators relative to the repository root.
 * @param {string} filePath
 * @param {string} root
 * @returns {string}
 */
export function normalizeRepoRelativePath(filePath, root) {
  const canonicalRoot = resolveCanonicalPath(root);
  const absFile = path.isAbsolute(filePath)
    ? path.resolve(filePath)
    : path.resolve(canonicalRoot, filePath);
  const canonicalFile = resolveCanonicalPath(absFile);
  const rel = path.relative(canonicalRoot, canonicalFile).split(path.sep).join('/');
  return rel.replace(/^\.\//, '');
}

/**
 * Determine whether a repo-relative POSIX path falls inside a gated architectural boundary.
 * @param {string} relPath
 * @returns {boolean}
 */
export function isBoundaryPath(relPath) {
  if (!relPath || relPath.startsWith('../') || relPath === '..') {
    return false;
  }
  if (relPath.startsWith('packages/contracts/src/') && !relPath.endsWith('.test.ts')) {
    return true;
  }
  if (
    relPath === 'packages/storage/src/sqlite/schema.ts' ||
    relPath === 'packages/storage/src/sqlite/migrations.ts'
  ) {
    return true;
  }
  if (relPath.startsWith('docs/adr/')) {
    return true;
  }
  if (/^(apps|packages)\/[^/]+\/package\.json$/.test(relPath)) {
    return true;
  }
  return false;
}

function safeResolveBranch(root) {
  try {
    return resolveGitBranch(root);
  } catch {
    return null;
  }
}

/**
 * Evaluate whether an edit to `filePath` is allowed under the scoped boundary gate.
 * @param {{
 *   filePath: string,
 *   root?: string,
 *   branch?: string,
 *   checkSpecDir?: typeof checkDesignsDir,
 * }} options
 * @returns {{
 *   allowed: boolean,
 *   exitCode: 0 | 2,
 *   relPath: string,
 *   reason: string,
 *   message?: string,
 * }}
 */
export function evaluatePreEdit(options) {
  const root = path.resolve(options.root ?? process.cwd());
  const relPath = normalizeRepoRelativePath(options.filePath, root);

  if (!isBoundaryPath(relPath)) {
    return { allowed: true, exitCode: 0, relPath, reason: 'non-boundary' };
  }

  const runSpecCheck = options.checkSpecDir ?? checkDesignsDir;
  const specResult = runSpecCheck({ dir: path.join(root, 'designs') });
  if (specResult.ok && specResult.activeSpecs.length > 0) {
    return { allowed: true, exitCode: 0, relPath, reason: 'active-spec' };
  }

  const currentBranch =
    typeof options.branch === 'string' && options.branch.trim()
      ? options.branch.trim()
      : safeResolveBranch(root);

  const ackPath = path.join(root, ACK_FILENAME);
  let staleAckBranch = null;
  let invalidAckReason = null;

  if (fs.existsSync(ackPath)) {
    try {
      const ack = JSON.parse(fs.readFileSync(ackPath, 'utf8'));
      const ackReason = typeof ack?.reason === 'string' ? ack.reason.trim() : '';
      const ackBranch = typeof ack?.branch === 'string' ? ack.branch.trim() : '';
      if (!ackReason) {
        invalidAckReason = `${ACK_FILENAME} is missing a non-empty "reason" field.`;
      } else if (!ackBranch) {
        invalidAckReason = `${ACK_FILENAME} is missing a "branch" field.`;
      } else if (!currentBranch) {
        invalidAckReason = `Could not determine the current git branch to verify ${ACK_FILENAME} (expected branch "${ackBranch}").`;
      } else if (ackBranch === currentBranch) {
        return { allowed: true, exitCode: 0, relPath, reason: 'ack' };
      } else {
        staleAckBranch = ackBranch;
      }
    } catch {
      invalidAckReason = `${ACK_FILENAME} could not be parsed as valid JSON.`;
    }
  }

  const details = [];
  if (staleAckBranch) {
    details.push(
      `Stale acknowledgment: ${ACK_FILENAME} was created for branch "${staleAckBranch}", but current branch is "${currentBranch}".`,
    );
  } else if (invalidAckReason) {
    details.push(invalidAckReason);
  }

  if (!specResult.ok && specResult.errors.length > 0) {
    const sample = specResult.errors
      .slice(0, 3)
      .map((err) => `${path.basename(err.filePath)}: ${err.message}`)
      .join('; ');
    details.push(`Spec check failed (${sample}).`);
  } else if (specResult.activeSpecs.length === 0) {
    details.push('No active Ready or In Progress spec found in designs/*.md.');
  }

  const message = [
    `[gate:pre-edit] Blocked edit to architectural boundary "${relPath}".`,
    ...details,
    'To proceed, either:',
    '  1. Add or update a spec in designs/*.md with "**Status:** Ready" or "**Status:** In Progress" that passes "mise exec -- pnpm gate:spec", OR',
    '  2. For small intentional maintenance changes, run: mise exec -- pnpm gate:ack --reason "<why>"',
  ].join('\n');

  return {
    allowed: false,
    exitCode: 2,
    relPath,
    reason: staleAckBranch ? 'stale-ack' : 'blocked',
    message,
  };
}

function parseCliArgs(argv) {
  let filePath;
  let root;
  let branch;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--file') {
      filePath = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--file=')) {
      filePath = arg.slice('--file='.length);
    } else if (arg === '--root') {
      root = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--root=')) {
      root = arg.slice('--root='.length);
    } else if (arg === '--branch') {
      branch = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--branch=')) {
      branch = arg.slice('--branch='.length);
    }
  }

  return { filePath, root, branch };
}

function readStdinSync() {
  if (process.stdin.isTTY) {
    return '';
  }
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function extractFilePathFromHookPayload(rawStdin) {
  if (!rawStdin || !rawStdin.trim()) {
    return { ok: false, reason: 'empty stdin' };
  }
  try {
    const payload = JSON.parse(rawStdin);
    const candidate = payload?.tool_input?.file_path ?? payload?.tool_input?.path;
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return { ok: true, filePath: candidate };
    }
    return { ok: false, reason: 'missing tool_input.file_path or tool_input.path' };
  } catch {
    return { ok: false, reason: 'invalid JSON on stdin' };
  }
}

function isMainModule() {
  if (!process.argv[1]) {
    return false;
  }
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isMainModule()) {
  const args = parseCliArgs(process.argv.slice(2));
  let targetFile = args.filePath;

  if (!targetFile) {
    const rawStdin = readStdinSync();
    const parsed = extractFilePathFromHookPayload(rawStdin);
    if (!parsed.ok) {
      console.error(
        `[gate:pre-edit] Warning: could not determine target file (${parsed.reason}); allowing edit.`,
      );
      process.exit(0);
    }
    targetFile = parsed.filePath;
  }

  const result = evaluatePreEdit({
    filePath: targetFile,
    root: args.root,
    branch: args.branch,
  });

  if (!result.allowed) {
    console.error(result.message);
    process.exit(result.exitCode);
  }

  process.exit(0);
}
