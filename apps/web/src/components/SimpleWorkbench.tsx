import { FileDiff, History, ListChecks, SquareTerminal } from 'lucide-react';
import { CoordinatorPanel } from '@/components/panels/CoordinatorPanel';
import { DispatchProgressPanel } from '@/components/panels/DispatchProgressPanel';
import { listEscalatedTasks, listPendingApprovals } from '@/lib/selectors';
import { useWorkspace } from '@/state/workspace';
import { cn } from '@/lib/utils';

const RAIL_BUTTON_CLASS =
  'relative inline-flex size-8 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-4';

export function SimpleWorkbench() {
  const {
    state,
    selectedRunId,
    progressDrawerOpen,
    setProgressDrawerOpen,
    setProgressDetailTab,
    setInspectedTaskId,
    openCheckpointsDialog,
    openTerminal,
    setView,
  } = useWorkspace();

  const runPendingApprovals = listPendingApprovals(state.snapshot).filter(
    (approval) => approval.runId === selectedRunId,
  );
  const runEscalatedTasks = listEscalatedTasks(state.snapshot).filter(
    (task) => task.runId === selectedRunId,
  );
  const selectedRun = selectedRunId ? state.snapshot.runs[selectedRunId] : undefined;
  const needsAttention =
    runPendingApprovals.length > 0 ||
    runEscalatedTasks.length > 0 ||
    selectedRun?.status === 'READY_FOR_FINAL_REVIEW';

  const toggleProgressDrawer = () => {
    if (progressDrawerOpen) {
      setProgressDrawerOpen(false);
      return;
    }
    setInspectedTaskId(null);
    setProgressDetailTab('progress');
    setProgressDrawerOpen(true);
  };

  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 overflow-hidden"
      data-testid="simple-workbench"
    >
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        <CoordinatorPanel />
        <div
          role="toolbar"
          aria-label="快捷工具"
          data-testid="floating-tool-rail"
          className="absolute top-3 right-3 z-20 flex flex-col items-center gap-1 rounded-xl border border-border/80 bg-card/90 p-1 shadow-xs backdrop-blur-sm"
        >
          <button
            type="button"
            onClick={toggleProgressDrawer}
            aria-pressed={progressDrawerOpen}
            aria-label="派单进度"
            title="派单进度"
            data-testid="toggle-progress-drawer"
            className={cn(RAIL_BUTTON_CLASS, progressDrawerOpen && 'bg-accent text-foreground')}
          >
            <span data-testid="rail-progress-button" className="contents">
              <ListChecks aria-hidden="true" />
            </span>
            <span className="sr-only">派单进度</span>
            {needsAttention && (
              <span
                data-testid="rail-attention-dot"
                aria-hidden="true"
                className={cn(
                  'absolute top-1.5 right-1.5 size-1.5 rounded-full',
                  runEscalatedTasks.length > 0 ? 'bg-destructive' : 'bg-accent-text',
                )}
              />
            )}
          </button>

          <button
            type="button"
            onClick={() => {
              setView('fleet');
              setInspectedTaskId(null);
              setProgressDetailTab('diff');
              setProgressDrawerOpen(true);
            }}
            aria-label="代码改动"
            title="代码改动"
            data-testid="rail-diff-button"
            className={RAIL_BUTTON_CLASS}
          >
            <FileDiff aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={() => openTerminal()}
            aria-label="终端"
            title="终端"
            data-testid="rail-terminal-button"
            className={RAIL_BUTTON_CLASS}
          >
            <SquareTerminal aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={() => openCheckpointsDialog()}
            aria-label="可回退节点"
            title="可回退节点"
            data-testid="rail-checkpoints-button"
            className={RAIL_BUTTON_CLASS}
          >
            <History aria-hidden="true" />
          </button>
        </div>
      </div>
      {progressDrawerOpen && <DispatchProgressPanel />}
    </div>
  );
}
