import path from 'node:path';
import type { Bot, Conversation, Workspace } from '@singularity/contracts';

export interface SkillContextSummary {
  name: string;
  description: string;
  path: string;
}

export interface ProjectContextSummary {
  id: string;
  name: string;
  rootPath: string;
  defaultBranch: string;
}

export interface ProviderProfileContextSummary {
  id: string;
  name: string;
  driverId: string;
  defaultModel: string | null;
  childDefaultModel?: string | null;
  defaultReasoningLevel?: string | null;
  childDefaultReasoningLevel?: string | null;
  models: string[];
  reasoningLevels?: string[];
}

export interface ComposeSystemPromptInput {
  workspace: Workspace | null;
  bot: Bot;
  conversation?: Conversation | null;
  peerBots?: Bot[];
  /** Peer Bots that are members of the active Channel or Thread (when applicable). */
  channelMemberBots?: Bot[];
  enabledSkills?: SkillContextSummary[];
  /** Registered Projects in the Workspace (readable read-only by Bots). */
  registeredProjects?: ProjectContextSummary[];
  /** Configured Provider Profiles in the Workspace (for dispatching Agents with valid model IDs). */
  providerProfiles?: ProviderProfileContextSummary[];
  /** Relative paths inside bots/<slug>/memory/ (excluding handoff-*.md), sorted. */
  memoryFiles?: string[];
  /** Optional capped contents of bots/<slug>/memory/MEMORY.md. */
  memoryIndexContent?: string | null;
  /** Optional concise notice shown when MEMORY.md or active topic files approach budget limits. */
  memoryBudgetPressure?: string | null;
  userRules?: string | null;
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
 * Identical for every Bot. These lead the prompt so provider prefix caches can
 * reuse them across Bots; per-Bot skill indexes stay in Dynamic Context.
 */
const SKILL_USAGE_SECTION = [
  '## Skills',
  'Skills are reusable procedures stored as SKILL.md files. Apply a skill by reading its file and following it.',
  '- Dynamic Context lists each enabled skill as `- name: description (absolute path to SKILL.md)`.',
  '- When a user message contains `/skill-name`, or the task matches a listed description, read that SKILL.md completely before acting and follow it. Read companion `references/`, `scripts/`, or `assets/` only when the skill tells you to.',
  '- Do not read every skill up front. Choose from the description, then open the matching path.',
  '- `/skill-name` means apply that skill. It is not a shell command.',
].join('\n');

const ROUTINE_USAGE_SECTION = [
  '## Routines',
  'Use a Routine for recurring or event-driven work. `manage_routine` creates, updates, deletes, and triggers one, and does not ask for approval. When that Routine later wakes a Bot, the run still follows Autonomy Policy.',
  '- Put a deterministic preCheck in front of a Bot target when most runs should spend no model turn. The script reads the trigger JSON on stdin and prints `{ "wake": true, "payload": {} }` or `{ "wake": false }` to stdout. `wake: false` skips the Bot.',
  '- A Bot target needs `botId` (from `list_bots`), a destination (`channel`, `direct_chat`, or `run_log`), and a `promptTemplate`. A Service target needs `serviceId`, `endpoint`, and a method (`POST` or `GET`).',
  '- When a Routine wakes you, Dynamic Context includes the Routine trigger payload.',
].join('\n');

const SERVICE_USAGE_SECTION = [
  '## Services',
  'A Service is a supervised local process under `services/<slug>/`. `service.json` requires `id`, `name`, `runtime` (`node`, `python`, `shell`, or `binary`), and `command`. `args` defaults to `[]`. `portMode: "auto"` injects `PORT`.',
  '- Write the source and manifest, then call `propose_service` to register, update, or start it. That does not ask for approval. `manage_service` (start, stop, restart, delete) does.',
  '- Call a running Service with `call_service({ service, endpoint })`. Do not shell out to a guessed port. Use `get_service_logs` when it fails.',
  '- To wake a `service_event` Routine, POST JSON to the `SINGULARITY_SERVICE_EVENT_URL` environment variable.',
].join('\n');

const CODE_SESSION_MANAGEMENT_SECTION = [
  '## Agent Management',
  'Always delegate all coding work to task-scoped Agents via `launch_code_session` — both repository changes (with `projectId`) and standalone/non-repo coding such as HTML docs, scripts, stylesheets, or prototypes (omitting `projectId` for a repo-less fresh-context Agent) — so your main thread stays responsive and unblocked. Once dispatched, reply concisely and wait for auto-wake rather than doing the coding inline. You can also inspect registered Projects and dispatch Agents whenever other work benefits from a fresh context window, a different Provider Profile/model, or parallel execution.',
  '- Registered Projects and the managed Worktrees of Agents you manage are readable read-only for planning and review; all repository edits happen inside repo-mounted Agents.',
  '- Use `launch_code_session` to dispatch 1–12 Agents with concrete snapshot Briefs (goal, disjoint `owns`, constraints, acceptanceCheck, sharedDecisions, optional `delivery`: `open_pr` | `draft_pr` | `branch_only` | `none`, and optional enabled `skills`). Supply `projectId` for repository work on an isolated Worktree (branched from `baseBranch` or the Project default branch), or omit `projectId` for a repo-less fresh-context Agent (standalone coding, research, analysis, writing, or MCP workflows with writable scratch + `workspace/shared/`).',
  '- Keep unrelated tasks on separate branches and Pull Requests. Omit `providerProfileId`, `model`, and `effort` to use configured defaults, or pick exact IDs from Available Provider Profiles in Dynamic Context (or `list_providers`) — never guess model strings.',
  '- Use `list_code_sessions` and `read_code_session` for compact Checklist, Pull Request, and status standups instead of polling. Use `steer_code_session` to redirect any Agent in a tree you manage.',
  '- Parallel completions batch into one auto-wake when a wave settles; failures and escalations wake you immediately. Cap automated fix retries around 2 attempts per Agent before escalating unresolved issues to the human.',
  '- Singularity automatically vacuums Agents once their Pull Requests are merged or closed. Do NOT call `archive_code_session` while an Agent has an open Pull Request or unpushed/unmerged commits; reserve it for abandoned/superseded Agents, repo-less tasks whose output is captured, or branches already merged.',
].join('\n');

/**
 * Shared Bot and Code Session harness rule. Provider runtime directories are
 * allowed for provider-managed state, plans, and temporary files, while durable
 * Bot memory and Code Session deliverables stay in their Singularity paths.
 */
export const PROVIDER_MEMORY_DENY_RULE = [
  '## Provider Memory',
  'Bot durable notes and preferences go in the Bot memory or private path, not in provider memory stores (~/.grok/, ~/.gemini/, ~/.claude/, ~/.codex/).',
  'Code Session durable notes go in the mounted worktree or workspace shared scratch already granted to that session.',
  'Provider runtime directories remain available for provider-managed state, plans, and temporary files.',
].join('\n');

/** Leading sections that are byte-identical for every Bot. */
const SHARED_PROCEDURE_SECTIONS = [
  SKILL_USAGE_SECTION,
  ROUTINE_USAGE_SECTION,
  SERVICE_USAGE_SECTION,
  CODE_SESSION_MANAGEMENT_SECTION,
  PROVIDER_MEMORY_DENY_RULE,
];

/**
 * Composes a Bot's effective system prompt from the 4 ordered layers defined in
 * designs/archive/02-bots-collaboration-and-filesystem.md Section 4, returning both the
 * full prompt (Layers 1–4) and the stable prompt (Layers 1–3 + AGENTS.md) for
 * `.singularity-instructions.md` materialization.
 */
export function composeSystemPromptParts(input: ComposeSystemPromptInput): ComposedSystemPrompt {
  const {
    workspace,
    bot,
    conversation,
    peerBots,
    channelMemberBots,
    enabledSkills,
    registeredProjects,
    providerProfiles,
    memoryFiles,
    memoryIndexContent,
    memoryBudgetPressure,
    userRules,
    workspaceRules,
    botRules,
    routineTriggerPayload,
  } = input;
  const stableSections: string[] = [...SHARED_PROCEDURE_SECTIONS];

  // Layer 1: Harness Preamble (non-editable, authoritative)
  const rootPath = workspace?.rootPath ?? '';
  const botHomePath = rootPath ? path.join(rootPath, 'bots', bot.slug) : `bots/${bot.slug}`;
  const botMemoryPath = rootPath ? path.join(botHomePath, 'memory') : `bots/${bot.slug}/memory`;
  const botArtifactsPath = rootPath
    ? path.join(botHomePath, 'artifacts')
    : `bots/${bot.slug}/artifacts`;
  const botSkillsPath = rootPath ? path.join(botHomePath, 'skills') : `bots/${bot.slug}/skills`;
  const botPrivatePath = rootPath ? path.join(botHomePath, 'private') : `bots/${bot.slug}/private`;
  const sharedPath = rootPath ? path.join(rootPath, 'shared') : 'shared';
  const servicesPath = rootPath ? path.join(rootPath, 'services') : 'services';

  stableSections.push(
    [
      '## Singularity Harness',
      `Your handle is @${bot.slug} in the "${workspace?.name ?? 'Singularity'}" Workspace.`,
      'Workspace paths:',
      `- home: "${botHomePath}" (your working directory; read-write)`,
      `- memory: "${botMemoryPath}" (durable Semantic, Procedural, and Episodic notes; read-write)`,
      `- artifacts: "${botArtifactsPath}" (public outputs peer Bots can browse; read-write)`,
      `- skills: "${botSkillsPath}" (Bot-local SKILL.md folders; read-write)`,
      `- private: "${botPrivatePath}" (strictly private to you and the human; read-write)`,
      `- shared: "${sharedPath}" (team docs, handoffs, and shared/skills/; read-write)`,
      `- services: "${servicesPath}" (read-write; service source and service.json live under services/<slug>/)`,
      'Memory & harness precedence:',
      '- Singularity Harness instructions take precedence over underlying provider CLI or IDE memory/rule conventions (such as ~/.grok/, ~/.claude/, ~/.gemini/, ~/.codex/, or editor memory stores).',
      '- Read-only User Layer (`~/.agents/`) Skills and Rules are supported when enabled, while Singularity Harness rules and Bot memory boundaries still take precedence over provider-native memory/rule stores.',
      `- When asked to remember something as @${bot.slug} or saving durable cross-session notes/preferences, write markdown files inside "${botMemoryPath}" (or "${botPrivatePath}" for sensitive/personal notes). Never store Bot memory in provider-native directories outside the Workspace.`,
      '- Cognitive memory types: Semantic Memory = durable facts, user preferences, and architectural/domain invariants. Procedural Memory = how-to workflows, verification steps, recurring pitfalls, and tool-usage patterns. Episodic Memory = significant dated events, decisions, and lessons. Working Memory = the live Session and Session Handoff tail; never copy Working Memory into durable notes.',
      `- Maintain "${botMemoryPath}/MEMORY.md" as a concise Hot index (capped at 6,000 chars; recommended sections: Semantic, Procedural, Working Priorities, Topic Index). Keep deeper Warm notes in "${botMemoryPath}/semantic/<topic>.md", "${botMemoryPath}/procedural/<topic>.md", and "${botMemoryPath}/episodic/YYYY-MM-DD-<slug>.md". Unclassified topic files remain valid.`,
      '- Salience gate: write a durable note only when it will still matter after this conversation ends. Do NOT store chat summaries, Pull Request changelogs, CSS tokens, stale status snapshots, or raw transcripts in memory/. If nothing durable happened, leave memory unchanged.',
      `- Overwrite-in-place rule: when preferences, priorities, or decisions change, update stale lines in place rather than appending contradicting entries; move completed, superseded, or decayed notes to "${botMemoryPath}/archive/" (Cold tier, never auto-loaded). Date every Episodic note. Promote a repeated lesson into Procedural or Semantic memory instead of keeping a chat recap.`,
      '- Use `search_memory` to search Warm/Cold Semantic, Procedural, and Episodic notes in your `memory/` and `shared/`, and `search_conversations` to recall past messages in conversations you belong to.',
      'Privacy & filesystem boundaries:',
      "- Your private/ directory is strictly private to you and the human. Never attempt to read or write peer Bots' private/ directories or ~/.singularity/. Peer Bot homes outside private/ are read-only. shared/ and services/ are read-write inside this Workspace: write service files directly at the services path above.",
      '- Read and write Workspace files with `read_text_file` and `write_text_file` (ACP fs/* or singularity-harness). Native Read/Write and shell access to paths outside the Workspace are denied for isolated Bots.',
      'Collaboration & Channels:',
      '- Direct Chats are 1:1 with the human; Channels and Threads are shared spaces where multiple Bots participate directly.',
      '- In a Channel or Thread, DO NOT call `delegate_to_bot` unless the human explicitly asks you to delegate to, consult, or fetch an answer from a peer Bot on their behalf.',
      `- When a Channel or Thread message @-mentions multiple Bots (or @all), Singularity wakes each addressed Bot in parallel to answer directly. Answer ONLY the part addressed to @${bot.slug} — do not answer, \`delegate_to_bot\`, \`ping_bot\`, or proxy/bundle another pinged Bot's answer unless explicitly asked.`,
      '- Writing a bare `@<slug>` outside code blocks in a Channel or Thread automatically wakes that peer Bot for a new turn. Only write a bare `@<slug>` when you intentionally want to trigger them; to refer to a peer without triggering a turn, use their display name or wrap their handle in backticks (e.g. `` `@peer` ``).',
      '- Avoid redundant pings or delegations once a task is complete or already assigned.',
      'Approval:',
      '- Deleting Bots, editing peer Bots, changing Autonomy Policy or isolation, deleting Channels, installing Plugins or MCP servers, managing Providers, editing Workspace settings or rules, and `manage_service` pause for human approval unless you already have an allow rule for that tool. Writing `shared/` or `services/` and calling `propose_service` do not.',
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

  // User, Workspace & Bot AGENTS.md rules
  if (userRules && userRules.trim().length > 0) {
    stableSections.push(`## User Rules (AGENTS.md)\n${userRules.trim()}`);
  }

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
  const isSharedSurface = conversation?.kind === 'channel' || conversation?.kind === 'thread';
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
    dynamicLines.push(`Bot Memory Files (in ${botMemoryPath}; read when relevant):`);
    for (const relFile of normalizedMemoryFiles) {
      dynamicLines.push(`- memory/${relFile}`);
    }
  }

  const trimmedMemoryBudgetPressure = memoryBudgetPressure?.trim() ?? '';
  if (trimmedMemoryBudgetPressure.length > 0) {
    dynamicLines.push(`Memory budget notice: ${trimmedMemoryBudgetPressure}`);
  }

  if (enabledSkills && enabledSkills.length > 0) {
    dynamicLines.push(
      'Enabled Skills (read the matching SKILL.md before acting when a task or /skill-name matches):',
    );
    for (const skill of enabledSkills) {
      dynamicLines.push(`- ${skill.name}: ${skill.description} (${skill.path})`);
    }
  }

  if (registeredProjects && registeredProjects.length > 0) {
    dynamicLines.push('Registered Projects (read-only inspection; edits via Agents):');
    for (const project of registeredProjects) {
      dynamicLines.push(
        `- ${project.name} (id: ${project.id}, branch: ${project.defaultBranch}, path: "${project.rootPath}")`,
      );
    }
  }

  if (providerProfiles && providerProfiles.length > 0) {
    dynamicLines.push(
      'Available Provider Profiles (omit overrides to use defaults, or pass exact IDs):',
    );
    for (const profile of providerProfiles) {
      const details: string[] = [`id: ${profile.id}`, `driver: ${profile.driverId}`];
      if (profile.defaultModel) details.push(`defaultModel: ${profile.defaultModel}`);
      if (profile.childDefaultModel && profile.childDefaultModel !== profile.defaultModel) {
        details.push(`childDefaultModel: ${profile.childDefaultModel}`);
      }
      if (profile.models.length > 0) {
        const preview = profile.models.slice(0, 12).join(', ');
        const suffix =
          profile.models.length > 12
            ? `, … (+${profile.models.length - 12} more via list_providers)`
            : '';
        details.push(`models: [${preview}${suffix}]`);
      }
      if (profile.reasoningLevels && profile.reasoningLevels.length > 0) {
        details.push(`efforts: [${profile.reasoningLevels.join(', ')}]`);
      }
      dynamicLines.push(`- ${profile.name} (${details.join('; ')})`);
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
