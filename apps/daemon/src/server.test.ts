import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSqliteStorageProvider, type StorageProvider } from '@singularity/storage';
import { LocalTokenAuthStrategy } from './auth.js';
import { createDaemonApp } from './server.js';

describe('Daemon Control Plane API', () => {
  let storage: StorageProvider;
  const token = 'test-local-token-0123456789abcdef0123456789abcdef';

  beforeEach(async () => {
    storage = createSqliteStorageProvider({ dbPath: ':memory:' });
    await storage.migrate();
  });

  afterEach(async () => {
    await storage.close();
  });

  it('rejects unauthenticated requests and serves health with valid bearer token', async () => {
    const app = createDaemonApp({
      port: 0,
      storage,
      auth: new LocalTokenAuthStrategy(token),
    });

    const unauth = await app.request('/api/v1/system/health');
    expect(unauth.status).toBe(401);

    const authed = await app.request('/api/v1/system/health', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(authed.status).toBe(200);
    const body = (await authed.json()) as {
      ok: boolean;
      initialized: boolean;
      storageAdapter: string;
    };
    expect(body.ok).toBe(true);
    expect(body.initialized).toBe(false);
    expect(body.storageAdapter).toBe('sqlite');
  });
});
