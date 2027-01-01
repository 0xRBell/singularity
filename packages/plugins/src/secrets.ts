import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const SECRET_REF_PATTERN = /^[A-Za-z0-9._:/-]+$/;
const SECRET_PLACEHOLDER_RE = /\$\{secret:([A-Za-z0-9._:/-]+)\}/g;

export interface SecretStore {
  get(secretRef: string): Promise<string | null>;
  set(secretRef: string, value: string): Promise<void>;
  delete(secretRef: string): Promise<void>;
  has(secretRef: string): Promise<boolean>;
  listRefs?(): Promise<string[]>;
  getUpdatedAt?(secretRef: string): Promise<string | null>;
}

export function assertValidSecretRef(secretRef: string): string {
  const trimmed = secretRef.trim();
  if (!trimmed || trimmed.startsWith('-') || !SECRET_REF_PATTERN.test(trimmed)) {
    throw new Error(
      `Invalid secret reference "${secretRef}". Use letters, numbers, '.', '_', ':', '/', or '-'.`,
    );
  }
  return trimmed;
}

export class InMemorySecretStore implements SecretStore {
  private readonly secrets = new Map<string, { value: string; updatedAt: string }>();

  async get(secretRef: string): Promise<string | null> {
    const ref = assertValidSecretRef(secretRef);
    return this.secrets.get(ref)?.value ?? null;
  }

  async set(secretRef: string, value: string): Promise<void> {
    const ref = assertValidSecretRef(secretRef);
    this.secrets.set(ref, { value, updatedAt: new Date().toISOString() });
  }

  async delete(secretRef: string): Promise<void> {
    const ref = assertValidSecretRef(secretRef);
    this.secrets.delete(ref);
  }

  async has(secretRef: string): Promise<boolean> {
    const ref = assertValidSecretRef(secretRef);
    return this.secrets.has(ref);
  }

  async listRefs(): Promise<string[]> {
    return Array.from(this.secrets.keys()).sort();
  }

  async getUpdatedAt(secretRef: string): Promise<string | null> {
    const ref = assertValidSecretRef(secretRef);
    return this.secrets.get(ref)?.updatedAt ?? null;
  }
}

export interface KeychainCommandOptions {
  /** Written to the child stdin. Used so Keychain set never puts the secret on argv. */
  stdin?: string;
}

export type KeychainCommandExecutor = (
  command: string,
  args: string[],
  options?: KeychainCommandOptions,
) => Promise<{ stdout: string; stderr: string }>;

/** Apple SecurityTool interactive mode reads one command per line into a 4096-byte buffer. */
const SECURITY_INTERACTIVE_MAX_LINE = 4095;

const KEYCHAIN_SPAWN_ENV = {
  PATH: process.env.PATH ?? '',
  HOME: process.env.HOME ?? '',
  TMPDIR: process.env.TMPDIR ?? '',
};

const defaultKeychainExecutor: KeychainCommandExecutor = async (command, args, options) => {
  if (options?.stdin === undefined) {
    const { stdout, stderr } = await execFileAsync(command, args, {
      encoding: 'utf8',
      timeout: 10_000,
      maxBuffer: 1024 * 1024,
      env: KEYCHAIN_SPAWN_ENV,
    });
    return { stdout, stderr };
  }

  const stdin = options.stdin;
  return await new Promise((resolve, reject) => {
    let settled = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };
    const child = execFile(
      command,
      args,
      {
        encoding: 'utf8',
        timeout: 10_000,
        maxBuffer: 1024 * 1024,
        env: KEYCHAIN_SPAWN_ENV,
      },
      (error, stdout, stderr) => {
        if (error) {
          settle(() => reject(error));
          return;
        }
        settle(() => resolve({ stdout, stderr }));
      },
    );
    if (!child.stdin) {
      child.kill();
      settle(() => reject(new Error('Keychain command stdin is unavailable')));
      return;
    }
    child.stdin.on('error', (err) => settle(() => reject(err)));
    child.stdin.end(stdin, 'utf8');
  });
};

