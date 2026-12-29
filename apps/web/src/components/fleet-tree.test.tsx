// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SwitchboardClientRuntime } from '@switchboard/client-runtime';
import * as React from 'react';
import { render } from '@testing-library/react';
import { WorkspaceContext } from '@/state/workspace';
import { buildWorkspaceValue } from '@/test-utils';
import { FleetTree } from '@/components/FleetTree';
import {
  makeApproval,
  makeCheckpoint,
  makeProject,
  makeRun,
  makeRuntimeState,
  makeSnapshot,
  makeTask,
  renderWithWorkspace,
  TEST_TIME,
} from '@/test-utils';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  cleanup();
  delete window.switchboardDesktop;
});

function makeDrift(overrides: Record<string, unknown> = {}) {
  return {
    runId: 'r1',
    baseBranch: 'main',
    integrationBranch: 'collab/run-r1',
    baseSha: 'base-sha',
    integrationSha: 'int-sha',
    aheadCount: 1,
    behindCount: 2,
    drifted: true,
    checkedAt: TEST_TIME,
    ...overrides,
  };
}

function makeSnapshotWithRun(overrides: Parameters<typeof makeRun>[0] = {}) {
  return makeSnapshot({
    latestSeq: 5,
    projects: { p1: makeProject() },
    runs: { r1: makeRun(overrides) },
    tasks: { t1: makeTask({ id: 't1', status: 'RUNNING' }) },
  });
}

