import { execFile as nodeExecFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(nodeExecFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return result.stdout.trim();
}

export async function initTempGitRepo(
  baseDir: string,
  name: string,
  files: Record<string, string> = {},
): Promise<string> {
  const repoDir = path.join(baseDir, name);
  await fs.mkdir(repoDir, { recursive: true });
  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'user.email', 'scorecard@singularity.local']);
  await git(repoDir, ['config', 'user.name', 'Scorecard']);

  const allFiles: Record<string, string> = {
    'README.md': `# ${name}\n`,
    ...files,
  };
  for (const [relPath, content] of Object.entries(allFiles)) {
    const full = path.join(repoDir, relPath);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content, 'utf8');
  }
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'initial commit']);
  return fs.realpath(repoDir);
}
