import * as React from 'react';
import type { Project, Run, RunBranchDrift } from '@switchboard/contracts';
import {
  Archive,
  BookOpen,
  ChevronDown,
  ChevronRight,
  Ellipsis,
  Folder,
  FolderGit2,
  FolderOpen,
  GitPullRequest,
  History,
  LoaderCircle,
  PanelLeftClose,
  Plug,
  Plus,
  RefreshCw,
  Settings2,
  SquareKanban,
  SquarePen,
  Trash2,
  WifiOff,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { ThemeToggle } from '@/components/ThemeToggle';
import { BrandMark } from '@/components/BrandMark';
import { ArchivedItemsDialog } from '@/components/ArchivedItemsDialog';
import { DesktopUpdateCard } from '@/components/DesktopUpdateCard';
import { isDesktopApp } from '@/lib/desktop-bridge';
import {
  isActiveTask,
  listArchivedProjects,
  listArchivedRuns,
  listEscalatedTasks,
  listPendingApprovals,
  listProjects,
  listRunCheckpoints,
  listRuns,
} from '@/lib/selectors';
import {
  DEFAULT_VISIBLE_RUNS_PER_PROJECT,
  classifyRunForTree,
  computeVisibleRunsForProject,
  formatCompactRelativeTime,
  readCollapsedProjectIds,
  sortRunsForProject,
  writeCollapsedProjectIds,
  type RunTreeMeta,
} from '@/lib/sidebar-tree';
import { useWorkspace } from '@/state/workspace';
import { cn } from '@/lib/utils';

const MENU_ITEM_CLASS =
  'flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-3.5 [&_svg]:shrink-0';

function useDismissOnOutside(open: boolean, onDismiss: () => void) {
  const ref = React.useRef<HTMLDivElement | null>(null);
  React.useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) {
        onDismiss();
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onDismiss();
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, onDismiss]);
  return ref;
}

