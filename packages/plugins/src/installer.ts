import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync, { type FSWatcher } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  PluginCatalogSchema,
  type CapabilityReview,
  type PluginCatalog,
  type PluginCatalogEntry,
  type PluginSourceKind,
} from '@singularity/contracts';
import {
  buildCapabilityReview,
  loadPluginFromDirectory,
  type LoadedPluginBundle,
} from './loader.js';
import type { SecretStore } from './secrets.js';

const execFileAsync = promisify(execFile);

export type GitCommandRunner = (
  args: string[],
  opts?: { cwd?: string },
) => Promise<{ stdout: string; stderr: string }>;

const defaultGitRunner: GitCommandRunner = async (args, opts) => {
  const { stdout, stderr } = await execFileAsync('git', args, {
    cwd: opts?.cwd,
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      TMPDIR: process.env.TMPDIR ?? '',
    },
  });
  return { stdout, stderr };
};

export function sanitizePluginDirName(pluginId: string): string {
  const safe = pluginId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^\.+/, '')
    .replace(/^-+|-+$/g, '');
  if (!safe || safe === '.' || safe === '..') {
    throw new Error(`Invalid plugin identifier "${pluginId}"`);
  }
  return safe;
}

function expandHome(inputPath: string): string {
  if (inputPath === '~') return os.homedir();
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

function assertSafeGitSourceUri(sourceUri: string): string {
  const trimmed = sourceUri.trim();
  if (!trimmed || trimmed.startsWith('-')) {
    throw new Error(`Invalid git repository URI "${sourceUri}"`);
  }
  return trimmed;
}

function assertSafeGitRef(ref: string): string {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith('-') || /[\s\0]/.test(trimmed)) {
    throw new Error(`Invalid git ref "${ref}"`);
  }
  return trimmed;
}

const REMOTE_CATALOG_URI_ERROR = 'Plugin catalog source must be an http:// or https:// URL';
const CATALOG_FETCH_ERROR = 'Failed to fetch plugin catalog';
const CATALOG_JSON_ERROR = 'Plugin catalog is not valid JSON';
const CATALOG_SCHEMA_ERROR = 'Plugin catalog does not match the expected schema';

/**
 * Catalog sources are remote HTTP(S) URLs only. Local paths and `file://` URIs
 * are rejected so a catalog load cannot read arbitrary files such as `daemon.token`.
 */
export function assertRemotePluginCatalogUri(sourceUri: string): string {
  const trimmed = sourceUri.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(REMOTE_CATALOG_URI_ERROR);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(REMOTE_CATALOG_URI_ERROR);
  }
  return parsed.href;
}

/**
 * Loads and validates a JSON Plugin Catalog from an `http://` or `https://` URL.
 * Errors never include response bodies or `JSON.parse` prefixes.
 */
export async function loadPluginCatalog(
  sourceUri: string,
  opts?: { fetchImpl?: typeof fetch },
): Promise<PluginCatalog> {
  const catalogUrl = assertRemotePluginCatalogUri(sourceUri);
  const fetchFn = opts?.fetchImpl ?? fetch;
  let rawText: string;
  try {
    const response = await fetchFn(catalogUrl, {
      headers: { accept: 'application/json' },
    });
    if (!response.ok) {
      throw new Error(`${CATALOG_FETCH_ERROR} (${response.status} ${response.statusText})`);
    }
    rawText = await response.text();
  } catch (err) {
    if (err instanceof Error && err.message.startsWith(CATALOG_FETCH_ERROR)) {
      throw err;
    }
    throw new Error(CATALOG_FETCH_ERROR, { cause: err });
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText) as unknown;
  } catch {
    throw new Error(CATALOG_JSON_ERROR);
  }

  const parsed = PluginCatalogSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new Error(CATALOG_SCHEMA_ERROR);
  }
  return parsed.data;
}

/**
 * Maps catalog load failures to messages that cannot echo file contents.
 */
export function pluginCatalogErrorMessage(err: unknown): string {
  if (!(err instanceof Error)) {
    return CATALOG_FETCH_ERROR;
  }
  const message = err.message;
  if (
    message === REMOTE_CATALOG_URI_ERROR ||
    message === CATALOG_FETCH_ERROR ||
    message.startsWith(`${CATALOG_FETCH_ERROR} (`) ||
    message === CATALOG_JSON_ERROR ||
    message === CATALOG_SCHEMA_ERROR
  ) {
    return message;
  }
  return CATALOG_FETCH_ERROR;
}

