import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  BotSlugSchema,
  type FileBadge,
  type FileTreeEntry,
  type ReadFileResponse,
  type SearchFileHit,
  type WriteFileResponse,
} from '@singularity/contracts';

export interface WorkspaceFilesystemPaths {
  rootPath: string;
  agentsMdPath: string;
  sharedDir: string;
  sharedSkillsDir: string;
  botsDir: string;
  servicesDir: string;
  conversationsDir: string;
  codeSessionsDir: string;
}

export interface BotWorkspacePaths {
  botHomeDir: string;
  memoryDir: string;
  skillsDir: string;
  artifactsDir: string;
  privateDir: string;
}

export interface AppInternalPaths {
  appInternalRoot: string;
  configPath: string;
  tokenPath: string;
  defaultDbPath: string;
  logsDir: string;
  pluginsDir: string;
  runDir: string;
}

function assertSafePathInput(inputPath: string, label: string): string {
  if (!inputPath || inputPath.trim().length === 0) {
    throw new Error(`${label} must not be empty`);
  }
  if (inputPath.includes('\0')) {
    throw new Error(`${label} must not contain null bytes`);
  }
  return inputPath;
}

/**
 * Expands a leading `~` or `~/` to the current user's home directory.
 */
export function expandHomePath(inputPath: string): string {
  assertSafePathInput(inputPath, 'Path');
  if (inputPath === '~') {
    return os.homedir();
  }
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

/**
 * Ensures `targetPath` resolves inside `parentDir` (preventing `..` traversal escapes).
 */
export function assertPathWithin(parentDir: string, targetPath: string): string {
  const resolvedParent = path.resolve(parentDir);
  const resolvedTarget = path.resolve(targetPath);
  const relative = path.relative(resolvedParent, resolvedTarget);
  if (
    relative === '' ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error(`Path "${targetPath}" escapes base directory "${parentDir}"`);
  }
  return resolvedTarget;
}

/**
 * Purely resolves the standard Workspace directory layout without touching disk.
 */
export function resolveWorkspacePaths(rootPath: string): WorkspaceFilesystemPaths {
  const resolvedRoot = path.resolve(expandHomePath(rootPath));
  return {
    rootPath: resolvedRoot,
    agentsMdPath: path.join(resolvedRoot, 'AGENTS.md'),
    sharedDir: path.join(resolvedRoot, 'shared'),
    sharedSkillsDir: path.join(resolvedRoot, 'shared', 'skills'),
    botsDir: path.join(resolvedRoot, 'bots'),
    servicesDir: path.join(resolvedRoot, 'services'),
    conversationsDir: path.join(resolvedRoot, 'conversations'),
    codeSessionsDir: path.join(resolvedRoot, 'code-sessions'),
  };
}

export function isConversationAttachmentRelativePath(relativePosixPath: string): boolean {
  const normalized = relativePosixPath.replace(/^\/+|\/+$/g, '');
  return (
    normalized === 'conversations' ||
    normalized.startsWith('conversations/') ||
    normalized === 'code-sessions' ||
    normalized.startsWith('code-sessions/')
  );
}

function assertSafeAttachmentSegment(segment: string, label: string): void {
  if (!segment.trim()) {
    throw new Error(`${label} must not be empty`);
  }
  if (
    segment.includes('/') ||
    segment.includes('\\') ||
    segment.includes('..') ||
    segment.includes('\0')
  ) {
    throw new Error('Attachment path segments must be a single safe path segment');
  }
}

export function resolveConversationAttachmentPath(
  workspaceRoot: string,
  conversationId: string,
  attachmentId: string,
  filename: string,
): { absolutePath: string; relativePath: string } {
  if (!conversationId.trim() || !attachmentId.trim() || !filename.trim()) {
    throw new Error('Attachment path segments must not be empty');
  }
  assertSafeAttachmentSegment(conversationId, 'Conversation ID');
  assertSafeAttachmentSegment(attachmentId, 'Attachment ID');
  assertSafeAttachmentSegment(filename, 'Attachment filename');
  const paths = resolveWorkspacePaths(workspaceRoot);
  const absolutePath = assertPathWithin(
    paths.conversationsDir,
    path.join(paths.conversationsDir, conversationId, 'attachments', attachmentId, filename),
  );
  const relativePath = path
    .relative(paths.rootPath, absolutePath)
    .split(path.sep)
    .join('/');
  return { absolutePath, relativePath };
}

export function resolveCodeSessionAttachmentPath(
  workspaceRoot: string,
  codeSessionId: string,
  attachmentId: string,
  filename: string,
): { absolutePath: string; relativePath: string } {
  if (!codeSessionId.trim() || !attachmentId.trim() || !filename.trim()) {
    throw new Error('Attachment path segments must not be empty');
  }
  assertSafeAttachmentSegment(codeSessionId, 'Code Session ID');
  assertSafeAttachmentSegment(attachmentId, 'Attachment ID');
  assertSafeAttachmentSegment(filename, 'Attachment filename');
  const paths = resolveWorkspacePaths(workspaceRoot);
  const absolutePath = assertPathWithin(
    paths.codeSessionsDir,
    path.join(paths.codeSessionsDir, codeSessionId, 'attachments', attachmentId, filename),
  );
  const relativePath = path
    .relative(paths.rootPath, absolutePath)
    .split(path.sep)
    .join('/');
  return { absolutePath, relativePath };
}

export function resolveCodeSessionDraftAttachmentPath(
  workspaceRoot: string,
  draftKey: string,
  attachmentId: string,
  filename: string,
): { absolutePath: string; relativePath: string } {
  if (!draftKey.trim() || !attachmentId.trim() || !filename.trim()) {
    throw new Error('Attachment path segments must not be empty');
  }
  assertSafeAttachmentSegment(draftKey, 'Draft key');
  assertSafeAttachmentSegment(attachmentId, 'Attachment ID');
  assertSafeAttachmentSegment(filename, 'Attachment filename');
  const paths = resolveWorkspacePaths(workspaceRoot);
  const absolutePath = assertPathWithin(
    paths.codeSessionsDir,
    path.join(paths.codeSessionsDir, '_drafts', draftKey, 'attachments', attachmentId, filename),
  );
  const relativePath = path
    .relative(paths.rootPath, absolutePath)
    .split(path.sep)
    .join('/');
  return { absolutePath, relativePath };
}

/**
 * Validates `botSlug` and resolves a Bot's home directory paths without touching disk.
 */
export function resolveBotWorkspacePaths(
  workspaceRoot: string,
  botSlug: string,
): BotWorkspacePaths {
  const parsedSlug = BotSlugSchema.safeParse(botSlug);
  if (!parsedSlug.success) {
    throw new Error(
      `Invalid bot slug "${botSlug}": ${parsedSlug.error.issues[0]?.message ?? 'invalid format'}`,
    );
  }

  const wsPaths = resolveWorkspacePaths(workspaceRoot);
  const botHomeDir = assertPathWithin(
    wsPaths.botsDir,
    path.join(wsPaths.botsDir, parsedSlug.data),
  );

  return {
    botHomeDir,
    memoryDir: path.join(botHomeDir, 'memory'),
    skillsDir: path.join(botHomeDir, 'skills'),
    artifactsDir: path.join(botHomeDir, 'artifacts'),
    privateDir: path.join(botHomeDir, 'private'),
  };
}

/**
 * Purely resolves the internal daemon directory (`~/.singularity`) layout.
 */
export function resolveAppInternalPaths(appInternalRoot: string): AppInternalPaths {
  const resolvedRoot = path.resolve(expandHomePath(appInternalRoot));
  return {
    appInternalRoot: resolvedRoot,
    configPath: path.join(resolvedRoot, 'config.json'),
    tokenPath: path.join(resolvedRoot, 'daemon.token'),
    defaultDbPath: path.join(resolvedRoot, 'singularity.db'),
    logsDir: path.join(resolvedRoot, 'logs'),
    pluginsDir: path.join(resolvedRoot, 'plugins'),
    runDir: path.join(resolvedRoot, 'run'),
  };
}

/**
 * Scaffolds the visible Workspace directory (`~/Singularity/{shared,bots,services}`).
 */
export async function initWorkspaceFilesystem(
  rootPath: string,
): Promise<WorkspaceFilesystemPaths> {
  const paths = resolveWorkspacePaths(rootPath);

  await Promise.all([
    fs.mkdir(paths.rootPath, { recursive: true }),
    fs.mkdir(paths.sharedDir, { recursive: true }),
    fs.mkdir(paths.sharedSkillsDir, { recursive: true }),
    fs.mkdir(paths.botsDir, { recursive: true }),
    fs.mkdir(paths.servicesDir, { recursive: true }),
  ]);

  return paths;
}

/**
 * Resolves and scaffolds a Bot's home directory (`bots/<slug>/{memory,skills,artifacts,private}`).
 */
export async function initBotHomeDirectory(
  workspaceRoot: string,
  botSlug: string,
): Promise<BotWorkspacePaths> {
  const paths = resolveBotWorkspacePaths(workspaceRoot, botSlug);

  await Promise.all([
    fs.mkdir(paths.botHomeDir, { recursive: true }),
    fs.mkdir(paths.memoryDir, { recursive: true }),
    fs.mkdir(paths.skillsDir, { recursive: true }),
    fs.mkdir(paths.artifactsDir, { recursive: true }),
    fs.mkdir(paths.privateDir, { recursive: true, mode: 0o700 }),
  ]);

  return paths;
}

/**
 * Scaffolds the internal daemon directory (`~/.singularity/{logs,plugins,run}`).
 */
export async function initAppInternalDirectory(
  appInternalRoot: string,
): Promise<AppInternalPaths> {
  const paths = resolveAppInternalPaths(appInternalRoot);

  await fs.mkdir(paths.appInternalRoot, { recursive: true, mode: 0o700 });
  await Promise.all([
    fs.mkdir(paths.logsDir, { recursive: true }),
    fs.mkdir(paths.pluginsDir, { recursive: true }),
    fs.mkdir(paths.runDir, { recursive: true, mode: 0o700 }),
  ]);

  return paths;
}

const DEFAULT_MAX_FILE_READ_BYTES = 512 * 1024;
const DEFAULT_MAX_TREE_DEPTH = 4;

function resolveCanonicalPath(targetPath: string, visited = new Set<string>()): string {
  const absolute = path.resolve(targetPath);
  const missingSegments: string[] = [];
  let cursor = absolute;

  while (true) {
    let lstat: fsSync.Stats | undefined;
    try {
      lstat = fsSync.lstatSync(cursor);
    } catch {
      lstat = undefined;
    }

    if (lstat) {
      if (lstat.isSymbolicLink() && !fsSync.existsSync(cursor)) {
        if (visited.has(cursor) || visited.size >= 40) {
          throw new Error(`Symlink loop detected while resolving path: ${targetPath}`);
        }
        const nextVisited = new Set(visited);
        nextVisited.add(cursor);
        const linkTarget = fsSync.readlinkSync(cursor);
        let parentReal = path.dirname(cursor);
        try {
          parentReal = fsSync.realpathSync(parentReal);
        } catch {
          // Keep dirname if parent cannot be resolved
        }
        const resolvedTarget = path.resolve(parentReal, linkTarget);
        const realTarget = resolveCanonicalPath(resolvedTarget, nextVisited);
        return missingSegments.length > 0
          ? path.join(realTarget, ...missingSegments.reverse())
          : realTarget;
      }

      const realBase = fsSync.realpathSync(cursor);
      return missingSegments.length > 0
        ? path.join(realBase, ...missingSegments.reverse())
        : realBase;
    }

    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return absolute;
    }
    missingSegments.push(path.basename(cursor));
    cursor = parent;
  }
}

