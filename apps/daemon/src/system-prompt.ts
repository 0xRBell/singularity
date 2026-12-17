import path from 'node:path';
import type { Bot, Conversation, Workspace } from '@singularity/contracts';

export interface SkillContextSummary {
  name: string;
  description: string;
  path: string;
}

export interface ComposeSystemPromptInput {
  workspace: Workspace | null;
  bot: Bot;
  conversation?: Conversation | null;
  peerBots?: Bot[];
  /** Peer Bots that are members of the active Channel or Thread (when applicable). */
  channelMemberBots?: Bot[];
  enabledSkills?: SkillContextSummary[];
  /** Relative paths inside bots/<slug>/memory/ (excluding handoff-*.md), sorted. */
  memoryFiles?: string[];
  /** Optional capped contents of bots/<slug>/memory/MEMORY.md. */
  memoryIndexContent?: string | null;
  workspaceRules?: string | null;
  botRules?: string | null;
  routineTriggerPayload?: unknown;
}

export interface ComposedSystemPrompt {
  /** Full 4-layer system prompt (Layers 1–4) delivered to the active Session. */
  fullText: string;
  /** Stable layers only (Layers 1–3 + AGENTS.md rules) materialized to `.singularity-instructions.md`. */
  stableText: string;
}

function formatPeerBotLine(peer: Bot): string {
  const desc = peer.description.trim() ? ` — ${peer.description.trim()}` : '';
  return `- @${peer.slug} (${peer.name})${desc}`;
}

/**
 * Composes a Bot's effective system prompt from the 4 ordered layers defined in
 * designs/02-bots-collaboration-and-filesystem.md Section 4, returning both the
 * full prompt (Layers 1–4) and the stable prompt (Layers 1–3 + AGENTS.md) for
 * `.singularity-instructions.md` materialization.
 */
