// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SwitchboardClientRuntime } from '@switchboard/client-runtime';
import { ScopeBar } from '@/components/ScopeBar';
import {
  makeApproval,
  makeProject,
  makeRun,
  makeRuntimeState,
  makeSnapshot,
  makeTask,
  renderWithWorkspace,
} from '@/test-utils';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  cleanup();
  delete window.switchboardDesktop;
});

function makeSnapshotWithRun(overrides: Parameters<typeof makeRun>[0] = {}) {
  return makeSnapshot({
    latestSeq: 5,
    projects: { p1: makeProject() },
    runs: { r1: makeRun(overrides) },
    tasks: { t1: makeTask({ id: 't1', status: 'RUNNING' }) },
  });
}

describe('ScopeBar 无框顶行面包屑与事件徽标', () => {
  it('常规进行中：只展示项目 / 对话面包屑，不渲染 0 徽标，也不包含品牌/主题/设置/更多菜单等重控件', () => {
    renderWithWorkspace(<ScopeBar />, {
      runtime: {} as unknown as SwitchboardClientRuntime,
      state: makeRuntimeState(makeSnapshotWithRun()),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
    });

    expect(screen.getByTestId('scope-current-project').textContent).toContain('演示仓库');
    expect(screen.getByTestId('scope-current-run').textContent).toContain('首轮联调');
    expect(screen.queryByTestId('scope-brand')).toBeNull();
    expect(screen.queryByTestId('scope-connection')).toBeNull();
    expect(screen.queryByTestId('theme-toggle')).toBeNull();
    expect(screen.queryByTestId('scope-view-settings')).toBeNull();
    expect(screen.queryByTestId('scope-more-menu-button')).toBeNull();
    expect(screen.queryByTestId('sidebar-expand-button')).toBeNull();

    expect(screen.queryByTestId('scope-approvals-badge')).toBeNull();
    expect(screen.queryByTestId('scope-escalated-badge')).toBeNull();
    expect(screen.queryByTestId('scope-final-review-button')).toBeNull();
    expect(screen.queryByTestId('scope-pr-badge')).toBeNull();
    const headerText = document.querySelector('header')?.textContent ?? '';
    expect(headerText).not.toMatch(/待审批\s*0|熔断\s*0|检查点\s*0/);
  });

  it('侧栏折叠时展示展开侧栏按钮，点击恢复展开', async () => {
    const user = userEvent.setup();
    const setSidebarCollapsed = vi.fn();
    renderWithWorkspace(<ScopeBar />, {
      runtime: {} as unknown as SwitchboardClientRuntime,
      state: makeRuntimeState(makeSnapshotWithRun()),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      sidebarCollapsed: true,
      setSidebarCollapsed,
    });

    const expand = screen.getByTestId('sidebar-expand-button');
    expect(expand.getAttribute('aria-label')).toBe('展开侧栏');
    await user.click(expand);
    expect(setSidebarCollapsed).toHaveBeenCalledWith(false);
  });

  it('事件驱动提醒：有待审批 / 暂停求助 / 待验收合并时才渲染对应胶囊并可点击定位', async () => {
    const user = userEvent.setup();
    const focusTask = vi.fn();
    const setView = vi.fn();
    const setProgressDrawerOpen = vi.fn();
    const setInspectedTaskId = vi.fn();
    const snapshot = makeSnapshot({
      latestSeq: 6,
      projects: { p1: makeProject() },
      runs: { r1: makeRun({ status: 'READY_FOR_FINAL_REVIEW' }) },
      tasks: {
        t1: makeTask({ id: 't1', status: 'AWAITING_APPROVAL' }),
        t2: makeTask({ id: 't2', title: '暂停的任务', status: 'PAUSED_ESCALATED' }),
      },
      approvals: { a1: makeApproval({ id: 'a1', taskId: 't1', status: 'PENDING' }) },
    });
    renderWithWorkspace(<ScopeBar />, {
      runtime: {} as unknown as SwitchboardClientRuntime,
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      focusTask,
      setView,
      setProgressDrawerOpen,
      setInspectedTaskId,
    });

    const approvals = screen.getByTestId('scope-approvals-badge');
    expect(approvals.textContent).toContain('需确认');
    expect(approvals.textContent).toContain('1');
    await user.click(approvals);
    expect(setView).toHaveBeenCalledWith('fleet');
    expect(focusTask).toHaveBeenCalledWith('t1', 'r1');

    const escalated = screen.getByTestId('scope-escalated-badge');
    expect(escalated.textContent).toContain('暂停求助');
    expect(escalated.textContent).toContain('1');
    await user.click(escalated);
    expect(focusTask).toHaveBeenCalledWith('t2', 'r1');

    const finalReview = screen.getByTestId('scope-final-review-button');
    expect(finalReview.textContent).toContain('待验收合并');
    await user.click(finalReview);
    expect(setView).toHaveBeenCalledWith('fleet');
    expect(setInspectedTaskId).toHaveBeenCalledWith(null);
    expect(screen.queryByTestId('scope-pr-badge')).toBeNull();
  });

  it('待审批无关联任务卡时点击回到工作台并展开右栏', async () => {
    const user = userEvent.setup();
    const setView = vi.fn();
    const setSelectedRunId = vi.fn();
    const setProgressDrawerOpen = vi.fn();
    const setInspectedTaskId = vi.fn();
    const snapshot = makeSnapshot({
      latestSeq: 4,
      projects: { p1: makeProject() },
      runs: { r1: makeRun() },
      approvals: { a1: makeApproval({ id: 'a1', taskId: undefined, status: 'PENDING' }) },
    });
    renderWithWorkspace(<ScopeBar />, {
      runtime: {} as unknown as SwitchboardClientRuntime,
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      setView,
      setSelectedRunId,
      setProgressDrawerOpen,
      setInspectedTaskId,
    });
    await user.click(screen.getByTestId('scope-approvals-badge'));
    expect(setView).toHaveBeenCalledWith('fleet');
    expect(setSelectedRunId).toHaveBeenCalledWith('r1');
    expect(setInspectedTaskId).toHaveBeenCalledWith(null);
    expect(setProgressDrawerOpen).toHaveBeenCalledWith(true);
  });

  it('PR_OPEN 且带 prNumber 时展示 PR & CI 胶囊，点击跳转 issues；CI 失败使用破坏性语义色', async () => {
    const user = userEvent.setup();
    const setView = vi.fn();
    const passingSnapshot = makeSnapshotWithRun({
      status: 'PR_OPEN',
      prNumber: 42,
      prUrl: 'https://github.com/acme/demo/pull/42',
      prStatus: 'CHECKS_PASSING',
    });
    const first = renderWithWorkspace(<ScopeBar />, {
      runtime: {} as unknown as SwitchboardClientRuntime,
      state: makeRuntimeState(passingSnapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      setView,
    });
    const badge = screen.getByTestId('scope-pr-badge');
    expect(badge.textContent).toContain('PR #42');
    expect(badge.textContent).toContain('CI 通过');
    expect(badge.className).toContain('text-success');
    await user.click(badge);
    expect(setView).toHaveBeenCalledWith('issues');
    first.unmount();

    const failingSnapshot = makeSnapshotWithRun({
      status: 'PR_OPEN',
      prNumber: 42,
      prUrl: 'https://github.com/acme/demo/pull/42',
      prStatus: 'CHECKS_FAILING',
    });
    renderWithWorkspace(<ScopeBar />, {
      runtime: {} as unknown as SwitchboardClientRuntime,
      state: makeRuntimeState(failingSnapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      setView,
    });
    const failingBadge = screen.getByTestId('scope-pr-badge');
    expect(failingBadge.textContent).toContain('CI 失败');
    expect(failingBadge.className).toContain('text-destructive');
    expect(screen.queryByTestId('scope-final-review-button')).toBeNull();
  });

  it('非主工作台视图展示「返回对话」按钮与子页标题', async () => {
    const user = userEvent.setup();
    const setView = vi.fn();
    renderWithWorkspace(<ScopeBar />, {
      runtime: {} as unknown as SwitchboardClientRuntime,
      state: makeRuntimeState(makeSnapshotWithRun()),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      view: 'memory',
      setView,
    });
    expect(screen.getByTestId('scope-page-title').textContent).toBe('共享记忆');
    const back = screen.getByTestId('scope-back-to-workbench');
    expect(back.textContent).toContain('返回对话');
    await user.click(back);
    expect(setView).toHaveBeenCalledWith('fleet');
    expect(screen.queryByTestId('scope-current-project')).toBeNull();
  });
});

describe('ScopeBar 桌面态无边框窗口控制', () => {
  it('Web 浏览器模式完全不渲染 desktop-window-controls，也不添加拖拽类', () => {
    renderWithWorkspace(<ScopeBar />, {
      runtime: {} as unknown as SwitchboardClientRuntime,
      state: makeRuntimeState(makeSnapshotWithRun()),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
    });
    expect(screen.queryByTestId('desktop-window-controls')).toBeNull();
    expect(document.querySelector('header')?.className).not.toContain('sb-drag-region');
  });

  it('桌面态渲染三枚单色窗口控制按钮，联动最小化、最大化/还原（含 onMaximizedChange）与关闭回调及双击拖拽区', async () => {
    const user = userEvent.setup();
    let maximizedListener: ((value: boolean) => void) | undefined;
    const bridge = {
      isDesktop: true as const,
      platform: 'win32',
      getConnection: vi.fn(async () => ({ serverUrl: 'http://127.0.0.1:4310', token: 'tok' })),
      pickFolder: vi.fn(async () => ({ cancelled: true })),
      openExternal: vi.fn(async () => true),
      getAppInfo: vi.fn(async () => ({
        version: '0.1.0',
        platform: 'win32',
        serverPort: 4310,
        isPackaged: true,
      })),
      windowControls: {
        minimize: vi.fn(async () => undefined),
        toggleMaximize: vi.fn(async () => true),
        close: vi.fn(async () => undefined),
        isMaximized: vi.fn(async () => false),
        onMaximizedChange: vi.fn((listener: (value: boolean) => void) => {
          maximizedListener = listener;
          return () => {
            maximizedListener = undefined;
          };
        }),
      },
    };
    window.switchboardDesktop = bridge;

    const setSidebarCollapsed = vi.fn();
    renderWithWorkspace(<ScopeBar />, {
      runtime: {} as unknown as SwitchboardClientRuntime,
      state: makeRuntimeState(makeSnapshotWithRun()),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      sidebarCollapsed: true,
      setSidebarCollapsed,
    });

    const header = document.querySelector('header')!;
    expect(header.className).toContain('sb-drag-region');
    expect(screen.getByTestId('desktop-window-controls')).toBeTruthy();
    expect(screen.getByTestId('sidebar-expand-button').className).toContain('sb-no-drag');

    const minimizeBtn = screen.getByTestId('window-minimize-button');
    expect(minimizeBtn.getAttribute('aria-label')).toBe('最小化');
    expect(minimizeBtn.getAttribute('title')).toBe('最小化');
    const maximizeBtn = screen.getByTestId('window-maximize-button');
    const closeBtn = screen.getByTestId('window-close-button');
    expect(closeBtn.getAttribute('aria-label')).toBe('关闭窗口（最小化到托盘）');
    expect(closeBtn.getAttribute('title')).toBe('关闭窗口（最小化到托盘）');

    await waitFor(() => expect(maximizeBtn.getAttribute('aria-label')).toBe('最大化'));

    await user.click(minimizeBtn);
    expect(bridge.windowControls.minimize).toHaveBeenCalledTimes(1);

    await user.click(maximizeBtn);
    expect(bridge.windowControls.toggleMaximize).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(maximizeBtn.getAttribute('aria-label')).toBe('还原'));
    act(() => maximizedListener?.(false));
    await waitFor(() => expect(maximizeBtn.getAttribute('aria-label')).toBe('最大化'));

    // 模拟系统/主进程推送最大化状态变更
    act(() => maximizedListener?.(true));
    await waitFor(() => expect(maximizeBtn.getAttribute('aria-label')).toBe('还原'));
    expect(maximizeBtn.getAttribute('title')).toBe('还原');
    act(() => maximizedListener?.(false));
    await waitFor(() => expect(maximizeBtn.getAttribute('aria-label')).toBe('最大化'));

    // 双击子按钮不冒泡触发切换，双击空白 header 触发一次
    fireEvent.doubleClick(minimizeBtn);
    expect(bridge.windowControls.toggleMaximize).toHaveBeenCalledTimes(1);
    fireEvent.doubleClick(header);
    expect(bridge.windowControls.toggleMaximize).toHaveBeenCalledTimes(2);

    await user.click(closeBtn);
    expect(bridge.windowControls.close).toHaveBeenCalledTimes(1);
  });
});