function isWithinOrEqual(parentReal: string, candidateReal: string): boolean {
  if (candidateReal === parentReal) return true;
  const prefix = parentReal.endsWith(path.sep) ? parentReal : `${parentReal}${path.sep}`;
  return candidateReal.startsWith(prefix);
}

/**
 * Classifies a workspace-relative POSIX path for UI badges and privacy markers.
 */
export function classifyWorkspacePath(relativePosixPath: string): {
  badge?: FileBadge;
  isPrivate: boolean;
} {
  const normalized = relativePosixPath.replace(/^\/+|\/+$/g, '');
  if (!normalized) {
    return { isPrivate: false };
  }
  const parts = normalized.split('/');
  if (parts[0] === 'shared') {
    return { badge: parts.length === 1 ? 'shared' : undefined, isPrivate: false };
  }
  if (parts[0] === 'services') {
    return { badge: parts.length === 1 ? 'services' : undefined, isPrivate: false };
  }
  if (parts[0] === 'bots') {
    if (parts.length === 2) {
      return { badge: 'bot_home', isPrivate: false };
    }
    if (parts.length >= 3 && parts[2] === 'private') {
      return {
        badge: parts.length === 3 ? 'private' : undefined,
        isPrivate: true,
      };
    }
  }
  return { isPrivate: false };
}

