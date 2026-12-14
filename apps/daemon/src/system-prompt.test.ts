import {
  DEFAULT_APP_BASE_PROMPT,
  type Bot,
  type Conversation,
  type Workspace,
} from '@singularity/contracts';
import { describe, expect, it } from 'vitest';
import { composeSystemPrompt } from './system-prompt.js';

const now = new Date().toISOString();

const workspace: Workspace = {
  id: 'ws_1',
  name: 'Acme Workbench',
  rootPath: '/tmp/Singularity',
  baseSystemPrompt: DEFAULT_APP_BASE_PROMPT,
  maxAutonomousHops: 6,
  isolationGlobalEnabled: true,
  settings: {
    keepDaemonOnQuit: true,
    launchAtLogin: false,
    webhookPort: 43020,
    tunnelProvider: 'none',
    tunnelConfig: {},
  },
  initialized: true,
  createdAt: now,
  updatedAt: now,
};

const bot: Bot = {
  id: 'bot_arch',
  workspaceId: 'ws_1',
  slug: 'architect',
  name: 'Architect',
  description: 'Designs systems',
  avatar: { kind: 'emoji', value: '🏛️' },
  defaultProviderProfileId: 'prof_1',
  defaultModel: null,
  instructions: 'Always produce concise architecture diagrams.',
  overrideBasePrompt: false,
  autonomyPolicy: { mode: 'workspace_auto', rules: [] },
  isolationEnabled: true,
  mcpOverrides: {},
  skillOverrides: {},
  archivedAt: null,
  createdAt: now,
  updatedAt: now,
};

const peerBot: Bot = {
  ...bot,
  id: 'bot_coder',
  slug: 'coder',
  name: 'Coder',
  description: 'Implements TypeScript services',
};

const channel: Conversation = {
  id: 'conv_launch',
  workspaceId: 'ws_1',
  kind: 'channel',
  title: 'launch',
  topic: 'Ship Phase 2 cleanly',
  parentConversationId: null,
  parentMessageId: null,
  defaultResponderBotId: null,
  archivedAt: null,
  createdAt: now,
  updatedAt: now,
};

describe('4-layer System Prompt Composition', () => {
  it('composes all 4 layers in strict order when overrideBasePrompt is false', () => {
    const prompt = composeSystemPrompt({
      workspace,
      bot,
      conversation: channel,
      peerBots: [bot, peerBot],
    });

    const idxHarness = prompt.indexOf('## Singularity Harness');
    const idxBase = prompt.indexOf('## Workspace Base Instructions');
    const idxBot = prompt.indexOf('## Bot Instructions');
    const idxDynamic = prompt.indexOf('## Dynamic Context');

    expect(idxHarness).toBeGreaterThanOrEqual(0);
    expect(idxBase).toBeGreaterThan(idxHarness);
    expect(idxBot).toBeGreaterThan(idxBase);
    expect(idxDynamic).toBeGreaterThan(idxBot);

    expect(prompt).toContain('@architect');
    expect(prompt).toContain('/tmp/Singularity/bots/architect/private');
    expect(prompt).toContain(DEFAULT_APP_BASE_PROMPT);
    expect(prompt).toContain('Always produce concise architecture diagrams.');
    expect(prompt).toContain('Channel #launch');
    expect(prompt).toContain('Topic: Ship Phase 2 cleanly');
    expect(prompt).toContain('- @coder (Coder) — Implements TypeScript services');
  });

  it('omits Layer 2 App Base Prompt when overrideBasePrompt is true while preserving Layer 1, 3, and 4', () => {
    const prompt = composeSystemPrompt({
      workspace,
      bot: { ...bot, overrideBasePrompt: true },
      conversation: channel,
      peerBots: [bot, peerBot],
    });

    expect(prompt).toContain('## Singularity Harness');
    expect(prompt).not.toContain('## Workspace Base Instructions');
    expect(prompt).not.toContain(DEFAULT_APP_BASE_PROMPT);
    expect(prompt).toContain('## Bot Instructions');
    expect(prompt).toContain('## Dynamic Context');
  });

  it('layers Workspace & Bot AGENTS.md rules and progressive Skill summaries cleanly', () => {
    const prompt = composeSystemPrompt({
      workspace,
      bot,
      conversation: channel,
      peerBots: [bot, peerBot],
      workspaceRules: 'Always write tests before merging.',
      botRules: 'Prefer mermaid diagrams for system flows.',
      enabledSkills: [
        {
          name: 'pr-review',
          description: 'Review PRs carefully',
          path: '/tmp/Singularity/shared/skills/pr-review/SKILL.md',
        },
      ],
    });

    const idxBot = prompt.indexOf('## Bot Instructions');
    const idxWsRules = prompt.indexOf('## Workspace Rules (AGENTS.md)');
    const idxBotRules = prompt.indexOf('## Bot Rules (AGENTS.md)');
    const idxDynamic = prompt.indexOf('## Dynamic Context');

    expect(idxWsRules).toBeGreaterThan(idxBot);
    expect(idxBotRules).toBeGreaterThan(idxWsRules);
    expect(idxDynamic).toBeGreaterThan(idxBotRules);
    expect(prompt).toContain('Always write tests before merging.');
    expect(prompt).toContain('Prefer mermaid diagrams for system flows.');
    expect(prompt).toContain(
      '- pr-review: Review PRs carefully (/tmp/Singularity/shared/skills/pr-review/SKILL.md)',
    );
  });
});