function selectCatalogEntry(catalog: PluginCatalog, pluginId?: string): PluginCatalogEntry {
  if (pluginId) {
    const found = catalog.plugins.find((entry) => entry.id === pluginId);
    if (!found) {
      throw new Error(`Plugin "${pluginId}" not found in catalog`);
    }
    return found;
  }
  if (catalog.plugins.length === 1 && catalog.plugins[0]) {
    return catalog.plugins[0];
  }
  throw new Error('pluginId is required when installing or previewing from a multi-plugin catalog');
}

async function cloneGitRepo(params: {
  sourceUri: string;
  targetDir: string;
  ref?: string;
  gitRunner?: GitCommandRunner;
}): Promise<void> {
  const runner = params.gitRunner ?? defaultGitRunner;
  const safeUri = assertSafeGitSourceUri(params.sourceUri);
  const args = ['clone', '--depth', '1'];
  if (params.ref) {
    args.push('--branch', assertSafeGitRef(params.ref));
  }
  args.push(safeUri, params.targetDir);
  await runner(args);
}

export async function updateGitPlugin(params: {
  installPath: string;
  ref?: string;
  gitRunner?: GitCommandRunner;
}): Promise<LoadedPluginBundle> {
  const runner = params.gitRunner ?? defaultGitRunner;
  const resolved = path.resolve(params.installPath);

  const fetchArgs = ['-C', resolved, 'fetch', '--depth', '1', 'origin'];
  if (params.ref) {
    fetchArgs.push(assertSafeGitRef(params.ref));
  }
  await runner(fetchArgs);
  await runner(['-C', resolved, 'reset', '--hard', 'FETCH_HEAD']);
  return loadPluginFromDirectory(resolved);
}

export interface PreviewPluginSourceInput {
  sourceKind: PluginSourceKind;
  sourceUri: string;
  pluginId?: string;
  ref?: string;
  secretStore?: SecretStore;
  gitRunner?: GitCommandRunner;
  fetchImpl?: typeof fetch;
}

/**
 * Inspects a local, git, or catalog plugin source and produces a Capability Review
 * without installing or activating anything permanently.
 */