/**
 * Resolves a workspace-relative path safely, rejecting `..` escapes, null bytes,
 * and symlinks targeting paths outside `workspaceRoot`.
 */
export function resolveWorkspaceRelativePath(
  workspaceRoot: string,
  relativePath = '',
): { absolutePath: string; relativePath: string } {
  if (relativePath.includes('\0')) {
    throw new Error('Path must not contain null bytes');
  }
  const resolvedRoot = resolveCanonicalPath(expandHomePath(workspaceRoot));
  const trimmed = relativePath.trim();
  if (path.isAbsolute(trimmed)) {
    throw new Error('Workspace file path must be relative to workspace root');
  }

  const candidate =
    trimmed === '' || trimmed === '.'
      ? resolvedRoot
      : path.resolve(resolvedRoot, trimmed);
  const canonicalCandidate = resolveCanonicalPath(candidate);

  if (!isWithinOrEqual(resolvedRoot, canonicalCandidate)) {
    throw new Error(`Path "${relativePath}" escapes workspace root`);
  }

  const rel = path.relative(resolvedRoot, canonicalCandidate);
  const posixRel = rel ? rel.split(path.sep).join('/') : '';
  return { absolutePath: canonicalCandidate, relativePath: posixRel };
}

/**
 * Lists the visible Workspace directory tree safely for human inspection.
 */
