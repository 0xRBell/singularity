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

export type WritableBotMemoryKind = 'semantic' | 'procedural' | 'episodic' | 'unclassified';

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

export function groupActiveBotMemoryFiles(files: string[]): {
  semantic: string[];
  procedural: string[];
  episodic: string[];
  unclassified: string[];
} {
  const groups = {
    semantic: [] as string[],
    procedural: [] as string[],
    episodic: [] as string[],
    unclassified: [] as string[],
  };
  for (const file of files) {
    if (file === 'MEMORY.md') continue;
    const kind = classifyBotMemoryPath(file);
    if (kind === 'semantic' || kind === 'procedural' || kind === 'episodic') {
      groups[kind].push(file);
    } else if (kind === 'unclassified') {
      groups.unclassified.push(file);
    }
  }
  return groups;
}

export function typedMemoryPath(kind: WritableBotMemoryKind, rawName: string): string {
  let raw = rawName.trim().replace(/^\/+/, '');
  if (!raw.toLowerCase().endsWith('.md')) {
    raw = `${raw}.md`;
  }
  if (kind === 'unclassified') return raw;
  const prefix = `${kind}/`;
  if (raw.startsWith(prefix)) return raw;
  return `${prefix}${raw.replace(/^(semantic|procedural|episodic)\//, '')}`;
}

export const BOT_MEMORY_KIND_COPY: Record<
  Exclude<BotMemoryKind, 'handoff'>,
  { label: string; hint: string }
> = {
  index: {
    label: 'Hot index',
    hint: 'Capped MEMORY.md injected into every Session.',
  },
  semantic: {
    label: 'Semantic',
    hint: 'Durable facts, preferences, and invariants.',
  },
  procedural: {
    label: 'Procedural',
    hint: 'How-tos, verification steps, and recurring pitfalls.',
  },
  episodic: {
    label: 'Episodic',
    hint: 'Dated events, decisions, and lessons that can decay.',
  },
  unclassified: {
    label: 'Unclassified',
    hint: 'Legacy topic files the Bot has not typed yet.',
  },
  archive: {
    label: 'Cold archive',
    hint: 'Superseded notes, decayed episodes, and handoff transcripts.',
  },
};
