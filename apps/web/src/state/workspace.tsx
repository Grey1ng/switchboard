import * as React from 'react';
import type { ClientCommand } from '@switchboard/contracts';
import type {
  CommandResult,
  ConnectionConfig,
  RuntimeState,
  SwitchboardClientRuntime,
} from '@switchboard/client-runtime';

export type WorkspaceView = 'fleet' | 'board' | 'memory' | 'issues' | 'settings';
export type ProgressDetailTab = 'progress' | 'diff' | 'terminal';

export interface CoordinatorMessage {
  id: string;
  role: 'user' | 'system';
  content: string;
  createdAt: string;
}

export interface ToastMessage {
  id: string;
  kind: 'success' | 'error' | 'info';
  message: string;
}

export interface TerminalOpenSignal {
  nonce: number;
  scope: 'worktree' | 'project';
  projectId?: string;
  taskId?: string;
}

export interface NewProjectDraft {
  repoPath: string;
  name: string;
  baseBranch: string;
  strategyId: string;
  returnToNewProject: boolean;
}

export interface WorkspaceContextValue {
  runtime: SwitchboardClientRuntime;
  state: RuntimeState;
  connection: ConnectionConfig;
  connect: (connection: ConnectionConfig) => void;
  openConnectDialog: () => void;
  selectedProjectId: string | null;
  selectedRunId: string | null;
  selectedTaskId: string | null;
  setSelectedProjectId: (id: string | null) => void;
  setSelectedRunId: (id: string | null) => void;
  setSelectedTaskId: (id: string | null) => void;
  focusTask: (taskId: string, runId?: string) => void;
  view: WorkspaceView;
  setView: (view: WorkspaceView) => void;
  sidebarCollapsed: boolean;
  setSidebarCollapsed: (collapsed: boolean) => void;
  progressDrawerOpen: boolean;
  setProgressDrawerOpen: (open: boolean) => void;
  progressDetailTab: ProgressDetailTab;
  setProgressDetailTab: (tab: ProgressDetailTab) => void;
  inspectedTaskId: string | null;
  setInspectedTaskId: (id: string | null) => void;
  terminalOpenSignal: TerminalOpenSignal | null;
  openTerminal: (options?: { scope?: 'worktree' | 'project'; taskId?: string }) => void;
  openNewProjectDialog: () => void;
  newProjectDraft: NewProjectDraft | null;
  setNewProjectDraft: (draft: NewProjectDraft | null) => void;
  clearNewProjectDraft: () => void;
  settingsFocusStrategyId: string | null;
  clearSettingsFocusStrategyId: () => void;
  openStrategyInSettings: (
    strategyId: string,
    options?: { fromNewProjectDraft?: NewProjectDraft },
  ) => void;
  returnToNewProjectFromSettings: () => void;
  projectConfigProjectId: string | null;
  openProjectConfigDialog: (projectId: string) => void;
  closeProjectConfigDialog: () => void;
  openNewRunDialog: (projectId?: string) => void;
  openCheckpointsDialog: () => void;
  notify: (kind: ToastMessage['kind'], message: string) => void;
  sendCommand: (
    command: ClientCommand,
    options?: { successMessage?: string; errorPrefix?: string },
  ) => Promise<CommandResult>;
  coordinatorMessages: Record<string, CoordinatorMessage[]>;
  sendCoordinatorPrompt: (runId: string, prompt: string) => Promise<boolean>;
}

export const WorkspaceContext = React.createContext<WorkspaceContextValue | null>(null);

export function useWorkspace(): WorkspaceContextValue {
  const context = React.useContext(WorkspaceContext);
  if (!context) {
    throw new Error('useWorkspace 必须在 WorkspaceContext 内使用');
  }
  return context;
}
