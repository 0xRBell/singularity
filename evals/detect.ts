import type { DriverRegistry } from '../packages/acp/src/index.ts';
import type { AuthStatus, ProviderProfile } from '../packages/contracts/src/index.ts';
import { ProviderProfileSchema } from '../packages/contracts/src/index.ts';
import type { DriverResolution } from './types.ts';

export const BUILTIN_SCORECARD_DRIVERS = [
  'agy',
  'claude-acp',
  'codex-acp',
  'grok',
  'opencode',
] as const;

export function probeProfile(driverId: string): ProviderProfile {
  const now = new Date().toISOString();
  return ProviderProfileSchema.parse({
    id: 'scorecard-probe',
    workspaceId: 'scorecard',
    driverId,
    name: 'Scorecard probe',
    createdAt: now,
    updatedAt: now,
  });
}

async function inspectDriver(
  registry: DriverRegistry,
  driverId: string,
): Promise<{ installed: boolean; authStatus: AuthStatus | 'missing' }> {
  const driver = registry.get(driverId);
  if (!driver) {
    return { installed: false, authStatus: 'missing' };
  }
  const detection = await driver.detectInstallation();
  if (!detection.installed) {
    return { installed: false, authStatus: 'missing' };
  }
  const authStatus = await driver.checkAuth(probeProfile(driverId));
  return { installed: true, authStatus };
}

export async function resolveScorecardDriver(
  registry: DriverRegistry,
  requestedDriverId?: string,
): Promise<DriverResolution> {
  const requested = requestedDriverId?.trim();
  if (requested) {
    if (requested === 'custom-acp') {
      return {
        ok: false,
        skipped: true,
        reason:
          'SCORECARD_DRIVER=custom-acp needs a command override; pick a built-in Driver instead.',
      };
    }
    if (!registry.get(requested)) {
      return {
        ok: false,
        skipped: true,
        reason: `Driver "${requested}" is not in the default registry.`,
      };
    }
    const inspected = await inspectDriver(registry, requested);
    if (!inspected.installed) {
      return {
        ok: false,
        skipped: true,
        reason: `Driver "${requested}" is not installed.`,
      };
    }
    if (inspected.authStatus !== 'authenticated') {
      return {
        ok: false,
        skipped: true,
        reason: `Driver "${requested}" is installed but not authenticated (${inspected.authStatus}).`,
      };
    }
    return { ok: true, driverId: requested };
  }

  const skippedNotes: string[] = [];
  for (const driverId of BUILTIN_SCORECARD_DRIVERS) {
    const inspected = await inspectDriver(registry, driverId);
    if (!inspected.installed) {
      skippedNotes.push(`${driverId}: missing`);
      continue;
    }
    if (inspected.authStatus !== 'authenticated') {
      skippedNotes.push(`${driverId}: ${inspected.authStatus}`);
      continue;
    }
    return { ok: true, driverId };
  }

  return {
    ok: false,
    skipped: true,
    reason: `No installed and authenticated Driver found (${skippedNotes.join(', ')}). Set SCORECARD_DRIVER to choose one.`,
  };
}
