import { describe, expect, it } from 'vitest';
import {
  areChecklistItemsEqual,
  ChecklistItemSchema,
  ChecklistItemStatusSchema,
  ChecklistSchema,
  CodeSessionChecklistUpdatedPayloadSchema,
  CodeSessionSchema,
  ConversationChecklistUpdatedPayloadSchema,
  ConversationSchema,
  countResolvedChecklistItems,
  finalizeChecklistInFlight,
  isChecklistItemResolved,
  isChecklistResolved,
  MessageBlockSchema,
  TurnEventSchema,
  WsEventTypeSchema,
  type Checklist,
  type ChecklistItem,
} from './index.js';

describe('checklists contracts and helpers', () => {
  const now = '2026-12-22T12:00:00.000Z';
  const later = '2026-12-22T12:05:00.000Z';

  it('accepts all five ChecklistItemStatus values and rejects invalid ones', () => {
    for (const status of ['pending', 'in_progress', 'completed', 'skipped', 'failed'] as const) {
      expect(ChecklistItemStatusSchema.parse(status)).toBe(status);
      expect(ChecklistItemSchema.parse({ title: 'Do work', status })).toEqual({
        title: 'Do work',
        status,
      });
    }
    expect(ChecklistItemStatusSchema.safeParse('running').success).toBe(false);
    expect(ChecklistItemSchema.safeParse({ title: '', status: 'pending' }).success).toBe(false);
  });

  it('ChecklistSchema rejects empty items array and defaults nullable metadata fields', () => {
    expect(
      ChecklistSchema.safeParse({
        items: [],
        updatedAt: now,
      }).success,
    ).toBe(false);

    const parsed = ChecklistSchema.parse({
      items: [{ title: 'Inspect codebase', status: 'in_progress' }],
      updatedAt: now,
    });
    expect(parsed).toEqual({
      items: [{ title: 'Inspect codebase', status: 'in_progress' }],
      actorBotId: null,
      actorBotSlug: null,
      turnId: null,
      updatedAt: now,
    });
  });

  it('isChecklistItemResolved and isChecklistResolved return true only when all items are completed or skipped', () => {
    expect(isChecklistItemResolved('completed')).toBe(true);
    expect(isChecklistItemResolved('skipped')).toBe(true);
    expect(isChecklistItemResolved('pending')).toBe(false);
    expect(isChecklistItemResolved('in_progress')).toBe(false);
    expect(isChecklistItemResolved('failed')).toBe(false);

    expect(isChecklistResolved(null)).toBe(false);
    expect(isChecklistResolved(undefined)).toBe(false);

    const allResolved: Checklist = {
      items: [
        { title: 'Step 1', status: 'completed' },
        { title: 'Step 2', status: 'skipped' },
      ],
      actorBotId: null,
      actorBotSlug: null,
      turnId: 'turn_1',
      updatedAt: now,
    };
    expect(isChecklistResolved(allResolved)).toBe(true);
    expect(countResolvedChecklistItems(allResolved)).toBe(2);

    for (const openStatus of ['pending', 'in_progress', 'failed'] as const) {
      const open: Checklist = {
        items: [
          { title: 'Step 1', status: 'completed' },
          { title: 'Step 2', status: openStatus },
          { title: 'Step 3', status: 'skipped' },
        ],
        actorBotId: 'bot_1',
        actorBotSlug: 'builder',
        turnId: 'turn_2',
        updatedAt: now,
      };
      expect(isChecklistResolved(open)).toBe(false);
      expect(countResolvedChecklistItems(open)).toBe(2);
    }
  });

  it('finalizeChecklistInFlight transitions in_progress items without mutating input and returns null when unchanged', () => {
    const checklist: Checklist = {
      items: [
        { title: 'Done', status: 'completed' },
        { title: 'Running', status: 'in_progress' },
        { title: 'Skipped', status: 'skipped' },
        { title: 'Failed', status: 'failed' },
        { title: 'Todo', status: 'pending' },
      ],
      actorBotId: 'bot_1',
      actorBotSlug: 'builder',
      turnId: 'turn_1',
      updatedAt: now,
    };

    const pendingResult = finalizeChecklistInFlight(checklist, 'pending', later);
    expect(pendingResult).toEqual({
      ...checklist,
      items: [
        { title: 'Done', status: 'completed' },
        { title: 'Running', status: 'pending' },
        { title: 'Skipped', status: 'skipped' },
        { title: 'Failed', status: 'failed' },
        { title: 'Todo', status: 'pending' },
      ],
      updatedAt: later,
    });
    // Original checklist and its item objects remain untouched
    expect(checklist.items[1]?.status).toBe('in_progress');
    expect(checklist.updatedAt).toBe(now);

    const failedResult = finalizeChecklistInFlight(checklist, 'failed', later);
    expect(failedResult?.items[1]?.status).toBe('failed');
    expect(failedResult?.updatedAt).toBe(later);

    const noInFlight: Checklist = {
      items: [
        { title: 'Done', status: 'completed' },
        { title: 'Pending', status: 'pending' },
        { title: 'Skipped', status: 'skipped' },
        { title: 'Failed', status: 'failed' },
      ],
      actorBotId: null,
      actorBotSlug: null,
      turnId: null,
      updatedAt: now,
    };
    expect(finalizeChecklistInFlight(noInFlight, 'pending', later)).toBeNull();
    expect(finalizeChecklistInFlight(noInFlight, 'failed', later)).toBeNull();
  });

  it('areChecklistItemsEqual compares exact order, title, and status', () => {
    const a: ChecklistItem[] = [
      { title: 'One', status: 'completed' },
      { title: 'Two', status: 'in_progress' },
    ];
    const b: ChecklistItem[] = [
      { title: 'One', status: 'completed' },
      { title: 'Two', status: 'in_progress' },
    ];
    expect(areChecklistItemsEqual(a, b)).toBe(true);
    expect(areChecklistItemsEqual([], [])).toBe(true);
    expect(areChecklistItemsEqual(a, [{ title: 'One', status: 'completed' }])).toBe(false);
    expect(
      areChecklistItemsEqual(a, [
        { title: 'One', status: 'completed' },
        { title: 'Two', status: 'pending' },
      ]),
    ).toBe(false);
    expect(
      areChecklistItemsEqual(a, [
        { title: 'Two', status: 'in_progress' },
        { title: 'One', status: 'completed' },
      ]),
    ).toBe(false);
  });

  it('wires checklists into Conversation, CodeSession, MessageBlock plan, TurnEvent plan.updated, and WS events', () => {
    const sampleChecklist: Checklist = {
      items: [
        { title: 'Step A', status: 'completed' },
        { title: 'Step B', status: 'skipped' },
      ],
      actorBotId: 'bot_1',
      actorBotSlug: 'builder',
      turnId: 'turn_1',
      updatedAt: now,
    };

    const conv = ConversationSchema.parse({
      id: 'conv_1',
      workspaceId: 'ws_1',
      kind: 'channel',
      title: 'general',
      checklist: sampleChecklist,
      createdAt: now,
      updatedAt: now,
    });
    expect(conv.checklist).toEqual(sampleChecklist);

    const cs = CodeSessionSchema.parse({
      id: 'cs_1',
      workspaceId: 'ws_1',
      title: 'Implement checklists',
      slug: 'implement-checklists',
      providerProfileId: 'prof_1',
      checklist: sampleChecklist,
      createdAt: now,
      updatedAt: now,
    });
    expect(cs.checklist).toEqual(sampleChecklist);

    expect(
      MessageBlockSchema.parse({
        kind: 'plan',
        steps: [{ title: 'Skip optional step', status: 'skipped' }],
      }),
    ).toEqual({
      kind: 'plan',
      steps: [{ title: 'Skip optional step', status: 'skipped' }],
    });

    expect(
      TurnEventSchema.parse({
        type: 'plan.updated',
        steps: [{ title: 'Skip optional step', status: 'skipped' }],
      }),
    ).toEqual({
      type: 'plan.updated',
      steps: [{ title: 'Skip optional step', status: 'skipped' }],
    });

    expect(WsEventTypeSchema.parse('conversation.checklist_updated')).toBe(
      'conversation.checklist_updated',
    );
    expect(WsEventTypeSchema.parse('code_session.checklist_updated')).toBe(
      'code_session.checklist_updated',
    );

    expect(
      ConversationChecklistUpdatedPayloadSchema.parse({
        conversationId: 'conv_1',
        checklist: sampleChecklist,
      }),
    ).toEqual({
      conversationId: 'conv_1',
      checklist: sampleChecklist,
    });
    expect(
      ConversationChecklistUpdatedPayloadSchema.parse({
        conversationId: 'conv_1',
        checklist: null,
      }),
    ).toEqual({
      conversationId: 'conv_1',
      checklist: null,
    });
    expect(
      CodeSessionChecklistUpdatedPayloadSchema.parse({
        codeSessionId: 'cs_1',
        checklist: sampleChecklist,
      }),
    ).toEqual({
      codeSessionId: 'cs_1',
      checklist: sampleChecklist,
    });
  });
});
