import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import {
  IPC_CHANNELS,
  type DesktopAppInfo,
  type DesktopConnectionInfo,
  type DesktopPickFolderResult,
  type DesktopUpdateState,
  type SwitchboardDesktopBridge,
} from '../shared/bridge-types.js';

export type { SwitchboardDesktopBridge } from '../shared/bridge-types.js';

declare global {
  interface Window {
    switchboardDesktop?: SwitchboardDesktopBridge;
  }
}

const bridge: SwitchboardDesktopBridge = {
  isDesktop: true,
  platform: process.platform,
  getConnection(): Promise<DesktopConnectionInfo> {
    return ipcRenderer.invoke(IPC_CHANNELS.GET_CONNECTION) as Promise<DesktopConnectionInfo>;
  },
  pickFolder(defaultPath?: string): Promise<DesktopPickFolderResult> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.PICK_FOLDER,
      typeof defaultPath === 'string' ? defaultPath : undefined,
    ) as Promise<DesktopPickFolderResult>;
  },
  openExternal(url: string): Promise<boolean> {
    return ipcRenderer.invoke(IPC_CHANNELS.OPEN_EXTERNAL, url) as Promise<boolean>;
  },
  getAppInfo(): Promise<DesktopAppInfo> {
    return ipcRenderer.invoke(IPC_CHANNELS.GET_APP_INFO) as Promise<DesktopAppInfo>;
  },
  windowControls: {
    minimize(): Promise<void> {
      return ipcRenderer.invoke(IPC_CHANNELS.WINDOW_MINIMIZE) as Promise<void>;
    },
    toggleMaximize(): Promise<boolean> {
      return ipcRenderer.invoke(IPC_CHANNELS.WINDOW_TOGGLE_MAXIMIZE) as Promise<boolean>;
    },
    close(): Promise<void> {
      return ipcRenderer.invoke(IPC_CHANNELS.WINDOW_CLOSE) as Promise<void>;
    },
    isMaximized(): Promise<boolean> {
      return ipcRenderer.invoke(IPC_CHANNELS.WINDOW_IS_MAXIMIZED) as Promise<boolean>;
    },
    onMaximizedChange(listener: (maximized: boolean) => void): () => void {
      const handler = (_event: IpcRendererEvent, maximized: unknown) => {
        listener(Boolean(maximized));
      };
      ipcRenderer.on(IPC_CHANNELS.WINDOW_MAXIMIZED_CHANGED, handler);
      return () => {
        ipcRenderer.removeListener(IPC_CHANNELS.WINDOW_MAXIMIZED_CHANGED, handler);
      };
    },
  },
  updater: {
    getState(): Promise<DesktopUpdateState> {
      return ipcRenderer.invoke(IPC_CHANNELS.UPDATER_GET_STATE) as Promise<DesktopUpdateState>;
    },
    check(options?: { manual?: boolean }): Promise<DesktopUpdateState> {
      return ipcRenderer.invoke(IPC_CHANNELS.UPDATER_CHECK, {
        manual: Boolean(options?.manual),
      }) as Promise<DesktopUpdateState>;
    },
    download(): Promise<DesktopUpdateState> {
      return ipcRenderer.invoke(IPC_CHANNELS.UPDATER_DOWNLOAD) as Promise<DesktopUpdateState>;
    },
    cancelDownload(): Promise<DesktopUpdateState> {
      return ipcRenderer.invoke(
        IPC_CHANNELS.UPDATER_CANCEL_DOWNLOAD,
      ) as Promise<DesktopUpdateState>;
    },
    installAndRestart(): Promise<{ ok: boolean; error?: string }> {
      return ipcRenderer.invoke(IPC_CHANNELS.UPDATER_INSTALL_AND_RESTART) as Promise<{
        ok: boolean;
        error?: string;
      }>;
    },
    skipVersion(version: string): Promise<DesktopUpdateState> {
      return ipcRenderer.invoke(
        IPC_CHANNELS.UPDATER_SKIP_VERSION,
        typeof version === 'string' ? version : '',
      ) as Promise<DesktopUpdateState>;
    },
    setAutoCheck(enabled: boolean): Promise<DesktopUpdateState> {
      return ipcRenderer.invoke(
        IPC_CHANNELS.UPDATER_SET_AUTO_CHECK,
        Boolean(enabled),
      ) as Promise<DesktopUpdateState>;
    },
    onStateChange(listener: (state: DesktopUpdateState) => void): () => void {
      const handler = (_event: IpcRendererEvent, nextState: unknown) => {
        if (nextState && typeof nextState === 'object') {
          listener(nextState as DesktopUpdateState);
        }
      };
      ipcRenderer.on(IPC_CHANNELS.UPDATER_STATE_CHANGED, handler);
      return () => {
        ipcRenderer.removeListener(IPC_CHANNELS.UPDATER_STATE_CHANGED, handler);
      };
    },
  },
};

contextBridge.exposeInMainWorld('switchboardDesktop', bridge);
