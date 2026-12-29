import type {
  ApiProviderChannel,
  ApprovalDecision,
  CircuitBreakerReason,
  CliProviderId,
  CollaborationStrategy,
  CustomAcpProvider,
  ReasoningEffort,
  ServerEvent,
  SnapshotResponse,
} from '@switchboard/contracts';

export type OrchestratorState = SnapshotResponse & {
  strategies: Record<string, CollaborationStrategy>;
  customAcpProviders: Record<string, CustomAcpProvider>;
  apiProviders: Record<string, ApiProviderChannel>;
};

export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type UnsequencedServerEvent = DistributiveOmit<ServerEvent, 'seq'>;

export type OutboxEffect =
  | {
      type: 'DISPATCH_WORKER';
      dedupeKey: string;
      projectId: string;
      runId: string;
      taskId: string;
      reason:
        | 'PLAN_APPROVED'
        | 'UPSTREAM_INTEGRATED'
        | 'CHANGES_REQUESTED'
        | 'RESUMED'
        | 'CRASH_RECOVERY';
      reassignProviderId?: CliProviderId;
      reassignModel?: string;
      reassignEffort?: ReasoningEffort;
    }
  | {
      type: 'RUN_VERIFICATION';
      dedupeKey: string;
      projectId: string;
      runId: string;
      taskId: string;
      handoffPath: string;
    }
  | {
      type: 'DISPATCH_REVIEWER';
      dedupeKey: string;
      projectId: string;
      runId: string;
      taskId: string;
    }
  | {
      type: 'MERGE_TO_INTEGRATION';
      dedupeKey: string;
      projectId: string;
      runId: string;
      taskId: string;
    }
  | {
      type: 'DISPATCH_CONFLICT_RESOLVER';
      dedupeKey: string;
      projectId: string;
      runId: string;
      taskId: string;
      conflictFiles: string[];
    }
  | {
      type: 'DELIVER_CLARIFICATION_TO_COORDINATOR';
      dedupeKey: string;
      projectId: string;
      runId: string;
      taskId: string;
      clarificationId: string;
      question: string;
      round: number;
    }
  | {
      type: 'RESUME_WORKER_AFTER_CLARIFICATION';
      dedupeKey: string;
      projectId: string;
      runId: string;
      taskId: string;
      clarificationId: string;
      answer: string;
      answeredBy: 'COORDINATOR' | 'HUMAN';
    }
  | {
      type: 'NOTIFY_APPROVAL_DECISION';
      dedupeKey: string;
      projectId: string;
      runId: string;
      taskId?: string;
      approvalId: string;
      decision: ApprovalDecision;
      note?: string;
    }
  | {
      type: 'NOTIFY_ESCALATION';
      dedupeKey: string;
      projectId: string;
      runId: string;
      taskId: string;
      reason: CircuitBreakerReason;
      detail: string;
    }
  | {
      type: 'DISPATCH_DIFF_COMMENTS';
      dedupeKey: string;
      projectId: string;
      runId: string;
      taskId: string;
      commentIds: string[];
    }
  | {
      type: 'NOTIFY_RUN_READY_FOR_FINAL_REVIEW';
      dedupeKey: string;
      projectId: string;
      runId: string;
    }
  | {
      type: 'STOP_TASK_SESSION';
      dedupeKey: string;
      projectId: string;
      runId: string;
      taskId: string;
      reason?: string;
    }
  | {
      type: 'CLEANUP_WORKTREES';
      dedupeKey: string;
      projectId: string;
      runId: string;
    };

export interface ReduceContext {
  now: string;
  nextId: () => string;
}

export interface ReduceResult {
  events: UnsequencedServerEvent[];
  outboxEffects: OutboxEffect[];
}

export class CommandRejectedError extends Error {
  constructor(
    message: string,
    public readonly code: string = 'COMMAND_REJECTED',
  ) {
    super(message);
    this.name = 'CommandRejectedError';
  }
}
