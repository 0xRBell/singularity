import { describe, expect, it } from 'vitest';
import {
  parseAgyStructuredQuota,
  parseContextUsage,
  parseGrokBillingQuota,
  parseTurnUsage,
} from '../usage.js';

describe('parseTurnUsage', () => {
  it('maps Grok _meta.usage token counts and complete costUsdTicks', () => {
    expect(
      parseTurnUsage({
        stopReason: 'end_turn',
        _meta: {
          usage: {
            inputTokens: 120,
            outputTokens: 40,
            cachedReadTokens: 10,
            cacheCreationTokens: 2,
            reasoningTokens: 8,
            totalTokens: 160,
            modelCalls: 1,
            numTurns: 1,
            costUsdTicks: 25_000_000_000,
          },
        },
      }),
    ).toEqual({
      inputTokens: 120,
      outputTokens: 40,
      cachedReadTokens: 10,
      cacheCreationTokens: 2,
      reasoningTokens: 8,
      totalTokens: 160,
      modelCalls: 1,
      numTurns: 1,
      costUsd: 2.5,
    });
  });

  it('maps agy prompt usage and treats missing cost as unknown', () => {
    expect(
      parseTurnUsage({
        stopReason: 'end_turn',
        usage: {
          inputTokens: 80,
          outputTokens: 20,
          cachedReadTokens: 4,
          cachedWriteTokens: 1,
          thoughtTokens: 6,
          totalTokens: 100,
        },
      }),
    ).toEqual({
      inputTokens: 80,
      outputTokens: 20,
      cachedReadTokens: 4,
      cachedWriteTokens: 1,
      thoughtTokens: 6,
      totalTokens: 100,
    });
  });

  it('omits incomplete or partial Grok cost', () => {
    expect(
      parseTurnUsage({
        _meta: {
          usage: {
            inputTokens: 10,
            costUsdTicks: 10_000_000_000,
            usageIsIncomplete: true,
          },
        },
      }),
    ).toEqual({ inputTokens: 10 });

    expect(
      parseTurnUsage({
        _meta: {
          usage: {
            outputTokens: 4,
            costUsdTicks: 10_000_000_000,
            costIsPartial: true,
          },
        },
      }),
    ).toEqual({ outputTokens: 4 });
  });

  it('returns null when usage is missing', () => {
    expect(parseTurnUsage({ stopReason: 'end_turn' })).toBeNull();
    expect(parseTurnUsage(null)).toBeNull();
    expect(parseTurnUsage({ stopReason: 'end_turn', usage: {} })).toBeNull();
    expect(parseTurnUsage({ stopReason: 'end_turn', _meta: { usage: {} } })).toBeNull();
  });
});

describe('parseContextUsage', () => {
  it('reads usage_update used and size as session context', () => {
    expect(
      parseContextUsage({
        sessionUpdate: 'usage_update',
        used: 1200,
        size: 8000,
      }),
    ).toEqual({ used: 1200, size: 8000 });
  });

  it('keeps optional reported cost and ignores other updates', () => {
    expect(
      parseContextUsage({
        sessionUpdate: 'usage_update',
        used: 10,
        size: 100,
        cost: { amount: 0.02, currency: 'USD' },
      }),
    ).toEqual({ used: 10, size: 100, cost: { amount: 0.02, currency: 'USD' } });
    expect(parseContextUsage({ sessionUpdate: 'agent_message_chunk', used: 1, size: 2 })).toBeNull();
    expect(parseContextUsage({ sessionUpdate: 'usage_update', used: 1 })).toBeNull();
  });
});

describe('quota parsers', () => {
  it('keeps only confirmed Grok billing fields and does not invent remaining percent', () => {
    expect(
      parseGrokBillingQuota({
        config: {
          creditUsagePercent: 42,
          currentPeriod: '2026-12',
          prepaidBalance: 12.5,
          monthlyLimit: 100,
          used: 42,
        },
        subscriptionTier: 'super',
        onDemandEnabled: false,
      }),
    ).toEqual({
      status: 'available',
      creditUsagePercent: 42,
      currentPeriod: '2026-12',
      prepaidBalance: 12.5,
      subscriptionTier: 'super',
      onDemandEnabled: false,
    });
  });

  it('returns null for missing Grok billing fields', () => {
    expect(parseGrokBillingQuota({})).toBeNull();
    expect(parseGrokBillingQuota(null)).toBeNull();
  });

  it('parses structured agy buckets and rejects text-only /usage', () => {
    expect(
      parseAgyStructuredQuota({
        buckets: [
          { id: '5h', label: '5-hour', remainingFraction: 0.4, resetAt: '2026-12-28T22:00:00.000Z' },
          { id: 'weekly', remaining: 12, limit: 50 },
        ],
      }),
    ).toEqual({
      status: 'available',
      buckets: [
        { id: '5h', label: '5-hour', remainingFraction: 0.4, resetAt: '2026-12-28T22:00:00.000Z' },
        { id: 'weekly', remaining: 12, limit: 50 },
      ],
    });
    expect(parseAgyStructuredQuota('5-hour remaining: 40%')).toBeNull();
    expect(parseAgyStructuredQuota({ text: 'weekly quota remaining' })).toBeNull();
    expect(parseAgyStructuredQuota(null)).toBeNull();
    expect(parseAgyStructuredQuota({ buckets: [] })).toBeNull();
  });
});