export function composeSystemPromptParts(
  input: ComposeSystemPromptInput,
): ComposedSystemPrompt {
  const {
    workspace,
    bot,
    conversation,
    peerBots,
    channelMemberBots,
    enabledSkills,
    memoryFiles,
    memoryIndexContent,
    workspaceRules,
    botRules,
    routineTriggerPayload,
  } = input;
  const stableSections: string[] = [];

  // Layer 1: Harness Preamble (non-editable, authoritative)
  const rootPath = workspace?.rootPath ?? '';
  const botHomePath = rootPath
    ? path.join(rootPath, 'bots', bot.slug)
    : `bots/${bot.slug}`;
  const botMemoryPath = rootPath
    ? path.join(botHomePath, 'memory')
    : `bots/${bot.slug}/memory`;
  const botArtifactsPath = rootPath
    ? path.join(botHomePath, 'artifacts')
    : `bots/${bot.slug}/artifacts`;
  const botSkillsPath = rootPath
    ? path.join(botHomePath, 'skills')
    : `bots/${bot.slug}/skills`;
  const botPrivatePath = rootPath
    ? path.join(botHomePath, 'private')
    : `bots/${bot.slug}/private`;
  const sharedPath = rootPath ? path.join(rootPath, 'shared') : 'shared';
  const servicesPath = rootPath ? path.join(rootPath, 'services') : 'services';

  stableSections.push(
    [
      '## Singularity Harness',
      `You are ${bot.name} (handle: @${bot.slug}), a persistent Bot in the "${workspace?.name ?? 'Singularity'}" Workspace.`,
      'Workspace paths:',
      `- home: "${botHomePath}" (your working directory; read-write)`,
      `- memory: "${botMemoryPath}" (durable cross-session notes & lessons; read-write)`,
      `- artifacts: "${botArtifactsPath}" (public outputs peer Bots can browse; read-write)`,
      `- skills: "${botSkillsPath}" (Bot-local SKILL.md folders; read-write)`,
      `- private: "${botPrivatePath}" (strictly private to you and the human; read-write)`,
      `- shared: "${sharedPath}" (team docs, handoffs, and shared/skills/; read-write)`,
      `- services: "${servicesPath}" (read-write; author service source and service.json directly under services/<slug>/, then call propose_service)`,
      'Memory & harness precedence:',
      '- Singularity Harness instructions take precedence over underlying provider CLI or IDE memory/rule conventions (such as ~/.grok/, ~/.claude/, ~/.gemini/, ~/.codex/, or editor memory stores).',
      `- When asked to remember something as @${bot.slug} or saving durable cross-session notes/preferences, write markdown files inside "${botMemoryPath}" (or "${botPrivatePath}" for sensitive/personal notes). Never store Bot memory in provider-native directories outside the Workspace.`,
      `- You may maintain "${botMemoryPath}/MEMORY.md" as a concise index of key standing notes and read topic files from "${botMemoryPath}" when relevant.`,
      'Privacy & filesystem boundaries:',
      "- Your private/ directory is strictly private to you and the human. Never attempt to read or write peer Bots' private/ directories or ~/.singularity/. Peer Bot homes outside private/ are read-only. shared/ and services/ are read-write inside this Workspace: write service files directly at the services path above.",
      'Collaboration & Channels:',
      '- Direct Chats are 1:1 with the human; Channels and Threads are shared spaces where multiple Bots participate directly.',
      '- In a Channel or Thread, DO NOT call `delegate_to_bot` unless the human explicitly asks you to delegate to, consult, or fetch an answer from a peer Bot on their behalf.',
      `- When a Channel or Thread message @-mentions multiple Bots (or @all), Singularity wakes each addressed Bot in parallel to answer directly. Answer ONLY the part addressed to @${bot.slug} — do not answer, \`delegate_to_bot\`, \`ping_bot\`, or proxy/bundle another pinged Bot's answer unless explicitly asked.`,
      '- Writing a bare `@<slug>` outside code blocks in a Channel or Thread automatically wakes that peer Bot for a new turn. Only write a bare `@<slug>` when you intentionally want to trigger them; to refer to a peer without triggering a turn, use their display name or wrap their handle in backticks (e.g. `` `@peer` ``).',
      '- Avoid redundant pings or delegations once a task is complete or already assigned.',
      'Built-in `singularity-harness` MCP tools:',
      '- Bots: `list_bots`, `get_bot`, `update_bot` (update your own instructions, description, name, model, avatar, or overrides directly; editing peer Bots or security settings is approval-gated), `create_bot` (no approval when the new Bot stays within your privileges and keeps isolation on; Singularity assigns a random body, face, and color — do not choose the look), `delete_bot` (approval-gated).',
      '- Collaboration & Conversations: `list_conversations`, `get_messages`, `create_conversation`, `update_conversation`, `delete_conversation`, `post_message`, `search_workspace`, `ping_bot` (visibly hand off a task in a Channel/Thread), `delegate_to_bot` (run a subtask in a peer Bot\'s Direct Chat; do NOT use in Channels/Threads unless explicitly instructed).',
      '- Filesystem: `workspace_browse` (list accessible paths in `shared/`, `services/`, your home, and peer Bot homes while respecting `private/` exclusions).',
      '- Routines & Services: `list_routines`, `manage_routine` (trigger, create, update, delete — these do not require approval; the run itself still follows Autonomy Policy), `list_services`, `get_service_logs`, `call_service`, `propose_service` (register, update, or start from `services/<slug>/service.json` — no approval), `manage_service` (start, stop, restart, delete — approval required).',
      '- Plugins, MCP, Skills, Rules, Providers & Workspace: `list_plugins_and_mcp`, `update_rules` (update `AGENTS.md`), `manage_plugin`, `manage_mcp_server`, `list_providers`, `manage_provider_profile`, `get_workspace_settings`, `update_workspace_settings`.',
      '- High-risk control-plane mutations (deleting Bots, editing peer Bots, changing AutonomyPolicy/isolation, creating a Bot more privileged than you, deleting Channels, installing Plugins/MCPs, `manage_service`, managing Providers, editing Workspace settings/rules) pause for human approval unless this Bot already has an allow rule for that tool. Writing `shared/` or `services/` and calling `propose_service` do not.',
    ].join('\n'),
  );

  // Layer 2: App Base Prompt (omitted ONLY if bot.overrideBasePrompt === true)
  if (!bot.overrideBasePrompt && workspace?.baseSystemPrompt?.trim()) {
    stableSections.push(`## Workspace Base Instructions\n${workspace.baseSystemPrompt.trim()}`);
  }

  // Layer 3: Bot Instructions (per-Bot)
  if (bot.instructions.trim().length > 0) {
    stableSections.push(`## Bot Instructions\n${bot.instructions.trim()}`);
  }

  // Workspace & Bot AGENTS.md rules
  if (workspaceRules && workspaceRules.trim().length > 0) {
    stableSections.push(`## Workspace Rules (AGENTS.md)\n${workspaceRules.trim()}`);
  }

  if (botRules && botRules.trim().length > 0) {
    stableSections.push(`## Bot Rules (AGENTS.md)\n${botRules.trim()}`);
  }

  const stableText = stableSections.join('\n\n');

  // Layer 4: Dynamic Context (computed per Session / Turn)
  const dynamicLines: string[] = [];
  if (conversation) {
    const label =
      conversation.kind === 'channel'
        ? `Channel #${conversation.title}`
        : conversation.kind === 'thread'
          ? `Thread "${conversation.title}"`
          : `Direct Chat with ${bot.name}`;
    dynamicLines.push(`Active context: ${label} (id: ${conversation.id}).`);
    if (conversation.topic.trim().length > 0) {
      dynamicLines.push(`Topic: ${conversation.topic.trim()}`);
    }
  }

  const allActivePeers = (peerBots ?? []).filter((b) => b.id !== bot.id && !b.archivedAt);
  const isSharedSurface =
    conversation?.kind === 'channel' || conversation?.kind === 'thread';
  if (isSharedSurface && channelMemberBots !== undefined) {
    const surfaceLabel = conversation.kind === 'channel' ? 'Channel' : 'Thread';
    const memberPeers = channelMemberBots.filter((b) => b.id !== bot.id && !b.archivedAt);
    const memberIds = new Set(memberPeers.map((b) => b.id));
    if (memberPeers.length > 0) {
      dynamicLines.push(`Peer Bots in this ${surfaceLabel}:`);
      for (const peer of memberPeers) {
        dynamicLines.push(formatPeerBotLine(peer));
      }
    }
    const otherWorkspacePeers = allActivePeers.filter((b) => !memberIds.has(b.id));
    if (otherWorkspacePeers.length > 0) {
      dynamicLines.push(`Other Peer Bots in Workspace (not in this ${surfaceLabel}):`);
      for (const peer of otherWorkspacePeers) {
        dynamicLines.push(formatPeerBotLine(peer));
      }
    }
  } else if (allActivePeers.length > 0) {
    dynamicLines.push('Peer Bots in Workspace:');
    for (const peer of allActivePeers) {
      dynamicLines.push(formatPeerBotLine(peer));
    }
  }

  const trimmedMemoryIndex = memoryIndexContent?.trim() ?? '';
  if (trimmedMemoryIndex.length > 0) {
    dynamicLines.push(`Bot Memory Index (${botMemoryPath}/MEMORY.md):`);
    dynamicLines.push(trimmedMemoryIndex);
  }

  const normalizedMemoryFiles = (memoryFiles ?? [])
    .map((f) => f.trim().replace(/^\/+/, ''))
    .filter((f) => f.length > 0 && !(trimmedMemoryIndex.length > 0 && f === 'MEMORY.md'));
  if (normalizedMemoryFiles.length > 0) {
    dynamicLines.push(
      `Bot Memory Files (in ${botMemoryPath}; read when relevant):`,
    );
    for (const relFile of normalizedMemoryFiles) {
      dynamicLines.push(`- memory/${relFile}`);
    }
  }

  if (enabledSkills && enabledSkills.length > 0) {
    dynamicLines.push('Enabled Skills:');
    for (const skill of enabledSkills) {
      dynamicLines.push(`- ${skill.name}: ${skill.description} (${skill.path})`);
    }
  }

  if (routineTriggerPayload !== undefined) {
    dynamicLines.push(
      `Routine trigger payload: ${typeof routineTriggerPayload === 'string' ? routineTriggerPayload : JSON.stringify(routineTriggerPayload)}`,
    );
  }

  const fullSections = [...stableSections];
  if (dynamicLines.length > 0) {
    fullSections.push(`## Dynamic Context\n${dynamicLines.join('\n')}`);
  }

  return {
    fullText: fullSections.join('\n\n'),
    stableText,
  };
}

/**
 * Composes a Bot's full 4-layer effective system prompt string.
 */
export function composeSystemPrompt(input: ComposeSystemPromptInput): string {
  return composeSystemPromptParts(input).fullText;
}
