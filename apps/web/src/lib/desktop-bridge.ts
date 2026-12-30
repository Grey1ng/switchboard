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
  updater?: DesktopUpdaterBridge;
}

declare global {
  interface Window {
    switchboardDesktop?: SwitchboardDesktopBridge;
  }
}

export function getDesktopBridge(): SwitchboardDesktopBridge | undefined {
  if (typeof window !== 'undefined' && window.switchboardDesktop?.isDesktop === true) {
    return window.switchboardDesktop;
  }
  return undefined;
}

export function isDesktopApp(): boolean {
  return getDesktopBridge() !== undefined;
}
