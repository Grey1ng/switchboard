import type {
  AcpNormalizedUpdate,
  AgentSession,
  ApprovalRequest,
  Checkpoint,
  CollaborationStrategy,
  CoordinatorTurn,
  Project,
  Run,
  SnapshotResponse,
  TaskCard,
  TaskStatus,
} from '@switchboard/contracts';
import { resolveEffectiveProject } from '@switchboard/contracts';

function byCreatedAt<T extends { createdAt: string }>(a: T, b: T): number {
  // 仅按创建时间排序；相同时间戳保持快照插入顺序（现代 JS 排序稳定）
  return a.createdAt.localeCompare(b.createdAt);
}

export function listProjects(
  snapshot: SnapshotResponse,
  options?: { includeArchived?: boolean },
): Project[] {
  return Object.values(snapshot.projects)
    .filter((project) => options?.includeArchived === true || !project.archivedAt)
    .sort(byCreatedAt);
}

export function listArchivedProjects(snapshot: SnapshotResponse): Project[] {
  return Object.values(snapshot.projects)
    .filter((project) => Boolean(project.archivedAt))
    .sort((a, b) => (b.archivedAt ?? '').localeCompare(a.archivedAt ?? ''));
}

export function listRuns(
  snapshot: SnapshotResponse,
  projectId: string | null,
  options?: { includeArchived?: boolean },
): Run[] {
  if (!projectId) return [];
  return Object.values(snapshot.runs)
    .filter(
      (run) =>
        run.projectId === projectId &&
        (options?.includeArchived === true || !run.archivedAt),
    )
    .sort(byCreatedAt);
}

export function listArchivedRuns(snapshot: SnapshotResponse): Run[] {
  return Object.values(snapshot.runs)
    .filter(
      (run) =>
        Boolean(run.archivedAt) && !snapshot.projects[run.projectId]?.archivedAt,
    )
    .sort((a, b) => (b.archivedAt ?? '').localeCompare(a.archivedAt ?? ''));
}

export function listRunTasks(snapshot: SnapshotResponse, runId: string | null): TaskCard[] {
  if (!runId) return [];
  return Object.values(snapshot.tasks)
    .filter((task) => task.runId === runId)
    .sort(byCreatedAt);
}

export function listDraftTasks(snapshot: SnapshotResponse, runId: string | null): TaskCard[] {
  return listRunTasks(snapshot, runId).filter((task) => task.status === 'DRAFT');
}

export function listPendingApprovals(
  snapshot: SnapshotResponse,
  runId?: string | null,
): ApprovalRequest[] {
  return Object.values(snapshot.approvals)
    .filter(
      (approval) =>
        approval.status === 'PENDING' && (!runId || approval.runId === runId),
    )
    .sort(byCreatedAt);
}

export function listEscalatedTasks(
  snapshot: SnapshotResponse,
  runId?: string | null,
): TaskCard[] {
  return Object.values(snapshot.tasks)
    .filter(
      (task) => task.status === 'PAUSED_ESCALATED' && (!runId || task.runId === runId),
    )
    .sort(byCreatedAt);
}

export function listRunCheckpoints(snapshot: SnapshotResponse, runId: string | null): Checkpoint[] {
  if (!runId) return [];
  return Object.values(snapshot.checkpoints)
    .filter((checkpoint) => checkpoint.runId === runId)
    .sort((a, b) => a.seq - b.seq);
}

export function findCoordinatorSession(
  snapshot: SnapshotResponse,
  run: Run | undefined,
): AgentSession | undefined {
  if (!run) return undefined;
  if (run.coordinatorSessionId) {
    const session = snapshot.sessions[run.coordinatorSessionId];
    if (session) return session;
  }
  return Object.values(snapshot.sessions).find(
    (session) => session.runId === run.id && session.role === 'COORDINATOR',
  );
}