export async function listWorkspaceTree(
  workspaceRoot: string,
  relativePath = '',
  opts?: { maxDepth?: number },
): Promise<FileTreeEntry[]> {
  const maxDepth = Math.min(Math.max(opts?.maxDepth ?? DEFAULT_MAX_TREE_DEPTH, 1), 8);
  const rootCanonical = resolveCanonicalPath(expandHomePath(workspaceRoot));
  const { absolutePath, relativePath: baseRel } = resolveWorkspaceRelativePath(
    workspaceRoot,
    relativePath,
  );

  if (isConversationAttachmentRelativePath(baseRel)) {
    throw new Error('Conversation Attachments are excluded from the File Browser');
  }

  const stat = await fs.stat(absolutePath);
  if (!stat.isDirectory()) {
    throw new Error(`Path "${relativePath}" is not a directory`);
  }

  const walk = async (
    dirAbs: string,
    dirRel: string,
    depth: number,
  ): Promise<FileTreeEntry[]> => {
    const dirents = await fs.readdir(dirAbs, { withFileTypes: true });
    const entries: FileTreeEntry[] = [];

    for (const dirent of dirents) {
      if (dirent.name === '.DS_Store') continue;
      const entryRelPreview = dirRel ? `${dirRel}/${dirent.name}` : dirent.name;
      if (isConversationAttachmentRelativePath(entryRelPreview)) continue;
      const entryAbs = path.join(dirAbs, dirent.name);
      let entryReal: string;
      try {
        entryReal = resolveCanonicalPath(entryAbs);
      } catch {
        continue;
      }
      if (!isWithinOrEqual(rootCanonical, entryReal)) {
        continue;
      }

      let entryStat: fsSync.Stats;
      try {
        entryStat = await fs.stat(entryReal);
      } catch {
        continue;
      }

      const entryRel = dirRel ? `${dirRel}/${dirent.name}` : dirent.name;
      const canonicalRel = path.relative(rootCanonical, entryReal).split(path.sep).join('/');
      const apparentClass = classifyWorkspacePath(entryRel);
      const canonicalClass = classifyWorkspacePath(canonicalRel);
      const badge = apparentClass.badge ?? canonicalClass.badge;
      const isPrivate = apparentClass.isPrivate || canonicalClass.isPrivate;

      if (entryStat.isDirectory()) {
        const children =
          depth < maxDepth ? await walk(entryReal, entryRel, depth + 1) : undefined;
        entries.push({
          name: dirent.name,
          path: entryRel,
          kind: 'directory',
          modifiedAt: entryStat.mtime.toISOString(),
          ...(badge ? { badge } : {}),
          isPrivate,
          ...(children !== undefined ? { children } : {}),
        });
      } else if (entryStat.isFile()) {
        entries.push({
          name: dirent.name,
          path: entryRel,
          kind: 'file',
          size: entryStat.size,
          modifiedAt: entryStat.mtime.toISOString(),
          ...(badge ? { badge } : {}),
          isPrivate,
        });
      }
    }

    entries.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    return entries;
  };

  return walk(absolutePath, baseRel, 1);
}

