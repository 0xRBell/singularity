import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ACK_FILENAME = '.singularity-gate-ack.json';

/**
 * Resolve the current git branch for a repository root.
 * @param {string} root
 * @returns {string}
 */
export function resolveGitBranch(root) {
  try {
    const branch = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (branch) {
      return branch;
    }
  } catch {
    // Fall back to rev-parse for detached HEAD or older git edge cases.
  }

  return execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

/**
 * Write a branch-scoped gate acknowledgment file under `<root>/.singularity-gate-ack.json`.
 * @param {{ reason: string, root?: string, branch?: string }} options
 * @returns {{ ackPath: string, payload: { branch: string, reason: string, createdAt: string } }}
 */
export function writeGateAck(options) {
  const reason = typeof options.reason === 'string' ? options.reason.trim() : '';
  if (!reason) {
    throw new Error('Missing or blank --reason.');
  }

  const root = path.resolve(options.root ?? process.cwd());
  const branch =
    typeof options.branch === 'string' && options.branch.trim()
      ? options.branch.trim()
      : resolveGitBranch(root);

  const payload = {
    branch,
    reason,
    createdAt: new Date().toISOString(),
  };

  const ackPath = path.join(root, ACK_FILENAME);
  fs.writeFileSync(ackPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return { ackPath, payload };
}

function parseCliArgs(argv) {
  let reason = '';
  let root;
  let branch;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--reason') {
      reason = argv[i + 1] ?? '';
      i += 1;
    } else if (arg.startsWith('--reason=')) {
      reason = arg.slice('--reason='.length);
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

  return { reason, root, branch };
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
  if (!args.reason.trim()) {
    console.error(
      'Usage: node scripts/gates/ack.mjs --reason "<non-empty text>" [--root <dir>] [--branch <name>]',
    );
    process.exit(1);
  }

  try {
    const { ackPath, payload } = writeGateAck(args);
    console.log(
      `[gate:ack] Recorded boundary acknowledgment for branch "${payload.branch}" at ${ackPath}`,
    );
    process.exit(0);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[gate:ack] Failed to write acknowledgment: ${message}`);
    process.exit(1);
  }
}
