import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BrowserWindow,
  app,
  dialog,
  ipcMain,
  nativeTheme,
  screen,
  shell,
} from 'electron';
import {
  IPC_CHANNELS,
  type DesktopAppInfo,
  type DesktopConnectionInfo,
  type DesktopPickFolderResult,
} from '../shared/bridge-types.js';
import {
  EmbeddedServerHost,
  resolveServerPaths,
  type ServerReadyPayload,
} from './server-host.js';
import { createDesktopTray, resolveDesktopIconPaths, type DesktopTrayHandle } from './tray.js';
import {
  DEFAULT_WINDOW_CONSTRAINTS,
  createDebouncedWindowStateSaver,
  getDefaultWindowStatePath,
  loadWindowState,
  type DebouncedWindowStateSaver,
  type DesktopWindowState,
} from './window-state.js';

const APP_USER_MODEL_ID = 'com.switchboard.desktop';
const ALMA_DARK_BG = '#1a1a1e';
const ALMA_LIGHT_BG = '#f4f4f6';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Compiled file lives at apps/desktop/dist/main/index.js -> repo root is 4 levels up.
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const PRELOAD_PATH = path.resolve(__dirname, '..', 'preload', 'index.cjs');

let mainWindow: BrowserWindow | null = null;
let serverHost: EmbeddedServerHost | null = null;
let trayHandle: DesktopTrayHandle | null = null;
let windowStateSaver: DebouncedWindowStateSaver | null = null;
let readyInfo: ServerReadyPayload | null = null;
let isQuitting = false;
let cleanupDone = false;

function isAllowedExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function getAlmaBackgroundColor(): string {
  return nativeTheme.shouldUseDarkColors ? ALMA_DARK_BG : ALMA_LIGHT_BG;
}

function buildLaunchUrl(targetOrigin: string, info: ServerReadyPayload): string {
  const url = new URL(targetOrigin);
  url.searchParams.set('serverUrl', info.baseUrl);
  url.searchParams.set('token', info.token);
  return url.toString();
}

function sanitizeUrlForReport(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.searchParams.delete('token');
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

function showAndFocusMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return;
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
}

function registerIpcHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.GET_CONNECTION, (): DesktopConnectionInfo => {
    if (!readyInfo) {
      throw new Error('Switchboard 本地服务尚未就绪');
    }
    return {
      serverUrl: readyInfo.baseUrl,
      token: readyInfo.token,
    };
  });

  ipcMain.handle(
    IPC_CHANNELS.PICK_FOLDER,
    async (_event, defaultPath?: unknown): Promise<DesktopPickFolderResult> => {
      const dialogOptions: Electron.OpenDialogOptions = {
        title: '选择项目文件夹',
        properties: ['openDirectory', 'createDirectory'],
        ...(typeof defaultPath === 'string' && defaultPath.trim().length > 0
          ? { defaultPath: defaultPath.trim() }
          : {}),
      };
      const result = mainWindow
        ? await dialog.showOpenDialog(mainWindow, dialogOptions)
        : await dialog.showOpenDialog(dialogOptions);
      if (result.canceled || result.filePaths.length === 0) {
        return { cancelled: true };
      }
      return { cancelled: false, path: result.filePaths[0] };
    },
  );

  ipcMain.handle(IPC_CHANNELS.OPEN_EXTERNAL, async (_event, rawUrl: unknown): Promise<boolean> => {
    if (typeof rawUrl !== 'string' || !isAllowedExternalUrl(rawUrl)) {
      return false;
    }
    await shell.openExternal(rawUrl);
    return true;
  });

  ipcMain.handle(IPC_CHANNELS.GET_APP_INFO, (): DesktopAppInfo => {
    return {
      version: app.getVersion(),
      platform: process.platform,
      serverPort: readyInfo?.port ?? 0,
      isPackaged: app.isPackaged,
    };
  });

  ipcMain.handle(IPC_CHANNELS.WINDOW_MINIMIZE, () => {
    mainWindow?.minimize();
  });

  ipcMain.handle(IPC_CHANNELS.WINDOW_TOGGLE_MAXIMIZE, (): boolean => {
    if (!mainWindow) return false;
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
      return false;
    }
    mainWindow.maximize();
    return true;
  });

  ipcMain.handle(IPC_CHANNELS.WINDOW_CLOSE, () => {
    mainWindow?.close();
  });

  ipcMain.handle(IPC_CHANNELS.WINDOW_IS_MAXIMIZED, (): boolean => {
    return mainWindow?.isMaximized() ?? false;
  });
}

