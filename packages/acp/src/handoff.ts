import {
  countResolvedChecklistItems,
  isChecklistResolved,
  type Checklist,
  type ChecklistItem,
  type ConversationKind,
  type Message,
  type MessageBlock,
} from '@singularity/contracts';

export const DEFAULT_HANDOFF_MAX_MESSAGES = 12;
export const DEFAULT_HANDOFF_MAX_CHARS = 12_000;
export const DEFAULT_ROTATION_HANDOFF_MAX_CHARS = 6_000;
export const DEFAULT_ROUTINE_CONTEXT_MAX_CHARS = 3_000;

export type HandoffReason =
  'provider_switch' | 'rehydrate' | 'resume' | 'session_rotation' | 'routine_context';

export interface HandoffContextPackInput {
  botSlug: string;
  botName?: string;
  conversationKind: ConversationKind;
  conversationTitle: string;
  conversationTopic?: string;
  fromProviderProfileName?: string | null;
  toProviderProfileName: string;
  reason?: HandoffReason;
  /** Canonical messages ordered chronologically (oldest -> newest). */
  messages: Message[];
  /** Optional message IDs to exclude (e.g. current streaming placeholder and triggering user prompt). */
  excludeMessageIds?: string[];
  /** Optional map of botId -> slug for accurate @handle attribution. */
  botSlugById?: Record<string, string>;
  /** Optional Workspace-relative or absolute path to full archived transcript if history exceeds window. */
  archiveFilePath?: string;
  /** Optional active session/conversation checklist to inject if still open. */
  checklist?: Checklist | null;
  maxMessages?: number;
  maxChars?: number;
}

export interface HandoffContextPackResult {
  promptPrefix: string;
  includedCount: number;
  olderCount: number;
  totalChars: number;
}

function truncateLine(text: string, maxLen: number): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

function formatActorLabel(msg: Message, botSlugById?: Record<string, string>): string {
  if (msg.actor.kind === 'human') return '[Human]';
  if (msg.actor.kind === 'bot') {
    const slug = botSlugById?.[msg.actor.id];
    if (slug) return `[@${slug}]`;
    if (msg.actor.displayName) return `[@${msg.actor.displayName}]`;
    return `[@${msg.actor.id}]`;
  }
  if (msg.actor.displayName) {
    return `[${msg.actor.kind}:${msg.actor.displayName}]`;
  }
  return `[${msg.actor.kind}:${msg.actor.id}]`;
}

function summarizeBlocksForHandoff(blocks: MessageBlock[]): string[] {
  const notes: string[] = [];
  const editedFiles = new Set<string>();

  for (const block of blocks) {
    if (block.kind === 'diff') {
      editedFiles.add(block.path);
    } else if (block.kind === 'tool_call') {
      const outputSnippet = block.output ? ` — ${truncateLine(block.output, 100)}` : '';
      notes.push(`tool ${block.name} (${block.status})${outputSnippet}`);
    } else if (block.kind === 'delegation') {
      const summary = block.summary ? `: ${truncateLine(block.summary, 140)}` : '';
      notes.push(`delegated to @${block.targetBotSlug} (${block.status})${summary}`);
    }
  }

  if (editedFiles.size > 0) {
    notes.unshift(`edited files: ${Array.from(editedFiles).join(', ')}`);
  }

  return notes;
}

function formatMessageEntry(msg: Message, botSlugById?: Record<string, string>): string | null {
  const label = formatActorLabel(msg, botSlugById);
  const content = msg.contentMd.trim();
  const blockNotes = summarizeBlocksForHandoff(msg.blocks);
  const attachments = msg.attachments ?? [];

  if (!content && blockNotes.length === 0 && attachments.length === 0) {
    return null;
  }

  const parts: string[] = [];
  if (content) {
    parts.push(`${label}: ${content}`);
  } else {
    parts.push(`${label}: (no prose)`);
  }

  if (blockNotes.length > 0) {
    parts.push(`  [actions: ${blockNotes.join('; ')}]`);
  }

  if (attachments.length > 0) {
    const listed = attachments
      .map(
        (attachment) =>
          `${attachment.filename} (${attachment.mimeType}) at conversations/${attachment.conversationId}/attachments/${attachment.id}/${attachment.filename}`,
      )
      .join('; ');
    parts.push(`  [attachments: ${listed}]`);
  }

  return parts.join('\n');
}

