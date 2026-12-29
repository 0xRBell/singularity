import type {
  Approval,
  ApprovalDecision,
  EditedSplitPayload,
  WsEventEnvelope,
} from '@singularity/contracts';
import { DaemonApiError, daemonClient } from '../api/client';
import {
  applyApprovalWsEvent,
  filterPendingApprovalsForConversation,
  upsertApprovalInList,
} from './conversation-events';
import { filterPendingApprovalsForCodeSession } from './code-session-events';

class ApprovalsStore {
  approvals = $state<Approval[]>([]);
  resolvingIds = $state<Record<string, boolean>>({});
  loading = $state(false);
  hydrated = $state(false);

  pendingApprovals = $derived(this.approvals.filter((a) => a.status === 'pending'));
  pendingCount = $derived(this.pendingApprovals.length);

  async hydrate(): Promise<void> {
    this.loading = true;
    try {
      const fetched = await daemonClient.listApprovals();
      this.approvals = [...fetched].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      this.hydrated = true;
    } finally {
      this.loading = false;
    }
  }

  forConversation(conversationId: string): Approval[] {
    return this.approvals.filter((a) => a.conversationId === conversationId);
  }

  pendingForConversation(conversationId: string): Approval[] {
    return filterPendingApprovalsForConversation(this.approvals, conversationId);
  }

  forCodeSession(codeSessionId: string): Approval[] {
    return this.approvals.filter((a) => a.codeSessionId === codeSessionId);
  }

  pendingForCodeSession(codeSessionId: string): Approval[] {
    return filterPendingApprovalsForCodeSession(this.approvals, codeSessionId);
  }

  async resolve(
    id: string,
    decision: ApprovalDecision,
    note?: string,
    editedSplit?: EditedSplitPayload,
  ): Promise<Approval> {
    this.resolvingIds = { ...this.resolvingIds, [id]: true };
    try {
      const updated = await daemonClient.resolveApproval(id, {
        decision,
        note,
        ...(editedSplit ? { editedSplit } : {}),
      });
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