async function writeSmokeReport(smokeFile: string, report: Record<string, unknown>): Promise<void> {
  await fs.mkdir(path.dirname(smokeFile), { recursive: true });
  await fs.writeFile(smokeFile, JSON.stringify(report, null, 2), 'utf8');
}

async function bootstrap(): Promise<void> {
  const smokeFile = process.env.SWITCHBOARD_DESKTOP_SMOKE_FILE?.trim() || undefined;
  const preferredPort = process.env.SWITCHBOARD_PORT ? Number(process.env.SWITCHBOARD_PORT) : 4310;
  const paths = resolveServerPaths({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    repoRoot: REPO_ROOT,
  });
  const icons = resolveDesktopIconPaths({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    repoRoot: REPO_ROOT,
  });

  serverHost = new EmbeddedServerHost({
    nodeBin: paths.nodeBin,
    serverEntry: paths.serverEntry,
    webDistDir: paths.webDistDir,
    preferredPort: Number.isFinite(preferredPort) && preferredPort >= 0 ? preferredPort : 4310,
    extraEnv: {
      ...(process.env.SWITCHBOARD_DB_PATH
        ? { SWITCHBOARD_DB_PATH: process.env.SWITCHBOARD_DB_PATH }
        : {}),
    },
  });

  try {
    readyInfo = await serverHost.start();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (smokeFile) {
      await writeSmokeReport(smokeFile, {
        ok: false,
        stage: 'server-start',
        error: message,
        isPackaged: app.isPackaged,
        pid: process.pid,
      }).catch(() => undefined);
      app.exit(1);
      return;
    }
    dialog.showErrorBox('Switchboard 启动失败', message);
    app.exit(1);
    return;
  }

  registerIpcHandlers();

  const windowStatePath =
    process.env.SWITCHBOARD_DESKTOP_WINDOW_STATE_PATH?.trim() || getDefaultWindowStatePath();
  const displayAreas = screen.getAllDisplays().map((d) => d.workArea);
  const initialState = loadWindowState(windowStatePath, displayAreas, DEFAULT_WINDOW_CONSTRAINTS);
  let lastNormalBounds: Pick<DesktopWindowState, 'width' | 'height' | 'x' | 'y'> = {
    width: initialState.width,
    height: initialState.height,
    ...(initialState.x !== undefined ? { x: initialState.x } : {}),
    ...(initialState.y !== undefined ? { y: initialState.y } : {}),
  };
  windowStateSaver = createDebouncedWindowStateSaver(windowStatePath, 300);

  const win = new BrowserWindow({
    width: initialState.width,
    height: initialState.height,
    ...(initialState.x !== undefined ? { x: initialState.x } : {}),
    ...(initialState.y !== undefined ? { y: initialState.y } : {}),
    minWidth: DEFAULT_WINDOW_CONSTRAINTS.minWidth,
    minHeight: DEFAULT_WINDOW_CONSTRAINTS.minHeight,
    frame: false,
    show: false,
    title: 'Switchboard',
    backgroundColor: getAlmaBackgroundColor(),
    icon: icons.appIcon,
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  mainWindow = win;
  win.setMenuBarVisibility(false);
  win.removeMenu();

  const persistWindowState = () => {
    if (win.isDestroyed() || win.isMinimized()) return;
    const isMaximized = win.isMaximized();
    if (!isMaximized) {
      const bounds = win.getBounds();
      lastNormalBounds = {
        width: bounds.width,
        height: bounds.height,
        x: bounds.x,
        y: bounds.y,
      };
    }
    windowStateSaver?.schedule({
      ...lastNormalBounds,
      isMaximized,
    });
  };

  win.on('resize', persistWindowState);
  win.on('move', persistWindowState);
  win.on('maximize', () => {
    persistWindowState();
    win.webContents.send(IPC_CHANNELS.WINDOW_MAXIMIZED_CHANGED, true);
  });
  win.on('unmaximize', () => {
    persistWindowState();
    win.webContents.send(IPC_CHANNELS.WINDOW_MAXIMIZED_CHANGED, false);
  });

  const handleThemeUpdated = () => {
    if (!win.isDestroyed()) {
      win.setBackgroundColor(getAlmaBackgroundColor());
    }
  };
  nativeTheme.on('updated', handleThemeUpdated);

  win.once('ready-to-show', () => {
    if (initialState.isMaximized) {
      win.maximize();
    }
    win.show();
  });

  win.on('close', (event) => {
    windowStateSaver?.flush();
    if (!isQuitting) {
      event.preventDefault();
      win.hide();
    }
  });

  win.on('closed', () => {
    nativeTheme.removeListener('updated', handleThemeUpdated);
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  const devUrl = !app.isPackaged ? process.env.SWITCHBOARD_DESKTOP_DEV_URL?.trim() : undefined;
  const targetOrigin = devUrl || readyInfo.baseUrl;
  const allowedAppOrigin = new URL(targetOrigin).origin;

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, navUrl) => {
    try {
      const parsed = new URL(navUrl);
      if (parsed.origin === allowedAppOrigin) {
        return;
      }
      event.preventDefault();
      if (isAllowedExternalUrl(navUrl)) {
        void shell.openExternal(navUrl);
      }
    } catch {
      event.preventDefault();
    }
  });

  trayHandle = createDesktopTray({
    icons,
    serverPort: readyInfo.port,
    onShowWindow: showAndFocusMainWindow,
    onQuit: () => {
      isQuitting = true;
      app.quit();
    },
  });

  const launchUrl = buildLaunchUrl(targetOrigin, readyInfo);
  await win.loadURL(launchUrl);

  if (smokeFile) {
    try {
      const healthRes = await fetch(`${readyInfo.baseUrl}/api/health`, {
        headers: {
          Authorization: `Bearer ${readyInfo.token}`,
          Origin: readyInfo.baseUrl,
        },
      });
      if (!healthRes.ok) {
        throw new Error(`Health check failed with HTTP ${healthRes.status}`);
      }
      const healthJson = (await healthRes.json()) as { ok?: boolean };
      if (!healthJson.ok) {
        throw new Error('Health check payload returned ok !== true');
      }
      const rendererCheck = (await win.webContents.executeJavaScript(
        `(() => ({ title: document.title, isDesktop: Boolean(window.switchboardDesktop && window.switchboardDesktop.isDesktop), hasRoot: Boolean(document.getElementById('root')) }))()`,
      )) as { title: string; isDesktop: boolean; hasRoot: boolean };

      await writeSmokeReport(smokeFile, {
        ok: true,
        serverPort: readyInfo.port,
        url: sanitizeUrlForReport(win.webContents.getURL()),
        title: rendererCheck.title,
        isDesktopBridgeReady: rendererCheck.isDesktop,
        hasRootElement: rendererCheck.hasRoot,
        isPackaged: app.isPackaged,
        pid: process.pid,
        serverPid: serverHost.getPid() ?? null,
      });
      isQuitting = true;
      app.quit();
    } catch (err) {
      await writeSmokeReport(smokeFile, {
        ok: false,
        stage: 'smoke-verify',
        error: err instanceof Error ? err.message : String(err),
        isPackaged: app.isPackaged,
        pid: process.pid,
      }).catch(() => undefined);
      isQuitting = true;
      app.quit();
    }
  }
}

app.setAppUserModelId(APP_USER_MODEL_ID);

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showAndFocusMainWindow();
  });

  app.on('window-all-closed', () => {
    // Keep running in tray unless explicit quit was requested.
    if (isQuitting) {
      app.quit();
    }
  });

  app.on('before-quit', (event) => {
    isQuitting = true;
    if (!cleanupDone) {
      event.preventDefault();
      void (async () => {
        try {
          trayHandle?.dispose();
          trayHandle = null;
          windowStateSaver?.flush();
          await serverHost?.stop();
        } finally {
          cleanupDone = true;
          app.quit();
        }
      })();
    }
  });

  void app.whenReady().then(() => bootstrap());
}
