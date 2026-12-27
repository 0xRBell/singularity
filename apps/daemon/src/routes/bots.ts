import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Hono } from 'hono';
import { resolveRealPathSafe, type ExecutionIsolator } from '@singularity/acp';
import {
  AutonomyPolicySchema,
  BotMemorySettingsSchema,
  CreateBotInputSchema,
  GenerateBotAvatarInputSchema,
  PutBotMemoryFileInputSchema,
  UpdateBotInputSchema,
  type Bot,
  type BotMemorySettings,
  type ProviderProfile,
} from '@singularity/contracts';
import type { SecretStore } from '@singularity/plugins';
import { initBotHomeDirectory, type StorageProvider } from '@singularity/storage';
import { parseCronExpression } from '../automation/cron.js';
import {
  MemoryGardenConflictError,
  MemoryGardenNotFoundError,
  type MemoryGardener,
} from '../automation/memory-gardener.js';
import { generateBotAvatar } from '../avatar-generator.js';
import {
  MAX_MEMORY_INDEX_CHARS,
  MAX_MEMORY_INDEX_FILES,
} from '../orchestrator.js';
import type { WsHub } from '../ws-hub.js';
import { parseJsonBody, type DaemonAppEnv } from './helpers.js';
import type { ProviderRuntimeAdapter } from './providers.js';

const MAX_MEMORY_FILE_BYTES = 256 * 1024;
const MAX_MEMORY_SCAN_DEPTH = 4;
const MAX_MEMORY_SCAN_FILES = 1_000;
const HANDOFF_ARCHIVE_FILE_RE = /^handoff-.*\.md$/i;

class MemoryPathError extends Error {
  public readonly status: 400 | 403 | 404;

  constructor(message: string, status: 400 | 403 | 404) {
    super(message);
    this.name = 'MemoryPathError';
    this.status = status;
  }
}

function validateMemoryRelPath(rawPath: string): string {
  if (!rawPath || !rawPath.trim()) {
    throw new MemoryPathError('Query parameter "path" is required', 400);
  }
  if (rawPath.includes('\0')) {
    throw new MemoryPathError('Invalid memory path: NUL byte not allowed', 403);
  }
  const normalizedSlashes = rawPath.replace(/\\/g, '/');
  if (
    path.isAbsolute(rawPath) ||
    normalizedSlashes.startsWith('/') ||
    /^[A-Za-z]:/.test(normalizedSlashes)
  ) {
    throw new MemoryPathError('Memory path must be relative to bots/<slug>/memory/', 403);
  }
  const segments = normalizedSlashes.split('/');
  for (const seg of segments) {
    if (seg === '..') {
      throw new MemoryPathError('Path traversal is not allowed outside memory/', 403);
    }
  }
  const cleanSegments = segments.filter((s) => s !== '' && s !== '.');
  if (cleanSegments.length === 0) {
    throw new MemoryPathError('Cannot target the memory root directory directly', 403);
  }
  return cleanSegments.join('/');
}

