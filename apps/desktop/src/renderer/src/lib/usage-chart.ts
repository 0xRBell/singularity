import type {
  ProviderQuotaPayAsYouGo,
  ProviderUsagePoint,
  TurnUsage,
} from '@singularity/contracts';

export interface UsageChartBar {
  messageId: string;
  recordedAt: string;
  value: number;
  label: string;
}

function chartValue(usage: TurnUsage): { value: number; label: string } | null {
  if (usage.totalTokens !== undefined) {
    return { value: usage.totalTokens, label: 'total tokens' };
  }
  if (usage.inputTokens !== undefined || usage.outputTokens !== undefined) {
    const input = usage.inputTokens;
    const output = usage.outputTokens;
    if (input !== undefined && output !== undefined) {
      return { value: input + output, label: 'input + output tokens' };
    }
    if (input !== undefined) return { value: input, label: 'input tokens' };
    if (output !== undefined) return { value: output, label: 'output tokens' };
  }
  return null;
}

export function buildUsageChartBars(series: ProviderUsagePoint[]): UsageChartBar[] {
  const bars: UsageChartBar[] = [];
  for (const point of series) {
    const charted = chartValue(point.usage);
    if (!charted) continue;
    bars.push({
      messageId: point.messageId,
      recordedAt: point.recordedAt,
      value: charted.value,
      label: charted.label,
    });
  }
  return bars;
}

export function formatTokenCount(value: number): string {
  return new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format(value);
}

export function formatCreditUsagePercent(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`;
}

export function formatRemainingFraction(fraction: number): string {
  return `${Math.round(fraction * 100)}% remaining`;
}

export function formatQuotaResetAt(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

function formatUsdCents(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

export function formatPayAsYouGo(payAsYouGo: ProviderQuotaPayAsYouGo): string {
  const parts: string[] = [];
  if (payAsYouGo.usedCents !== undefined && payAsYouGo.limitCents !== undefined) {
    parts.push(`${formatUsdCents(payAsYouGo.usedCents)} / ${formatUsdCents(payAsYouGo.limitCents)}`);
  } else if (payAsYouGo.usedCents !== undefined) {
    parts.push(formatUsdCents(payAsYouGo.usedCents));
  } else if (payAsYouGo.limitCents !== undefined) {
    parts.push(`limit ${formatUsdCents(payAsYouGo.limitCents)}`);
  }
  if (payAsYouGo.mode) parts.push(payAsYouGo.mode);
  return parts.join(' · ');
}