export function listRunCoordinatorTurns(
  snapshot: SnapshotResponse,
  runId: string | null | undefined,
): CoordinatorTurn[] {
  if (!runId) return [];
  return Object.values(snapshot.coordinatorTurns ?? {})
    .filter((turn) => turn.runId === runId)
    .sort((a, b) => a.seqNumber - b.seqNumber);
}

export function findTaskSession(
  snapshot: SnapshotResponse,
  task: TaskCard | undefined,
): AgentSession | undefined {
  if (!task?.activeSessionId) return undefined;
  return snapshot.sessions[task.activeSessionId];
}

export function approvalsForTask(approvals: ApprovalRequest[], taskId: string): ApprovalRequest[] {
  return approvals.filter((approval) => approval.taskId === taskId);
}

export function sessionStream(
  streams: Record<string, AcpNormalizedUpdate[]>,
  sessionId: string | undefined,
): AcpNormalizedUpdate[] {
  if (!sessionId) return [];
  return streams[sessionId] ?? [];
}

export function listStrategies(snapshot: SnapshotResponse): CollaborationStrategy[] {
  return Object.values(snapshot.strategies ?? {}).sort((a, b) => {
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    return a.createdAt.localeCompare(b.createdAt);
  });
}

export function getDefaultStrategy(
  snapshot: SnapshotResponse,
): CollaborationStrategy | undefined {
  const strategies = listStrategies(snapshot);
  return strategies.find((strategy) => strategy.isDefault) ?? strategies[0];
}

export function countProjectsUsingStrategy(
  snapshot: SnapshotResponse,
  strategyId: string,
): { active: number; archived: number; total: number } {
  let active = 0;
  let archived = 0;
  for (const project of Object.values(snapshot.projects)) {
    if (project.strategyId !== strategyId) continue;
    if (project.archivedAt) archived += 1;
    else active += 1;
  }
  return { active, archived, total: active + archived };
}

export function resolveEffectiveProjectForView(
  snapshot: SnapshotResponse,
  project: Project | undefined,
): Project | undefined {
  if (!project) return undefined;
  return resolveEffectiveProject(project, snapshot.strategies);
}

export function effectivePermissionMode(
  project: Project | undefined,
  task: TaskCard | undefined,
  snapshot?: SnapshotResponse,
): string | undefined {
  const effective = snapshot ? resolveEffectiveProjectForView(snapshot, project) : project;
  return task?.permissionModeOverride ?? effective?.permissionMode;
}

export const ACTIVE_TASK_STATUSES: TaskStatus[] = [
  'DISPATCHED',
  'RUNNING',
  'AWAITING_APPROVAL',
  'AWAITING_CLARIFICATION',
  'VERIFYING',
  'IN_REVIEW',
  'CHANGES_REQUESTED',
  'MERGING',
  'CONFLICT_RESOLVING',
];

export function isActiveTask(task: TaskCard): boolean {
  return ACTIVE_TASK_STATUSES.includes(task.status);
}

export const BOARD_COLUMNS: Array<{
  key: string;
  title: string;
  statuses: TaskStatus[];
}> = [
  { key: 'draft', title: '草稿待批', statuses: ['DRAFT'] },
  { key: 'blocked', title: '等待前置', statuses: ['BLOCKED'] },
  { key: 'ready', title: '就绪队列', statuses: ['READY'] },
  {
    key: 'active',
    title: '执行与审查',
    statuses: [
      'DISPATCHED',
      'RUNNING',
      'AWAITING_APPROVAL',
      'AWAITING_CLARIFICATION',
      'VERIFYING',
      'IN_REVIEW',
      'CHANGES_REQUESTED',
      'MERGING',
      'CONFLICT_RESOLVING',
    ],
  },
  { key: 'integrated', title: '已集成', statuses: ['INTEGRATED', 'READY_FOR_FINAL_REVIEW'] },
  { key: 'escalated', title: '熔断 / 取消', statuses: ['PAUSED_ESCALATED', 'CANCELLED'] },
];
