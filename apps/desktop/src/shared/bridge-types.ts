export interface DesktopConnectionInfo {
  serverUrl: string;
  token: string;
}

export interface DesktopPickFolderResult {
  cancelled: boolean;
  path?: string;
}

export interface DesktopAppInfo {
  version: string;
  platform: string;
  serverPort: number;
  isPackaged: boolean;
}

export type DesktopInstallKind = 'nsis' | 'portable' | 'dev';

export type DesktopUpdateStatus =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'installing'
  | 'error';

export interface DesktopUpdateState {
  status: DesktopUpdateStatus;
  currentVersion: string;
  installKind: DesktopInstallKind;
  autoCheckEnabled: boolean;
  skippedVersion?: string;
  latestVersion?: string;
  releaseUrl?: string;
  releaseNotes?: string;
  assetName?: string;
  assetSizeBytes?: number;
  downloadedBytes?: number;
  percent?: number;
  downloadedFilePath?: string;
  errorMessage?: string;
  checkedAt?: string;
}

export interface DesktopUpdaterBridge {
  getState(): Promise<DesktopUpdateState>;
  check(options?: { manual?: boolean }): Promise<DesktopUpdateState>;
  download(): Promise<DesktopUpdateState>;
  cancelDownload(): Promise<DesktopUpdateState>;
  installAndRestart(): Promise<{ ok: boolean; error?: string }>;
  skipVersion(version: string): Promise<DesktopUpdateState>;
  setAutoCheck(enabled: boolean): Promise<DesktopUpdateState>;
  onStateChange(listener: (state: DesktopUpdateState) => void): () => void;
}

export interface SwitchboardDesktopBridge {
  readonly isDesktop: true;
  readonly platform: string;
  getConnection(): Promise<DesktopConnectionInfo>;
  pickFolder(defaultPath?: string): Promise<DesktopPickFolderResult>;
  openExternal(url: string): Promise<boolean>;
  getAppInfo(): Promise<DesktopAppInfo>;
  windowControls: {
    minimize(): Promise<void>;
    toggleMaximize(): Promise<boolean>;
    close(): Promise<void>;
    isMaximized(): Promise<boolean>;
    onMaximizedChange(listener: (maximized: boolean) => void): () => void;
  };
  updater: DesktopUpdaterBridge;
}

export const IPC_CHANNELS = {
  GET_CONNECTION: 'switchboard:get-connection',
  PICK_FOLDER: 'switchboard:pick-folder',
  OPEN_EXTERNAL: 'switchboard:open-external',
  GET_APP_INFO: 'switchboard:get-app-info',
  WINDOW_MINIMIZE: 'switchboard:window-minimize',
  WINDOW_TOGGLE_MAXIMIZE: 'switchboard:window-toggle-maximize',
  WINDOW_CLOSE: 'switchboard:window-close',
  WINDOW_IS_MAXIMIZED: 'switchboard:window-is-maximized',
  WINDOW_MAXIMIZED_CHANGED: 'switchboard:window-maximized-changed',
  UPDATER_GET_STATE: 'switchboard:updater-get-state',
  UPDATER_CHECK: 'switchboard:updater-check',
  UPDATER_DOWNLOAD: 'switchboard:updater-download',
  UPDATER_CANCEL_DOWNLOAD: 'switchboard:updater-cancel-download',
  UPDATER_INSTALL_AND_RESTART: 'switchboard:updater-install-and-restart',
  UPDATER_SKIP_VERSION: 'switchboard:updater-skip-version',
  UPDATER_SET_AUTO_CHECK: 'switchboard:updater-set-auto-check',
  UPDATER_STATE_CHANGED: 'switchboard:updater-state-changed',
} as const;