async function resolveBotMemoryRoot(
  workspaceRoot: string,
  botSlug: string,
  opts?: { createIfMissing?: boolean },
): Promise<string | null> {
  const rawBotHome = path.join(workspaceRoot, 'bots', botSlug);
  const rawMemoryDir = path.join(rawBotHome, 'memory');
  if (opts?.createIfMissing) {
    await initBotHomeDirectory(workspaceRoot, botSlug);
    await fs.mkdir(rawMemoryDir, { recursive: true });
  }
  let realWsRoot: string;
  let realBotHome: string;
  let realMemoryDir: string;
  try {
    [realWsRoot, realBotHome, realMemoryDir] = await Promise.all([
      fs.realpath(workspaceRoot),
      fs.realpath(rawBotHome),
      fs.realpath(rawMemoryDir),
    ]);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
  const wsPrefix = realWsRoot.endsWith(path.sep)
    ? realWsRoot
    : `${realWsRoot}${path.sep}`;
  if (!realBotHome.startsWith(wsPrefix)) {
    throw new MemoryPathError('Bot home directory escapes workspace root', 403);
  }
  if (realMemoryDir !== path.join(realBotHome, 'memory')) {
    throw new MemoryPathError('Bot memory directory escapes Bot memory root', 403);
  }
  const stat = await fs.stat(realMemoryDir);
  if (!stat.isDirectory()) {
    throw new MemoryPathError('Bot memory path is not a directory', 403);
  }
  return realMemoryDir;
}

async function resolveMemoryFileTarget(
  workspaceRoot: string,
  botSlug: string,
  rawRelPath: string,
  opts?: { createRootIfMissing?: boolean },
): Promise<{
  realMemoryDir: string;
  targetPath: string;
  normalizedRelPath: string;
}> {
  const normalizedRelPath = validateMemoryRelPath(rawRelPath);
  const realMemoryDir = await resolveBotMemoryRoot(workspaceRoot, botSlug, {
    createIfMissing: opts?.createRootIfMissing,
  });
  if (!realMemoryDir) {
    throw new MemoryPathError('Memory file not found', 404);
  }

  const memPrefix = realMemoryDir.endsWith(path.sep)
    ? realMemoryDir
    : `${realMemoryDir}${path.sep}`;
  const candidate = path.resolve(realMemoryDir, normalizedRelPath);
  if (!candidate.startsWith(memPrefix)) {
    throw new MemoryPathError('Path escapes Bot memory directory', 403);
  }

  // Check if target itself is a symlink (including dangling symlinks)
  try {
    const lst = await fs.lstat(candidate);
    if (lst.isSymbolicLink()) {
      let linkTargetReal: string;
      try {
        linkTargetReal = await fs.realpath(candidate);
      } catch {
        // Dangling symlink: resolve its link target lexically + realpathSafe
        const linkTarget = await fs.readlink(candidate);
        const resolvedLink = path.resolve(path.dirname(candidate), linkTarget);
        linkTargetReal = resolveRealPathSafe(resolvedLink);
      }
      if (!linkTargetReal.startsWith(memPrefix)) {
        throw new MemoryPathError('Symlink escapes Bot memory directory', 403);
      }
    }
  } catch (err) {
    if (err instanceof MemoryPathError) throw err;
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
  }

  // Also validate ancestor containment via resolveRealPathSafe
  const resolvedSafe = resolveRealPathSafe(candidate);
  if (!resolvedSafe.startsWith(memPrefix)) {
    throw new MemoryPathError('Path escapes Bot memory directory', 403);
  }

  return {
    realMemoryDir,
    targetPath: resolvedSafe,
    normalizedRelPath,
  };
}

async function scanBotMemoryFiles(
  realMemoryDir: string,
  includeArchive: boolean,
): Promise<{ activeFiles: string[]; archiveFiles: string[] }> {
  const activeFiles: string[] = [];
  const archiveFiles: string[] = [];
  const prefix = realMemoryDir.endsWith(path.sep)
    ? realMemoryDir
    : `${realMemoryDir}${path.sep}`;

  let scanned = 0;

  const walk = async (dir: string, depth: number, inArchive: boolean): Promise<void> => {
    if (depth > MAX_MEMORY_SCAN_DEPTH || scanned >= MAX_MEMORY_SCAN_FILES) return;
    let dirents;
    try {
      dirents = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));

    for (const dirent of dirents) {
      if (scanned >= MAX_MEMORY_SCAN_FILES) break;
      if (dirent.name.startsWith('.')) continue;

      const isArchiveDir = depth === 1 && dirent.name === 'archive';
      if (isArchiveDir && !includeArchive) continue;

      const candidate = path.join(dir, dirent.name);
      let realCandidate: string;
      try {
        realCandidate = await fs.realpath(candidate);
      } catch {
        continue;
      }
      if (!realCandidate.startsWith(prefix)) continue;

      let stat;
      try {
        stat = await fs.stat(realCandidate);
      } catch {
        continue;
      }

      if (stat.isDirectory()) {
        const nextInArchive = inArchive || isArchiveDir;
        if (nextInArchive && !includeArchive) continue;
        await walk(realCandidate, depth + 1, nextInArchive);
      } else if (stat.isFile()) {
        scanned += 1;
        const rel = path.relative(realMemoryDir, realCandidate).split(path.sep).join('/');
        if (!rel) continue;
        if (inArchive) {
          archiveFiles.push(rel);
        } else {
          if (HANDOFF_ARCHIVE_FILE_RE.test(dirent.name)) continue;
          activeFiles.push(rel);
        }
      }
    }
  };

  await walk(realMemoryDir, 1, false);
  activeFiles.sort((a, b) => a.localeCompare(b));
  archiveFiles.sort((a, b) => a.localeCompare(b));
  return { activeFiles, archiveFiles };
}

