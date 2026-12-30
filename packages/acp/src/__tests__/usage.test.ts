import { describe, expect, it } from 'vitest';
import { UNAVAILABLE_PROVIDER_QUOTA } from '@singularity/contracts';
import {
  parseAgyStructuredQuota,
  parseContextUsage,
  parseGrokBillingQuota,
  parseTurnUsage,
  quotaFromProbeResult,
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
    expect(
      parseContextUsage({ sessionUpdate: 'agent_message_chunk', used: 1, size: 2 }),
    ).toBeNull();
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

  it('maps the live grok usage --json payload and keeps only explicit fields', () => {
    expect(
      parseGrokBillingQuota({
        status: 'ok',
        plan: 'Premium',
        period: 'weekly',
        usedPercent: 42.42686890574215,
        resetsAt: '2027-01-01T02:30:17Z',
        payAsYouGo: { mode: 'limited', usedCents: 0, limitCents: 100 },
        partialFailure: null,
      }),
    ).toEqual({
      status: 'available',
      creditUsagePercent: 42.42686890574215,
      currentPeriod: 'weekly',
      subscriptionTier: 'Premium',
      resetAt: '2027-01-01T02:30:17Z',
      payAsYouGo: { mode: 'limited', usedCents: 0, limitCents: 100 },
    });
  });

  it('returns null for non-ok Grok status and keeps partial live fields', () => {
    expect(parseGrokBillingQuota({ status: 'error', usedPercent: 10 })).toBeNull();
    expect(
      parseGrokBillingQuota({
        status: 'ok',
        plan: 'Premium',
        usedPercent: 12.5,
      }),
    ).toEqual({
      status: 'available',
      creditUsagePercent: 12.5,
      subscriptionTier: 'Premium',
    });
    expect(
      parseGrokBillingQuota({
        status: 'ok',
        payAsYouGo: { usedCents: 25 },
      }),
    ).toEqual({
      status: 'available',
      payAsYouGo: { usedCents: 25 },
    });
  });

  it('parses structured agy buckets and rejects text-only /usage', () => {
    expect(
      parseAgyStructuredQuota({
        buckets: [
          {
            id: '5h',
            label: '5-hour',
            remainingFraction: 0.4,
            resetAt: '2026-12-28T22:00:00.000Z',
          },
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

  it('maps the live agy usage --json payload with group labels and reset_time', () => {
    expect(
      parseAgyStructuredQuota({
        conversation_id: '',
        status: 'SUCCESS',
        duration_seconds: 0,
        num_turns: 0,
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          thinking_tokens: 0,
          cache_read_tokens: 0,
          total_tokens: 0,
        },
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [
                  {
                    id: 'gemini-weekly',
                    name: 'Weekly Limit Remaining',
                    window: 'weekly',
                    remaining_fraction: 0.9080948233604431,
                    reset_time: '2027-01-03T14:39:06Z',
                  },
                  {
                    id: 'gemini-5h',
                    name: 'Five Hour Limit Remaining',
                    window: '5h',
                    remaining_fraction: 0.5834326148033142,
                    reset_time: '2026-12-29T02:01:05Z',
                  },
                ],
              },
              {
                name: 'Claude and GPT models',
                buckets: [
                  {
                    id: '3p-weekly',
                    name: 'Weekly Limit Remaining',
                    window: 'weekly',
                    remaining_fraction: 1,
                  },
                  {
                    id: '3p-5h',
                    name: 'Five Hour Limit Remaining',
                    window: '5h',
                    remaining_fraction: 1,
                  },
                ],
              },
            ],
          },
        },
      }),
    ).toEqual({
      status: 'available',
      buckets: [
        {
          id: 'gemini-weekly',
          label: 'Gemini Models · Weekly Limit Remaining',
          remainingFraction: 0.9080948233604431,
          resetAt: '2027-01-03T14:39:06Z',
        },
        {
          id: 'gemini-5h',
          label: 'Gemini Models · Five Hour Limit Remaining',
          remainingFraction: 0.5834326148033142,
          resetAt: '2026-12-29T02:01:05Z',
        },
        {
          id: '3p-weekly',
          label: 'Claude and GPT models · Weekly Limit Remaining',
          remainingFraction: 1,
        },
        {
          id: '3p-5h',
          label: 'Claude and GPT models · Five Hour Limit Remaining',
          remainingFraction: 1,
        },
      ],
    });
  });

  it('returns null for non-SUCCESS agy status and empty groups', () => {
    expect(
      parseAgyStructuredQuota({
        status: 'ERROR',
        command: { data: { groups: [{ name: 'Gemini Models', buckets: [] }] } },
      }),
    ).toBeNull();
    expect(
      parseAgyStructuredQuota({
        status: 'SUCCESS',
        command: { data: { groups: [] } },
      }),
    ).toBeNull();
  });

  it('fails open when a CLI probe times out, exits non-zero, or returns invalid JSON', () => {
    const liveGrok = JSON.stringify({
      status: 'ok',
      plan: 'Premium',
      period: 'weekly',
      usedPercent: 42.4,
    });
    expect(
      quotaFromProbeResult(
        { timedOut: false, exitCode: 0, stdout: liveGrok },
        parseGrokBillingQuota,
      ),
    ).toEqual({
      status: 'available',
      creditUsagePercent: 42.4,
      currentPeriod: 'weekly',
      subscriptionTier: 'Premium',
    });
    expect(
      quotaFromProbeResult(
        { timedOut: true, exitCode: null, stdout: liveGrok },
        parseGrokBillingQuota,
      ),
    ).toEqual(UNAVAILABLE_PROVIDER_QUOTA);
    expect(
      quotaFromProbeResult(
        { timedOut: false, exitCode: 1, stdout: liveGrok },
        parseGrokBillingQuota,
      ),
    ).toEqual(UNAVAILABLE_PROVIDER_QUOTA);
    expect(
      quotaFromProbeResult(
        { timedOut: false, error: 'spawn failed', exitCode: null, stdout: '' },
        parseGrokBillingQuota,
      ),
    ).toEqual(UNAVAILABLE_PROVIDER_QUOTA);
    expect(
      quotaFromProbeResult(
        { timedOut: false, exitCode: 0, stdout: 'not-json' },
        parseGrokBillingQuota,
      ),
    ).toEqual(UNAVAILABLE_PROVIDER_QUOTA);
    expect(
      quotaFromProbeResult(
        { timedOut: false, exitCode: 0, stdout: '{"status":"SUCCESS"}' },
        parseAgyStructuredQuota,
      ),
    ).toEqual(UNAVAILABLE_PROVIDER_QUOTA);
  });
});
