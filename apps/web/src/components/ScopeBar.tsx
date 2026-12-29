import * as React from 'react';
import {
  ArrowLeft,
  Copy,
  GitPullRequest,
  Minus,
  OctagonAlert,
  PanelLeftOpen,
  ShieldAlert,
  Square,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { getDesktopBridge } from '@/lib/desktop-bridge';
import { listEscalatedTasks, listPendingApprovals } from '@/lib/selectors';
import { PR_STATUS_LABELS, prStatusTone } from '@/lib/labels';
import { useWorkspace, type WorkspaceView } from '@/state/workspace';
import { cn } from '@/lib/utils';

const PAGE_TITLES: Record<Exclude<WorkspaceView, 'fleet'>, string> = {
  settings: '引擎与模型',
  board: '依赖看板',
  memory: '共享记忆',
  issues: 'Issue & PR',
};

export function ScopeBar() {
  const {
    state,
    selectedProjectId,
    selectedRunId,
    setSelectedRunId,
    view,
    setView,
    sidebarCollapsed,
    setSidebarCollapsed,
    focusTask,
    setProgressDrawerOpen,
    setInspectedTaskId,
    setProgressDetailTab,
  } = useWorkspace();

  const currentProject = selectedProjectId ? state.snapshot.projects[selectedProjectId] : undefined;
  const run = selectedRunId ? state.snapshot.runs[selectedRunId] : undefined;

  const projectRunIds = new Set(
    selectedProjectId
      ? Object.values(state.snapshot.runs)
          .filter((item) => item.projectId === selectedProjectId)
          .map((item) => item.id)
      : [],
  );
  const pendingApprovals = listPendingApprovals(state.snapshot).filter(
    (approval) => projectRunIds.size === 0 || projectRunIds.has(approval.runId),
  );
  const escalatedTasks = listEscalatedTasks(state.snapshot).filter(
    (task) => projectRunIds.size === 0 || projectRunIds.has(task.runId),
  );

  const jumpToApproval = () => {
    const target = pendingApprovals[0];
    if (!target) return;
    setView('fleet');
    if (target.taskId) {
      focusTask(target.taskId, target.runId);
    } else {
      setSelectedRunId(target.runId);
      setInspectedTaskId(null);
      setProgressDetailTab('progress');
      setProgressDrawerOpen(true);
    }
  };

  const jumpToEscalated = () => {
    const target = escalatedTasks[0];
    if (!target) return;
    setView('fleet');
    focusTask(target.id, target.runId);
  };

  const jumpToCheckpointCard = () => {
    setView('fleet');
    setInspectedTaskId(null);
    setProgressDetailTab('progress');
  };

  const showPrBadge = Boolean(run?.status === 'PR_OPEN' && run.prNumber);
  const prTone = run?.prStatus ? prStatusTone(run.prStatus) : 'muted';

  const desktop = getDesktopBridge();
  const [maximized, setMaximized] = React.useState(false);

  React.useEffect(() => {
    if (!desktop) return;
    let active = true;
    void desktop.windowControls
      .isMaximized()
      .then((value) => {
        if (active) setMaximized(value);
      })
      .catch(() => undefined);
    const unsubscribe = desktop.windowControls.onMaximizedChange((value) => {
      if (active) setMaximized(value);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [desktop]);

  const handleHeaderDoubleClick = (event: React.MouseEvent<HTMLElement>) => {
    if (!desktop) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('button, a, input, select, textarea, [role="button"]')) return;
    void desktop.windowControls.toggleMaximize();
  };

  return (
    <header
      className={cn(
        'flex h-11 shrink-0 items-center justify-between gap-2 bg-canvas px-4',
        desktop && 'sb-drag-region',
      )}
      onDoubleClick={desktop ? handleHeaderDoubleClick : undefined}
    >
      <div data-testid="scope-left" className="flex min-w-0 flex-1 items-center gap-1.5">
        {sidebarCollapsed && (
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() => setSidebarCollapsed(false)}
            aria-label="展开侧栏"
            title="展开侧栏"
            data-testid="sidebar-expand-button"
            className={cn('size-7 shrink-0 text-muted-foreground', desktop && 'sb-no-drag')}
          >
            <PanelLeftOpen aria-hidden="true" />
          </Button>
        )}

        {view === 'fleet' ? (
          <nav aria-label="面包屑" className="flex min-w-0 items-center gap-1.5 text-xs">
            {currentProject && (
              <span
                data-testid="scope-current-project"
                className="min-w-0 truncate text-muted-foreground"
                title={currentProject.repoPath}
              >
                {currentProject.name}
              </span>
            )}
            {currentProject && run && (
              <span className="shrink-0 text-muted-foreground/50" aria-hidden="true">
                /
              </span>
            )}
            {run && (
              <span
                data-testid="scope-current-run"
                className="min-w-0 truncate font-medium text-foreground"
                title={run.title}
              >
                {run.title}
              </span>
            )}
          </nav>
        ) : (
          <span className="flex min-w-0 items-center gap-1.5">
            <Button
              variant="ghost"
              size="xs"
              onClick={() => setView('fleet')}
              data-testid="scope-back-to-workbench"
              className={cn('shrink-0 text-muted-foreground', desktop && 'sb-no-drag')}
            >
              <ArrowLeft aria-hidden="true" />
              返回对话
            </Button>
            <span className="text-muted-foreground/50" aria-hidden="true">
              /
            </span>
            <span
              data-testid="scope-page-title"
              className="min-w-0 truncate text-xs font-medium text-foreground"
            >
              {PAGE_TITLES[view as Exclude<WorkspaceView, 'fleet'>]}
            </span>
          </span>
        )}
      </div>

      <div data-testid="scope-right" className="flex shrink-0 items-center gap-1.5">
        {pendingApprovals.length > 0 && (
          <button
            type="button"
            onClick={jumpToApproval}
            data-testid="scope-approvals-badge"
            title="有任务需要你确认，点击定位"
            className={cn(
              'inline-flex h-7 shrink-0 items-center gap-1 rounded-full border border-border bg-muted px-2.5 text-[11px] font-medium text-accent-text transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              desktop && 'sb-no-drag',
            )}
          >
            <ShieldAlert className="size-3.5 shrink-0" aria-hidden="true" />
            需确认
            <span className="font-mono tabular-nums">{pendingApprovals.length}</span>
          </button>
        )}

        {escalatedTasks.length > 0 && (
          <button
            type="button"
            onClick={jumpToEscalated}
            data-testid="scope-escalated-badge"
            title="有任务已暂停并求助，点击定位"
            className={cn(
              'inline-flex h-7 shrink-0 items-center gap-1 rounded-full border border-destructive/30 bg-destructive/10 px-2.5 text-[11px] font-medium text-destructive transition-colors hover:bg-destructive/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              desktop && 'sb-no-drag',
            )}
          >
            <OctagonAlert className="size-3.5 shrink-0" aria-hidden="true" />
            暂停求助
            <span className="font-mono tabular-nums">{escalatedTasks.length}</span>
          </button>
        )}

        {run?.status === 'READY_FOR_FINAL_REVIEW' && (
          <button
            type="button"
            onClick={jumpToCheckpointCard}
            data-testid="scope-final-review-button"
            title="本轮任务已全部完成，点击定位检查点验收卡片"
            className={cn(
              'inline-flex h-7 shrink-0 items-center gap-1 rounded-full border border-border bg-muted px-2.5 text-[11px] font-medium text-accent-text transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              desktop && 'sb-no-drag',
            )}
          >
            <GitPullRequest className="size-3.5 shrink-0" aria-hidden="true" />
            待验收合并
          </button>
        )}

        {showPrBadge && run?.prNumber && (
          <button
            type="button"
            onClick={() => setView('issues')}
            data-testid="scope-pr-badge"
            title={`PR #${run.prNumber} · ${run.prStatus ? PR_STATUS_LABELS[run.prStatus] : '已开 PR'}，点击查看 PR 与 CI 明细`}
            className={cn(
              'inline-flex h-7 shrink-0 items-center gap-1 rounded-full border px-2.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring hover:bg-accent',
              desktop && 'sb-no-drag',
              prTone === 'success' && 'border-success/30 bg-success/10 text-success',
              prTone === 'danger' && 'border-destructive/30 bg-destructive/10 text-destructive',
              prTone === 'accent' && 'border-border bg-muted text-accent-text',
              prTone === 'muted' && 'border-border bg-transparent text-muted-foreground',
            )}
          >
            <GitPullRequest className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="font-mono tabular-nums">PR #{run.prNumber}</span>
            <span aria-hidden="true" className="text-muted-foreground">
              ·
            </span>
            <span>{run.prStatus ? PR_STATUS_LABELS[run.prStatus] : '已开 PR'}</span>
          </button>
        )}

        {desktop && (
          <div
            data-testid="desktop-window-controls"
            className="sb-no-drag ml-1 flex shrink-0 items-center gap-0.5 border-l border-border/70 pl-1.5"
          >
            <button
              type="button"
              data-testid="window-minimize-button"
              aria-label="最小化"
              title="最小化"
              onClick={() => void desktop.windowControls.minimize()}
              className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Minus className="size-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              data-testid="window-maximize-button"
              aria-label={maximized ? '还原' : '最大化'}
              title={maximized ? '还原' : '最大化'}
              onClick={() => {
                void desktop.windowControls
                  .toggleMaximize()
                  .then((next) => {
                    if (typeof next === 'boolean') setMaximized(next);
                  })
                  .catch(() => undefined);
              }}
              className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {maximized ? (
                <Copy className="size-3.5" aria-hidden="true" />
              ) : (
                <Square className="size-3.5" aria-hidden="true" />
              )}
            </button>
            <button
              type="button"
              data-testid="window-close-button"
              aria-label="关闭窗口（最小化到托盘）"
              title="关闭窗口（最小化到托盘）"
              onClick={() => void desktop.windowControls.close()}
              className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive hover:text-destructive-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          </div>
        )}
      </div>
    </header>
  );
}
