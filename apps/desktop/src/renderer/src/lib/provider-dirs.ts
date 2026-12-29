import type { ProviderProfile } from '@singularity/contracts';
import type { DetectedDriver } from './api/types';

export interface EffectiveProviderDirsState {
  dirs: string[];
  defaults: string[];
  isCustom: boolean;
}

export function getEffectiveProviderDirs(
  profile: Pick<ProviderProfile, 'providerDirs'>,
  driver?: Pick<DetectedDriver, 'defaultProviderDirs'> | null,
): EffectiveProviderDirsState {
  const defaults = (driver?.defaultProviderDirs ?? [])
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (profile.providerDirs !== undefined && profile.providerDirs !== null) {
    return {
      dirs: profile.providerDirs,
      defaults,
      isCustom: true,
    };
  }
  return {
    dirs: defaults,
    defaults,
    isCustom: false,
  };
}

export function parseProviderDirsInput(raw: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of raw.split(/[\n,]+/)) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

export function addProviderDir(
  currentDirs: readonly string[],
  rawInput: string,
): { next: string[]; added: boolean } {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { next: [...currentDirs], added: false };
  }
  if (currentDirs.includes(trimmed)) {
    return { next: [...currentDirs], added: false };
  }
  return { next: [...currentDirs, trimmed], added: true };
}

export function removeProviderDir(
  currentDirs: readonly string[],
  dirToRemove: string,
): string[] {
  return currentDirs.filter((entry) => entry !== dirToRemove);
}