/**
 * Reads a text file inside the Workspace safely (human-scoped).
 */
export async function readWorkspaceFile(
  workspaceRoot: string,
  relativePath: string,
  opts?: { maxBytes?: number },
): Promise<ReadFileResponse> {
  if (!relativePath.trim()) {
    throw new Error('File path is required');
  }
  const maxBytes = opts?.maxBytes ?? DEFAULT_MAX_FILE_READ_BYTES;
  const { absolutePath, relativePath: rel } = resolveWorkspaceRelativePath(
    workspaceRoot,
    relativePath,
  );
  if (isConversationAttachmentRelativePath(rel)) {
    throw new Error('Conversation Attachments are excluded from the File Browser');
  }

  const stat = await fs.stat(absolutePath);
  if (!stat.isFile()) {
    throw new Error(`Path "${relativePath}" is not a file`);
  }

  const { isPrivate } = classifyWorkspacePath(rel);
  const truncated = stat.size > maxBytes;
  let content: string;
  if (truncated) {
    const handle = await fs.open(absolutePath, 'r');
    try {
      const buffer = Buffer.alloc(maxBytes);
      const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
      content = buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      await handle.close();
    }
  } else {
    content = await fs.readFile(absolutePath, 'utf8');
  }

  return {
    path: rel,
    content,
    size: stat.size,
    modifiedAt: stat.mtime.toISOString(),
    isPrivate,
    truncated,
  };
}

/**
 * Writes a text file inside the Workspace safely (human-scoped).
 */
export async function writeWorkspaceFile(
  workspaceRoot: string,
  relativePath: string,
  content: string,
): Promise<WriteFileResponse> {
  if (!relativePath.trim()) {
    throw new Error('File path is required');
  }
  const { absolutePath, relativePath: rel } = resolveWorkspaceRelativePath(
    workspaceRoot,
    relativePath,
  );
  if (!rel) {
    throw new Error('Cannot write to workspace root directory');
  }
  if (isConversationAttachmentRelativePath(rel)) {
    throw new Error('Conversation Attachments are excluded from the File Browser');
  }

  try {
    const existing = await fs.stat(absolutePath);
    if (existing.isDirectory()) {
      throw new Error(`Path "${relativePath}" is a directory`);
    }
  } catch (err) {
    if (
      !(
        err &&
        typeof err === 'object' &&
        'code' in err &&
        (err as { code?: string }).code === 'ENOENT'
      )
    ) {
      throw err;
    }
  }

  await fs.mkdir(path.dirname(absolutePath), { recursive: true });
  await fs.writeFile(absolutePath, content, 'utf8');
  const stat = await fs.stat(absolutePath);

  return {
    ok: true,
    path: rel,
    size: stat.size,
    modifiedAt: stat.mtime.toISOString(),
  };
}

const IGNORED_SEARCH_DIRS = new Set(['.git', 'node_modules', '.pnpm-store', '.venv', '__pycache__']);

