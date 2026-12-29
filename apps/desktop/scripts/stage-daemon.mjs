import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(desktopDir, '../..');
const stageDir = path.join(desktopDir, 'build', 'daemon');
const webDistDir = path.join(repoRoot, 'apps', 'web', 'dist');
const webIndexHtml = path.join(webDistDir, 'index.html');

if (!fs.existsSync(webIndexHtml)) {
  console.error(
    `[stage-daemon] Missing built web UI at ${webIndexHtml}.\n` +
      'Run "mise exec -- pnpm --filter @singularity/web build" first.',
  );
  process.exit(1);
}

fs.rmSync(stageDir, { recursive: true, force: true });
fs.mkdirSync(path.dirname(stageDir), { recursive: true });

execSync(`pnpm --filter @singularity/daemon deploy --prod --legacy "${stageDir}"`, {
  cwd: repoRoot,
  stdio: 'inherit',
});

// DaemonLifecycleManager looks for <resourcesPath>/daemon/index.js
const distDir = path.join(stageDir, 'dist');
const shouldCopyRuntimeFile = (src) => {
  if (fs.statSync(src).isDirectory()) return true;
  const name = path.basename(src);
  if (name.endsWith('.d.ts') || name.endsWith('.map')) return false;
  if (name.includes('.test.')) return false;
  return true;
};
if (fs.existsSync(distDir)) {
  for (const entry of fs.readdirSync(distDir)) {
    fs.cpSync(path.join(distDir, entry), path.join(stageDir, entry), {
      recursive: true,
      filter: shouldCopyRuntimeFile,
    });
  }
  fs.rmSync(distDir, { recursive: true, force: true });
}

for (const unused of ['src', 'tsconfig.json']) {
  fs.rmSync(path.join(stageDir, unused), { recursive: true, force: true });
}

// Stage the built @singularity/web bundle once at <resourcesPath>/daemon/web
const stageWebDir = path.join(stageDir, 'web');
fs.rmSync(stageWebDir, { recursive: true, force: true });
fs.cpSync(webDistDir, stageWebDir, { recursive: true });
