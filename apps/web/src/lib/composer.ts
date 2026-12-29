import type { Bot, DiscoveredSkill, SkillSourceLayer } from '@singularity/contracts';
import type { ComposerBotRef } from './mentions';
import { isSkillEnabledForBot } from './plugins-helpers';

export interface ComposerSkillCandidate {
  name: string;
  description: string;
  sourceLayer: SkillSourceLayer;
  pluginId?: string;
}

export interface ComposerMentionCandidate {
  handle: string;
  label: string;
  description: string;
  avatar?: Bot['avatar'];
  seed?: string;
  isAll?: boolean;
}

/**
 * Enabled, unshadowed Skills for composer autocomplete and token highlighting.
 * Pass a Bot to apply that Bot's skillOverrides; omit it for Code Session catalogs.
 */
export function toComposerSkillCandidates(
  skills: readonly DiscoveredSkill[],
  bot?: Bot | null,
): ComposerSkillCandidate[] {
  const list: ComposerSkillCandidate[] = [];
  for (const skill of skills) {
    if (skill.shadowedBy || !skill.enabled) continue;
    if (bot && !isSkillEnabledForBot(skill.name, bot)) continue;
    list.push({
      name: skill.name,
      description: skill.description,
      sourceLayer: skill.sourceLayer,
      pluginId: skill.pluginId,
    });
  }
  return list;
}

export function filterSkillCandidates(
  skills: readonly ComposerSkillCandidate[],
  query: string,
  limit = 8,
): ComposerSkillCandidate[] {
  const q = query.trim().toLowerCase();
  return skills
    .filter(
      (skill) =>
        !q ||
        skill.name.toLowerCase().includes(q) ||
        skill.description.toLowerCase().includes(q),
    )
    .slice(0, limit);
}

export function buildMentionCandidates(params: {
  query: string;
  bots: readonly ComposerBotRef[];
  allowAll?: boolean;
  allLabel?: string;
  allDescription?: string;
  limit?: number;
}): ComposerMentionCandidate[] {
  const q = params.query.trim().toLowerCase();
  const limit = params.limit ?? 8;
  const list: ComposerMentionCandidate[] = [];

  if (params.allowAll && 'all'.startsWith(q)) {
    list.push({
      handle: 'all',
      label: params.allLabel ?? 'All Bots',
      description: params.allDescription ?? 'Wake all Bots',
      isAll: true,
    });
  }

  for (const bot of params.bots) {
    if (!q || bot.slug.toLowerCase().includes(q) || bot.name.toLowerCase().includes(q)) {
      list.push({
        handle: bot.slug,
        label: bot.name,
        description: bot.description || `@${bot.slug}`,
        ...(bot.avatar ? { avatar: bot.avatar } : {}),
        seed: bot.id,
      });
    }
  }

  return list.slice(0, limit);
}

/** Appends `@` or `/` to the composer, inserting a leading space when needed. */
export function appendComposerTrigger(
  text: string,
  token: '@' | '/',
): { text: string; cursorPos: number } {
  const needsSpace = text.length > 0 && !/\s$/.test(text);
  const nextText = `${text}${needsSpace ? ' ' : ''}${token}`;
  return { text: nextText, cursorPos: nextText.length };
}