function ProjectTreeSection({
  project,
  sortedRuns,
  manuallyCollapsed,
  nowMs,
  metaByRunId,
  onToggleCollapsed,
  onSelectRun,
  onRequestDeleteProject,
  onRequestDeleteRun,
}: {
  project: Project;
  sortedRuns: Run[];
  manuallyCollapsed: boolean;
  nowMs: number;
  metaByRunId: Map<string, RunTreeMeta>;
  onToggleCollapsed: (projectId: string, nextCollapsed: boolean) => void;
  onSelectRun: (projectId: string, runId: string) => void;
  onRequestDeleteProject: (project: Project) => void;
  onRequestDeleteRun: (run: Run) => void;
}) {
  const { runtime, notify, selectedProjectId, selectedRunId, openProjectConfigDialog, openNewRunDialog } =
    useWorkspace();
  const [menuOpen, setMenuOpen] = React.useState(false);
  const [menuLeft, setMenuLeft] = React.useState(0);
  const [busy, setBusy] = React.useState(false);
  const [showAll, setShowAll] = React.useState(false);
  const closeMenu = React.useCallback(() => setMenuOpen(false), []);
  const menuRef = useDismissOnOutside(menuOpen, closeMenu);

  const containsSelectedRun = selectedRunId
    ? sortedRuns.some((item) => item.id === selectedRunId)
    : false;
  const isExpanded = !manuallyCollapsed || containsSelectedRun;

  const updateMenuPosition = () => {
    if (!menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    const asideRect = menuRef.current.closest('aside')?.getBoundingClientRect();
    if (asideRect) {
      setMenuLeft(Math.min(0, asideRect.right - 8 - 224 - rect.left));
    }
  };

  const toggleMenu = () => {
    if (!menuOpen) updateMenuPosition();
    setMenuOpen((open) => !open);
  };

  const archive = async () => {
    setMenuOpen(false);
    setBusy(true);
    try {
      const result = await runtime.archiveProject(project.id, true);
      if (result && result.ok === false) {
        notify('error', `归档项目失败：${result.error ?? '未知错误'}`);
        return;
      }
      notify(
        'success',
        `已归档项目「${project.name}」，可在左下「··· → 已归档管理」恢复`,
      );
    } catch (err) {
      notify('error', `归档项目失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleProjectRowClick = () => {
    const nextCollapsed = isExpanded;
    onToggleCollapsed(project.id, nextCollapsed);
  };

  const visible = computeVisibleRunsForProject(
    sortedRuns,
    showAll,
    selectedRunId,
    DEFAULT_VISIBLE_RUNS_PER_PROJECT,
  );

  return (
    <div className="flex flex-col gap-0.5" data-testid={`project-section-${project.id}`}>
      <div
        ref={menuRef}
        className={cn(
          'group relative flex items-center rounded-lg transition-colors',
          selectedProjectId === project.id
            ? 'bg-sidebar-accent/60 text-sidebar-accent-foreground'
            : 'text-sidebar-foreground hover:bg-sidebar-accent/60 hover:text-sidebar-accent-foreground',
        )}
        onContextMenu={(event) => {
          event.preventDefault();
          updateMenuPosition();
          setMenuOpen(true);
        }}
      >
        <button
          type="button"
          title={project.repoPath}
          aria-expanded={isExpanded}
          onClick={handleProjectRowClick}
          data-testid={`fleet-project-${project.id}`}
          data-selected={selectedProjectId === project.id ? 'true' : 'false'}
          data-expanded={isExpanded ? 'true' : 'false'}
          className="flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-lg px-2 text-left text-inherit transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {isExpanded ? (
            <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          ) : (
            <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          )}
          {isExpanded ? (
            <FolderOpen className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          ) : (
            <Folder className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          )}
          <span className="min-w-0 flex-1 truncate text-xs font-medium">{project.name}</span>
        </button>

        <div className="flex shrink-0 items-center gap-0.5 pr-1.5">
          <button
            type="button"
            aria-label="在该项目新建对话"
            title="新建对话"
            data-testid={`project-new-run-${project.id}`}
            onClick={() => openNewRunDialog(project.id)}
            className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:opacity-100 focus-visible:outline-none group-hover:opacity-100 group-focus-within:opacity-100"
          >
            <Plus className="size-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label="项目操作"
            title="项目操作"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            disabled={busy}
            data-testid={`project-menu-button-${project.id}`}
            onClick={toggleMenu}
            className={cn(
              'inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-opacity hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              menuOpen ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100',
            )}
          >
            <Ellipsis className="size-3.5" aria-hidden="true" />
          </button>
        </div>

        {menuOpen && (
          <div
            role="menu"
            data-testid={`project-action-menu-${project.id}`}
            style={{ left: `${menuLeft}px` }}
            className="absolute top-full z-50 mt-1 w-56 rounded-xl border border-border bg-popover p-1 shadow-lg"
          >
            <button
              type="button"
              role="menuitem"
              data-testid={`project-config-action-${project.id}`}
              onClick={() => {
                setMenuOpen(false);
                openProjectConfigDialog(project.id);
              }}
              className={MENU_ITEM_CLASS}
            >
              <Settings2 aria-hidden="true" />
              项目配置…
            </button>
            <button
              type="button"
              role="menuitem"
              data-testid={`project-archive-action-${project.id}`}
              onClick={() => void archive()}
              className={MENU_ITEM_CLASS}
            >
              <Archive aria-hidden="true" />
              归档项目
            </button>
            <button
              type="button"
              role="menuitem"
              data-testid={`project-delete-action-${project.id}`}
              onClick={() => {
                setMenuOpen(false);
                onRequestDeleteProject(project);
              }}
              className={cn(MENU_ITEM_CLASS, 'text-destructive')}
            >
              <Trash2 aria-hidden="true" />
              从 Switchboard 移除…
            </button>
          </div>
        )}
      </div>

      {isExpanded && (
        <div className="flex flex-col gap-0.5">
          {sortedRuns.length === 0 ? (
            <div
              data-testid={`project-empty-runs-${project.id}`}
              className="py-1 pr-2 pl-10 text-[11px] text-muted-foreground"
            >
              暂无对话，点击 + 新建
            </div>
          ) : (
            <>
              {visible.visible.map((item) => (
                <RunTreeRow
                  key={item.id}
                  projectId={item.projectId}
                  run={item}
                  nowMs={nowMs}
                  meta={metaByRunId.get(item.id)!}
                  selected={item.id === selectedRunId}
                  onSelectRun={onSelectRun}
                  onRequestDelete={onRequestDeleteRun}
                />
              ))}
              {(visible.hiddenCount > 0 ||
                (sortedRuns.length > DEFAULT_VISIBLE_RUNS_PER_PROJECT &&
                  (showAll || visible.autoExpandedForSelection))) && (
                <div className="pl-5">
                  <button
                    type="button"
                    data-testid={`project-show-more-${project.id}`}
                    onClick={() => setShowAll((prev) => !prev)}
                    className="flex h-7 w-full items-center rounded-lg pr-2.5 pl-8 text-left text-[11px] text-muted-foreground transition-colors hover:bg-sidebar-accent/60 hover:text-sidebar-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {visible.hiddenCount > 0 ? `再显示 ${visible.hiddenCount} 项` : '收起'}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

function RunTreeRow({
  projectId,
  run,
  nowMs,
  meta,
  selected,
  onSelectRun,
  onRequestDelete,
}: {
  projectId: string;
  run: Run;
  nowMs: number;
  meta: RunTreeMeta;
  selected: boolean;
  onSelectRun: (projectId: string, runId: string) => void;
  onRequestDelete: (run: Run) => void;
}) {
  const { runtime, notify } = useWorkspace();
  const [menuOpen, setMenuOpen] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const closeMenu = React.useCallback(() => setMenuOpen(false), []);
  const menuRef = useDismissOnOutside(menuOpen, closeMenu);

  const archive = async () => {
    setMenuOpen(false);
    setBusy(true);
    try {
      const result = await runtime.archiveRun(run.id, true);
      if (result && result.ok === false) {
        notify('error', `归档对话失败：${result.error ?? '未知错误'}`);
        return;
      }
      notify(
        'success',
        `已归档对话「${run.title}」，可在左下「··· → 已归档管理」恢复`,
      );
    } catch (err) {
      notify('error', `归档对话失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      ref={menuRef}
      className="group relative flex items-center pl-5"
      onContextMenu={(event) => {
        event.preventDefault();
        setMenuOpen(true);
      }}
    >
      {selected && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-1.5 bottom-1.5 left-5 w-0.5 rounded-full bg-foreground"
        />
      )}
      <button
        type="button"
        title={run.title}
        onClick={() => onSelectRun(projectId, run.id)}
        data-testid={`fleet-run-${run.id}`}
        data-selected={selected ? 'true' : 'false'}
        className={cn(
          'flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg pr-12 pl-2.5 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
          selected
            ? 'bg-sidebar-accent font-medium text-sidebar-accent-foreground'
            : meta.isHistory
              ? 'text-muted-foreground hover:bg-sidebar-accent/60 hover:text-sidebar-accent-foreground'
              : 'text-sidebar-foreground hover:bg-sidebar-accent/60 hover:text-sidebar-accent-foreground',
        )}
      >
        <span className="flex w-3.5 shrink-0 items-center justify-center">
          {meta.tone === 'danger' && (
            <span
              title={meta.tooltip}
              data-testid={`run-status-indicator-${run.id}`}
              className="size-1.5 rounded-full bg-destructive"
            />
          )}
          {meta.tone === 'accent' && (
            <span
              title={meta.tooltip}
              data-testid={`run-status-indicator-${run.id}`}
              className="size-1.5 rounded-full bg-accent-text"
            />
          )}
          {meta.tone === 'running' && (
            <span
              title={meta.tooltip}
              data-testid={`run-status-indicator-${run.id}`}
              className="inline-flex size-3 items-center justify-center"
            >
              <LoaderCircle className="size-3 animate-spin text-muted-foreground" aria-hidden="true" />
            </span>
          )}
        </span>
        <span className="min-w-0 flex-1 truncate">{run.title}</span>
      </button>

      <div className="pointer-events-none absolute right-2 flex h-6 w-10 items-center justify-end">
        <span
          data-testid={`run-relative-time-${run.id}`}
          className={cn(
            'font-mono tabular-nums text-[11px] text-muted-foreground transition-opacity group-hover:opacity-0 group-focus-within:opacity-0',
            menuOpen && 'opacity-0',
          )}
        >
          {formatCompactRelativeTime(run.updatedAt, nowMs)}
        </span>
        <button
          type="button"
          aria-label="对话操作"
          title="对话操作"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          disabled={busy}
          data-testid={`run-menu-button-${run.id}`}
          onClick={(event) => {
            event.stopPropagation();
            setMenuOpen((open) => !open);
          }}
          className={cn(
            'pointer-events-auto absolute right-0 inline-flex size-5 items-center justify-center rounded-md text-muted-foreground transition-opacity hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:opacity-100 focus-visible:outline-none',
            menuOpen
              ? 'opacity-100'
              : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100',
          )}
        >
          <Ellipsis className="size-3.5" aria-hidden="true" />
        </button>
      </div>

      {menuOpen && (
        <div
          role="menu"
          data-testid={`run-action-menu-${run.id}`}
          className="absolute top-full right-0 z-50 mt-1 w-48 rounded-xl border border-border bg-popover p-1 shadow-lg"
        >
          <button
            type="button"
            role="menuitem"
            data-testid={`run-archive-action-${run.id}`}
            onClick={() => void archive()}
            className={MENU_ITEM_CLASS}
          >
            <Archive aria-hidden="true" />
            归档对话
          </button>
          <button
            type="button"
            role="menuitem"
            data-testid={`run-delete-action-${run.id}`}
            onClick={() => {
              setMenuOpen(false);
              onRequestDelete(run);
            }}
            className={cn(MENU_ITEM_CLASS, 'text-destructive')}
          >
            <Trash2 aria-hidden="true" />
            删除对话…
          </button>
        </div>
      )}
    </div>
  );
}

export function FleetTree({
  footerSlot,
}: { footerSlot?: React.ReactNode } = {}) {
  const {
    runtime,
    state,
    selectedProjectId,
    selectedRunId,
    setSelectedProjectId,
    setSelectedRunId,
    setInspectedTaskId,
    setProgressDetailTab,
    setSidebarCollapsed,
    openNewProjectDialog,
    openNewRunDialog,
    openCheckpointsDialog,
    openConnectDialog,
    setView,
    view,
    notify,
  } = useWorkspace();

  const [collapsedProjectIds, setCollapsedProjectIds] = React.useState<Set<string>>(() =>
    readCollapsedProjectIds(),
  );
  const [nowMs, setNowMs] = React.useState(() => Date.now());
  const [drift, setDrift] = React.useState<RunBranchDrift | null>(null);
  const [syncing, setSyncing] = React.useState(false);
  const [menuOpen, setMenuOpen] = React.useState(false);
  const menuRef = React.useRef<HTMLDivElement | null>(null);
  const [archivedDialogOpen, setArchivedDialogOpen] = React.useState(false);
  const [deleteProjectTarget, setDeleteProjectTarget] = React.useState<Project | null>(null);
  const [deleteProjectMemory, setDeleteProjectMemory] = React.useState(false);
  const [deleteProjectBusy, setDeleteProjectBusy] = React.useState(false);
  const [deleteRunTarget, setDeleteRunTarget] = React.useState<Run | null>(null);
  const [deleteRunBusy, setDeleteRunBusy] = React.useState(false);

  const projects = listProjects(state.snapshot);
  const pendingApprovals = listPendingApprovals(state.snapshot);
  const escalatedTasks = listEscalatedTasks(state.snapshot);
  const allTasks = Object.values(state.snapshot.tasks);
  const run = selectedRunId ? state.snapshot.runs[selectedRunId] : undefined;
  const runId = run?.id ?? null;
  const integrationBranch = run?.integrationBranch ?? null;

  React.useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  // 切换 Run 时立即清空旧漂移状态，避免张冠李戴
  React.useEffect(() => {
    setDrift(null);
  }, [runId, integrationBranch]);

  // 随 selectedRunId 与 state.lastSeq 防抖同步，避免高频事件刷爆请求
  React.useEffect(() => {
    if (!runId || !integrationBranch || typeof runtime.getRunDrift !== 'function') {
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      runtime
        .getRunDrift(runId)
        .then((response) => {
          if (cancelled) return;
          setDrift(response.drift ?? null);
        })
        .catch(() => {
          if (cancelled) return;
          setDrift(null);
        });
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [runtime, runId, integrationBranch, state.lastSeq]);

  // 点击外部或按 Esc 收起更多菜单
  React.useEffect(() => {
    if (!menuOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [menuOpen]);

  const syncBaseBranch = async () => {
    if (!run || typeof runtime.syncRunBaseBranch !== 'function') return;
    setMenuOpen(false);
    setSyncing(true);
    try {
      const response = await runtime.syncRunBaseBranch(run.id);
      const result = response.result;
      if (result?.alreadyUpToDate) {
        notify('success', '基准分支已是最新，无需同步');
      } else {
        notify(
          'success',
          `已同步基准分支，快进 ${result?.behindBefore ?? drift?.behindCount ?? 0} 个提交`,
        );
      }
      if (typeof runtime.getRunDrift === 'function') {
        const refreshed = await runtime.getRunDrift(run.id);
        setDrift(refreshed.drift ?? null);
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      if (/活跃|ACTIVE_TASKS_RUNNING/i.test(message)) {
        notify('error', '同步失败：存在活跃任务，请先等待完成或暂停');
      } else if (/冲突|BASE_SYNC_CONFLICT|conflict/i.test(message)) {
        notify('error', `同步失败：${message}`);
      } else {
        notify('error', `同步失败：${message}`);
      }
    } finally {
      setSyncing(false);
    }
  };

  const selectRun = (projectId: string, runIdToSelect: string) => {
    setSelectedProjectId(projectId);
    setSelectedRunId(runIdToSelect);
    setInspectedTaskId(null);
    setProgressDetailTab('progress');
    setView('fleet');
  };

  const handleToggleProjectCollapsed = (projectId: string, nextCollapsed: boolean) => {
    if (!nextCollapsed) setSelectedProjectId(projectId);
    const next = new Set(collapsedProjectIds);
    if (nextCollapsed) next.add(projectId);
    else next.delete(projectId);
    setCollapsedProjectIds(next);
    writeCollapsedProjectIds(next);
  };

  const metaByRunId = new Map<string, RunTreeMeta>();
  for (const item of Object.values(state.snapshot.runs)) {
    if (item.archivedAt) continue;
    metaByRunId.set(
      item.id,
      classifyRunForTree(
        item,
        pendingApprovals,
        escalatedTasks,
        allTasks.some((task) => task.runId === item.id && isActiveTask(task)),
      ),
    );
  }

  const handleSidebarNewRun = () => {
    if (projects.length === 0) {
      openNewProjectDialog();
      return;
    }
    openNewRunDialog(selectedProjectId ?? projects[0]?.id);
  };

  const archivedCount =
    listArchivedProjects(state.snapshot).length + listArchivedRuns(state.snapshot).length;

  const confirmDeleteProject = async () => {
    if (!deleteProjectTarget) return;
    setDeleteProjectBusy(true);
    try {
      const result = await runtime.deleteProject(deleteProjectTarget.id, {
        deleteSharedMemory: deleteProjectMemory,
      });
      if (result && result.ok === false) {
        notify('error', `移除项目失败：${result.error ?? '未知错误'}`);
        return;
      }
      notify('success', `已移除项目「${deleteProjectTarget.name}」，本地代码仓库未受影响`);
      setDeleteProjectTarget(null);
    } catch (err) {
      notify('error', `移除项目失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setDeleteProjectBusy(false);
    }
  };

  const confirmDeleteRun = async () => {
    if (!deleteRunTarget) return;
    setDeleteRunBusy(true);
    try {
      const result = await runtime.deleteRun(deleteRunTarget.id);
      if (result && result.ok === false) {
        notify('error', `删除对话失败：${result.error ?? '未知错误'}`);
        return;
      }
      notify('success', `已删除对话「${deleteRunTarget.title}」`);
      setDeleteRunTarget(null);
    } catch (err) {
      notify('error', `删除对话失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setDeleteRunBusy(false);
    }
  };

  const checkpointCount = listRunCheckpoints(state.snapshot, selectedRunId).length;
  const showDrift = Boolean(drift?.drifted && drift.behindCount > 0);
  const reconnecting = state.status === 'connecting' || state.status === 'reconnecting';
  const desktop = isDesktopApp();

  return (
    <aside
      className="flex w-[260px] shrink-0 flex-col border-r border-sidebar-border bg-sidebar"
      data-testid="fleet-tree"
    >
      <div
        className={cn(
          'flex h-12 shrink-0 items-center justify-between gap-1 px-3',
          desktop && 'sb-drag-region',
        )}
      >
        <button
          type="button"
          onClick={() => setView('fleet')}
          className={cn(
            'flex min-w-0 items-center gap-2 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            desktop && 'sb-no-drag',
          )}
          title="Switchboard · 返回主工作台"
          data-testid="scope-brand"
        >
          <BrandMark className="size-4 shrink-0 text-foreground" aria-hidden="true" />
          <span className="truncate text-[13px] font-semibold tracking-tight text-foreground">
            Switchboard
          </span>
          {state.status === 'connected' && (
            <span
              data-testid="scope-connection"
              data-status="connected"
              title="本地服务已连接"
              aria-label="本地服务已连接"
              className="inline-flex size-1.5 shrink-0 rounded-full bg-success"
            />
          )}
        </button>

        <div className="flex shrink-0 items-center gap-0.5">
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() => setSidebarCollapsed(true)}
            aria-label="收起侧栏"
            title="收起侧栏"
            data-testid="sidebar-collapse-button"
            className={cn('size-7 text-muted-foreground', desktop && 'sb-no-drag')}
          >
            <PanelLeftClose aria-hidden="true" />
          </Button>
        </div>
      </div>

      <div className="shrink-0 px-3 pb-1.5">
        <button
          type="button"
          onClick={handleSidebarNewRun}
          aria-label="新建对话"
          title="新建对话"
          data-testid="sidebar-new-run"
          className={cn(
            'flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-xs font-medium text-sidebar-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            desktop && 'sb-no-drag',
          )}
        >
          <SquarePen className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          新建对话
        </button>
      </div>

      {/* 非连接态仍允许点击连接入口（保持与旧版一致的可达性） */}
      {state.status !== 'connected' && (
        <button
          type="button"
          onClick={openConnectDialog}
          data-testid="scope-connection"
          data-status={state.status}
          title="连接配置与状态"
          className={cn(
            'mx-3 mb-1 flex h-7 shrink-0 items-center gap-1.5 rounded-lg border px-2 text-[11px] font-medium transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            reconnecting
              ? 'border-border bg-muted text-accent-text'
              : 'border-destructive/40 bg-destructive/10 text-destructive',
          )}
        >
          {reconnecting ? (
            <LoaderCircle className="size-3 shrink-0 animate-spin" aria-hidden="true" />
          ) : (
            <WifiOff className="size-3 shrink-0" aria-hidden="true" />
          )}
          {state.status === 'connecting'
            ? '连接中…'
            : state.status === 'reconnecting'
              ? '正在重连…'
              : '未连接，点击配置'}
        </button>
      )}

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto sb-scroll px-2 pb-2">
        <div className="flex flex-col gap-1" data-testid="sidebar-project-tree">
          <div className="flex items-center justify-between px-1 pt-1 pb-1">
            <span className="text-[11px] font-medium text-muted-foreground">项目</span>
            <button
              type="button"
              onClick={openNewProjectDialog}
              aria-label="添加本地项目"
              title="添加本地项目"
              data-testid="sidebar-new-project"
              className="inline-flex size-6 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Plus className="size-3.5" aria-hidden="true" />
            </button>
          </div>

          {projects.length === 0 ? (
            <Empty className="min-h-48 border-0">
              <EmptyHeader>
                <EmptyMedia>
                  <FolderGit2 aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle>尚未添加本地项目</EmptyTitle>
                <EmptyDescription>
                  添加一个本地 Git 仓库，即可开启与总控的对话。
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button size="sm" onClick={openNewProjectDialog} data-testid="sidebar-empty-new-project">
                  添加本地项目
                </Button>
              </EmptyContent>
            </Empty>
          ) : (
            projects.map((project) => {
              const projectRuns = listRuns(state.snapshot, project.id);
              const sortedRuns = sortRunsForProject(projectRuns, metaByRunId);
              return (
                <ProjectTreeSection
                  key={project.id}
                  project={project}
                  sortedRuns={sortedRuns}
                  manuallyCollapsed={collapsedProjectIds.has(project.id)}
                  nowMs={nowMs}
                  metaByRunId={metaByRunId}
                  onToggleCollapsed={handleToggleProjectCollapsed}
                  onSelectRun={selectRun}
                  onRequestDeleteProject={(target) => {
                    setDeleteProjectMemory(false);
                    setDeleteProjectTarget(target);
                  }}
                  onRequestDeleteRun={setDeleteRunTarget}
                />
              );
            })
          )}
        </div>
      </div>

      {footerSlot ?? <DesktopUpdateCard />}

      <div className="flex h-11 shrink-0 items-center justify-between border-t border-sidebar-border px-2.5">
        <div className="relative" ref={menuRef}>
          <button
            type="button"
            onClick={() => setMenuOpen((open) => !open)}
            data-testid="scope-more-menu-button"
            aria-label="更多操作"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            title="更多操作"
            className="relative inline-flex size-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Ellipsis className="size-4" aria-hidden="true" />
            {showDrift && (
              <span
                data-testid="scope-more-drift-dot"
                aria-hidden="true"
                className="absolute top-1 right-1 size-1.5 rounded-full bg-accent-text"
              />
            )}
          </button>

          {menuOpen && (
            <div
              role="menu"
              data-testid="scope-more-menu"
              className="absolute bottom-full left-0 z-50 mb-1 w-64 rounded-xl border border-border bg-popover p-1 shadow-lg"
            >
              {showDrift && drift && (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="scope-sync-base-button"
                    onClick={() => void syncBaseBranch()}
                    disabled={syncing}
                    className={cn(MENU_ITEM_CLASS, 'text-accent-text')}
                  >
                    {syncing ? (
                      <LoaderCircle className="animate-spin" aria-hidden="true" />
                    ) : (
                      <RefreshCw aria-hidden="true" />
                    )}
                    <span className="min-w-0 flex-1">
                      同步主分支最新代码（落后 {drift.behindCount} 提交）
                    </span>
                  </button>
                  <div className="my-1 h-px bg-border" role="separator" />
                </>
              )}

              <button
                type="button"
                role="menuitem"
                data-testid="scope-checkpoints"
                onClick={() => {
                  setMenuOpen(false);
                  openCheckpointsDialog();
                }}
                className={MENU_ITEM_CLASS}
              >
                <History aria-hidden="true" />
                可回退节点（<span className="font-mono tabular-nums">{checkpointCount}</span>）
              </button>
              <button
                type="button"
                role="menuitem"
                data-testid="scope-archived-manager"
                onClick={() => {
                  setMenuOpen(false);
                  setArchivedDialogOpen(true);
                }}
                className={MENU_ITEM_CLASS}
              >
                <Archive aria-hidden="true" />
                已归档管理（{archivedCount}）
              </button>
              <button
                type="button"
                role="menuitem"
                data-testid="scope-view-memory"
                onClick={() => {
                  setMenuOpen(false);
                  setView('memory');
                }}
                className={MENU_ITEM_CLASS}
              >
                <BookOpen aria-hidden="true" />
                共享记忆
              </button>
              <button
                type="button"
                role="menuitem"
                data-testid="scope-view-board"
                onClick={() => {
                  setMenuOpen(false);
                  setView('board');
                }}
                className={MENU_ITEM_CLASS}
              >
                <SquareKanban aria-hidden="true" />
                依赖看板
              </button>
              <button
                type="button"
                role="menuitem"
                data-testid="scope-view-issues"
                onClick={() => {
                  setMenuOpen(false);
                  setView('issues');
                }}
                className={MENU_ITEM_CLASS}
              >
                <GitPullRequest aria-hidden="true" />
                Issue & PR
              </button>
              <div className="my-1 h-px bg-border" role="separator" />
              <button
                type="button"
                role="menuitem"
                data-testid="scope-open-connect"
                onClick={() => {
                  setMenuOpen(false);
                  openConnectDialog();
                }}
                className={MENU_ITEM_CLASS}
              >
                <Plug aria-hidden="true" />
                本地服务连接设置
              </button>
            </div>
          )}
        </div>

        <div className="flex items-center gap-0.5">
          <ThemeToggle />
          <button
            type="button"
            onClick={() => setView(view === 'settings' ? 'fleet' : 'settings')}
            data-testid="scope-view-settings"
            aria-label="引擎与模型设置"
            title="引擎与模型设置"
            aria-pressed={view === 'settings'}
            className={cn(
              'inline-flex size-7 items-center justify-center rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              view === 'settings'
                ? 'bg-sidebar-accent text-sidebar-accent-foreground'
                : 'text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground',
            )}
          >
            <Settings2 className="size-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      <Dialog
        open={Boolean(deleteProjectTarget)}
        onOpenChange={(open) => {
          if (!open) setDeleteProjectTarget(null);
        }}
      >
        <DialogContent className="max-w-md rounded-2xl p-5" data-testid="delete-project-dialog">
          <DialogHeader>
            <DialogTitle className="text-base">
              从 Switchboard 移除项目「{deleteProjectTarget?.name}」
            </DialogTitle>
            <DialogDescription>
              仅清理平台侧管理记录与临时资源，请确认以下安全声明。
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-3">
            <p className="rounded-xl border border-border bg-muted/40 px-3 py-2.5 text-xs leading-relaxed text-foreground">
              {`仅移除 Switchboard 内的项目记录、对话与隔离临时工作区，绝对不会删除本地代码仓库目录（${deleteProjectTarget?.repoPath ?? ''}）。`}
            </p>
            <label className="flex items-start gap-2 text-xs text-foreground">
              <input
                type="checkbox"
                checked={deleteProjectMemory}
                onChange={(event) => setDeleteProjectMemory(event.target.checked)}
                data-testid="delete-project-memory-checkbox"
                className="mt-0.5 size-3.5 accent-primary"
              />
              同时删除 Switchboard 平台内保存的该项目共享记忆
            </label>
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              disabled={deleteProjectBusy}
              onClick={() => setDeleteProjectTarget(null)}
            >
              取消
            </Button>
            <Button
              variant="destructive"
              disabled={deleteProjectBusy}
              data-testid="confirm-delete-project-button"
              onClick={() => void confirmDeleteProject()}
            >
              确认移除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={Boolean(deleteRunTarget)}
        onOpenChange={(open) => {
          if (!open) setDeleteRunTarget(null);
        }}
      >
        <DialogContent className="max-w-md rounded-2xl p-5" data-testid="delete-run-dialog">
          <DialogHeader>
            <DialogTitle className="text-base">
              删除对话「{deleteRunTarget?.title}」
            </DialogTitle>
            <DialogDescription>
              删除后将从 Switchboard 列表中彻底移除，不可恢复。
            </DialogDescription>
          </DialogHeader>
          <p className="rounded-xl border border-border bg-muted/40 px-3 py-2.5 text-xs leading-relaxed text-foreground">
            仅删除 Switchboard 内的对话记录、任务卡片与隔离临时工作区，不影响本地代码仓库及其业务文件。
          </p>
          <DialogFooter>
            <Button
              variant="outline"
              disabled={deleteRunBusy}
              onClick={() => setDeleteRunTarget(null)}
            >
              取消
            </Button>
            <Button
              variant="destructive"
              disabled={deleteRunBusy}
              data-testid="confirm-delete-run-button"
              onClick={() => void confirmDeleteRun()}
            >
              确认删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ArchivedItemsDialog open={archivedDialogOpen} onOpenChange={setArchivedDialogOpen} />
    </aside>
  );
}