export interface BotRoutesOptions {
  storage: StorageProvider;
  runtime?: ProviderRuntimeAdapter;
  isolator?: ExecutionIsolator;
  appInternalRoot?: string;
  fetchImpl?: typeof fetch;
  getSecretStore?: (workspaceId: string) => SecretStore;
  resolveProfileEnv?: (
    workspaceId: string,
    profile: ProviderProfile,
  ) => Promise<Record<string, string>>;
  wsHub?: WsHub;
  memoryGardener?: MemoryGardener;
  onBotCreated?: (botId: string) => Promise<void>;
  onBotUpdated?: (botId: string) => Promise<void>;
  onBotDeleted?: (botId: string) => Promise<void>;
}

export function createBotRoutes(options: BotRoutesOptions): Hono<DaemonAppEnv> {
  const router = new Hono<DaemonAppEnv>();

  const resolveWorkspace = async (ctxWorkspaceId: string) => {
    const ws = await options.storage.repos.workspaces.getDefault();
    return { ws, workspaceId: ws?.id ?? ctxWorkspaceId };
  };

  router.get('/', async (c) => {
    const { workspaceId } = await resolveWorkspace(c.get('requestContext').workspaceId);
    const includeArchived = c.req.query('includeArchived') === 'true';
    const bots = await options.storage.repos.bots.list(workspaceId, { includeArchived });
    return c.json({ bots });
  });

  router.post('/generate-avatar', async (c) => {
    const { workspaceId } = await resolveWorkspace(c.get('requestContext').workspaceId);
    const body = await parseJsonBody(c, GenerateBotAvatarInputSchema);
    if (!body.ok) return body.response;

    const result = await generateBotAvatar(workspaceId, body.data, {
      storage: options.storage,
      runtime: options.runtime,
      isolator: options.isolator,
      appInternalRoot: options.appInternalRoot,
      fetchImpl: options.fetchImpl,
      getSecretStore: options.getSecretStore,
      resolveProfileEnv: options.resolveProfileEnv,
    });
    return c.json(result);
  });

  router.get('/:id', async (c) => {
    const { workspaceId } = await resolveWorkspace(c.get('requestContext').workspaceId);
    const bot = await options.storage.repos.bots.getById(c.req.param('id'));
    if (!bot || bot.workspaceId !== workspaceId) {
      return c.json({ error: 'Bot not found' }, 404);
    }
    return c.json(bot);
  });

  router.post('/', async (c) => {
    const body = await parseJsonBody(c, CreateBotInputSchema);
    if (!body.ok) return body.response;

    const { ws, workspaceId } = await resolveWorkspace(c.get('requestContext').workspaceId);

    const existingSlug = await options.storage.repos.bots.getBySlug(
      workspaceId,
      body.data.slug,
    );
    if (existingSlug) {
      return c.json({ error: `Bot with slug "@${body.data.slug}" already exists` }, 409);
    }

    const profile = await options.storage.repos.providerProfiles.getById(
      body.data.defaultProviderProfileId,
    );
    if (!profile || profile.workspaceId !== workspaceId) {
      return c.json({ error: 'Default provider profile not found' }, 400);
    }
    if (body.data.defaultCodeProviderProfileId) {
      const codeProfile = await options.storage.repos.providerProfiles.getById(
        body.data.defaultCodeProviderProfileId,
      );
      if (!codeProfile || codeProfile.workspaceId !== workspaceId) {
        return c.json({ error: 'Default Code Session provider profile not found' }, 400);
      }
    }

    const resolvedMemorySettings = BotMemorySettingsSchema.parse(
      body.data.memorySettings ?? {},
    );
    try {
      parseCronExpression(resolvedMemorySettings.gardening.cron);
    } catch (err) {
      return c.json(
        {
          error:
            err instanceof Error
              ? err.message
              : 'Invalid memory gardening cron expression',
        },
        400,
      );
    }

    const now = new Date().toISOString();
    const bot: Bot = {
      id: `bot_${crypto.randomUUID()}`,
      workspaceId,
      slug: body.data.slug,
      name: body.data.name,
      description: body.data.description ?? '',
      avatar: body.data.avatar,
      defaultProviderProfileId: body.data.defaultProviderProfileId,
      defaultModel: body.data.defaultModel ?? null,
      defaultReasoningLevel: body.data.defaultReasoningLevel ?? null,
      defaultCodeProviderProfileId: body.data.defaultCodeProviderProfileId ?? null,
      defaultCodeModel: body.data.defaultCodeModel ?? null,
      defaultCodeReasoningLevel: body.data.defaultCodeReasoningLevel ?? null,
      instructions: body.data.instructions ?? '',
      overrideBasePrompt: body.data.overrideBasePrompt ?? false,
      autonomyPolicy: body.data.autonomyPolicy ?? AutonomyPolicySchema.parse({}),
      isolationEnabled: body.data.isolationEnabled ?? true,
      mcpOverrides: body.data.mcpOverrides ?? {},
      skillOverrides: body.data.skillOverrides ?? {},
      memorySettings: resolvedMemorySettings,
      lastGardenedAt: null,
      lastGardenSummary: null,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    if (ws?.rootPath) {
      await initBotHomeDirectory(ws.rootPath, bot.slug);
    }

    const saved = await options.storage.repos.bots.upsert(bot);
    if (options.onBotCreated) {
      await options.onBotCreated(saved.id);
    }
    options.wsHub?.broadcast(workspaceId, 'bot.upserted', { bot: saved });
    return c.json(saved, 201);
  });

  router.patch('/:id', async (c) => {
    const { ws, workspaceId } = await resolveWorkspace(c.get('requestContext').workspaceId);
    const existing = await options.storage.repos.bots.getById(c.req.param('id'));
    if (!existing || existing.workspaceId !== workspaceId) {
      return c.json({ error: 'Bot not found' }, 404);
    }

    const body = await parseJsonBody(c, UpdateBotInputSchema);
    if (!body.ok) return body.response;

    if (body.data.slug && body.data.slug !== existing.slug) {
      const conflict = await options.storage.repos.bots.getBySlug(
        existing.workspaceId,
        body.data.slug,
      );
      if (conflict && conflict.id !== existing.id) {
        return c.json({ error: `Bot with slug "@${body.data.slug}" already exists` }, 409);
      }
    }

    if (body.data.defaultProviderProfileId) {
      const profile = await options.storage.repos.providerProfiles.getById(
        body.data.defaultProviderProfileId,
      );
      if (!profile || profile.workspaceId !== existing.workspaceId) {
        return c.json({ error: 'Default provider profile not found' }, 400);
      }
    }
    if (body.data.defaultCodeProviderProfileId) {
      const codeProfile = await options.storage.repos.providerProfiles.getById(
        body.data.defaultCodeProviderProfileId,
      );
      if (!codeProfile || codeProfile.workspaceId !== existing.workspaceId) {
        return c.json({ error: 'Default Code Session provider profile not found' }, 400);
      }
    }

    let mergedMemorySettings: BotMemorySettings = BotMemorySettingsSchema.parse(
      existing.memorySettings ?? {},
    );
    if (body.data.memorySettings !== undefined) {
      const patchMem = body.data.memorySettings;
      mergedMemorySettings = BotMemorySettingsSchema.parse({
        rotationOverride:
          patchMem.rotationOverride === undefined
            ? mergedMemorySettings.rotationOverride
            : patchMem.rotationOverride === null
              ? null
              : {
                  ...(mergedMemorySettings.rotationOverride ?? {}),
                  ...patchMem.rotationOverride,
                },
        gardening: patchMem.gardening
          ? {
              ...mergedMemorySettings.gardening,
              ...patchMem.gardening,
            }
          : mergedMemorySettings.gardening,
      });
      try {
        parseCronExpression(mergedMemorySettings.gardening.cron);
      } catch (err) {
        return c.json(
          {
            error:
              err instanceof Error
                ? err.message
                : 'Invalid memory gardening cron expression',
          },
          400,
        );
      }
    }

    const updated: Bot = {
      ...existing,
      slug: body.data.slug ?? existing.slug,
      name: body.data.name ?? existing.name,
      description: body.data.description ?? existing.description,
      avatar: body.data.avatar ?? existing.avatar,
      defaultProviderProfileId:
        body.data.defaultProviderProfileId ?? existing.defaultProviderProfileId,
      defaultModel:
        body.data.defaultModel !== undefined
          ? body.data.defaultModel
          : existing.defaultModel,
      defaultReasoningLevel:
        body.data.defaultReasoningLevel !== undefined
          ? body.data.defaultReasoningLevel
          : (existing.defaultReasoningLevel ?? null),
      defaultCodeProviderProfileId:
        body.data.defaultCodeProviderProfileId !== undefined
          ? body.data.defaultCodeProviderProfileId
          : (existing.defaultCodeProviderProfileId ?? null),
      defaultCodeModel:
        body.data.defaultCodeModel !== undefined
          ? body.data.defaultCodeModel
          : (existing.defaultCodeModel ?? null),
      defaultCodeReasoningLevel:
        body.data.defaultCodeReasoningLevel !== undefined
          ? body.data.defaultCodeReasoningLevel
          : (existing.defaultCodeReasoningLevel ?? null),
      instructions: body.data.instructions ?? existing.instructions,
      overrideBasePrompt: body.data.overrideBasePrompt ?? existing.overrideBasePrompt,
      autonomyPolicy: body.data.autonomyPolicy ?? existing.autonomyPolicy,
      isolationEnabled: body.data.isolationEnabled ?? existing.isolationEnabled,
      mcpOverrides: body.data.mcpOverrides ?? existing.mcpOverrides,
      skillOverrides: body.data.skillOverrides ?? existing.skillOverrides,
      memorySettings: mergedMemorySettings,
      updatedAt: new Date().toISOString(),
    };

    if (ws?.rootPath && updated.slug !== existing.slug) {
      await initBotHomeDirectory(ws.rootPath, updated.slug);
    }

    const saved = await options.storage.repos.bots.upsert(updated);
    if (saved.name !== existing.name) {
      const directChat = await options.storage.repos.conversations.findDirectChat(
        saved.workspaceId,
        saved.id,
      );
      if (directChat) {
        await options.storage.repos.conversations.upsert({
          ...directChat,
          title: saved.name,
          updatedAt: new Date().toISOString(),
        });
      }
    }
    if (options.onBotUpdated) {
      await options.onBotUpdated(saved.id);
    }
    options.wsHub?.broadcast(workspaceId, 'bot.upserted', { bot: saved });
    return c.json(saved);
  });

  router.delete('/:id', async (c) => {
    const { workspaceId } = await resolveWorkspace(c.get('requestContext').workspaceId);
    const id = c.req.param('id');
    const existing = await options.storage.repos.bots.getById(id);
    if (!existing || existing.workspaceId !== workspaceId) {
      return c.json({ error: 'Bot not found' }, 404);
    }

    if (options.onBotDeleted) {
      await options.onBotDeleted(id);
    }

    if (c.req.query('archive') === 'true') {
      const now = new Date().toISOString();
      const archived = await options.storage.repos.bots.upsert({
        ...existing,
        archivedAt: now,
        updatedAt: now,
      });
      options.wsHub?.broadcast(workspaceId, 'bot.upserted', { bot: archived });
      return c.json({ ok: true, id, bot: archived });
    }

    await options.storage.repos.bots.delete(id);
    options.wsHub?.broadcast(workspaceId, 'bot.deleted', { botId: id });
    return c.json({ ok: true, id });
  });

  // ── Bot Memory HTTP API ──────────────────────────────────────────────

  router.get('/:id/memory', async (c) => {
    const { ws, workspaceId } = await resolveWorkspace(c.get('requestContext').workspaceId);
    const bot = await options.storage.repos.bots.getById(c.req.param('id'));
    if (!bot || bot.workspaceId !== workspaceId) {
      return c.json({ error: 'Bot not found' }, 404);
    }
    if (!ws?.rootPath) {
      return c.json({ error: 'Workspace not initialized' }, 404);
    }

    const includeArchive = c.req.query('includeArchive') !== 'false';
    let indexContent = '';
    let activeFiles: string[] = [];
    let archiveFiles: string[] = [];

    try {
      const realMemoryDir = await resolveBotMemoryRoot(ws.rootPath, bot.slug);
      if (realMemoryDir) {
        const scanned = await scanBotMemoryFiles(realMemoryDir, includeArchive);
        activeFiles = scanned.activeFiles;
        archiveFiles = scanned.archiveFiles;

        const indexCandidate = path.join(realMemoryDir, 'MEMORY.md');
        try {
          const realIndex = await fs.realpath(indexCandidate);
          const memPrefix = realMemoryDir.endsWith(path.sep)
            ? realMemoryDir
            : `${realMemoryDir}${path.sep}`;
          if (realIndex.startsWith(memPrefix)) {
            const stat = await fs.stat(realIndex);
            if (stat.isFile()) {
              indexContent = await fs.readFile(realIndex, 'utf8');
            }
          }
        } catch {
          // MEMORY.md not present yet
        }
      }
    } catch (err) {
      if (err instanceof MemoryPathError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }

    const indexChars = indexContent.length;
    const budgetPressure =
      indexChars > Math.floor(MAX_MEMORY_INDEX_CHARS * 0.8) ||
      activeFiles.length > MAX_MEMORY_INDEX_FILES;
    const recentRuns = await options.storage.repos.memoryGardenRuns.listByBot(
      workspaceId,
      bot.id,
      10,
    );

    return c.json({
      indexPath: 'MEMORY.md',
      indexContent,
      indexChars,
      indexMaxChars: MAX_MEMORY_INDEX_CHARS,
      activeFiles,
      activeFilesCap: MAX_MEMORY_INDEX_FILES,
      archiveFiles,
      budgetPressure,
      memorySettings: BotMemorySettingsSchema.parse(bot.memorySettings ?? {}),
      lastGardenedAt: bot.lastGardenedAt ?? null,
      lastGardenSummary: bot.lastGardenSummary ?? null,
      recentRuns,
    });
  });

  router.get('/:id/memory/file', async (c) => {
    const { ws, workspaceId } = await resolveWorkspace(c.get('requestContext').workspaceId);
    const bot = await options.storage.repos.bots.getById(c.req.param('id'));
    if (!bot || bot.workspaceId !== workspaceId) {
      return c.json({ error: 'Bot not found' }, 404);
    }
    if (!ws?.rootPath) {
      return c.json({ error: 'Workspace not initialized' }, 404);
    }

    const rawPath = c.req.query('path') ?? '';
    try {
      const { targetPath, normalizedRelPath } = await resolveMemoryFileTarget(
        ws.rootPath,
        bot.slug,
        rawPath,
      );
      let stat;
      try {
        stat = await fs.stat(targetPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          return c.json({ error: 'Memory file not found' }, 404);
        }
        throw err;
      }
      if (!stat.isFile()) {
        return c.json({ error: 'Target path is not a file' }, 400);
      }
      const content = await fs.readFile(targetPath, 'utf8');
      return c.json({
        path: normalizedRelPath,
        content,
        byteSize: Buffer.byteLength(content, 'utf8'),
        updatedAt: stat.mtime.toISOString(),
      });
    } catch (err) {
      if (err instanceof MemoryPathError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  router.put('/:id/memory/file', async (c) => {
    const { ws, workspaceId } = await resolveWorkspace(c.get('requestContext').workspaceId);
    const bot = await options.storage.repos.bots.getById(c.req.param('id'));
    if (!bot || bot.workspaceId !== workspaceId) {
      return c.json({ error: 'Bot not found' }, 404);
    }
    if (!ws?.rootPath) {
      return c.json({ error: 'Workspace not initialized' }, 404);
    }

    const body = await parseJsonBody(c, PutBotMemoryFileInputSchema);
    if (!body.ok) return body.response;

    const byteSize = Buffer.byteLength(body.data.content, 'utf8');
    if (byteSize > MAX_MEMORY_FILE_BYTES) {
      return c.json(
        { error: `Memory file exceeds maximum size of ${MAX_MEMORY_FILE_BYTES} bytes` },
        413,
      );
    }

    try {
      const { realMemoryDir, targetPath, normalizedRelPath } =
        await resolveMemoryFileTarget(ws.rootPath, bot.slug, body.data.path, {
          createRootIfMissing: true,
        });

      const parentDir = path.dirname(targetPath);
      await fs.mkdir(parentDir, { recursive: true });

      const realParent = await fs.realpath(parentDir);
      const memPrefix = realMemoryDir.endsWith(path.sep)
        ? realMemoryDir
        : `${realMemoryDir}${path.sep}`;
      if (realParent !== realMemoryDir && !realParent.startsWith(memPrefix)) {
        return c.json({ error: 'Parent directory escapes Bot memory directory' }, 403);
      }

      const tmpPath = path.join(
        realParent,
        `.${path.basename(targetPath)}.tmp-${crypto.randomUUID()}`,
      );
      try {
        await fs.writeFile(tmpPath, body.data.content, 'utf8');
        await fs.rename(tmpPath, targetPath);
      } catch (writeErr) {
        await fs.unlink(tmpPath).catch(() => undefined);
        throw writeErr;
      }

      const stat = await fs.stat(targetPath);
      return c.json({
        path: normalizedRelPath,
        byteSize,
        updatedAt: stat.mtime.toISOString(),
      });
    } catch (err) {
      if (err instanceof MemoryPathError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  router.delete('/:id/memory/file', async (c) => {
    const { ws, workspaceId } = await resolveWorkspace(c.get('requestContext').workspaceId);
    const bot = await options.storage.repos.bots.getById(c.req.param('id'));
    if (!bot || bot.workspaceId !== workspaceId) {
      return c.json({ error: 'Bot not found' }, 404);
    }
    if (!ws?.rootPath) {
      return c.json({ error: 'Workspace not initialized' }, 404);
    }

    const rawPath = c.req.query('path') ?? '';
    const shouldArchive = c.req.query('archive') === 'true';

    try {
      const { realMemoryDir, targetPath } = await resolveMemoryFileTarget(
        ws.rootPath,
        bot.slug,
        rawPath,
      );
      let stat;
      try {
        stat = await fs.stat(targetPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          return c.json({ error: 'Memory file not found' }, 404);
        }
        throw err;
      }
      if (!stat.isFile()) {
        return c.json({ error: 'Target path is not a file' }, 400);
      }

      if (shouldArchive) {
        const archiveDir = path.join(realMemoryDir, 'archive');
        await fs.mkdir(archiveDir, { recursive: true });
        const realArchiveDir = await fs.realpath(archiveDir);
        const memPrefix = realMemoryDir.endsWith(path.sep)
          ? realMemoryDir
          : `${realMemoryDir}${path.sep}`;
        if (!realArchiveDir.startsWith(memPrefix)) {
          return c.json({ error: 'Archive directory escapes Bot memory directory' }, 403);
        }
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        const destName = `${timestamp}-${path.basename(targetPath)}`;
        const destPath = path.join(realArchiveDir, destName);
        await fs.rename(targetPath, destPath);
        return c.json({
          ok: true,
          archivedPath: `archive/${destName}`,
        });
      }

      await fs.unlink(targetPath);
      return c.json({ ok: true });
    } catch (err) {
      if (err instanceof MemoryPathError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  router.post('/:id/memory/garden', async (c) => {
    const { workspaceId } = await resolveWorkspace(c.get('requestContext').workspaceId);
    const bot = await options.storage.repos.bots.getById(c.req.param('id'));
    if (!bot || bot.workspaceId !== workspaceId) {
      return c.json({ error: 'Bot not found' }, 404);
    }
    if (!options.memoryGardener) {
      return c.json({ error: 'Memory Gardener is not configured' }, 503);
    }

    try {
      const run = await options.memoryGardener.runGardenForBot(
        workspaceId,
        bot.id,
        'manual',
      );
      return c.json({ run });
    } catch (err) {
      if (err instanceof MemoryGardenConflictError) {
        return c.json({ error: err.message }, 409);
      }
      if (err instanceof MemoryGardenNotFoundError) {
        return c.json({ error: err.message }, 404);
      }
      throw err;
    }
  });

  return router;
}
