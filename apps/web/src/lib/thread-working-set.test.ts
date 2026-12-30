import { describe, expect, it } from 'vitest';
import {
  activateThreadInSet,
  closeThreadInSet,
  emptyThreadWorkingSet,
  findParentIdForThread,
  openThreadInSet,
  pruneThreadWorkingSets,
  THREAD_TAB_CAP,
  writeThreadWorkingSet,
  type ThreadWorkingSet,
} from './thread-working-set';

function setOf(...ids: string[]): ThreadWorkingSet {
  return {
    openThreadIds: [...ids],
    activeThreadId: ids[ids.length - 1] ?? null,
  };
}

describe('thread working set', () => {
  it('opens a Thread by appending and focusing it', () => {
    const result = openThreadInSet(emptyThreadWorkingSet(), 'thr_a');
    expect(result.opened).toBe(true);
    expect(result.next).toEqual({ openThreadIds: ['thr_a'], activeThreadId: 'thr_a' });
  });

  it('focuses an already-open Thread without duplicating it', () => {
    const result = openThreadInSet(setOf('thr_a', 'thr_b'), 'thr_a');
    expect(result.opened).toBe(true);
    expect(result.next.openThreadIds).toEqual(['thr_a', 'thr_b']);
    expect(result.next.activeThreadId).toBe('thr_a');
  });

  it('closes the active Thread and focuses the previous neighbor', () => {
    const next = closeThreadInSet(
      { openThreadIds: ['thr_a', 'thr_b', 'thr_c'], activeThreadId: 'thr_b' },
      'thr_b',
    );
    expect(next).toEqual({ openThreadIds: ['thr_a', 'thr_c'], activeThreadId: 'thr_a' });
  });

  it('closes the first active Thread and focuses the next neighbor', () => {
    const next = closeThreadInSet(
      { openThreadIds: ['thr_a', 'thr_b'], activeThreadId: 'thr_a' },
      'thr_a',
    );
    expect(next).toEqual({ openThreadIds: ['thr_b'], activeThreadId: 'thr_b' });
  });

  it('closes the last remaining Thread and leaves the set empty', () => {
    const next = closeThreadInSet(setOf('thr_a'), 'thr_a');
    expect(next).toEqual({ openThreadIds: [], activeThreadId: null });
  });

  it('closes an inactive Thread without changing the active tab', () => {
    const next = closeThreadInSet(
      { openThreadIds: ['thr_a', 'thr_b', 'thr_c'], activeThreadId: 'thr_c' },
      'thr_a',
    );
    expect(next).toEqual({ openThreadIds: ['thr_b', 'thr_c'], activeThreadId: 'thr_c' });
  });

  it('refuses a new Thread at the cap and still focuses an already-open Thread', () => {
    const ids = Array.from({ length: THREAD_TAB_CAP }, (_, i) => `thr_${i + 1}`);
    const full = setOf(...ids);
    const refused = openThreadInSet(full, 'thr_extra');
    expect(refused.opened).toBe(false);
    expect(refused.reason).toBe('cap');
    expect(refused.next.openThreadIds).toEqual(ids);
    expect(refused.next.activeThreadId).toBe(`thr_${THREAD_TAB_CAP}`);

    const focused = openThreadInSet(full, 'thr_1');
    expect(focused.opened).toBe(true);
    expect(focused.next.openThreadIds).toEqual(ids);
    expect(focused.next.activeThreadId).toBe('thr_1');
  });

  it('prunes deleted Threads, empty parents, and missing parent keys', () => {
    const pruned = pruneThreadWorkingSets(
      {
        chan_a: { openThreadIds: ['thr_a', 'thr_gone'], activeThreadId: 'thr_gone' },
        chan_b: { openThreadIds: ['thr_b'], activeThreadId: 'thr_b' },
        chan_deleted: { openThreadIds: ['thr_c'], activeThreadId: 'thr_c' },
        chan_empty: { openThreadIds: ['thr_gone'], activeThreadId: 'thr_gone' },
      },
      new Set(['thr_a', 'thr_b']),
      new Set(['chan_a', 'chan_b', 'chan_empty']),
    );
    expect(pruned).toEqual({
      chan_a: { openThreadIds: ['thr_a'], activeThreadId: 'thr_a' },
      chan_b: { openThreadIds: ['thr_b'], activeThreadId: 'thr_b' },
    });
  });

  it('keeps parent A and parent B working sets independent', () => {
    let sets: Record<string, ThreadWorkingSet> = {};
    sets = writeThreadWorkingSet(
      sets,
      'chan_a',
      openThreadInSet(emptyThreadWorkingSet(), 'thr_a').next,
    );
    sets = writeThreadWorkingSet(
      sets,
      'chan_b',
      openThreadInSet(emptyThreadWorkingSet(), 'thr_b').next,
    );
    sets = writeThreadWorkingSet(
      sets,
      'chan_a',
      openThreadInSet(sets.chan_a ?? emptyThreadWorkingSet(), 'thr_a2').next,
    );

    expect(sets.chan_a).toEqual({
      openThreadIds: ['thr_a', 'thr_a2'],
      activeThreadId: 'thr_a2',
    });
    expect(sets.chan_b).toEqual({ openThreadIds: ['thr_b'], activeThreadId: 'thr_b' });
    expect(findParentIdForThread(sets, 'thr_a2')).toBe('chan_a');
    expect(findParentIdForThread(sets, 'thr_b')).toBe('chan_b');

    sets = writeThreadWorkingSet(sets, 'chan_a', closeThreadInSet(sets.chan_a!, 'thr_a2'));
    expect(sets.chan_a).toEqual({ openThreadIds: ['thr_a'], activeThreadId: 'thr_a' });
    expect(sets.chan_b?.activeThreadId).toBe('thr_b');
  });

  it('activates an open Thread without changing tab order', () => {
    const next = activateThreadInSet(setOf('thr_a', 'thr_b'), 'thr_a');
    expect(next).toEqual({ openThreadIds: ['thr_a', 'thr_b'], activeThreadId: 'thr_a' });
  });
});
