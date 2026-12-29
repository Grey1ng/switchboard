import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import {
  IPC_CHANNELS,
  type DesktopAppInfo,
  type DesktopConnectionInfo,
  type DesktopPickFolderResult,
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
};

contextBridge.exposeInMainWorld('switchboardDesktop', bridge);
