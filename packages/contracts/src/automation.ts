import { z } from 'zod';
import { ActorRefSchema } from './common.js';

export const RoutineTriggerSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('cron'),
    expression: z.string().min(1),
    timezone: z.string().default('UTC'),
    overlapPolicy: z.enum(['skip', 'queue']).default('skip'),
  }),
  z.object({
    kind: z.literal('webhook'),
    slug: z.string().min(1).regex(/^[a-z0-9][a-z0-9_-]*$/),
    authMode: z.enum(['hmac-sha256', 'bearer']).default('hmac-sha256'),
    secretRef: z.string().min(1),
  }),
  z.object({
    kind: z.literal('file_watch'),
    path: z.string().min(1),
    events: z.array(z.enum(['create', 'modify', 'delete'])).min(1),
    debounceMs: z.number().int().min(100).default(1000),
  }),
  z.object({
    kind: z.literal('service_event'),
    serviceId: z.string().min(1),
    eventType: z.string().min(1),
  }),
]);
export type RoutineTrigger = z.infer<typeof RoutineTriggerSchema>;

export const RoutinePreCheckSchema = z.object({
  runtime: z.enum(['node', 'python', 'shell']),
  scriptPath: z.string().min(1),
  timeoutMs: z.number().int().min(500).max(300_000).default(15_000),
});
export type RoutinePreCheck = z.infer<typeof RoutinePreCheckSchema>;

export const RoutineTargetSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('bot'),
    botId: z.string().min(1),
    destination: z.object({
      kind: z.enum(['channel', 'direct_chat', 'run_log']),
      id: z.string().optional(),
    }),
    promptTemplate: z.string().min(1),
    providerProfileId: z.string().optional(),
  }),
  z.object({
    kind: z.literal('service'),
    serviceId: z.string().min(1),
    endpoint: z.string().min(1),
    method: z.enum(['POST', 'GET']).default('POST'),
  }),
]);
export type RoutineTarget = z.infer<typeof RoutineTargetSchema>;

export const RoutineSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  name: z.string().min(1),
  enabled: z.boolean().default(true),
  trigger: RoutineTriggerSchema,
  preCheck: RoutinePreCheckSchema.nullable().default(null),
  target: RoutineTargetSchema,
  unattendedApprovalMode: z
    .enum(['pause_and_notify', 'deny_on_timeout', 'scoped_allowlist'])
    .default('pause_and_notify'),
  approvalTimeoutMs: z.number().int().min(1000).nullable().default(null),
  lastRunAt: z.string().datetime().nullable().default(null),
  nextRunAt: z.string().datetime().nullable().default(null),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type Routine = z.infer<typeof RoutineSchema>;

export const RoutineRunStatusSchema = z.enum([
  'running',
  'succeeded',
  'skipped',
  'failed',
  'interrupted',
]);
export type RoutineRunStatus = z.infer<typeof RoutineRunStatusSchema>;

export const RoutineRunSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  routineId: z.string().min(1),
  status: RoutineRunStatusSchema,
  triggerPayload: z.unknown().optional(),
  preCheckOutput: z.unknown().optional(),
  resultConversationId: z.string().nullable().default(null),
  resultMessageId: z.string().nullable().default(null),
  startedAt: z.string().datetime(),
  finishedAt: z.string().datetime().nullable().default(null),
});
export type RoutineRun = z.infer<typeof RoutineRunSchema>;

export const ServiceRuntimeStatusSchema = z.enum([
  'stopped',
  'starting',
  'running',
  'crashed',
]);
export type ServiceRuntimeStatus = z.infer<typeof ServiceRuntimeStatusSchema>;

export const ServiceManifestSchema = z.object({
  id: z.string().min(1).regex(/^[a-z0-9][a-z0-9_-]*$/),
  name: z.string().min(1),
  description: z.string().default(''),
  runtime: z.enum(['node', 'python', 'shell', 'binary']),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  autostart: z.boolean().default(false),
  portMode: z.enum(['auto', 'none']).default('auto'),
  healthCheck: z
    .object({
      kind: z.enum(['http', 'tcp', 'script']),
      path: z.string().optional(),
      intervalMs: z.number().int().min(1000).default(15_000),
      timeoutMs: z.number().int().min(200).default(3_000),
    })
    .optional(),
  restartPolicy: z
    .object({
      maxRestarts: z.number().int().min(0).default(5),
      windowMs: z.number().int().min(1000).default(60_000),
      backoffBaseMs: z.number().int().min(100).default(1000),
    })
    .default({}),
  secrets: z.array(z.string()).default([]),
});
export type ServiceManifest = z.infer<typeof ServiceManifestSchema>;

export const ServiceRecordSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  slug: z.string().min(1),
  name: z.string().min(1),
  description: z.string().default(''),
  manifestPath: z.string().min(1),
  autostart: z.boolean().default(false),
  assignedPort: z.number().int().nullable().default(null),
  desiredState: z.enum(['running', 'stopped']).default('stopped'),
  runtimeStatus: ServiceRuntimeStatusSchema.default('stopped'),
  pid: z.number().int().nullable().default(null),
  lastHealthAt: z.string().datetime().nullable().default(null),
  createdBy: ActorRefSchema,
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type ServiceRecord = z.infer<typeof ServiceRecordSchema>;
