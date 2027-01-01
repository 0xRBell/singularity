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

/** Mirrors Apple SecurityTool split_line for `security -i` command assertions. */
function splitSecurityInteractiveLine(line: string): string[] {
  const args: string[] = [];
  let current = '';
  let state: 'skip' | 'arg' | 'argEsc' | 'quoted' | 'quotedEsc' = 'skip';
  let quoteChar = '';

  for (const ch of line) {
    if (state === 'skip') {
      if (/\s/.test(ch)) continue;
      if (ch === '"' || ch === "'") {
        quoteChar = ch;
        state = 'quoted';
        current = '';
        continue;
      }
      state = 'arg';
      current = ch;
      continue;
    }
    if (state === 'arg') {
      if (ch === '\\') {
        state = 'argEsc';
        continue;
      }
      if (/\s/.test(ch)) {
        args.push(current);
        current = '';
        state = 'skip';
        continue;
      }
      current += ch;
      continue;
    }
    if (state === 'quoted') {
      if (ch === '\\') {
        state = 'quotedEsc';
        continue;
      }
      if (ch === quoteChar) {
        args.push(current);
        current = '';
        state = 'skip';
        continue;
      }
      current += ch;
      continue;
    }
    current += ch;
    state = state === 'argEsc' ? 'arg' : 'quoted';
  }

  if (state !== 'skip') {
    args.push(current);
  }
  return args;
}

function argvContainsSecret(args: string[], secret: string): boolean {
  return args.some((arg) => arg === secret || arg.includes(secret));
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
      executor: async (command, args, options) => {
        calls.push({ command, args });
        const interactive = args[0] === '-i';
        const parsed = interactive
          ? splitSecurityInteractiveLine((options?.stdin ?? '').replace(/\n$/, ''))
          : args;
        const sub = parsed[0];
        const service = parsed[parsed.indexOf('-s') + 1] ?? '';
        const account = parsed[parsed.indexOf('-a') + 1] ?? '';
        const key = `${service}::${account}`;

        if (sub === 'add-generic-password') {
          const val = parsed[parsed.indexOf('-w') + 1] ?? '';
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

  it('does not pass Keychain secret values on security spawn argv during set', async () => {
    const secret = 'ghp_argv_must_not_leak_42';
    const calls: Array<{ command: string; args: string[]; stdin?: string }> = [];
    const backing = new Map<string, string>();

    const store = new MacOsKeychainSecretStore({
      workspaceId: 'ws_argv',
      executor: async (command, args, options) => {
        calls.push({ command, args, stdin: options?.stdin });
        if (args[0] === '-i') {
          const parsed = splitSecurityInteractiveLine((options?.stdin ?? '').replace(/\n$/, ''));
          expect(parsed[0]).toBe('add-generic-password');
          const service = parsed[parsed.indexOf('-s') + 1] ?? '';
          const account = parsed[parsed.indexOf('-a') + 1] ?? '';
          backing.set(`${service}::${account}`, parsed[parsed.indexOf('-w') + 1] ?? '');
          return { stdout: '', stderr: '' };
        }
        if (args[0] === 'find-generic-password') {
          const service = args[args.indexOf('-s') + 1] ?? '';
          const account = args[args.indexOf('-a') + 1] ?? '';
          const val = backing.get(`${service}::${account}`);
          if (val === undefined) {
            throw Object.assign(new Error('item could not be found'), { code: 44 });
          }
          return { stdout: `${val}\n`, stderr: '' };
        }
        throw new Error(`Unexpected security invocation: ${args.join(' ')}`);
      },
    });

    await store.set('GITHUB_TOKEN', secret);
    expect(await store.get('GITHUB_TOKEN')).toBe(secret);

    const setCall = calls.find((call) => call.args[0] === '-i');
    expect(setCall).toBeDefined();
    expect(setCall?.command).toBe('security');
    expect(setCall?.args).toEqual(['-i']);
    expect(argvContainsSecret(setCall?.args ?? [], secret)).toBe(false);
    expect(calls.every((call) => !argvContainsSecret(call.args, secret))).toBe(true);
    expect(setCall?.stdin).toContain(secret);
  });

  it('round-trips Keychain secrets that need security -i quoting', async () => {
    const secret = 'p@ss "w0rd\\with spaces';
    const backing = new Map<string, string>();

    const store = new MacOsKeychainSecretStore({
      workspaceId: 'ws_quote',
      executor: async (_command, args, options) => {
        if (args[0] === '-i') {
          const parsed = splitSecurityInteractiveLine((options?.stdin ?? '').replace(/\n$/, ''));
          const service = parsed[parsed.indexOf('-s') + 1] ?? '';
          const account = parsed[parsed.indexOf('-a') + 1] ?? '';
          backing.set(`${service}::${account}`, parsed[parsed.indexOf('-w') + 1] ?? '');
          return { stdout: '', stderr: '' };
        }
        if (args[0] === 'find-generic-password') {
          const service = args[args.indexOf('-s') + 1] ?? '';
          const account = args[args.indexOf('-a') + 1] ?? '';
          const val = backing.get(`${service}::${account}`);
          if (val === undefined) {
            throw Object.assign(new Error('item could not be found'), { code: 44 });
          }
          return { stdout: `${val}\n`, stderr: '' };
        }
        throw new Error(`Unexpected security invocation: ${args.join(' ')}`);
      },
    });

    await store.set('QUOTED_TOKEN', secret);
    expect(await store.get('QUOTED_TOKEN')).toBe(secret);
  });

  it('rejects Keychain secrets that cannot be written through security -i', async () => {
    const store = new MacOsKeychainSecretStore({
      workspaceId: 'ws_reject',
      executor: async () => {
        throw new Error('security should not be spawned for rejected secrets');
      },
    });

    await expect(store.set('BAD_TOKEN', 'line1\nline2')).rejects.toThrow(/NUL or newline/);
    await expect(store.set('HUGE_TOKEN', 'x'.repeat(5000))).rejects.toThrow(/too large/);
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