describe('FleetTree Alma 通顶左栏：品牌 + 项目胶囊 + Herdr 状态分组', () => {
  it('顶部展示品牌、安静连接绿点、折叠与开启新对话按钮；底部收纳更多菜单、主题切换与设置', () => {
    const snapshot = makeSnapshotWithRun();
    renderWithWorkspace(<FleetTree />, {
      runtime: {} as unknown as SwitchboardClientRuntime,
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
    });

    expect(screen.getByTestId('scope-brand').textContent).toContain('Switchboard');
    const brandMark = screen.getByTestId('brand-mark');
    expect(screen.getByTestId('scope-brand').contains(brandMark)).toBe(true);
    expect(brandMark.getAttribute('viewBox')).toBe('0 0 256 256');
    expect(brandMark.getAttribute('fill')).toBe('currentColor');
    expect(brandMark.querySelectorAll('path')).toHaveLength(3);
    expect(screen.queryByTestId('fleet-tree')?.innerHTML).not.toContain('lucide-waypoints');
    const connection = screen.getByTestId('scope-connection');
    expect(connection.getAttribute('data-status')).toBe('connected');
    expect(connection.getAttribute('title')).toBe('本地服务已连接');
    expect(connection.textContent).toBe('');
    expect(screen.getByTestId('sidebar-collapse-button')).toBeTruthy();
    expect(screen.getByTestId('sidebar-new-run')).toBeTruthy();
    expect(screen.getByTestId('scope-more-menu-button')).toBeTruthy();
    expect(screen.getByTestId('theme-toggle')).toBeTruthy();
    expect(screen.getByTestId('scope-view-settings')).toBeTruthy();
    expect(screen.getByTestId('sidebar-project-all').textContent).toBe('全部');
  });

  it('断线/重连中展示清晰中文提醒按钮，点击打开连接配置', async () => {
    const user = userEvent.setup();
    const openConnectDialog = vi.fn();
    const first = renderWithWorkspace(<FleetTree />, {
      runtime: {} as unknown as SwitchboardClientRuntime,
      state: makeRuntimeState(makeSnapshotWithRun(), { status: 'reconnecting' }),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      openConnectDialog,
    });
    const button = screen.getByTestId('scope-connection');
    expect(button.textContent).toContain('正在重连…');
    expect(button.getAttribute('data-status')).toBe('reconnecting');
    await user.click(button);
    expect(openConnectDialog).toHaveBeenCalledTimes(1);
    first.unmount();

    renderWithWorkspace(<FleetTree />, {
      runtime: {} as unknown as SwitchboardClientRuntime,
      state: makeRuntimeState(makeSnapshotWithRun(), { status: 'stopped' }),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      openConnectDialog,
    });
    const offline = screen.getByTestId('scope-connection');
    expect(offline.textContent).toContain('未连接，点击配置');
    await user.click(offline);
    expect(openConnectDialog).toHaveBeenCalledTimes(2);
  });

  it('项目筛选胶囊只展示项目名（悬浮显示路径），对话行只展示单行标题，不暴露分支/worktree/任务卡', () => {
    const snapshot = makeSnapshot({
      latestSeq: 8,
      projects: {
        p1: makeProject({
          id: 'p1',
          name: '演示仓库',
          repoPath: 'E:\\仓库\\演示仓库',
        }),
      },
      runs: {
        r1: makeRun({
          id: 'r1',
          projectId: 'p1',
          title: '开发用户登录功能',
          integrationBranch: 'collab/run-r1',
        }),
      },
      tasks: {
        t1: makeTask({ id: 't1', runId: 'r1', title: '实现登录接口', branchName: 'task/t1' }),
      },
    });

    renderWithWorkspace(<FleetTree />, {
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
    });

    expect(screen.getByTestId('fleet-tree').textContent).toContain('项目');
    const projectButton = screen.getByTestId('fleet-project-p1');
    expect(projectButton.textContent).toContain('演示仓库');
    expect(projectButton.getAttribute('title')).toBe('E:\\仓库\\演示仓库');

    const runButton = screen.getByTestId('fleet-run-r1');
    expect(runButton.textContent).toContain('开发用户登录功能');
    expect(runButton.getAttribute('data-selected')).toBe('true');
    expect(runButton.textContent).not.toContain('collab/run-r1');

    const bodyText = screen.getByTestId('fleet-tree').textContent ?? '';
    expect(bodyText).not.toContain('E:\\仓库\\演示仓库');
    expect(bodyText).not.toContain('worktree');
    expect(bodyText).not.toContain('task/t1');
    expect(bodyText).not.toContain('Run');
    expect(bodyText).not.toContain('实现登录接口');
    expect(screen.queryByTestId('fleet-coordinator')).toBeNull();
    expect(screen.queryByTestId('fleet-task-t1')).toBeNull();
    expect(screen.queryByTestId('layout-preset')).toBeNull();
    expect(screen.queryByTestId('fleet-layout-presets')).toBeNull();
    expect(screen.queryByTestId('fleet-new-project')).toBeNull();
    expect(screen.queryByText(/满排/)).toBeNull();
  });

  it('Herdr 状态分组：需要你处理（待确认/需介入/待验收）、进行中、已完成 / 历史（已完成/PR 已开）', () => {
    const snapshot = makeSnapshot({
      latestSeq: 9,
      projects: { p1: makeProject({ id: 'p1', name: '演示仓库' }) },
      runs: {
        r1: makeRun({ id: 'r1', projectId: 'p1', title: '待确认对话', status: 'ACTIVE' }),
        r2: makeRun({ id: 'r2', projectId: 'p1', title: '需介入对话', status: 'ACTIVE' }),
        r3: makeRun({
          id: 'r3',
          projectId: 'p1',
          title: '待验收对话',
          status: 'READY_FOR_FINAL_REVIEW',
        }),
        r4: makeRun({ id: 'r4', projectId: 'p1', title: '运行中对话', status: 'ACTIVE' }),
        r5: makeRun({ id: 'r5', projectId: 'p1', title: '已完成对话', status: 'DONE' }),
        r6: makeRun({ id: 'r6', projectId: 'p1', title: 'PR 对话', status: 'PR_OPEN', prNumber: 7 }),
      },
      tasks: {
        t0: makeTask({ id: 't0', runId: 'r1', status: 'AWAITING_APPROVAL', title: '待确认任务' }),
        t1: makeTask({ id: 't1', runId: 'r2', status: 'PAUSED_ESCALATED', title: '暂停任务' }),
        t2: makeTask({ id: 't2', runId: 'r4', status: 'RUNNING', title: '运行任务' }),
      },
      approvals: {
        a1: makeApproval({ id: 'a1', runId: 'r1', taskId: 't0', status: 'PENDING' }),
      },
    });

    renderWithWorkspace(<FleetTree />, {
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r5',
    });

    const attention = screen.getByTestId('fleet-group-attention');
    expect(attention.textContent).toContain('需要你处理');
    expect(screen.getByTestId('fleet-run-r1').textContent).toContain('待确认');
    expect(screen.getByTestId('fleet-run-r2').textContent).toContain('需介入');
    expect(screen.getByTestId('fleet-run-r3').textContent).toContain('待验收');

    const active = screen.getByTestId('fleet-group-active');
    expect(active.textContent).toContain('进行中');
    expect(screen.getByTestId('fleet-run-r4').textContent).toContain('进行中');

    const history = screen.getByTestId('fleet-group-history');
    expect(history.textContent).toContain('已完成 / 历史');
    const r5 = screen.getByTestId('fleet-run-r5');
    expect(r5.textContent).toContain('已完成');
    expect(r5.getAttribute('data-selected')).toBe('true');
    expect(screen.getByTestId('fleet-run-r6').textContent).toContain('PR 已开');
  });

  it('点击对话切换当前项目/对话并回到主工作台、退出单卡详情；点击项目胶囊筛选并选中首个对话', async () => {
    const user = userEvent.setup();
    const setSelectedProjectId = vi.fn();
    const setSelectedRunId = vi.fn();
    const setInspectedTaskId = vi.fn();
    const setView = vi.fn();
    const snapshot = makeSnapshot({
      latestSeq: 3,
      projects: {
        p1: makeProject({ id: 'p1', name: '项目甲' }),
        p2: makeProject({ id: 'p2', name: '项目乙' }),
      },
      runs: {
        r1: makeRun({ id: 'r1', projectId: 'p1', title: '对话一' }),
        r2: makeRun({ id: 'r2', projectId: 'p2', title: '对话二' }),
      },
    });

    renderWithWorkspace(<FleetTree />, {
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      setSelectedProjectId,
      setSelectedRunId,
      setInspectedTaskId,
      setView,
    });

    await user.click(screen.getByTestId('fleet-run-r2'));
    expect(setSelectedProjectId).toHaveBeenLastCalledWith('p2');
    expect(setSelectedRunId).toHaveBeenLastCalledWith('r2');
    expect(setInspectedTaskId).toHaveBeenLastCalledWith(null);
    expect(setView).toHaveBeenLastCalledWith('fleet');

    await user.click(screen.getByTestId('fleet-project-p2'));
    expect(setSelectedProjectId).toHaveBeenLastCalledWith('p2');
    expect(setSelectedRunId).toHaveBeenLastCalledWith('r2');
    expect(screen.getByTestId('fleet-project-p2').getAttribute('data-selected')).toBe('true');
    // 筛选项目乙后仅展示项目乙的对话
    expect(screen.getByTestId('fleet-run-r2')).toBeTruthy();
    expect(screen.queryByTestId('fleet-run-r1')).toBeNull();

    await user.click(screen.getByTestId('sidebar-project-all'));
    expect(screen.getByTestId('fleet-run-r1')).toBeTruthy();
    expect(screen.getByTestId('fleet-run-r2')).toBeTruthy();
  });

  it('顶部折叠按钮触发折叠；开启新对话对当前选中项目直接开新对话；头部 + 触发添加本地项目', async () => {
    const user = userEvent.setup();
    const openNewProjectDialog = vi.fn();
    const openNewRunDialog = vi.fn();
    const setSidebarCollapsed = vi.fn();
    const snapshot = makeSnapshot({
      latestSeq: 2,
      projects: { p1: makeProject({ id: 'p1', name: '演示仓库' }) },
      runs: {},
    });

    renderWithWorkspace(<FleetTree />, {
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      openNewProjectDialog,
      openNewRunDialog,
      setSidebarCollapsed,
    });

    await user.click(screen.getByTestId('sidebar-collapse-button'));
    expect(setSidebarCollapsed).toHaveBeenCalledWith(true);

    await user.click(screen.getByTestId('sidebar-new-project'));
    expect(openNewProjectDialog).toHaveBeenCalledTimes(1);

    await user.click(screen.getByTestId('sidebar-new-run'));
    expect(openNewRunDialog).toHaveBeenCalledWith('p1');

    // 项目下暂无对话：一行温和提示 + 一键开启新对话链接
    expect(screen.getByText('还没有对话，从一个小目标开始吧')).toBeTruthy();
    await user.click(screen.getByTestId('sidebar-empty-new-run'));
    expect(openNewRunDialog).toHaveBeenCalledTimes(2);
    expect(openNewRunDialog).toHaveBeenLastCalledWith('p1');
  });

  it('设置按钮可进入/退出引擎与模型页', async () => {
    const user = userEvent.setup();
    const setView = vi.fn();
    renderWithWorkspace(<FleetTree />, {
      runtime: {} as unknown as SwitchboardClientRuntime,
      state: makeRuntimeState(makeSnapshotWithRun()),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      setView,
    });
    await user.click(screen.getByTestId('scope-view-settings'));
    expect(setView).toHaveBeenCalledWith('settings');
  });

  it('空项目列表给出温和中文空态与添加入口', async () => {
    const user = userEvent.setup();
    const openNewProjectDialog = vi.fn();
    renderWithWorkspace(<FleetTree />, {
      state: makeRuntimeState(makeSnapshot({ latestSeq: 1, projects: {}, runs: {} })),
      openNewProjectDialog,
    });
    expect(screen.getByText('尚未添加本地项目')).toBeTruthy();
    await user.click(screen.getByTestId('sidebar-empty-new-project'));
    expect(openNewProjectDialog).toHaveBeenCalledTimes(1);
  });
});

