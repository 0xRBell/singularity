import { describe, expect, it } from 'vitest';
import {
  HORIZON_VARIANT_LIST,
  buildLocalFallbackAvatarDataUrl,
  encodeHorizonSelection,
  isSafeImageAvatarUrl,
  pickDefaultHorizonVariant,
  resolveHorizonLook,
  resolveHorizonVariantId,
} from './avatars';

describe('avatars helper', () => {
  it('resolves explicit horizon variants and maps legacy emoji/icon avatars gracefully', () => {
    expect(resolveHorizonVariantId({ kind: 'horizon', value: 'nebula' })).toBe('nebula');
    expect(resolveHorizonVariantId({ kind: 'emoji', value: '🛠️' })).toBe('cobalt');
    expect(resolveHorizonVariantId({ kind: 'emoji', value: '🔬' })).toBe('sage');
    expect(resolveHorizonVariantId({ kind: 'icon', value: 'bot' })).toBe('classic');

    // Deterministic fallback for unrecognized legacy avatars using bot seed
    const a = resolveHorizonVariantId({ kind: 'emoji', value: '🦊' }, 'bot_alpha');
    const b = resolveHorizonVariantId({ kind: 'emoji', value: '🦊' }, 'bot_alpha');
    expect(a).toBe(b);
    expect(HORIZON_VARIANT_LIST.some((v) => v.id === a)).toBe(true);
  });

  it('cycles unused Horizon variants when picking defaults for new Bots', () => {
    expect(pickDefaultHorizonVariant([])).toBe('classic');
    expect(
      pickDefaultHorizonVariant([
        { id: 'b1', avatar: { kind: 'horizon', value: 'classic' } },
      ]),
    ).toBe('cobalt');
    expect(
      pickDefaultHorizonVariant([
        { id: 'b1', avatar: { kind: 'horizon', value: 'classic' } },
        { id: 'b2', avatar: { kind: 'horizon', value: 'cobalt' } },
        { id: 'b3', avatar: { kind: 'image', value: 'data:image/png;base64,AAAA' } },
      ]),
    ).toBe('sage');
  });

  it('validates safe base64 image avatar URLs and rejects unsafe schemes', () => {
    expect(isSafeImageAvatarUrl('data:image/webp;base64,UklGRg==')).toBe(true);
    expect(isSafeImageAvatarUrl('data:image/png;base64,iVBORw0KGgo=')).toBe(true);
    expect(isSafeImageAvatarUrl('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=')).toBe(true);
    expect(isSafeImageAvatarUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeImageAvatarUrl('https://example.com/a.png')).toBe(false);
    expect(isSafeImageAvatarUrl('')).toBe(false);
    expect(isSafeImageAvatarUrl(null)).toBe(false);
  });

  it('stores a mascot body, face, and color, and still reads older values', () => {
    expect(encodeHorizonSelection('halo', 'wink', 'coral')).toBe('halo:wink:coral');
    expect(resolveHorizonLook({ kind: 'horizon', value: 'halo:wink:coral' })).toMatchObject({
      shape: 'halo',
      expression: 'wink',
      color: 'coral',
      variantId: 'ember',
    });
    expect(resolveHorizonLook({ kind: 'horizon', value: 'wink:coral' })).toMatchObject({
      shape: 'headphones',
      expression: 'wink',
      color: 'coral',
      variantId: 'ember',
    });
    expect(resolveHorizonLook({ kind: 'horizon', value: 'nebula' })).toMatchObject({
      shape: 'classic',
      expression: 'happy',
      color: 'violet',
      variantId: 'nebula',
    });
    expect(
      resolveHorizonVariantId({ kind: 'horizon', value: 'starry:cobalt' }, 'ignored'),
    ).toBe('cobalt');
    expect(
      resolveHorizonVariantId({ kind: 'horizon', value: 'cube:thinking:rose' }, 'ignored'),
    ).toBe('rose');
    expect(
      pickDefaultHorizonVariant([
        { id: 'b1', avatar: { kind: 'horizon', value: 'headphones:wink:cobalt' } },
      ]),
    ).toBe('classic');
  });

  it('defines 8 distinct flat color variants across all built-in Bot icons', () => {
    const fills = new Set(HORIZON_VARIANT_LIST.map((v) => v.fill));
    expect(HORIZON_VARIANT_LIST).toHaveLength(8);
    expect(fills.size).toBe(8);
  });

  it('builds a valid local fallback SVG data URL', () => {
    const url = buildLocalFallbackAvatarDataUrl('friendly coder', 'mascot', 'Builder');
    expect(isSafeImageAvatarUrl(url)).toBe(true);
    expect(url.startsWith('data:image/svg+xml;base64,')).toBe(true);
  });
});
