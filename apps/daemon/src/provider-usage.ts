import type { ContextUsage, TurnUsage } from '@singularity/contracts';
import type { AcpTurnEvent } from '@singularity/acp';
import type { StorageProvider } from '@singularity/storage';

export function turnUsageFromEvent(event: AcpTurnEvent): TurnUsage | undefined {
  return event.type === 'turn.completed' ? event.usage : undefined;
}

export function applyTurnUsage<T extends { usage?: TurnUsage | null }>(
  message: T,
  event: AcpTurnEvent,
): T {
  const usage = turnUsageFromEvent(event);
  if (!usage) return message;
  return { ...message, usage };
}

export async function persistContextUsage(params: {
  storage: StorageProvider;
  workspaceId: string;
  providerProfileId: string;
  context: ContextUsage;
}): Promise<void> {
  await params.storage.repos.providerUsage.upsertContext({
    providerProfileId: params.providerProfileId,
    workspaceId: params.workspaceId,
    used: params.context.used,
    size: params.context.size,
    cost: params.context.cost ?? null,
    updatedAt: new Date().toISOString(),
  });
}

export function persistContextFromEvent(params: {
  storage: StorageProvider;
  workspaceId: string;
  providerProfileId: string;
  event: AcpTurnEvent;
}): void {
  if (params.event.type !== 'context.updated') return;
  void persistContextUsage({
    storage: params.storage,
    workspaceId: params.workspaceId,
    providerProfileId: params.providerProfileId,
    context: params.event.context,
  }).catch(() => undefined);
}