describe('FleetTree 底部更多菜单与基准分支漂移同步', () => {
  it('更多菜单收纳回退节点 / 共享记忆 / 依赖看板 / Issue & PR / 连接设置，支持点击外部与 Esc 收起', async () => {
    const user = userEvent.setup();
    const openCheckpointsDialog = vi.fn();
    const openConnectDialog = vi.fn();
    const setView = vi.fn();
    const snapshot = makeSnapshot({
      latestSeq: 5,
      projects: { p1: makeProject() },
      runs: { r1: makeRun() },
      checkpoints: { cp1: makeCheckpoint({ id: 'cp1' }) },
    });
    renderWithWorkspace(<FleetTree />, {
      runtime: {} as unknown as SwitchboardClientRuntime,
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      openCheckpointsDialog,
      openConnectDialog,
      setView,
    });

    const trigger = screen.getByTestId('scope-more-menu-button');
    await user.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const menu = screen.getByTestId('scope-more-menu');
    expect(menu.textContent).toContain('可回退节点（1）');
    expect(menu.textContent).toContain('共享记忆');
    expect(menu.textContent).toContain('依赖看板');
    expect(menu.textContent).toContain('Issue & PR');
    expect(menu.textContent).toContain('本地服务连接设置');

    await user.click(screen.getByTestId('scope-checkpoints'));
    expect(openCheckpointsDialog).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('scope-more-menu')).toBeNull();

    await user.click(trigger);
    await user.click(screen.getByTestId('scope-view-memory'));
    expect(setView).toHaveBeenLastCalledWith('memory');

    await user.click(trigger);
    await user.click(screen.getByTestId('scope-view-board'));
    expect(setView).toHaveBeenLastCalledWith('board');

    await user.click(trigger);
    await user.click(screen.getByTestId('scope-view-issues'));
    expect(setView).toHaveBeenLastCalledWith('issues');

    await user.click(trigger);
    await user.click(screen.getByTestId('scope-open-connect'));
    expect(openConnectDialog).toHaveBeenCalledTimes(1);

    await user.click(trigger);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('scope-more-menu')).toBeNull();

    await user.click(trigger);
    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId('scope-more-menu')).toBeNull();
  });

  it('drifted: true 时更多菜单按钮显示温和琥珀圆点，首项为同步主分支并成功刷新漂移', async () => {
    const user = userEvent.setup();
    const getRunDrift = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, drift: makeDrift({ behindCount: 2, drifted: true }) })
      .mockResolvedValueOnce({
        ok: true,
        drift: makeDrift({ behindCount: 0, aheadCount: 3, drifted: false }),
      });
    const syncRunBaseBranch = vi.fn(async () => ({
      ok: true,
      result: {
        runId: 'r1',
        synced: true,
        alreadyUpToDate: false,
        behindBefore: 2,
        integrationSha: 'new-sha',
      },
    }));
    const notify = vi.fn();
    const runtime = { getRunDrift, syncRunBaseBranch } as unknown as SwitchboardClientRuntime;

    renderWithWorkspace(<FleetTree />, {
      runtime,
      state: makeRuntimeState(makeSnapshotWithRun()),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      notify,
    });

    await waitFor(() => expect(screen.getByTestId('scope-more-drift-dot')).toBeTruthy(), {
      timeout: 3000,
    });
    await user.click(screen.getByTestId('scope-more-menu-button'));
    const syncButton = screen.getByTestId('scope-sync-base-button');
    expect(syncButton.textContent).toContain('同步主分支最新代码（落后 2 提交）');

    await user.click(syncButton);
    await waitFor(() => expect(syncRunBaseBranch).toHaveBeenCalledWith('r1'));
    await waitFor(() =>
      expect(notify).toHaveBeenCalledWith('success', expect.stringContaining('已同步基准分支')),
    );
    await waitFor(() => expect(screen.queryByTestId('scope-more-drift-dot')).toBeNull());
  });

  it('同步返回 409 活跃任务时展示清晰错误 Toast', async () => {
    const user = userEvent.setup();
    const getRunDrift = vi.fn(async () => ({
      ok: true,
      drift: makeDrift({ behindCount: 1, drifted: true }),
    }));
    const syncRunBaseBranch = vi.fn(async () => {
      throw new Error('当前 Run 存在 1 个活跃执行任务（t1:RUNNING），请等待任务空闲后再同步基准分支');
    });
    const notify = vi.fn();
    const runtime = { getRunDrift, syncRunBaseBranch } as unknown as SwitchboardClientRuntime;

    renderWithWorkspace(<FleetTree />, {
      runtime,
      state: makeRuntimeState(makeSnapshotWithRun()),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      notify,
    });

    await waitFor(() => expect(screen.getByTestId('scope-more-drift-dot')).toBeTruthy(), {
      timeout: 3000,
    });
    await user.click(screen.getByTestId('scope-more-menu-button'));
    await user.click(screen.getByTestId('scope-sync-base-button'));
    await waitFor(() =>
      expect(notify).toHaveBeenCalledWith('error', '同步失败：存在活跃任务，请先等待完成或暂停'),
    );
  });

  it('同步返回 409 合并冲突时展示包含冲突文件的错误 Toast', async () => {
    const user = userEvent.setup();
    const getRunDrift = vi.fn(async () => ({
      ok: true,
      drift: makeDrift({ behindCount: 1, drifted: true }),
    }));
    const syncRunBaseBranch = vi.fn(async () => {
      throw new Error('基准分支 main 同步进 collab/run-r1 存在合并冲突：README.md');
    });
    const notify = vi.fn();
    const runtime = { getRunDrift, syncRunBaseBranch } as unknown as SwitchboardClientRuntime;

    renderWithWorkspace(<FleetTree />, {
      runtime,
      state: makeRuntimeState(makeSnapshotWithRun()),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      notify,
    });

    await waitFor(() => expect(screen.getByTestId('scope-more-drift-dot')).toBeTruthy(), {
      timeout: 3000,
    });
    await user.click(screen.getByTestId('scope-more-menu-button'));
    await user.click(screen.getByTestId('scope-sync-base-button'));
    await waitFor(() => {
      const call = notify.mock.calls.find((entry) => entry[0] === 'error');
      expect(call).toBeTruthy();
      expect(String(call?.[1])).toContain('同步失败');
      expect(String(call?.[1])).toContain('合并冲突');
      expect(String(call?.[1])).toContain('README.md');
    });
  });

  it('drifted: false 时更多菜单无琥珀圆点且不渲染同步项', async () => {
    const user = userEvent.setup();
    const getRunDrift = vi.fn(async () => ({
      ok: true,
      drift: makeDrift({ behindCount: 0, aheadCount: 1, drifted: false }),
    }));
    const runtime = {
      getRunDrift,
      syncRunBaseBranch: vi.fn(),
    } as unknown as SwitchboardClientRuntime;

    renderWithWorkspace(<FleetTree />, {
      runtime,
      state: makeRuntimeState(makeSnapshotWithRun()),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
    });

    await waitFor(() => expect(getRunDrift).toHaveBeenCalledWith('r1'), { timeout: 3000 });
    expect(screen.queryByTestId('scope-more-drift-dot')).toBeNull();
    await user.click(screen.getByTestId('scope-more-menu-button'));
    expect(screen.queryByTestId('scope-sync-base-button')).toBeNull();
  });
});

