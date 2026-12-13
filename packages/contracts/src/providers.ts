import { z } from 'zod';

export const DriverCapabilitiesSchema = z.object({
  supportsLoadSession: z.boolean().default(false),
  supportsSystemPrompt: z.enum(['none', 'append', 'override']).default('none'),
  supportsMcpStdio: z.boolean().default(true),
  supportsMcpHttp: z.boolean().default(false),
  supportsMultimodal: z.boolean().default(false),
  supportsModelSelection: z.boolean().default(false),
  supportsPermissionRequests: z.boolean().default(true),
});
export type DriverCapabilities = z.infer<typeof DriverCapabilitiesSchema>;

export const AuthStatusSchema = z.enum([
  'unknown',
  'authenticated',
  'needs_login',
  'error',
]);
export type AuthStatus = z.infer<typeof AuthStatusSchema>;

export const ProviderProfileSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  driverId: z.string().min(1),
  name: z.string().min(1),
  commandOverride: z.string().nullable().default(null),
  args: z.array(z.string()).default([]),
  defaultModel: z.string().nullable().default(null),
  envSecretRefs: z.record(z.string(), z.string()).default({}),
  capabilities: DriverCapabilitiesSchema.default({}),
  authStatus: AuthStatusSchema.default('unknown'),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type ProviderProfile = z.infer<typeof ProviderProfileSchema>;

export const CreateProviderProfileInputSchema = z.object({
  driverId: z.string().min(1),
  name: z.string().min(1),
  commandOverride: z.string().nullable().optional(),
  args: z.array(z.string()).optional(),
  defaultModel: z.string().nullable().optional(),
  envSecretRefs: z.record(z.string(), z.string()).optional(),
});
export type CreateProviderProfileInput = z.infer<typeof CreateProviderProfileInputSchema>;

export const SessionContextTypeSchema = z.enum([
  'direct_chat',
  'channel',
  'thread',
  'routine_run',
]);
export type SessionContextType = z.infer<typeof SessionContextTypeSchema>;

export const SessionStateSchema = z.enum(['warm', 'parked', 'closed']);
export type SessionState = z.infer<typeof SessionStateSchema>;

export const SessionPointerSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  botId: z.string().min(1),
  contextType: SessionContextTypeSchema,
  contextId: z.string().min(1),
  providerProfileId: z.string().min(1),
  acpSessionId: z.string().nullable().default(null),
  state: SessionStateSchema.default('parked'),
  lastActiveAt: z.string().datetime(),
  createdAt: z.string().datetime(),
});
export type SessionPointer = z.infer<typeof SessionPointerSchema>;
