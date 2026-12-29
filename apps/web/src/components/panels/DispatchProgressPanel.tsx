import * as React from 'react';
import { ArrowLeft, ChevronDown, ChevronRight, ListTodo, PanelRightClose, ShieldAlert, TriangleAlert } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { ApprovalCard } from '@/components/panels/ApprovalCard';
import { DiffPanel } from '@/components/panels/DiffPanel';
import { TaskExecutionPanel } from '@/components/panels/TaskExecutionPanel';
import { TerminalPanel } from '@/components/panels/TerminalPanel';
import { TaskStatusBadge } from '@/components/StatusBadge';
import {
  ESCALATION_REASON_LABELS,
  PROVIDER_SHORT,
  REASONING_EFFORT_LABELS,
  resolveProviderDisplayName,
} from '@/lib/labels';
import { isActiveTask, listPendingApprovals, listRunTasks } from '@/lib/selectors';
import { useWorkspace, type ProgressDetailTab } from '@/state/workspace';
import { cn } from '@/lib/utils';

const COMPLETED_TASK_STATUSES = new Set(['INTEGRATED', 'READY_FOR_FINAL_REVIEW']);

export function DispatchProgressPanel() {
  const {
    state,
    selectedRunId,
    inspectedTaskId,
    setInspectedTaskId,
    progressDetailTab,
    setProgressDetailTab,
    setProgressDrawerOpen,
    setSelectedTaskId,
    focusTask,
  } = useWorkspace();
  const snapshot = state.snapshot;
  const tasks = listRunTasks(snapshot, selectedRunId);
  const pendingApprovals = listPendingApprovals(snapshot, selectedRunId);
  const inspectedTask = inspectedTaskId ? snapshot.tasks[inspectedTaskId] : undefined;
  const completedCount = tasks.filter((task) => COMPLETED_TASK_STATUSES.has(task.status)).length;
  const showDetail = inspectedTaskId !== null || progressDetailTab !== 'progress';
  const [technicalOpen, setTechnicalOpen] = React.useState(false);

  React.useEffect(() => {
    setTechnicalOpen(false);
  }, [inspectedTaskId]);

  const openTask = (taskId: string, runId: string) => {
    setSelectedTaskId(taskId);
    focusTask(taskId, runId);
    setInspectedTaskId(taskId);
    setProgressDetailTab('progress');
  };

  const backToList = () => {
    setInspectedTaskId(null);
    setProgressDetailTab('progress');
  };

  const handleTabChange = (value: string) => {
    if (value === 'progress' || value === 'diff' || value === 'terminal') {
      setProgressDetailTab(value as ProgressDetailTab);
    }
  };

  return (
    <aside
      className="flex w-[380px] shrink-0 flex-col border-l border-border bg-sidebar/40"
      data-testid="dispatch-progress-panel"
    >
      {!showDetail ? (
        <>
          <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border px-4">
            <ListTodo className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="text-xs font-semibold text-foreground">派单进度</span>
            <span
              className="font-mono text-[11px] text-muted-foreground tabular-nums"
              data-testid="progress-completed-count"
            >
              已完成 {completedCount} / {tasks.length}
            </span>
            <Button
              variant="ghost"
              size="icon-sm"
              className="ml-auto size-7 shrink-0 text-muted-foreground"
              onClick={() => setProgressDrawerOpen(false)}
              aria-label="收起派单进度"
              title="收起派单进度"
              data-testid="progress-drawer-close"
            >
              <PanelRightClose aria-hidden="true" />
            </Button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto sb-scroll p-3">
            <div className="flex flex-col gap-3">
              {pendingApprovals.length > 0 && (
                <div className="flex flex-col gap-2" data-testid="progress-pending-approvals">
                  <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                    <ShieldAlert className="size-3.5 text-accent-text" aria-hidden="true" />
                    待你确认（{pendingApprovals.length}）
                  </div>
                  {pendingApprovals.map((approval) => (
                    <ApprovalCard
                      key={approval.id}
                      approval={approval}
                      taskTitle={approval.taskId ? snapshot.tasks[approval.taskId]?.title : undefined}
                    />
                  ))}
                </div>
              )}

              {tasks.length === 0 ? (
                <div
                  className="flex flex-col items-center gap-1.5 rounded-xl border border-border bg-card px-4 py-8 text-center"
                  data-testid="progress-empty"
                >
                  <ListTodo className="size-5 text-muted-foreground/70" aria-hidden="true" />
                  <div className="text-xs font-medium text-foreground">还没有派发任务</div>
                  <div className="text-[11px] leading-relaxed text-muted-foreground">
                    向总控说明需求后，拆解派发的任务进度会实时显示在这里。
                  </div>
                </div>
              ) : (
                <div className="flex flex-col gap-1.5" data-testid="progress-task-list">
                  {tasks.map((task) => {
                    const configParts = [
                      PROVIDER_SHORT[task.providerId] ??
                        resolveProviderDisplayName(task.providerId, snapshot),
                    ];
                    if (task.model) configParts.push(task.model);
                    if (task.effort) configParts.push(REASONING_EFFORT_LABELS[task.effort]);
                    const needsTraeClaim = task.providerId === 'trae' && isActiveTask(task);
                    const isEscalated = task.status === 'PAUSED_ESCALATED';
                    return (
                      <button
                        key={task.id}
                        type="button"
                        onClick={() => openTask(task.id, task.runId)}
                        data-testid={`progress-task-${task.id}`}
                        className={cn(
                          'flex w-full flex-col gap-1.5 rounded-xl border bg-card p-3 text-left shadow-xs transition-colors hover:border-ring/40 hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                          isEscalated ? 'border-destructive/40' : 'border-border',
                        )}
                      >
                        <div className="flex items-start gap-2">
                          <span className="min-w-0 flex-1 text-xs font-medium text-foreground">
                            {task.title}
                          </span>
                          <TaskStatusBadge status={task.status} />
                        </div>

                        <div
                          className="truncate font-mono text-[10px] text-muted-foreground"
                          data-testid={`progress-task-config-${task.id}`}
                        >
                          {configParts.join(' · ')}
                        </div>

                        {task.routingReason && (
                          <div className="line-clamp-2 text-[10px] leading-relaxed text-muted-foreground">
                            {task.routingReason}
                          </div>
                        )}

                        {needsTraeClaim && (
                          <div
                            className="flex items-center gap-1.5 rounded-lg border border-border bg-muted px-2 py-1.5 text-[10px] font-medium text-accent-text"
                            data-testid={`progress-trae-claim-${task.id}`}
                          >
                            <TriangleAlert className="size-3 shrink-0" aria-hidden="true" />
                            需在 TRAE 桌面端认领 / 交接
                          </div>
                        )}

                        {isEscalated && (
                          <div
                            className="flex flex-col gap-1 rounded-lg border border-destructive/30 bg-destructive/8 px-2 py-1.5 text-[10px] text-destructive"
                            data-testid={`progress-escalated-${task.id}`}
                          >
                            <span className="flex items-center gap-1.5 font-medium">
                              <TriangleAlert className="size-3 shrink-0" aria-hidden="true" />
                              任务已暂停求助
                              {task.escalationReason
                                ? `：${ESCALATION_REASON_LABELS[task.escalationReason]}`
                                : ''}
                            </span>
                            {task.escalationDetail && (
                              <span className="text-foreground">{task.escalationDetail}</span>
                            )}
                            <span className="font-medium underline underline-offset-2">
                              点击进入处理 / 恢复
                            </span>
                          </div>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </>
      ) : (
        <>
          <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border px-4">
            <Button
              variant="ghost"
              size="xs"
              onClick={backToList}
              data-testid="progress-back-to-list"
              className="shrink-0 text-muted-foreground"
            >
              <ArrowLeft aria-hidden="true" />
              返回列表
            </Button>
            <span
              className="min-w-0 flex-1 truncate text-xs font-semibold text-foreground"
              data-testid="progress-detail-title"
            >
              {inspectedTask?.title ?? (progressDetailTab === 'terminal' ? '项目终端' : '代码改动')}
            </span>
            {inspectedTask && <TaskStatusBadge status={inspectedTask.status} />}
            <Button
              variant="ghost"
              size="icon-sm"
              className="size-7 shrink-0 text-muted-foreground"
              onClick={() => setProgressDrawerOpen(false)}
              aria-label="收起派单进度"
              title="收起派单进度"
              data-testid="progress-drawer-close"
            >
              <PanelRightClose aria-hidden="true" />
            </Button>
          </div>

          <div className="flex shrink-0 items-center justify-center border-b border-border px-3 py-1.5">
            <ToggleGroup
              type="single"
              value={progressDetailTab}
              onValueChange={handleTabChange}
              size="sm"
              data-testid="progress-detail-tabs"
            >
              <ToggleGroupItem value="progress" data-testid="progress-tab-progress">
                进展与验收
              </ToggleGroupItem>
              <ToggleGroupItem value="diff" data-testid="progress-tab-diff">
                代码改动
              </ToggleGroupItem>
              <ToggleGroupItem value="terminal" data-testid="progress-tab-terminal">
                终端
              </ToggleGroupItem>
            </ToggleGroup>
          </div>

          <div className="flex min-h-0 flex-1 flex-col">
            {progressDetailTab === 'progress' && (
              <div className="flex min-h-0 flex-1 flex-col">
                <div className="min-h-0 flex-1">
                  <TaskExecutionPanel />
                </div>
                <details
                  className="shrink-0 border-t border-border bg-transparent px-4 py-2.5"
                  data-testid="task-technical-details"
                  open={technicalOpen}
                >
                  <summary
                    className="flex cursor-pointer list-none items-center gap-1 text-[11px] font-medium text-muted-foreground select-none hover:text-foreground"
                    onClick={(event) => {
                      event.preventDefault();
                      setTechnicalOpen((open) => !open);
                    }}
                  >
                    {technicalOpen ? (
                      <ChevronDown className="size-3.5" aria-hidden="true" />
                    ) : (
                      <ChevronRight className="size-3.5" aria-hidden="true" />
                    )}
                    底层详情（分支 / 隔离目录 / 会话 ID）
                  </summary>
                  {technicalOpen && (
                    <dl
                      className="mt-2 grid grid-cols-[auto_1fr] gap-x-2 gap-y-1 font-mono text-[10px]"
                      data-testid="task-technical-content"
                    >
                      <dt className="text-muted-foreground">分支</dt>
                      <dd className="min-w-0 break-all text-foreground">
                        {inspectedTask?.branchName ?? '—'}
                      </dd>
                      <dt className="text-muted-foreground">隔离目录</dt>
                      <dd className="min-w-0 break-all text-foreground">
                        {inspectedTask?.worktreePath ?? '—'}
                      </dd>
                      <dt className="text-muted-foreground">会话 ID</dt>
                      <dd className="min-w-0 break-all text-foreground">
                        {inspectedTask?.activeSessionId ?? '—'}
                      </dd>
                    </dl>
                  )}
                </details>
              </div>
            )}
            {progressDetailTab === 'diff' && (
              <div className="min-h-0 flex-1">
                <DiffPanel />
              </div>
            )}
            {progressDetailTab === 'terminal' && (
              <div className="min-h-0 flex-1">
                <TerminalPanel />
              </div>
            )}
          </div>
        </>
      )}
    </aside>
  );
}
