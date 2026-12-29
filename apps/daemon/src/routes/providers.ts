import crypto from 'node:crypto';
import { Hono } from 'hono';
import {
  CreateProviderProfileInputSchema,
  DriverCapabilitiesSchema,
  ProviderModelCatalogSchema,
  ProviderQuotaSchema,
  ProviderUsageDashboardSchema,
  UNAVAILABLE_PROVIDER_QUOTA,
  UpdateProviderProfileInputSchema,
  type AuthStatus,
  type DriverCapabilities,
  type ProviderModelCatalog,
  type ProviderProfile,
  type ProviderQuota,
  type ProviderUsageDashboard,
} from '@singularity/contracts';
import {
  validateProviderDirPath,
  type DetectionResult,
  type ProviderDriver,
} from '@singularity/acp';
import type { StorageProvider } from '@singularity/storage';
import type { WsHub } from '../ws-hub.js';
import { parseJsonBody, type DaemonAppEnv } from './helpers.js';

export interface DriverProbeResult {
  ok: boolean;
  authStatus: AuthStatus;
  capabilities?: DriverCapabilities;
  models?: string[];
  modelCatalog?: ProviderModelCatalog;
  error?: string;
}

export interface ProviderRuntimeAdapter {
  listDrivers(): ProviderDriver[];
  getDriver(driverId: string): ProviderDriver | undefined;
  probeProfile?(driver: ProviderDriver, profile: ProviderProfile): Promise<DriverProbeResult>;
}

export interface ProviderRoutesOptions {
  storage: StorageProvider;
  runtime: ProviderRuntimeAdapter;
  wsHub?: WsHub;
  appInternalRoot?: string;
  onProviderDirsChanged?: (profile: ProviderProfile) => Promise<void> | void;
  resolveProfileEnv?: (
    workspaceId: string,
    profile: ProviderProfile,
  ) => Promise<Record<string, string>>;
  redactText?: (text: string) => string;
}

function normalizeAndValidateProviderDirs(
  rawDirs: string[] | null | undefined,
  opts: { appInternalRoot?: string; workspaceRoot?: string },
): { ok: true; dirs: string[] | null | undefined } | { ok: false; error: string } {
  if (rawDirs === undefined || rawDirs === null) {
    return { ok: true, dirs: rawDirs };
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of rawDirs) {
    const check = validateProviderDirPath(raw, {
      appInternalRoot: opts.appInternalRoot,
      workspaceRoot: opts.workspaceRoot,
    });
    if (!check.valid) {
      return { ok: false, error: check.reason };
    }
    if (!seen.has(check.normalized)) {
      seen.add(check.normalized);
      normalized.push(check.normalized);
    }
  }
  return { ok: true, dirs: normalized };
}

function providerDirsEqual(
  a: string[] | null | undefined,
  b: string[] | null | undefined,
): boolean {
  const normA = a ?? null;
  const normB = b ?? null;
  if (normA === null && normB === null) return true;
  if (normA === null || normB === null) return false;
  const setA = Array.from(new Set(normA)).sort();
  const setB = Array.from(new Set(normB)).sort();
  if (setA.length !== setB.length) return false;
  return setA.every((entry, idx) => entry === setB[idx]);
}

const QUOTA_CACHE_TTL_MS = 60_000;

