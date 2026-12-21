import type { CodeMessage, Message } from '@singularity/contracts';
import { describe, expect, it } from 'vitest';
import {
  createPromptHistoryState,
  extractCodePromptHistory,
  extractPromptHistory,
  isCaretOnFirstLine,
  isCaretOnLastLine,
  stepPromptHistory,
} from './prompt-history';

function makeMessage(
  id: string,
  kind: Message['actor']['kind'],
  contentMd: string,
): Message {
  const now = new Date().toISOString();
  return {
    id,
    workspaceId: 'ws_1',
    conversationId: 'conv_1',
    actor: { kind, id: kind === 'human' ? 'human_1' : 'bot_1' },
    turnId: kind === 'bot' ? `turn_${id}` : null,
    providerProfileId: null,
    model: null,
    reasoningLevel: null,
    status: 'completed',
    contentMd,
    blocks: [],
    traceId: null,
    hopCount: 0,
    parentDelegationId: null,
    createdAt: now,
    updatedAt: now,
  };
}

describe('prompt-history helpers', () => {
  it('extracts non-empty human prompts oldest-to-newest and collapses consecutive duplicates', () => {
    const messages: Message[] = [
      makeMessage('m1', 'human', 'first prompt'),
      makeMessage('m2', 'bot', 'bot reply'),
      makeMessage('m3', 'human', '   '),
      makeMessage('m4', 'human', 'first prompt'),
      makeMessage('m5', 'routine', 'routine trigger'),
      makeMessage('m6', 'human', 'second prompt'),
      makeMessage('m7', 'human', 'first prompt'),
    ];

    expect(extractPromptHistory(messages)).toEqual([
      'first prompt',
      'second prompt',
      'first prompt',
    ]);
  });

  it('detects first and last line caret positions accurately', () => {
    const text = 'line one\nline two\nline three';
    expect(isCaretOnFirstLine(text, 0)).toBe(true);
    expect(isCaretOnFirstLine(text, 8)).toBe(true);
    expect(isCaretOnFirstLine(text, 9)).toBe(false);

    expect(isCaretOnLastLine(text, text.length)).toBe(true);
    expect(isCaretOnLastLine(text, 18)).toBe(true);
    expect(isCaretOnLastLine(text, 17)).toBe(false);
  });

  it('steps backward with ArrowUp, preserves draft, and restores draft on ArrowDown', () => {
    const entries = ['first ask', 'second ask', 'third ask'];
    let state = createPromptHistoryState();

    // Pressing ArrowDown when not browsing history is ignored
    const idleDown = stepPromptHistory({
      direction: 'down',
      entries,
      state,
      currentText: 'draft in progress',
      selectionStart: 17,
      selectionEnd: 17,
    });
    expect(idleDown.handled).toBe(false);

    // ArrowUp enters history at newest entry and preserves draft
    const up1 = stepPromptHistory({
      direction: 'up',
      entries,
      state,
      currentText: 'draft in progress',
      selectionStart: 17,
      selectionEnd: 17,
    });
    expect(up1.handled).toBe(true);
    expect(up1.nextText).toBe('third ask');
    expect(up1.nextCursorPos).toBe('third ask'.length);
    state = up1.nextState;

    const up2 = stepPromptHistory({
      direction: 'up',
      entries,
      state,
      currentText: up1.nextText,
      selectionStart: up1.nextCursorPos,
      selectionEnd: up1.nextCursorPos,
    });
    expect(up2.handled).toBe(true);
    expect(up2.nextText).toBe('second ask');
    state = up2.nextState;

    const up3 = stepPromptHistory({
      direction: 'up',
      entries,
      state,
      currentText: up2.nextText,
      selectionStart: up2.nextCursorPos,
      selectionEnd: up2.nextCursorPos,
    });
    expect(up3.handled).toBe(true);
    expect(up3.nextText).toBe('first ask');
    state = up3.nextState;

    // Clamps cleanly at oldest entry
    const up4 = stepPromptHistory({
      direction: 'up',
      entries,
      state,
      currentText: up3.nextText,
      selectionStart: up3.nextCursorPos,
      selectionEnd: up3.nextCursorPos,
    });
    expect(up4.handled).toBe(true);
    expect(up4.nextText).toBe('first ask');
    expect(up4.nextState.index).toBe(0);
    state = up4.nextState;

    // Step back forward to newest, then restore saved draft
    const down1 = stepPromptHistory({
      direction: 'down',
      entries,
      state,
      currentText: up4.nextText,
      selectionStart: up4.nextCursorPos,
      selectionEnd: up4.nextCursorPos,
    });
    expect(down1.nextText).toBe('second ask');
    state = down1.nextState;

    const down2 = stepPromptHistory({
      direction: 'down',
      entries,
      state,
      currentText: down1.nextText,
      selectionStart: down1.nextCursorPos,
      selectionEnd: down1.nextCursorPos,
    });
    expect(down2.nextText).toBe('third ask');
    state = down2.nextState;

    const down3 = stepPromptHistory({
      direction: 'down',
      entries,
      state,
      currentText: down2.nextText,
      selectionStart: down2.nextCursorPos,
      selectionEnd: down2.nextCursorPos,
    });
    expect(down3.handled).toBe(true);
    expect(down3.nextText).toBe('draft in progress');
    expect(down3.nextCursorPos).toBe('draft in progress'.length);
    expect(down3.nextState).toEqual({ index: null, draft: '' });
  });

  it('respects multiline caret position and active text selection without trapping navigation', () => {
    const entries = ['older single', 'multi line\nprompt body'];

    // Does not hijack ArrowUp when caret is on line 2 of a draft
    const draftLine2 = stepPromptHistory({
      direction: 'up',
      entries,
      state: createPromptHistoryState(),
      currentText: 'line 1\nline 2',
      selectionStart: 10,
      selectionEnd: 10,
    });
    expect(draftLine2.handled).toBe(false);

    // Does not hijack when text is selected
    const selected = stepPromptHistory({
      direction: 'up',
      entries,
      state: createPromptHistoryState(),
      currentText: 'hello',
      selectionStart: 0,
      selectionEnd: 5,
    });
    expect(selected.handled).toBe(false);

    // Stepping up into a multiline entry puts caret at 0 so a second ArrowUp keeps walking
    const upToMulti = stepPromptHistory({
      direction: 'up',
      entries,
      state: createPromptHistoryState(),
      currentText: '',
      selectionStart: 0,
      selectionEnd: 0,
    });
    expect(upToMulti.handled).toBe(true);
    expect(upToMulti.nextText).toBe('multi line\nprompt body');
    expect(upToMulti.nextCursorPos).toBe(0);

    // Pressing ArrowDown from line 1 of the multiline entry lets textarea move down a line
    const downInsideMulti = stepPromptHistory({
      direction: 'down',
      entries,
      state: upToMulti.nextState,
      currentText: upToMulti.nextText,
      selectionStart: 0,
      selectionEnd: 0,
    });
    expect(downInsideMulti.handled).toBe(false);

    // Pressing ArrowUp from caret 0 continues cleanly to the older prompt
    const upPastMulti = stepPromptHistory({
      direction: 'up',
      entries,
      state: upToMulti.nextState,
      currentText: upToMulti.nextText,
      selectionStart: upToMulti.nextCursorPos,
      selectionEnd: upToMulti.nextCursorPos,
    });
    expect(upPastMulti.handled).toBe(true);
    expect(upPastMulti.nextText).toBe('older single');

    // Stepping down back into the multiline entry puts caret at end so another ArrowDown restores draft
    const downToMulti = stepPromptHistory({
      direction: 'down',
      entries,
      state: upPastMulti.nextState,
      currentText: upPastMulti.nextText,
      selectionStart: upPastMulti.nextCursorPos,
      selectionEnd: upPastMulti.nextCursorPos,
    });
    expect(downToMulti.handled).toBe(true);
    expect(downToMulti.nextText).toBe('multi line\nprompt body');
    expect(downToMulti.nextCursorPos).toBe('multi line\nprompt body'.length);

    const downToDraft = stepPromptHistory({
      direction: 'down',
      entries,
      state: downToMulti.nextState,
      currentText: downToMulti.nextText,
      selectionStart: downToMulti.nextCursorPos,
      selectionEnd: downToMulti.nextCursorPos,
    });
    expect(downToDraft.handled).toBe(true);
    expect(downToDraft.nextText).toBe('');
    expect(downToDraft.nextState.index).toBeNull();
  });

  it('extracts human Code Session prompts and skips provider or Bot replies', () => {
    const now = '2026-01-01T00:00:00.000Z';
    const messages: CodeMessage[] = [
      {
        id: 'c1',
        workspaceId: 'ws_1',
        codeSessionId: 'cs_1',
        counterpartCodeSessionId: null,
        authorKind: 'human',
        authorId: 'human_1',
        turnId: null,
        status: 'completed',
        contentMd: 'first code prompt',
        blocks: [],
        createdAt: now,
      },
      {
        id: 'c2',
        workspaceId: 'ws_1',
        codeSessionId: 'cs_1',
        counterpartCodeSessionId: null,
        authorKind: 'provider',
        authorId: null,
        turnId: 'turn_1',
        status: 'completed',
        contentMd: 'provider reply',
        blocks: [],
        createdAt: now,
      },
      {
        id: 'c3',
        workspaceId: 'ws_1',
        codeSessionId: 'cs_1',
        counterpartCodeSessionId: null,
        authorKind: 'human',
        authorId: 'human_1',
        turnId: null,
        status: 'completed',
        contentMd: 'second code prompt',
        blocks: [],
        createdAt: now,
      },
    ];

    expect(extractCodePromptHistory(messages)).toEqual([
      'first code prompt',
      'second code prompt',
    ]);
  });
});
