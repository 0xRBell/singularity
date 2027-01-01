import { afterEach, describe, expect, it } from 'vitest';
import type { Conversation } from '@singularity/contracts';
import { conversationsStore } from './stores/conversations.svelte';
import { uiStore } from './stores/ui.svelte';

const NOW = '2026-12-30T12:00:00.000Z';

function conversation(
  overrides: Partial<Conversation> & Pick<Conversation, 'id' | 'kind' | 'title'>,
): Conversation {
  return {
    workspaceId: 'ws_1',
    topic: '',
    parentConversationId: null,
    parentMessageId: null,
    defaultResponderBotId: null,
    archivedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

const channelA = conversation({ id: 'chan_a', kind: 'channel', title: 'alpha' });
const channelB = conversation({ id: 'chan_b', kind: 'channel', title: 'beta' });
const threadA1 = conversation({
  id: 'thr_a1',
  kind: 'thread',
  title: 'Alpha Thread One',
  parentConversationId: 'chan_a',
  parentMessageId: 'msg_a1',
});
const threadB1 = conversation({
  id: 'thr_b1',
  kind: 'thread',
  title: 'Beta Thread One',
  parentConversationId: 'chan_b',
  parentMessageId: 'msg_b1',
});

function resetStores(): void {
  conversationsStore.conversations = [channelA, channelB, threadA1, threadB1];
  uiStore.threadWorkingSetByParentId = {};
  uiStore.threadActivityById = {};
  uiStore.threadTabCapNotice = false;
  uiStore.threadPickerNonce = 0;
  uiStore.selectedBotId = null;
  uiStore.selectedConversationId = null;
  uiStore.activeThreadId = null;
  uiStore.inspectorOpen = false;
  uiStore.inspectorTab = 'details';
  uiStore.sessionsScopeConversationId = null;
  uiStore.activeView = 'chat';
}

afterEach(() => {
  resetStores();
});

describe('uiStore Thread working set', () => {
  it('opens a Thread only when the selected parent matches', () => {
    resetStores();
    uiStore.selectChannel('chan_a');

    expect(uiStore.openThread('missing', 'chan_a')).toEqual({
      opened: false,
      reason: 'missing_parent',
    });
    expect(uiStore.openThread('chan_a', 'chan_a')).toEqual({
      opened: false,
      reason: 'parent_mismatch',
    });
    expect(uiStore.openThread('thr_b1', 'chan_a')).toEqual({
      opened: false,
      reason: 'parent_mismatch',
    });
    expect(uiStore.openThread('thr_a1', 'chan_b')).toEqual({
      opened: false,
      reason: 'parent_mismatch',
    });

    expect(uiStore.openThread('thr_a1', 'chan_a')).toEqual({ opened: true });
    expect(uiStore.activeThreadId).toBe('thr_a1');
    expect(uiStore.getOpenThreadIds('chan_a')).toEqual(['thr_a1']);
    expect(uiStore.inspectorTab).toBe('thread');
  });

  it('clears the cap notice and stale picker request when the parent changes', () => {
    resetStores();
    const extras = Array.from({ length: 6 }, (_, index) =>
      conversation({
        id: `thr_cap_${index}`,
        kind: 'thread',
        title: `Cap ${index}`,
        parentConversationId: 'chan_a',
        parentMessageId: `msg_cap_${index}`,
      }),
    );
    conversationsStore.conversations = [channelA, channelB, threadA1, threadB1, ...extras];
    uiStore.selectChannel('chan_a');
    for (const thread of extras) {
      expect(uiStore.openThread(thread.id, 'chan_a').opened).toBe(true);
    }
    expect(uiStore.openThread('thr_a1', 'chan_a')).toEqual({ opened: false, reason: 'cap' });
    expect(uiStore.threadTabCapNotice).toBe(true);
    expect(uiStore.consumeThreadPickerRequest()).toBe(true);

    uiStore.threadTabCapNotice = true;
    uiStore.threadPickerNonce += 1;
    uiStore.selectChannel('chan_b');

    expect(uiStore.threadTabCapNotice).toBe(false);
    expect(uiStore.consumeThreadPickerRequest()).toBe(false);
    expect(uiStore.getOpenThreadIds('chan_a')).toHaveLength(6);
    expect(uiStore.activeThreadId).toBeNull();
    expect(uiStore.inspectorTab).toBe('details');
  });

  it('closes the previous Thread in the Inspector when switching conversations', () => {
    resetStores();
    uiStore.selectChannel('chan_a');
    expect(uiStore.openThread('thr_a1', 'chan_a')).toEqual({ opened: true });
    expect(uiStore.inspectorOpen).toBe(true);
    expect(uiStore.inspectorTab).toBe('thread');
    expect(uiStore.activeThreadId).toBe('thr_a1');

    uiStore.selectChannel('chan_b');
    expect(uiStore.inspectorTab).toBe('details');
    expect(uiStore.activeThreadId).toBeNull();
    expect(uiStore.getOpenThreadIds('chan_a')).toEqual(['thr_a1']);

    uiStore.selectChannel('chan_a');
    expect(uiStore.openThread('thr_a1', 'chan_a')).toEqual({ opened: true });
    uiStore.selectBotChat('bot_1', 'dm_1');
    expect(uiStore.inspectorTab).toBe('details');
    expect(uiStore.activeThreadId).toBeNull();
  });

  it('keeps the Thread Inspector open when reselecting the same conversation', () => {
    resetStores();
    uiStore.selectChannel('chan_a');
    expect(uiStore.openThread('thr_a1', 'chan_a')).toEqual({ opened: true });

    uiStore.selectChannel('chan_a');
    expect(uiStore.inspectorTab).toBe('thread');
    expect(uiStore.activeThreadId).toBe('thr_a1');
  });
});
