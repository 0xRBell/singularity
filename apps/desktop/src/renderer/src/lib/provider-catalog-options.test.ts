import type { ProviderModelCatalog, ProviderProfile } from '@singularity/contracts';
import { describe, expect, it } from 'vitest';
import {
  buildChildDefaultModelUpdatePatch,
  buildDefaultModelUpdatePatch,
  buildModelCatalogOptions,
  buildReasoningCatalogOptions,
  filterCatalogOptions,
  findSelectedCatalogOption,
  formatSelectedCatalogValue,
  isReasoningLevelCompatible,
  normalizeCatalogValue,
  resolveChildReasoningState,
  resolveCustomOptionValue,
  resolveDefaultReasoningState,
} from './provider-catalog-options';

function makeProfile(overrides: Partial<ProviderProfile> = {}): ProviderProfile {
  return {
    id: 'prof-1',
    workspaceId: 'ws-1',
    driverId: 'codex-acp',
    name: 'Codex',
    commandOverride: null,
    args: [],
    defaultModel: null,
    defaultReasoningLevel: null,
    childDefaultModel: null,
    childDefaultReasoningLevel: null,
    envSecretRefs: {},
    capabilities: {
      supportsLoadSession: true,
      supportsSystemPrompt: 'append',
      supportsMcpStdio: true,
      supportsMcpHttp: false,
      supportsMultimodal: true,
      supportsModelSelection: true,
      supportsReasoningSelection: true,
      supportsCodeMode: true,
      supportsPermissionRequests: true,
    },
    authStatus: 'authenticated',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeCatalog(overrides: Partial<ProviderModelCatalog> = {}): ProviderModelCatalog {
  return {
    modelConfigId: 'model',
    currentModelId: 'gpt-5-codex',
    models: [
      {
        id: 'gpt-5-codex',
        name: 'GPT-5 Codex',
        description: 'Frontier agentic coding model',
        supportsReasoning: true,
        defaultReasoningLevel: 'medium',
        reasoningLevels: [
          { id: 'low', name: 'Low', description: 'Fast responses' },
          { id: 'medium', name: 'Medium', description: 'Balanced reasoning' },
          { id: 'high', name: 'High', description: 'Deep analysis' },
          { id: 'xhigh', name: 'Extra High', description: 'Maximum effort' },
        ],
      },
      {
        id: 'gpt-5-mini',
        name: 'GPT-5 Mini',
        description: 'Fast lightweight model',
        supportsReasoning: true,
        defaultReasoningLevel: 'low',
        reasoningLevels: [
          { id: 'low', name: 'Low' },
          { id: 'medium', name: 'Medium' },
        ],
      },
      {
        id: 'gpt-4o-instant',
        name: 'GPT-4o Instant',
        description: 'Non-reasoning fast chat model',
        supportsReasoning: false,
      },
      {
        id: 'claude-sonnet-4-5',
        name: 'Claude Sonnet 4.5',
        description: 'Inherits catalog-level reasoning options',
      },
    ],
    reasoningConfigId: 'reasoning_effort',
    reasoningLabel: 'Reasoning Effort',
    currentReasoningLevel: 'medium',
    reasoningLevels: [
      { id: 'low', name: 'Low' },
      { id: 'medium', name: 'Medium' },
      { id: 'high', name: 'High' },
    ],
    probedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('provider-catalog-options', () => {
  describe('normalizeCatalogValue', () => {
    it('trims non-empty values and normalizes empty/whitespace/nullish values to null', () => {
      expect(normalizeCatalogValue('  gpt-5-codex  ')).toBe('gpt-5-codex');
      expect(normalizeCatalogValue('')).toBeNull();
      expect(normalizeCatalogValue('   ')).toBeNull();
      expect(normalizeCatalogValue(null)).toBeNull();
      expect(normalizeCatalogValue(undefined)).toBeNull();
    });
  });

  describe('buildModelCatalogOptions & filtering', () => {
    it('builds model options with badges and secondary IDs', () => {
      const profile = makeProfile({ modelCatalog: makeCatalog() });
      const options = buildModelCatalogOptions(profile);

      expect(options).toHaveLength(4);
      expect(options[0]).toEqual({
        id: 'gpt-5-codex',
        label: 'GPT-5 Codex',
        secondaryLabel: 'gpt-5-codex',
        description: 'Frontier agentic coding model',
        badge: 'default',
        modelId: 'gpt-5-codex',
        modelName: 'GPT-5 Codex',
      });
      expect(options[1]?.badge).toBeUndefined();
    });

    it('omits secondaryLabel when id equals name', () => {
      const profile = makeProfile({
        modelCatalog: makeCatalog({
          models: [{ id: 'custom-v1', name: 'custom-v1' }],
        }),
      });
      const options = buildModelCatalogOptions(profile);
      expect(options[0]?.secondaryLabel).toBeUndefined();
    });

    it('returns empty array when modelCatalog is absent or empty', () => {
      expect(buildModelCatalogOptions(makeProfile())).toEqual([]);
      expect(
        buildModelCatalogOptions(makeProfile({ modelCatalog: makeCatalog({ models: [] }) })),
      ).toEqual([]);
    });

    it('filters models by name, id, description, and multi-word queries', () => {
      const options = buildModelCatalogOptions(makeProfile({ modelCatalog: makeCatalog() }));

      expect(filterCatalogOptions(options, '')).toHaveLength(4);
      expect(filterCatalogOptions(options, 'sonnet').map((o) => o.id)).toEqual([
        'claude-sonnet-4-5',
      ]);
      expect(filterCatalogOptions(options, 'gpt-4o-instant').map((o) => o.id)).toEqual([
        'gpt-4o-instant',
      ]);
      expect(filterCatalogOptions(options, 'lightweight').map((o) => o.id)).toEqual([
        'gpt-5-mini',
      ]);
      expect(filterCatalogOptions(options, 'gpt coding').map((o) => o.id)).toEqual([
        'gpt-5-codex',
      ]);
      expect(filterCatalogOptions(options, 'nonexistent')).toEqual([]);
    });

    it('filters reasoning options by name, id, and description', () => {
      const profile = makeProfile({
        defaultModel: 'gpt-5-codex',
        modelCatalog: makeCatalog(),
      });
      const reasoningOptions = buildReasoningCatalogOptions(resolveDefaultReasoningState(profile));

      expect(filterCatalogOptions(reasoningOptions, 'extra').map((o) => o.id)).toEqual(['xhigh']);
      expect(filterCatalogOptions(reasoningOptions, 'xhigh').map((o) => o.id)).toEqual(['xhigh']);
      expect(filterCatalogOptions(reasoningOptions, 'deep analysis').map((o) => o.id)).toEqual([
        'high',
      ]);
    });
  });

  describe('per-model reasoning resolution', () => {
    it('resolves Default reasoning from defaultModel using per-model reasoningLevels first', () => {
      const profile = makeProfile({
        defaultModel: 'gpt-5-mini',
        modelCatalog: makeCatalog(),
      });
      const state = resolveDefaultReasoningState(profile);

      expect(state.unsupported).toBe(false);
      expect(state.effectiveModelId).toBe('gpt-5-mini');
      expect(state.options.map((r) => r.id)).toEqual(['low', 'medium']);
      expect(state.defaultLevelId).toBe('low');
      expect(state.label).toBe('Reasoning Effort');
    });

    it('falls back to catalog.currentModelId when defaultModel is null', () => {
      const profile = makeProfile({
        defaultModel: null,
        modelCatalog: makeCatalog({ currentModelId: 'gpt-5-codex' }),
      });
      const state = resolveDefaultReasoningState(profile);

      expect(state.effectiveModelId).toBe('gpt-5-codex');
      expect(state.options.map((r) => r.id)).toEqual(['low', 'medium', 'high', 'xhigh']);
    });

    it('marks reasoning unsupported and returns empty options when supportsReasoning === false', () => {
      const profile = makeProfile({
        defaultModel: 'gpt-4o-instant',
        modelCatalog: makeCatalog(),
      });
      const state = resolveDefaultReasoningState(profile);

      expect(state.unsupported).toBe(true);
      expect(state.options).toEqual([]);
      expect(state.defaultLevelId).toBeNull();
      expect(buildReasoningCatalogOptions(state)).toEqual([]);
    });

    it('falls back to catalog.reasoningLevels when model does not override reasoningLevels', () => {
      const profile = makeProfile({
        defaultModel: 'claude-sonnet-4-5',
        modelCatalog: makeCatalog(),
      });
      const state = resolveDefaultReasoningState(profile);

      expect(state.unsupported).toBe(false);
      expect(state.options.map((r) => r.id)).toEqual(['low', 'medium', 'high']);
      expect(state.defaultLevelId).toBe('medium');
    });

    it('falls back to catalog.reasoningLevels when model is a custom unlisted ID', () => {
      const profile = makeProfile({
        defaultModel: 'my-unlisted-model',
        modelCatalog: makeCatalog(),
      });
      const state = resolveDefaultReasoningState(profile);

      expect(state.unsupported).toBe(false);
      expect(state.effectiveModel).toBeNull();
      expect(state.options.map((r) => r.id)).toEqual(['low', 'medium', 'high']);
    });

    it('resolves Child default reasoning from childDefaultModel -> defaultModel -> currentModelId', () => {
      const catalog = makeCatalog();

      // Explicit childDefaultModel wins
      const explicitChild = makeProfile({
        defaultModel: 'gpt-5-codex',
        childDefaultModel: 'gpt-4o-instant',
        modelCatalog: catalog,
      });
      expect(resolveChildReasoningState(explicitChild).unsupported).toBe(true);
      expect(resolveChildReasoningState(explicitChild).effectiveModelId).toBe('gpt-4o-instant');

      // Falls back to defaultModel when childDefaultModel is null
      const inheritDefault = makeProfile({
        defaultModel: 'gpt-5-mini',
        childDefaultModel: null,
        modelCatalog: catalog,
      });
      const inheritedState = resolveChildReasoningState(inheritDefault);
      expect(inheritedState.effectiveModelId).toBe('gpt-5-mini');
      expect(inheritedState.options.map((r) => r.id)).toEqual(['low', 'medium']);

      // Falls back to catalog.currentModelId when both are null
      const inheritCatalog = makeProfile({
        defaultModel: null,
        childDefaultModel: null,
        modelCatalog: catalog,
      });
      const catalogState = resolveChildReasoningState(inheritCatalog);
      expect(catalogState.effectiveModelId).toBe('gpt-5-codex');
      expect(catalogState.options.map((r) => r.id)).toEqual(['low', 'medium', 'high', 'xhigh']);
    });
  });

  describe('incompatible reasoning clearing on model change', () => {
    it('clears defaultReasoningLevel in the same patch when new model does not support it', () => {
      const profile = makeProfile({
        defaultModel: 'gpt-5-codex',
        defaultReasoningLevel: 'xhigh',
        modelCatalog: makeCatalog(),
      });

      // Switching to gpt-5-mini (only supports low/medium) clears xhigh
      expect(buildDefaultModelUpdatePatch(profile, 'gpt-5-mini')).toEqual({
        defaultModel: 'gpt-5-mini',
        defaultReasoningLevel: null,
      });

      // Switching to gpt-4o-instant (supportsReasoning: false) clears xhigh
      expect(buildDefaultModelUpdatePatch(profile, 'gpt-4o-instant')).toEqual({
        defaultModel: 'gpt-4o-instant',
        defaultReasoningLevel: null,
      });
    });

    it('preserves defaultReasoningLevel when still valid for the new model', () => {
      const profile = makeProfile({
        defaultModel: 'gpt-5-codex',
        defaultReasoningLevel: 'medium',
        modelCatalog: makeCatalog(),
      });

      expect(buildDefaultModelUpdatePatch(profile, 'gpt-5-mini')).toEqual({
        defaultModel: 'gpt-5-mini',
      });
    });

    it('clears inherited childDefaultReasoningLevel when defaultModel changes and childDefaultModel is unset', () => {
      const profile = makeProfile({
        defaultModel: 'gpt-5-codex',
        defaultReasoningLevel: 'medium',
        childDefaultModel: null,
        childDefaultReasoningLevel: 'xhigh',
        modelCatalog: makeCatalog(),
      });

      expect(buildDefaultModelUpdatePatch(profile, 'gpt-5-mini')).toEqual({
        defaultModel: 'gpt-5-mini',
        childDefaultReasoningLevel: null,
      });

      // If childDefaultModel IS explicitly set, changing defaultModel leaves childDefaultReasoningLevel alone
      const withExplicitChild = makeProfile({
        defaultModel: 'gpt-5-codex',
        defaultReasoningLevel: 'medium',
        childDefaultModel: 'gpt-5-codex',
        childDefaultReasoningLevel: 'xhigh',
        modelCatalog: makeCatalog(),
      });
      expect(buildDefaultModelUpdatePatch(withExplicitChild, 'gpt-4o-instant')).toEqual({
        defaultModel: 'gpt-4o-instant',
        defaultReasoningLevel: null,
      });
    });

    it('clears childDefaultReasoningLevel in the same patch when childDefaultModel changes to an incompatible model', () => {
      const profile = makeProfile({
        defaultModel: 'gpt-5-codex',
        defaultReasoningLevel: 'xhigh',
        childDefaultModel: 'gpt-5-codex',
        childDefaultReasoningLevel: 'xhigh',
        modelCatalog: makeCatalog(),
      });

      expect(buildChildDefaultModelUpdatePatch(profile, 'gpt-5-mini')).toEqual({
        childDefaultModel: 'gpt-5-mini',
        childDefaultReasoningLevel: null,
      });

      expect(buildChildDefaultModelUpdatePatch(profile, 'gpt-4o-instant')).toEqual({
        childDefaultModel: 'gpt-4o-instant',
        childDefaultReasoningLevel: null,
      });

      // Does not clear when child reasoning remains valid
      const compatibleProfile = makeProfile({
        childDefaultModel: 'gpt-5-codex',
        childDefaultReasoningLevel: 'low',
        modelCatalog: makeCatalog(),
      });
      expect(buildChildDefaultModelUpdatePatch(compatibleProfile, 'gpt-5-mini')).toEqual({
        childDefaultModel: 'gpt-5-mini',
      });
    });

    it('handles clearing model to default (null) and checks reasoning against fallback model', () => {
      const profile = makeProfile({
        defaultModel: 'gpt-5-codex',
        defaultReasoningLevel: 'xhigh',
        modelCatalog: makeCatalog({ currentModelId: 'gpt-4o-instant' }),
      });

      expect(buildDefaultModelUpdatePatch(profile, null)).toEqual({
        defaultModel: null,
        defaultReasoningLevel: null,
      });

      const childProfile = makeProfile({
        defaultModel: 'gpt-5-mini',
        childDefaultModel: 'gpt-5-codex',
        childDefaultReasoningLevel: 'xhigh',
        modelCatalog: makeCatalog(),
      });
      expect(buildChildDefaultModelUpdatePatch(childProfile, '')).toEqual({
        childDefaultModel: null,
        childDefaultReasoningLevel: null,
      });
    });

    it('preserves custom reasoning values when catalog is empty/unprobed', () => {
      const unprobed = makeProfile({
        driverId: 'custom-acp',
        defaultModel: 'custom-model-a',
        defaultReasoningLevel: 'max-thinking',
        modelCatalog: undefined,
      });

      expect(buildDefaultModelUpdatePatch(unprobed, 'custom-model-b')).toEqual({
        defaultModel: 'custom-model-b',
      });
      expect(
        isReasoningLevelCompatible('max-thinking', resolveDefaultReasoningState(unprobed)),
      ).toBe(true);
    });
  });

  describe('custom fallback values & selected formatting', () => {
    it('offers custom option for unlisted queries and suppresses duplicate exact matches', () => {
      const options = buildModelCatalogOptions(makeProfile({ modelCatalog: makeCatalog() }));

      expect(resolveCustomOptionValue(options, '')).toBeNull();
      expect(resolveCustomOptionValue(options, '   ')).toBeNull();
      expect(resolveCustomOptionValue(options, 'gpt-5-codex')).toBeNull();
      expect(resolveCustomOptionValue(options, 'GPT-5 Codex')).toBeNull();
      expect(resolveCustomOptionValue(options, 'my-custom-acp-model')).toBe('my-custom-acp-model');
      expect(resolveCustomOptionValue(options, '  my-custom-acp-model  ')).toBe(
        'my-custom-acp-model',
      );
      expect(resolveCustomOptionValue(options, 'my-custom-acp-model', false)).toBeNull();
    });

    it('offers custom option when catalog options list is empty', () => {
      expect(resolveCustomOptionValue([], 'local-llama-3')).toBe('local-llama-3');
    });

    it('formats selected value using catalog label or raw custom fallback', () => {
      const options = buildModelCatalogOptions(makeProfile({ modelCatalog: makeCatalog() }));

      expect(formatSelectedCatalogValue(options, null)).toBe('');
      expect(formatSelectedCatalogValue(options, '')).toBe('');
      expect(formatSelectedCatalogValue(options, 'gpt-5-codex')).toBe('GPT-5 Codex');
      expect(formatSelectedCatalogValue(options, 'custom-driver-model')).toBe(
        'custom-driver-model',
      );

      expect(findSelectedCatalogOption(options, 'gpt-5-mini')?.label).toBe('GPT-5 Mini');
      expect(findSelectedCatalogOption(options, 'custom-driver-model')).toBeNull();
    });
  });
});
