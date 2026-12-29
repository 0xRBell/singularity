#!/usr/bin/env node
/**
 * Local Electron + Vite dev orchestrator:
 * 1. Starts `@singularity/web` Vite dev server on 127.0.0.1:5173
 * 2. Waits for the dev server to accept HTTP requests
 * 3. Launches `@singularity/desktop` pointed at ELECTRON_RENDERER_URL
 * 4. Tears down the Vite child cleanly when Electron exits or on SIGINT/SIGTERM
 */

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const webUrl = process.env.ELECTRON_RENDERER_URL?.trim() || 'http://127.0.0.1:5173';
const pnpmCmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';

let webChild = null;
let desktopChild = null;
let shuttingDown = false;

function terminateChild(child) {
  if (!child || child.killed || child.exitCode !== null) return;
  try {
    child.kill('SIGTERM');
  } catch {
    // Ignore already exited child
  }
}

function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  terminateChild(desktopChild);
  terminateChild(webChild);
  setTimeout(() => {
    process.exit(exitCode);
  }, 150).unref();
}

async function waitForUrl(url, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (shuttingDown) return false;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1000);
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timer);
      if (res.status < 500) {
        return true;
      }
    } catch {
      // Wait for Vite to finish binding
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return false;
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

webChild = spawn(pnpmCmd, ['--filter', '@singularity/web', 'dev'], {
  cwd: repoRoot,
  stdio: 'inherit',
  env: process.env,
});

webChild.on('exit', (code, signal) => {
  if (shuttingDown) return;
  if (!desktopChild) {
    console.error(
      `[dev] @singularity/web dev server exited before becoming ready (${signal ?? `code ${code ?? 1}`}).`,
    );
    shutdown(code ?? 1);
  } else {
    shutdown(code ?? 0);
  }
});

const ready = await waitForUrl(webUrl);
if (!ready) {
  if (!shuttingDown) {
    console.error(`[dev] Timed out waiting for @singularity/web dev server at ${webUrl}.`);
    shutdown(1);
  }
} else if (!shuttingDown) {
  desktopChild = spawn(pnpmCmd, ['--filter', '@singularity/desktop', 'dev'], {
    cwd: repoRoot,
    stdio: 'inherit',
    env: {
      ...process.env,
      ELECTRON_RENDERER_URL: webUrl,
    },
  });

  desktopChild.on('exit', (code) => {
    shutdown(code ?? 0);
  });
}
