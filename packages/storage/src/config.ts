import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DaemonConfigSchema, type DaemonConfig } from '@singularity/contracts';
import { expandHomePath } from './filesystem.js';

/**
 * Reads and validates `~/.singularity/config.json`.
 * Returns default DaemonConfig if the file does not exist yet.
 */
export async function readDaemonConfig(configPath: string): Promise<DaemonConfig> {
  const resolved = path.resolve(expandHomePath(configPath));
  try {
    const raw = await fs.readFile(resolved, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return DaemonConfigSchema.parse(parsed);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return DaemonConfigSchema.parse({});
    }
    throw err;
  }
}

/**
 * Validates and atomically writes `~/.singularity/config.json` (mode `0600`).
 */
export async function writeDaemonConfig(
  configPath: string,
  config: Partial<DaemonConfig>,
): Promise<DaemonConfig> {
  const validated = DaemonConfigSchema.parse(config);
  const resolved = path.resolve(expandHomePath(configPath));
  const dir = path.dirname(resolved);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });

  const tmpPath = path.join(dir, `.config.${crypto.randomUUID()}.tmp`);
  const serialized = `${JSON.stringify(validated, null, 2)}\n`;
  await fs.writeFile(tmpPath, serialized, { mode: 0o600, encoding: 'utf8' });
  await fs.rename(tmpPath, resolved);
  return validated;
}
