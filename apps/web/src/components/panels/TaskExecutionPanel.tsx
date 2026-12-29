import * as React from 'react';
import { reduceTraceUpdate, type CoordinatorTraceItem, type ReviewCycle, type SnapshotResponse } from '@switchboard/contracts';
import { Activity, Ban, Bot, CircleHelp, ClipboardCheck, LoaderCircle, RotateCcw, Terminal, TriangleAlert } from 'lucide-react';
import { ChatMarkdown } from '@/components/ChatMarkdown';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Bubble } from '@/components/ui/bubble';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { TraceCollapsible } from '@/components/ui/trace';
import { ApprovalCard } from '@/components/panels/ApprovalCard';
import { BridgeDispatchCard } from '@/components/panels/BridgeDispatchCard';
import { PlanReviewBar } from '@/components/panels/PlanReviewBar';
import { ProviderTag, TaskStatusBadge } from '@/components/StatusBadge';
import { TaskProgressBanner } from '@/components/TaskProgressBanner';
import { CoalescedTraceList, splitStream, summarizeTraceItems } from '@/components/TraceItems';
import {
  ESCALATION_REASON_LABELS,
  PROVIDER_LABELS,
  PROVIDER_SHORT,
  REASONING_EFFORT_LABELS,
  REVIEW_SEVERITY_LABELS,
  REVIEW_VERDICT_LABELS,
  ROLE_LABELS,
  SESSION_STATUS_LABELS,
  resolveProviderDisplayName,
} from '@/lib/labels';
import { formatClockTime } from '@/lib/format';
import {
  findTaskSession,
  listDraftTasks,
  listPendingApprovals,
  sessionStream,
} from '@/lib/selectors';
import { useWorkspace } from '@/state/workspace';

const TERMINAL_TASK_STATUSES = new Set(['INTEGRATED', 'CANCELLED', 'READY_FOR_FINAL_REVIEW']);

function reassignLabel(cycle: ReviewCycle, snapshot?: SnapshotResponse): string {
  if (!cycle.reassignProviderId) return '';
  const resolvedName = resolveProviderDisplayName(cycle.reassignProviderId, snapshot);
  const providerLabel = PROVIDER_LABELS[cycle.reassignProviderId] ?? resolvedName;
  const providerShort = PROVIDER_SHORT[cycle.reassignProviderId] ?? resolvedName;
  if (cycle.reassignModel || cycle.reassignEffort) {
    const parts = [providerLabel];
    if (cycle.reassignModel) parts.push(cycle.reassignModel);
    if (cycle.reassignEffort) parts.push(REASONING_EFFORT_LABELS[cycle.reassignEffort]);
    return `换派：${parts.join(' · ')}`;
  }
  return PROVIDER_LABELS[cycle.reassignProviderId]
    ? `换派：${providerLabel}（${providerShort}）`
    : `换派：${providerLabel}`;
}

