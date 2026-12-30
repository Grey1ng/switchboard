// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SwitchboardClientRuntime } from '@switchboard/client-runtime';
import { DesktopUpdateCard } from '@/components/DesktopUpdateCard';
import { FleetTree } from '@/components/FleetTree';
import { CliSettingsView } from '@/components/views/CliSettingsView';
import type {
  DesktopUpdateState,
  DesktopUpdaterBridge,
  SwitchboardDesktopBridge,
} from '@/lib/desktop-bridge';
import {
  makeProject,
  makeProviderCatalog,
  makeRun,
  makeRuntimeState,
  makeSnapshot,
  makeTask,
  renderWithWorkspace,
  TEST_TIME,
} from '@/test-utils';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function createMockUpdater(initial: DesktopUpdateState) {
  let current: DesktopUpdateState = { ...initial };
  const listeners = new Set<(state: DesktopUpdateState) => void>();

  const emit = (next: DesktopUpdateState) => {
    current = { ...next };
    for (const listener of listeners) {
      listener({ ...current });
    }
  };

  const updater: DesktopUpdaterBridge = {
    getState: vi.fn(async () => ({ ...current })),
    check: vi.fn(async () => ({ ...current })),
    download: vi.fn(async () => ({ ...current })),
    cancelDownload: vi.fn(async () => ({ ...current })),
    installAndRestart: vi.fn(async () => ({ ok: true })),
    skipVersion: vi.fn(async (version: string) => {
      const next: DesktopUpdateState = version
        ? { ...current, status: 'idle', skippedVersion: version }
        : { ...current, skippedVersion: undefined, status: current.latestVersion ? 'available' : 'idle' };
      emit(next);
      return next;
    }),
    setAutoCheck: vi.fn(async (enabled: boolean) => {
      const next: DesktopUpdateState = { ...current, autoCheckEnabled: enabled };
      emit(next);
      return next;
    }),
    onStateChange: vi.fn((listener: (state: DesktopUpdateState) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }),
  };

  const openExternal = vi.fn(async () => true);

  const bridge: SwitchboardDesktopBridge = {
    isDesktop: true,
    platform: 'win32',
    getConnection: vi.fn(async () => ({ serverUrl: 'http://127.0.0.1:4310', token: 'tok' })),
    pickFolder: vi.fn(async () => ({ cancelled: true })),
    openExternal,
    getAppInfo: vi.fn(async () => ({
      version: initial.currentVersion,
      platform: 'win32',
      serverPort: 4310,
      isPackaged: initial.installKind !== 'dev',
    })),
    windowControls: {
      minimize: vi.fn(async () => undefined),
      toggleMaximize: vi.fn(async () => false),
      close: vi.fn(async () => undefined),
      isMaximized: vi.fn(async () => false),
      onMaximizedChange: vi.fn(() => () => undefined),
    },
    updater,
  };

  window.switchboardDesktop = bridge;
  return { updater, bridge, openExternal, emit };
}

function makeSettingsRuntime(): SwitchboardClientRuntime {
  return {
    getProviderCatalog: vi.fn(async () => ({ providers: makeProviderCatalog() })),
    getCodingLeaderboard: vi.fn(async () => ({
      leaderboard: {
        source: 'aihot',
        fetchedAt: TEST_TIME,
        stale: false,
        entries: [],
      },
    })),
    getHealth: vi.fn(async () => ({
      ok: true,
      status: 'ok',
      version: '0.1.1',
      bindHost: '127.0.0.1',
      uptimeMs: 1000,
      latestSeq: 1,
    })),
    getIntegrationStatus: vi.fn(async () => ({
      ok: true,
      status: {
        github: { available: false, authenticated: false, checkedAt: TEST_TIME },
        linear: { configured: false, storageKind: 'dpapi' },
      },
    })),
    getApiProviders: vi.fn(async () => ({ ok: true, presets: [], providers: [] })),
    getProviderInstallSpecs: vi.fn(async () => ({ ok: true, specs: [] })),
  } as unknown as SwitchboardClientRuntime;
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  delete window.switchboardDesktop;
});

