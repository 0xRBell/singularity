import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Message } from '@singularity/contracts';
import { daemonClient } from '../api/client';
import { conversationsStore } from './conversations.svelte';

const NOW = '2026-12-30T12:00:00.000Z';

function makeMsg(overrides: Partial<Message> & Pick<Message, 'id'>): Message {
  return {
    workspaceId: 'ws_1',
    conversationId: 'conv_1',
    actor: { kind: 'bot', id: 'bot_1', displayName: 'Builder' },
    turnId: 'turn_1',
    providerProfileId: 'prof_1',
    status: 'completed',
    contentMd: '',
    blocks: [],
    createdAt: NOW,
    updatedAt: NOW,
    traceId: null,
    hopCount: 0,
    parentDelegationId: null,
    ...overrides,
  };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function resetStore(): void {
  conversationsStore.messagesByConversation = {};
  conversationsStore.nextCursorByConversation = {};
  conversationsStore.loadingByConversation = {};
  conversationsStore.loadingOlderByConversation = {};
  conversationsStore.queuedTurnsByConversation = {};
  conversationsStore.activeTurnByConversation = {};
  conversationsStore.activeTurnsByConversation = {};
}

afterEach(() => {
  vi.restoreAllMocks();
  resetStore();
});

describe('conversationsStore message loading races', () => {
  it('keeps older pages when loadMessages refreshes the latest window', async () => {
    resetStore();
    const older = makeMsg({
      id: 'msg_old',
      actor: { kind: 'human', id: 'local-owner' },
      turnId: null,
      contentMd: 'older page',
      createdAt: '2026-12-30T11:00:00.000Z',
    });
    const latest = makeMsg({
      id: 'msg_latest',
      contentMd: 'latest',
      createdAt: '2026-12-30T12:00:00.000Z',
    });
    conversationsStore.messagesByConversation = { conv_1: [older, latest] };
    conversationsStore.nextCursorByConversation = { conv_1: 'msg_old' };

    vi.spyOn(daemonClient, 'listMessages').mockResolvedValue({
      messages: [latest],
      nextCursor: 'msg_latest',
    });

    await conversationsStore.loadMessages('conv_1');

    expect(conversationsStore.messagesByConversation.conv_1?.map((m) => m.id)).toEqual([
      'msg_old',
      'msg_latest',
    ]);
    expect(conversationsStore.nextCursorByConversation.conv_1).toBe('msg_old');
  });

  it('keeps in-flight WS deltas that arrive while loadMessages is pending', async () => {
    resetStore();
    const pending = deferred<{ messages: Message[]; nextCursor: string | null }>();
    vi.spyOn(daemonClient, 'listMessages').mockReturnValue(pending.promise);

    const loadPromise = conversationsStore.loadMessages('conv_1');
    conversationsStore.messagesByConversation = {
      conv_1: [
        makeMsg({
          id: 'msg_live',
          status: 'streaming',
          contentMd: 'hello from websocket delta',
          createdAt: '2026-12-30T12:01:00.000Z',
        }),
      ],
    };

    pending.resolve({
      messages: [
        makeMsg({
          id: 'msg_live',
          status: 'streaming',
          contentMd: 'hello',
          createdAt: '2026-12-30T12:01:00.000Z',
        }),
      ],
      nextCursor: null,
    });
    await loadPromise;

    expect(conversationsStore.messagesByConversation.conv_1).toEqual([
      expect.objectContaining({
        id: 'msg_live',
        contentMd: 'hello from websocket delta',
        status: 'streaming',
      }),
    ]);
  });

  it('ignores a stale loadMessages response after a newer load starts', async () => {
    resetStore();
    const first = deferred<{ messages: Message[]; nextCursor: string | null }>();
    const second = deferred<{ messages: Message[]; nextCursor: string | null }>();
    vi.spyOn(daemonClient, 'listMessages')
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    const firstLoad = conversationsStore.loadMessages('conv_1');
    const secondLoad = conversationsStore.loadMessages('conv_1');

    second.resolve({
      messages: [makeMsg({ id: 'msg_new', contentMd: 'fresh' })],
      nextCursor: null,
    });
    await secondLoad;

    first.resolve({
      messages: [makeMsg({ id: 'msg_stale', contentMd: 'stale' })],
      nextCursor: 'msg_stale',
    });
    await firstLoad;

    expect(conversationsStore.messagesByConversation.conv_1?.map((m) => m.id)).toEqual(['msg_new']);
    expect(conversationsStore.nextCursorByConversation.conv_1).toBeNull();
    expect(conversationsStore.loadingByConversation.conv_1).toBe(false);
  });

  it('merges an older page into messages that changed while the request was in flight', async () => {
    resetStore();
    const latest = makeMsg({
      id: 'msg_latest',
      contentMd: 'latest',
      createdAt: '2026-12-30T12:00:00.000Z',
    });
    conversationsStore.messagesByConversation = { conv_1: [latest] };
    conversationsStore.nextCursorByConversation = { conv_1: 'msg_latest' };

    const pending = deferred<{ messages: Message[]; nextCursor: string | null }>();
    vi.spyOn(daemonClient, 'listMessages').mockReturnValue(pending.promise);

    const olderLoad = conversationsStore.loadOlderMessages('conv_1');
    conversationsStore.messagesByConversation = {
      conv_1: [
        latest,
        makeMsg({
          id: 'msg_ws',
          status: 'streaming',
          contentMd: 'arrived during pagination',
          createdAt: '2026-12-30T12:01:00.000Z',
        }),
      ],
    };

    pending.resolve({
      messages: [
        makeMsg({
          id: 'msg_old',
          actor: { kind: 'human', id: 'local-owner' },
          turnId: null,
          contentMd: 'older page',
          createdAt: '2026-12-30T11:00:00.000Z',
        }),
      ],
      nextCursor: null,
    });
    await olderLoad;

    expect(conversationsStore.messagesByConversation.conv_1?.map((m) => m.id)).toEqual([
      'msg_old',
      'msg_latest',
      'msg_ws',
    ]);
  });
});
