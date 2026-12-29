import * as React from 'react';
import type { CliProviderId, TaskCard } from '@switchboard/contracts';
import { LoaderCircle, Plus, ShieldAlert, SquareKanban } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Input, Textarea } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select } from '@/components/ui/select';
import { ProviderTag, StatusDot } from '@/components/StatusBadge';
import { PROVIDER_LABELS, TASK_STATUS_LABELS, taskStatusTone } from '@/lib/labels';
import {
  BOARD_COLUMNS,
  approvalsForTask,
  listPendingApprovals,
  listRunTasks,
} from '@/lib/selectors';
import { useWorkspace } from '@/state/workspace';

export function DependencyBoardView() {
  const {
    state,
    selectedProjectId,
    selectedRunId,
    sendCommand,
    focusTask,
    setView,
  } = useWorkspace();
  const snapshot = state.snapshot;
  const project = selectedProjectId ? snapshot.projects[selectedProjectId] : undefined;
  const run = selectedRunId ? snapshot.runs[selectedRunId] : undefined;
  const tasks = listRunTasks(snapshot, selectedRunId);
  const pendingApprovals = listPendingApprovals(snapshot, selectedRunId);

  const [title, setTitle] = React.useState('');
  const [spec, setSpec] = React.useState('');
  const [providerId, setProviderId] = React.useState<CliProviderId>('agy');
  const [dependsOn, setDependsOn] = React.useState<string[]>([]);
  const [submitting, setSubmitting] = React.useState(false);
  const [formError, setFormError] = React.useState<string | null>(null);

  const toggleDependency = (taskId: string) => {
    setDependsOn((current) =>
      current.includes(taskId) ? current.filter((id) => id !== taskId) : [...current, taskId],
    );
  };

  const handleCreateDraft = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!run) return;
    if (!title.trim()) {
      setFormError('请填写任务卡标题');
      return;
    }
    setSubmitting(true);
    setFormError(null);
    const result = await sendCommand(
      {
        type: 'task.createDraft',
        payload: {
          runId: run.id,
          tasks: [
            {
              title: title.trim(),
              spec: spec.trim(),
              role: 'WORKER',
              dependsOn,
              providerId,
            },
          ],
        },
      },
      { successMessage: '已创建草稿任务卡（DRAFT）' },
    );
    setSubmitting(false);
    if (!result.ok) {
      setFormError(result.error ?? '创建草稿卡失败');
      return;
    }
    setTitle('');
    setSpec('');
    setDependsOn([]);
  };

  if (!run || !project) {
    return (
      <div className="flex min-h-0 flex-1 flex-col p-3">
        <Empty className="h-full">
          <EmptyHeader>
            <EmptyMedia>
              <SquareKanban aria-hidden="true" />
            </EmptyMedia>
            <EmptyTitle>尚未选择 Run</EmptyTitle>
            <EmptyDescription>
              在顶部作用域条新建项目与 Run 后，依赖看板会按状态分列展示任务卡与前置依赖。
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="dependency-board-view">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border bg-card px-3">
        <SquareKanban className="size-3.5 text-accent-text" aria-hidden="true" />
        <span className="text-xs font-semibold text-foreground">依赖看板</span>
        <span className="min-w-0 truncate text-[11px] text-muted-foreground">
          {project.name} · {run.title} · 集成分支 <span className="font-mono">{run.integrationBranch ?? run.baseBranch}</span>
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          <Badge variant="secondary">共 {tasks.length} 张任务卡</Badge>
          <Badge variant="accent">待审批 {pendingApprovals.length}</Badge>
        </span>
      </div>

      <div className="flex min-h-0 flex-1 gap-2.5 overflow-x-auto p-2.5">
        <div className="flex min-h-0 flex-1 gap-2">
          {BOARD_COLUMNS.map((column) => {
            const columnTasks = tasks.filter((task) => column.statuses.includes(task.status));
            return (
              <div
                key={column.key}
                className="flex min-h-0 w-0 min-w-48 flex-1 flex-col rounded-lg border border-border bg-card"
                data-testid={`board-column-${column.key}`}
              >
                <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-border px-2.5">
                  <span className="text-[11px] font-semibold text-foreground">{column.title}</span>
                  <Badge variant="secondary" className="font-mono">
                    {columnTasks.length}
                  </Badge>
                </div>
                <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto sb-scroll p-2">
                  {columnTasks.length === 0 ? (
                    <div className="rounded-md border border-dashed border-border px-2 py-4 text-center text-[11px] text-muted-foreground">
                      暂无任务
                    </div>
                  ) : (
                    columnTasks.map((task) => (
                      <BoardTaskCard
                        key={task.id}
                        task={task}
                        allTasks={tasks}
                        pendingCount={approvalsForTask(pendingApprovals, task.id).length}
                        onOpen={() => {
                          focusTask(task.id, task.runId);
                          setView('fleet');
                        }}
                      />
                    ))
                  )}
                </div>
              </div>
            );
          })}
        </div>

        <Card className="w-72 shrink-0 self-start" data-testid="new-draft-card">
          <CardHeader className="pb-1.5">
            <CardTitle className="flex items-center gap-2">
              <Plus className="size-3.5 text-accent-text" aria-hidden="true" />
              手动新建草稿卡
            </CardTitle>
            <CardDescription>
              新建的任务卡同样停在 DRAFT（草稿待批），需人工批准计划后才会派发执行。
            </CardDescription>
          </CardHeader>
          <form onSubmit={handleCreateDraft} data-testid="new-draft-form">
            <CardContent className="flex flex-col gap-2.5">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="new-draft-title">标题</Label>
                <Input
                  id="new-draft-title"
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  placeholder="例如：补充首页空态组件"
                  data-testid="new-draft-title"
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="new-draft-spec">任务说明（可选）</Label>
                <Textarea
                  id="new-draft-spec"
                  value={spec}
                  onChange={(event) => setSpec(event.target.value)}
                  placeholder="描述验收标准与范围"
                  rows={3}
                  data-testid="new-draft-spec"
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="new-draft-provider">执行 CLI</Label>
                <Select
                  id="new-draft-provider"
                  value={providerId}
                  onChange={(event) => setProviderId(event.target.value as CliProviderId)}
                  className="w-full"
                  data-testid="new-draft-provider"
                >
                  {Object.entries(PROVIDER_LABELS).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </Select>
              </div>
              {tasks.length > 0 && (
                <div className="flex flex-col gap-1.5">
                  <Label>前置依赖（可选）</Label>
                  <div className="flex max-h-28 flex-col gap-1 overflow-y-auto sb-scroll rounded-md border border-border bg-muted/30 p-1.5">
                    {tasks.map((item) => (
                      <label key={item.id} className="flex items-center gap-2 text-[11px] text-foreground">
                        <input
                          type="checkbox"
                          checked={dependsOn.includes(item.id)}
                          onChange={() => toggleDependency(item.id)}
                          className="size-3.5 accent-primary"
                        />
                        <span className="truncate">{item.title}</span>
                        <span className="ml-auto shrink-0 font-mono text-[10px] text-muted-foreground">
                          {TASK_STATUS_LABELS[item.status]}
                        </span>
                      </label>
                    ))}
                  </div>
                </div>
              )}
              {formError && (
                <div className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive">
                  {formError}
                </div>
              )}
            </CardContent>
            <CardFooter>
              <Button type="submit" size="sm" disabled={submitting} className="w-full" data-testid="new-draft-submit">
                {submitting ? (
                  <LoaderCircle className="animate-spin" aria-hidden="true" />
                ) : (
                  <Plus aria-hidden="true" />
                )}
                创建草稿卡
              </Button>
            </CardFooter>
          </form>
        </Card>
      </div>
    </div>
  );
}

function BoardTaskCard({
  task,
  allTasks,
  pendingCount,
  onOpen,
}: {
  task: TaskCard;
  allTasks: TaskCard[];
  pendingCount: number;
  onOpen: () => void;
}) {
  const titleById = new Map(allTasks.map((item) => [item.id, item.title]));
  const tone = taskStatusTone(task.status);
  return (
    <button
      type="button"
      onClick={onOpen}
      data-testid={`board-task-${task.id}`}
      className="flex w-full flex-col gap-1.5 rounded-md border border-border bg-background p-2 text-left transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <div className="flex items-start gap-1.5">
        <StatusDot tone={tone} pulse={task.status === 'RUNNING'} className="mt-1" />
        <span className="min-w-0 flex-1 text-[11px] font-medium text-foreground">{task.title}</span>
        <ProviderTag providerId={task.providerId} />
      </div>
      <div className="flex flex-wrap items-center gap-1">
        <Badge variant={tone === 'success' ? 'success' : tone === 'danger' ? 'destructive' : tone === 'accent' ? 'accent' : 'secondary'}>
          {TASK_STATUS_LABELS[task.status]}
        </Badge>
        {pendingCount > 0 && (
          <Badge variant="accent">
            <ShieldAlert className="size-3" aria-hidden="true" />
            待审批 {pendingCount}
          </Badge>
        )}
      </div>
      {task.dependsOn.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {task.dependsOn.map((depId) => (
            <Badge key={depId} variant="outline" className="max-w-full truncate font-mono">
              前置：{titleById.get(depId) ?? depId}
            </Badge>
          ))}
        </div>
      )}
    </button>
  );
}
