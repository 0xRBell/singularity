import type {
  ProviderModelCatalog,
  ProviderModelOption,
  ProviderReasoningOption,
} from '@singularity/contracts';
import type {
  AcpModelInfo,
  AcpSelectOption,
  AcpSelectOptionGroup,
  AcpSessionConfigOption,
} from './protocol.js';

function getConfigId(opt: AcpSessionConfigOption): string | null {
  const raw = opt.id ?? opt.configId;
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null;
}

function isOptionGroup(
  item: AcpSelectOption | AcpSelectOptionGroup,
): item is AcpSelectOptionGroup {
  return (
    typeof item === 'object' &&
    item !== null &&
    'options' in item &&
    Array.isArray((item as AcpSelectOptionGroup).options)
  );
}

function flattenSelectOptions(
  rawOptions: Array<AcpSelectOption | AcpSelectOptionGroup> | undefined,
): Array<{ id: string; name: string; description?: string }> {
  if (!Array.isArray(rawOptions)) return [];
  const flat: Array<{ id: string; name: string; description?: string }> = [];
  const seen = new Set<string>();

  const pushOption = (entry: AcpSelectOption) => {
    if (!entry || typeof entry.value !== 'string') return;
    const id = entry.value.trim();
    if (!id || seen.has(id)) return;
    seen.add(id);
    const name =
      typeof entry.name === 'string' && entry.name.trim().length > 0
        ? entry.name.trim()
        : id;
    const description =
      typeof entry.description === 'string' && entry.description.trim().length > 0
        ? entry.description.trim()
        : undefined;
    flat.push({ id, name, ...(description ? { description } : {}) });
  };

  for (const item of rawOptions) {
    if (!item || typeof item !== 'object') continue;
    if (isOptionGroup(item)) {
      for (const child of item.options) {
        pushOption(child);
      }
    } else {
      pushOption(item);
    }
  }

  return flat;
}

const REASONING_ID_RE =
  /^(thought[-_]?level|reasoning[-_]?effort|reasoning[-_]?level|reasoning|effort|thinking[-_]?level|thinking[-_]?effort|thinking)$/i;

export function findModelConfigOption(
  configOptions: AcpSessionConfigOption[] | undefined,
): AcpSessionConfigOption | undefined {
  if (!Array.isArray(configOptions)) return undefined;
  return (
    configOptions.find((opt) => opt?.category === 'model') ??
    configOptions.find((opt) => {
      const id = getConfigId(opt)?.toLowerCase();
      return id === 'model' || id === 'models';
    })
  );
}

export function findReasoningConfigOption(
  configOptions: AcpSessionConfigOption[] | undefined,
): AcpSessionConfigOption | undefined {
  if (!Array.isArray(configOptions)) return undefined;
  return (
    configOptions.find((opt) => opt?.category === 'thought_level') ??
    configOptions.find((opt) => {
      const id = getConfigId(opt);
      return Boolean(id && REASONING_ID_RE.test(id));
    }) ??
    configOptions.find((opt) => {
      if (!opt || opt.category === 'model' || opt.category === 'mode') return false;
      if (!Array.isArray(opt.options) || opt.options.length === 0) return false;
      const label = `${opt.name ?? ''} ${opt.description ?? ''}`;
      return /\b(reasoning|thought|thinking)\b/i.test(label);
    })
  );
}

function parseModelReasoningMeta(
  meta: Record<string, unknown> | undefined,
  anySiblingHasReasoningMeta: boolean,
): {
  supportsReasoning?: boolean;
  defaultReasoningLevel?: string | null;
  reasoningLevels?: ProviderReasoningOption[];
} {
  if (!meta || typeof meta !== 'object') {
    return {};
  }

  const rawEfforts = meta.reasoningEfforts ?? meta.reasoningLevels ?? meta.thoughtLevels;
  const levels: ProviderReasoningOption[] = [];
  let defaultLevel: string | null =
    typeof meta.reasoningEffort === 'string' && meta.reasoningEffort.trim().length > 0
      ? meta.reasoningEffort.trim()
      : typeof meta.thoughtLevel === 'string' && meta.thoughtLevel.trim().length > 0
        ? meta.thoughtLevel.trim()
        : null;

  if (Array.isArray(rawEfforts)) {
    const seen = new Set<string>();
    for (const entry of rawEfforts) {
      if (typeof entry === 'string') {
        const id = entry.trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        levels.push({ id, name: id });
        continue;
      }
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      const rawId = rec.value ?? rec.id;
      if (typeof rawId !== 'string' || rawId.trim().length === 0) continue;
      const id = rawId.trim();
      if (seen.has(id)) continue;
      seen.add(id);
      const rawName = rec.name ?? rec.label;
      const name =
        typeof rawName === 'string' && rawName.trim().length > 0 ? rawName.trim() : id;
      const description =
        typeof rec.description === 'string' && rec.description.trim().length > 0
          ? rec.description.trim()
          : undefined;
      levels.push({ id, name, ...(description ? { description } : {}) });
      if (rec.default === true && !defaultLevel) {
        defaultLevel = id;
      }
    }
  }

  if (levels.length > 0) {
    return {
      supportsReasoning: true,
      ...(defaultLevel ? { defaultReasoningLevel: defaultLevel } : {}),
      reasoningLevels: levels,
    };
  }

  if (meta.supportsReasoningEffort === false || meta.supportsReasoning === false) {
    return { supportsReasoning: false };
  }

  // If peer models in the same agent catalog explicitly declare reasoningEfforts metadata
  // (e.g. Grok's per-model _meta.supportsReasoningEffort), a model without it (such as "Auto")
  // does not support reasoning effort selection.
  if (anySiblingHasReasoningMeta && meta.supportsReasoningEffort !== true) {
    return { supportsReasoning: false };
  }

  return {};
}

