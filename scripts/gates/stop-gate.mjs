import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CODE_DIR_RE = /^(apps|packages|scripts|tests)\//;
const MISSING_INSTALL_MESSAGE = 'Run "mise exec -- pnpm install" before executing gates';

/**
 * Inspect `git status --porcelain` output and determine whether any dirty/untracked
 * path resides under `apps/`, `packages/`, `scripts/`, or `tests/`.
 * @param {string} porcelainOutput
 * @returns {boolean}
 */
export function hasDirtyCodeFiles(porcelainOutput) {
  if (!porcelainOutput) {
    return false;
  }

  for (const line of porcelainOutput.split(/\r?\n/)) {
    if (line.length < 4) {
      continue;
    }
    const rawPath = line.slice(3).trim();
    if (!rawPath) {
      continue;
    }
    const candidates = rawPath.includes(' -> ') ? rawPath.split(' -> ') : [rawPath];
    for (const candidate of candidates) {
      const cleaned = candidate
        .trim()
        .replace(/^"(.*)"$/, '$1')
        .replace(/\\/g, '/')
        .replace(/^\.\//, '');
      if (CODE_DIR_RE.test(cleaned)) {
        return true;
      }
    }
  }

  return false;
}

function getGitStatusPorcelain(root) {
  const result = spawnSync('git', ['status', '--porcelain'], {
    cwd: root,
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    return '';
  }
  return result.stdout ?? '';
}

function executeGateFast(root, spawnFn = spawnSync) {
  const pnpmCmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  const spawnOptions = {
    cwd: root,
    encoding: 'utf8',
    shell: process.platform === 'win32',
  };

  const primary = spawnFn(pnpmCmd, ['gate:fast'], spawnOptions);
  if (primary.error && /** @type {NodeJS.ErrnoException} */ (primary.error).code === 'ENOENT') {
    const miseCmd = process.platform === 'win32' ? 'mise.exe' : 'mise';
    return spawnFn(miseCmd, ['exec', '--', 'pnpm', 'gate:fast'], spawnOptions);
  }

  return primary;
}

/**
 * Execute the stop gate (`pnpm gate:fast` when code files changed and not in a stop-hook retry).
 * @param {{
 *   root?: string,
 *   stopHookActive?: boolean,
 *   force?: boolean,
 *   getGitStatus?: (root: string) => string,
 *   runGateFast?: (root: string) => { status: number | null, stdout: string, stderr: string, error?: unknown },
 *   spawnCommand?: typeof spawnSync,
 * }} [options]
 * @returns {{
 *   exitCode: 0 | 2,
 *   skipped: boolean,
 *   reason: string,
 *   output?: string,
 * }}
 */
export function runStopGate(options = {}) {
  if (options.stopHookActive === true) {
    return { exitCode: 0, skipped: true, reason: 'stop_hook_active' };
  }

  const root = path.resolve(options.root ?? process.cwd());
  if (!options.force) {
    const porcelain = (options.getGitStatus ?? getGitStatusPorcelain)(root);
    if (!hasDirtyCodeFiles(porcelain)) {
      return { exitCode: 0, skipped: true, reason: 'no_dirty_code_files' };
    }
  }

  const binName = process.platform === 'win32' ? 'eslint.cmd' : 'eslint';
  const eslintBin = path.join(root, 'node_modules', '.bin', binName);

  if (!options.runGateFast && !options.spawnCommand && !fs.existsSync(eslintBin)) {
    return {
      exitCode: 2,
      skipped: false,
      reason: 'missing_dependencies',
      output: MISSING_INSTALL_MESSAGE,
    };
  }

  const execResult = options.runGateFast
    ? options.runGateFast(root)
    : executeGateFast(root, options.spawnCommand);

  if (execResult.status === 0 && !execResult.error) {
    return { exitCode: 0, skipped: false, reason: 'passed' };
  }

  const errorMessage =
    execResult.error instanceof Error
      ? execResult.error.message
      : typeof execResult.error === 'string'
        ? execResult.error
        : '';

  const combined = [errorMessage, execResult.stderr, execResult.stdout]
    .filter((chunk) => typeof chunk === 'string' && chunk.trim().length > 0)
    .join('\n')
    .trim();

  // Keep stop-gate feedback concise for the agent loop; preserve the tail where typecheck errors land.
  const lines = combined ? combined.split(/\r?\n/) : [];
  const truncated =
    lines.length > 80 ? ['... (output truncated)', ...lines.slice(-80)].join('\n') : combined;

  return {
    exitCode: 2,
    skipped: false,
    reason: 'gate_fast_failed',
    output: truncated || `pnpm gate:fast failed with exit code ${execResult.status ?? 'unknown'}.`,
  };
}

function parseCliArgs(argv) {
  let force = false;
  let root;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--force') {
      force = true;
    } else if (arg === '--root') {
      root = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--root=')) {
      root = arg.slice('--root='.length);
    }
  }

  return { force, root };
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

function parseStopHookActive(rawStdin) {
  if (!rawStdin || !rawStdin.trim()) {
    return false;
  }
  try {
    const payload = JSON.parse(rawStdin);
    return payload?.stop_hook_active === true;
  } catch {
    return false;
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
  const stopHookActive = parseStopHookActive(readStdinSync());
  const result = runStopGate({
    root: args.root,
    stopHookActive,
    force: args.force,
  });

  if (result.exitCode !== 0 && result.output) {
    console.error(`[gate:stop] ${result.output}`);
  }

  process.exit(result.exitCode);
}
