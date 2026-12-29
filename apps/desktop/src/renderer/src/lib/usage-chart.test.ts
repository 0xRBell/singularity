import { describe, expect, it } from 'vitest';
import {
  buildUsageChartBars,
  formatCreditUsagePercent,
  formatPayAsYouGo,
  formatQuotaResetAt,
  formatRemainingFraction,
} from './usage-chart';

describe('buildUsageChartBars', () => {
  it('charts only reported token fields and skips points with no token counts', () => {
    expect(
      buildUsageChartBars([
        {
          messageId: 'm1',
          providerProfileId: 'p1',
          source: 'conversation',
          recordedAt: '2026-12-28T12:00:00.000Z',
          usage: { totalTokens: 40 },
        },
        {
          messageId: 'm2',
          providerProfileId: 'p1',
          source: 'conversation',
          recordedAt: '2026-12-28T12:01:00.000Z',
          usage: { costUsd: 1.25 },
        },
        {
          messageId: 'm3',
          providerProfileId: 'p1',
          source: 'code_session',
          recordedAt: '2026-12-28T12:02:00.000Z',
          usage: { inputTokens: 10, outputTokens: 5 },
        },
      ]),
    ).toEqual([
      {
        messageId: 'm1',
        recordedAt: '2026-12-28T12:00:00.000Z',
        value: 40,
        label: 'total tokens',
      },
      {
        messageId: 'm3',
        recordedAt: '2026-12-28T12:02:00.000Z',
        value: 15,
        label: 'input + output tokens',
      },
    ]);
  });

  it('returns no bars when the series is empty or usage has no token counts', () => {
    expect(buildUsageChartBars([])).toEqual([]);
    expect(
      buildUsageChartBars([
        {
          messageId: 'm-cost-only',
          providerProfileId: 'p1',
          source: 'conversation',
          recordedAt: '2026-12-28T12:03:00.000Z',
          usage: { costUsd: 0.4 },
        },
      ]),
    ).toEqual([]);
  });
});

describe('quota formatters', () => {
  it('formats credit usage, remaining fraction, reset times, and pay-as-you-go', () => {
    expect(formatCreditUsagePercent(42.42686890574215)).toBe('42.4%');
    expect(formatCreditUsagePercent(42)).toBe('42%');
    expect(formatRemainingFraction(0.9080948233604431)).toBe('91% remaining');
    expect(formatRemainingFraction(1)).toBe('100% remaining');
    expect(formatQuotaResetAt('not-a-date')).toBe('not-a-date');
    expect(formatQuotaResetAt('2027-01-03T14:39:06Z')).toMatch(/Jan/);
    expect(formatPayAsYouGo({ mode: 'limited', usedCents: 0, limitCents: 100 })).toBe(
      '$0.00 / $1.00 · limited',
    );
    expect(formatPayAsYouGo({ usedCents: 25 })).toBe('$0.25');
  });
});
