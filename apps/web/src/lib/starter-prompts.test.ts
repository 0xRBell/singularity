import { describe, expect, it } from 'vitest';
import { buildStarterPrompts } from './starter-prompts';

describe('buildStarterPrompts', () => {
  it('returns 3 contextual starters for a Direct Chat without skills', () => {
    const prompts = buildStarterPrompts({
      isChannel: false,
      bot: { name: 'Builder', slug: 'builder' },
    });
    expect(prompts).toHaveLength(3);
    expect(prompts[0]?.label).toContain('Builder');
    expect(prompts[1]?.prompt).toContain('shared/');
  });

  it('prioritizes an enabled Skill as the first Direct Chat starter', () => {
    const prompts = buildStarterPrompts({
      isChannel: false,
      bot: { name: 'Architect', slug: 'architect' },
      skills: [{ name: 'daily-brief', description: 'Summarize morning updates' }],
    });
    expect(prompts).toHaveLength(3);
    expect(prompts[0]?.prompt).toBe('/daily-brief ');
    expect(prompts[0]?.label).toContain('/daily-brief');
  });

  it('returns Channel starters referencing @all and the first member Bot', () => {
    const prompts = buildStarterPrompts({
      isChannel: true,
      channelTitle: 'launch',
      memberBots: [{ slug: 'researcher', name: 'Researcher' }],
    });
    expect(prompts).toHaveLength(3);
    expect(prompts[0]?.prompt).toContain('@all');
    expect(prompts[0]?.label).toContain('#launch');
    expect(prompts[1]?.prompt).toContain('@researcher');
  });

  it('returns an empty list for an empty Channel with no member Bots', () => {
    const prompts = buildStarterPrompts({
      isChannel: true,
      channelTitle: 'empty',
      memberBots: [],
    });
    expect(prompts).toEqual([]);
  });
});