function buildOlderHistorySummary(
  olderMessages: Message[],
  botSlugById?: Record<string, string>,
  archiveFilePath?: string,
): string {
  const participants = new Set<string>();
  const touchedFiles = new Set<string>();
  const toolNames = new Set<string>();

  for (const msg of olderMessages) {
    participants.add(formatActorLabel(msg, botSlugById));
    for (const block of msg.blocks) {
      if (block.kind === 'diff') touchedFiles.add(block.path);
      if (block.kind === 'tool_call') toolNames.add(block.name);
    }
  }

  const firstMsg = olderMessages.find((m) => m.contentMd.trim().length > 0);
  const lastOlderMsg = [...olderMessages].reverse().find((m) => m.contentMd.trim().length > 0);

  const lines: string[] = [
    `Earlier history summary (${olderMessages.length} older message${olderMessages.length === 1 ? '' : 's'}):`,
    `- Participants: ${Array.from(participants).join(', ')}`,
  ];

  if (touchedFiles.size > 0) {
    lines.push(`- Files touched earlier: ${Array.from(touchedFiles).slice(0, 10).join(', ')}`);
  }
  if (toolNames.size > 0) {
    lines.push(`- Tools invoked earlier: ${Array.from(toolNames).slice(0, 10).join(', ')}`);
  }
  if (firstMsg) {
    lines.push(
      `- Started with ${formatActorLabel(firstMsg, botSlugById)}: "${truncateLine(firstMsg.contentMd, 160)}"`,
    );
  }
  if (lastOlderMsg && lastOlderMsg.id !== firstMsg?.id) {
    lines.push(
      `- Last earlier turn by ${formatActorLabel(lastOlderMsg, botSlugById)}: "${truncateLine(lastOlderMsg.contentMd, 160)}"`,
    );
  }
  if (archiveFilePath) {
    lines.push(`- Full archived transcript available at: ${archiveFilePath}`);
  }

  return lines.join('\n');
}

/**
 * Formats full canonical conversation history as plain markdown for optional Workspace archival.
 */