export async function previewPluginSource(
  input: PreviewPluginSourceInput,
): Promise<{ bundle: LoadedPluginBundle; review: CapabilityReview }> {
  let effectiveKind: 'local' | 'git' = input.sourceKind === 'git' ? 'git' : 'local';
  let effectiveUri = input.sourceUri;
  let effectiveRef = input.ref;

  if (input.sourceKind === 'catalog') {
    const catalog = await loadPluginCatalog(input.sourceUri, { fetchImpl: input.fetchImpl });
    const entry = selectCatalogEntry(catalog, input.pluginId);
    effectiveKind = entry.sourceKind;
    effectiveUri = entry.sourceUri;
    effectiveRef = input.ref ?? entry.ref;
  }

  if (effectiveKind === 'local') {
    const localDir = path.resolve(expandHome(effectiveUri));
    const bundle = await loadPluginFromDirectory(localDir);
    const review = await buildCapabilityReview({
      bundle,
      sourceKind: input.sourceKind,
      sourceUri: input.sourceUri,
      secretStore: input.secretStore,
    });
    return { bundle, review };
  }

  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'singularity-plugin-preview-'));
  const cloneDir = path.join(tempRoot, 'repo');
  try {
    await cloneGitRepo({
      sourceUri: effectiveUri,
      targetDir: cloneDir,
      ref: effectiveRef,
      gitRunner: input.gitRunner,
    });
    const bundle = await loadPluginFromDirectory(cloneDir);
    const review = await buildCapabilityReview({
      bundle,
      sourceKind: input.sourceKind,
      sourceUri: input.sourceUri,
      secretStore: input.secretStore,
    });
    return { bundle, review };
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

export interface InstallPluginSourceInput {
  sourceKind: PluginSourceKind;
  sourceUri: string;
  pluginId?: string;
  ref?: string;
  pluginsDir: string;
  secretStore?: SecretStore;
  gitRunner?: GitCommandRunner;
  fetchImpl?: typeof fetch;
}

export interface InstalledPluginResult {
  bundle: LoadedPluginBundle;
  review: CapabilityReview;
  installPath: string;
  resolvedSourceKind: 'local' | 'git';
  resolvedSourceUri: string;
}

async function ensureLocalSymlink(
  pluginsDir: string,
  safeDirName: string,
  targetDir: string,
): Promise<void> {
  try {
    await fs.mkdir(pluginsDir, { recursive: true });
    const linkPath = path.join(pluginsDir, safeDirName);
    try {
      const lstat = await fs.lstat(linkPath);
      if (lstat.isSymbolicLink()) {
        await fs.unlink(linkPath);
      } else {
        return;
      }
    } catch {
      // link does not exist yet
    }
    await fs.symlink(targetDir, linkPath, 'dir');
  } catch {
    // Symlink creation is best-effort; installPath directly points to targetDir
  }
}

/**
 * Installs a plugin from a local directory (keeps live reference + symlink),
 * a git repository (shallow-cloned into `<pluginsDir>/<safe-id>`), or a JSON catalog.
 */
export async function installPluginSource(
  input: InstallPluginSourceInput,
): Promise<InstalledPluginResult> {
  let effectiveKind: 'local' | 'git' = input.sourceKind === 'git' ? 'git' : 'local';
  let effectiveUri = input.sourceUri;
  let effectiveRef = input.ref;

  if (input.sourceKind === 'catalog') {
    const catalog = await loadPluginCatalog(input.sourceUri, { fetchImpl: input.fetchImpl });
    const entry = selectCatalogEntry(catalog, input.pluginId);
    effectiveKind = entry.sourceKind;
    effectiveUri = entry.sourceUri;
    effectiveRef = input.ref ?? entry.ref;
  }

  if (effectiveKind === 'local') {
    const localDir = path.resolve(expandHome(effectiveUri));
    const bundle = await loadPluginFromDirectory(localDir);
    const safeId = sanitizePluginDirName(bundle.manifest.id);
    await ensureLocalSymlink(input.pluginsDir, safeId, localDir);
    const review = await buildCapabilityReview({
      bundle,
      sourceKind: input.sourceKind,
      sourceUri: input.sourceUri,
      secretStore: input.secretStore,
    });
    return {
      bundle,
      review,
      installPath: localDir,
      resolvedSourceKind: 'local',
      resolvedSourceUri: localDir,
    };
  }

  await fs.mkdir(input.pluginsDir, { recursive: true });
  const stageDir = path.join(input.pluginsDir, `.staging-${crypto.randomBytes(6).toString('hex')}`);
  try {
    await cloneGitRepo({
      sourceUri: effectiveUri,
      targetDir: stageDir,
      ref: effectiveRef,
      gitRunner: input.gitRunner,
    });
    const stagedBundle = await loadPluginFromDirectory(stageDir);
    const safeId = sanitizePluginDirName(stagedBundle.manifest.id);
    const finalDir = path.join(path.resolve(input.pluginsDir), safeId);

    await fs.rm(finalDir, { recursive: true, force: true });
    await fs.rename(stageDir, finalDir);

    const finalBundle = await loadPluginFromDirectory(finalDir);
    const review = await buildCapabilityReview({
      bundle: finalBundle,
      sourceKind: input.sourceKind,
      sourceUri: input.sourceUri,
      secretStore: input.secretStore,
    });

    return {
      bundle: finalBundle,
      review,
      installPath: finalDir,
      resolvedSourceKind: 'git',
      resolvedSourceUri: effectiveUri,
    };
  } catch (err) {
    await fs.rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}

/**
 * Safely removes installed artifacts under `pluginsDir` during uninstall.
 * Never deletes a user's external local development directory!
 */
export async function cleanupInstalledPluginFiles(params: {
  pluginsDir: string;
  pluginId: string;
  installPath: string;
  sourceKind: PluginSourceKind;
}): Promise<void> {
  const safeId = sanitizePluginDirName(params.pluginId);
  const managedRoot = path.resolve(params.pluginsDir);
  const managedEntry = path.join(managedRoot, safeId);

  try {
    const lstat = await fs.lstat(managedEntry);
    if (lstat.isSymbolicLink()) {
      await fs.unlink(managedEntry);
    } else if (params.sourceKind !== 'local') {
      await fs.rm(managedEntry, { recursive: true, force: true });
    }
  } catch {
    // Nothing to clean up at managedEntry
  }

  // Also remove installPath ONLY if it lives strictly inside pluginsDir
  const resolvedInstall = path.resolve(params.installPath);
  const rel = path.relative(managedRoot, resolvedInstall);
  if (rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
    await fs.rm(resolvedInstall, { recursive: true, force: true }).catch(() => undefined);
  }
}

const RELEVANT_WATCH_FILES = new Set([
  'singularity-plugin.json',
  'plugin.json',
  '.mcp.json',
  'mcp.json',
  'hooks.json',
  'skill.md',
  'agents.md',
]);

function isRelevantPluginWatchChange(filename: string | null): boolean {
  if (!filename) return true;
  const normalized = filename.replace(/\\/g, '/').toLowerCase();
  const base = path.basename(normalized);
  if (RELEVANT_WATCH_FILES.has(base)) {
    return true;
  }
  const segments = normalized.split('/');
  if (base.endsWith('.md') && segments.includes('rules')) {
    return true;
  }
  // Catch additions, removals, or renames of symlinked skill/plugin/rule directories
  if (
    segments.length === 2 &&
    (segments[0] === 'skills' || segments[0] === 'plugins' || segments[0] === 'rules')
  ) {
    return true;
  }
  if (
    segments.length === 1 &&
    (segments[0] === 'skills' ||
      segments[0] === 'plugins' ||
      segments[0] === 'rules' ||
      segments[0] === 'references')
  ) {
    return true;
  }
  return false;
}

/**
 * Watches local dev plugin directories using `fs.watch` and triggers debounced
 * hot-reload callbacks whenever manifests or `SKILL.md` files change.
 */
export class LocalPluginWatcher {
  private readonly watchers = new Map<string, FSWatcher[]>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly debounceMs: number;

  constructor(
    private readonly onReload: (
      pluginKey: string,
      changedFile: string | null,
    ) => void | Promise<void>,
    opts?: { debounceMs?: number },
  ) {
    this.debounceMs = opts?.debounceMs ?? 150;
  }

  watch(pluginKey: string, dirPath: string): void {
    this.unwatch(pluginKey);
    const resolved = path.resolve(dirPath);
    if (!fsSync.existsSync(resolved)) {
      return;
    }

    const active: FSWatcher[] = [];
    const schedule = (filename: string | null) => {
      if (!isRelevantPluginWatchChange(filename)) {
        return;
      }
      const existingTimer = this.timers.get(pluginKey);
      if (existingTimer) {
        clearTimeout(existingTimer);
      }
      const timer = setTimeout(() => {
        this.timers.delete(pluginKey);
        void Promise.resolve(this.onReload(pluginKey, filename)).catch(() => undefined);
      }, this.debounceMs);
      timer.unref();
      this.timers.set(pluginKey, timer);
    };

    try {
      const watcher = fsSync.watch(resolved, { recursive: true }, (_eventType, filename) => {
        schedule(typeof filename === 'string' ? filename : null);
      });
      watcher.on('error', () => {
        // Ignore transient watch errors
      });
      active.push(watcher);
    } catch {
      // Fallback: non-recursive watch on root
      try {
        const watcher = fsSync.watch(resolved, (_eventType, filename) => {
          schedule(typeof filename === 'string' ? filename : null);
        });
        watcher.on('error', () => undefined);
        active.push(watcher);
      } catch {
        return;
      }
    }

    this.watchers.set(pluginKey, active);
  }

  unwatch(pluginKey: string): void {
    const timer = this.timers.get(pluginKey);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(pluginKey);
    }
    const existing = this.watchers.get(pluginKey);
    if (existing) {
      for (const watcher of existing) {
        try {
          watcher.close();
        } catch {
          // ignore
        }
      }
      this.watchers.delete(pluginKey);
    }
  }

  close(): void {
    for (const key of Array.from(this.watchers.keys())) {
      this.unwatch(key);
    }
  }
}
