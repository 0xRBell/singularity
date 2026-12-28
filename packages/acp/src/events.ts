import type {
  ApprovalCategory,
  ApprovalDecision,
  ChecklistItem,
  ContextUsage,
  ProviderModelCatalog,
  TurnUsage,
} from '@singularity/contracts';
import type { AcpAuthMethod, AcpPermissionOption } from './protocol.js';

export interface PermissionRequest {
  requestId: string;
  turnId: string;
  acpSessionId: string;
  category: ApprovalCategory;
  title: string;
  payload: Record<string, unknown>;
  options: AcpPermissionOption[];
}

export interface PermissionResolution {
  decision: ApprovalDecision;
  note?: string;
}

export type PermissionRequestHandler = (
  request: PermissionRequest,
) => Promise<PermissionResolution>;

export type AcpTurnEvent =
  | { type: 'turn.started'; turnId: string; acpSessionId: string }
  | { type: 'message.delta'; turnId: string; delta: string }
  | { type: 'thought.delta'; turnId: string; delta: string }
  | {
      type: 'plan.updated';
      turnId: string;
      steps: ChecklistItem[];
    }
  | {
      type: 'tool.started';
      turnId: string;
      callId: string;
      name: string;
      kind?: string;
      input?: unknown;
    }
  | {
      type: 'tool.output';
      turnId: string;
      callId: string;
      output: string;
    }
  | {
      type: 'tool.completed';
      turnId: string;
      callId: string;
      status: 'completed' | 'failed' | 'denied';
      output?: string;
      durationMs?: number;
    }
  | {
      type: 'diff.proposed';
      turnId: string;
      path: string;
      unifiedDiff: string;
    }
  | {
      type: 'approval.requested';
      turnId: string;
      requestId: string;
      category: ApprovalCategory;
      title: string;
      payload: Record<string, unknown>;
      options: AcpPermissionOption[];
    }
  | {
      type: 'approval.resolved';
      turnId: string;
      requestId: string;
      decision: ApprovalDecision;
    }
  | { type: 'turn.completed'; turnId: string; stopReason?: string; usage?: TurnUsage }
  | { type: 'context.updated'; turnId: string; context: ContextUsage }
  | { type: 'turn.interrupted'; turnId: string; reason?: string }
  | { type: 'turn.failed'; turnId: string; error: string }
  | {
      type: 'compaction.started';
      turnId: string;
    }
  | {
      type: 'compaction.completed';
      turnId: string;
      summary?: string;
    }
  | {
      type: 'compaction.failed';
      turnId: string;
      error?: string;
    }
  | {
      type: 'compaction.cancelled';
      turnId: string;
    }
  | { type: 'auth.required'; methods: AcpAuthMethod[] }
  | { type: 'config.updated'; modelCatalog: ProviderModelCatalog };
