import * as React from 'react';
import { CheckCircle2, Info, TriangleAlert } from 'lucide-react';
import {
  SwitchboardClientRuntime,
  normalizeServerUrl,
  type ClientRuntimeOptions,
  type CommandResult,
  type ConnectionConfig,
} from '@switchboard/client-runtime';
import type { ClientCommand } from '@switchboard/contracts';
import { ScopeBar } from '@/components/ScopeBar';
import { FleetTree } from '@/components/FleetTree';
import { SimpleWorkbench } from '@/components/SimpleWorkbench';
import { ConnectDialog } from '@/components/ConnectDialog';
import { NewProjectDialog } from '@/components/NewProjectDialog';
import { ProjectConfigDialog } from '@/components/ProjectConfigDialog';
import { NewRunDialog } from '@/components/NewRunDialog';
import { CheckpointsDialog } from '@/components/CheckpointsDialog';
import { DependencyBoardView } from '@/components/views/DependencyBoardView';
import { MemoryView } from '@/components/views/MemoryView';
import { IssuePrView } from '@/components/views/IssuePrView';
import { CliSettingsView } from '@/components/views/CliSettingsView';
import {
  resolveInitialConnection,
  saveConnection,
  stripAuthParamsFromUrl,
} from '@/lib/connection';
import { getDesktopBridge } from '@/lib/desktop-bridge';
import { listProjects, listRuns } from '@/lib/selectors';
import { useRuntimeState } from '@/lib/use-runtime';
import {
  WorkspaceContext,
  type CoordinatorMessage,
  type NewProjectDraft,
  type ProgressDetailTab,
  type TerminalOpenSignal,
  type ToastMessage,
  type WorkspaceContextValue,
  type WorkspaceView,
} from '@/state/workspace';
import { cn } from '@/lib/utils';

