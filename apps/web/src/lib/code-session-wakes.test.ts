import { describe, expect, it } from 'vitest';
import {
  isAgentWakeMessage,
  isWakePromptContent,
  normalizeWakeSummaryMarkdown,
  parseAgentWakeMessage,
  parseWakePromptContent,
  resolveWakeSessionIds,
  shouldCollapseWakeSummary,
  uniqueSessionIdForTitle,
} from './code-session-wakes';

describe('code-session-wakes', () => {
  describe('isAgentWakeMessage', () => {
    it('detects system wake messages with Queued Agent Wakes header', () => {
      expect(
        isAgentWakeMessage({
          authorKind: 'system',
          authorId: null,
          contentMd: '## Queued Agent Wakes\n\n### Auth API — Completed (Agent ID: `cs_1`)',
        }),
      ).toBe(true);
    });

    it('detects legacy persisted provider wake messages without authorId', () => {
      expect(
        isAgentWakeMessage({
          authorKind: 'provider',
          authorId: null,
          contentMd:
            '## Queued Code Session wakes\n- child_completed from cs_123: Done\nStill running: none',
        }),
      ).toBe(true);

      expect(
        isAgentWakeMessage({
          authorKind: 'provider',
          authorId: null,
          contentMd: '## Queued Agent Wakes\n\n### API — Completed (Agent ID: `cs_123`)',
        }),
      ).toBe(true);
    });

    it('ignores normal provider, human, bot, and counterpart messages', () => {
      expect(
        isAgentWakeMessage({
          authorKind: 'provider',
          authorId: null,
          contentMd: 'Here is a summary.\n\n## Queued Agent Wakes',
        }),
      ).toBe(false);
      expect(
        isAgentWakeMessage({
          authorKind: 'provider',
          authorId: 'cs_parent',
          contentMd: '## Queued Agent Wakes\n- child_completed from cs_1: Done',
        }),
      ).toBe(false);
      expect(
        isAgentWakeMessage({
          authorKind: 'human',
          authorId: 'local-owner',
          contentMd: '## Queued Code Session wakes',
        }),
      ).toBe(false);
      expect(
        isAgentWakeMessage({
          authorKind: 'bot',
          authorId: 'bot_1',
          contentMd: '## Queued Agent Wakes',
        }),
      ).toBe(false);
    });
  });

  describe('parseAgentWakeMessage (structured system format)', () => {
    it('parses completed, failed, and message entries with branches, commits, checklist, PR chips, multi-line summaries, and still-running children', () => {
      const contentMd = [
        '## Queued Agent Wakes',
        '',
        '### Auth API Slice — Completed (Agent ID: `cs_auth-1`)',
        '- Branch: `singularity/auth-api-slice`',
        '- Commits: 2 commits ahead of main (4 files, +120/-14, pushed)',
        '- Checklist: 3/3',
        '- Pull Request: #42 (ready -> main) — https://github.com/acme/repo/pull/42',
        '',
        'Implemented endpoints and added tests:',
        '- Added token verifier',
        '- Opened https://github.com/acme/repo/pull/42',
        '',
        '### Schema Migration — Failed (Agent ID: `cs_schema-2`)',
        '- Branch: `singularity/schema-migration`',
        '- Working tree: 1 uncommitted file (+5/-2)',
        '',
        'Typecheck failed on `packages/contracts/src/code-sessions.ts`.',
        '',
        '### UI Polish — Message (Agent ID: `cs_ui-3`)',
        '',
        'Waiting on updated contract types before merging.',
        '',
        'Still running:',
        '- Docs Cleanup (Agent ID: `cs_docs-4`)',
      ].join('\n');

      const parsed = parseAgentWakeMessage({
        authorKind: 'system',
        authorId: null,
        contentMd,
      });

      expect(parsed).not.toBeNull();
      expect(parsed?.rawFallback).toBeNull();
      expect(parsed?.entries).toEqual([
        {
          kind: 'completed',
          sourceSessionId: 'cs_auth-1',
          title: 'Auth API Slice',
          isFallbackId: false,
          branch: 'singularity/auth-api-slice',
          commitSummary: '2 commits ahead of main (4 files, +120/-14, pushed)',
          diffStat: null,
          checklistProgress: '3/3',
          pullRequest: {
            url: 'https://github.com/acme/repo/pull/42',
            number: 42,
            label: '#42',
          },
          pullRequests: [
            {
              url: 'https://github.com/acme/repo/pull/42',
              number: 42,
              label: '#42',
            },
          ],
          summary:
            'Implemented endpoints and added tests:\n- Added token verifier\n- Opened https://github.com/acme/repo/pull/42',
        },
        {
          kind: 'failed',
          sourceSessionId: 'cs_schema-2',
          title: 'Schema Migration',
          isFallbackId: false,
          branch: 'singularity/schema-migration',
          commitSummary: null,
          diffStat: '1 uncommitted file (+5/-2)',
          checklistProgress: null,
          pullRequest: null,
          pullRequests: [],
          summary: 'Typecheck failed on `packages/contracts/src/code-sessions.ts`.',
        },
        {
          kind: 'message',
          sourceSessionId: 'cs_ui-3',
          title: 'UI Polish',
          isFallbackId: false,
          branch: null,
          commitSummary: null,
          diffStat: null,
          checklistProgress: null,
          pullRequest: null,
          pullRequests: [],
          summary: 'Waiting on updated contract types before merging.',
        },
      ]);
      expect(parsed?.stillRunning).toEqual([{ sessionId: 'cs_docs-4', title: 'Docs Cleanup' }]);
    });

    it('omits stillRunning entries when wake ends with Still running: none', () => {
      const contentMd = [
        '## Queued Agent Wakes',
        '',
        '### Solo Worker — Completed (Agent ID: `cs_solo`)',
        '- Branch: `singularity/solo`',
        '',
        '(no summary)',
        '',
        'Still running: none',
      ].join('\n');

      const parsed = parseAgentWakeMessage({
        authorKind: 'system',
        authorId: null,
        contentMd,
      });

      expect(parsed?.entries).toHaveLength(1);
      expect(parsed?.entries[0]?.summary).toBe('');
      expect(parsed?.stillRunning).toEqual([]);
    });

    it('prefers live store title over persisted title and falls back gracefully when store has no match', () => {
      const contentMd = [
        '## Queued Agent Wakes',
        '',
        '### Old Title — Completed (Agent ID: `cs_renamed`)',
        '',
        'Done.',
        '',
        '### cs_deleted — Completed (Agent ID: `cs_deleted`)',
        '',
        'Done too.',
        '',
        'Still running: none',
      ].join('\n');

      const titles: Record<string, string> = {
        cs_renamed: 'Renamed Live Title',
      };
      const parsed = parseAgentWakeMessage(
        { authorKind: 'system', authorId: null, contentMd },
        (id) => titles[id],
      );

      expect(parsed?.entries[0]?.title).toBe('Renamed Live Title');
      expect(parsed?.entries[0]?.isFallbackId).toBe(false);
      expect(parsed?.entries[1]?.title).toBe('cs_deleted');
      expect(parsed?.entries[1]?.isFallbackId).toBe(true);
    });
  });

  describe('parseAgentWakeMessage (legacy persisted formats)', () => {
    it('resolves raw cs_... IDs to human-readable titles from store and parses branch + still-running', () => {
      const contentMd = [
        '## Queued Code Session wakes',
        '- child_completed from cs_111-aaa: Finished PR https://github.com/acme/repo/pull/99',
        '- Added unit tests',
        '  Branch: singularity/feature-one',
        '- child_failed from cs_222-bbb: Vitest failed in parser',
        '  Branch: singularity/feature-two',
        '- Message from cs_333-ccc: Can you review my schema?',
        'Still running: Live Child (cs_444-ddd), Another Child (cs_555-eee)',
      ].join('\n');

      const titles: Record<string, string> = {
        'cs_111-aaa': 'Feature One',
        'cs_222-bbb': 'Feature Two',
        'cs_333-ccc': 'Schema Helper',
        'cs_444-ddd': 'Live Child Updated',
      };

      const parsed = parseAgentWakeMessage(
        { authorKind: 'provider', authorId: null, contentMd },
        (id) => titles[id],
      );

      expect(parsed).not.toBeNull();
      expect(parsed?.entries).toEqual([
        {
          kind: 'completed',
          sourceSessionId: 'cs_111-aaa',
          title: 'Feature One',
          isFallbackId: false,
          branch: 'singularity/feature-one',
          commitSummary: null,
          diffStat: null,
          checklistProgress: null,
          pullRequest: null,
          pullRequests: [],
          summary: 'Finished PR https://github.com/acme/repo/pull/99\n- Added unit tests',
        },
        {
          kind: 'failed',
          sourceSessionId: 'cs_222-bbb',
          title: 'Feature Two',
          isFallbackId: false,
          branch: 'singularity/feature-two',
          commitSummary: null,
          diffStat: null,
          checklistProgress: null,
          pullRequest: null,
          pullRequests: [],
          summary: 'Vitest failed in parser',
        },
        {
          kind: 'message',
          sourceSessionId: 'cs_333-ccc',
          title: 'Schema Helper',
          isFallbackId: false,
          branch: null,
          commitSummary: null,
          diffStat: null,
          checklistProgress: null,
          pullRequest: null,
          pullRequests: [],
          summary: 'Can you review my schema?',
        },
      ]);
      expect(parsed?.stillRunning).toEqual([
        { sessionId: 'cs_444-ddd', title: 'Live Child Updated' },
        { sessionId: 'cs_555-eee', title: 'Another Child' },
      ]);
    });

    it('parses intermediate bracketed Queued Agent Wakes format cleanly', () => {
      const contentMd = [
        '## Queued Agent Wakes',
        '- [child_completed] Wave B (cs_wave-b) [branch: singularity/wave-b · 1 commit ahead of main (2 files, +10/-2, pushed) · checklist: 2/2]',
        '  Pull Request #123 (ready -> main): https://github.com/acme/wave-repo/pull/123',
        '  Summary: Final verdict for wave-b: tests green!',
        'Still running: none',
      ].join('\n');

      const parsed = parseAgentWakeMessage({
        authorKind: 'provider',
        authorId: null,
        contentMd,
      });

      expect(parsed?.entries).toEqual([
        {
          kind: 'completed',
          sourceSessionId: 'cs_wave-b',
          title: 'Wave B',
          isFallbackId: false,
          branch: 'singularity/wave-b',
          commitSummary: '1 commit ahead of main (2 files, +10/-2, pushed)',
          diffStat: null,
          checklistProgress: '2/2',
          pullRequest: {
            url: 'https://github.com/acme/wave-repo/pull/123',
            number: 123,
            label: '#123',
          },
          pullRequests: [
            {
              url: 'https://github.com/acme/wave-repo/pull/123',
              number: 123,
              label: '#123',
            },
          ],
          summary: 'Final verdict for wave-b: tests green!',
        },
      ]);
      expect(parsed?.stillRunning).toEqual([]);
    });

    it('marks unresolved legacy cs_... IDs with isFallbackId: true and strips Still running: none', () => {
      const contentMd = [
        '## Queued Code Session wakes',
        '- child_completed from cs_unknown: Shipped patch `a1b2c3d`.',
        '  Branch: singularity/patch',
        'Still running: none',
      ].join('\n');

      const parsed = parseAgentWakeMessage(
        { authorKind: 'provider', authorId: null, contentMd },
        () => null,
      );

      expect(parsed?.entries).toHaveLength(1);
      expect(parsed?.entries[0]).toMatchObject({
        kind: 'completed',
        sourceSessionId: 'cs_unknown',
        title: 'cs_unknown',
        isFallbackId: true,
        branch: 'singularity/patch',
        summary: 'Shipped patch `a1b2c3d`.',
      });
      expect(parsed?.stillRunning).toEqual([]);
    });
  });

  describe('parseWakePromptContent (Bot Agent Updates)', () => {
    it('detects Agent Updates headers without requiring a Code Session author', () => {
      expect(isWakePromptContent('## Agent Updates for @em\n- [Completed] API')).toBe(true);
      expect(isWakePromptContent('## Queued Agent Wakes\n\n### API — Completed')).toBe(true);
      expect(isWakePromptContent('Here is a summary.\n\n## Agent Updates for @em')).toBe(false);
    });

    it('parses title-only Bot wake lines and still-running titles without embedding ids', () => {
      const contentMd = [
        '## Agent Updates for @em',
        'The following managed root Agent update(s) settled since your last turn (compact summaries only; use `read_code_session` or inspect branches read-only if you need deeper details):',
        '- [Completed] API (branch: singularity/api · 1 commit ahead of main · Pull Request #12 (ready) https://github.com/acme/repo/pull/12 · checklist: 2/2)',
        '  Summary: Shipped the API slice.',
        '- [Failed] UI (branch: singularity/ui · 1 uncommitted file (+3/-1))',
        '  Error: Typecheck failed.',
        '- [Escalation] Tests',
        '  Message: Need a fixture decision.',
        'Still running managed roots: Docs (running), Polish (waiting_approval)',
        'Review what landed, coordinate next steps or steer if needed (remember ~2-retry cap before escalating), and give the human a concise update.',
      ].join('\n');

      const parsed = parseWakePromptContent(contentMd);
      expect(parsed).not.toBeNull();
      expect(parsed?.rawFallback).toBeNull();
      expect(parsed?.entries).toEqual([
        {
          kind: 'completed',
          sourceSessionId: null,
          title: 'API',
          isFallbackId: false,
          branch: 'singularity/api',
          commitSummary: '1 commit ahead of main',
          diffStat: null,
          checklistProgress: '2/2',
          pullRequest: {
            url: 'https://github.com/acme/repo/pull/12',
            number: 12,
            label: '#12',
          },
          pullRequests: [
            {
              url: 'https://github.com/acme/repo/pull/12',
              number: 12,
              label: '#12',
            },
          ],
          summary: 'Shipped the API slice.',
        },
        {
          kind: 'failed',
          sourceSessionId: null,
          title: 'UI',
          isFallbackId: false,
          branch: 'singularity/ui',
          commitSummary: null,
          diffStat: '1 uncommitted file (+3/-1)',
          checklistProgress: null,
          pullRequest: null,
          pullRequests: [],
          summary: 'Typecheck failed.',
        },
        {
          kind: 'message',
          sourceSessionId: null,
          title: 'Tests',
          isFallbackId: false,
          branch: null,
          commitSummary: null,
          diffStat: null,
          checklistProgress: null,
          pullRequest: null,
          pullRequests: [],
          summary: 'Need a fixture decision.',
        },
      ]);
      expect(parsed?.stillRunning).toEqual([
        { sessionId: null, title: 'Docs' },
        { sessionId: null, title: 'Polish' },
      ]);
    });

    it('still parses legacy Bot wake lines that include id: cs_* metadata', () => {
      const contentMd = [
        '## Agent Updates for @em',
        '- [Completed] API (id: cs_api-1 · branch: singularity/api)',
        '  Summary: Done.',
        'Still running managed roots: Docs (cs_docs-2, running)',
      ].join('\n');

      const parsed = parseWakePromptContent(contentMd);
      expect(parsed?.entries[0]).toMatchObject({
        kind: 'completed',
        sourceSessionId: 'cs_api-1',
        title: 'API',
        branch: 'singularity/api',
        summary: 'Done.',
      });
      expect(parsed?.stillRunning).toEqual([{ sessionId: 'cs_docs-2', title: 'Docs' }]);
    });

    it('hydrates missing session ids from unique titles for open-session actions', () => {
      const parsed = parseWakePromptContent(
        ['## Agent Updates for @em', '- [Completed] API', '  Summary: Done.'].join('\n'),
      );
      expect(parsed).not.toBeNull();
      const hydrated = resolveWakeSessionIds(
        parsed!,
        (title) =>
          uniqueSessionIdForTitle(
            [
              { id: 'cs_api-1', title: 'API' },
              { id: 'cs_ui-2', title: 'UI' },
            ],
            title,
          ),
        (id) => (id === 'cs_api-1' ? 'API' : null),
      );
      expect(hydrated.entries[0]?.sourceSessionId).toBe('cs_api-1');
      expect(hydrated.entries[0]?.title).toBe('API');
      expect(
        uniqueSessionIdForTitle(
          [
            { id: 'cs_a', title: 'API' },
            { id: 'cs_b', title: 'API' },
          ],
          'API',
        ),
      ).toBeNull();
    });
  });

  describe('summary helpers', () => {
    it('demotes headings and strips horizontal rules outside code fences', () => {
      const input = [
        '## Summary',
        'Shipped commit `abc1234` in https://github.com/acme/repo/pull/12.',
        '---',
        '```md',
        '## Kept Inside Fence',
        '---',
        '```',
      ].join('\n');

      expect(normalizeWakeSummaryMarkdown(input)).toBe(
        [
          '**Summary**',
          'Shipped commit `abc1234` in https://github.com/acme/repo/pull/12.',
          '',
          '```md',
          '## Kept Inside Fence',
          '---',
          '```',
        ].join('\n'),
      );
    });

    it('identifies long or multi-line summaries for collapsing', () => {
      expect(shouldCollapseWakeSummary('Short summary.')).toBe(false);
      expect(shouldCollapseWakeSummary('Line 1\nLine 2')).toBe(false);
      expect(shouldCollapseWakeSummary('Line 1\nLine 2\nLine 3')).toBe(true);
      expect(shouldCollapseWakeSummary('a'.repeat(181))).toBe(true);
    });
  });
});
