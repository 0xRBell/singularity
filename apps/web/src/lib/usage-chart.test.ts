import { describe, expect, it } from 'vitest';
import {
  aggregateUsageSeries,
  buildDetailedUsageChartBars,
  buildUsageChartBars,
  formatCompactTokenCount,
  formatCostUsd,
  formatCreditUsagePercent,
  formatFillPercent,
  formatPayAsYouGo,
  formatQuotaResetAt,
  formatRelativeResetCountdown,
  formatRelativeTimeAgo,
  formatRemainingFraction,
  formatTurnUsageFields,
  getBucketRemainingPercent,
  getContextFillPercent,
  getContextHealthTone,
  getCreditRemainingPercent,
  getQuotaHealthTone,
  presentSegmentKinds,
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

describe('buildDetailedUsageChartBars & presentSegmentKinds', () => {
  it('builds stacked segments only from reported component fields and preserves source/usage', () => {
    const bars = buildDetailedUsageChartBars([
      {
        messageId: 'm1',
        providerProfileId: 'p1',
        source: 'conversation',
        recordedAt: '2026-12-28T12:00:00.000Z',
        usage: { totalTokens: 500 },
      },
      {
        messageId: 'm2',
        providerProfileId: 'p1',
        source: 'code_session',
        recordedAt: '2026-12-28T12:05:00.000Z',
        usage: {
          inputTokens: 100,
          cachedReadTokens: 600,
          reasoningTokens: 200,
          outputTokens: 100,
          totalTokens: 1000,
        },
      },
    ]);

    expect(bars).toHaveLength(2);
    const [first, second] = bars;
    expect(first?.segments).toEqual([]);
    expect(first?.source).toBe('conversation');

    expect(second?.source).toBe('code_session');
    expect(second?.segments.map((s) => s.kind)).toEqual([
      'input',
      'cacheRead',
      'reasoning',
      'output',
    ]);
    expect(second?.segments[1]?.fraction).toBeCloseTo(0.6);
    expect(presentSegmentKinds(bars)).toEqual(['input', 'cacheRead', 'reasoning', 'output']);
  });
});

describe('formatTurnUsageFields & aggregateUsageSeries', () => {
  it('includes all reported TurnUsage fields including modelCalls, numTurns, and costUsd', () => {
    const fields = formatTurnUsageFields({
      inputTokens: 1200,
      outputTokens: 350,
      cachedReadTokens: 8000,
      cacheCreationTokens: 500,
      cachedWriteTokens: 250,
      reasoningTokens: 400,
      thoughtTokens: 100,
      totalTokens: 10800,
      modelCalls: 3,
      numTurns: 2,
      costUsd: 0.0425,
    });

    expect(fields.map((f) => [f.label, f.value])).toEqual([
      ['Input', '1,200'],
      ['Output', '350'],
      ['Cache read', '8,000'],
      ['Cache create', '500'],
      ['Cache write', '250'],
      ['Reasoning', '400'],
      ['Thought', '100'],
      ['Total', '10,800'],
      ['Model calls', '3'],
      ['Turns', '2'],
      ['Cost', '$0.0425'],
    ]);
  });

  it('aggregates sums across reported turns and tracks partial reporting counts', () => {
    const aggregated = aggregateUsageSeries([
      {
        messageId: 'm1',
        providerProfileId: 'p1',
        source: 'conversation',
        recordedAt: '2026-12-28T12:00:00.000Z',
        usage: { inputTokens: 100, outputTokens: 50, costUsd: 0.01 },
      },
      {
        messageId: 'm2',
        providerProfileId: 'p1',
        source: 'code_session',
        recordedAt: '2026-12-28T12:01:00.000Z',
        usage: { inputTokens: 250, cachedReadTokens: 1000 },
      },
    ]);

    expect(
      aggregated.map((f) => ({
        label: f.label,
        value: f.value,
        reportedCount: f.reportedCount,
        totalTurns: f.totalTurns,
      })),
    ).toEqual([
      { label: 'Input', value: '350', reportedCount: 2, totalTurns: 2 },
      { label: 'Output', value: '50', reportedCount: 1, totalTurns: 2 },
      { label: 'Cache read', value: '1,000', reportedCount: 1, totalTurns: 2 },
      { label: 'Cost', value: '$0.0100', reportedCount: 1, totalTurns: 2 },
    ]);
  });
});

describe('quota formatters & health helpers', () => {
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

  it('computes bucket and credit remaining percentages and health tones', () => {
    expect(getBucketRemainingPercent({ id: 'b1', remainingFraction: 0.82 })).toBeCloseTo(82);
    expect(getBucketRemainingPercent({ id: 'b2', remaining: 25, limit: 100 })).toBe(25);
    expect(getBucketRemainingPercent({ id: 'b3', remaining: 10 })).toBeNull();
    expect(getCreditRemainingPercent(42.5)).toBe(57.5);
    expect(getCreditRemainingPercent(120)).toBe(0);

    expect(getQuotaHealthTone(85)).toBe('ok');
    expect(getQuotaHealthTone(31)).toBe('ok');
    expect(getQuotaHealthTone(30)).toBe('warn');
    expect(getQuotaHealthTone(11)).toBe('warn');
    expect(getQuotaHealthTone(10)).toBe('err');
    expect(getQuotaHealthTone(0)).toBe('err');
  });

  it('formats relative reset countdowns cleanly', () => {
    const now = new Date('2026-12-29T12:00:00.000Z');
    expect(formatRelativeResetCountdown('2026-12-29T13:47:00.000Z', now)).toBe('in 1h 47m');
    expect(formatRelativeResetCountdown('2027-01-03T12:00:00.000Z', now)).toBe('in 5d');
    expect(formatRelativeResetCountdown('2026-12-29T12:23:00.000Z', now)).toBe('in 23m');
    expect(formatRelativeResetCountdown('2026-12-29T11:00:00.000Z', now)).toBeNull();
    expect(formatRelativeResetCountdown('invalid', now)).toBeNull();
  });
});

describe('context fill & compact formatters', () => {
  it('computes context fill percent, tone, and relative updated timestamps', () => {
    expect(getContextFillPercent(7800, 200000)).toBeCloseTo(3.9);
    expect(getContextFillPercent(100, 0)).toBe(0);
    expect(formatFillPercent(3.9)).toBe('3.9%');
    expect(formatFillPercent(0.05)).toBe('<0.1%');
    expect(formatFillPercent(100)).toBe('100%');

    expect(getContextHealthTone(50)).toBe('primary');
    expect(getContextHealthTone(80)).toBe('warn');
    expect(getContextHealthTone(95)).toBe('err');

    const now = new Date('2026-12-29T12:00:00.000Z');
    expect(formatRelativeTimeAgo('2026-12-29T11:59:30.000Z', now)).toBe('just now');
    expect(formatRelativeTimeAgo('2026-12-29T11:45:00.000Z', now)).toBe('15m ago');
    expect(formatRelativeTimeAgo('2026-12-29T09:00:00.000Z', now)).toBe('3h ago');
    expect(formatRelativeTimeAgo('2026-12-27T12:00:00.000Z', now)).toBe('2d ago');

    expect(formatCompactTokenCount(850)).toBe('850');
    expect(formatCompactTokenCount(142300)).toBe('142k');
    expect(formatCompactTokenCount(12400)).toBe('12.4k');
    expect(formatCompactTokenCount(1_250_000)).toBe('1.3M');

    expect(formatCostUsd(0)).toBe('$0.00');
    expect(formatCostUsd(0.0042)).toBe('$0.0042');
    expect(formatCostUsd(2.5)).toBe('$2.50');
  });
});
