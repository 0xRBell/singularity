import { describe, expect, it } from 'vitest';
import { resolveModelBrand } from './model-icons';

describe('resolveModelBrand', () => {
  it('resolves model family from modelId and modelName before falling back to driver', () => {
    expect(
      resolveModelBrand({
        modelId: 'claude-sonnet-4-5',
        modelName: 'Claude Sonnet 4.5',
        driverId: 'agy',
      }),
    ).toBe('claude');

    expect(
      resolveModelBrand({
        modelId: 'gemini-4-neon',
        modelName: 'Gemini 4 Neon',
        driverId: 'agy',
      }),
    ).toBe('gemini');

    expect(
      resolveModelBrand({
        modelId: 'gpt-5-codex',
        modelName: 'GPT-5 Codex',
        driverId: 'opencode',
      }),
    ).toBe('openai');

    expect(
      resolveModelBrand({
        modelId: 'o3-mini',
        modelName: 'o3 Mini',
        driverId: 'codex-acp',
      }),
    ).toBe('openai');

    expect(
      resolveModelBrand({
        modelId: 'grok-3-fast',
        modelName: 'Grok 3 Fast',
        driverId: 'grok',
      }),
    ).toBe('grok');

    expect(resolveModelBrand({ modelId: 'deepseek-r1', driverId: 'opencode' })).toBe('deepseek');
    expect(resolveModelBrand({ modelId: 'llama-3.3-70b', driverId: 'opencode' })).toBe('meta');
    expect(resolveModelBrand({ modelId: 'codestral-latest', driverId: 'opencode' })).toBe(
      'mistral',
    );
    expect(resolveModelBrand({ modelId: 'qwen-2.5-coder', driverId: 'opencode' })).toBe('qwen');
    expect(resolveModelBrand({ modelId: 'kimi-k2', driverId: 'opencode' })).toBe('kimi');
    expect(resolveModelBrand({ modelId: 'glm-4.5', driverId: 'opencode' })).toBe('glm');
    expect(resolveModelBrand({ modelId: 'minimax-m1', driverId: 'opencode' })).toBe('minimax');
  });

  it('falls back to driverId for router/auto or default selections', () => {
    expect(resolveModelBrand({ modelId: 'auto', modelName: 'Auto', driverId: 'grok' })).toBe(
      'grok',
    );
    expect(resolveModelBrand({ modelId: 'auto', modelName: 'Auto', driverId: 'agy' })).toBe(
      'antigravity',
    );
    expect(resolveModelBrand({ driverId: 'claude-acp' })).toBe('claude');
    expect(resolveModelBrand({ driverId: 'codex-acp' })).toBe('openai');
    expect(resolveModelBrand({ driverId: 'opencode' })).toBe('opencode');
    expect(resolveModelBrand({ modelId: 'my-custom-llm', driverId: 'custom-acp' })).toBe('generic');
  });

  it('does not falsely match o1/o3/o4 substrings inside unrelated words', () => {
    expect(resolveModelBrand({ modelId: 'proto3-custom', driverId: 'custom-acp' })).toBe('generic');
  });
});
