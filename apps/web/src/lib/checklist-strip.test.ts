import { describe, expect, it } from 'vitest';
import type { Checklist } from '@singularity/contracts';
import {
  buildChecklistStripSummary,
  canDismissChecklist,
  resolveChecklistExpanded,
  shouldAutoCollapseOnUpdate,
  shouldResetChecklistManualExpanded,
} from './checklist-strip';

function makeChecklist(items: Checklist['items']): Checklist {
  return {
    items,
    actorBotId: 'bot_1',
    actorBotSlug: 'builder',
    turnId: 'turn_1',
    updatedAt: '2026-12-22T12:00:00.000Z',
  };
}

describe('buildChecklistStripSummary', () => {
  it('returns null when checklist is null, undefined, or empty', () => {
    expect(buildChecklistStripSummary(null)).toBeNull();
    expect(buildChecklistStripSummary(undefined)).toBeNull();
    expect(buildChecklistStripSummary(makeChecklist([]))).toBeNull();
  });

  it('prefers the first in_progress item as previewText for open checklists', () => {
    const checklist = makeChecklist([
      { title: 'Add schemas', status: 'completed' },
      { title: 'Wire daemon routes', status: 'pending' },
      { title: 'Build ChecklistStrip', status: 'in_progress' },
      { title: 'Run verification', status: 'pending' },
    ]);

    expect(buildChecklistStripSummary(checklist)).toEqual({
      totalCount: 4,
      resolvedCount: 1,
      isResolved: false,
      previewText: 'Build ChecklistStrip',
    });
  });

  it('falls back to first pending or failed item when no item is in_progress', () => {
    const pendingChecklist = makeChecklist([
      { title: 'Step 1', status: 'completed' },
      { title: 'Step 2', status: 'skipped' },
      { title: 'Step 3', status: 'pending' },
      { title: 'Step 4', status: 'failed' },
    ]);

    expect(buildChecklistStripSummary(pendingChecklist)).toEqual({
      totalCount: 4,
      resolvedCount: 2,
      isResolved: false,
      previewText: 'Step 3',
    });

    const failedChecklist = makeChecklist([
      { title: 'Step 1', status: 'completed' },
      { title: 'Step 2', status: 'failed' },
    ]);

    expect(buildChecklistStripSummary(failedChecklist)).toEqual({
      totalCount: 2,
      resolvedCount: 1,
      isResolved: false,
      previewText: 'Step 2',
    });
  });

  it('returns "All N done" when every item is completed or skipped', () => {
    const resolved = makeChecklist([
      { title: 'Step 1', status: 'completed' },
      { title: 'Step 2', status: 'skipped' },
      { title: 'Step 3', status: 'completed' },
    ]);

    expect(buildChecklistStripSummary(resolved)).toEqual({
      totalCount: 3,
      resolvedCount: 3,
      isResolved: true,
      previewText: 'All 3 done',
    });
  });
});

describe('resolveChecklistExpanded', () => {
  it('defaults to expanded on main canvas when open, collapsed when compact or resolved', () => {
    expect(
      resolveChecklistExpanded({ manualExpanded: null, compact: false, isResolved: false }),
    ).toBe(true);
    expect(
      resolveChecklistExpanded({ manualExpanded: null, compact: true, isResolved: false }),
    ).toBe(false);
    expect(
      resolveChecklistExpanded({ manualExpanded: null, compact: false, isResolved: true }),
    ).toBe(false);
    expect(
      resolveChecklistExpanded({ manualExpanded: null, compact: true, isResolved: true }),
    ).toBe(false);
  });

  it('respects explicit manualExpanded override regardless of compact or resolved state', () => {
    expect(
      resolveChecklistExpanded({ manualExpanded: false, compact: false, isResolved: false }),
    ).toBe(false);
    expect(
      resolveChecklistExpanded({ manualExpanded: true, compact: true, isResolved: false }),
    ).toBe(true);
    expect(
      resolveChecklistExpanded({ manualExpanded: true, compact: false, isResolved: true }),
    ).toBe(true);
  });
});

describe('shouldAutoCollapseOnUpdate', () => {
  it('returns true only when transitioning from open (false) to resolved (true)', () => {
    expect(shouldAutoCollapseOnUpdate(false, true)).toBe(true);
    expect(shouldAutoCollapseOnUpdate(null, true)).toBe(false);
    expect(shouldAutoCollapseOnUpdate(true, true)).toBe(false);
    expect(shouldAutoCollapseOnUpdate(false, false)).toBe(false);
    expect(shouldAutoCollapseOnUpdate(true, false)).toBe(false);
  });
});

describe('shouldResetChecklistManualExpanded', () => {
  it('resets manualExpanded when resetKey changes', () => {
    expect(
      shouldResetChecklistManualExpanded({
        prevResetKey: 'conv_1',
        nextResetKey: 'conv_2',
        prevHadChecklist: true,
        nextHadChecklist: true,
        prevResolved: false,
        nextResolved: false,
      }),
    ).toBe(true);
  });

  it('resets manualExpanded when going from empty to non-empty or open to resolved', () => {
    expect(
      shouldResetChecklistManualExpanded({
        prevResetKey: 'conv_1',
        nextResetKey: 'conv_1',
        prevHadChecklist: false,
        nextHadChecklist: true,
        prevResolved: null,
        nextResolved: false,
      }),
    ).toBe(true);

    expect(
      shouldResetChecklistManualExpanded({
        prevResetKey: 'conv_1',
        nextResetKey: 'conv_1',
        prevHadChecklist: true,
        nextHadChecklist: true,
        prevResolved: false,
        nextResolved: true,
      }),
    ).toBe(true);
  });

  it('preserves manualExpanded during steady open updates on the same resetKey', () => {
    expect(
      shouldResetChecklistManualExpanded({
        prevResetKey: 'conv_1',
        nextResetKey: 'conv_1',
        prevHadChecklist: true,
        nextHadChecklist: true,
        prevResolved: false,
        nextResolved: false,
      }),
    ).toBe(false);

    expect(
      shouldResetChecklistManualExpanded({
        prevResetKey: 'conv_1',
        nextResetKey: 'conv_1',
        prevHadChecklist: true,
        nextHadChecklist: true,
        prevResolved: true,
        nextResolved: true,
      }),
    ).toBe(false);
  });
});

describe('canDismissChecklist', () => {
  it('hides dismiss while running or without an onDismiss handler, and shows it when idle', () => {
    expect(canDismissChecklist({ isRunning: true, hasOnDismiss: true })).toBe(false);
    expect(canDismissChecklist({ isRunning: false, hasOnDismiss: false })).toBe(false);
    expect(canDismissChecklist({ isRunning: true, hasOnDismiss: false })).toBe(false);
    expect(canDismissChecklist({ isRunning: false, hasOnDismiss: true })).toBe(true);
  });
});
