import type { Bot, DiscoveredSkill } from '@singularity/contracts';
import { describe, expect, it } from 'vitest';
import {
  appendComposerTrigger,
  buildMentionCandidates,
  filterSkillCandidates,
  toComposerSkillCandidates,
} from './composer';

const skills: DiscoveredSkill[] = [
  {
    name: 'pr-review',
    description: 'Review PRs carefully',
    path: '/skills/pr-review/SKILL.md',
    sourceLayer: 'workspace',
    enabled: true,
  },
  {
    name: 'bot-only',
    description: 'Private bot skill',
    path: '/bots/helper/skills/bot-only/SKILL.md',
    sourceLayer: 'bot',
    enabled: true,
  },
  {
    name: 'disabled-skill',
    description: 'Turned off',
    path: '/skills/disabled-skill/SKILL.md',
    sourceLayer: 'plugin',
    enabled: false,
  },
  {
    name: 'shadowed-skill',
    description: 'Hidden by a higher layer',
    path: '/skills/shadowed-skill/SKILL.md',
    sourceLayer: 'plugin',
    enabled: true,
    shadowedBy: 'workspace',
  },
];

const bot: Bot = {
  id: 'bot_1',
  workspaceId: 'ws_1',
  slug: 'helper',
  name: 'Helper',
  description: 'Helps',
  avatar: { kind: 'emoji', value: '🤖' },
  defaultProviderProfileId: 'prof_1',
  defaultModel: null,
  instructions: '',
  overrideBasePrompt: false,
  autonomyPolicy: { mode: 'workspace_auto', rules: [] },
  isolationEnabled: true,
  mcpOverrides: {},
  skillOverrides: { 'pr-review': false },
  archivedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

describe('toComposerSkillCandidates', () => {
  it('keeps enabled unshadowed Skills and drops disabled or shadowed ones', () => {
    expect(toComposerSkillCandidates(skills).map((skill) => skill.name)).toEqual([
      'pr-review',
      'bot-only',
    ]);
  });

  it('applies Bot skillOverrides when a Bot is provided', () => {
    expect(toComposerSkillCandidates(skills, bot).map((skill) => skill.name)).toEqual(['bot-only']);
  });
});

describe('filterSkillCandidates', () => {
  const candidates = toComposerSkillCandidates(skills);

  it('matches name or description and respects the result limit', () => {
    expect(filterSkillCandidates(candidates, 'pr-rev').map((skill) => skill.name)).toEqual([
      'pr-review',
    ]);
    expect(filterSkillCandidates(candidates, 'private').map((skill) => skill.name)).toEqual([
      'bot-only',
    ]);
    expect(filterSkillCandidates(candidates, '', 1)).toHaveLength(1);
  });
});

describe('buildMentionCandidates', () => {
  const bots = [
    { id: 'bot_1', slug: 'helper', name: 'Helper', description: 'Helps' },
    { id: 'bot_2', slug: 'coder', name: 'Coder', description: 'Writes code' },
  ];

  it('filters Bots by slug or name and can prepend @all', () => {
    expect(
      buildMentionCandidates({ query: '', bots, allowAll: true }).map((item) => item.handle),
    ).toEqual(['all', 'helper', 'coder']);
    expect(buildMentionCandidates({ query: 'cod', bots }).map((item) => item.handle)).toEqual([
      'coder',
    ]);
  });

  it('honors the candidate limit after including @all', () => {
    expect(
      buildMentionCandidates({ query: '', bots, allowAll: true, limit: 2 }).map(
        (item) => item.handle,
      ),
    ).toEqual(['all', 'helper']);
  });
});

describe('appendComposerTrigger', () => {
  it('inserts a leading space unless the composer is empty or already ends in whitespace', () => {
    expect(appendComposerTrigger('', '/')).toEqual({ text: '/', cursorPos: 1 });
    expect(appendComposerTrigger('hello', '@')).toEqual({ text: 'hello @', cursorPos: 7 });
    expect(appendComposerTrigger('hello ', '/')).toEqual({ text: 'hello /', cursorPos: 7 });
  });
});
