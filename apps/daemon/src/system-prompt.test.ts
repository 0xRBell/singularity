import {
  DEFAULT_APP_BASE_PROMPT,
  type Bot,
  type Conversation,
  type Workspace,
} from '@singularity/contracts';
import { describe, expect, it } from 'vitest';
import {
  composeSystemPrompt,
  composeSystemPromptParts,
  PROVIDER_MEMORY_DENY_RULE,
} from './system-prompt.js';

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
    userAgentsEnabled: true,
    codeSpawnPause: 8,
    botAutonomousCycleLimit: 6,
    autoVacuumMergedPullRequests: true,
    agentIdleVacuumHours: 24,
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

    const idxSkills = prompt.indexOf('## Skills');
    const idxRoutines = prompt.indexOf('## Routines');
    const idxServices = prompt.indexOf('## Services');
    const idxHarness = prompt.indexOf('## Singularity Harness');
    const idxBase = prompt.indexOf('## Workspace Base Instructions');
    const idxBot = prompt.indexOf('## Bot Instructions');
    const idxDynamic = prompt.indexOf('## Dynamic Context');

    expect(idxSkills).toBe(0);
    expect(idxRoutines).toBeGreaterThan(idxSkills);
    expect(idxServices).toBeGreaterThan(idxRoutines);
    expect(idxHarness).toBeGreaterThan(idxServices);
    expect(idxBase).toBeGreaterThan(idxHarness);
    expect(idxBot).toBeGreaterThan(idxBase);
    expect(idxDynamic).toBeGreaterThan(idxBot);

    expect(prompt).toContain('read that SKILL.md completely before acting');
    expect(prompt).toContain('`/skill-name` means apply that skill');
    expect(prompt).toContain('Your handle is @architect');
    expect(prompt).not.toContain('You are Architect');
    expect(prompt).toContain('@architect');
    expect(prompt).toContain('/tmp/Singularity/bots/architect/memory');
    expect(prompt).toContain('/tmp/Singularity/bots/architect/artifacts');
    expect(prompt).toContain('/tmp/Singularity/bots/architect/skills');
    expect(prompt).toContain('/tmp/Singularity/bots/architect/private');
    expect(prompt).toContain('/tmp/Singularity/shared');
    expect(prompt).toContain('/tmp/Singularity/services');
    expect(prompt).toContain(
      'services: "/tmp/Singularity/services" (read-write; service source and service.json live under services/<slug>/)',
    );
    expect(prompt).toContain('`wake: false` skips the Bot');
    expect(prompt).toContain('Do not shell out to a guessed port');
    expect(prompt).not.toContain('Built-in `singularity-harness` MCP tools');
    expect(prompt).toContain('Read-only User Layer (`~/.agents/`) Skills and Rules are supported');
    expect(prompt).toContain('Singularity Harness instructions take precedence');
    expect(prompt).toContain('~/.grok/');
    expect(prompt).toContain(PROVIDER_MEMORY_DENY_RULE);
    expect(prompt).toContain(
      'Bot durable notes and preferences go in the Bot memory or private path, not in provider memory stores (~/.grok/, ~/.gemini/, ~/.claude/, ~/.codex/).',
    );
    expect(prompt).toContain(
      'Code Session durable notes go in the mounted worktree or workspace shared scratch already granted to that session.',
    );
    expect(prompt).toContain(
      'Provider runtime directories remain available for provider-managed state, plans, and temporary files.',
    );
    expect(prompt).toContain('DO NOT call `delegate_to_bot`');
    expect(prompt).toContain(
      'Read and write Workspace files with `read_text_file` and `write_text_file`',
    );
    expect(prompt).toContain('wrap their handle in backticks');
    expect(prompt).toContain('call_service');
    expect(prompt).toContain('propose_service');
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
    expect(prompt.indexOf('## Skills')).toBeLessThan(prompt.indexOf('Enabled Skills'));
  });

  it('shares an identical leading Skills prefix across Bots while keeping skill indexes out of stableText', () => {
    const coder = composeSystemPromptParts({
      workspace,
      bot: peerBot,
      conversation: channel,
      enabledSkills: [
        {
          name: 'ship-it',
          description: 'Ship the change',
          path: '/tmp/Singularity/bots/coder/skills/ship-it/SKILL.md',
        },
      ],
    });
    const architect = composeSystemPromptParts({
      workspace,
      bot,
      conversation: channel,
      enabledSkills: [
        {
          name: 'pr-review',
          description: 'Review PRs carefully',
          path: '/tmp/Singularity/shared/skills/pr-review/SKILL.md',
        },
      ],
    });

    const coderSkillEnd = coder.fullText.indexOf('\n## Singularity Harness');
    const architectSkillEnd = architect.fullText.indexOf('\n## Singularity Harness');
    expect(coderSkillEnd).toBeGreaterThan(0);
    expect(coder.fullText.slice(0, coderSkillEnd)).toBe(
      architect.fullText.slice(0, architectSkillEnd),
    );
    expect(coder.fullText.slice(0, coderSkillEnd)).toContain('## Routines');
    expect(coder.fullText.slice(0, coderSkillEnd)).toContain('## Services');
    expect(coder.fullText.slice(0, coderSkillEnd)).toContain(PROVIDER_MEMORY_DENY_RULE);
    expect(coder.fullText.slice(0, coderSkillEnd)).not.toContain('@coder');
    expect(coder.stableText).toContain('## Skills');
    expect(coder.stableText).toContain(PROVIDER_MEMORY_DENY_RULE);
    expect(coder.stableText).not.toContain('ship-it');
    expect(architect.stableText).not.toContain('pr-review');
  });

  it('separates stableText (Layers 1–3) from fullText and includes Channel roster + Bot memory index in Dynamic Context', () => {
    const externalBot: Bot = {
      ...bot,
      id: 'bot_ops',
      slug: 'ops',
      name: 'Ops',
      description: 'Runs deployments',
    };

    const parts = composeSystemPromptParts({
      workspace,
      bot,
      conversation: channel,
      peerBots: [bot, peerBot, externalBot],
      channelMemberBots: [bot, peerBot],
      memoryIndexContent: '- Always check tests before replying.',
      memoryFiles: ['MEMORY.md', 'channel-multi-bot-pings.md', 'topics/dns.md'],
      workspaceRules: 'Workspace AGENTS rule.',
      botRules: 'Bot AGENTS rule.',
    });

    // stableText keeps Layers 1–3 + AGENTS.md rules, omitting per-conversation Dynamic Context
    expect(parts.stableText).toContain('## Singularity Harness');
    expect(parts.stableText).toContain('## Workspace Base Instructions');
    expect(parts.stableText).toContain('## Bot Instructions');
    expect(parts.stableText).toContain('Workspace AGENTS rule.');
    expect(parts.stableText).toContain('Bot AGENTS rule.');
    expect(parts.stableText).not.toContain('## Dynamic Context');
    expect(parts.stableText).not.toContain('Channel #launch');

    // fullText separates Channel members from other Workspace peers
    expect(parts.fullText).toContain('Peer Bots in this Channel:');
    expect(parts.fullText).toContain('- @coder (Coder) — Implements TypeScript services');
    expect(parts.fullText).toContain('Other Peer Bots in Workspace (not in this Channel):');
    expect(parts.fullText).toContain('- @ops (Ops) — Runs deployments');

    // fullText inlines MEMORY.md and lists additional memory files without duplicating MEMORY.md
    expect(parts.fullText).toContain(
      'Bot Memory Index (/tmp/Singularity/bots/architect/memory/MEMORY.md):',
    );
    expect(parts.fullText).toContain('- Always check tests before replying.');
    expect(parts.fullText).toContain('- memory/channel-multi-bot-pings.md');
    expect(parts.fullText).toContain('- memory/topics/dns.md');
    expect(parts.fullText).not.toContain('- memory/MEMORY.md');
  });

  it('orders User Rules (AGENTS.md) before Workspace Rules (AGENTS.md) and after Bot Instructions without overriding Layer 1', () => {
    const parts = composeSystemPromptParts({
      workspace,
      bot,
      conversation: channel,
      userRules: 'User Layer global rule.',
      workspaceRules: 'Workspace AGENTS rule.',
      botRules: 'Bot AGENTS rule.',
    });

    const idxHarness = parts.fullText.indexOf('## Singularity Harness');
    const idxBase = parts.fullText.indexOf('## Workspace Base Instructions');
    const idxBot = parts.fullText.indexOf('## Bot Instructions');
    const idxUserRules = parts.fullText.indexOf('## User Rules (AGENTS.md)');
    const idxWsRules = parts.fullText.indexOf('## Workspace Rules (AGENTS.md)');
    const idxBotRules = parts.fullText.indexOf('## Bot Rules (AGENTS.md)');

    expect(idxHarness).toBeGreaterThanOrEqual(0);
    expect(idxBase).toBeGreaterThan(idxHarness);
    expect(idxBot).toBeGreaterThan(idxBase);
    expect(idxUserRules).toBeGreaterThan(idxBot);
    expect(idxWsRules).toBeGreaterThan(idxUserRules);
    expect(idxBotRules).toBeGreaterThan(idxWsRules);

    expect(parts.stableText).toContain('## User Rules (AGENTS.md)\nUser Layer global rule.');
    expect(parts.fullText).toContain(
      'Read-only User Layer (`~/.agents/`) Skills and Rules are supported',
    );
    expect(parts.fullText).toContain(PROVIDER_MEMORY_DENY_RULE);
  });

  it('includes the shared provider-memory deny rule in Bot harness prompts', () => {
    const prompt = composeSystemPrompt({
      workspace,
      bot,
      conversation: channel,
    });

    expect(prompt).toContain(PROVIDER_MEMORY_DENY_RULE);
    expect(prompt).toContain(
      'Bot durable notes and preferences go in the Bot memory or private path, not in provider memory stores (~/.grok/, ~/.gemini/, ~/.claude/, ~/.codex/).',
    );
    expect(prompt).toContain(
      'Code Session durable notes go in the mounted worktree or workspace shared scratch already granted to that session.',
    );
    expect(prompt).toContain(
      'Provider runtime directories remain available for provider-managed state, plans, and temporary files.',
    );
    expect(prompt).toContain('Read-only User Layer (`~/.agents/`) Skills and Rules are supported');
  });

  it('includes compact Provider Profiles in Dynamic Context without leaking them into stableText', () => {
    const parts = composeSystemPromptParts({
      workspace,
      bot,
      conversation: channel,
      providerProfiles: [
        {
          id: 'prof_claude',
          name: 'Claude Code',
          driverId: 'claude-acp',
          defaultModel: 'claude-sonnet-4-6',
          childDefaultModel: 'claude-haiku-4-5',
          models: ['claude-sonnet-4-6', 'claude-opus-4-6', 'claude-haiku-4-5'],
          reasoningLevels: ['low', 'medium', 'high'],
        },
      ],
    });

    expect(parts.stableText).toContain('## Agent Management');
    expect(parts.stableText).toContain(
      'Always delegate all coding work to task-scoped Agents via `launch_code_session`',
    );
    expect(parts.stableText).toContain(
      'standalone/non-repo coding such as HTML docs, scripts, stylesheets, or prototypes',
    );
    expect(parts.stableText).toContain('main thread stays responsive and unblocked');
    expect(parts.stableText).toContain(
      'reply concisely and wait for auto-wake rather than doing the coding inline',
    );
    expect(parts.stableText).toContain(
      'Do NOT call `archive_code_session` while an Agent has an open Pull Request',
    );
    expect(parts.stableText).not.toContain('prof_claude');
    expect(parts.fullText).toContain('Available Provider Profiles');
    expect(parts.fullText).toContain(
      'Claude Code (id: prof_claude; driver: claude-acp; defaultModel: claude-sonnet-4-6; childDefaultModel: claude-haiku-4-5; models: [claude-sonnet-4-6, claude-opus-4-6, claude-haiku-4-5]; efforts: [low, medium, high])',
    );
  });

  it('includes overwrite-in-place memory hygiene guidance, Warm search tools, and renders memoryBudgetPressure only in Dynamic Context', () => {
    const withPressure = composeSystemPromptParts({
      workspace,
      bot,
      conversation: channel,
      memoryIndexContent: '- Prefer concise TypeScript examples.',
      memoryFiles: ['MEMORY.md', 'topics/architecture.md'],
      memoryBudgetPressure:
        'MEMORY.md is at 5,100 / 6,000 chars (85%). Consolidate or archive stale entries.',
    });

    // Layer 1 memory hygiene & Warm retrieval tools
    expect(withPressure.stableText).toContain('Overwrite-in-place rule');
    expect(withPressure.stableText).toContain('update stale lines in place');
    expect(withPressure.stableText).toContain('/tmp/Singularity/bots/architect/memory/archive/');
    expect(withPressure.stableText).toContain('capped at 6,000 chars');
    expect(withPressure.stableText).toContain(
      'Semantic, Procedural, Working Priorities, Topic Index',
    );
    expect(withPressure.stableText).toContain('Cognitive memory types');
    expect(withPressure.stableText).toContain('Semantic Memory');
    expect(withPressure.stableText).toContain('Procedural Memory');
    expect(withPressure.stableText).toContain('Episodic Memory');
    expect(withPressure.stableText).toContain('Working Memory');
    expect(withPressure.stableText).toContain('Salience gate');
    expect(withPressure.stableText).toContain(
      'Do NOT store chat summaries, Pull Request changelogs, CSS tokens, stale status snapshots, or raw transcripts',
    );
    expect(withPressure.stableText).toContain('semantic/<topic>.md');
    expect(withPressure.stableText).toContain('procedural/<topic>.md');
    expect(withPressure.stableText).toContain('episodic/YYYY-MM-DD-<slug>.md');
    expect(withPressure.stableText).toContain('`search_memory`');
    expect(withPressure.stableText).toContain('`search_conversations`');

    // Budget pressure notice appears in Layer 4 right after memory files, not in stableText
    expect(withPressure.stableText).not.toContain('Memory budget notice:');
    expect(withPressure.fullText).toContain(
      'Memory budget notice: MEMORY.md is at 5,100 / 6,000 chars (85%). Consolidate or archive stale entries.',
    );
    expect(withPressure.fullText.indexOf('Memory budget notice:')).toBeGreaterThan(
      withPressure.fullText.indexOf('- memory/topics/architecture.md'),
    );

    // Omitted when memoryBudgetPressure is null/undefined/whitespace
    const withoutPressure = composeSystemPromptParts({
      workspace,
      bot,
      conversation: channel,
      memoryBudgetPressure: '   ',
    });
    expect(withoutPressure.fullText).not.toContain('Memory budget notice:');
  });
});
