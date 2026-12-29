import { z } from 'zod';
import { ActorRefSchema } from './common.js';

export const CreateAuthSessionInputSchema = z.object({
  token: z.string().trim().min(1),
});
export type CreateAuthSessionInput = z.infer<typeof CreateAuthSessionInputSchema>;

export const ExchangeBootstrapCodeInputSchema = z.object({
  code: z.string().trim().min(1),
});
export type ExchangeBootstrapCodeInput = z.infer<typeof ExchangeBootstrapCodeInputSchema>;

export const AuthSessionResultSchema = z.object({
  ok: z.literal(true),
  expiresAt: z.string().datetime(),
});
export type AuthSessionResult = z.infer<typeof AuthSessionResultSchema>;

export const AuthStatusResponseSchema = z.object({
  authenticated: z.literal(true),
  mode: z.enum(['cookie', 'bearer']),
  actor: ActorRefSchema,
  workspaceId: z.string().min(1),
});
export type AuthStatusResponse = z.infer<typeof AuthStatusResponseSchema>;
