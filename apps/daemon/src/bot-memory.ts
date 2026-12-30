/**
 * Cognitive Bot memory classification derived from the relative path under
 * bots/<slug>/memory/. Directories are recommended, not required.
 */

export const BOT_MEMORY_KINDS = [
  'index',
  'semantic',
  'procedural',
  'episodic',
  'unclassified',
  'archive',
  'handoff',
] as const;

export type BotMemoryKind = (typeof BOT_MEMORY_KINDS)[number];

export const EPISODIC_DECAY_DAYS = 90;

const HANDOFF_FILE_RE = /^handoff-.*\.md$/i;

export function classifyBotMemoryPath(relPath: string): BotMemoryKind {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized) return 'unclassified';
  if (normalized === 'MEMORY.md') return 'index';
  if (normalized === 'archive' || normalized.startsWith('archive/')) return 'archive';

  const base = normalized.split('/').pop() ?? normalized;
  if (HANDOFF_FILE_RE.test(base)) return 'handoff';
  if (normalized === 'semantic' || normalized.startsWith('semantic/')) return 'semantic';
  if (normalized === 'procedural' || normalized.startsWith('procedural/')) {
    return 'procedural';
  }
  if (normalized === 'episodic' || normalized.startsWith('episodic/')) return 'episodic';
  return 'unclassified';
}

export function groupBotMemoryFiles(
  files: string[],
): Record<Exclude<BotMemoryKind, 'handoff'>, string[]> {
  const groups: Record<Exclude<BotMemoryKind, 'handoff'>, string[]> = {
    index: [],
    semantic: [],
    procedural: [],
    episodic: [],
    unclassified: [],
    archive: [],
  };
  for (const file of files) {
    const kind = classifyBotMemoryPath(file);
    if (kind === 'handoff') continue;
    groups[kind].push(file);
  }
  return groups;
}

export function formatGardenFileList(files: string[]): string[] {
  const groups = groupBotMemoryFiles(files);
  const sections: Array<[string, string[]]> = [
    ['Hot index', groups.index],
    ['Semantic Memory', groups.semantic],
    ['Procedural Memory', groups.procedural],
    ['Episodic Memory', groups.episodic],
    ['Unclassified Warm files', groups.unclassified],
  ];
  const lines: string[] = [];
  for (const [label, paths] of sections) {
    if (paths.length === 0) continue;
    lines.push(`${label} (${paths.length}):`);
    for (const rel of paths) {
      lines.push(`- ${rel}`);
    }
  }
  return lines;
}
