import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EncryptedFileSecretStore,
  InMemorySecretStore,
  MacOsKeychainSecretStore,
  SecretRedactor,
  createSecretStore,
  extractSecretRefs,
  resolveRecordSecretPlaceholders,
  resolveSecretPlaceholders,
} from './secrets.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'singularity-secrets-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('SecretStore adapters & redaction', () => {
  it('supports MacOsKeychainSecretStore with injected command executor under dev.singularity.secrets.<workspaceId>', async () => {
    const dir = await makeTempDir();
    const backing = new Map<string, string>();
    const calls: Array<{ command: string; args: string[] }> = [];

    const store = new MacOsKeychainSecretStore({
      workspaceId: 'ws_alpha',
      indexFilePath: path.join(dir, 'refs.json'),
      executor: async (command, args) => {
        calls.push({ command, args });
        const sub = args[0];
        const service = args[args.indexOf('-s') + 1] ?? '';
        const account = args[args.indexOf('-a') + 1] ?? '';
        const key = `${service}::${account}`;

        if (sub === 'add-generic-password') {
          const val = args[args.indexOf('-w') + 1] ?? '';
          backing.set(key, val);
          return { stdout: '', stderr: '' };
        }
        if (sub === 'find-generic-password') {
          const val = backing.get(key);
          if (val === undefined) {
            const err = Object.assign(
              new Error('The specified item could not be found in the keychain.'),
              {
                code: 44,
                stderr:
                  'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.',
              },
            );
            throw err;
          }
          return { stdout: `${val}\n`, stderr: '' };
        }
        if (sub === 'delete-generic-password') {
          if (!backing.has(key)) {
            const err = Object.assign(new Error('item could not be found'), { code: 44 });
            throw err;
          }
          backing.delete(key);
          return { stdout: '', stderr: '' };
        }
        throw new Error(`Unexpected security subcommand: ${sub}`);
      },
    });

    expect(store.service).toBe('dev.singularity.secrets.ws_alpha');
    expect(await store.has('GITHUB_TOKEN')).toBe(false);
    expect(await store.get('GITHUB_TOKEN')).toBeNull();

    await store.set('GITHUB_TOKEN', 'ghp_super_secret_123');
    expect(await store.has('GITHUB_TOKEN')).toBe(true);
    expect(await store.get('GITHUB_TOKEN')).toBe('ghp_super_secret_123');
    expect(await store.listRefs()).toEqual(['GITHUB_TOKEN']);
    expect(await store.getUpdatedAt('GITHUB_TOKEN')).not.toBeNull();

    // Index file must NEVER contain the raw secret value
    const rawIndex = await fs.readFile(path.join(dir, 'refs.json'), 'utf8');
    expect(rawIndex).not.toContain('ghp_super_secret_123');

    await store.delete('GITHUB_TOKEN');
    expect(await store.has('GITHUB_TOKEN')).toBe(false);
    expect(await store.listRefs()).toEqual([]);
    expect(calls.every((c) => c.command === 'security')).toBe(true);
  });

  it('encrypts secrets at rest with AES-256-GCM and 0600 permissions in EncryptedFileSecretStore', async () => {
    const dir = await makeTempDir();
    const store = new EncryptedFileSecretStore({
      appInternalRoot: dir,
      workspaceId: 'ws_default',
    });

    await store.set('LINEAR_API_KEY', 'lin_api_top_secret_999');
    await store.set('SLACK_BOT_TOKEN', 'xoxb-secret-token-42');

    expect(await store.get('LINEAR_API_KEY')).toBe('lin_api_top_secret_999');
    expect(await store.has('SLACK_BOT_TOKEN')).toBe(true);
    expect(await store.listRefs()).toEqual(['LINEAR_API_KEY', 'SLACK_BOT_TOKEN']);

    // Verify ciphertext does not contain plaintext secret values
    const rawVault = await fs.readFile(store.vaultFilePath, 'utf8');
    expect(rawVault).not.toContain('lin_api_top_secret_999');
    expect(rawVault).not.toContain('xoxb-secret-token-42');

    // Verify strict 0600 permissions on both keyfile and encrypted vault
    const keyStat = await fs.stat(store.keyFilePath);
    const vaultStat = await fs.stat(store.vaultFilePath);
    expect(keyStat.mode & 0o777).toBe(0o600);
    expect(vaultStat.mode & 0o777).toBe(0o600);

    // Re-open with a fresh store instance to confirm persistence across restarts
    const reloaded = new EncryptedFileSecretStore({
      appInternalRoot: dir,
      workspaceId: 'ws_default',
    });
    expect(await reloaded.get('LINEAR_API_KEY')).toBe('lin_api_top_secret_999');

    await reloaded.delete('LINEAR_API_KEY');
    expect(await reloaded.has('LINEAR_API_KEY')).toBe(false);
    expect(await reloaded.listRefs()).toEqual(['SLACK_BOT_TOKEN']);
  });

  it('selects platform-appropriate store in createSecretStore', async () => {
    const dir = await makeTempDir();
    const darwinStore = createSecretStore({
      workspaceId: 'ws_1',
      appInternalRoot: dir,
      backend: 'auto',
      platform: 'darwin',
    });
    expect(darwinStore).toBeInstanceOf(MacOsKeychainSecretStore);

    const linuxStore = createSecretStore({
      workspaceId: 'ws_1',
      appInternalRoot: dir,
      backend: 'auto',
      platform: 'linux',
    });
    expect(linuxStore).toBeInstanceOf(EncryptedFileSecretStore);

    const memStore = createSecretStore({
      workspaceId: 'ws_1',
      appInternalRoot: dir,
      backend: 'memory',
    });
    expect(memStore).toBeInstanceOf(InMemorySecretStore);
  });

  it('extracts refs, resolves ${secret:...} placeholders, and redacts resolved values cleanly', async () => {
    const store = new InMemorySecretStore();
    await store.set('GITHUB_TOKEN', 'ghp_987654321_secret');
    await store.set('ORG_ID', 'org_secret_value');

    const refs = extractSecretRefs({
      env: {
        TOKEN: '${secret:GITHUB_TOKEN}',
        COMBO: 'Bearer ${secret:ORG_ID}:${secret:MISSING_KEY}',
      },
    });
    expect(refs).toEqual(['GITHUB_TOKEN', 'MISSING_KEY', 'ORG_ID']);

    const redactor = new SecretRedactor();
    const single = await resolveSecretPlaceholders('Bearer ${secret:GITHUB_TOKEN}', store, {
      redactor,
    });
    expect(single.resolved).toBe('Bearer ghp_987654321_secret');
    expect(single.resolvedRefs).toEqual(['GITHUB_TOKEN']);
    expect(single.missingRefs).toEqual([]);

    const rec = await resolveRecordSecretPlaceholders(
      {
        Authorization: 'Bearer ${secret:ORG_ID}',
        Fallback: '${secret:MISSING_KEY}',
      },
      store,
      { redactor },
    );
    expect(rec.resolved.Authorization).toBe('Bearer org_secret_value');
    expect(rec.resolved.Fallback).toBe('${secret:MISSING_KEY}');
    expect(rec.missingRefs).toEqual(['MISSING_KEY']);

    expect(
      redactor.redact('Failed calling API with ghp_987654321_secret and org_secret_value'),
    ).toBe('Failed calling API with [REDACTED] and [REDACTED]');

    expect(
      redactor.redactUnknown({
        nested: [{ output: 'token=ghp_987654321_secret' }],
      }),
    ).toEqual({
      nested: [{ output: 'token=[REDACTED]' }],
    });
  });
});
