import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

describe('Domain-review mechanical gates', () => {
  describe('Git and gh argv from Agent or HTTP branch/base input', () => {
    it('validates branch/base names and uses -- before git path/ref operands', () => {
      const source = readRepoFile('apps/daemon/src/code/git-worktree.ts');
      expect(source).toContain('assertValidGitBranchName');

      const createManaged = source.slice(
        source.indexOf('async createManagedWorktree'),
        source.indexOf('async recreateManagedWorktree'),
      );
      expect(createManaged).toContain('assertValidGitBranchName');
      expect(createManaged).toMatch(/worktree',\s*'add'[\s\S]*'--'/);

      const openPr = source.slice(source.indexOf('async openOrEditPullRequest'));
      expect(openPr).toContain('assertValidGitBranchName');
      expect(openPr).toMatch(/--base/);
    });
  });

  describe('Electron BrowserWindow flags, loopback UI URL, and will-redirect allowlisting', () => {
    it('keeps the packaged renderer on loopback with hardened window flags and redirect allowlisting', () => {
      const main = readRepoFile('apps/desktop/src/main/index.ts');
      const helpers = readRepoFile('apps/desktop/src/main/shell-helpers.ts');

      expect(main).toMatch(/contextIsolation:\s*true/);
      expect(main).toMatch(/nodeIntegration:\s*false/);
      expect(main).toMatch(/sandbox:\s*true/);
      expect(main).toContain("on('will-redirect'");
      expect(main).toContain('isAllowedWindowNavigation');

      expect(helpers).toMatch(/isLoopbackHost|isLoopbackHostname|127\.0\.0\.1/);
      expect(helpers).toContain('resolveTargetWorkbenchUrl');
    });
  });

  describe('singularity stdio daemon.token loopback restriction', () => {
    it('sends daemon.token only after a loopback check unless the user opts in', () => {
      const bridge = readRepoFile('apps/cli/src/stdio-bridge.ts');
      const cli = readRepoFile('apps/cli/src/index.ts');
      expect(bridge).toMatch(/isLoopbackHost|loopback/);
      expect(bridge).toContain('Authorization');
      expect(cli).toMatch(
        /allow-non-loopback|allowNonLoopback|allow-remote-token|allowRemoteToken/,
      );
    });
  });

  describe('Release verify and Knip coverage', () => {
    it('runs pnpm gate in release verify and includes apps/cli in Knip', () => {
      const release = readRepoFile('.github/workflows/release.yml');
      const verifyIdx = release.indexOf('verify:');
      const packageIdx = release.indexOf('package:');
      const verifyBlock = release.slice(verifyIdx, packageIdx);
      expect(verifyBlock).toContain('pnpm gate');
      expect(verifyBlock).not.toMatch(/pnpm build\s*$/m);

      const knip = JSON.parse(readRepoFile('knip.json')) as {
        workspaces?: Record<string, unknown>;
      };
      expect(knip.workspaces?.['apps/cli']).toBeTruthy();
    });
  });
});
