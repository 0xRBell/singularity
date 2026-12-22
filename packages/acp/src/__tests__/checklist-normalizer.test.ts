import { describe, expect, it } from 'vitest';
import {
  extractChecklistStepsFromToolInput,
  isChecklistToolName,
  normalizeChecklistStatus,
  normalizePlanEntries,
} from '../checklist-normalizer.js';

describe('checklist-normalizer', () => {
  describe('isChecklistToolName', () => {
    it('recognizes all canonical checklist tool names across case, spacing, and MCP prefixes', () => {
      expect(isChecklistToolName('TodoWrite')).toBe(true);
      expect(isChecklistToolName('todowrite')).toBe(true);
      expect(isChecklistToolName('todo_write')).toBe(true);
      expect(isChecklistToolName('todo-write')).toBe(true);
      expect(isChecklistToolName('  Todo Write  ')).toBe(true);
      expect(isChecklistToolName('update_plan')).toBe(true);
      expect(isChecklistToolName('update-plan')).toBe(true);
      expect(isChecklistToolName('update_steps')).toBe(true);
      expect(isChecklistToolName('UPDATE STEPS')).toBe(true);
      expect(isChecklistToolName('mcp__claude__TodoWrite')).toBe(true);
      expect(isChecklistToolName('mcp__codex__update_plan')).toBe(true);
      expect(isChecklistToolName('mcp__grok__update-steps')).toBe(true);
    });

    it('rejects non-checklist tools and partial/unrelated names', () => {
      expect(isChecklistToolName('read_file')).toBe(false);
      expect(isChecklistToolName('write_file')).toBe(false);
      expect(isChecklistToolName('todo_read')).toBe(false);
      expect(isChecklistToolName('get_plan')).toBe(false);
      expect(isChecklistToolName('mcp__singularity__read_text_file')).toBe(false);
      expect(isChecklistToolName('')).toBe(false);
    });
  });

  describe('normalizeChecklistStatus', () => {
    it('maps all recognized status aliases to the 5 canonical ChecklistItemStatus values', () => {
      expect(normalizeChecklistStatus('in_progress')).toBe('in_progress');
      expect(normalizeChecklistStatus('in-progress')).toBe('in_progress');
      expect(normalizeChecklistStatus('inprogress')).toBe('in_progress');
      expect(normalizeChecklistStatus('running')).toBe('in_progress');
      expect(normalizeChecklistStatus('ACTIVE')).toBe('in_progress');

      expect(normalizeChecklistStatus('completed')).toBe('completed');
      expect(normalizeChecklistStatus('complete')).toBe('completed');
      expect(normalizeChecklistStatus(' done ')).toBe('completed');

      expect(normalizeChecklistStatus('skipped')).toBe('skipped');
      expect(normalizeChecklistStatus('skip')).toBe('skipped');
      expect(normalizeChecklistStatus('cancelled')).toBe('skipped');
      expect(normalizeChecklistStatus('canceled')).toBe('skipped');

      expect(normalizeChecklistStatus('failed')).toBe('failed');
      expect(normalizeChecklistStatus('fail')).toBe('failed');
      expect(normalizeChecklistStatus('error')).toBe('failed');

      expect(normalizeChecklistStatus('pending')).toBe('pending');
      expect(normalizeChecklistStatus('todo')).toBe('pending');
      expect(normalizeChecklistStatus('not_started')).toBe('pending');
      expect(normalizeChecklistStatus('open')).toBe('pending');
      expect(normalizeChecklistStatus('unknown_status')).toBe('pending');
      expect(normalizeChecklistStatus(null)).toBe('pending');
      expect(normalizeChecklistStatus(undefined)).toBe('pending');
    });
  });

  describe('normalizePlanEntries', () => {
    it('returns null for non-array inputs and [] for explicit empty array', () => {
      expect(normalizePlanEntries(null)).toBeNull();
      expect(normalizePlanEntries(undefined)).toBeNull();
      expect(normalizePlanEntries({})).toBeNull();
      expect(normalizePlanEntries([])).toEqual([]);
    });

    it('extracts trimmed titles from content/title/step and drops blank/non-object entries', () => {
      expect(
        normalizePlanEntries([
          null,
          'not-an-object',
          { content: '   ', status: 'pending' },
          { content: '  Step 1  ', status: 'done' },
          { content: '  ', title: 'Step 2', status: 'running' },
          { step: 'Step 3', status: 'canceled' },
          { title: 'Step 4', status: 'error' },
          { title: 'Step 5' },
        ]),
      ).toEqual([
        { title: 'Step 1', status: 'completed' },
        { title: 'Step 2', status: 'in_progress' },
        { title: 'Step 3', status: 'skipped' },
        { title: 'Step 4', status: 'failed' },
        { title: 'Step 5', status: 'pending' },
      ]);
    });

    it('returns null when a non-empty array contains only blank or invalid entries', () => {
      expect(
        normalizePlanEntries([
          { content: '' },
          { title: '   ', status: 'completed' },
          'invalid',
        ]),
      ).toBeNull();
    });
  });

  describe('extractChecklistStepsFromToolInput', () => {
    it('extracts steps across todos, plan, steps, items, and entries keys', () => {
      expect(
        extractChecklistStepsFromToolInput({
          todos: [{ content: 'Write tests', status: 'in_progress' }],
        }),
      ).toEqual([{ title: 'Write tests', status: 'in_progress' }]);

      expect(
        extractChecklistStepsFromToolInput({
          plan: [{ step: 'Run build', status: 'complete' }],
        }),
      ).toEqual([{ title: 'Run build', status: 'completed' }]);

      expect(
        extractChecklistStepsFromToolInput({
          steps: [{ title: 'Deploy', status: 'todo' }],
        }),
      ).toEqual([{ title: 'Deploy', status: 'pending' }]);

      expect(
        extractChecklistStepsFromToolInput({
          items: [{ content: 'Skip optional', status: 'skip' }],
        }),
      ).toEqual([{ title: 'Skip optional', status: 'skipped' }]);

      expect(
        extractChecklistStepsFromToolInput({
          entries: [{ title: 'Broken task', status: 'fail' }],
        }),
      ).toEqual([{ title: 'Broken task', status: 'failed' }]);
    });

    it('parses JSON-stringified rawInput and rejects invalid payloads', () => {
      expect(
        extractChecklistStepsFromToolInput(
          JSON.stringify({
            todos: [
              { content: 'First', status: 'completed' },
              { content: 'Second', status: 'active' },
            ],
          }),
        ),
      ).toEqual([
        { title: 'First', status: 'completed' },
        { title: 'Second', status: 'in_progress' },
      ]);

      expect(extractChecklistStepsFromToolInput('{not valid json')).toBeNull();
      expect(extractChecklistStepsFromToolInput(['not', 'an', 'object'])).toBeNull();
      expect(extractChecklistStepsFromToolInput({ other: [] })).toBeNull();
      expect(
        extractChecklistStepsFromToolInput({ todos: [{ content: '   ' }] }),
      ).toBeNull();
      expect(extractChecklistStepsFromToolInput({ todos: [] })).toEqual([]);
    });
  });
});
