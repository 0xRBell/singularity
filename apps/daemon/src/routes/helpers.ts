import type { Context } from 'hono';
import type { RequestContext, SessionCookieClaims } from '../auth.js';

export type DaemonAppVariables = {
  requestContext: RequestContext;
  validatedHost?: string;
  sessionCookieClaims?: SessionCookieClaims;
};

export type DaemonAppEnv = {
  Variables: DaemonAppVariables;
};

export interface SchemaLike<T> {
  safeParse(
    input: unknown,
  ):
    | { success: true; data: T }
    | { success: false; error: { issues: unknown[] } };
}

export async function parseJsonBody<T>(
  c: Context<DaemonAppEnv>,
  schema: SchemaLike<T>,
): Promise<{ ok: true; data: T } | { ok: false; response: Response }> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return {
      ok: false,
      response: c.json({ error: 'Invalid JSON request body' }, 400),
    };
  }

  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      response: c.json(
        {
          error: 'Validation failed',
          issues: parsed.error.issues,
        },
        400,
      ),
    };
  }

  return { ok: true, data: parsed.data };
}
