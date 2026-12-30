import type { ApprovalRequest, Run, TaskCard } from '@switchboard/contracts';

export const DEFAULT_VISIBLE_RUNS_PER_PROJECT = 5;
export const COLLAPSED_PROJECTS_STORAGE_KEY = 'switchboard.sidebar.collapsedProjects';

export type RunRowAttentionTone = 'danger' | 'accent' | 'running' | 'history' | 'idle';

export interface RunTreeMeta {
  attentionPriority: number;
  tone: RunRowAttentionTone;
  tooltip: string;
  isHistory: boolean;
}

type ReadStorage = Pick<Storage, 'getItem'>;
type WriteStorage = Pick<Storage, 'setItem'>;

function resolveDefaultStorage(): ReadStorage & WriteStorage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function formatCompactRelativeTime(iso: string, nowMs: number = Date.now()): string {
  const timestamp = Date.parse(iso);
  if (Number.isNaN(timestamp)) return '';
  const diffSeconds = Math.floor((nowMs - timestamp) / 1000);
  if (diffSeconds < 60) return '刚刚';
  const minutes = Math.floor(diffSeconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d`;
  const date = new Date(timestamp);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${month}/${day}`;
}

export function classifyRunForTree(
  run: Run,
  pendingApprovals: ApprovalRequest[],
  escalatedTasks: TaskCard[],
  hasActiveTask: boolean,
): RunTreeMeta {
  if (escalatedTasks.some((task) => task.runId === run.id)) {
    return { attentionPriority: 3, tone: 'danger', tooltip: '需介入', isHistory: false };
  }
  if (pendingApprovals.some((approval) => approval.runId === run.id)) {
    return { attentionPriority: 2, tone: 'accent', tooltip: '待确认', isHistory: false };
  }
  if (run.status === 'READY_FOR_FINAL_REVIEW') {
    return { attentionPriority: 1, tone: 'accent', tooltip: '待验收', isHistory: false };
  }
  if (hasActiveTask) {
    return { attentionPriority: 0, tone: 'running', tooltip: '执行中', isHistory: false };
  }
  if (run.status === 'MERGED' || run.status === 'DONE' || run.status === 'PR_OPEN') {
    return { attentionPriority: 0, tone: 'history', tooltip: '历史对话', isHistory: true };
  }
  return { attentionPriority: 0, tone: 'idle', tooltip: '', isHistory: false };
}

export function sortRunsForProject(
  runs: Run[],
  metaByRunId: Map<string, RunTreeMeta>,
): Run[] {
  return [...runs].sort((a, b) => {
    const priorityDiff =
      (metaByRunId.get(b.id)?.attentionPriority ?? 0) -
      (metaByRunId.get(a.id)?.attentionPriority ?? 0);
    if (priorityDiff !== 0) return priorityDiff;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
}

export function computeVisibleRunsForProject(
  sortedRuns: Run[],
  expanded: boolean,
  selectedRunId: string | null,
  limit: number = DEFAULT_VISIBLE_RUNS_PER_PROJECT,
): { visible: Run[]; hiddenCount: number; autoExpandedForSelection: boolean } {
  if (sortedRuns.length <= limit) {
    return { visible: sortedRuns, hiddenCount: 0, autoExpandedForSelection: false };
  }
  const selectedIndex = selectedRunId
    ? sortedRuns.findIndex((run) => run.id === selectedRunId)
    : -1;
  const autoExpandedForSelection = !expanded && selectedIndex >= limit;
  if (expanded || autoExpandedForSelection) {
    return { visible: sortedRuns, hiddenCount: 0, autoExpandedForSelection };
  }
  return {
    visible: sortedRuns.slice(0, limit),
    hiddenCount: sortedRuns.length - limit,
    autoExpandedForSelection: false,
  };
}

export function readCollapsedProjectIds(
  storage?: ReadStorage | null,
): Set<string> {
  const target = storage === undefined ? resolveDefaultStorage() : storage;
  if (!target) return new Set();
  try {
    const raw = target.getItem(COLLAPSED_PROJECTS_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((item): item is string => typeof item === 'string'));
  } catch {
    return new Set();
  }
}

export function writeCollapsedProjectIds(
  ids: Iterable<string>,
  storage?: WriteStorage | null,
): void {
  const target = storage === undefined ? resolveDefaultStorage() : storage;
  if (!target) return;
  try {
    target.setItem(COLLAPSED_PROJECTS_STORAGE_KEY, JSON.stringify(Array.from(ids)));
  } catch {
    // localStorage 不可用或满额时静默忽略，不影响内存态展开/折叠
  }
}
