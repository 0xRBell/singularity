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
  enabledSkills?: SkillContextSummary[];
  workspaceRules?: string | null;
  botRules?: string | null;
  routineTriggerPayload?: unknown;
}

/**
 * Composes a Bot's effective system prompt from the 4 ordered layers defined in
 * designs/02-bots-collaboration-and-filesystem.md Section 4:
 *   Layer 1: Harness Preamble (non-editable, minimal)
 *   Layer 2: App Base Prompt (user-editable; omitted ONLY if bot.overrideBasePrompt === true)
 *   Layer 3: Bot Instructions (per-Bot, appended)
 *   Layer 4: Dynamic Context (computed per Session / Turn, including AGENTS.md rules & progressive Skills)
 */
export function composeSystemPrompt(input: ComposeSystemPromptInput): string {
  const {
    workspace,
    bot,
    conversation,
    peerBots,
    enabledSkills,
    workspaceRules,
    botRules,
    routineTriggerPayload,
  } = input;
  const sections: string[] = [];

  // Layer 1: Harness Preamble (non-editable, minimal)
  const rootPath = workspace?.rootPath ?? '';
  const botHomePath = rootPath
    ? path.join(rootPath, 'bots', bot.slug)
    : `bots/${bot.slug}`;
  const botPrivatePath = rootPath
    ? path.join(botHomePath, 'private')
    : `bots/${bot.slug}/private`;
  const sharedPath = rootPath ? path.join(rootPath, 'shared') : 'shared';

  sections.push(
    [
      '## Singularity Harness',
      `You are ${bot.name} (handle: @${bot.slug}), a persistent Bot in the "${workspace?.name ?? 'Singularity'}" Workspace.`,
      `Workspace paths: home="${botHomePath}", private="${botPrivatePath}", shared="${sharedPath}".`,
      'Privacy & filesystem boundaries: your private/ directory is strictly private to you and the human. Never attempt to read or write peer Bots\' private/ directories or ~/.singularity/. Peer Bot homes outside private/ are read-only; shared/ is read-write for collaboration.',
      'Collaboration conventions: in Channels or Threads you can mention peer Bots with @<slug> (outside code blocks) or use the singularity-harness MCP tools (list_bots, ping_bot, delegate_to_bot, workspace_browse). Avoid redundant pings when a task is complete.',
    ].join('\n'),
  );

  // Layer 2: App Base Prompt (omitted ONLY if bot.overrideBasePrompt === true)
  if (!bot.overrideBasePrompt && workspace?.baseSystemPrompt?.trim()) {
    sections.push(`## Workspace Base Instructions\n${workspace.baseSystemPrompt.trim()}`);
  }

  // Layer 3: Bot Instructions (per-Bot)
  if (bot.instructions.trim().length > 0) {
    sections.push(`## Bot Instructions\n${bot.instructions.trim()}`);
  }

  // Workspace & Bot AGENTS.md rules
  if (workspaceRules && workspaceRules.trim().length > 0) {
    sections.push(`## Workspace Rules (AGENTS.md)\n${workspaceRules.trim()}`);
  }

  if (botRules && botRules.trim().length > 0) {
    sections.push(`## Bot Rules (AGENTS.md)\n${botRules.trim()}`);
  }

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

  const peers = (peerBots ?? []).filter((b) => b.id !== bot.id && !b.archivedAt);
  if (peers.length > 0) {
    dynamicLines.push('Peer Bots in Workspace:');
    for (const peer of peers) {
      const desc = peer.description.trim() ? ` — ${peer.description.trim()}` : '';
      dynamicLines.push(`- @${peer.slug} (${peer.name})${desc}`);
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

  if (dynamicLines.length > 0) {
    sections.push(`## Dynamic Context\n${dynamicLines.join('\n')}`);
  }

  return sections.join('\n\n');
}