export function formatArchivedTranscript(
  title: string,
  messages: Message[],
  botSlugById?: Record<string, string>,
): string {
  const lines: string[] = [`# Transcript Archive: ${title}`, ''];
  for (const msg of messages) {
    const entry = formatMessageEntry(msg, botSlugById);
    if (!entry) continue;
    lines.push(`### ${msg.createdAt}`);
    lines.push(entry);
    lines.push('');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

function formatChecklistItemLine(item: ChecklistItem): string {
  switch (item.status) {
    case 'completed':
      return `- [x] ${item.title}`;
    case 'skipped':
      return `- [-] ${item.title} (skipped)`;
    case 'in_progress':
      return `- [~] ${item.title} (in progress)`;
    case 'failed':
      return `- [!] ${item.title} (failed)`;
    case 'pending':
      return `- [ ] ${item.title}`;
  }
}

/**
 * Formats an open Checklist compactly for Session Handoff context injection.
 * Returns `null` if the checklist is missing, empty, or already fully resolved.
 */
export function formatChecklistForHandoff(checklist: Checklist | null | undefined): string | null {
  if (!checklist || checklist.items.length === 0 || isChecklistResolved(checklist)) {
    return null;
  }

  const resolvedCount = countResolvedChecklistItems(checklist);
  const lines = [
    `Current open checklist (${resolvedCount}/${checklist.items.length} resolved):`,
    ...checklist.items.map(formatChecklistItemLine),
  ];
  return lines.join('\n');
}

/**
 * Deterministically builds a token-bounded Session Handoff Context Pack from Singularity's
 * canonical message log so any Provider Profile can seamlessly continue an ongoing conversation.
 */
export function buildHandoffContextPack(
  input: HandoffContextPackInput,
): HandoffContextPackResult | null {
  const maxMessages = input.maxMessages ?? DEFAULT_HANDOFF_MAX_MESSAGES;
  const maxChars = input.maxChars ?? DEFAULT_HANDOFF_MAX_CHARS;
  const excludeSet = new Set(input.excludeMessageIds ?? []);
  const checklistBlock = formatChecklistForHandoff(input.checklist);

  const eligible = input.messages.filter((msg) => {
    if (excludeSet.has(msg.id)) return false;
    return (
      msg.contentMd.trim().length > 0 || msg.blocks.length > 0 || (msg.attachments?.length ?? 0) > 0
    );
  });

  if (eligible.length === 0 && !checklistBlock) {
    return null;
  }

  const candidateRecent = eligible.slice(-maxMessages);
  const candidateOlder = eligible.slice(0, Math.max(0, eligible.length - candidateRecent.length));

  // Walk backwards from most recent so we always preserve the newest turns within maxChars.
  const selectedReversed: string[] = [];
  let charBudgetUsed = 0;
  let overflowCount = 0;

  for (let i = candidateRecent.length - 1; i >= 0; i--) {
    const msg = candidateRecent[i];
    if (!msg) continue;
    const formatted = formatMessageEntry(msg, input.botSlugById);
    if (!formatted) continue;

    if (selectedReversed.length > 0 && charBudgetUsed + formatted.length > maxChars) {
      overflowCount = i + 1;
      break;
    }

    const bounded =
      formatted.length > maxChars
        ? `${formatted.slice(0, Math.max(0, maxChars - 16)).trimEnd()}… [truncated]`
        : formatted;
    selectedReversed.push(bounded);
    charBudgetUsed += bounded.length;
  }

  if (selectedReversed.length === 0 && !checklistBlock) {
    return null;
  }

  const recentEntries = selectedReversed.reverse();
  const olderMessages =
    overflowCount > 0
      ? [...candidateOlder, ...candidateRecent.slice(0, overflowCount)]
      : candidateOlder;

  const reason = input.reason ?? (input.fromProviderProfileName ? 'provider_switch' : 'rehydrate');
  const headerAttrs = [
    `bot="@${input.botSlug}"`,
    `context="${input.conversationKind}"`,
    `title="${input.conversationTitle.replace(/"/g, "'")}"`,
    ...(input.fromProviderProfileName
      ? [`from_provider="${input.fromProviderProfileName.replace(/"/g, "'")}"`]
      : []),
    `to_provider="${input.toProviderProfileName.replace(/"/g, "'")}"`,
    `reason="${reason}"`,
  ].join(' ');

  const sections: string[] = [`<session_handoff ${headerAttrs}>`];

  if (reason === 'provider_switch' && input.fromProviderProfileName) {
    sections.push(
      `Control was handed off from "${input.fromProviderProfileName}" to "${input.toProviderProfileName}". You are @${input.botSlug} continuing "${input.conversationTitle}" (${input.conversationKind}).`,
    );
  } else if (reason === 'resume') {
    sections.push(
      `Resuming an interrupted turn as @${input.botSlug} in "${input.conversationTitle}" (${input.conversationKind}) using "${input.toProviderProfileName}".`,
    );
  } else if (reason === 'session_rotation') {
    sections.push(
      `Session rotated for context hygiene. You are @${input.botSlug} continuing "${input.conversationTitle}" (${input.conversationKind}) using "${input.toProviderProfileName}". The tail below is Working Memory for this fresh Session. Durable Semantic, Procedural, and Episodic notes live in memory/; do not treat this transcript tail as long-term memory.`,
    );
  } else if (reason === 'routine_context') {
    sections.push(
      `Recent conversation context from "${input.conversationTitle}" (${input.conversationKind}) for this fresh Routine run.`,
    );
  } else {
    sections.push(
      `Session rehydrated from canonical history. You are @${input.botSlug} continuing "${input.conversationTitle}" (${input.conversationKind}) using "${input.toProviderProfileName}".`,
    );
  }

  if (input.conversationTopic?.trim()) {
    sections.push(`Topic: ${input.conversationTopic.trim()}`);
  }

  if (checklistBlock) {
    sections.push(checklistBlock);
  }

  if (olderMessages.length > 0) {
    sections.push(
      buildOlderHistorySummary(olderMessages, input.botSlugById, input.archiveFilePath),
    );
  }

  if (recentEntries.length > 0) {
    sections.push('Recent conversation history (oldest to newest):');
    sections.push(...recentEntries);
  }
  sections.push('</session_handoff>');

  const promptPrefix = sections.join('\n');

  return {
    promptPrefix,
    includedCount: recentEntries.length,
    olderCount: olderMessages.length,
    totalChars: promptPrefix.length,
  };
}
