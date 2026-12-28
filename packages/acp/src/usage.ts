import {
  TurnUsageSchema,
  type ContextUsage,
  type ProviderQuota,
  type ProviderQuotaBucket,
  type TurnUsage,
} from '@singularity/contracts';

const COST_USD_TICKS_PER_DOLLAR = 10_000_000_000;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asNonNegativeNumber(value: unknown): number | undefined {
  const n = asFiniteNumber(value);
  return n !== undefined && n >= 0 ? n : undefined;
}

function copyTokenField(
  target: Record<string, number>,
  source: Record<string, unknown>,
  key: string,
): void {
  const value = asNonNegativeNumber(source[key]);
  if (value !== undefined) target[key] = value;
}

function parseCostUsd(source: Record<string, unknown>): number | undefined {
  if (source.usageIsIncomplete === true || source.costIsPartial === true) {
    return undefined;
  }
  const ticks = asNonNegativeNumber(source.costUsdTicks);
  if (ticks === undefined) return undefined;
  return ticks / COST_USD_TICKS_PER_DOLLAR;
}

function parseUsageObject(value: unknown): TurnUsage | null {
  const source = asRecord(value);
  if (!source) return null;

  const fields: Record<string, number> = {};
  copyTokenField(fields, source, 'inputTokens');
  copyTokenField(fields, source, 'outputTokens');
  copyTokenField(fields, source, 'cachedReadTokens');
  copyTokenField(fields, source, 'cacheCreationTokens');
  copyTokenField(fields, source, 'cachedWriteTokens');
  copyTokenField(fields, source, 'reasoningTokens');
  copyTokenField(fields, source, 'thoughtTokens');
  copyTokenField(fields, source, 'totalTokens');
  copyTokenField(fields, source, 'modelCalls');
  copyTokenField(fields, source, 'numTurns');

  const costUsd = parseCostUsd(source);
  const candidate = {
    ...fields,
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
  const parsed = TurnUsageSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

/** Map Grok `_meta.usage` and agy `usage` into one optional turn-usage record. */
export function parseTurnUsage(result: unknown): TurnUsage | null {
  const record = asRecord(result);
  if (!record) return null;

  const fromUsage = parseUsageObject(record.usage);
  if (fromUsage) return fromUsage;

  const meta = asRecord(record._meta);
  if (!meta) return null;
  return parseUsageObject(meta.usage);
}

export function parseContextUsage(update: unknown): ContextUsage | null {
  const record = asRecord(update);
  if (!record) return null;

  const kind =
    typeof record.sessionUpdate === 'string'
      ? record.sessionUpdate
      : typeof record.type === 'string'
        ? record.type
        : '';
  if (kind !== 'usage_update') return null;

  const used = asNonNegativeNumber(record.used);
  const size = asNonNegativeNumber(record.size);
  if (used === undefined || size === undefined) return null;

  const costRecord = asRecord(record.cost);
  const amount = costRecord ? asFiniteNumber(costRecord.amount) : undefined;
  const currency =
    costRecord && typeof costRecord.currency === 'string' && costRecord.currency.trim()
      ? costRecord.currency.trim()
      : undefined;

  return {
    used,
    size,
    ...(amount !== undefined && currency ? { cost: { amount, currency } } : {}),
  };
}

function copyOptionalNumber(
  target: ProviderQuota,
  source: Record<string, unknown>,
  key: 'creditUsagePercent' | 'prepaidBalance',
): void {
  const value = asFiniteNumber(source[key]);
  if (value !== undefined) target[key] = value;
}

function copyOptionalString(
  target: ProviderQuota,
  source: Record<string, unknown>,
  key: 'currentPeriod' | 'subscriptionTier',
): void {
  const value = source[key];
  if (typeof value === 'string' && value.trim()) target[key] = value.trim();
}

/**
 * Parse a Grok billing payload. Returns null when no confirmed fields are present.
 * Does not invent remaining percentages from used/limit.
 */
export function parseGrokBillingQuota(result: unknown): ProviderQuota | null {
  const record = asRecord(result);
  if (!record) return null;

  const config = asRecord(record.config) ?? record;
  const quota: ProviderQuota = { status: 'available' };
  copyOptionalNumber(quota, config, 'creditUsagePercent');
  copyOptionalNumber(quota, config, 'prepaidBalance');
  copyOptionalString(quota, config, 'currentPeriod');
  copyOptionalString(quota, record, 'subscriptionTier');
  if (typeof record.onDemandEnabled === 'boolean') {
    quota.onDemandEnabled = record.onDemandEnabled;
  } else if (typeof config.onDemandEnabled === 'boolean') {
    quota.onDemandEnabled = config.onDemandEnabled;
  }

  const hasField =
    quota.creditUsagePercent !== undefined ||
    quota.prepaidBalance !== undefined ||
    quota.currentPeriod !== undefined ||
    quota.subscriptionTier !== undefined ||
    quota.onDemandEnabled !== undefined;
  return hasField ? quota : null;
}

function parseQuotaBucket(value: unknown, index: number): ProviderQuotaBucket | null {
  const record = asRecord(value);
  if (!record) return null;

  const id =
    (typeof record.id === 'string' && record.id.trim()) ||
    (typeof record.name === 'string' && record.name.trim()) ||
    (typeof record.window === 'string' && record.window.trim()) ||
    `bucket-${index}`;

  const remainingFraction = asFiniteNumber(record.remainingFraction ?? record.remaining_fraction);
  const remaining = asFiniteNumber(record.remaining);
  const limit = asFiniteNumber(record.limit);
  const resetAt =
    (typeof record.resetAt === 'string' && record.resetAt.trim()) ||
    (typeof record.reset_at === 'string' && record.reset_at.trim()) ||
    undefined;
  const label =
    (typeof record.label === 'string' && record.label.trim()) ||
    (typeof record.name === 'string' && record.name.trim()) ||
    undefined;

  if (
    remainingFraction === undefined &&
    remaining === undefined &&
    limit === undefined &&
    !resetAt
  ) {
    return null;
  }

  return {
    id,
    ...(label ? { label } : {}),
    ...(remainingFraction !== undefined && remainingFraction >= 0 && remainingFraction <= 1
      ? { remainingFraction }
      : {}),
    ...(remaining !== undefined ? { remaining } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(resetAt ? { resetAt } : {}),
  };
}

/**
 * Parse structured agy quota buckets. Text-only `/usage` replies return null.
 * Does not scrape tokens or wrap `agy -p`.
 */
export function parseAgyStructuredQuota(result: unknown): ProviderQuota | null {
  if (typeof result === 'string') return null;
  const record = asRecord(result);
  if (!record) return null;

  const rawBuckets = Array.isArray(record.buckets)
    ? record.buckets
    : Array.isArray(record.quotaBuckets)
      ? record.quotaBuckets
      : Array.isArray(asRecord(record.quota)?.buckets)
        ? (asRecord(record.quota)?.buckets as unknown[])
        : null;
  if (!rawBuckets) return null;

  const buckets = rawBuckets
    .map((bucket, index) => parseQuotaBucket(bucket, index))
    .filter((bucket): bucket is ProviderQuotaBucket => bucket !== null);
  if (buckets.length === 0) return null;
  return { status: 'available', buckets };
}
