import * as React from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  FileDiff,
  History,
  Loader2,
  RotateCcw,
} from 'lucide-react';
import type { TaskStatus } from '@switchboard/contracts';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { CHECKPOINT_KIND_LABELS, TASK_STATUS_LABELS } from '@/lib/labels';
import { formatDateTime, shortSha } from '@/lib/format';
import { listRunCheckpoints, listRunTasks } from '@/lib/selectors';
import { useWorkspace } from '@/state/workspace';

const ROLLBACK_BLOCKING_STATUSES: TaskStatus[] = [
  'DISPATCHED',
  'RUNNING',
  'AWAITING_APPROVAL',
  'AWAITING_CLARIFICATION',
  'VERIFYING',
  'IN_REVIEW',
  'MERGING',
  'CONFLICT_RESOLVING',
];

interface DiffPreviewState {
  loading: boolean;
  fromRef?: string;
  toRef?: string;
  diff?: string;
  error?: string;
}

export function CheckpointsDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { runtime, state, selectedRunId, notify } = useWorkspace();
  const run = selectedRunId ? state.snapshot.runs[selectedRunId] : undefined;
  const checkpoints = listRunCheckpoints(state.snapshot, selectedRunId);
  const runTasks = listRunTasks(state.snapshot, selectedRunId);
  const activeTasks = runTasks.filter((t) => ROLLBACK_BLOCKING_STATUSES.includes(t.status));

  const [expandedDiffId, setExpandedDiffId] = React.useState<string | null>(null);
  const [diffById, setDiffById] = React.useState<Record<string, DiffPreviewState>>({});
  const [confirmRollbackId, setConfirmRollbackId] = React.useState<string | null>(null);
  const [rollingBackId, setRollingBackId] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!open) {
      setExpandedDiffId(null);
      setConfirmRollbackId(null);
      setRollingBackId(null);
    }
  }, [open]);

  const handleToggleDiff = async (checkpointId: string) => {
    if (!run) return;
    if (expandedDiffId === checkpointId) {
      setExpandedDiffId(null);
      return;
    }
    setExpandedDiffId(checkpointId);
    setDiffById((prev) => ({
      ...prev,
      [checkpointId]: { loading: true },
    }));
    try {
      const res = await runtime.previewCheckpointDiff(run.id, checkpointId);
      setDiffById((prev) => ({
        ...prev,
        [checkpointId]: {
          loading: false,
          fromRef: res.fromRef,
          toRef: res.toRef,
          diff: res.diff,
        },
      }));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setDiffById((prev) => ({
        ...prev,
        [checkpointId]: {
          loading: false,
          error: message,
        },
      }));
      notify('error', `加载快照差异失败：${message}`);
    }
  };

  const handleConfirmRollback = async (checkpointId: string) => {
    if (!run || rollingBackId) return;
    setRollingBackId(checkpointId);
    try {
      const hasActive = activeTasks.length > 0;
      const res = await runtime.rollbackCheckpoint(run.id, checkpointId, {
        quiesceActive: hasActive,
      });
      setConfirmRollbackId(null);
      notify(
        'success',
        `已回滚至目标快照，创建备份快照 #${res.backupCheckpoint.seq}，共回退 ${res.revertedTaskIds.length} 张任务卡（代码分支已保留）。`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      notify('error', `回滚失败：${message}`);
    } finally {
      setRollingBackId(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl max-h-[85vh] flex flex-col">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <History className="size-4 text-accent-text" aria-hidden="true" />
            Checkpoint 历史与联动回滚
          </DialogTitle>
          <DialogDescription>
            {run
              ? `Run「${run.title}」的隐藏 Ref 快照记录（refs/switchboard/checkpoints/${run.id}/…），回滚前自动备份且保留任务分支代码。`
              : '当前未选择 Run。'}
          </DialogDescription>
        </DialogHeader>

        {activeTasks.length > 0 && (
          <div
            role="status"
            className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <div>
              当前存在 {activeTasks.length} 个活跃任务（
              {activeTasks.map((t) => t.title).join('、')}
              ）。直接回滚会被服务端拦截，请在确认回滚时选择「静默停机并回滚」以先安全终止对应会话与终端。
            </div>
          </div>
        )}

        <div className="flex-1 overflow-y-auto pr-1">
          {checkpoints.length === 0 ? (
            <Empty className="min-h-36">
              <EmptyHeader>
                <EmptyMedia>
                  <History aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle>暂无 Checkpoint</EmptyTitle>
                <EmptyDescription>
                  任务合并或手动创建快照后，这里会显示可回溯的 Git 与看板联动检查点。
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <div className="flex flex-col gap-2">
              {checkpoints.map((checkpoint) => {
                const isDiffOpen = expandedDiffId === checkpoint.id;
                const diffState = diffById[checkpoint.id];
                const isConfirming = confirmRollbackId === checkpoint.id;
                const isRollingBack = rollingBackId === checkpoint.id;

                return (
                  <div
                    key={checkpoint.id}
                    className="rounded-md border border-border bg-muted/30 px-3 py-2.5"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant="accent">#{checkpoint.seq}</Badge>
                      <span className="text-xs font-medium text-foreground">
                        {checkpoint.label}
                      </span>
                      <Badge variant="outline">
                        {CHECKPOINT_KIND_LABELS[checkpoint.kind] ?? checkpoint.kind}
                      </Badge>
                      <span className="ml-auto font-mono text-[10px] text-muted-foreground">
                        {formatDateTime(checkpoint.createdAt)}
                      </span>
                    </div>

                    <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[10px] text-muted-foreground">
                      <span>提交 {shortSha(checkpoint.commitSha)}</span>
                      <span>事件序号 {checkpoint.eventSeq}</span>
                      <span className="break-all">{checkpoint.gitRef}</span>
                    </div>

                    {Object.keys(checkpoint.taskStatuses).length > 0 && (
                      <div className="mt-1.5 flex flex-wrap gap-1">
                        {Object.entries(checkpoint.taskStatuses).map(([taskId, status]) => (
                          <Badge key={taskId} variant="secondary">
                            {taskId} · {TASK_STATUS_LABELS[status]}
                          </Badge>
                        ))}
                      </div>
                    )}

                    <div className="mt-2.5 flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={!run || Boolean(rollingBackId)}
                        onClick={() => void handleToggleDiff(checkpoint.id)}
                      >
                        <FileDiff className="mr-1.5 size-3.5" aria-hidden="true" />
                        {isDiffOpen ? '收起差异' : '预览差异'}
                        {isDiffOpen ? (
                          <ChevronUp className="ml-1 size-3.5" aria-hidden="true" />
                        ) : (
                          <ChevronDown className="ml-1 size-3.5" aria-hidden="true" />
                        )}
                      </Button>

                      <Button
                        type="button"
                        size="sm"
                        variant={isConfirming ? 'secondary' : 'outline'}
                        disabled={!run || Boolean(rollingBackId)}
                        onClick={() =>
                          setConfirmRollbackId(isConfirming ? null : checkpoint.id)
                        }
                      >
                        <RotateCcw className="mr-1.5 size-3.5" aria-hidden="true" />
                        回滚至此
                      </Button>
                    </div>

                    {isDiffOpen && (
                      <div className="mt-2.5 rounded-md border border-border bg-background p-2.5">
                        {diffState?.loading ? (
                          <div className="flex items-center gap-2 text-xs text-muted-foreground">
                            <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                            正在计算与当前集成分支的差异…
                          </div>
                        ) : diffState?.error ? (
                          <div className="text-xs text-destructive">
                            差异加载失败：{diffState.error}
                          </div>
                        ) : (
                          <>
                            <div className="mb-1.5 font-mono text-[10px] text-muted-foreground">
                              对比：{diffState?.fromRef ?? checkpoint.gitRef} →{' '}
                              {diffState?.toRef ?? run?.integrationBranch ?? run?.baseBranch}
                            </div>
                            <pre className="max-h-56 overflow-auto rounded bg-muted/40 p-2 font-mono text-[11px] leading-relaxed text-foreground whitespace-pre-wrap break-all">
                              {diffState?.diff?.trim()
                                ? diffState.diff
                                : '当前集成分支与该快照无代码差异。'}
                            </pre>
                          </>
                        )}
                      </div>
                    )}

                    {isConfirming && (
                      <div className="mt-2.5 rounded-md border border-border bg-background px-3 py-2.5">
                        <p className="text-xs text-foreground">
                          {activeTasks.length > 0
                            ? `确认先静默停止 ${activeTasks.length} 个活跃任务（终止 ACP 会话与对应终端），创建回滚前备份快照，并将集成分支与看板联动回滚至 #${checkpoint.seq}（${shortSha(checkpoint.commitSha)}）？任务分支与本地代码改动均会保留。`
                            : `确认创建回滚前备份快照，并将集成分支与看板联动回滚至 #${checkpoint.seq}（${shortSha(checkpoint.commitSha)}）？目标之后的已集成任务将回退至就绪状态，原分支与代码均会保留。`}
                        </p>
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                          <Button
                            type="button"
                            size="sm"
                            variant="destructive"
                            disabled={isRollingBack}
                            onClick={() => void handleConfirmRollback(checkpoint.id)}
                          >
                            {isRollingBack ? (
                              <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden="true" />
                            ) : (
                              <RotateCcw className="mr-1.5 size-3.5" aria-hidden="true" />
                            )}
                            {activeTasks.length > 0 ? '静默停机并回滚' : '确认回滚'}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={isRollingBack}
                            onClick={() => setConfirmRollbackId(null)}
                          >
                            取消
                          </Button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            关闭
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