describe('FleetTree 桌面态无边框拖拽适配', () => {
  it('桌面态左栏顶行启用 sb-drag-region 且可点按钮带 sb-no-drag，Web 模式无拖拽类', () => {
    const webRender = renderWithWorkspace(<FleetTree />, {
      runtime: {} as unknown as SwitchboardClientRuntime,
      state: makeRuntimeState(makeSnapshotWithRun()),
    });
    expect(screen.getByTestId('scope-brand').className).not.toContain('sb-no-drag');
    webRender.unmount();

    window.switchboardDesktop = {
      isDesktop: true,
      platform: 'win32',
      getConnection: vi.fn(async () => ({ serverUrl: 'http://127.0.0.1:4310', token: 't' })),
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
        toggleMaximize: vi.fn(async () => false),
        close: vi.fn(async () => undefined),
        isMaximized: vi.fn(async () => false),
        onMaximizedChange: vi.fn(() => () => undefined),
      },
    };

    renderWithWorkspace(<FleetTree />, {
      runtime: {} as unknown as SwitchboardClientRuntime,
      state: makeRuntimeState(makeSnapshotWithRun()),
    });
    const brand = screen.getByTestId('scope-brand');
    expect(brand.parentElement?.className).toContain('sb-drag-region');
    expect(brand.className).toContain('sb-no-drag');
    expect(screen.getByTestId('sidebar-collapse-button').className).toContain('sb-no-drag');
    expect(screen.getByTestId('sidebar-new-run').className).toContain('sb-no-drag');
  });
});

