import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertPathWithin,
  expandHomePath,
  initAppInternalDirectory,
  initBotHomeDirectory,
  initWorkspaceFilesystem,
  resolveBotWorkspacePaths,
  resolveWorkspacePaths,
} from './filesystem.js';

describe('Workspace filesystem initialization & path safety', () => {
  const createdDirs: string[] = [];

  afterEach(async () => {
    for (const dir of createdDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('expands leading tilde paths and rejects empty or null-byte paths', () => {
    expect(expandHomePath('~/Singularity')).toBe(path.join(os.homedir(), 'Singularity'));
    expect(expandHomePath('~')).toBe(os.homedir());
    expect(expandHomePath('/tmp/test')).toBe('/tmp/test');

    expect(() => expandHomePath('')).toThrow(/empty/i);
    expect(() => expandHomePath('   ')).toThrow(/empty/i);
    expect(() => expandHomePath('/tmp/bad\0path')).toThrow(/null/i);
  });

  it('prevents directory traversal via assertPathWithin and BotSlug validation', async () => {
    expect(assertPathWithin('/tmp/bots', '/tmp/bots/researcher')).toBe(
      path.resolve('/tmp/bots/researcher'),
    );
    expect(() => assertPathWithin('/tmp/bots', '/tmp/bots')).toThrow(/escapes/i);
    expect(() => assertPathWithin('/tmp/bots', '/tmp/bots/../secret')).toThrow(/escapes/i);
    expect(() => assertPathWithin('/tmp/bots', '/tmp/bots-evil/x')).toThrow(/escapes/i);

    expect(() => resolveBotWorkspacePaths('/tmp/ws', '../escape')).toThrow(/Invalid bot slug/i);
    expect(() => resolveBotWorkspacePaths('/tmp/ws', 'a/b')).toThrow(/Invalid bot slug/i);
    expect(() => resolveBotWorkspacePaths('/tmp/ws', 'Upper')).toThrow(/Invalid bot slug/i);
    await expect(initBotHomeDirectory('/tmp/ws', '../escape')).rejects.toThrow(
      /Invalid bot slug/i,
    );
  });

  it('scaffolds workspace, bot home, and internal app directories with private permissions', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'singularity-fs-test-'));
    createdDirs.push(tmpRoot);

    const wsRoot = path.join(tmpRoot, 'workspace');
    const resolvedPreview = resolveWorkspacePaths(wsRoot);
    expect(resolvedPreview.agentsMdPath).toBe(path.join(wsRoot, 'AGENTS.md'));

    const wsPaths = await initWorkspaceFilesystem(wsRoot);
    expect((await fs.stat(wsPaths.sharedDir)).isDirectory()).toBe(true);
    expect((await fs.stat(wsPaths.sharedSkillsDir)).isDirectory()).toBe(true);
    expect((await fs.stat(wsPaths.botsDir)).isDirectory()).toBe(true);
    expect((await fs.stat(wsPaths.servicesDir)).isDirectory()).toBe(true);

    const botPaths = await initBotHomeDirectory(wsRoot, 'generalist');
    expect((await fs.stat(botPaths.botHomeDir)).isDirectory()).toBe(true);
    expect((await fs.stat(botPaths.memoryDir)).isDirectory()).toBe(true);
    expect((await fs.stat(botPaths.skillsDir)).isDirectory()).toBe(true);
    expect((await fs.stat(botPaths.artifactsDir)).isDirectory()).toBe(true);
    const privateStat = await fs.stat(botPaths.privateDir);
    expect(privateStat.isDirectory()).toBe(true);
    if (process.platform !== 'win32') {
      expect(privateStat.mode & 0o777).toBe(0o700);
    }

    const internalRoot = path.join(tmpRoot, 'internal');
    const internalPaths = await initAppInternalDirectory(internalRoot);
    expect((await fs.stat(internalPaths.logsDir)).isDirectory()).toBe(true);
    expect((await fs.stat(internalPaths.pluginsDir)).isDirectory()).toBe(true);
    expect((await fs.stat(internalPaths.runDir)).isDirectory()).toBe(true);
    expect(internalPaths.configPath).toBe(path.join(internalRoot, 'config.json'));
    expect(internalPaths.tokenPath).toBe(path.join(internalRoot, 'daemon.token'));
    expect(internalPaths.defaultDbPath).toBe(path.join(internalRoot, 'singularity.db'));
    if (process.platform !== 'win32') {
      expect((await fs.stat(internalPaths.appInternalRoot)).mode & 0o777).toBe(0o700);
    }
  });
});
