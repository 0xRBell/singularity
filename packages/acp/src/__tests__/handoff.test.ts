import type { Checklist, Message } from '@singularity/contracts';
import { describe, expect, it } from 'vitest';
import {
  buildHandoffContextPack,
  formatArchivedTranscript,
  formatChecklistForHandoff,
} from '../handoff.js';

function makeMessage(overrides: Partial<Message> & { id: string }): Message {
  const now = new Date().toISOString();
  return {
    workspaceId: 'ws_1',
    conversationId: 'conv_1',
    actor: { kind: 'human', id: 'human_local' },
    turnId: null,
    providerProfileId: null,
    status: 'completed',
    contentMd: '',
    blocks: [],
    attachments: [],
    traceId: null,
    hopCount: 0,
    parentDelegationId: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('Deterministic Session Handoff Context Pack', () => {
  it('returns null when there are no eligible prior messages', () => {
    const res = buildHandoffContextPack({
      botSlug: 'architect',
      conversationKind: 'direct_chat',
      conversationTitle: 'Architect',
      toProviderProfileName: 'Claude Work',
      messages: [makeMessage({ id: 'm1', contentMd: 'Current prompt' })],
      excludeMessageIds: ['m1'],
    });
    expect(res).toBeNull();
  });

  it('builds a deterministic handoff header, actor attribution, and concise tool/diff/delegation summaries', () => {
    const messages: Message[] = [
      makeMessage({ id: 'm1', contentMd: 'Review pricing strategy.' }),
      makeMessage({
        id: 'm2',
        actor: { kind: 'bot', id: 'bot_res', displayName: 'Researcher' },
        contentMd: 'Saved competitor table.',
        blocks: [
          {
            kind: 'tool_call',
            callId: 'c1',
            name: 'write_file',
            status: 'completed',
            output: 'Wrote 42 lines to shared/pricing.md',
          },
          {
            kind: 'diff',
            path: 'shared/pricing.md',
            unifiedDiff: '@@ -0,0 +1,2 @@\n+Tier A\n+Tier B',
          },
          {
            kind: 'delegation',
            delegationId: 'del_1',
            targetBotId: 'bot_writer',
            targetBotSlug: 'writer',
            task: 'Draft launch note',
            status: 'completed',
            summary: 'Drafted 3 bullet launch announcement.',
          },
        ],
      }),
      makeMessage({ id: 'm3', contentMd: 'Now polish the table.' }),
    ];

    const pack = buildHandoffContextPack({
      botSlug: 'architect',
      conversationKind: 'channel',
      conversationTitle: '#launch',
      conversationTopic: 'Q4 product launch',
      fromProviderProfileName: 'Antigravity Personal',
      toProviderProfileName: 'Claude Work',
      messages,
      excludeMessageIds: ['m3'],
      botSlugById: { bot_res: 'researcher' },
    });

    expect(pack).not.toBeNull();
    expect(pack!.includedCount).toBe(2);
    expect(pack!.olderCount).toBe(0);
    expect(pack!.promptPrefix).toContain('bot="@architect"');
    expect(pack!.promptPrefix).toContain('from_provider="Antigravity Personal"');
    expect(pack!.promptPrefix).toContain('to_provider="Claude Work"');
    expect(pack!.promptPrefix).toContain('Topic: Q4 product launch');
    expect(pack!.promptPrefix).toContain('[Human]: Review pricing strategy.');
    expect(pack!.promptPrefix).toContain('[@researcher]: Saved competitor table.');
    expect(pack!.promptPrefix).toContain('edited files: shared/pricing.md');
    expect(pack!.promptPrefix).toContain('tool write_file (completed)');
    expect(pack!.promptPrefix).toContain('delegated to @writer (completed)');
    // Raw unified diff body is NOT dumped verbatim
    expect(pack!.promptPrefix).not.toContain('@@ -0,0 +1,2 @@');
  });

  it('summarizes older history and includes archive pointer when history exceeds window', () => {
    const messages: Message[] = [];
    for (let i = 1; i <= 16; i++) {
      messages.push(
        makeMessage({
          id: `m${i}`,
          actor:
            i % 2 === 1
              ? { kind: 'human', id: 'human_local' }
              : { kind: 'bot', id: 'bot_coder', displayName: 'Coder' },
          contentMd: `Turn number ${i} discussing module ${i}.`,
          blocks:
            i === 2 ? [{ kind: 'diff', path: 'src/early.ts', unifiedDiff: '+const a = 1;' }] : [],
        }),
      );
    }

    const pack = buildHandoffContextPack({
      botSlug: 'coder',
      conversationKind: 'thread',
      conversationTitle: 'Refactor thread',
      fromProviderProfileName: 'Antigravity',
      toProviderProfileName: 'Codex Pro',
      messages,
      botSlugById: { bot_coder: 'coder' },
      archiveFilePath: 'bots/coder/memory/handoff-conv_1.md',
      maxMessages: 4,
    });

    expect(pack).not.toBeNull();
    expect(pack!.includedCount).toBe(4);
    expect(pack!.olderCount).toBe(12);
    expect(pack!.promptPrefix).toContain('Earlier history summary (12 older messages)');
    expect(pack!.promptPrefix).toContain('Files touched earlier: src/early.ts');
    expect(pack!.promptPrefix).toContain(
      'Full archived transcript available at: bots/coder/memory/handoff-conv_1.md',
    );
    expect(pack!.promptPrefix).toContain('Turn number 13');
    expect(pack!.promptPrefix).toContain('Turn number 16');
    expect(pack!.promptPrefix).not.toContain('[Human]: Turn number 3');

    const archive = formatArchivedTranscript('Refactor thread', messages, {
      bot_coder: 'coder',
    });
    expect(archive).toContain('# Transcript Archive: Refactor thread');
    expect(archive).toContain('Turn number 1 discussing module 1.');
    expect(archive).toContain('Turn number 16 discussing module 16.');
  });

  it('labels a session-rotation tail as Working Memory and points durable recall at typed memory files', () => {
    const pack = buildHandoffContextPack({
      botSlug: 'architect',
      conversationKind: 'direct_chat',
      conversationTitle: 'Architect',
      toProviderProfileName: 'Claude Work',
      reason: 'session_rotation',
      messages: [makeMessage({ id: 'm1', contentMd: 'Keep the last turn visible.' })],
    });

    expect(pack).not.toBeNull();
    expect(pack!.promptPrefix).toContain('reason="session_rotation"');
    expect(pack!.promptPrefix).toContain('The tail below is Working Memory');
    expect(pack!.promptPrefix).toContain(
      'Durable Semantic, Procedural, and Episodic notes live in memory/',
    );
    expect(pack!.promptPrefix).toContain(
      'do not treat this transcript tail as long-term memory',
    );
  });

  it('respects maxChars bound while preserving the newest messages', () => {
    const messages = [
      makeMessage({ id: 'm1', contentMd: 'A'.repeat(200) }),
      makeMessage({ id: 'm2', contentMd: 'B'.repeat(200) }),
      makeMessage({ id: 'm3', contentMd: 'C'.repeat(120) }),
    ];

    const pack = buildHandoffContextPack({
      botSlug: 'coder',
      conversationKind: 'direct_chat',
      conversationTitle: 'Coder',
      toProviderProfileName: 'Claude',
      messages,
      maxChars: 250,
    });

    expect(pack).not.toBeNull();
    expect(pack!.includedCount).toBe(1);
    expect(pack!.olderCount).toBe(2);
    expect(pack!.promptPrefix).toContain('C'.repeat(120));
    expect(pack!.promptPrefix).toContain('Earlier history summary (2 older messages)');
  });

  it('formats open checklists and includes them in handoff context while omitting resolved or null checklists', () => {
    const now = new Date().toISOString();
    const openChecklist: Checklist = {
      actorBotId: 'bot-1',
      actorBotSlug: 'builder',
      turnId: 'turn-1',
      updatedAt: now,
      items: [
        { title: 'Done step', status: 'completed' },
        { title: 'Skipped step', status: 'skipped' },
        { title: 'Working step', status: 'in_progress' },
        { title: 'Next step', status: 'pending' },
        { title: 'Broken step', status: 'failed' },
      ],
    };

    const resolvedChecklist: Checklist = {
      actorBotId: 'bot-1',
      actorBotSlug: 'builder',
      turnId: 'turn-2',
      updatedAt: now,
      items: [
        { title: 'Done step', status: 'completed' },
        { title: 'Skipped step', status: 'skipped' },
      ],
    };

    expect(formatChecklistForHandoff(null)).toBeNull();
    expect(formatChecklistForHandoff(undefined)).toBeNull();
    expect(formatChecklistForHandoff(resolvedChecklist)).toBeNull();
    expect(formatChecklistForHandoff(openChecklist)).toBe(
      [
        'Current open checklist (2/5 resolved):',
        '- [x] Done step',
        '- [-] Skipped step (skipped)',
        '- [~] Working step (in progress)',
        '- [ ] Next step',
        '- [!] Broken step (failed)',
      ].join('\n'),
    );

    const messages = [
      makeMessage({ id: 'm1', contentMd: 'First message' }),
      makeMessage({ id: 'm2', contentMd: 'Second message' }),
    ];

    const withOpen = buildHandoffContextPack({
      botSlug: 'builder',
      conversationKind: 'direct_chat',
      conversationTitle: 'Checklist feature',
      toProviderProfileName: 'Claude',
      messages,
      checklist: openChecklist,
    });
    expect(withOpen).not.toBeNull();
    expect(withOpen!.promptPrefix).toContain('Current open checklist (2/5 resolved):');
    expect(withOpen!.promptPrefix).toContain('- [~] Working step (in progress)');
    expect(withOpen!.promptPrefix.indexOf('Current open checklist (2/5 resolved):')).toBeLessThan(
      withOpen!.promptPrefix.indexOf('Recent conversation history (oldest to newest):'),
    );

    const withResolved = buildHandoffContextPack({
      botSlug: 'builder',
      conversationKind: 'direct_chat',
      conversationTitle: 'Checklist feature',
      toProviderProfileName: 'Claude',
      messages,
      checklist: resolvedChecklist,
    });
    expect(withResolved).not.toBeNull();
    expect(withResolved!.promptPrefix).not.toContain('Current open checklist');

    const withNull = buildHandoffContextPack({
      botSlug: 'builder',
      conversationKind: 'direct_chat',
      conversationTitle: 'Checklist feature',
      toProviderProfileName: 'Claude',
      messages,
      checklist: null,
    });
    expect(withNull).not.toBeNull();
    expect(withNull!.promptPrefix).not.toContain('Current open checklist');

    const onlyChecklist = buildHandoffContextPack({
      botSlug: 'builder',
      conversationKind: 'direct_chat',
      conversationTitle: 'Checklist feature',
      toProviderProfileName: 'Claude',
      messages: [],
      checklist: openChecklist,
    });
    expect(onlyChecklist).not.toBeNull();
    expect(onlyChecklist!.includedCount).toBe(0);
    expect(onlyChecklist!.promptPrefix).toContain('Current open checklist (2/5 resolved):');
  });
});