describe('TASK-013 项目/对话归档、移除确认与已归档管理', () => {
  function buildState(overrides: Partial<Parameters<typeof makeSnapshot>[0]> = {}) {
    const snapshot = makeSnapshot({
      latestSeq: 3,
      projects: {
        p1: makeProject({ id: 'p1', name: '演示仓库', repoPath: 'E:/repo-safe' }),
        p2: makeProject({ id: 'p2', name: '第二项目', createdAt: '2026-12-28T11:00:00.000Z' }),
      },
      runs: {
        r1: makeRun({ id: 'r1', projectId: 'p1', title: '对话甲' }),
        r2: makeRun({ id: 'r2', projectId: 'p1', title: '对话乙', updatedAt: '2026-12-29T10:00:00.000Z' }),
      },
      ...overrides,
    });
    return makeRuntimeState(snapshot);
  }

  it('选择器默认过滤已归档项，includeArchived 可包含；listArchivedRuns 排除已归档项目下的对话', async () => {
    const { listProjects, listRuns, listArchivedProjects, listArchivedRuns } = await import('@/lib/selectors');
    const snapshot = makeSnapshot({
      projects: {
        p1: makeProject({ id: 'p1' }),
        'p-arch': makeProject({ id: 'p-arch', archivedAt: TEST_TIME }),
      },
      runs: {
        r1: makeRun({ id: 'r1', projectId: 'p1' }),
        'r-arch': makeRun({ id: 'r-arch', projectId: 'p1', archivedAt: TEST_TIME }),
        'r-child-arch': makeRun({ id: 'r-child-arch', projectId: 'p-arch', archivedAt: TEST_TIME }),
      },
    });
    expect(listProjects(snapshot).map((p) => p.id)).toEqual(['p1']);
    expect(listProjects(snapshot, { includeArchived: true })).toHaveLength(2);
    expect(listArchivedProjects(snapshot).map((p) => p.id)).toEqual(['p-arch']);
    expect(listRuns(snapshot, 'p1').map((r) => r.id)).toEqual(['r1']);
    expect(listRuns(snapshot, 'p1', { includeArchived: true }).map((r) => r.id)).toEqual(['r1', 'r-arch']);
    expect(listArchivedRuns(snapshot).map((r) => r.id)).toEqual(['r-arch']);
  });

  it('项目胶囊只展示未归档；支持 ··· 按钮和右键菜单归档并弹出指定恢复提示 Toast', async () => {
    const archiveProject = vi.fn(async () => ({ ok: true, events: [] }));
    const notify = vi.fn();
    renderWithWorkspace(<FleetTree />, {
      state: buildState({
        projects: {
          p1: makeProject({ id: 'p1', name: '演示仓库' }),
          'p-arch': makeProject({ id: 'p-arch', archivedAt: TEST_TIME }),
        },
      }),
      runtime: { archiveProject } as unknown as SwitchboardClientRuntime,
      notify,
    });

    expect(screen.getByTestId('fleet-project-p1')).toBeTruthy();
    expect(screen.queryByTestId('fleet-project-p-arch')).toBeNull();

    // ··· 按钮菜单
    fireEvent.click(screen.getByTestId('project-menu-button-p1'));
    expect(screen.getByTestId('project-action-menu-p1')).toBeTruthy();
    fireEvent.click(screen.getByTestId('project-archive-action-p1'));
    await waitFor(() => {
      expect(archiveProject).toHaveBeenCalledWith('p1', true);
    });
    await waitFor(() => {
      expect(notify).toHaveBeenCalledWith(
        'success',
        '已归档项目「演示仓库」，可在左下「··· → 已归档管理」恢复',
      );
    });
    expect(screen.queryByTestId('project-action-menu-p1')).toBeNull();

    // 右键菜单
    fireEvent.contextMenu(screen.getByTestId('fleet-project-p1'));
    expect(screen.getByTestId('project-action-menu-p1')).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByTestId('project-action-menu-p1')).toBeNull();
    });
  });

  it('项目「从 Switchboard 移除…」确认弹窗展示安全声明、默认不勾选共享记忆并按勾选调用 deleteProject', async () => {
    const deleteProject = vi.fn(async () => ({ ok: true, events: [] }));
    renderWithWorkspace(<FleetTree />, {
      state: buildState(),
      runtime: { deleteProject } as unknown as SwitchboardClientRuntime,
    });

    fireEvent.click(screen.getByTestId('project-menu-button-p1'));
    fireEvent.click(screen.getByTestId('project-delete-action-p1'));

    const dialog = await screen.findByTestId('delete-project-dialog');
    expect(dialog.textContent).toContain(
      '仅移除 Switchboard 内的项目记录、对话与隔离临时工作区，绝对不会删除本地代码仓库目录（E:/repo-safe）。',
    );
    expect(screen.queryByTestId('fleet-tree')?.textContent).not.toContain('E:/repo-safe');

    const checkbox = screen.getByTestId('delete-project-memory-checkbox') as HTMLInputElement;
    expect(checkbox.checked).toBe(false);

    // 不勾选直接确认
    fireEvent.click(screen.getByTestId('confirm-delete-project-button'));
    await waitFor(() => expect(deleteProject).toHaveBeenCalledWith('p1', { deleteSharedMemory: false }));
    await waitFor(() => expect(screen.queryByTestId('delete-project-dialog')).toBeNull());

    // 勾选后再确认
    fireEvent.click(screen.getByTestId('project-menu-button-p1'));
    fireEvent.click(screen.getByTestId('project-delete-action-p1'));
    const checkbox2 = (await screen.findByTestId('delete-project-memory-checkbox')) as HTMLInputElement;
    expect(checkbox2.checked).toBe(false);
    fireEvent.click(checkbox2);
    expect(checkbox2.checked).toBe(true);
    fireEvent.click(screen.getByTestId('confirm-delete-project-button'));
    await waitFor(() => expect(deleteProject).toHaveBeenCalledWith('p1', { deleteSharedMemory: true }));
  });

  it('对话行只显示未归档；··· 菜单归档对话与删除确认弹窗闭环', async () => {
    const archiveRun = vi.fn(async () => ({ ok: true, events: [] }));
    const deleteRun = vi.fn(async () => ({ ok: true, events: [] }));
    const notify = vi.fn();
    renderWithWorkspace(<FleetTree />, {
      state: buildState({
        runs: {
          r1: makeRun({ id: 'r1', title: '活跃对话' }),
          'r-arch': makeRun({ id: 'r-arch', title: '已归档对话', archivedAt: TEST_TIME }),
        },
      }),
      runtime: { archiveRun, deleteRun } as unknown as SwitchboardClientRuntime,
      notify,
    });

    expect(screen.getByTestId('fleet-run-r1')).toBeTruthy();
    expect(screen.queryByTestId('fleet-run-r-arch')).toBeNull();

    fireEvent.click(screen.getByTestId('run-menu-button-r1'));
    expect(screen.getByTestId('run-action-menu-r1')).toBeTruthy();
    fireEvent.click(screen.getByTestId('run-archive-action-r1'));
    await waitFor(() => expect(archiveRun).toHaveBeenCalledWith('r1', true));
    await waitFor(() =>
      expect(notify).toHaveBeenCalledWith(
        'success',
        '已归档对话「活跃对话」，可在左下「··· → 已归档管理」恢复',
      ),
    );

    // 右键打开对话菜单并触发删除
    fireEvent.contextMenu(screen.getByTestId('fleet-run-r1'));
    fireEvent.click(screen.getByTestId('run-delete-action-r1'));
    const dialog = await screen.findByTestId('delete-run-dialog');
    expect(dialog.textContent).toContain('不影响本地代码仓库');
    fireEvent.click(screen.getByTestId('confirm-delete-run-button'));
    await waitFor(() => expect(deleteRun).toHaveBeenCalledWith('r1'));
    await waitFor(() => expect(screen.queryByTestId('delete-run-dialog')).toBeNull());
  });

  it('左下「已归档管理（N）」入口打开弹窗并完成项目/对话恢复与移除闭环（空态回归）', async () => {
    const initial = buildState({
      projects: {
        p1: makeProject({ id: 'p1', name: '未归档项目' }),
        'p-arch': makeProject({ id: 'p-arch', name: '归档项目甲', archivedAt: TEST_TIME }),
      },
      runs: {
        'r-arch': makeRun({ id: 'r-arch', projectId: 'p1', title: '归档对话甲', archivedAt: TEST_TIME }),
        'r-hidden': makeRun({ id: 'r-hidden', projectId: 'p-arch', title: '归档项目的子对话', archivedAt: TEST_TIME }),
      },
    });

    // 用可变 runtime mock + rerender 驱动真实快照变更闭环
    let currentState = initial;
    const listeners = new Set<() => void>();
    const makeDynamicRuntime = () => ({
      archiveProject: vi.fn(async (id: string, archived: boolean) => {
        const project = currentState.snapshot.projects[id];
        if (project) {
          const nextProj = { ...project };
          if (archived) nextProj.archivedAt = TEST_TIME;
          else delete nextProj.archivedAt;
          currentState = makeRuntimeState(makeSnapshot({
            ...currentState.snapshot,
            projects: { ...currentState.snapshot.projects, [id]: nextProj },
          }));
          listeners.forEach((fn) => fn());
        }
        return { ok: true, events: [] };
      }),
      archiveRun: vi.fn(async (id: string, archived: boolean) => {
        const item = currentState.snapshot.runs[id];
        if (item) {
          const nextRun = { ...item };
          if (archived) nextRun.archivedAt = TEST_TIME;
          else delete nextRun.archivedAt;
          currentState = makeRuntimeState(makeSnapshot({
            ...currentState.snapshot,
            runs: { ...currentState.snapshot.runs, [id]: nextRun },
          }));
          listeners.forEach((fn) => fn());
        }
        return { ok: true, events: [] };
      }),
      deleteProject: vi.fn(async (id: string) => {
        const projects = { ...currentState.snapshot.projects };
        delete projects[id];
        const runs = Object.fromEntries(
          Object.entries(currentState.snapshot.runs).filter(([, r]) => r.projectId !== id),
        );
        currentState = makeRuntimeState(makeSnapshot({ ...currentState.snapshot, projects, runs }));
        listeners.forEach((fn) => fn());
        return { ok: true, events: [] };
      }),
      deleteRun: vi.fn(async (id: string) => {
        const runs = { ...currentState.snapshot.runs };
        delete runs[id];
        currentState = makeRuntimeState(makeSnapshot({ ...currentState.snapshot, runs }));
        listeners.forEach((fn) => fn());
        return { ok: true, events: [] };
      }),
    });

    function Harness() {
      const [, force] = React.useReducer((x: number) => x + 1, 0);
      React.useEffect(() => {
        const fn = () => force();
        listeners.add(fn);
        return () => { listeners.delete(fn); };
      }, []);
      const value = buildWorkspaceValue({
        runtime: dynRuntime as unknown as SwitchboardClientRuntime,
        state: currentState,
        selectedProjectId: 'p1',
        selectedRunId: null,
      });
      return (
        <WorkspaceContext.Provider value={value}>
          <FleetTree />
        </WorkspaceContext.Provider>
      );
    }

    const dynRuntime = makeDynamicRuntime();
    render(<Harness />);

    // 初始 N：1 个归档项目 + 1 个未归档项目下的归档对话（排除已归档项目的子对话重复计数）
    fireEvent.click(screen.getByTestId('scope-more-menu-button'));
    expect(screen.getByTestId('scope-archived-manager').textContent).toContain('已归档管理（2）');
    fireEvent.click(screen.getByTestId('scope-archived-manager'));

    const dialog = await screen.findByTestId('archived-items-dialog');
    expect(dialog.textContent).toContain('归档项目甲');
    expect(dialog.textContent).toContain('归档对话甲');
    expect(screen.queryByTestId('archived-run-row-r-hidden')).toBeNull();

    // 恢复对话
    fireEvent.click(screen.getByTestId('archived-run-restore-r-arch'));
    await waitFor(() => expect(dynRuntime.archiveRun).toHaveBeenCalledWith('r-arch', false));
    await waitFor(() => expect(screen.queryByTestId('archived-run-row-r-arch')).toBeNull());
    expect(screen.getByTestId('fleet-run-r-arch')).toBeTruthy();

    // 恢复项目
    fireEvent.click(screen.getByTestId('archived-project-restore-p-arch'));
    await waitFor(() => expect(dynRuntime.archiveProject).toHaveBeenCalledWith('p-arch', false));
    await waitFor(() => expect(screen.queryByTestId('archived-project-row-p-arch')).toBeNull());
    // 父项目恢复后，其子归档对话 r-hidden 按规则进入已归档对话区；恢复后达成真空态
    await waitFor(() => expect(screen.getByTestId('archived-run-row-r-hidden')).toBeTruthy());
    fireEvent.click(screen.getByTestId('archived-run-restore-r-hidden'));
    await waitFor(() => expect(screen.getByTestId('archived-items-empty').textContent).toBe('暂无已归档的项目或对话'));
  });

  it('ArchivedItemsDialog 内联二次确认移除项目（可勾删共享记忆）与删除对话', async () => {
    const archiveProject = vi.fn(async () => ({ ok: true, events: [] }));
    const deleteProject = vi.fn(async () => ({ ok: true, events: [] }));
    const archiveRun = vi.fn(async () => ({ ok: true, events: [] }));
    const deleteRun = vi.fn(async () => ({ ok: true, events: [] }));
    const state = buildState({
      projects: {
        'p-arch': makeProject({ id: 'p-arch', name: '待移除归档项目', archivedAt: TEST_TIME }),
      },
      runs: {
        'r-arch': makeRun({ id: 'r-arch', projectId: 'p-arch', title: '待删除归档对话', archivedAt: TEST_TIME }),
      },
    });
    // 注意：已归档项目下的对话不进入 listArchivedRuns；单独为未归档项目构造归档对话以同时测试两类
    state.snapshot.projects['p-keep'] = makeProject({ id: 'p-keep', name: '未归档宿主' });
    state.snapshot.runs['r-arch']!.projectId = 'p-keep';

    renderWithWorkspace(<FleetTree />, {
      state,
      runtime: { archiveProject, deleteProject, archiveRun, deleteRun } as unknown as SwitchboardClientRuntime,
    });

    fireEvent.click(screen.getByTestId('scope-more-menu-button'));
    expect(screen.getByTestId('scope-archived-manager').textContent).toContain('已归档管理（2）');
    fireEvent.click(screen.getByTestId('scope-archived-manager'));
    await screen.findByTestId('archived-items-dialog');

    fireEvent.click(screen.getByTestId('archived-project-remove-p-arch'));
    const panel = screen.getByTestId('archived-project-confirm-panel-p-arch');
    expect(panel.textContent).toContain('绝对不会删除本地代码仓库目录');
    const cb = screen.getByTestId('archived-project-memory-checkbox-p-arch') as HTMLInputElement;
    expect(cb.checked).toBe(false);
    fireEvent.click(cb);
    fireEvent.click(screen.getByTestId('archived-project-confirm-remove-p-arch'));
    await waitFor(() => expect(deleteProject).toHaveBeenCalledWith('p-arch', { deleteSharedMemory: true }));

    fireEvent.click(screen.getByTestId('archived-run-delete-r-arch'));
    expect(screen.getByTestId('archived-run-confirm-panel-r-arch')).toBeTruthy();
    fireEvent.click(screen.getByTestId('archived-run-confirm-delete-r-arch'));
    await waitFor(() => expect(deleteRun).toHaveBeenCalledWith('r-arch'));
  });
});

describe('FleetTree 项目胶囊 ··· 项目配置入口', () => {
  it('在「归档项目」之前展示「项目配置…」，点击关闭菜单并调用 openProjectConfigDialog(project.id)', async () => {
    const openProjectConfigDialog = vi.fn();
    renderWithWorkspace(<FleetTree />, {
      state: makeRuntimeState(
        makeSnapshot({ projects: { p1: makeProject({ id: 'p1', name: '演示仓库' }) } }),
      ),
      openProjectConfigDialog,
    });

    fireEvent.click(screen.getByTestId('project-menu-button-p1'));
    const menu = screen.getByTestId('project-action-menu-p1');
    const items = Array.from(menu.querySelectorAll('[role="menuitem"]')).map(
      (node) => node.getAttribute('data-testid'),
    );
    expect(items[0]).toBe('project-config-action-p1');
    expect(items[1]).toBe('project-archive-action-p1');
    expect(screen.getByTestId('project-config-action-p1').textContent).toContain('项目配置…');

    fireEvent.click(screen.getByTestId('project-config-action-p1'));
    expect(openProjectConfigDialog).toHaveBeenCalledWith('p1');
    expect(screen.queryByTestId('project-action-menu-p1')).toBeNull();
  });
});
