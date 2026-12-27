import type { ProviderModelCatalog } from '@singularity/contracts';
import { describe, expect, it } from 'vitest';
import { resolveModelAndEffortAgainstCatalog } from '../config-options.js';

const sampleCatalog: ProviderModelCatalog = {
  modelConfigId: 'model',
  currentModelId: 'claude-sonnet-4-6',
  models: [
    {
      id: 'claude-sonnet-4-6',
      name: 'Claude Sonnet 4.6',
      supportsReasoning: true,
      reasoningLevels: [
        { id: 'low', name: 'Low' },
        { id: 'medium', name: 'Medium' },
        { id: 'high', name: 'High' },
      ],
    },
    {
      id: 'claude-opus-4-6',
      name: 'Claude Opus 4.6',
    },
    {
      id: 'auto-fast',
      name: 'Auto Fast',
      supportsReasoning: false,
    },
  ],
  reasoningConfigId: 'thought_level',
  reasoningLabel: 'Effort',
  currentReasoningLevel: 'medium',
  reasoningLevels: [
    { id: 'low', name: 'Low' },
    { id: 'medium', name: 'Medium' },
    { id: 'high', name: 'High' },
  ],
  probedAt: '2026-01-01T00:00:00.000Z',
};

describe('resolveModelAndEffortAgainstCatalog', () => {
  it('accepts exact model and effort IDs with zero warnings', () => {
    const res = resolveModelAndEffortAgainstCatalog({
      profileName: 'Claude Code',
      catalog: sampleCatalog,
      requestedModel: 'claude-sonnet-4-6',
      requestedEffort: 'high',
    });
    expect(res).toEqual({
      ok: true,
      model: 'claude-sonnet-4-6',
      effort: 'high',
      warnings: [],
    });
  });

  it('normalizes case-insensitive IDs and display names to canonical IDs', () => {
    const byName = resolveModelAndEffortAgainstCatalog({
      profileName: 'Claude Code',
      catalog: sampleCatalog,
      requestedModel: 'Claude Sonnet 4.6',
      requestedEffort: 'HIGH',
    });
    expect(byName.ok).toBe(true);
    if (byName.ok) {
      expect(byName.model).toBe('claude-sonnet-4-6');
      expect(byName.effort).toBe('high');
      expect(byName.warnings).toHaveLength(2);
    }
  });

  it('hard-rejects unknown models with the list of valid catalog IDs', () => {
    const res = resolveModelAndEffortAgainstCatalog({
      profileName: 'Claude Code',
      catalog: sampleCatalog,
      requestedModel: 'gpt-5-turbo',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.field).toBe('model');
      expect(res.validOptions).toEqual(['claude-sonnet-4-6', 'claude-opus-4-6', 'auto-fast']);
      expect(res.error).toContain('claude-sonnet-4-6');
    }
  });

  it('hard-rejects unknown efforts and efforts on models that disallow reasoning', () => {
    const badEffort = resolveModelAndEffortAgainstCatalog({
      profileName: 'Claude Code',
      catalog: sampleCatalog,
      requestedModel: 'claude-sonnet-4-6',
      requestedEffort: 'ultra',
    });
    expect(badEffort.ok).toBe(false);
    if (!badEffort.ok) {
      expect(badEffort.field).toBe('effort');
      expect(badEffort.validOptions).toEqual(['low', 'medium', 'high']);
    }

    const unsupported = resolveModelAndEffortAgainstCatalog({
      profileName: 'Claude Code',
      catalog: sampleCatalog,
      requestedModel: 'auto-fast',
      requestedEffort: 'high',
    });
    expect(unsupported.ok).toBe(false);
    if (!unsupported.ok) {
      expect(unsupported.field).toBe('effort');
      expect(unsupported.error).toContain('does not support reasoning effort');
    }
  });

  it('passes through with a warning when no model catalog has been probed yet', () => {
    const res = resolveModelAndEffortAgainstCatalog({
      profileName: 'Unprobed Profile',
      catalog: undefined,
      requestedModel: 'custom-model',
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.model).toBe('custom-model');
      expect(res.warnings).toHaveLength(1);
      expect(res.warnings[0]).toContain('no probed model catalog');
    }
  });
});
