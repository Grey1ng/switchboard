import type { TaskStatus } from '@switchboard/contracts';
import { CheckCheck, ClipboardCheck, GitBranch, LoaderCircle } from 'lucide-react';
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { cn } from '@/lib/utils';

const BANNERS: Partial<
  Record<TaskStatus, { title: string; description: string; icon: typeof GitBranch }>
> = {
  VERIFYING: {
    title: '自动验证中',
    description:
      '正在任务隔离 Worktree 内执行项目验证命令；失败且未超过连错上限时，会自动把精简日志发回 Worker 修复。',
    icon: LoaderCircle,
  },
  IN_REVIEW: {
    title: '总控亲自验收中',
    description:
      '总控正在对照任务规格、真实 Worktree Diff、验证输出与交接单进行验收，并给出通过或打回返工裁决。',
    icon: ClipboardCheck,
  },
  MERGING: {
    title: '自动合入集成分支',
    description: '正在将任务分支原子合入集成分支，并记录合并前后隐藏 Checkpoint，不触碰业务主干。',
    icon: GitBranch,
  },
  READY_FOR_FINAL_REVIEW: {
    title: '等待最终审阅',
    description: '全部任务已合入集成分支，Run 进入待终审状态，等待你审阅最终 Diff 并决定下一步。',
    icon: CheckCheck,
  },
};

export function TaskProgressBanner({
  status,
  className,
}: {
  status: TaskStatus;
  className?: string;
}) {
  const banner = BANNERS[status];
  if (!banner) return null;
  const Icon = banner.icon;
  return (
    <Card
      className={cn('border-accent/40 bg-accent/10', className)}
      data-testid="task-progress-banner"
      data-task-status={status}
    >
      <CardHeader className="pb-1.5">
        <CardTitle className="flex items-center gap-2">
          <Icon
            className={cn(
              'size-3.5 text-accent-text',
              status === 'VERIFYING' && 'animate-spin',
            )}
            aria-hidden="true"
          />
          {banner.title}
        </CardTitle>
        <CardDescription className="text-foreground">{banner.description}</CardDescription>
      </CardHeader>
    </Card>
  );
}
