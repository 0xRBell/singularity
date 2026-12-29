import type {
  ProviderModelCatalog,
  ProviderModelOption,
  ProviderProfile,
  ProviderReasoningOption,
  UpdateProviderProfileInput,
} from '@singularity/contracts';

export interface CatalogComboboxOption {
  id: string;
  label: string;
  secondaryLabel?: string;
  description?: string;
  badge?: string;
  modelId?: string;
  modelName?: string;
}

export interface ResolvedReasoningState {
  options: ProviderReasoningOption[];
  unsupported: boolean;
  effectiveModelId: string | null;
  effectiveModel: ProviderModelOption | null;
  label: string;
  defaultLevelId: string | null;
}

export function normalizeCatalogValue(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

export function buildModelCatalogOptions(profile: ProviderProfile): CatalogComboboxOption[] {
  const catalog = profile.modelCatalog;
  if (!catalog || catalog.models.length === 0) return [];
  const currentModelId = normalizeCatalogValue(catalog.currentModelId);

  return catalog.models.map((model) => ({
    id: model.id,
    label: model.name,
    secondaryLabel: model.id !== model.name ? model.id : undefined,
    description: model.description,
    badge: currentModelId && model.id === currentModelId ? 'default' : undefined,
    modelId: model.id,
    modelName: model.name,
  }));
}

export function resolveReasoningForModel(
  catalog: ProviderModelCatalog | undefined,
  effectiveModelId: string | null,
): ResolvedReasoningState {
  const normalizedModelId = normalizeCatalogValue(effectiveModelId);
  const models = catalog?.models ?? [];
  const effectiveModel = normalizedModelId
    ? (models.find((m) => m.id === normalizedModelId) ?? null)
    : null;
  const label = normalizeCatalogValue(catalog?.reasoningLabel) ?? 'Reasoning';

  if (effectiveModel) {
    if (effectiveModel.supportsReasoning === false) {
      return {
        options: [],
        unsupported: true,
        effectiveModelId: normalizedModelId,
        effectiveModel,
        label,
        defaultLevelId: null,
      };
    }

    const perModelLevels =
      effectiveModel.reasoningLevels && effectiveModel.reasoningLevels.length > 0
        ? effectiveModel.reasoningLevels
        : null;
    const options = perModelLevels ?? catalog?.reasoningLevels ?? [];
    const defaultLevelId =
      normalizeCatalogValue(effectiveModel.defaultReasoningLevel) ??
      normalizeCatalogValue(catalog?.currentReasoningLevel);

    return {
      options,
      unsupported: false,
      effectiveModelId: normalizedModelId,
      effectiveModel,
      label,
      defaultLevelId,
    };
  }

  return {
    options: catalog?.reasoningLevels ?? [],
    unsupported: false,
    effectiveModelId: normalizedModelId,
    effectiveModel: null,
    label,
    defaultLevelId: normalizeCatalogValue(catalog?.currentReasoningLevel),
  };
}

export function resolveDefaultReasoningState(
  profile: ProviderProfile,
  overrideDefaultModel?: string | null,
): ResolvedReasoningState {
  const chosenModel =
    overrideDefaultModel !== undefined
      ? normalizeCatalogValue(overrideDefaultModel)
      : normalizeCatalogValue(profile.defaultModel);
  const effectiveModelId =
    chosenModel ?? normalizeCatalogValue(profile.modelCatalog?.currentModelId);

  return resolveReasoningForModel(profile.modelCatalog, effectiveModelId);
}

export function resolveChildReasoningState(
  profile: ProviderProfile,
  overrideChildDefaultModel?: string | null,
  overrideDefaultModel?: string | null,
): ResolvedReasoningState {
  const chosenChildModel =
    overrideChildDefaultModel !== undefined
      ? normalizeCatalogValue(overrideChildDefaultModel)
      : normalizeCatalogValue(profile.childDefaultModel);
  const chosenDefaultModel =
    overrideDefaultModel !== undefined
      ? normalizeCatalogValue(overrideDefaultModel)
      : normalizeCatalogValue(profile.defaultModel);
  const effectiveModelId =
    chosenChildModel ??
    chosenDefaultModel ??
    normalizeCatalogValue(profile.modelCatalog?.currentModelId);

  return resolveReasoningForModel(profile.modelCatalog, effectiveModelId);
}

export function buildReasoningCatalogOptions(
  state: ResolvedReasoningState,
): CatalogComboboxOption[] {
  if (state.unsupported || state.options.length === 0) return [];

  return state.options.map((level) => ({
    id: level.id,
    label: level.name,
    secondaryLabel: level.id !== level.name ? level.id : undefined,
    description: level.description,
    badge: state.defaultLevelId && level.id === state.defaultLevelId ? 'default' : undefined,
  }));
}

export function isReasoningLevelCompatible(
  reasoningLevel: string | null | undefined,
  state: ResolvedReasoningState,
): boolean {
  const normalized = normalizeCatalogValue(reasoningLevel);
  if (!normalized) return true;
  if (state.unsupported) return false;
  if (state.options.length === 0) return true;
  return state.options.some((level) => level.id === normalized);
}

export function buildDefaultModelUpdatePatch(
  profile: ProviderProfile,
  nextDefaultModel: string | null | undefined,
): UpdateProviderProfileInput {
  const normalizedModel = normalizeCatalogValue(nextDefaultModel);
  const patch: UpdateProviderProfileInput = {
    defaultModel: normalizedModel,
  };

  const nextDefaultReasoning = resolveDefaultReasoningState(profile, normalizedModel);
  if (
    normalizeCatalogValue(profile.defaultReasoningLevel) &&
    !isReasoningLevelCompatible(profile.defaultReasoningLevel, nextDefaultReasoning)
  ) {
    patch.defaultReasoningLevel = null;
  }

  if (
    !normalizeCatalogValue(profile.childDefaultModel) &&
    normalizeCatalogValue(profile.childDefaultReasoningLevel)
  ) {
    const nextChildReasoning = resolveChildReasoningState(profile, null, normalizedModel);
    if (!isReasoningLevelCompatible(profile.childDefaultReasoningLevel, nextChildReasoning)) {
      patch.childDefaultReasoningLevel = null;
    }
  }

  return patch;
}

export function buildChildDefaultModelUpdatePatch(
  profile: ProviderProfile,
  nextChildDefaultModel: string | null | undefined,
): UpdateProviderProfileInput {
  const normalizedChildModel = normalizeCatalogValue(nextChildDefaultModel);
  const patch: UpdateProviderProfileInput = {
    childDefaultModel: normalizedChildModel,
  };

  const nextChildReasoning = resolveChildReasoningState(profile, normalizedChildModel);
  if (
    normalizeCatalogValue(profile.childDefaultReasoningLevel) &&
    !isReasoningLevelCompatible(profile.childDefaultReasoningLevel, nextChildReasoning)
  ) {
    patch.childDefaultReasoningLevel = null;
  }

  return patch;
}

export function filterCatalogOptions(
  options: readonly CatalogComboboxOption[],
  query: string,
): CatalogComboboxOption[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return [...options];

  const tokens = trimmed.split(/\s+/).filter((token) => token.length > 0);
  return options.filter((opt) => {
    const haystack = [opt.label, opt.id, opt.secondaryLabel ?? '', opt.description ?? '']
      .join(' ')
      .toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

export function resolveCustomOptionValue(
  options: readonly CatalogComboboxOption[],
  query: string,
  allowCustom = true,
): string | null {
  if (!allowCustom) return null;
  const trimmed = query.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  const hasExactMatch = options.some(
    (opt) => opt.id.toLowerCase() === lower || opt.label.toLowerCase() === lower,
  );
  return hasExactMatch ? null : trimmed;
}

export function findSelectedCatalogOption(
  options: readonly CatalogComboboxOption[],
  value: string | null | undefined,
): CatalogComboboxOption | null {
  const normalized = normalizeCatalogValue(value);
  if (!normalized) return null;
  return options.find((opt) => opt.id === normalized) ?? null;
}

export function formatSelectedCatalogValue(
  options: readonly CatalogComboboxOption[],
  value: string | null | undefined,
): string {
  const normalized = normalizeCatalogValue(value);
  if (!normalized) return '';
  return findSelectedCatalogOption(options, normalized)?.label ?? normalized;
}
