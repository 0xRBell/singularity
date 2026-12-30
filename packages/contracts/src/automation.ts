import { z } from 'zod';
import { ActorRefSchema, PolicyRuleSchema } from './common.js';

export const RoutineOverlapPolicySchema = z.enum(['skip', 'queue', 'cancel_previous']);
export type RoutineOverlapPolicy = z.infer<typeof RoutineOverlapPolicySchema>;

export const RoutineRetryPolicySchema = z.object({
  maxRetries: z.number().int().min(0).max(10).default(0),
  backoffBaseMs: z.number().int().min(100).max(300_000).default(1_000),
  maxBackoffMs: z.number().int().min(100).max(3_600_000).default(60_000),
});
export type RoutineRetryPolicy = z.infer<typeof RoutineRetryPolicySchema>;

export const WebhookProviderPresetSchema = z.enum(['singularity', 'github', 'stripe']);
export type WebhookProviderPreset = z.infer<typeof WebhookProviderPresetSchema>;

export const RoutineTriggerKindSchema = z.enum([
  'cron',
  'interval',
  'webhook',
  'file_watch',
  'service_event',
]);
export type RoutineTriggerKind = z.infer<typeof RoutineTriggerKindSchema>;

export const RoutineTriggerSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('cron'),
    expression: z.string().min(1),
    timezone: z.string().default('UTC'),
    overlapPolicy: RoutineOverlapPolicySchema.default('skip'),
  }),
  z.object({
    kind: z.literal('interval'),
    intervalMs: z.number().int().min(1_000),
    overlapPolicy: RoutineOverlapPolicySchema.default('skip'),
  }),
  z.object({
    kind: z.literal('webhook'),
    slug: z
      .string()
      .min(1)
      .regex(/^[a-z0-9][a-z0-9_-]*$/),
    authMode: z.enum(['hmac-sha256', 'bearer']).default('hmac-sha256'),
    secretRef: z.string().min(1),
    providerPreset: WebhookProviderPresetSchema.default('singularity'),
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

export const RoutinePreCheckOutputSchema = z.object({
  wake: z.boolean(),
  payload: z.unknown().optional(),
  exitCode: z.number().int().nullable(),
  stdout: z.string(),
  stderr: z.string(),
  durationMs: z.number().int().min(0),
  timedOut: z.boolean().default(false),
  error: z.string().nullable().optional(),
});
export type RoutinePreCheckOutput = z.infer<typeof RoutinePreCheckOutputSchema>;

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
    sessionMode: z.enum(['fresh', 'reuse']).default('fresh').optional(),
    recentContextMessages: z.number().int().min(0).max(12).optional(),
  }),
  z.object({
    kind: z.literal('service'),
    serviceId: z.string().min(1),
    endpoint: z.string().min(1),
    method: z.enum(['POST', 'GET']).default('POST'),
  }),
]);
export type RoutineTarget = z.infer<typeof RoutineTargetSchema>;

export const UnattendedApprovalModeSchema = z.enum([
  'pause_and_notify',
  'deny_on_timeout',
  'scoped_allowlist',
]);
export type UnattendedApprovalMode = z.infer<typeof UnattendedApprovalModeSchema>;

export const RoutineSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  name: z.string().min(1),
  enabled: z.boolean().default(true),
  trigger: RoutineTriggerSchema,
  preCheck: RoutinePreCheckSchema.nullable().default(null),
  target: RoutineTargetSchema,
  overlapPolicy: RoutineOverlapPolicySchema.default('skip'),
  retryPolicy: RoutineRetryPolicySchema.prefault({}),
  unattendedApprovalMode: UnattendedApprovalModeSchema.default('pause_and_notify'),
  approvalTimeoutMs: z.number().int().min(1000).nullable().default(null),
  scopedAllowlist: z.array(PolicyRuleSchema).default([]),
  lastRunAt: z.string().datetime().nullable().default(null),
  nextRunAt: z.string().datetime().nullable().default(null),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type Routine = z.infer<typeof RoutineSchema>;

