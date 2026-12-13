import type { Approval, ApprovalDecision, WsEventEnvelope } from '@singularity/contracts';
import { DaemonApiError, daemonClient } from '../api/client';
import { applyApprovalWsEvent, upsertApprovalInList } from './conversation-events';

class ApprovalsStore {
  approvals = $state<Approval[]>([]);
  resolvingIds = $state<Record<string, boolean>>({});
  loading = $state(false);

  pendingApprovals = $derived(this.approvals.filter((a) => a.status === 'pending'));
  pendingCount = $derived(this.pendingApprovals.length);

  async hydrate(): Promise<void> {
    this.loading = true;
    try {
      this.approvals = await daemonClient.listApprovals();
    } finally {
      this.loading = false;
    }
  }

  forConversation(conversationId: string): Approval[] {
    return this.approvals.filter((a) => a.conversationId === conversationId);
  }

  async resolve(id: string, decision: ApprovalDecision, note?: string): Promise<Approval> {
    this.resolvingIds = { ...this.resolvingIds, [id]: true };
    try {
      const updated = await daemonClient.resolveApproval(id, { decision, note });
      this.approvals = upsertApprovalInList(this.approvals, updated);
      return updated;
    } catch (err) {
      if (err instanceof DaemonApiError && err.status === 409) {
        await this.hydrate().catch(() => {});
      }
      throw err;
    } finally {
      const next = { ...this.resolvingIds };
      delete next[id];
      this.resolvingIds = next;
    }
  }

  applyWsEvent(event: WsEventEnvelope): void {
    this.approvals = applyApprovalWsEvent(this.approvals, event);
  }
}

export const approvalsStore = new ApprovalsStore();
