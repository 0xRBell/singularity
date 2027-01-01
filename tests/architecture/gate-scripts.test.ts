import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { writeGateAck } from '../../scripts/gates/ack.mjs';
import { isLintableCodeFile, runPostEdit } from '../../scripts/gates/post-edit.mjs';
import {
  evaluatePreEdit,
  isBoundaryPath,
  specNamesBoundary,
} from '../../scripts/gates/pre-edit.mjs';
import { checkDesignsDir, checkSpecContent } from '../../scripts/gates/spec-check.mjs';
import { hasDirtyCodeFiles, runStopGate } from '../../scripts/gates/stop-gate.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../..');

const VALID_READY_SPEC = `# Example Feature

**Status:** Ready

Touches \`packages/contracts/src\`, \`packages/storage/src/sqlite/schema.ts\`, \`packages/storage/src/sqlite/migrations.ts\`, \`docs/adr\`, and \`apps/daemon/package.json\`.

## 1. Non-Goals & Scope Fence
- Nothing out of scope.

## 2. Invariants & Security Boundaries
- Keep everything isolated.

## 6. Ordered Milestones
1. Milestone 1.

## 7. Verification ("Done When")
- All tests pass.
`;

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function runScript(
  scriptRelPath: string,
  args: string[],
  options: { cwd?: string; input?: string } = {},
) {
  return spawnSync(process.execPath, [path.join(REPO_ROOT, scriptRelPath), ...args], {
    cwd: options.cwd ?? REPO_ROOT,
    input: options.input,
    encoding: 'utf8',
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('scripts/gates/spec-check.mjs', () => {
  it('passes on the real repository designs/ directory', () => {
    const result = checkDesignsDir({ dir: path.join(REPO_ROOT, 'designs') });
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.activeSpecs.length).toBeGreaterThan(0);

    const cli = runScript('scripts/gates/spec-check.mjs', []);
    expect(cli.status).toBe(0);
  });

  it('allows Draft specs with TBD markers and partial sections', () => {
    const draft = `# Rough Idea\n\n**Status:** Draft\n\nTBD — still exploring.\n`;
    const result = checkSpecContent(draft, 'designs/rough.md');
    expect(result.status).toBe('Draft');
    expect(result.errors).toEqual([]);
  });

  it('rejects Ready or In Progress specs missing required sections', () => {
    const incomplete = `# Incomplete\n\n**Status:** Ready\n\n## 1. Non-Goals\n- One\n`;
    const result = checkSpecContent(incomplete, 'designs/incomplete.md');
    expect(result.errors.some((e) => e.includes('## 2. Invariants'))).toBe(true);
    expect(result.errors.some((e) => e.includes('## 6. Ordered Milestones'))).toBe(true);
    expect(result.errors.some((e) => e.includes('## 7. Verification'))).toBe(true);
  });

  it('rejects Ready or In Progress specs with bare TBD but permits code blocks and inline code spans', () => {
    const withCodeTbd = `${VALID_READY_SPEC}
Use \`TBD\` in inline code and in fenced code:

\`\`\`md
TBD inside backtick fence
\`\`\`

~~~text
TBD inside tilde fence
~~~
`;
    expect(checkSpecContent(withCodeTbd, 'designs/code-tbd.md').errors).toEqual([]);

    const withBareTbd = `${VALID_READY_SPEC}\nOpen question: TBD later.\n`;
    const badResult = checkSpecContent(withBareTbd, 'designs/bare-tbd.md');
    expect(badResult.errors.some((e) => e.includes('TBD'))).toBe(true);
  });

  it('ignores designs/archive/**, 00-overview.md, and ui-principles.md and enforces --strict-all via CLI', () => {
    const root = makeTempDir('spec-check-');
    writeFile(path.join(root, 'designs/00-overview.md'), '# Overview\n\nTBD\n');
    writeFile(path.join(root, 'designs/ui-principles.md'), '# UI\n\nTBD\n');
    writeFile(path.join(root, 'designs/archive/old.md'), '# Old\n\nTBD\n');
    writeFile(path.join(root, 'designs/draft.md'), '# Draft\n\n**Status:** Draft\n\nTBD\n');

    const okResult = checkDesignsDir({ dir: path.join(root, 'designs') });
    expect(okResult.ok).toBe(true);
    expect(okResult.checkedFiles).toHaveLength(1);

    const cliOk = runScript('scripts/gates/spec-check.mjs', ['--dir', path.join(root, 'designs')]);
    expect(cliOk.status).toBe(0);

    const cliStrict = runScript('scripts/gates/spec-check.mjs', [
      '--dir',
      path.join(root, 'designs'),
      '--strict-all',
    ]);
    expect(cliStrict.status).toBe(1);
    expect(cliStrict.stderr).toContain('draft.md');
  });

  it('validates specs when repo resides under an ancestor archive/ directory (M5)', () => {
    const tmp = makeTempDir('spec-check-archive-parent-');
    const repoRoot = path.join(tmp, 'archive', 'singularity');
    const designsDir = path.join(repoRoot, 'designs');

    // Invalid Ready spec under <tmp>/archive/singularity/designs/foo.md must NOT be ignored.
    writeFile(path.join(designsDir, 'foo.md'), '# Foo\n\n**Status:** Ready\n\nTBD\n');
    // Archived spec under <tmp>/archive/singularity/designs/archive/old.md MUST be ignored.
    writeFile(path.join(designsDir, 'archive', 'old.md'), '# Old\n\nTBD\n');

    const result = checkDesignsDir({ dir: designsDir });
    expect(result.ok).toBe(false);
    expect(result.checkedFiles).toHaveLength(1);
    expect(result.checkedFiles[0].filePath).toBe(path.join(designsDir, 'foo.md'));
    expect(result.errors.some((e) => e.filePath.endsWith('foo.md'))).toBe(true);

    // Explicit files argument outside designsDir still ignores .../designs/archive/**
    const explicitOutside = checkDesignsDir({
      dir: designsDir,
      files: [
        path.join(designsDir, 'foo.md'),
        path.join(tmp, 'other-repo', 'designs', 'archive', 'old.md'),
      ],
    });
    expect(explicitOutside.checkedFiles).toHaveLength(1);
    expect(explicitOutside.checkedFiles[0].filePath).toBe(path.join(designsDir, 'foo.md'));
  });
});

describe('scripts/gates/ack.mjs', () => {
  it('writes valid JSON ack with resolved git branch and rejects blank reason', () => {
    const root = makeTempDir('gate-ack-');
    execFileSync('git', ['init', '-b', 'feat/ack-branch'], { cwd: root, stdio: 'ignore' });

    const cliBad = runScript('scripts/gates/ack.mjs', ['--reason', '   ', '--root', root]);
    expect(cliBad.status).toBe(1);
    expect(cliBad.stderr).toContain('Usage:');

    const cliOk = runScript('scripts/gates/ack.mjs', [
      '--reason',
      'Small schema comment update',
      '--root',
      root,
    ]);
    expect(cliOk.status).toBe(0);

    const ackPath = path.join(root, '.singularity-gate-ack.json');
    const saved = JSON.parse(fs.readFileSync(ackPath, 'utf8'));
    expect(saved.branch).toBe('feat/ack-branch');
    expect(saved.reason).toBe('Small schema comment update');
    expect(typeof saved.createdAt).toBe('string');
  });
});

describe('scripts/gates/pre-edit.mjs', () => {
  it('recognizes scoped architectural boundaries accurately', () => {
    expect(isBoundaryPath('packages/contracts/src/common.ts')).toBe(true);
    expect(isBoundaryPath('packages/contracts/src/common.test.ts')).toBe(false);
    expect(isBoundaryPath('packages/storage/src/sqlite/schema.ts')).toBe(true);
    expect(isBoundaryPath('packages/storage/src/sqlite/migrations.ts')).toBe(true);
    expect(isBoundaryPath('docs/adr/0024-new.md')).toBe(true);
    expect(isBoundaryPath('apps/daemon/package.json')).toBe(true);
    expect(isBoundaryPath('packages/contracts/package.json')).toBe(true);
    expect(isBoundaryPath('apps/daemon/src/index.ts')).toBe(false);
    expect(isBoundaryPath('apps/web/src/App.svelte')).toBe(false);
  });

  it('allows non-boundary edits immediately without specs or ack', () => {
    const root = makeTempDir('pre-edit-non-boundary-');
    const result = evaluatePreEdit({
      root,
      filePath: 'apps/daemon/src/routes/health.ts',
      branch: 'main',
    });
    expect(result.allowed).toBe(true);
    expect(result.exitCode).toBe(0);
  });

  it('blocks boundary edits when neither active spec nor ack exists and allows with valid Ready spec', () => {
    const root = makeTempDir('pre-edit-spec-');
    writeFile(path.join(root, 'designs/draft.md'), '# Draft\n\n**Status:** Draft\n\nTBD\n');

    const blocked = evaluatePreEdit({
      root,
      filePath: 'packages/contracts/src/common.ts',
      branch: 'main',
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.exitCode).toBe(2);
    expect(blocked.message).toContain('gate:ack');

    writeFile(path.join(root, 'designs/feature.md'), VALID_READY_SPEC);
    const allowed = evaluatePreEdit({
      root,
      filePath: 'packages/contracts/src/common.ts',
      branch: 'main',
    });
    expect(allowed.allowed).toBe(true);
    expect(allowed.exitCode).toBe(0);

    // Invalid Ready spec (with TBD) must still block
    writeFile(path.join(root, 'designs/feature.md'), `${VALID_READY_SPEC}\nTBD\n`);
    const blockedInvalidSpec = evaluatePreEdit({
      root,
      filePath: 'packages/storage/src/sqlite/schema.ts',
      branch: 'main',
    });
    expect(blockedInvalidSpec.allowed).toBe(false);
    expect(blockedInvalidSpec.exitCode).toBe(2);
  });

  it('allows a boundary edit only when a Ready spec names that boundary', () => {
    expect(
      specNamesBoundary(
        'Update packages/contracts/src/common.ts',
        'packages/contracts/src/common.ts',
      ),
    ).toBe(true);
    expect(
      specNamesBoundary('Owns packages/contracts/**', 'packages/contracts/src/common.ts'),
    ).toBe(true);
    expect(specNamesBoundary('See docs/adr for decisions', 'docs/adr/0025-example.md')).toBe(true);
    expect(specNamesBoundary('Touches apps/daemon/package.json', 'apps/daemon/package.json')).toBe(
      true,
    );
    expect(specNamesBoundary('Generic package.json note', 'apps/web/package.json')).toBe(false);
    expect(specNamesBoundary('Browser inspection only', 'docs/adr/0025-example.md')).toBe(false);

    const root = makeTempDir('pre-edit-named-boundary-');
    writeFile(
      path.join(root, 'designs/browser.md'),
      `# Browser Inspection

**Status:** Ready

Owns packages/contracts/** and packages/browser/package.json.

## 1. Non-Goals & Scope Fence
- Nothing out of scope.

## 2. Invariants & Security Boundaries
- Keep everything isolated.

## 6. Ordered Milestones
1. Milestone 1.

## 7. Verification ("Done When")
- All tests pass.
`,
    );

    const contractsAllowed = evaluatePreEdit({
      root,
      filePath: 'packages/contracts/src/common.ts',
      branch: 'main',
    });
    expect(contractsAllowed.allowed).toBe(true);

    const adrBlocked = evaluatePreEdit({
      root,
      filePath: 'docs/adr/0099-example.md',
      branch: 'main',
    });
    expect(adrBlocked.allowed).toBe(false);
    expect(adrBlocked.exitCode).toBe(2);
    expect(adrBlocked.message).toContain('do not name architectural boundary');

    const webPkgBlocked = evaluatePreEdit({
      root,
      filePath: 'apps/web/package.json',
      branch: 'main',
    });
    expect(webPkgBlocked.allowed).toBe(false);
  });

  it('allows matching-branch ack and rejects stale-branch ack', () => {
    const root = makeTempDir('pre-edit-ack-');
    writeFile(path.join(root, 'designs/00-overview.md'), '# Overview\n');
    writeGateAck({ root, branch: 'feat/a', reason: 'Sync package deps' });

    const allowed = evaluatePreEdit({
      root,
      filePath: 'apps/daemon/package.json',
      branch: 'feat/a',
    });
    expect(allowed.allowed).toBe(true);
    expect(allowed.exitCode).toBe(0);

    const stale = evaluatePreEdit({
      root,
      filePath: 'apps/daemon/package.json',
      branch: 'feat/b',
    });
    expect(stale.allowed).toBe(false);
    expect(stale.exitCode).toBe(2);
    expect(stale.message).toContain('Stale acknowledgment');
    expect(stale.message).toContain('feat/a');
    expect(stale.message).toContain('feat/b');
  });

  it('handles Claude Code PreToolUse JSON on stdin and fails open on malformed stdin', () => {
    const root = makeTempDir('pre-edit-cli-');
    writeFile(path.join(root, 'designs/00-overview.md'), '# Overview\n');

    const blockedCli = runScript(
      'scripts/gates/pre-edit.mjs',
      ['--root', root, '--branch', 'main'],
      {
        input: JSON.stringify({
          tool_name: 'Edit',
          tool_input: { file_path: path.join(root, 'docs/adr/0099-example.md') },
        }),
      },
    );
    expect(blockedCli.status).toBe(2);
    expect(blockedCli.stderr).toContain('docs/adr/0099-example.md');

    const malformedCli = runScript('scripts/gates/pre-edit.mjs', ['--root', root], {
      input: '{not valid json',
    });
    expect(malformedCli.status).toBe(0);
    expect(malformedCli.stderr).toContain('Warning:');
  });

  it('canonicalizes symlinked roots and non-existent Write targets (M4) and explains unresolved branch for ack (MINOR #5)', () => {
    const base = makeTempDir('pre-edit-symlink-');
    const realRoot = path.join(base, 'real-repo');
    const linkRoot = path.join(base, 'link-repo');
    writeFile(path.join(realRoot, 'designs/00-overview.md'), '# Overview\n');
    fs.symlinkSync(realRoot, linkRoot, 'dir');

    // Target passed via realRoot while root is linkRoot, including non-existent nested dir for Write
    const newBoundaryTarget = path.join(realRoot, 'packages/contracts/src/nested/new-contract.ts');
    const blockedViaSymlink = evaluatePreEdit({
      root: linkRoot,
      filePath: newBoundaryTarget,
      branch: 'main',
    });
    expect(blockedViaSymlink.allowed).toBe(false);
    expect(blockedViaSymlink.exitCode).toBe(2);
    expect(blockedViaSymlink.relPath).toBe('packages/contracts/src/nested/new-contract.ts');

    // Valid ack exists, but root is not a git repo so branch cannot be resolved
    writeGateAck({ root: realRoot, branch: 'feat/x', reason: 'Update contract' });
    const unresolvedBranch = evaluatePreEdit({
      root: linkRoot,
      filePath: newBoundaryTarget,
    });
    expect(unresolvedBranch.allowed).toBe(false);
    expect(unresolvedBranch.exitCode).toBe(2);
    expect(unresolvedBranch.message).toContain('Could not determine the current git branch');
    expect(unresolvedBranch.message).toContain('.singularity-gate-ack.json');
  });
});

describe('scripts/gates/post-edit.mjs', () => {
  it('skips non-code files and detects missing eslint binary gracefully', () => {
    expect(isLintableCodeFile('designs/shift-left-mechanical-gates.md')).toBe(false);
    expect(isLintableCodeFile('package.json')).toBe(false);
    expect(isLintableCodeFile('apps/web/src/App.svelte')).toBe(true);
    expect(isLintableCodeFile('scripts/gates/post-edit.mjs')).toBe(true);

    const root = makeTempDir('post-edit-missing-bin-');
    writeFile(path.join(root, 'README.md'), '# Doc\n');
    const skipDoc = runPostEdit({ root, filePath: 'README.md' });
    expect(skipDoc.exitCode).toBe(0);
    expect(skipDoc.skipped).toBe(true);

    writeFile(path.join(root, 'apps/daemon/src/sample.ts'), 'export const x = 1;\n');
    const missingBin = runPostEdit({ root, filePath: 'apps/daemon/src/sample.ts' });
    expect(missingBin.exitCode).toBe(0);
    expect(missingBin.warning).toBe('Run "mise exec -- pnpm install" before executing gates');
  });

  it('runs real ESLint CLI on touched file via stdin hook payload and exits 2 on lint failures', () => {
    const root = makeTempDir('post-edit-eslint-');
    fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(root, 'node_modules'), 'dir');
    fs.copyFileSync(
      path.join(REPO_ROOT, 'eslint.config.mjs'),
      path.join(root, 'eslint.config.mjs'),
    );

    const badTsFile = path.join(root, 'apps/daemon/src/bad.ts');
    writeFile(badTsFile, 'const unusedVar = 123;\n');

    const failTsCli = runScript('scripts/gates/post-edit.mjs', ['--root', root], {
      input: JSON.stringify({ tool_input: { file_path: badTsFile } }),
    });
    expect(failTsCli.status).toBe(2);
    expect(failTsCli.stderr).toContain('no-unused-vars');
  });

  it('invokes eslint.js via process.execPath, handles symlinked roots (M4), and surfaces execResult.error (M6)', () => {
    const base = makeTempDir('post-edit-fast-');
    const realRoot = path.join(base, 'real-repo');
    const linkRoot = path.join(base, 'link-repo');
    const eslintJs = path.join(realRoot, 'node_modules/eslint/bin/eslint.js');
    writeFile(eslintJs, '// stub\n');
    fs.symlinkSync(realRoot, linkRoot, 'dir');

    const goodFile = path.join(realRoot, 'apps/daemon/src/good.ts');
    const badSvelteFile = path.join(realRoot, 'apps/web/src/Legacy.svelte');
    writeFile(goodFile, 'export const answer = 42;\n');
    writeFile(badSvelteFile, '<script>\n  export let legacyProp = 1;\n</script>\n');

    /** @type {{ command?: string, args?: string[], cwd?: string }} */
    const captured = {};
    const passSymlink = runPostEdit({
      root: linkRoot,
      filePath: goodFile,
      runEslint: (command, args, cwd) => {
        captured.command = command;
        captured.args = args;
        captured.cwd = cwd;
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    expect(passSymlink.exitCode).toBe(0);
    expect(passSymlink.skipped).toBe(false);
    expect(passSymlink.relPath).toBe('apps/daemon/src/good.ts');
    expect(captured.command).toBe(process.execPath);
    expect(captured.args?.[0]).toBe(fs.realpathSync(eslintJs));
    expect(captured.cwd).toBe(fs.realpathSync(realRoot));

    const failSvelte = runPostEdit({
      root: realRoot,
      filePath: badSvelteFile,
      runEslint: () => ({
        status: 1,
        stdout: 'apps/web/src/Legacy.svelte:2:3 error export let is forbidden in Svelte 5',
        stderr: '',
      }),
    });
    expect(failSvelte.exitCode).toBe(2);
    expect(failSvelte.output).toContain('export let');

    const spawnError = runPostEdit({
      root: realRoot,
      filePath: goodFile,
      runEslint: () => ({
        status: null,
        stdout: '',
        stderr: '',
        error: new Error('spawn EINVAL'),
      }),
    });
    expect(spawnError.exitCode).toBe(2);
    expect(spawnError.output).toContain('spawn EINVAL');
  });
});

describe('scripts/gates/stop-gate.mjs', () => {
  it('detects dirty code files accurately', () => {
    expect(hasDirtyCodeFiles('')).toBe(false);
    expect(hasDirtyCodeFiles(' M designs/spec.md\n?? README.md\n')).toBe(false);
    expect(hasDirtyCodeFiles(' M apps/web/src/App.svelte\n')).toBe(true);
    expect(hasDirtyCodeFiles('?? tests/architecture/new.test.ts\n')).toBe(true);
    expect(hasDirtyCodeFiles('R  docs/old.md -> scripts/gates/moved.mjs\n')).toBe(true);
  });

  it('exits 0 immediately when stop_hook_active is true or no code files are dirty', () => {
    let gateRan = false;
    const hookLoop = runStopGate({
      stopHookActive: true,
      force: true,
      runGateFast: () => {
        gateRan = true;
        return { status: 1, stdout: '', stderr: 'should not run' };
      },
    });
    expect(hookLoop.exitCode).toBe(0);
    expect(hookLoop.reason).toBe('stop_hook_active');
    expect(gateRan).toBe(false);

    const cleanTree = runStopGate({
      getGitStatus: () => ' M designs/cli-and-mcp-server.md\n',
      runGateFast: () => {
        gateRan = true;
        return { status: 1, stdout: '', stderr: 'should not run' };
      },
    });
    expect(cleanTree.exitCode).toBe(0);
    expect(cleanTree.reason).toBe('no_dirty_code_files');
    expect(gateRan).toBe(false);

    const cliLoop = runScript('scripts/gates/stop-gate.mjs', ['--force'], {
      input: JSON.stringify({ stop_hook_active: true }),
    });
    expect(cliLoop.status).toBe(0);
  });

  it('exits 2 on missing eslint binary or when gate:fast fails on dirty code files', () => {
    const root = makeTempDir('stop-gate-missing-eslint-');
    const missingBin = runStopGate({
      root,
      force: true,
    });
    expect(missingBin.exitCode).toBe(2);
    expect(missingBin.output).toBe('Run "mise exec -- pnpm install" before executing gates');

    const failedFast = runStopGate({
      root,
      getGitStatus: () => ' M packages/contracts/src/common.ts\n',
      runGateFast: () => ({ status: 1, stdout: '', stderr: 'typecheck failed' }),
    });
    expect(failedFast.exitCode).toBe(2);
    expect(failedFast.output).toContain('typecheck failed');

    const passedFast = runStopGate({
      root,
      getGitStatus: () => ' M packages/contracts/src/common.ts\n',
      runGateFast: () => ({ status: 0, stdout: 'ok', stderr: '' }),
    });
    expect(passedFast.exitCode).toBe(0);
  });

  it('preserves tail 80 lines of >100-line failures and falls back to mise on pnpm ENOENT (M6)', () => {
    const root = makeTempDir('stop-gate-m6-');
    const manyLines = Array.from({ length: 105 }, (_, i) => `gate-line-${i + 1}`).join('\n');

    const tailed = runStopGate({
      root,
      force: true,
      runGateFast: () => ({ status: 1, stdout: manyLines, stderr: '' }),
    });
    expect(tailed.exitCode).toBe(2);
    expect(tailed.output).toContain('... (output truncated)');
    expect(tailed.output).toContain('gate-line-100');
    expect(tailed.output).toContain('gate-line-105');
    expect(tailed.output).not.toContain('gate-line-1\n');
    expect(tailed.output).not.toContain('gate-line-25\n');

    /** @type {Array<{ cmd: string, args: readonly string[] }>} */
    const calls = [];
    const fallbackPass = runStopGate({
      root,
      force: true,
      spawnCommand: (cmd, args) => {
        calls.push({ cmd, args: args ?? [] });
        if (calls.length === 1) {
          const err = Object.assign(new Error('spawn pnpm ENOENT'), { code: 'ENOENT' });
          return {
            pid: 0,
            output: [],
            stdout: '',
            stderr: '',
            status: null,
            signal: null,
            error: err,
          };
        }
        return {
          pid: 1,
          output: [],
          stdout: 'ok',
          stderr: '',
          status: 0,
          signal: null,
        };
      },
    });
    expect(fallbackPass.exitCode).toBe(0);
    expect(fallbackPass.reason).toBe('passed');
    expect(calls).toHaveLength(2);
    expect(calls[1].args).toEqual(['exec', '--', 'pnpm', 'gate:fast']);

    const fallbackFail = runStopGate({
      root,
      force: true,
      spawnCommand: () => {
        const err = Object.assign(new Error('spawn ENOENT fatal'), { code: 'ENOENT' });
        return {
          pid: 0,
          output: [],
          stdout: '',
          stderr: '',
          status: null,
          signal: null,
          error: err,
        };
      },
    });
    expect(fallbackFail.exitCode).toBe(2);
    expect(fallbackFail.output).toContain('spawn ENOENT fatal');
  });
});