export function App() {
  const [connection, setConnection] = React.useState<ConnectionConfig>(() => resolveInitialConnection());
  const runtime = React.useMemo(() => {
    const options: ClientRuntimeOptions = {
      serverUrl: connection.serverUrl,
      token: connection.token,
    };
    return new SwitchboardClientRuntime(options);
  }, [connection]);
  const state = useRuntimeState(runtime);

  React.useEffect(() => {
    runtime.start();
    return () => runtime.dispose();
  }, [runtime]);

  const [selectedProjectId, setSelectedProjectId] = React.useState<string | null>(null);
  const [selectedRunId, setSelectedRunId] = React.useState<string | null>(null);
  const [selectedTaskId, setSelectedTaskId] = React.useState<string | null>(null);
  const [view, setView] = React.useState<WorkspaceView>('fleet');
  const [sidebarCollapsed, setSidebarCollapsed] = React.useState(false);
  const [terminalOpenSignal, setTerminalOpenSignal] = React.useState<TerminalOpenSignal | null>(null);
  const [progressDrawerOpen, setProgressDrawerOpen] = React.useState(false);
  const [progressDetailTab, setProgressDetailTab] = React.useState<ProgressDetailTab>('progress');
  const [inspectedTaskId, setInspectedTaskId] = React.useState<string | null>(null);

  const [connectDialogOpen, setConnectDialogOpen] = React.useState(
    () => !getDesktopBridge() && !connection.token,
  );
  const [desktopBridgeReady, setDesktopBridgeReady] = React.useState(() => !getDesktopBridge());
  const [newProjectDialogOpen, setNewProjectDialogOpen] = React.useState(false);
  const [newProjectDraft, setNewProjectDraftState] = React.useState<NewProjectDraft | null>(null);
  const [settingsFocusStrategyId, setSettingsFocusStrategyId] = React.useState<string | null>(null);
  const [projectConfigProjectId, setProjectConfigProjectId] = React.useState<string | null>(null);
  const [newRunDialogOpen, setNewRunDialogOpen] = React.useState(false);
  const [checkpointsDialogOpen, setCheckpointsDialogOpen] = React.useState(false);
  const hasConnectedRef = React.useRef(false);
  const [toasts, setToasts] = React.useState<ToastMessage[]>([]);
  const [coordinatorMessages, setCoordinatorMessages] = React.useState<
    Record<string, CoordinatorMessage[]>
  >({});

  const notify = React.useCallback((kind: ToastMessage['kind'], message: string) => {
    const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setToasts((previous) => [...previous.slice(-3), { id, kind, message }]);
    window.setTimeout(() => {
      setToasts((previous) => previous.filter((toast) => toast.id !== id));
    }, 4200);
  }, []);

  React.useEffect(() => {
    stripAuthParamsFromUrl();
    const desktop = getDesktopBridge();
    if (!desktop) return;
    let cancelled = false;
    void desktop
      .getConnection()
      .then((info) => {
        if (cancelled || !info?.serverUrl || !info?.token) return;
        const next = { serverUrl: normalizeServerUrl(info.serverUrl), token: info.token };
        saveConnection(next);
        setConnection((previous) =>
          previous.serverUrl === next.serverUrl && previous.token === next.token ? previous : next,
        );
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setDesktopBridgeReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // 连接状态驱动连接面板自动弹出
  React.useEffect(() => {
    if (state.status === 'connected') {
      hasConnectedRef.current = true;
      setConnectDialogOpen(false);
      return;
    }
    if (!desktopBridgeReady) return;
    if (!connection.token) {
      setConnectDialogOpen(true);
      return;
    }
    if (!hasConnectedRef.current && state.lastError) {
      setConnectDialogOpen(true);
    }
  }, [state.status, state.lastError, connection.token, desktopBridgeReady]);

  // 选中项目/ Run / 任务卡自动校正（跳过已归档项，归档/删除后自动切到下一个未归档对象或空态）
  React.useEffect(() => {
    const projects = listProjects(state.snapshot);
    if (!selectedProjectId || !projects.some((project) => project.id === selectedProjectId)) {
      setSelectedProjectId(projects[0]?.id ?? null);
    }
  }, [state.snapshot, state.snapshot.projects, selectedProjectId]);

  React.useEffect(() => {
    const runs = listRuns(state.snapshot, selectedProjectId);
    const current = selectedRunId ? runs.find((run) => run.id === selectedRunId) : undefined;
    if (!current) {
      setSelectedRunId(runs[0]?.id ?? null);
    }
  }, [selectedProjectId, selectedRunId, state.snapshot, state.snapshot.runs]);

  React.useEffect(() => {
    const current = selectedTaskId ? state.snapshot.tasks[selectedTaskId] : undefined;
    if (current && current.runId === selectedRunId) return;
    const tasks = selectedRunId
      ? Object.values(state.snapshot.tasks).filter((task) => task.runId === selectedRunId)
      : [];
    const preferred =
      tasks.find((task) => task.status === 'AWAITING_APPROVAL') ??
      tasks.find((task) => task.status === 'RUNNING') ??
      tasks.find((task) => task.status !== 'DRAFT' && task.status !== 'CANCELLED') ??
      tasks[0];
    setSelectedTaskId(preferred?.id ?? null);
  }, [selectedRunId, selectedTaskId, state.snapshot.tasks]);

  // 单卡详情归属的对话被切走后自动回到进度清单模式
  React.useEffect(() => {
    if (!inspectedTaskId) return;
    const task = state.snapshot.tasks[inspectedTaskId];
    if (!task || task.runId !== selectedRunId) {
      setInspectedTaskId(null);
      setProgressDetailTab('progress');
    }
  }, [inspectedTaskId, selectedRunId, state.snapshot.tasks]);

  const focusTask = React.useCallback(
    (taskId: string, runId?: string) => {
      const task = state.snapshot.tasks[taskId];
      if (task) {
        setSelectedProjectId(task.projectId);
        setSelectedRunId(task.runId);
        setSelectedTaskId(taskId);
        setInspectedTaskId(taskId);
      } else if (runId) {
        const run = state.snapshot.runs[runId];
        if (run) setSelectedProjectId(run.projectId);
        setSelectedRunId(runId);
        setInspectedTaskId(null);
      }
      setProgressDetailTab('progress');
      setProgressDrawerOpen(true);
      setView('fleet');
    },
    [state.snapshot.tasks, state.snapshot.runs],
  );

  const connect = React.useCallback((next: ConnectionConfig) => {
    saveConnection(next);
    hasConnectedRef.current = false;
    setConnection({ serverUrl: next.serverUrl, token: next.token });
  }, []);

  const openConnectDialog = React.useCallback(() => setConnectDialogOpen(true), []);
  const openNewProjectDialog = React.useCallback(() => {
    setNewProjectDraftState(null);
    setNewProjectDialogOpen(true);
  }, []);
  const handleNewProjectDialogOpenChange = React.useCallback((next: boolean) => {
    setNewProjectDialogOpen(next);
    if (!next) setNewProjectDraftState(null);
  }, []);
  const setNewProjectDraft = React.useCallback((draft: NewProjectDraft | null) => {
    setNewProjectDraftState(draft);
  }, []);
  const clearNewProjectDraft = React.useCallback(() => {
    setNewProjectDraftState(null);
  }, []);
  const clearSettingsFocusStrategyId = React.useCallback(() => {
    setSettingsFocusStrategyId(null);
  }, []);
  const openStrategyInSettings = React.useCallback(
    (strategyId: string, options?: { fromNewProjectDraft?: NewProjectDraft }) => {
      if (options?.fromNewProjectDraft) {
        setNewProjectDraftState({
          ...options.fromNewProjectDraft,
          returnToNewProject: true,
        });
      }
      setSettingsFocusStrategyId(strategyId || null);
      setNewProjectDialogOpen(false);
      setProjectConfigProjectId(null);
      setView('settings');
    },
    [],
  );
  const returnToNewProjectFromSettings = React.useCallback(() => {
    setNewProjectDraftState((previous) =>
      previous ? { ...previous, returnToNewProject: false } : previous,
    );
    setView('fleet');
    setNewProjectDialogOpen(true);
  }, []);
  const openProjectConfigDialog = React.useCallback((projectId: string) => {
    setProjectConfigProjectId(projectId);
  }, []);
  const closeProjectConfigDialog = React.useCallback(() => {
    setProjectConfigProjectId(null);
  }, []);
  const openNewRunDialog = React.useCallback((projectId?: string) => {
    if (projectId) setSelectedProjectId(projectId);
    setNewRunDialogOpen(true);
  }, []);
  const openCheckpointsDialog = React.useCallback(() => setCheckpointsDialogOpen(true), []);

  const openTerminal = React.useCallback(
    (options?: { scope?: 'worktree' | 'project'; taskId?: string }) => {
      const taskId = options?.taskId ?? selectedTaskId ?? undefined;
      const task = taskId ? state.snapshot.tasks[taskId] : undefined;
      if (task) {
        setSelectedProjectId(task.projectId);
        setSelectedRunId(task.runId);
        setSelectedTaskId(task.id);
      }
      const scope =
        options?.scope ??
        (task?.worktreePath ? 'worktree' : 'project');
      setView('fleet');
      setProgressDrawerOpen(true);
      setInspectedTaskId(task?.id ?? selectedTaskId ?? null);
      setProgressDetailTab('terminal');
      setTerminalOpenSignal({
        nonce: Date.now() + Math.random(),
        scope,
        ...(task ? { projectId: task.projectId, taskId: task.id } : {}),
      });
    },
    [selectedTaskId, state.snapshot.tasks],
  );

  const sendCommand = React.useCallback(
    async (
      command: ClientCommand,
      options?: { successMessage?: string; errorPrefix?: string },
    ): Promise<CommandResult> => {
      const result = await runtime.sendCommand(command);
      if (result.ok) {
        if (options?.successMessage) notify('success', options.successMessage);
      } else {
        notify('error', `${options?.errorPrefix ?? '命令执行失败'}：${result.error ?? '未知错误'}`);
      }
      return result;
    },
    [runtime, notify],
  );

  const sendCoordinatorPrompt = React.useCallback(
    async (runId: string, prompt: string): Promise<boolean> => {
      try {
        const response = await runtime.sendCoordinatorPrompt(runId, prompt);
        notify('success', `总控本轮已完成（${response.stopReason}）`);
        return true;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const systemMessage: CoordinatorMessage = {
          id: `system-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          role: 'system',
          content: `总控调用失败：${message}`,
          createdAt: new Date().toISOString(),
        };
        setCoordinatorMessages((previous) => ({
          ...previous,
          [runId]: [...(previous[runId] ?? []), systemMessage],
        }));
        notify('error', `总控调用失败：${message}`);
        return false;
      }
    },
    [runtime, notify],
  );

  const contextValue = React.useMemo<WorkspaceContextValue>(
    () => ({
      runtime,
      state,
      connection,
      connect,
      openConnectDialog,
      selectedProjectId,
      selectedRunId,
      selectedTaskId,
      setSelectedProjectId,
      setSelectedRunId,
      setSelectedTaskId,
      focusTask,
      view,
      setView,
      sidebarCollapsed,
      setSidebarCollapsed,
      progressDrawerOpen,
      setProgressDrawerOpen,
      progressDetailTab,
      setProgressDetailTab,
      inspectedTaskId,
      setInspectedTaskId,
      terminalOpenSignal,
      openTerminal,
      openNewProjectDialog,
      newProjectDraft,
      setNewProjectDraft,
      clearNewProjectDraft,
      settingsFocusStrategyId,
      clearSettingsFocusStrategyId,
      openStrategyInSettings,
      returnToNewProjectFromSettings,
      projectConfigProjectId,
      openProjectConfigDialog,
      closeProjectConfigDialog,
      openNewRunDialog,
      openCheckpointsDialog,
      notify,
      sendCommand,
      coordinatorMessages,
      sendCoordinatorPrompt,
    }),
    [
      runtime,
      state,
      connection,
      connect,
      openConnectDialog,
      selectedProjectId,
      selectedRunId,
      selectedTaskId,
      focusTask,
      view,
      sidebarCollapsed,
      progressDrawerOpen,
      progressDetailTab,
      inspectedTaskId,
      terminalOpenSignal,
      openTerminal,
      openNewProjectDialog,
      newProjectDraft,
      setNewProjectDraft,
      clearNewProjectDraft,
      settingsFocusStrategyId,
      clearSettingsFocusStrategyId,
      openStrategyInSettings,
      returnToNewProjectFromSettings,
      projectConfigProjectId,
      openProjectConfigDialog,
      closeProjectConfigDialog,
      openNewRunDialog,
      openCheckpointsDialog,
      notify,
      sendCommand,
      coordinatorMessages,
      sendCoordinatorPrompt,
    ],
  );

  return (
    <WorkspaceContext.Provider value={contextValue}>
      <div className="flex h-full min-h-0 overflow-hidden bg-background text-foreground">
        {!sidebarCollapsed && <FleetTree />}
        <div className="flex min-w-0 flex-1 flex-col bg-canvas">
          <ScopeBar />
          <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            {view === 'fleet' && <SimpleWorkbench />}
            {view === 'board' && <DependencyBoardView />}
            {view === 'memory' && <MemoryView />}
            {view === 'issues' && <IssuePrView />}
            {view === 'settings' && <CliSettingsView />}
          </main>
        </div>

        <ConnectDialog open={connectDialogOpen} onOpenChange={setConnectDialogOpen} />
        <NewProjectDialog open={newProjectDialogOpen} onOpenChange={handleNewProjectDialogOpenChange} />
        <ProjectConfigDialog
          open={projectConfigProjectId !== null}
          projectId={projectConfigProjectId}
          onOpenChange={(next) => {
            if (!next) setProjectConfigProjectId(null);
          }}
        />
        <NewRunDialog open={newRunDialogOpen} onOpenChange={setNewRunDialogOpen} />
        <CheckpointsDialog open={checkpointsDialogOpen} onOpenChange={setCheckpointsDialogOpen} />

        <div
          className="pointer-events-none fixed right-4 bottom-4 z-[70] flex w-80 flex-col gap-2"
          aria-live="polite"
        >
          {toasts.map((toast) => (
            <div
              key={toast.id}
              role="status"
              className={cn(
                'pointer-events-auto flex items-start gap-2 rounded-xl border bg-popover px-3 py-2 text-xs text-foreground shadow-lg',
                toast.kind === 'success' && 'border-success/40',
                toast.kind === 'error' && 'border-destructive/40',
                toast.kind === 'info' && 'border-border',
              )}
            >
              <span
                className={cn(
                  'mt-0.5 shrink-0 [&_svg]:size-3.5',
                  toast.kind === 'success'
                    ? 'text-success'
                    : toast.kind === 'error'
                      ? 'text-destructive'
                      : 'text-accent-text',
                )}
                aria-hidden="true"
              >
                {toast.kind === 'success' ? (
                  <CheckCircle2 />
                ) : toast.kind === 'error' ? (
                  <TriangleAlert />
                ) : (
                  <Info />
                )}
              </span>
              <span className="min-w-0 flex-1 break-words">{toast.message}</span>
            </div>
          ))}
        </div>
      </div>
    </WorkspaceContext.Provider>
  );
}
