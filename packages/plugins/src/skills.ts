import fs from 'node:fs/promises';
import path from 'node:path';
import type { DiscoveredSkill, PluginRecord, SkillSourceLayer } from '@singularity/contracts';

export interface ParsedSkillDocument {
  name: string;
  description: string;
  body: string;
}

function stripWrappingQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Parses `SKILL.md` YAML frontmatter (`name`, `description`) with clean fallback
 * to folder name and first markdown paragraph when frontmatter is absent or partial.
 */
export function parseSkillFrontmatter(
  markdown: string,
  fallbackName: string,
): ParsedSkillDocument {
  const normalized = markdown.replace(/\r\n/g, '\n');
  let name: string | undefined;
  let description: string | undefined;
  let body = normalized;

  if (normalized.startsWith('---\n')) {
    const closeIdx = normalized.indexOf('\n---', 4);
    if (closeIdx !== -1) {
      const fmBlock = normalized.slice(4, closeIdx);
      const afterClose = normalized.slice(closeIdx + 4);
      body = afterClose.replace(/^\n+/, '');

      const lines = fmBlock.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? '';
        const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
        if (!match) continue;
        const key = match[1]?.toLowerCase();
        let val = (match[2] ?? '').trim();

        // Support YAML block scalars (`>` or `|`)
        if (val === '>' || val === '|' || val === '>-' || val === '|-') {
          const blockLines: string[] = [];
          let j = i + 1;
          while (j < lines.length) {
            const nextLine = lines[j] ?? '';
            if (/^[ \t]+/.test(nextLine)) {
              blockLines.push(nextLine.trim());
              j += 1;
            } else if (nextLine.trim() === '') {
              blockLines.push('');
              j += 1;
            } else {
              break;
            }
          }
          i = j - 1;
          val = val.startsWith('>') ? blockLines.join(' ').trim() : blockLines.join('\n').trim();
        } else {
          val = stripWrappingQuotes(val);
        }

        if (key === 'name' && val) {
          name = val;
        } else if (key === 'description' && val) {
          description = val;
        }
      }
    }
  }

  if (!description) {
    const lines = body
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('```'));
    const nonHeading = lines.find((l) => !l.startsWith('#'));
    const fallbackLine = nonHeading ?? lines[0]?.replace(/^#+\s*/, '') ?? '';
    description = fallbackLine.slice(0, 240);
  }

  return {
    name: (name ?? fallbackName).trim() || fallbackName,
    description: description.trim(),
    body,
  };
}

async function readSkillFile(skillFilePath: string): Promise<ParsedSkillDocument | null> {
  try {
    const stat = await fs.stat(skillFilePath);
    if (!stat.isFile()) return null;
    const raw = await fs.readFile(skillFilePath, 'utf8');
    const fallbackName = path.basename(path.dirname(skillFilePath));
    return parseSkillFrontmatter(raw, fallbackName);
  } catch {
    return null;
  }
}

async function scanSkillsDirectory(dirPath: string): Promise<Array<{ filePath: string; parsed: ParsedSkillDocument }>> {
  const results: Array<{ filePath: string; parsed: ParsedSkillDocument }> = [];
  let entries;
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return results;
  }

  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const fullEntryPath = path.join(dirPath, entry.name);
    if (entry.isDirectory() || entry.isSymbolicLink()) {
      const skillMd = path.join(fullEntryPath, 'SKILL.md');
      const parsed = await readSkillFile(skillMd);
      if (parsed) {
        results.push({ filePath: skillMd, parsed });
      }
    }
  }

  return results;
}

