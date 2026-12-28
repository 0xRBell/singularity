import type { ProviderUsagePoint, TurnUsage } from '@singularity/contracts';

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
