import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeRepoRelativePath, resolveCanonicalPath } from './pre-edit.mjs';

const LINTABLE_PATH_RE = /^(apps|packages|scripts|tests)\/.*\.(ts|mts|js|mjs|svelte)$/;
const MISSING_INSTALL_MESSAGE = 'Run "mise exec -- pnpm install" before executing gates';

/**
 * Determine whether a repo-relative POSIX path is a code file subject to post-edit ESLint.
 * @param {string} relPath
 * @returns {boolean}
 */
export function isLintableCodeFile(relPath) {
  if (!relPath || relPath.startsWith('../') || relPath === '..') {
    return false;
  }
  return LINTABLE_PATH_RE.test(relPath);
}

/**
 * Run ESLint on a single edited file when applicable.
 * @param {{
 *   filePath: string,
 *   root?: string,
 *   cacheLocation?: string,
 *   runEslint?: (command: string, args: string[], cwd: string) => { status: number | null, stdout: string, stderr: string, error?: unknown }
 * }} options
 * @returns {{
 *   exitCode: 0 | 2,
 *   skipped: boolean,
 *   relPath: string,
 *   warning?: string,
 *   output?: string,
 * }}
 */
export function runPostEdit(options) {
  const root = resolveCanonicalPath(options.root ?? process.cwd());
  const relPath = normalizeRepoRelativePath(options.filePath, root);

  if (!isLintableCodeFile(relPath)) {
    return { exitCode: 0, skipped: true, relPath };
  }

  const rawAbsFile = path.isAbsolute(options.filePath)
    ? path.resolve(options.filePath)
    : path.resolve(root, options.filePath);
  const absFile = resolveCanonicalPath(rawAbsFile);

  if (!fs.existsSync(absFile)) {
    return { exitCode: 0, skipped: true, relPath };
  }

  const eslintJs = path.join(root, 'node_modules', 'eslint', 'bin', 'eslint.js');
  const binName = process.platform === 'win32' ? 'eslint.cmd' : 'eslint';
  const eslintBin = path.join(root, 'node_modules', '.bin', binName);
  const hasEslintJs = fs.existsSync(eslintJs);
  const hasEslintBin = fs.existsSync(eslintBin);

  if (!hasEslintJs && !hasEslintBin && !options.runEslint) {
    return {
      exitCode: 0,
      skipped: true,
      relPath,
      warning: MISSING_INSTALL_MESSAGE,
    };
  }

  const cacheLocation = options.cacheLocation
    ? path.resolve(options.cacheLocation)
    : path.join(root, '.cache', 'eslint');
  const baseArgs = ['--cache', '--cache-location', cacheLocation, absFile];
  const command = hasEslintJs ? process.execPath : eslintBin;
  const eslintArgs = hasEslintJs ? [eslintJs, ...baseArgs] : baseArgs;
  const useShell = !hasEslintJs && process.platform === 'win32' && eslintBin.endsWith('.cmd');

  const execResult = options.runEslint
    ? options.runEslint(command, eslintArgs, root)
    : spawnSync(command, eslintArgs, {
        cwd: root,
        encoding: 'utf8',
        shell: useShell,
      });

  if (execResult.status === 0 && !execResult.error) {
    return { exitCode: 0, skipped: false, relPath };
  }

  const errorMessage =
    execResult.error instanceof Error
      ? execResult.error.message
      : typeof execResult.error === 'string'
        ? execResult.error
        : '';

  const output = [errorMessage, execResult.stdout, execResult.stderr]
    .filter((chunk) => typeof chunk === 'string' && chunk.trim().length > 0)
    .join('\n')
    .trim();

  return {
    exitCode: 2,
    skipped: false,
    relPath,
    output:
      output || `ESLint failed on ${relPath} with exit code ${execResult.status ?? 'unknown'}.`,
  };
}

function parseCliArgs(argv) {
  let filePath;
  let root;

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
    }
  }

  return { filePath, root };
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
    return null;
  }
  try {
    const payload = JSON.parse(rawStdin);
    const candidate = payload?.tool_input?.file_path ?? payload?.tool_input?.path;
    return typeof candidate === 'string' && candidate.trim().length > 0 ? candidate : null;
  } catch {
    return null;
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
  const targetFile = args.filePath ?? extractFilePathFromHookPayload(readStdinSync());

  if (!targetFile) {
    process.exit(0);
  }

  const result = runPostEdit({
    filePath: targetFile,
    root: args.root,
  });

  if (result.warning) {
    console.error(`[gate:post-edit] ${result.warning}`);
  }
  if (result.exitCode !== 0 && result.output) {
    console.error(result.output);
  }

  process.exit(result.exitCode);
}