export function createProviderRoutes(
  options: ProviderRoutesOptions,
): Hono<DaemonAppEnv> {
  const router = new Hono<DaemonAppEnv>();
  const quotaCache = new Map<string, { expiresAt: number; quota: ProviderQuota }>();

  const resolveWorkspaceId = async (ctxWorkspaceId: string): Promise<string> => {
    const ws = await options.storage.repos.workspaces.getDefault();
    return ws?.id ?? ctxWorkspaceId;
  };

  const resolveProfileQuota = async (
    workspaceId: string,
    profile: ProviderProfile,
    refresh: boolean,
  ): Promise<ProviderQuota> => {
    const cacheKey = `${workspaceId}:${profile.id}`;
    if (!refresh) {
      const cached = quotaCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) return cached.quota;
    }

    const driver = options.runtime.getDriver(profile.driverId);
    let quota: ProviderQuota = UNAVAILABLE_PROVIDER_QUOTA;
    if (driver?.fetchQuota) {
      try {
        const env = options.resolveProfileEnv
          ? await options.resolveProfileEnv(workspaceId, profile)
          : undefined;
        const fetched = await driver.fetchQuota(profile, env ? { env } : undefined);
        const parsed = ProviderQuotaSchema.safeParse(fetched);
        quota = parsed.success ? parsed.data : UNAVAILABLE_PROVIDER_QUOTA;
      } catch {
        quota = UNAVAILABLE_PROVIDER_QUOTA;
      }
    }

    quotaCache.set(cacheKey, { expiresAt: Date.now() + QUOTA_CACHE_TTL_MS, quota });
    return quota;
  };

  router.get('/drivers', async (c) => {
    const drivers = options.runtime.listDrivers();
    const results = await Promise.all(
      drivers.map(async (driver) => {
        let detection: DetectionResult;
        try {
          detection = await driver.detectInstallation();
        } catch {
          detection = { driverId: driver.id, installed: false };
        }
        return {
          id: driver.id,
          displayName: driver.displayName,
          transport: driver.transport,
          detection,
          authStatus: 'unknown' as AuthStatus,
          ...(driver.defaultCommand ? { defaultCommand: driver.defaultCommand } : {}),
          defaultArgs: driver.defaultArgs ?? [],
          defaultProviderDirs: driver.getDefaultProviderDirs?.() ?? [],
        };
      }),
    );

    return c.json({ drivers: results });
  });

  router.get('/usage', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const refresh = c.req.query('refresh') === '1';
    const profiles = await options.storage.repos.providerProfiles.list(workspaceId);
    const [series, contexts, quotas] = await Promise.all([
      options.storage.repos.providerUsage.listTurnUsage(workspaceId),
      options.storage.repos.providerUsage.listContext(workspaceId),
      Promise.all(profiles.map((profile) => resolveProfileQuota(workspaceId, profile, refresh))),
    ]);
    const contextByProfile = new Map(contexts.map((snapshot) => [snapshot.providerProfileId, snapshot]));
    const dashboard: ProviderUsageDashboard = {
      workspaceId,
      profiles: profiles.map((profile, index) => ({
        providerProfileId: profile.id,
        name: profile.name,
        driverId: profile.driverId,
        series: series.filter((point) => point.providerProfileId === profile.id),
        latestContext: contextByProfile.get(profile.id) ?? null,
        quota: quotas[index] ?? UNAVAILABLE_PROVIDER_QUOTA,
      })),
    };
    return c.json(ProviderUsageDashboardSchema.parse(dashboard));
  });

  router.get('/profiles', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const profiles = await options.storage.repos.providerProfiles.list(workspaceId);
    return c.json({ profiles });
  });

  router.get('/profiles/:id', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const profile = await options.storage.repos.providerProfiles.getById(c.req.param('id'));
    if (!profile || profile.workspaceId !== workspaceId) {
      return c.json({ error: 'Provider profile not found' }, 404);
    }
    return c.json(profile);
  });

  router.post('/profiles', async (c) => {
    const body = await parseJsonBody(c, CreateProviderProfileInputSchema);
    if (!body.ok) return body.response;

    const driver = options.runtime.getDriver(body.data.driverId);
    if (!driver) {
      return c.json({ error: `Unknown driver: ${body.data.driverId}` }, 400);
    }

    const workspace = await options.storage.repos.workspaces.getDefault();
    const workspaceId = workspace?.id ?? c.get('requestContext').workspaceId;

    const validatedDirs = normalizeAndValidateProviderDirs(body.data.providerDirs, {
      appInternalRoot: options.appInternalRoot,
      workspaceRoot: workspace?.rootPath,
    });
    if (!validatedDirs.ok) {
      return c.json({ error: validatedDirs.error }, 400);
    }

    // Prevent duplicate profiles for the same built-in ACP driver (custom-acp allows multiple distinct commands)
    if (body.data.driverId !== 'custom-acp') {
      const existingProfiles = await options.storage.repos.providerProfiles.list(workspaceId);
      const duplicate = existingProfiles.find((p) => p.driverId === body.data.driverId);
      if (duplicate) {
        return c.json(
          {
            error: `A Provider Profile for driver "${driver.displayName}" already exists ("${duplicate.name}")`,
          },
          409,
        );
      }
    }

    const now = new Date().toISOString();

    const profile: ProviderProfile = {
      id: `prof_${crypto.randomUUID()}`,
      workspaceId,
      driverId: body.data.driverId,
      name: body.data.name,
      commandOverride: body.data.commandOverride ?? null,
      args: body.data.args ?? [],
      defaultModel: body.data.defaultModel ?? null,
      defaultReasoningLevel: body.data.defaultReasoningLevel ?? null,
      childDefaultModel: body.data.childDefaultModel ?? null,
      childDefaultReasoningLevel: body.data.childDefaultReasoningLevel ?? null,
      providerDirs: validatedDirs.dirs ?? null,
      envSecretRefs: body.data.envSecretRefs ?? {},
      capabilities: DriverCapabilitiesSchema.parse({}),
      modelCatalog: ProviderModelCatalogSchema.parse({}),
      authStatus: 'unknown',
      createdAt: now,
      updatedAt: now,
    };

    const saved = await options.storage.repos.providerProfiles.upsert(profile);
    return c.json(saved, 201);
  });

  router.patch('/profiles/:id', async (c) => {
    const workspace = await options.storage.repos.workspaces.getDefault();
    const workspaceId = workspace?.id ?? c.get('requestContext').workspaceId;
    const existing = await options.storage.repos.providerProfiles.getById(c.req.param('id'));
    if (!existing || existing.workspaceId !== workspaceId) {
      return c.json({ error: 'Provider profile not found' }, 404);
    }

    const body = await parseJsonBody(c, UpdateProviderProfileInputSchema);
    if (!body.ok) return body.response;

    const validatedDirs = normalizeAndValidateProviderDirs(body.data.providerDirs, {
      appInternalRoot: options.appInternalRoot,
      workspaceRoot: workspace?.rootPath,
    });
    if (!validatedDirs.ok) {
      return c.json({ error: validatedDirs.error }, 400);
    }

    const nextProviderDirs =
      validatedDirs.dirs !== undefined
        ? validatedDirs.dirs
        : (existing.providerDirs ?? null);
    const dirsChanged = !providerDirsEqual(existing.providerDirs, nextProviderDirs);

    const updated: ProviderProfile = {
      ...existing,
      name: body.data.name ?? existing.name,
      commandOverride:
        body.data.commandOverride !== undefined
          ? body.data.commandOverride
          : existing.commandOverride,
      args: body.data.args ?? existing.args,
      defaultModel:
        body.data.defaultModel !== undefined
          ? body.data.defaultModel
          : existing.defaultModel,
      defaultReasoningLevel:
        body.data.defaultReasoningLevel !== undefined
          ? body.data.defaultReasoningLevel
          : (existing.defaultReasoningLevel ?? null),
      childDefaultModel:
        body.data.childDefaultModel !== undefined
          ? body.data.childDefaultModel
          : (existing.childDefaultModel ?? null),
      childDefaultReasoningLevel:
        body.data.childDefaultReasoningLevel !== undefined
          ? body.data.childDefaultReasoningLevel
          : (existing.childDefaultReasoningLevel ?? null),
      providerDirs: nextProviderDirs,
      envSecretRefs: body.data.envSecretRefs ?? existing.envSecretRefs,
      updatedAt: new Date().toISOString(),
    };

    const saved = await options.storage.repos.providerProfiles.upsert(updated);
    if (dirsChanged) {
      await options.onProviderDirsChanged?.(saved);
    }
    options.wsHub?.broadcast(workspaceId, 'provider.updated', { profile: saved });
    return c.json(saved);
  });

  router.delete('/profiles/:id', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const id = c.req.param('id');
    const existing = await options.storage.repos.providerProfiles.getById(id);
    if (!existing || existing.workspaceId !== workspaceId) {
      return c.json({ error: 'Provider profile not found' }, 404);
    }

    const bots = await options.storage.repos.bots.list(workspaceId, {
      includeArchived: true,
    });
    const referencingBot = bots.find((b) => b.defaultProviderProfileId === id);
    if (referencingBot) {
      return c.json(
        {
          error: `Provider profile is still used as default by bot "@${referencingBot.slug}"`,
        },
        409,
      );
    }

    await options.storage.repos.providerProfiles.delete(id);
    return c.json({ ok: true, id });
  });

  const runProfileProbe = async (
    workspaceId: string,
    profile: ProviderProfile,
    driver: ProviderDriver,
  ): Promise<{
    ok: boolean;
    profile: ProviderProfile;
    models: string[];
    modelCatalog: ProviderModelCatalog;
    latencyMs: number;
    error?: string;
  }> => {
    const startedAt = Date.now();
    let probe: DriverProbeResult;
    try {
      const resolvedEnv = options.resolveProfileEnv
        ? await options.resolveProfileEnv(workspaceId, profile)
        : {};
      if (options.runtime.probeProfile) {
        probe = await options.runtime.probeProfile(driver, profile);
      } else if (driver.testConnection) {
        const result = await driver.testConnection(profile, { env: resolvedEnv });
        probe = {
          ok: result.ok,
          authStatus: result.authStatus,
          capabilities: result.capabilities,
          models: result.models,
          modelCatalog: result.modelCatalog,
          error: result.error,
        };
      } else {
        const authStatus = await driver.checkAuth(profile);
        probe = {
          ok: authStatus === 'authenticated',
          authStatus,
        };
      }
    } catch (err) {
      probe = {
        ok: false,
        authStatus: 'error',
        error: err instanceof Error ? err.message : String(err),
      };
    }

    if (probe.error && options.redactText) {
      probe = {
        ...probe,
        error: options.redactText(probe.error),
      };
    }

    const latencyMs = Date.now() - startedAt;
    const nowIso = new Date().toISOString();
    const existingCatalog = ProviderModelCatalogSchema.parse(profile.modelCatalog ?? {});
    const nextCatalog: ProviderModelCatalog = probe.modelCatalog
      ? ProviderModelCatalogSchema.parse(probe.modelCatalog)
      : probe.models && probe.models.length > 0
        ? ProviderModelCatalogSchema.parse({
            ...existingCatalog,
            models: probe.models.map((id) => ({ id, name: id })),
            probedAt: nowIso,
          })
        : probe.ok
          ? { ...existingCatalog, probedAt: nowIso }
          : existingCatalog;

    const mergedCapabilities: DriverCapabilities = {
      ...(probe.capabilities ?? profile.capabilities),
      ...(nextCatalog.models.length > 0 ? { supportsModelSelection: true } : {}),
      ...(nextCatalog.reasoningLevels.length > 0
        ? { supportsReasoningSelection: true }
        : {}),
    };

    const updated = await options.storage.repos.providerProfiles.upsert({
      ...profile,
      authStatus: probe.authStatus,
      capabilities: mergedCapabilities,
      modelCatalog: nextCatalog,
      updatedAt: nowIso,
    });
    options.wsHub?.broadcast(workspaceId, 'provider.updated', { profile: updated });

    const modelIds =
      probe.models && probe.models.length > 0
        ? probe.models
        : nextCatalog.models.map((m) => m.id);

    return {
      ok: probe.ok,
      profile: updated,
      models: modelIds,
      modelCatalog: nextCatalog,
      latencyMs,
      ...(probe.error ? { error: probe.error } : {}),
    };
  };

  router.post('/profiles/:id/test', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const profile = await options.storage.repos.providerProfiles.getById(c.req.param('id'));
    if (!profile || profile.workspaceId !== workspaceId) {
      return c.json({ error: 'Provider profile not found' }, 404);
    }

    const driver = options.runtime.getDriver(profile.driverId);
    if (!driver) {
      return c.json({ error: `Driver not found: ${profile.driverId}` }, 400);
    }

    const res = await runProfileProbe(workspaceId, profile, driver);
    return c.json(res);
  });

  router.post('/refresh-models', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const profiles = await options.storage.repos.providerProfiles.list(workspaceId);
    const updatedProfiles = await Promise.all(
      profiles.map(async (profile) => {
        const driver = options.runtime.getDriver(profile.driverId);
        if (!driver) return profile;
        const res = await runProfileProbe(workspaceId, profile, driver);
        return res.profile;
      }),
    );
    return c.json({ profiles: updatedProfiles });
  });

  router.post('/profiles/:id/auth/start', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const profile = await options.storage.repos.providerProfiles.getById(c.req.param('id'));
    if (!profile || profile.workspaceId !== workspaceId) {
      return c.json({ error: 'Provider profile not found' }, 404);
    }

    const driver = options.runtime.getDriver(profile.driverId);
    if (!driver) {
      return c.json({ error: `Driver not found: ${profile.driverId}` }, 400);
    }

    const authFlow = driver.buildAuthFlow(profile);
    return c.json({
      profileId: profile.id,
      kind: authFlow.kind,
      ...(authFlow.command ? { command: authFlow.command } : {}),
      ...(authFlow.args ? { args: authFlow.args } : {}),
      authFlow,
    });
  });

  return router;
}
