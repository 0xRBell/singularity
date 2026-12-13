import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface RequestContext {
  workspaceId: string;
  actor: { kind: 'human'; id: string };
  scopes: string[];
}

export interface AuthStrategy {
  authenticate(token: string | null): Promise<RequestContext | null>;
}

export function ensureLocalDaemonToken(tokenPath: string): string {
  fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
  if (fs.existsSync(tokenPath)) {
    const existing = fs.readFileSync(tokenPath, 'utf8').trim();
    if (existing.length >= 32) {
      try {
        fs.chmodSync(tokenPath, 0o600);
      } catch {
        // Best-effort permission tightening
      }
      return existing;
    }
  }
  const generated = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(tokenPath, `${generated}\n`, { mode: 0o600 });
  return generated;
}

export type WorkspaceIdResolver = string | (() => Promise<string | null> | string | null);

export class LocalTokenAuthStrategy implements AuthStrategy {
  private readonly expectedBuffer: Buffer;
  private readonly workspaceIdResolver: WorkspaceIdResolver;

  constructor(token: string, defaultWorkspaceId: WorkspaceIdResolver = 'default') {
    this.expectedBuffer = Buffer.from(token, 'utf8');
    this.workspaceIdResolver = defaultWorkspaceId;
  }

  async authenticate(token: string | null): Promise<RequestContext | null> {
    if (!token) return null;
    const provided = Buffer.from(token, 'utf8');
    if (provided.length !== this.expectedBuffer.length) return null;
    if (!crypto.timingSafeEqual(provided, this.expectedBuffer)) return null;

    const resolvedWorkspaceId =
      typeof this.workspaceIdResolver === 'function'
        ? (await this.workspaceIdResolver()) ?? 'default'
        : this.workspaceIdResolver;

    return {
      workspaceId: resolvedWorkspaceId,
      actor: { kind: 'human', id: 'local-owner' },
      scopes: ['*'],
    };
  }
}

export function extractBearerToken(authorizationHeader: string | undefined): string | null {
  if (!authorizationHeader) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authorizationHeader.trim());
  return match?.[1] ?? null;
}