export const RoutineRunStatusSchema = z.enum([
  'running',
  'waiting_approval',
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
  preCheckOutput: RoutinePreCheckOutputSchema.nullable().optional(),
  resultConversationId: z.string().nullable().default(null),
  resultMessageId: z.string().nullable().default(null),
  error: z.string().nullable().default(null),
  attempt: z.number().int().min(1).default(1),
  durationMs: z.number().int().min(0).nullable().default(null),
  startedAt: z.string().datetime(),
  finishedAt: z.string().datetime().nullable().default(null),
});
export type RoutineRun = z.infer<typeof RoutineRunSchema>;

export const ServiceSlugSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9_-]*$/, 'Service slug must be lowercase alphanumeric with - or _');
export type ServiceSlug = z.infer<typeof ServiceSlugSchema>;

export const ServiceRuntimeSchema = z.enum(['node', 'python', 'shell', 'binary']);
export type ServiceRuntime = z.infer<typeof ServiceRuntimeSchema>;

export const ServiceRuntimeStatusSchema = z.enum(['stopped', 'starting', 'running', 'crashed']);
export type ServiceRuntimeStatus = z.infer<typeof ServiceRuntimeStatusSchema>;

export const ServiceHealthCheckSchema = z.object({
  kind: z.enum(['http', 'tcp', 'script']),
  path: z.string().optional(),
  command: z.string().optional(),
  args: z.array(z.string()).default([]),
  intervalMs: z.number().int().min(1000).default(15_000),
  timeoutMs: z.number().int().min(200).default(3_000),
});
export type ServiceHealthCheck = z.infer<typeof ServiceHealthCheckSchema>;

export const ServiceRestartPolicySchema = z.object({
  maxRestarts: z.number().int().min(0).default(5),
  windowMs: z.number().int().min(1000).default(60_000),
  backoffBaseMs: z.number().int().min(100).default(1000),
});
export type ServiceRestartPolicy = z.infer<typeof ServiceRestartPolicySchema>;

export const ServiceManifestSchema = z.object({
  id: ServiceSlugSchema,
  name: z.string().min(1),
  description: z.string().default(''),
  runtime: ServiceRuntimeSchema,
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  autostart: z.boolean().default(false),
  portMode: z.enum(['auto', 'none']).default('auto'),
  healthCheck: ServiceHealthCheckSchema.optional(),
  restartPolicy: ServiceRestartPolicySchema.prefault({}),
  secrets: z.array(z.string()).default([]),
});
export type ServiceManifest = z.infer<typeof ServiceManifestSchema>;

export const ServiceRecordSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  slug: ServiceSlugSchema,
  name: z.string().min(1),
  description: z.string().default(''),
  runtime: ServiceRuntimeSchema.default('node'),
  manifestPath: z.string().min(1),
  autostart: z.boolean().default(false),
  assignedPort: z.number().int().nullable().default(null),
  desiredState: z.enum(['running', 'stopped']).default('stopped'),
  runtimeStatus: ServiceRuntimeStatusSchema.default('stopped'),
  pid: z.number().int().nullable().default(null),
  lastHealthAt: z.string().datetime().nullable().default(null),
  restartCount: z.number().int().min(0).default(0),
  lastError: z.string().nullable().default(null),
  createdBy: ActorRefSchema,
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type ServiceRecord = z.infer<typeof ServiceRecordSchema>;

export const ServiceLogStreamSchema = z.enum(['stdout', 'stderr', 'system']);
export type ServiceLogStream = z.infer<typeof ServiceLogStreamSchema>;

export const ServiceLogEntrySchema = z.object({
  seq: z.number().int().min(1),
  ts: z.string().datetime(),
  stream: ServiceLogStreamSchema,
  line: z.string(),
});
export type ServiceLogEntry = z.infer<typeof ServiceLogEntrySchema>;

// ---- REST API Input & Response Schemas ----

