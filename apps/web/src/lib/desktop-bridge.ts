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