export function TaskExecutionPanel() {
  const { state, selectedRunId, selectedTaskId, sendCommand } = useWorkspace();
  const [busy, setBusy] = React.useState<'resume' | 'cancel' | null>(null);
  const snapshot = state.snapshot;
  const run = selectedRunId ? snapshot.runs[selectedRunId] : undefined;
  const task = selectedTaskId ? snapshot.tasks[selectedTaskId] : undefined;
  const taskSession = findTaskSession(snapshot, task);
  const sessionStatusLabel = taskSession
    ? (SESSION_STATUS_LABELS[taskSession.status] ?? '未知')
    : task && TERMINAL_TASK_STATUSES.has(task.status)
      ? '已结束'
      : '未启动';
  const taskStream = task ? state.taskStreams?.[task.id] : undefined;
  const updates =
    taskStream && taskStream.length > 0
      ? taskStream
      : sessionStream(state.streams, task?.activeSessionId);
  const { assistantText } = splitStream(updates);
  const traceItems = React.useMemo<CoordinatorTraceItem[]>(
    () => updates.reduce<CoordinatorTraceItem[]>((items, update) => reduceTraceUpdate(items, update), []),
    [updates],
  );
  const traceSummary = summarizeTraceItems(traceItems);
  const pendingApprovals = listPendingApprovals(snapshot, selectedRunId);
  const drafts = listDraftTasks(snapshot, selectedRunId);
  const reviewCycles = task
    ? Object.values(snapshot.reviewCycles)
        .filter((cycle) => cycle.taskId === task.id)
        .sort((a, b) => a.cycleNumber - b.cycleNumber)
    : [];

  const resumeTask = async () => {
    if (!task) return;
    setBusy('resume');
    await sendCommand(
      {
        type: 'task.resumeEscalated',
        payload: { taskId: task.id, resetCounters: true, note: '人工确认后恢复' },
      },
      { successMessage: '已恢复熔断任务' },
    );
    setBusy(null);
  };

  const cancelTask = async () => {
    if (!task) return;
    setBusy('cancel');
    await sendCommand(
      { type: 'task.cancel', payload: { taskId: task.id, reason: '人工取消任务' } },
      { successMessage: '任务已取消' },
    );
    setBusy(null);
  };

  return (
    <section className="flex h-full min-h-0 flex-col bg-transparent" data-testid="execution-panel">
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border px-4">
        <Activity className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="text-xs font-semibold text-foreground">进展与验收</span>
        {task && (
          <>
            <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground">
              {task.title}
            </span>
            <TaskStatusBadge status={task.status} />
            <ProviderTag providerId={task.providerId} />
            {(task.model || task.effort) && (
              <span
                className="max-w-[260px] shrink-0 truncate font-mono text-[10px] text-muted-foreground"
                data-testid="task-execution-config"
              >
                {PROVIDER_SHORT[task.providerId] ?? resolveProviderDisplayName(task.providerId, snapshot)}
                {task.model ? ` · ${task.model}` : ''}
                {task.effort ? ` · ${REASONING_EFFORT_LABELS[task.effort]}` : ''}
              </span>
            )}
          </>
        )}
        {pendingApprovals.length > 0 && (
          <Badge variant="accent" className="ml-auto">
            待审批 {pendingApprovals.length}
          </Badge>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto sb-scroll p-3.5">
        <div className="flex flex-col gap-3">
          {run && drafts.length > 0 && <PlanReviewBar runId={run.id} drafts={drafts} />}

          {pendingApprovals.length > 0 && (
            <div className="flex flex-col gap-2" data-testid="pending-approvals">
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                <TriangleAlert className="size-3.5 text-accent-text" aria-hidden="true" />
                待审批确认（独立于执行轨迹）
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

          {!task ? (
            <Empty className="min-h-48">
              <EmptyHeader>
                <EmptyMedia>
                  <Terminal aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle>未选择任务卡</EmptyTitle>
                <EmptyDescription>
                  在右侧「派单进度」点选任务卡，查看实时回复、执行轨迹与审批卡片。
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <>
              <TaskProgressBanner status={task.status} />

              {task.routingReason && (
                <div
                  className="flex items-start gap-2 rounded-xl border border-border bg-muted/40 px-3 py-2 text-[11px]"
                  data-testid="task-routing-reason"
                >
                  <span className="shrink-0 font-medium text-muted-foreground">选派理由</span>
                  <span className="min-w-0 flex-1 text-foreground">{task.routingReason}</span>
                </div>
              )}

              {task.providerId === 'trae' && <BridgeDispatchCard task={task} />}

              {task.status === 'PAUSED_ESCALATED' && (
                <Card className="border-destructive/30 bg-destructive/8" data-testid="escalation-banner">
                  <CardHeader className="pb-1">
                    <CardTitle className="flex items-center gap-2 text-destructive">
                      <TriangleAlert className="size-3.5" aria-hidden="true" />
                      任务已熔断暂停
                    </CardTitle>
                    <CardDescription className="text-foreground">
                      {task.escalationReason
                        ? ESCALATION_REASON_LABELS[task.escalationReason]
                        : '触发熔断护栏'}
                      {task.escalationDetail ? `：${task.escalationDetail}` : ''}
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="flex flex-col gap-2 text-[11px] text-muted-foreground">
                    <span>确认问题已处理后，可直接恢复执行或取消该任务。</span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        onClick={() => void resumeTask()}
                        disabled={busy !== null}
                        data-testid="task-resume-button"
                      >
                        {busy === 'resume' ? (
                          <LoaderCircle className="animate-spin" aria-hidden="true" />
                        ) : (
                          <RotateCcw aria-hidden="true" />
                        )}
                        恢复执行
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="destructive"
                        onClick={() => void cancelTask()}
                        disabled={busy !== null}
                        data-testid="task-cancel-escalated-button"
                      >
                        {busy === 'cancel' ? (
                          <LoaderCircle className="animate-spin" aria-hidden="true" />
                        ) : (
                          <Ban aria-hidden="true" />
                        )}
                        取消任务
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              )}

              {task.pendingClarification && (
                <Card className="bg-card" data-testid="clarification-card">
                  <CardHeader className="pb-1">
                    <CardTitle className="flex items-center gap-2">
                      <CircleHelp className="size-3.5 text-muted-foreground" aria-hidden="true" />
                      待澄清问题（第 {task.pendingClarification.round} 轮）
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="flex flex-col gap-1 text-[11px] text-foreground">
                    <div className="whitespace-pre-wrap">{task.pendingClarification.question}</div>
                    {task.pendingClarification.escalatedToHuman && (
                      <Badge variant="accent" className="self-start">
                        已升级给人类
                      </Badge>
                    )}
                  </CardContent>
                </Card>
              )}

              {assistantText && (
                <div className="flex flex-col gap-1">
                  <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                    <Bot className="size-3.5 text-muted-foreground" aria-hidden="true" />
                    Worker 实时回复
                    <span className="font-mono text-[10px]">
                      {ROLE_LABELS[task.role] ?? task.role} · {PROVIDER_SHORT[task.providerId] ?? resolveProviderDisplayName(task.providerId, snapshot)}
                      {task.model ? ` · ${task.model}` : ''}
                      {task.effort ? ` · ${REASONING_EFFORT_LABELS[task.effort]}` : ''}
                    </span>
                  </div>
                  <Bubble
                    variant="assistant"
                    className="max-w-full whitespace-normal"
                    data-testid="worker-assistant-text"
                  >
                    <ChatMarkdown content={assistantText} />
                  </Bubble>
                </div>
              )}

              <TraceCollapsible
                title="Worker 执行轨迹"
                icon={<Terminal />}
                meta={
                  <span className="tabular-nums" data-testid="task-trace-summary">
                    {traceSummary} · {sessionStatusLabel}
                  </span>
                }
                data-testid="task-trace"
                className="rounded-xl border border-border bg-card px-3 py-1"
              >
                {traceItems.length === 0 ? (
                  <div className="px-3 py-4 text-center text-[11px] text-muted-foreground">
                    {task.status === 'DRAFT'
                      ? '任务卡仍在草稿待批，批准计划后才会拉起 Worker 并产生实时 Trace。'
                      : '暂无实时执行输出，Worker 的 ACP 流式更新会显示在这里。'}
                  </div>
                ) : (
                  <CoalescedTraceList items={traceItems} />
                )}
              </TraceCollapsible>

              {reviewCycles.length > 0 && (
                <div className="flex flex-col gap-1.5" data-testid="review-cycles">
                  <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                    <ClipboardCheck className="size-3.5 text-muted-foreground" aria-hidden="true" />
                    总控验收记录
                    <span className="font-mono text-[10px]">{reviewCycles.length} 轮</span>
                  </div>
                  {reviewCycles.map((cycle) => (
                    <div
                      key={cycle.id}
                      className="flex flex-col gap-1.5 rounded-xl border border-border bg-card px-3 py-2.5"
                      data-testid={`review-cycle-${cycle.id}`}
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[11px] font-medium text-foreground">
                          第 {cycle.cycleNumber} 轮验收
                        </span>
                        {cycle.verdict && (
                          <Badge
                            variant={cycle.verdict === 'PASS' ? 'success' : 'destructive'}
                            data-testid={`review-verdict-${cycle.id}`}
                          >
                            {REVIEW_VERDICT_LABELS[cycle.verdict]}
                          </Badge>
                        )}
                        {cycle.reassignProviderId && (
                          <Badge variant="accent" data-testid={`review-reassign-${cycle.id}`}>
                            {reassignLabel(cycle, snapshot)}
                          </Badge>
                        )}
                        <span className="ml-auto font-mono text-[10px] text-muted-foreground">
                          {formatClockTime(cycle.createdAt)}
                        </span>
                      </div>
                      {(cycle.verifyCommand || cycle.verifyExitCode !== undefined) && (
                        <div className="font-mono text-[10px] break-all text-muted-foreground">
                          验证命令：{cycle.verifyCommand ?? '—'} · 退出码 {cycle.verifyExitCode ?? '—'}
                        </div>
                      )}
                      {cycle.summary && (
                        <div className="text-[11px] whitespace-pre-wrap text-foreground">
                          {cycle.summary}
                        </div>
                      )}
                      {cycle.comments.length > 0 && (
                        <div className="flex flex-col gap-1 border-t border-border pt-1.5">
                          {cycle.comments.map((comment, index) => (
                            <div
                              key={`${cycle.id}-comment-${index}`}
                              className="flex flex-col gap-0.5 text-[10px]"
                              data-testid="review-comment"
                            >
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-mono text-foreground">
                                  {comment.filePath}
                                  {comment.line !== undefined ? `:${comment.line}` : ''}
                                </span>
                                <Badge
                                  variant={
                                    comment.severity === 'CRITICAL' || comment.severity === 'MAJOR'
                                      ? 'destructive'
                                      : 'outline'
                                  }
                                >
                                  {REVIEW_SEVERITY_LABELS[comment.severity]}
                                </Badge>
                              </div>
                              <div className="text-muted-foreground">{comment.body}</div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