describe('DesktopUpdateCard 与设置页版本更新卡片', () => {
  it('Web 模式下不渲染左下角更新卡片与设置页版本更新卡片', async () => {
    const snapshot = makeSnapshot({
      projects: { p1: makeProject() },
      runs: { r1: makeRun() },
    });
    const first = renderWithWorkspace(<FleetTree />, {
      runtime: {} as unknown as SwitchboardClientRuntime,
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
    });
    expect(screen.queryByTestId('desktop-update-card')).toBeNull();
    first.unmount();

    renderWithWorkspace(<CliSettingsView />, {
      runtime: makeSettingsRuntime(),
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
    });
    await waitFor(() => {
      expect(screen.getByTestId('cli-settings-view')).toBeTruthy();
    });
    expect(screen.queryByTestId('settings-app-update-card')).toBeNull();
  });

  it('桌面态 NSIS available：支持稍后会话隐藏（进入下载态自动重现）与跳过此版本', async () => {
    const user = userEvent.setup();
    const { updater, emit } = createMockUpdater({
      status: 'available',
      currentVersion: '0.1.1',
      installKind: 'nsis',
      autoCheckEnabled: true,
      latestVersion: '0.1.2',
      releaseUrl: 'https://github.com/Grey1ng/switchboard/releases/tag/v0.1.2',
      releaseNotes: '新增桌面端自动更新闭环',
      assetName: 'Switchboard.Setup.0.1.2.exe',
      assetSizeBytes: 120 * 1024 * 1024,
    });

    const snapshot = makeSnapshot({
      projects: { p1: makeProject() },
      runs: { r1: makeRun() },
    });
    renderWithWorkspace(<FleetTree />, {
      runtime: {} as unknown as SwitchboardClientRuntime,
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
    });

    const card = await screen.findByTestId('desktop-update-card');
    expect(card.textContent).toContain('v0.1.2');
    expect(screen.getByTestId('update-now-button')).toBeTruthy();

    // 点击「稍后」本次会话隐藏
    await user.click(screen.getByTestId('update-later-button'));
    expect(screen.queryByTestId('desktop-update-card')).toBeNull();

    // 若设置页触发下载进入 downloading，卡片自动重现展示进度
    act(() => {
      emit({
        status: 'downloading',
        currentVersion: '0.1.1',
        installKind: 'nsis',
        autoCheckEnabled: true,
        latestVersion: '0.1.2',
        percent: 45,
        downloadedBytes: 54 * 1024 * 1024,
        assetSizeBytes: 120 * 1024 * 1024,
      });
    });
    const downloadingCard = await screen.findByTestId('desktop-update-card');
    expect(downloadingCard.textContent).toContain('45%');

    // 点击取消调用 cancelDownload
    await user.click(screen.getByTestId('update-cancel-button'));
    expect(updater.cancelDownload).toHaveBeenCalledTimes(1);

    // 切回新版本 v0.1.3 测试跳过版本
    act(() => {
      emit({
        status: 'available',
        currentVersion: '0.1.1',
        installKind: 'nsis',
        autoCheckEnabled: true,
        latestVersion: '0.1.3',
        releaseUrl: 'https://github.com/Grey1ng/switchboard/releases/tag/v0.1.3',
      });
    });
    await screen.findByTestId('update-skip-button');
    await user.click(screen.getByTestId('update-skip-button'));
    expect(updater.skipVersion).toHaveBeenCalledWith('0.1.3');
  });

  it('活跃任务防误断：运行中点击立即更新先弹确认，下载完成进入 ready 时不自动重启', async () => {
    const user = userEvent.setup();
    const { updater, emit } = createMockUpdater({
      status: 'available',
      currentVersion: '0.1.1',
      installKind: 'nsis',
      autoCheckEnabled: true,
      latestVersion: '0.1.2',
      releaseUrl: 'https://github.com/Grey1ng/switchboard/releases/tag/v0.1.2',
    });

    const activeSnapshot = makeSnapshot({
      projects: { p1: makeProject() },
      runs: { r1: makeRun() },
      tasks: { t1: makeTask({ id: 't1', status: 'RUNNING' }) },
    });

    renderWithWorkspace(<DesktopUpdateCard />, {
      runtime: {} as unknown as SwitchboardClientRuntime,
      state: makeRuntimeState(activeSnapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
    });

    await screen.findByTestId('update-now-button');
    await user.click(screen.getByTestId('update-now-button'));
    // 未直接调用 download，而是弹出防误断确认
    expect(updater.download).not.toHaveBeenCalled();
    const confirmBtn = screen.getByTestId('update-confirm-active-button');
    expect(screen.getByTestId('desktop-update-card').textContent).toContain('当前有运行中任务');

    await user.click(confirmBtn);
    expect(updater.download).toHaveBeenCalledTimes(1);

    // 下载校验完成进入 ready，但因为存在活跃任务绝不自动重启
    act(() => {
      emit({
        status: 'ready',
        currentVersion: '0.1.1',
        installKind: 'nsis',
        autoCheckEnabled: true,
        latestVersion: '0.1.2',
        downloadedFilePath: 'C:\\Temp\\Switchboard.Setup.0.1.2.exe',
        percent: 100,
      });
    });

    const restartBtn = await screen.findByTestId('update-restart-button');
    expect(updater.installAndRestart).not.toHaveBeenCalled();

    await user.click(restartBtn);
    expect(updater.installAndRestart).toHaveBeenCalledTimes(1);
  });

  it('无活跃任务进入 ready 态时自动调用 installAndRestart()', async () => {
    const { updater, emit } = createMockUpdater({
      status: 'verifying',
      currentVersion: '0.1.1',
      installKind: 'nsis',
      autoCheckEnabled: true,
      latestVersion: '0.1.2',
      percent: 100,
    });

    const idleSnapshot = makeSnapshot({
      projects: { p1: makeProject() },
      runs: { r1: makeRun() },
      tasks: {},
    });

    renderWithWorkspace(<DesktopUpdateCard />, {
      runtime: {} as unknown as SwitchboardClientRuntime,
      state: makeRuntimeState(idleSnapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
    });

    await screen.findByTestId('desktop-update-card');
    expect(screen.getByTestId('desktop-update-card').textContent).toContain('校验');

    act(() => {
      emit({
        status: 'ready',
        currentVersion: '0.1.1',
        installKind: 'nsis',
        autoCheckEnabled: true,
        latestVersion: '0.1.2',
        downloadedFilePath: 'C:\\Temp\\Switchboard.Setup.0.1.2.exe',
        percent: 100,
      });
    });

    await waitFor(() => {
      expect(updater.installAndRestart).toHaveBeenCalledTimes(1);
    });
  });

  it('便携版仅展示前往下载新版并调用 openExternal；错误态展示中文提示、重试与浏览器下载', async () => {
    const user = userEvent.setup();
    const releaseUrl = 'https://github.com/Grey1ng/switchboard/releases/tag/v0.1.2';
    const { updater, openExternal, emit } = createMockUpdater({
      status: 'available',
      currentVersion: '0.1.1',
      installKind: 'portable',
      autoCheckEnabled: true,
      latestVersion: '0.1.2',
      releaseUrl,
    });

    const snapshot = makeSnapshot({ projects: { p1: makeProject() }, runs: { r1: makeRun() } });
    renderWithWorkspace(<DesktopUpdateCard />, {
      runtime: {} as unknown as SwitchboardClientRuntime,
      state: makeRuntimeState(snapshot),
    });

    const openBtn = await screen.findByTestId('update-open-release-button');
    expect(screen.queryByTestId('update-now-button')).toBeNull();
    await user.click(openBtn);
    expect(openExternal).toHaveBeenCalledWith(releaseUrl);
    expect(updater.installAndRestart).not.toHaveBeenCalled();

    // 切到 NSIS error 态验证重试与浏览器下载
    act(() => {
      emit({
        status: 'error',
        currentVersion: '0.1.1',
        installKind: 'nsis',
        autoCheckEnabled: true,
        latestVersion: '0.1.2',
        releaseUrl,
        errorMessage: '安装包校验失败，已自动删除以保护安全',
      });
    });

    const errCard = await screen.findByTestId('desktop-update-card');
    expect(errCard.textContent).toContain('安装包校验失败');
    await user.click(screen.getByTestId('update-retry-button'));
    expect(updater.download).toHaveBeenCalledTimes(1);
    await user.click(screen.getByTestId('update-open-release-button'));
    expect(openExternal).toHaveBeenCalledWith(releaseUrl);
  });

  it('设置页「应用版本与更新」常驻卡片支持检查更新、切换自动检查与发现新版立即更新', async () => {
    const user = userEvent.setup();
    const { updater, emit } = createMockUpdater({
      status: 'up-to-date',
      currentVersion: '0.1.1',
      installKind: 'nsis',
      autoCheckEnabled: true,
      checkedAt: TEST_TIME,
    });

    const snapshot = makeSnapshot({
      projects: { p1: makeProject() },
      runs: { r1: makeRun() },
    });

    renderWithWorkspace(<CliSettingsView />, {
      runtime: makeSettingsRuntime(),
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
    });

    const card = await screen.findByTestId('settings-app-update-card');
    expect(card.textContent).toContain('v0.1.1');
    expect(card.textContent).toContain('Windows 安装版');
    expect(card.textContent).toContain('已是最新版本');

    await user.click(screen.getByTestId('settings-check-update-button'));
    expect(updater.check).toHaveBeenCalledWith({ manual: true });

    const autoCheckToggle = screen.getByTestId('settings-auto-check-toggle');
    expect(autoCheckToggle.getAttribute('aria-checked')).toBe('true');
    await user.click(autoCheckToggle);
    expect(updater.setAutoCheck).toHaveBeenCalledWith(false);

    // 收到新版通知后，设置页内可直接点击「立即更新」
    act(() => {
      emit({
        status: 'available',
        currentVersion: '0.1.1',
        installKind: 'nsis',
        autoCheckEnabled: false,
        latestVersion: '0.1.2',
        releaseUrl: 'https://github.com/Grey1ng/switchboard/releases/tag/v0.1.2',
      });
    });

    const updateNowBtn = await screen.findByTestId('settings-update-now-button');
    await user.click(updateNowBtn);
    expect(updater.download).toHaveBeenCalledTimes(1);
  });

  it('总控流 activeTurnStreams 运行中同样触发防误断确认，设置页支持取消跳过版本', async () => {
    const user = userEvent.setup();
    const { updater } = createMockUpdater({
      status: 'available',
      currentVersion: '0.1.1',
      installKind: 'nsis',
      autoCheckEnabled: true,
      latestVersion: '0.1.2',
      skippedVersion: '0.1.2',
      releaseUrl: 'https://github.com/Grey1ng/switchboard/releases/tag/v0.1.2',
    });

    const snapshot = makeSnapshot({
      projects: { p1: makeProject() },
      runs: { r1: makeRun() },
      tasks: {},
    });

    const first = renderWithWorkspace(<DesktopUpdateCard />, {
      runtime: {} as unknown as SwitchboardClientRuntime,
      state: makeRuntimeState(snapshot, {
        activeTurnStreams: {
          'turn-1': {
            turnId: 'turn-1',
            runId: 'r1',
            assistantText: '正在规划…',
            traceItems: [],
            livePhase: 'thinking',
            updatedAt: TEST_TIME,
          },
        },
      }),
    });

    await screen.findByTestId('update-now-button');
    await user.click(screen.getByTestId('update-now-button'));
    expect(updater.download).not.toHaveBeenCalled();
    expect(screen.getByTestId('update-confirm-active-button')).toBeTruthy();
    first.unmount();

    renderWithWorkspace(<CliSettingsView />, {
      runtime: makeSettingsRuntime(),
      state: makeRuntimeState(snapshot),
    });
    const clearSkipBtn = await screen.findByTestId('settings-clear-skip-button');
    await user.click(clearSkipBtn);
    expect(updater.skipVersion).toHaveBeenCalledWith('');
  });
});