/**
 * Safely walks the visible Workspace directory to find files matching `query`
 * (by filename or relative path) for instant `Cmd+K` lookup.
 */
export async function searchWorkspaceFiles(
  workspaceRoot: string,
  query: string,
  opts?: { limit?: number; maxDepth?: number; maxEntriesScanned?: number },
): Promise<SearchFileHit[]> {
  const limit = Math.min(Math.max(opts?.limit ?? 15, 1), 100);
  const maxDepth = Math.min(Math.max(opts?.maxDepth ?? 6, 1), 10);
  const maxEntriesScanned = Math.max(opts?.maxEntriesScanned ?? 2000, limit);
  const needle = query.trim().toLowerCase();
  const terms = needle.length > 0 ? needle.split(/\s+/).filter(Boolean) : [];
  if (terms.length === 0) return [];

  let rootCanonical: string;
  try {
    rootCanonical = resolveCanonicalPath(expandHomePath(workspaceRoot));
    const stat = await fs.stat(rootCanonical);
    if (!stat.isDirectory()) return [];
  } catch {
    return [];
  }

  let scanned = 0;
  const scored: Array<{ score: number; hit: SearchFileHit }> = [];

  const walk = async (dirAbs: string, dirRel: string, depth: number): Promise<void> => {
    if (scanned >= maxEntriesScanned || depth > maxDepth) return;
    let dirents: fsSync.Dirent[];
    try {
      dirents = await fs.readdir(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }

    for (const dirent of dirents) {
      if (scanned >= maxEntriesScanned) return;
      if (dirent.name === '.DS_Store' || IGNORED_SEARCH_DIRS.has(dirent.name)) continue;
      const previewRel = dirRel ? `${dirRel}/${dirent.name}` : dirent.name;
      if (isConversationAttachmentRelativePath(previewRel)) continue;

      const entryAbs = path.join(dirAbs, dirent.name);
      let entryReal: string;
      try {
        entryReal = resolveCanonicalPath(entryAbs);
      } catch {
        continue;
      }
      if (!isWithinOrEqual(rootCanonical, entryReal)) continue;

      let entryStat: fsSync.Stats;
      try {
        entryStat = await fs.stat(entryReal);
      } catch {
        continue;
      }

      scanned += 1;
      const entryRel = dirRel ? `${dirRel}/${dirent.name}` : dirent.name;

      if (entryStat.isDirectory()) {
        await walk(entryReal, entryRel, depth + 1);
      } else if (entryStat.isFile()) {
        const lowerName = dirent.name.toLowerCase();
        const lowerStem = path.parse(lowerName).name;
        const lowerPath = entryRel.toLowerCase();
        const matchesAll = terms.every((t) => lowerPath.includes(t));
        if (!matchesAll) continue;

        let score = 30;
        if (lowerName === needle) score = 100;
        else if (lowerStem === needle) score = 95;
        else if (lowerName.startsWith(needle)) score = 80;
        else if (lowerName.includes(needle)) score = 60;

        const canonicalRel = path.relative(rootCanonical, entryReal).split(path.sep).join('/');
        const apparentClass = classifyWorkspacePath(entryRel);
        const canonicalClass = classifyWorkspacePath(canonicalRel);
        const isPrivate = apparentClass.isPrivate || canonicalClass.isPrivate;
        const firstSeg = entryRel.split('/')[0];
        const badge: FileBadge | undefined = isPrivate
          ? 'private'
          : apparentClass.badge ??
            canonicalClass.badge ??
            (firstSeg === 'shared'
              ? 'shared'
              : firstSeg === 'services'
                ? 'services'
                : firstSeg === 'bots'
                  ? 'bot_home'
                  : undefined);

        scored.push({
          score,
          hit: {
            name: dirent.name,
            path: entryRel,
            ...(badge ? { badge } : {}),
            isPrivate,
            size: entryStat.size,
            modifiedAt: entryStat.mtime.toISOString(),
          },
        });
      }
    }
  };

  await walk(rootCanonical, '', 1);

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.hit.path.localeCompare(b.hit.path);
  });

  return scored.slice(0, limit).map((s) => s.hit);
}
