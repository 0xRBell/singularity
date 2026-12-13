import { z } from 'zod';
import { ActorRefSchema } from './common.js';

export const WsEventTypeSchema = z.enum([
  'turn.started',
  'turn.delta',
  'turn.block',
  'turn.completed',
  'turn.interrupted',
  'turn.failed',
  'session.handoff',
  'bot.status_changed',
  'approval.created',
  'approval.resolved',
  'trace.hop_limit_reached',
  'routine.run_updated',
  'service.status_changed',
  'service.log_chunk',
  'pty.output',
  'pty.exit',
]);
export type WsEventType = z.infer<typeof WsEventTypeSchema>;

export const WsEventEnvelopeSchema = z.object({
  seq: z.number().int().min(1),
  ts: z.string().datetime(),
  workspaceId: z.string().min(1),
  type: WsEventTypeSchema,
  payload: z.unknown(),
});
export type WsEventEnvelope<T = unknown> = Omit<
  z.infer<typeof WsEventEnvelopeSchema>,
  'payload'
> & { payload: T };

export const WsClientFrameSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ping') }),
  z.object({ type: z.literal('subscribe_service_logs'), serviceId: z.string().min(1) }),
  z.object({ type: z.literal('unsubscribe_service_logs'), serviceId: z.string().min(1) }),
  z.object({ type: z.literal('pty.input'), sessionId: z.string().min(1), data: z.string() }),
  z.object({
    type: z.literal('pty.resize'),
    sessionId: z.string().min(1),
    cols: z.number().int().min(1),
    rows: z.number().int().min(1),
  }),
]);
export type WsClientFrame = z.infer<typeof WsClientFrameSchema>;

export const SystemHealthSchema = z.object({
  ok: z.boolean(),
  version: z.string(),
  uptimeSec: z.number(),
  initialized: z.boolean(),
  workspaceId: z.string().nullable(),
  storageAdapter: z.string(),
});
export type SystemHealth = z.infer<typeof SystemHealthSchema>;

export const AuditLogSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  actor: ActorRefSchema,
  action: z.string().min(1),
  targetType: z.string().min(1),
  targetId: z.string().min(1),
  detail: z.record(z.string(), z.unknown()).default({}),
  createdAt: z.string().datetime(),
});
export type AuditLog = z.infer<typeof AuditLogSchema>;
