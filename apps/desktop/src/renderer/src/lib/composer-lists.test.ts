import { describe, expect, it } from 'vitest';
import {
  detectListLine,
  handleListShiftEnter,
  handleListTab,
} from './composer-lists';

describe('composer-lists helpers', () => {
  describe('detectListLine', () => {
    it('detects bullet list items with and without indentation', () => {
      expect(detectListLine('- first item', 12)).toEqual({
        kind: 'bullet',
        indent: '',
        marker: '- ',
        content: 'first item',
        lineStart: 0,
        lineEnd: 12,
        isEmptyItem: false,
      });

      expect(detectListLine('intro\n  * nested item\noutro', 15)).toEqual({
        kind: 'bullet',
        indent: '  ',
        marker: '* ',
        content: 'nested item',
        lineStart: 6,
        lineEnd: 21,
        isEmptyItem: false,
      });
    });

    it('detects numbered list items and empty items', () => {
      expect(detectListLine('12. step twelve', 5)).toEqual({
        kind: 'numbered',
        indent: '',
        marker: '12. ',
        number: 12,
        content: 'step twelve',
        lineStart: 0,
        lineEnd: 15,
        isEmptyItem: false,
      });

      expect(detectListLine('  -   ', 6)).toEqual({
        kind: 'bullet',
        indent: '  ',
        marker: '- ',
        content: '  ',
        lineStart: 0,
        lineEnd: 6,
        isEmptyItem: true,
      });
    });

    it('returns null for non-list lines and markers missing trailing space', () => {
      expect(detectListLine('', 0)).toBeNull();
      expect(detectListLine('regular paragraph', 7)).toBeNull();
      expect(detectListLine('-no-space', 4)).toBeNull();
      expect(detectListLine('1.no-space', 4)).toBeNull();
      expect(detectListLine('- item\nplain line', 12)).toBeNull();
    });
  });

  describe('handleListShiftEnter', () => {
    it('continues dash and asterisk bullets while preserving indentation', () => {
      expect(handleListShiftEnter('- first', 7, 7)).toEqual({
        value: '- first\n- ',
        cursorPos: 10,
      });

      expect(handleListShiftEnter('  * nested', 10, 10)).toEqual({
        value: '  * nested\n  * ',
        cursorPos: 15,
      });

      expect(handleListShiftEnter('- hello world', 7, 7)).toEqual({
        value: '- hello\n-  world',
        cursorPos: 10,
      });
    });

    it('continues numbered lists and increments across single-to-multi-digit boundaries', () => {
      expect(handleListShiftEnter('1. first', 8, 8)).toEqual({
        value: '1. first\n2. ',
        cursorPos: 12,
      });

      expect(handleListShiftEnter('  9. ninth', 10, 10)).toEqual({
        value: '  9. ninth\n  10. ',
        cursorPos: 17,
      });
    });

    it('clears empty list markers to exit the list cleanly', () => {
      expect(handleListShiftEnter('- ', 2, 2)).toEqual({
        value: '',
        cursorPos: 0,
      });

      expect(handleListShiftEnter('first\n* ', 8, 8)).toEqual({
        value: 'first\n',
        cursorPos: 6,
      });

      expect(handleListShiftEnter('1. one\n2. two\n3. ', 17, 17)).toEqual({
        value: '1. one\n2. two\n',
        cursorPos: 14,
      });

      expect(handleListShiftEnter('- item\n  -   \n- after', 13, 13)).toEqual({
        value: '- item\n\n- after',
        cursorPos: 7,
      });
    });

    it('replaces non-collapsed selections before applying list continuation or exit', () => {
      expect(handleListShiftEnter('- hello world', 2, 8)).toEqual({
        value: '- \n- world',
        cursorPos: 5,
      });

      expect(handleListShiftEnter('1. replace all', 3, 14)).toEqual({
        value: '',
        cursorPos: 0,
      });

      expect(handleListShiftEnter('plain text', 0, 5)).toBeNull();
    });

    it('returns null when on a non-list line or before the marker', () => {
      expect(handleListShiftEnter('plain text', 5, 5)).toBeNull();
      expect(handleListShiftEnter('- item', 0, 0)).toBeNull();
      expect(handleListShiftEnter('- item', 1, 1)).toBeNull();
    });
  });

  describe('handleListTab', () => {
    it('indents list lines by two spaces and updates cursor position', () => {
      expect(handleListTab('- item', 6, 6, false)).toEqual({
        value: '  - item',
        cursorPos: 8,
      });

      expect(handleListTab('intro\n1. step', 9, 9, false)).toEqual({
        value: 'intro\n  1. step',
        cursorPos: 11,
      });
    });

    it('outdents up to 2 spaces or 1 tab and clamps cursor to line start', () => {
      expect(handleListTab('  - item', 8, 8, true)).toEqual({
        value: '- item',
        cursorPos: 6,
      });

      expect(handleListTab('    - item', 10, 10, true)).toEqual({
        value: '  - item',
        cursorPos: 8,
      });

      expect(handleListTab(' - item', 7, 7, true)).toEqual({
        value: '- item',
        cursorPos: 6,
      });

      expect(handleListTab('\t* item', 5, 5, true)).toEqual({
        value: '* item',
        cursorPos: 4,
      });

      expect(handleListTab('a\n  - item', 3, 3, true)).toEqual({
        value: 'a\n- item',
        cursorPos: 2,
      });

      expect(handleListTab('- top level', 5, 5, true)).toEqual({
        value: '- top level',
        cursorPos: 5,
      });
    });

    it('returns null on non-list lines', () => {
      expect(handleListTab('normal text', 4, 4, false)).toBeNull();
      expect(handleListTab('  normal text', 4, 4, true)).toBeNull();
    });
  });
});
