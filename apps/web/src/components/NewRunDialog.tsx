import * as React from 'react';
import { GitBranchPlus, LoaderCircle } from 'lucide-react';
import type { RunMode } from '@switchboard/contracts';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input, Textarea } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select } from '@/components/ui/select';
import { useWorkspace } from '@/state/workspace';

export function NewRunDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { selectedProjectId, state, sendCommand, notify, setSelectedRunId } = useWorkspace();
  const project = selectedProjectId ? state.snapshot.projects[selectedProjectId] : undefined;
  const [title, setTitle] = React.useState('');
  const [goal, setGoal] = React.useState('');
  const [mode, setMode] = React.useState<RunMode>('multi');
  const [baseBranch, setBaseBranch] = React.useState(project?.defaultBaseBranch ?? 'main');
  const [integrationBranch, setIntegrationBranch] = React.useState('');
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (open) {
      setError(null);
      setBaseBranch(project?.defaultBaseBranch ?? 'main');
    }
  }, [open, project?.defaultBaseBranch]);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!selectedProjectId || !project) {
      setError('请先选择或新建项目');
      return;
    }
    if (!title.trim()) {
      setError('请填写 Run 标题');
      return;
    }
    setSubmitting(true);
    setError(null);
    const result = await sendCommand(
      {
        type: 'run.create',
        payload: {
          projectId: selectedProjectId,
          title: title.trim(),
          goal: goal.trim(),
          mode,
          baseBranch: baseBranch.trim() || project.defaultBaseBranch,
          ...(integrationBranch.trim() ? { integrationBranch: integrationBranch.trim() } : {}),
        },
      },
      { successMessage: 'Run 已创建' },
    );
    setSubmitting(false);
    if (!result.ok) {
      setError(result.error ?? '创建 Run 失败');
      return;
    }
    const created = result.events?.find((event) => event.type === 'run.created');
    if (created && created.type === 'run.created') {
      setSelectedRunId(created.payload.run.id);
    }
    setTitle('');
    setGoal('');
    setIntegrationBranch('');
    notify('success', 'Run 已创建，可与总控对话拆解任务卡');
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <GitBranchPlus className="size-4 text-accent-text" aria-hidden="true" />
            新建 Run
          </DialogTitle>
          <DialogDescription>
            {project
              ? `在项目「${project.name}」下创建一个协作 Run（集成分支 + 独立总控会话）。`
              : '请先选择项目。'}
          </DialogDescription>
        </DialogHeader>

        <form className="flex flex-col gap-3" onSubmit={handleSubmit} data-testid="new-run-form">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="new-run-title">Run 标题</Label>
            <Input
              id="new-run-title"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="例如：实现登录页与鉴权接口"
              data-testid="new-run-title"
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="new-run-goal">目标说明（可选）</Label>
            <Textarea
              id="new-run-goal"
              value={goal}
              onChange={(event) => setGoal(event.target.value)}
              placeholder="描述这次 Run 要达成的目标，总控会据此拆解任务卡"
              rows={3}
              data-testid="new-run-goal"
            />
          </div>

          <div className="grid gap-3 sm:grid-cols-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="new-run-mode">协作模式</Label>
              <Select
                id="new-run-mode"
                value={mode}
                onChange={(event) => setMode(event.target.value as RunMode)}
                className="w-full"
              >
                <option value="multi">多任务协同（集成分支）</option>
                <option value="single">单卡快速模式</option>
              </Select>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="new-run-base">基准分支</Label>
              <Input
                id="new-run-base"
                value={baseBranch}
                onChange={(event) => setBaseBranch(event.target.value)}
                className="font-mono"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="new-run-integration">集成分支（可选）</Label>
              <Input
                id="new-run-integration"
                value={integrationBranch}
                onChange={(event) => setIntegrationBranch(event.target.value)}
                placeholder="留空自动生成 collab/…"
                className="font-mono"
              />
            </div>
          </div>

          {error && (
            <div className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive">
              {error}
            </div>
          )}

          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              取消
            </Button>
            <Button type="submit" disabled={submitting || !project} data-testid="new-run-submit">
              {submitting ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : <GitBranchPlus aria-hidden="true" />}
              创建 Run
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
