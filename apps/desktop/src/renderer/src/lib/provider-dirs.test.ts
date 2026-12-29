import { describe, expect, it } from 'vitest';
import {
  addProviderDir,
  getEffectiveProviderDirs,
  parseProviderDirsInput,
  removeProviderDir,
} from './provider-dirs';

describe('provider-dirs helpers', () => {
  it('uses driver defaults when profile.providerDirs is null or undefined', () => {
    expect(
      getEffectiveProviderDirs(
        { providerDirs: null },
        { defaultProviderDirs: ['~/.gemini'] },
      ),
    ).toEqual({
      dirs: ['~/.gemini'],
      defaults: ['~/.gemini'],
      isCustom: false,
    });

    expect(
      getEffectiveProviderDirs(
        { providerDirs: undefined },
        { defaultProviderDirs: ['~/.local/share/opencode', '~/.config/opencode'] },
      ),
    ).toEqual({
      dirs: ['~/.local/share/opencode', '~/.config/opencode'],
      defaults: ['~/.local/share/opencode', '~/.config/opencode'],
      isCustom: false,
    });
  });

  it('uses custom list when profile.providerDirs is explicitly set (including empty)', () => {
    expect(
      getEffectiveProviderDirs(
        { providerDirs: ['~/custom-grok', '/opt/grok'] },
        { defaultProviderDirs: ['~/.grok'] },
      ),
    ).toEqual({
      dirs: ['~/custom-grok', '/opt/grok'],
      defaults: ['~/.grok'],
      isCustom: true,
    });

    expect(
      getEffectiveProviderDirs(
        { providerDirs: [] },
        { defaultProviderDirs: ['~/.grok'] },
      ),
    ).toEqual({
      dirs: [],
      defaults: ['~/.grok'],
      isCustom: true,
    });
  });

  it('parses, adds, deduplicates, and removes provider directories cleanly', () => {
    expect(parseProviderDirsInput(' ~/.gemini, /opt/gemini \n ~/.gemini , ')).toEqual([
      '~/.gemini',
      '/opt/gemini',
    ]);

    expect(addProviderDir(['~/.gemini'], '  /opt/gemini  ')).toEqual({
      next: ['~/.gemini', '/opt/gemini'],
      added: true,
    });
    expect(addProviderDir(['~/.gemini'], '~/.gemini')).toEqual({
      next: ['~/.gemini'],
      added: false,
    });
    expect(addProviderDir(['~/.gemini'], '   ')).toEqual({
      next: ['~/.gemini'],
      added: false,
    });

    expect(removeProviderDir(['~/.gemini', '/opt/gemini'], '~/.gemini')).toEqual([
      '/opt/gemini',
    ]);
  });
});