export function extractModelCatalog(params: {
  configOptions?: AcpSessionConfigOption[];
  legacyModels?: {
    currentModelId?: string;
    availableModels?: AcpModelInfo[];
  };
  previous?: ProviderModelCatalog;
  probedAt?: string | null;
}): ProviderModelCatalog {
  const { configOptions, legacyModels, previous } = params;
  const now = params.probedAt !== undefined ? params.probedAt : new Date().toISOString();

  const modelOption = findModelConfigOption(configOptions);
  const reasoningOption = findReasoningConfigOption(configOptions);

  const rawLegacyList = Array.isArray(legacyModels?.availableModels)
    ? legacyModels.availableModels
    : [];
  const anyLegacyHasReasoningMeta = rawLegacyList.some((item) => {
    const meta = item?._meta;
    return Boolean(
      meta &&
        typeof meta === 'object' &&
        (meta.supportsReasoningEffort === true ||
          Array.isArray(meta.reasoningEfforts) ||
          Array.isArray(meta.reasoningLevels)),
    );
  });

  const legacyById = new Map<string, ProviderModelOption>();
  for (const item of rawLegacyList) {
    const id = (item?.modelId ?? item?.id ?? item?.name)?.trim();
    if (!id || legacyById.has(id)) continue;
    const name =
      typeof item?.name === 'string' && item.name.trim().length > 0
        ? item.name.trim()
        : id;
    const description =
      typeof item?.description === 'string' && item.description.trim().length > 0
        ? item.description.trim()
        : undefined;
    const reasoningMeta = parseModelReasoningMeta(item?._meta, anyLegacyHasReasoningMeta);
    legacyById.set(id, {
      id,
      name,
      ...(description ? { description } : {}),
      ...reasoningMeta,
    });
  }

  // When ACP configOptions provides an explicit model selector, treat it as authoritative
  // (avoiding Cartesian-product legacy IDs such as "gemini-4-neon-high" that duplicate
  // base model + thought_level). Still enrich matching model IDs with descriptions and
  // per-model reasoning metadata from legacyModels.availableModels or previous catalog.
  const previousById = new Map<string, ProviderModelOption>();
  for (const prev of previous?.models ?? []) {
    previousById.set(prev.id, prev);
  }

  const configModels = modelOption ? flattenSelectOptions(modelOption.options) : [];
  let extractedModels: ProviderModelOption[];
  if (configModels.length > 0) {
    extractedModels = configModels.map((opt) => {
      const legacy = legacyById.get(opt.id);
      const prev = previousById.get(opt.id);
      const description = opt.description ?? legacy?.description ?? prev?.description;
      const supportsReasoning = legacy?.supportsReasoning ?? prev?.supportsReasoning;
      const defaultReasoningLevel =
        legacy?.defaultReasoningLevel !== undefined
          ? legacy.defaultReasoningLevel
          : prev?.defaultReasoningLevel;
      const modelReasoningLevels =
        legacy?.reasoningLevels && legacy.reasoningLevels.length > 0
          ? legacy.reasoningLevels
          : prev?.reasoningLevels;

      return {
        id: opt.id,
        name: opt.name || legacy?.name || prev?.name || opt.id,
        ...(description ? { description } : {}),
        ...(supportsReasoning !== undefined ? { supportsReasoning } : {}),
        ...(defaultReasoningLevel !== undefined ? { defaultReasoningLevel } : {}),
        ...(modelReasoningLevels && modelReasoningLevels.length > 0
          ? { reasoningLevels: modelReasoningLevels }
          : {}),
      };
    });
  } else {
    extractedModels = Array.from(legacyById.values());
  }

  const models =
    extractedModels.length > 0 ? extractedModels : (previous?.models ?? []);

  const modelConfigId =
    (modelOption ? getConfigId(modelOption) : null) ??
    previous?.modelConfigId ??
    null;

  const currentModelId =
    (typeof modelOption?.currentValue === 'string' && modelOption.currentValue.trim()
      ? modelOption.currentValue.trim()
      : null) ??
    (typeof legacyModels?.currentModelId === 'string' && legacyModels.currentModelId.trim()
      ? legacyModels.currentModelId.trim()
      : null) ??
    previous?.currentModelId ??
    null;

  const extractedReasoning: ProviderReasoningOption[] = reasoningOption
    ? flattenSelectOptions(reasoningOption.options)
    : [];
  const reasoningLevels =
    reasoningOption !== undefined
      ? extractedReasoning
      : (previous?.reasoningLevels ?? []);

  const reasoningConfigId =
    (reasoningOption ? getConfigId(reasoningOption) : null) ??
    (reasoningOption === undefined ? (previous?.reasoningConfigId ?? null) : null);

  const reasoningLabel =
    (typeof reasoningOption?.name === 'string' && reasoningOption.name.trim()
      ? reasoningOption.name.trim()
      : null) ??
    (reasoningOption === undefined ? (previous?.reasoningLabel ?? null) : null);

  const currentReasoningLevel =
    (typeof reasoningOption?.currentValue === 'string' &&
    reasoningOption.currentValue.trim()
      ? reasoningOption.currentValue.trim()
      : null) ??
    (reasoningOption === undefined ? (previous?.currentReasoningLevel ?? null) : null);

  return {
    modelConfigId,
    currentModelId,
    models,
    reasoningConfigId,
    reasoningLabel,
    currentReasoningLevel,
    reasoningLevels,
    probedAt: now,
  };
}
