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
} as const;
