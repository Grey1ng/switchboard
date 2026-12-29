import path from 'node:path';
import { Menu, Tray, nativeImage, nativeTheme } from 'electron';

export interface DesktopIconPaths {
  appIcon: string;
  appIconPng: string;
  trayDark: string;
  trayLight: string;
}

export interface ResolveDesktopIconPathsOptions {
  isPackaged: boolean;
  resourcesPath?: string;
  repoRoot?: string;
}

export function resolveDesktopIconPaths(options: ResolveDesktopIconPathsOptions): DesktopIconPaths {
  const baseDir = options.isPackaged
    ? path.join(options.resourcesPath ?? process.resourcesPath, 'icons')
    : path.join(
        options.repoRoot ?? path.resolve(process.cwd(), '..', '..'),
        'docs',
        'brand',
        'exports',
        'desktop',
      );

  return {
    appIcon: path.join(baseDir, 'switchboard.ico'),
    appIconPng: path.join(baseDir, 'switchboard-app-icon-256.png'),
    trayDark: path.join(baseDir, 'tray-dark.ico'),
    trayLight: path.join(baseDir, 'tray-light.ico'),
  };
}

export function pickTrayIconPath(icons: DesktopIconPaths, shouldUseDarkColors: boolean): string {
  // tray-dark.ico holds the light ivory mark for dark Windows taskbars;
  // tray-light.ico holds the dark graphite mark for light Windows taskbars.
  return shouldUseDarkColors ? icons.trayDark : icons.trayLight;
}

export interface CreateDesktopTrayOptions {
  icons: DesktopIconPaths;
  serverPort: number;
  onShowWindow: () => void;
  onQuit: () => void;
}

export interface DesktopTrayHandle {
  updatePort(port: number): void;
  dispose(): void;
}

export function createDesktopTray(options: CreateDesktopTrayOptions): DesktopTrayHandle {
  let currentPort = options.serverPort;

  const loadTrayImage = () =>
    nativeImage.createFromPath(pickTrayIconPath(options.icons, nativeTheme.shouldUseDarkColors));

  const tray = new Tray(loadTrayImage());
  tray.setToolTip('Switchboard · 多 Agent 协同研发平台');

  const rebuildMenu = () => {
    const contextMenu = Menu.buildFromTemplate([
      {
        label: '打开 Switchboard',
        click: () => options.onShowWindow(),
      },
      {
        label: `本地服务运行中（端口 ${currentPort}）`,
        enabled: false,
      },
      { type: 'separator' },
      {
        label: '彻底退出 Switchboard',
        click: () => options.onQuit(),
      },
    ]);
    tray.setContextMenu(contextMenu);
  };

  rebuildMenu();

  const handleShow = () => options.onShowWindow();
  tray.on('click', handleShow);
  tray.on('double-click', handleShow);

  const handleThemeUpdate = () => {
    if (!tray.isDestroyed()) {
      tray.setImage(loadTrayImage());
    }
  };
  nativeTheme.on('updated', handleThemeUpdate);

  return {
    updatePort(port: number) {
      currentPort = port;
      if (!tray.isDestroyed()) {
        rebuildMenu();
      }
    },
    dispose() {
      nativeTheme.removeListener('updated', handleThemeUpdate);
      tray.removeListener('click', handleShow);
      tray.removeListener('double-click', handleShow);
      if (!tray.isDestroyed()) {
        tray.destroy();
      }
    },
  };
}
