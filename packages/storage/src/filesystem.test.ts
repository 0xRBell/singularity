import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertPathWithin,
  classifyWorkspacePath,
  expandHomePath,
  initAppInternalDirectory,
  initBotHomeDirectory,
  initWorkspaceFilesystem,
  listWorkspaceTree,
  readWorkspaceFile,
  resolveBotWorkspacePaths,
  resolveCodeSessionAttachmentPath,
  resolveCodeSessionDraftAttachmentPath,
  resolveConversationAttachmentPath,
  resolveWorkspacePaths,
  searchWorkspaceFiles,
  writeWorkspaceFile,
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

  it('lists, reads, and writes Workspace files safely while tagging private/ and blocking symlink escapes', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'singularity-explorer-test-'));
    createdDirs.push(tmpRoot);

    const wsRoot = path.join(tmpRoot, 'workspace');
    const outsideSecret = path.join(tmpRoot, 'outside-secret.txt');
    await fs.writeFile(outsideSecret, 'TOP_SECRET', 'utf8');

    await initWorkspaceFilesystem(wsRoot);
    await initBotHomeDirectory(wsRoot, 'researcher');

    const written = await writeWorkspaceFile(wsRoot, 'shared/notes.md', '# Team Notes\nHello');
    expect(written.ok).toBe(true);
    expect(written.path).toBe('shared/notes.md');

    await writeWorkspaceFile(wsRoot, 'bots/researcher/private/diary.md', 'private thoughts');

    // Symlink pointing outside workspace must be skipped in tree and rejected on read/write
    await fs.symlink(outsideSecret, path.join(wsRoot, 'shared', 'escape.txt'));

    const tree = await listWorkspaceTree(wsRoot);
    const sharedNode = tree.find((e) => e.path === 'shared');
    expect(sharedNode?.badge).toBe('shared');
    expect(sharedNode?.children?.some((c) => c.name === 'notes.md')).toBe(true);
    expect(sharedNode?.children?.some((c) => c.name === 'escape.txt')).toBe(false);

    const botsNode = tree.find((e) => e.path === 'bots');
    const researcherNode = botsNode?.children?.find((e) => e.path === 'bots/researcher');
    expect(researcherNode?.badge).toBe('bot_home');
    const privateNode = researcherNode?.children?.find(
      (e) => e.path === 'bots/researcher/private',
    );
    expect(privateNode?.badge).toBe('private');
    expect(privateNode?.isPrivate).toBe(true);

    const readShared = await readWorkspaceFile(wsRoot, 'shared/notes.md');
    expect(readShared.content).toBe('# Team Notes\nHello');
    expect(readShared.isPrivate).toBe(false);

    const readPriv = await readWorkspaceFile(wsRoot, 'bots/researcher/private/diary.md');
    expect(readPriv.content).toBe('private thoughts');
    expect(readPriv.isPrivate).toBe(true);

    await expect(readWorkspaceFile(wsRoot, '../outside-secret.txt')).rejects.toThrow(/escapes/i);
    await expect(readWorkspaceFile(wsRoot, 'shared/escape.txt')).rejects.toThrow(/escapes/i);
    await expect(writeWorkspaceFile(wsRoot, 'shared/escape.txt', 'pwn')).rejects.toThrow(
      /escapes/i,
    );

    expect(classifyWorkspacePath('bots/researcher/private/sub/a.txt').isPrivate).toBe(true);
    expect(classifyWorkspacePath('bots/researcher/artifacts/a.txt').isPrivate).toBe(false);
  });

  it('searches Workspace files by filename and path while skipping ignored dirs and symlink escapes', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'singularity-file-search-'));
    createdDirs.push(tmpRoot);

    const wsRoot = path.join(tmpRoot, 'workspace');
    const outsideFile = path.join(tmpRoot, 'pricing-outside.md');
    await fs.writeFile(outsideFile, 'outside', 'utf8');

    await initWorkspaceFilesystem(wsRoot);
    await initBotHomeDirectory(wsRoot, 'researcher');

    await writeWorkspaceFile(wsRoot, 'shared/pricing.md', '# Pricing');
    await writeWorkspaceFile(wsRoot, 'shared/notes/pricing-archive.md', '# Archive');
    await writeWorkspaceFile(wsRoot, 'bots/researcher/private/pricing-draft.md', '# Draft');
    await fs.mkdir(path.join(wsRoot, 'node_modules', 'pkg'), { recursive: true });
    await fs.writeFile(path.join(wsRoot, 'node_modules', 'pkg', 'pricing.js'), 'x', 'utf8');
    await fs.symlink(outsideFile, path.join(wsRoot, 'shared', 'pricing-escape.md'));

    const hits = await searchWorkspaceFiles(wsRoot, 'pricing');
    expect(hits.map((h) => h.path)).toEqual([
      'shared/pricing.md',
      'bots/researcher/private/pricing-draft.md',
      'shared/notes/pricing-archive.md',
    ]);
    expect(hits[0]?.badge).toBe('shared');
    expect(hits[0]?.isPrivate).toBe(false);
    expect(hits[1]?.isPrivate).toBe(true);
    expect(hits[1]?.badge).toBe('private');

    expect(await searchWorkspaceFiles(wsRoot, '   ')).toEqual([]);
  });

  it('excludes conversation Attachments from File Browser listing and search', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'singularity-att-fs-'));
    createdDirs.push(tmpRoot);
    const wsRoot = path.join(tmpRoot, 'workspace');
    await initWorkspaceFilesystem(wsRoot);
    const stored = resolveConversationAttachmentPath(wsRoot, 'conv_1', 'att_1', 'notes.md');
    await fs.mkdir(path.dirname(stored.absolutePath), { recursive: true });
    await fs.writeFile(stored.absolutePath, 'hello', 'utf8');
    await writeWorkspaceFile(wsRoot, 'shared/visible.md', '# Visible');

    const tree = await listWorkspaceTree(wsRoot);
    expect(tree.map((entry) => entry.name)).not.toContain('conversations');
    await expect(listWorkspaceTree(wsRoot, 'conversations')).rejects.toThrow(/excluded/i);
    await expect(readWorkspaceFile(wsRoot, stored.relativePath)).rejects.toThrow(/excluded/i);
    expect((await searchWorkspaceFiles(wsRoot, 'notes')).map((hit) => hit.path)).toEqual([]);
    expect((await searchWorkspaceFiles(wsRoot, 'visible')).map((hit) => hit.path)).toEqual([
      'shared/visible.md',
    ]);
  });

  it('excludes Code Session Attachments from File Browser listing and search and rejects traversal', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'singularity-cs-att-fs-'));
    createdDirs.push(tmpRoot);
    const wsRoot = path.join(tmpRoot, 'workspace');
    await initWorkspaceFilesystem(wsRoot);
    const stored = resolveCodeSessionAttachmentPath(wsRoot, 'cs_1', 'att_1', 'spec.md');
    const draft = resolveCodeSessionDraftAttachmentPath(wsRoot, 'draft_1', 'att_2', 'draft.md');
    await fs.mkdir(path.dirname(stored.absolutePath), { recursive: true });
    await fs.mkdir(path.dirname(draft.absolutePath), { recursive: true });
    await fs.writeFile(stored.absolutePath, 'secret spec', 'utf8');
    await fs.writeFile(draft.absolutePath, 'secret draft', 'utf8');
    await writeWorkspaceFile(wsRoot, 'shared/visible.md', '# Visible');

    const tree = await listWorkspaceTree(wsRoot);
    expect(tree.map((entry) => entry.name)).not.toContain('code-sessions');
    await expect(listWorkspaceTree(wsRoot, 'code-sessions')).rejects.toThrow(/excluded/i);
    await expect(readWorkspaceFile(wsRoot, stored.relativePath)).rejects.toThrow(/excluded/i);
    await expect(readWorkspaceFile(wsRoot, draft.relativePath)).rejects.toThrow(/excluded/i);
    expect((await searchWorkspaceFiles(wsRoot, 'spec')).map((hit) => hit.path)).toEqual([]);
    expect((await searchWorkspaceFiles(wsRoot, 'draft')).map((hit) => hit.path)).toEqual([]);
    expect(() => resolveCodeSessionAttachmentPath(wsRoot, '../evil', 'att_1', 'a.txt')).toThrow();
    expect(() => resolveCodeSessionDraftAttachmentPath(wsRoot, 'draft_1', 'att_1', '../a.txt')).toThrow();
  });
});
