import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readDaemonConfig, writeDaemonConfig } from './config.js';

describe('Daemon config persistence (~/.singularity/config.json)', () => {
  const createdDirs: string[] = [];

  afterEach(async () => {
    for (const dir of createdDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('returns default config when file does not exist and round-trips atomic writes', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'singularity-cfg-test-'));
    createdDirs.push(tmpRoot);
    const cfgPath = path.join(tmpRoot, 'nested', 'config.json');

    const defaults = await readDaemonConfig(cfgPath);
    expect(defaults.host).toBe('127.0.0.1');
    expect(defaults.port).toBe(43010);
    expect(defaults.storage.adapter).toBe('sqlite');

    const written = await writeDaemonConfig(cfgPath, {
      port: 43111,
      workspaceRoot: '~/Singularity',
      storage: {
        adapter: 'sqlite',
        sqlite: { path: path.join(tmpRoot, 'custom.db') },
      },
    });
    expect(written.port).toBe(43111);

    const readBack = await readDaemonConfig(cfgPath);
    expect(readBack).toEqual(written);
  });

  it('throws on invalid JSON or invalid schema values', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'singularity-cfg-err-'));
    createdDirs.push(tmpRoot);
    const cfgPath = path.join(tmpRoot, 'config.json');

    await fs.writeFile(cfgPath, '{ invalid json', 'utf8');
    await expect(readDaemonConfig(cfgPath)).rejects.toThrow();

    await fs.writeFile(cfgPath, JSON.stringify({ port: 80 }), 'utf8');
    await expect(readDaemonConfig(cfgPath)).rejects.toThrow();
  });
});