/**
 * Quote one argument for `security -i`. The tool's split_line parser treats a
 * backslash inside double quotes as escaping the next character.
 */
function quoteSecurityInteractiveArg(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function buildKeychainAddInteractiveCommand(
  service: string,
  account: string,
  password: string,
): string {
  if (/[\0\r\n]/.test(password)) {
    throw new Error('Keychain secret values cannot contain NUL or newline characters.');
  }
  const line = `add-generic-password -U -s ${quoteSecurityInteractiveArg(service)} -a ${quoteSecurityInteractiveArg(account)} -w ${quoteSecurityInteractiveArg(password)}`;
  if (line.length > SECURITY_INTERACTIVE_MAX_LINE) {
    throw new Error(
      `Keychain secret is too large for the macOS security tool ${SECURITY_INTERACTIVE_MAX_LINE}-byte command line.`,
    );
  }
  // Interactive readline drops a final line that is not newline-terminated.
  return `${line}\n`;
}

interface SecretRefIndexFile {
  refs: Record<string, string>;
}

export interface MacOsKeychainSecretStoreOptions {
  workspaceId: string;
  executor?: KeychainCommandExecutor;
  /** Optional metadata-only file tracking known secret ref names + timestamps (NEVER values). */
  indexFilePath?: string;
}

export class MacOsKeychainSecretStore implements SecretStore {
  public readonly service: string;
  private readonly executor: KeychainCommandExecutor;
  private readonly indexFilePath?: string;
  private readonly memoryIndex = new Map<string, string>();

  constructor(options: MacOsKeychainSecretStoreOptions) {
    const safeWs = options.workspaceId.replace(/[^A-Za-z0-9._-]/g, '_');
    this.service = `dev.singularity.secrets.${safeWs}`;
    this.executor = options.executor ?? defaultKeychainExecutor;
    this.indexFilePath = options.indexFilePath;
  }

  async get(secretRef: string): Promise<string | null> {
    const ref = assertValidSecretRef(secretRef);
    try {
      const { stdout } = await this.executor('security', [
        'find-generic-password',
        '-s',
        this.service,
        '-a',
        ref,
        '-w',
      ]);
      // `security -w` appends a single trailing newline
      return stdout.replace(/\r?\n$/, '');
    } catch (err) {
      if (isKeychainNotFoundError(err)) {
        return null;
      }
      throw err;
    }
  }

  async set(secretRef: string, value: string): Promise<void> {
    const ref = assertValidSecretRef(secretRef);
    // `security -i` keeps argv as `security -i`; the password rides on stdin.
    await this.executor('security', ['-i'], {
      stdin: buildKeychainAddInteractiveCommand(this.service, ref, value),
    });
    await this.recordRef(ref, new Date().toISOString());
  }

  async delete(secretRef: string): Promise<void> {
    const ref = assertValidSecretRef(secretRef);
    try {
      await this.executor('security', ['delete-generic-password', '-s', this.service, '-a', ref]);
    } catch (err) {
      if (!isKeychainNotFoundError(err)) {
        throw err;
      }
    }
    await this.removeRef(ref);
  }

  async has(secretRef: string): Promise<boolean> {
    const value = await this.get(secretRef);
    return value !== null;
  }

  async listRefs(): Promise<string[]> {
    const index = await this.loadIndex();
    return Object.keys(index.refs).sort();
  }

  async getUpdatedAt(secretRef: string): Promise<string | null> {
    const ref = assertValidSecretRef(secretRef);
    const index = await this.loadIndex();
    return index.refs[ref] ?? null;
  }

  private async loadIndex(): Promise<SecretRefIndexFile> {
    if (!this.indexFilePath) {
      return { refs: Object.fromEntries(this.memoryIndex.entries()) };
    }
    try {
      const raw = await fs.readFile(this.indexFilePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<SecretRefIndexFile>;
      if (parsed && typeof parsed.refs === 'object' && parsed.refs !== null) {
        return { refs: { ...parsed.refs } };
      }
      return { refs: {} };
    } catch (err) {
      if (isEnoent(err)) {
        return { refs: {} };
      }
      throw err;
    }
  }

  private async saveIndex(index: SecretRefIndexFile): Promise<void> {
    if (!this.indexFilePath) {
      this.memoryIndex.clear();
      for (const [k, v] of Object.entries(index.refs)) {
        this.memoryIndex.set(k, v);
      }
      return;
    }
    await fs.mkdir(path.dirname(this.indexFilePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.indexFilePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(index, null, 2), { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tmp, this.indexFilePath);
  }

  private async recordRef(ref: string, updatedAt: string): Promise<void> {
    const index = await this.loadIndex();
    index.refs[ref] = updatedAt;
    await this.saveIndex(index);
  }

  private async removeRef(ref: string): Promise<void> {
    const index = await this.loadIndex();
    delete index.refs[ref];
    await this.saveIndex(index);
  }
}

interface EncryptedVaultEnvelope {
  v: 1;
  iv: string;
  tag: string;
  data: string;
}

interface EncryptedVaultPayload {
  entries: Record<string, { value: string; updatedAt: string }>;
}

export interface EncryptedFileSecretStoreOptions {
  appInternalRoot: string;
  workspaceId: string;
  keyFilePath?: string;
  vaultFilePath?: string;
}

export class EncryptedFileSecretStore implements SecretStore {
  public readonly keyFilePath: string;
  public readonly vaultFilePath: string;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(options: EncryptedFileSecretStoreOptions) {
    const safeWs = options.workspaceId.replace(/[^A-Za-z0-9._-]/g, '_');
    this.keyFilePath = options.keyFilePath ?? path.join(options.appInternalRoot, 'secrets.key');
    this.vaultFilePath =
      options.vaultFilePath ?? path.join(options.appInternalRoot, `secrets.${safeWs}.enc`);
  }

  async get(secretRef: string): Promise<string | null> {
    const ref = assertValidSecretRef(secretRef);
    const payload = await this.readVault();
    return payload.entries[ref]?.value ?? null;
  }

  async set(secretRef: string, value: string): Promise<void> {
    const ref = assertValidSecretRef(secretRef);
    await this.enqueueWrite(async () => {
      const payload = await this.readVault();
      payload.entries[ref] = { value, updatedAt: new Date().toISOString() };
      await this.writeVault(payload);
    });
  }

  async delete(secretRef: string): Promise<void> {
    const ref = assertValidSecretRef(secretRef);
    await this.enqueueWrite(async () => {
      const payload = await this.readVault();
      if (ref in payload.entries) {
        delete payload.entries[ref];
        await this.writeVault(payload);
      }
    });
  }

  async has(secretRef: string): Promise<boolean> {
    const ref = assertValidSecretRef(secretRef);
    const payload = await this.readVault();
    return Object.prototype.hasOwnProperty.call(payload.entries, ref);
  }

  async listRefs(): Promise<string[]> {
    const payload = await this.readVault();
    return Object.keys(payload.entries).sort();
  }

  async getUpdatedAt(secretRef: string): Promise<string | null> {
    const ref = assertValidSecretRef(secretRef);
    const payload = await this.readVault();
    return payload.entries[ref]?.updatedAt ?? null;
  }

  private enqueueWrite(task: () => Promise<void>): Promise<void> {
    const next = this.writeQueue.then(task, task);
    this.writeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async ensureKey(): Promise<Buffer> {
    await fs.mkdir(path.dirname(this.keyFilePath), { recursive: true, mode: 0o700 });
    try {
      const raw = (await fs.readFile(this.keyFilePath, 'utf8')).trim();
      const key = Buffer.from(raw, 'hex');
      if (key.length !== 32) {
        throw new Error(`Invalid secrets keyfile length at ${this.keyFilePath}`);
      }
      return key;
    } catch (err) {
      if (!isEnoent(err)) {
        throw err;
      }
      const key = crypto.randomBytes(32);
      try {
        await fs.writeFile(this.keyFilePath, key.toString('hex'), {
          encoding: 'utf8',
          mode: 0o600,
          flag: 'wx',
        });
        await fs.chmod(this.keyFilePath, 0o600);
        return key;
      } catch (writeErr) {
        if (
          writeErr &&
          typeof writeErr === 'object' &&
          'code' in writeErr &&
          (writeErr as { code?: string }).code === 'EEXIST'
        ) {
          const raw = (await fs.readFile(this.keyFilePath, 'utf8')).trim();
          return Buffer.from(raw, 'hex');
        }
        throw writeErr;
      }
    }
  }

  private async readVault(): Promise<EncryptedVaultPayload> {
    let raw: string;
    try {
      raw = await fs.readFile(this.vaultFilePath, 'utf8');
    } catch (err) {
      if (isEnoent(err)) {
        return { entries: {} };
      }
      throw err;
    }

    const envelope = JSON.parse(raw) as EncryptedVaultEnvelope;
    if (envelope.v !== 1 || !envelope.iv || !envelope.tag || !envelope.data) {
      throw new Error(`Corrupt encrypted secret vault at ${this.vaultFilePath}`);
    }

    const key = await this.ensureKey();
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(envelope.iv, 'base64'),
    );
    decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(envelope.data, 'base64')),
      decipher.final(),
    ]).toString('utf8');
    const parsed = JSON.parse(decrypted) as Partial<EncryptedVaultPayload>;
    return {
      entries:
        parsed && typeof parsed.entries === 'object' && parsed.entries !== null
          ? { ...parsed.entries }
          : {},
    };
  }

  private async writeVault(payload: EncryptedVaultPayload): Promise<void> {
    const key = await this.ensureKey();
    await fs.mkdir(path.dirname(this.vaultFilePath), { recursive: true, mode: 0o700 });
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([
      cipher.update(JSON.stringify(payload), 'utf8'),
      cipher.final(),
    ]);
    const authTag = cipher.getAuthTag();
    const envelope: EncryptedVaultEnvelope = {
      v: 1,
      iv: iv.toString('base64'),
      tag: authTag.toString('base64'),
      data: encrypted.toString('base64'),
    };

    const tmp = `${this.vaultFilePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(envelope), { encoding: 'utf8', mode: 0o600 });
    await fs.chmod(tmp, 0o600);
    await fs.rename(tmp, this.vaultFilePath);
    await fs.chmod(this.vaultFilePath, 0o600);
  }
}

export interface CreateSecretStoreOptions {
  workspaceId: string;
  appInternalRoot: string;
  backend?: 'auto' | 'keychain' | 'encrypted_file' | 'memory';
  platform?: NodeJS.Platform;
  keychainExecutor?: KeychainCommandExecutor;
}

export function createSecretStore(options: CreateSecretStoreOptions): SecretStore {
  const envOverride = process.env.SINGULARITY_SECRET_STORE?.trim().toLowerCase();
  const backend =
    options.backend ??
    (envOverride === 'memory'
      ? 'memory'
      : envOverride === 'file' || envOverride === 'encrypted_file'
        ? 'encrypted_file'
        : envOverride === 'keychain'
          ? 'keychain'
          : 'auto');

  if (backend === 'memory') {
    return new InMemorySecretStore();
  }

  const platform = options.platform ?? process.platform;
  if (backend === 'keychain' || (backend === 'auto' && platform === 'darwin')) {
    const safeWs = options.workspaceId.replace(/[^A-Za-z0-9._-]/g, '_');
    return new MacOsKeychainSecretStore({
      workspaceId: options.workspaceId,
      executor: options.keychainExecutor,
      indexFilePath: path.join(options.appInternalRoot, `secret-refs.${safeWs}.json`),
    });
  }

  return new EncryptedFileSecretStore({
    appInternalRoot: options.appInternalRoot,
    workspaceId: options.workspaceId,
  });
}

export class SecretRedactor {
  private readonly values = new Set<string>();
  private readonly minLength: number;

  constructor(opts?: { minLength?: number }) {
    this.minLength = Math.max(1, opts?.minLength ?? 4);
  }

  register(secretValue: string | null | undefined): void {
    if (!secretValue || secretValue.length < this.minLength) {
      return;
    }
    this.values.add(secretValue);
  }

  clear(): void {
    this.values.clear();
  }

  get size(): number {
    return this.values.size;
  }

  redact(text: string): string {
    if (!text || this.values.size === 0) {
      return text;
    }
    let output = text;
    const ordered = Array.from(this.values).sort((a, b) => b.length - a.length);
    for (const secret of ordered) {
      if (output.includes(secret)) {
        output = output.split(secret).join('[REDACTED]');
      }
    }
    return output;
  }

  redactUnknown<T>(value: T): T {
    if (this.values.size === 0 || value === null || value === undefined) {
      return value;
    }
    if (typeof value === 'string') {
      return this.redact(value) as T;
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.redactUnknown(item)) as T;
    }
    if (typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = this.redactUnknown(v);
      }
      return out as T;
    }
    return value;
  }
}

export function extractSecretRefs(input: unknown): string[] {
  const found = new Set<string>();

  const walk = (node: unknown): void => {
    if (typeof node === 'string') {
      SECRET_PLACEHOLDER_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = SECRET_PLACEHOLDER_RE.exec(node)) !== null) {
        if (match[1]) {
          found.add(match[1]);
        }
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        walk(item);
      }
      return;
    }
    if (node && typeof node === 'object') {
      for (const value of Object.values(node as Record<string, unknown>)) {
        walk(value);
      }
    }
  };

  walk(input);
  return Array.from(found).sort();
}

export interface ResolveSecretPlaceholdersResult {
  resolved: string;
  resolvedRefs: string[];
  missingRefs: string[];
}

export async function resolveSecretPlaceholders(
  input: string,
  store: SecretStore,
  options?: { redactor?: SecretRedactor; strict?: boolean },
): Promise<ResolveSecretPlaceholdersResult> {
  const refs = extractSecretRefs(input);
  if (refs.length === 0) {
    return { resolved: input, resolvedRefs: [], missingRefs: [] };
  }

  const values = new Map<string, string>();
  const resolvedRefs: string[] = [];
  const missingRefs: string[] = [];

  for (const ref of refs) {
    const secretVal = await store.get(ref);
    if (secretVal === null) {
      missingRefs.push(ref);
    } else {
      values.set(ref, secretVal);
      resolvedRefs.push(ref);
      options?.redactor?.register(secretVal);
    }
  }

  if (missingRefs.length > 0 && options?.strict) {
    throw new Error(`Missing required secret(s): ${missingRefs.join(', ')}`);
  }

  const resolved = input.replace(SECRET_PLACEHOLDER_RE, (full, ref: string) => {
    const val = values.get(ref);
    return val !== undefined ? val : full;
  });

  return { resolved, resolvedRefs, missingRefs };
}

export async function resolveRecordSecretPlaceholders(
  record: Record<string, string>,
  store: SecretStore,
  options?: { redactor?: SecretRedactor; strict?: boolean },
): Promise<{
  resolved: Record<string, string>;
  resolvedRefs: string[];
  missingRefs: string[];
}> {
  const resolved: Record<string, string> = {};
  const resolvedRefs = new Set<string>();
  const missingRefs = new Set<string>();

  for (const [key, rawValue] of Object.entries(record)) {
    const res = await resolveSecretPlaceholders(rawValue, store, options);
    resolved[key] = res.resolved;
    for (const r of res.resolvedRefs) resolvedRefs.add(r);
    for (const m of res.missingRefs) missingRefs.add(m);
  }

  return {
    resolved,
    resolvedRefs: Array.from(resolvedRefs).sort(),
    missingRefs: Array.from(missingRefs).sort(),
  };
}

function isEnoent(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: string }).code === 'ENOENT'
  );
}

function isKeychainNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: number | string; stderr?: string; message?: string };
  if (e.code === 44) return true;
  const text = `${e.stderr ?? ''} ${e.message ?? ''}`.toLowerCase();
  return (
    text.includes('could not be found in the keychain') ||
    text.includes('errsecitemnotfound') ||
    text.includes('item could not be found')
  );
}