export const CreateRoutineInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  enabled: z.boolean().default(true),
  trigger: RoutineTriggerSchema,
  preCheck: RoutinePreCheckSchema.nullable().default(null),
  target: RoutineTargetSchema,
  overlapPolicy: RoutineOverlapPolicySchema.optional(),
  retryPolicy: RoutineRetryPolicySchema.optional(),
  unattendedApprovalMode: UnattendedApprovalModeSchema.default('pause_and_notify'),
  approvalTimeoutMs: z.number().int().min(1000).nullable().default(null),
  scopedAllowlist: z.array(PolicyRuleSchema).default([]),
});
export type CreateRoutineInput = z.infer<typeof CreateRoutineInputSchema>;

export const UpdateRoutineInputSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  enabled: z.boolean().optional(),
  trigger: RoutineTriggerSchema.optional(),
  preCheck: RoutinePreCheckSchema.nullable().optional(),
  target: RoutineTargetSchema.optional(),
  overlapPolicy: RoutineOverlapPolicySchema.optional(),
  retryPolicy: RoutineRetryPolicySchema.optional(),
  unattendedApprovalMode: UnattendedApprovalModeSchema.optional(),
  approvalTimeoutMs: z.number().int().min(1000).nullable().optional(),
  scopedAllowlist: z.array(PolicyRuleSchema).optional(),
});
export type UpdateRoutineInput = z.infer<typeof UpdateRoutineInputSchema>;

export const TriggerRoutineInputSchema = z.object({
  payload: z.unknown().optional(),
});
export type TriggerRoutineInput = z.infer<typeof TriggerRoutineInputSchema>;

export const ListRoutinesResponseSchema = z.object({
  routines: z.array(RoutineSchema),
});
export type ListRoutinesResponse = z.infer<typeof ListRoutinesResponseSchema>;

export const TriggerRoutineResponseSchema = z.object({
  run: RoutineRunSchema,
});
export type TriggerRoutineResponse = z.infer<typeof TriggerRoutineResponseSchema>;

export const ListRoutineRunsResponseSchema = z.object({
  runs: z.array(RoutineRunSchema),
});
export type ListRoutineRunsResponse = z.infer<typeof ListRoutineRunsResponseSchema>;

export const CreateServiceInputSchema = z
  .object({
    manifest: ServiceManifestSchema.optional(),
    slug: ServiceSlugSchema.optional(),
    manifestPath: z.string().min(1).optional(),
  })
  .refine((v) => v.manifest !== undefined || v.slug !== undefined || v.manifestPath !== undefined, {
    message: 'Provide manifest, slug, or manifestPath',
  });
export type CreateServiceInput = z.infer<typeof CreateServiceInputSchema>;

export const UpdateServiceInputSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().optional(),
  autostart: z.boolean().optional(),
  manifest: ServiceManifestSchema.optional(),
});
export type UpdateServiceInput = z.infer<typeof UpdateServiceInputSchema>;

export const ListServicesResponseSchema = z.object({
  services: z.array(ServiceRecordSchema),
});
export type ListServicesResponse = z.infer<typeof ListServicesResponseSchema>;

export const ServiceDetailResponseSchema = z.object({
  service: ServiceRecordSchema,
  manifest: ServiceManifestSchema.nullable(),
});
export type ServiceDetailResponse = z.infer<typeof ServiceDetailResponseSchema>;

export const ServiceLogsResponseSchema = z.object({
  serviceId: z.string().min(1),
  entries: z.array(ServiceLogEntrySchema),
  totalBuffered: z.number().int().min(0),
});
export type ServiceLogsResponse = z.infer<typeof ServiceLogsResponseSchema>;

export const ServiceEventInputSchema = z.object({
  eventType: z.string().trim().min(1),
  payload: z.unknown().optional(),
});
export type ServiceEventInput = z.infer<typeof ServiceEventInputSchema>;

export const WebhookIngressStatusSchema = z.object({
  port: z.number().int().min(1024).max(65535),
  listening: z.boolean(),
  localBaseUrl: z.string().min(1),
  tunnelProvider: z.enum(['none', 'cloudflare', 'tailscale', 'ngrok']),
  tunnelStatus: z.enum(['stopped', 'starting', 'running', 'error']),
  publicBaseUrl: z.string().nullable(),
  lastError: z.string().nullable(),
});
export type WebhookIngressStatus = z.infer<typeof WebhookIngressStatusSchema>;