function isInsideOrEqual(parentDir: string, candidatePath: string): boolean {
  const rel = path.relative(path.resolve(parentDir), path.resolve(candidatePath));
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

async function collectPluginSkillFiles(
  plugin: PluginRecord,
): Promise<Array<{ filePath: string; parsed: ParsedSkillDocument }>> {
  const results: Array<{ filePath: string; parsed: ParsedSkillDocument }> = [];
  const seenPaths = new Set<string>();
  const installRoot = path.resolve(plugin.installPath);

  for (const relEntry of plugin.manifest.contributes.skills) {
    const resolved = path.resolve(installRoot, relEntry);
    if (!isInsideOrEqual(installRoot, resolved)) {
      continue;
    }

    try {
      const stat = await fs.stat(resolved);
      if (stat.isFile() && path.basename(resolved).toUpperCase() === 'SKILL.MD') {
        const parsed = await readSkillFile(resolved);
        if (parsed && !seenPaths.has(resolved)) {
          seenPaths.add(resolved);
          results.push({ filePath: resolved, parsed });
        }
      } else if (stat.isDirectory()) {
        const directSkillMd = path.join(resolved, 'SKILL.md');
        const direct = await readSkillFile(directSkillMd);
        if (direct && !seenPaths.has(directSkillMd)) {
          seenPaths.add(directSkillMd);
          results.push({ filePath: directSkillMd, parsed: direct });
        } else {
          const nested = await scanSkillsDirectory(resolved);
          for (const item of nested) {
            if (!seenPaths.has(item.filePath)) {
              seenPaths.add(item.filePath);
              results.push(item);
            }
          }
        }
      }
    } catch {
      // Ignore missing or unreadable contributed skill path
    }
  }

  return results;
}

export interface DiscoverSkillsInput {
  workspaceRoot: string;
  bot?: {
    id: string;
    slug: string;
    skillOverrides?: Record<string, boolean>;
  };
  plugins: PluginRecord[];
  includeShadowed?: boolean;
}

/**
 * Discovers Skills across all 3 layers in strict precedence order:
 *   1. Bot-local (`<root>/bots/<slug>/skills/*\/SKILL.md`)
 *   2. Workspace (`<root>/shared/skills/*\/SKILL.md`)
 *   3. Enabled Plugin skills
 * Applies `bot.skillOverrides` and annotates lower-layer duplicates with `shadowedBy`.
 */
export async function discoverSkills(input: DiscoverSkillsInput): Promise<DiscoveredSkill[]> {
  const candidates: Array<{
    name: string;
    description: string;
    path: string;
    sourceLayer: SkillSourceLayer;
    pluginId?: string;
    botId?: string;
  }> = [];

  // Layer 1 (highest precedence): Bot-local skills
  if (input.bot) {
    const botSkillsDir = path.join(input.workspaceRoot, 'bots', input.bot.slug, 'skills');
    const botFound = await scanSkillsDirectory(botSkillsDir);
    for (const item of botFound) {
      candidates.push({
        name: item.parsed.name,
        description: item.parsed.description,
        path: item.filePath,
        sourceLayer: 'bot',
        botId: input.bot.id,
      });
    }
  }

  // Layer 2: Workspace shared skills
  const workspaceSkillsDir = path.join(input.workspaceRoot, 'shared', 'skills');
  const wsFound = await scanSkillsDirectory(workspaceSkillsDir);
  for (const item of wsFound) {
    candidates.push({
      name: item.parsed.name,
      description: item.parsed.description,
      path: item.filePath,
      sourceLayer: 'workspace',
    });
  }

  // Layer 3: Enabled Plugin skills
  for (const plugin of input.plugins) {
    if (!plugin.enabled) continue;
    const pluginFound = await collectPluginSkillFiles(plugin);
    for (const item of pluginFound) {
      candidates.push({
        name: item.parsed.name,
        description: item.parsed.description,
        path: item.filePath,
        sourceLayer: 'plugin',
        pluginId: plugin.pluginId,
      });
    }
  }

  const winningLayerByName = new Map<string, 'bot' | 'workspace' | 'plugin'>();
  const discovered: DiscoveredSkill[] = [];
  const overrides = input.bot?.skillOverrides ?? {};

  for (const candidate of candidates) {
    const key = candidate.name.trim().toLowerCase();
    const existingWinner = winningLayerByName.get(key);
    let shadowedBy: 'bot' | 'workspace' | undefined;

    if (existingWinner) {
      if (existingWinner === 'bot' || existingWinner === 'workspace') {
        shadowedBy = existingWinner;
      } else {
        // Same plugin-layer duplicate: keep first plugin's skill as active
        continue;
      }
    } else {
      winningLayerByName.set(key, candidate.sourceLayer);
    }

    const overrideVal =
      overrides[candidate.name] ?? overrides[key];
    const enabled = shadowedBy ? false : overrideVal !== false;

    if (shadowedBy && !input.includeShadowed) {
      continue;
    }

    discovered.push({
      name: candidate.name,
      description: candidate.description,
      path: candidate.path,
      sourceLayer: candidate.sourceLayer,
      ...(candidate.pluginId ? { pluginId: candidate.pluginId } : {}),
      ...(candidate.botId ? { botId: candidate.botId } : {}),
      enabled,
      ...(shadowedBy ? { shadowedBy } : {}),
    });
  }

  return discovered;
}
