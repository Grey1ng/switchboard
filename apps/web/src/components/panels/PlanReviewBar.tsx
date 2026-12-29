import * as React from 'react';
import type { TaskCard } from '@switchboard/contracts';
import { CheckCheck, ClipboardCheck, LoaderCircle } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { ProviderTag } from '@/components/StatusBadge';
import { PROVIDER_SHORT, REASONING_EFFORT_LABELS, ROLE_LABELS, resolveProviderDisplayName } from '@/lib/labels';
import { useWorkspace } from '@/state/workspace';

export function PlanReviewBar({ runId, drafts }: { runId: string; drafts: TaskCard[] }) {
  const { sendCommand, state } = useWorkspace();
  const [submitting, setSubmitting] = React.useState(false);

  if (drafts.length === 0) return null;

  const handleApprove = async () => {
    setSubmitting(true);
    await sendCommand(
      { type: 'plan.approve', payload: { runId } },
      { successMessage: '已批准计划，任务卡将按依赖顺序派发' },
    );
    setSubmitting(false);
  };

  return (
    <Card className="shadow-xs" data-testid="plan-review-bar">
      <CardHeader className="pb-1.5">
        <CardTitle className="flex items-center gap-2">
          <ClipboardCheck className="size-4 text-muted-foreground" aria-hidden="true" />
          计划待审阅
          <Badge variant="accent">{drafts.length} 张草稿待批</Badge>
        </CardTitle>
        <CardDescription>
          以下任务卡停在 DRAFT（草稿待批），尚未启动任何 Worker 会话。批准后将按依赖顺序自动派发到隔离 Worktree
          执行，并自动进入验证、总控验收与合入闭环。
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-1.5">
        {drafts.map((task) => (
          <div
            key={task.id}
            className="flex flex-col gap-1 rounded-xl border border-border bg-muted/40 px-3 py-2"
            data-testid={`plan-draft-${task.id}`}
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[11px] font-medium text-foreground">{task.title}</span>
              <Badge variant="secondary">{ROLE_LABELS[task.role] ?? task.role}</Badge>
              <ProviderTag providerId={task.providerId} />
              {(task.model || task.effort) && (
                <span
                  className="font-mono text-[10px] text-muted-foreground"
                  data-testid={`plan-task-config-${task.id}`}
                >
                  {PROVIDER_SHORT[task.providerId] ?? resolveProviderDisplayName(task.providerId, state.snapshot)}
                  {task.model ? ` · ${task.model}` : ''}
                  {task.effort ? ` · ${REASONING_EFFORT_LABELS[task.effort]}` : ''}
                </span>
              )}
              {task.dependsOn.length > 0 && (
                <Badge variant="outline" className="font-mono">
                  前置：{task.dependsOn.join('、')}
                </Badge>
              )}
              <span className="ml-auto font-mono text-[10px] text-muted-foreground">{task.id}</span>
            </div>
            {task.routingReason && (
              <div
                className="text-[10px] leading-relaxed text-muted-foreground"
                data-testid={`plan-routing-reason-${task.id}`}
              >
                选派理由：{task.routingReason}
              </div>
            )}
          </div>
        ))}
      </CardContent>
      <CardFooter className="justify-between">
        <span className="text-[11px] text-muted-foreground">
          批准前不会拉起 Worker；批准动作将记录为 plan.approve 命令。
        </span>
        <Button
          onClick={() => void handleApprove()}
          disabled={submitting}
          data-testid="plan-approve-button"
        >
          {submitting ? (
            <LoaderCircle className="animate-spin" aria-hidden="true" />
          ) : (
            <CheckCheck aria-hidden="true" />
          )}
          一键批准计划并启动
        </Button>
      </CardFooter>
    </Card>
  );
}
