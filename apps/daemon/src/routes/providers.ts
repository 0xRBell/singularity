import crypto from 'node:crypto';
import { Hono } from 'hono';
import {
  CreateProviderProfileInputSchema,
  DriverCapabilitiesSchema,
  UpdateProviderProfileInputSchema,
  type AuthStatus,
  type DriverCapabilities,
  type ProviderProfile,
} from '@singularity/contracts';
import type { DetectionResult, ProviderDriver } from '@singularity/acp';
import type { StorageProvider } from '@singularity/storage';
import { parseJsonBody, type DaemonAppEnv } from './helpers.js';

export interface DriverProbeResult {
  ok: boolean;
  authStatus: AuthStatus;
  capabilities?: DriverCapabilities;
  models?: string[];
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
  resolveProfileEnv?: (
    workspaceId: string,
    profile: ProviderProfile,
  ) => Promise<Record<string, string>>;
  redactText?: (text: string) => string;
}

export function createProviderRoutes(
  options: ProviderRoutesOptions,
): Hono<DaemonAppEnv> {
  const router = new Hono<DaemonAppEnv>();

  const resolveWorkspaceId = async (ctxWorkspaceId: string): Promise<string> => {
    const ws = await options.storage.repos.workspaces.getDefault();
    return ws?.id ?? ctxWorkspaceId;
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
        };
      }),
    );

    return c.json({ drivers: results });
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

    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const now = new Date().toISOString();

    const profile: ProviderProfile = {
      id: `prof_${crypto.randomUUID()}`,
      workspaceId,
      driverId: body.data.driverId,
      name: body.data.name,
      commandOverride: body.data.commandOverride ?? null,
      args: body.data.args ?? [],
      defaultModel: body.data.defaultModel ?? null,
      envSecretRefs: body.data.envSecretRefs ?? {},
      capabilities: DriverCapabilitiesSchema.parse({}),
      authStatus: 'unknown',
      createdAt: now,
      updatedAt: now,
    };

    const saved = await options.storage.repos.providerProfiles.upsert(profile);
    return c.json(saved, 201);
  });

  router.patch('/profiles/:id', async (c) => {
    const workspaceId = await resolveWorkspaceId(c.get('requestContext').workspaceId);
    const existing = await options.storage.repos.providerProfiles.getById(c.req.param('id'));
    if (!existing || existing.workspaceId !== workspaceId) {
      return c.json({ error: 'Provider profile not found' }, 404);
    }

    const body = await parseJsonBody(c, UpdateProviderProfileInputSchema);
    if (!body.ok) return body.response;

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
      envSecretRefs: body.data.envSecretRefs ?? existing.envSecretRefs,
      updatedAt: new Date().toISOString(),
    };

    const saved = await options.storage.repos.providerProfiles.upsert(updated);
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
    const updated = await options.storage.repos.providerProfiles.upsert({
      ...profile,
      authStatus: probe.authStatus,
      capabilities: probe.capabilities ?? profile.capabilities,
      updatedAt: new Date().toISOString(),
    });

    return c.json({
      ok: probe.ok,
      profile: updated,
      models: probe.models ?? [],
      latencyMs,
      ...(probe.error ? { error: probe.error } : {}),
    });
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
