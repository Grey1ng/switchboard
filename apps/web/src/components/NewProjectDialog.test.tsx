// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ClientCommand } from '@switchboard/contracts';
import type { CommandResult, SwitchboardClientRuntime } from '@switchboard/client-runtime';
import { NewProjectDialog } from '@/components/NewProjectDialog';
import {
  makeProject,
  makeRuntimeState,
  makeSnapshot,
  makeStrategy,
  renderWithWorkspace,
} from '@/test-utils';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  cleanup();
  delete window.switchboardDesktop;
});

function makeRuntime(overrides: Partial<Record<string, unknown>> = {}) {
  const runtime = {
    pickFolder: vi.fn(async () => ({ ok: true, cancelled: true })),
    inspectFolder: vi.fn(async (folderPath: string) => ({
      ok: true,
      path: folderPath,
      exists: true,
      isDirectory: true,
      name: 'demo-repo',
      isGitRepo: true,
      gitRoot: folderPath,
      defaultBranch: 'main',
      currentBranch: 'main',
      hasUncommittedChanges: false,
      hasCommits: true,
    })),
    initGit: vi.fn(async (folderPath: string, defaultBranch = 'main') => ({
      ok: true,
      initialized: true,
      alreadyGitRepo: false,
      path: folderPath,
      exists: true,
      isDirectory: true,
      name: 'plain-dir',
      isGitRepo: true,
      gitRoot: folderPath,
      defaultBranch,
      currentBranch: defaultBranch,
      hasUncommittedChanges: false,
      hasCommits: false,
    })),
    ...overrides,
  };
  return runtime as unknown as SwitchboardClientRuntime & {
    pickFolder: ReturnType<typeof vi.fn>;
    inspectFolder: ReturnType<typeof vi.fn>;
    initGit: ReturnType<typeof vi.fn>;
  };
}

function setupSnapshot() {
  const s1 = makeStrategy({ id: 's-def', name: '默认多引擎协作', isDefault: true });
  const s2 = makeStrategy({
    id: 's-fast',
    name: '极速执行组合',
    isDefault: false,
    coordinatorProvider: 'qoderclicn',
    availableProviders: ['qoderclicn', 'doubao'],
    createdAt: '2026-12-28T00:00:00.000Z',
  });
  return makeSnapshot({ strategies: { [s2.id]: s2, [s1.id]: s1 } });
}

describe('NewProjectDialog 极简一屏新建项目', () => {
  it('默认预选全局默认策略并只展示 CLI 组合摘要，移除白名单/权限/验证命令/镜像开关，提交携带 strategyId', async () => {
    const user = userEvent.setup();
    const calls: ClientCommand[] = [];
    const clearNewProjectDraft = vi.fn();
    const onOpenChange = vi.fn();
    const createdProject = makeProject({ id: 'p-new', name: 'demo-app' });
    const sendCommand = vi.fn(async (command: ClientCommand): Promise<CommandResult> => {
      calls.push(command);
      return {
        ok: true,
        events: [{ type: 'project.created', payload: { project: createdProject } } as never],
      };
    });
    const pickedPath = 'E:/work/demo-app';
    const runtime = makeRuntime({
      pickFolder: vi.fn(async () => ({
        ok: true,
        cancelled: false,
        path: pickedPath,
        inspection: {
          path: pickedPath,
          exists: true,
          isDirectory: true,
          name: 'demo-app',
          isGitRepo: true,
          gitRoot: pickedPath,
          defaultBranch: 'develop',
          currentBranch: 'develop',
          hasUncommittedChanges: true,
          hasCommits: true,
        },
      })),
    });
    const setSelectedProjectId = vi.fn();

    renderWithWorkspace(<NewProjectDialog open onOpenChange={onOpenChange} />, {
      runtime,
      sendCommand,
      clearNewProjectDraft,
      setSelectedProjectId,
      state: makeRuntimeState(setupSnapshot()),
    });

    expect(screen.queryByTestId('new-project-permission')).toBeNull();
    expect(screen.queryByTestId('new-project-auto-approve')).toBeNull();
    expect(screen.queryByTestId('new-project-verify')).toBeNull();
    expect(screen.queryByTestId('allowed-models-section')).toBeNull();
    expect(document.querySelector('select')).toBeNull();

    const select = screen.getByTestId('new-project-strategy-select');
    expect(select.getAttribute('data-value')).toBe('s-def');
    expect(screen.getByTestId('new-project-strategy-cli-summary').textContent).toContain(
      '总控：Antigravity CLI',
    );
    expect(screen.getByTestId('new-project-strategy-cli-summary').textContent).toContain('执行池：');

    // 下拉中展示默认胶囊，选项每项右侧带详情按钮
    await user.click(select);
    expect(screen.getByTestId('new-project-strategy-select-option-s-def').textContent).toContain('默认');
    expect(screen.getByTestId('strategy-option-detail-s-fast')).toBeTruthy();
    await user.keyboard('{Escape}');

    await user.click(screen.getByTestId('new-project-pick-folder'));
    await waitFor(() =>
      expect((screen.getByTestId('new-project-repo') as HTMLInputElement).value).toBe(pickedPath),
    );
    expect((screen.getByTestId('new-project-name') as HTMLInputElement).value).toBe('demo-app');
    expect((screen.getByTestId('new-project-branch') as HTMLInputElement).value).toBe('develop');
    expect(screen.getByTestId('folder-status-git-ready').textContent).toContain('Git 仓库已就绪');
    expect(screen.getByTestId('folder-note-dirty').textContent).toContain('未提交改动');

    // 手动改过基准分支后不被后续目录检测覆盖
    await user.clear(screen.getByTestId('new-project-branch'));
    await user.type(screen.getByTestId('new-project-branch'), 'custom-base');
    await user.click(screen.getByTestId('new-project-inspect-folder'));
    await waitFor(() => expect(runtime.inspectFolder).toHaveBeenCalled());
    expect((screen.getByTestId('new-project-branch') as HTMLInputElement).value).toBe('custom-base');

    // 切换到另一策略并创建
    await user.click(select);
    await user.click(screen.getByTestId('new-project-strategy-select-option-s-fast'));
    expect(screen.getByTestId('new-project-strategy-cli-summary').textContent).toContain(
      '总控：Qoder CN CLI',
    );

    await user.click(screen.getByTestId('new-project-submit'));
    await waitFor(() => expect(calls).toHaveLength(1));
    const payload = calls[0]!.payload as Record<string, unknown>;
    expect(calls[0]!.type).toBe('project.create');
    expect(payload).toMatchObject({
      name: 'demo-app',
      repoPath: pickedPath,
      defaultBaseBranch: 'custom-base',
      strategyId: 's-fast',
      verifyCommands: [],
      syncMemoryToRepo: false,
    });
    await waitFor(() => expect(setSelectedProjectId).toHaveBeenCalledWith('p-new'));
    expect(clearNewProjectDraft).toHaveBeenCalled();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('点击选项右侧详情按钮只保存草稿并跳转设置，不改选中策略、不关闭外层弹窗；右侧「查看详情」按钮跳转当前选中策略', async () => {
    const user = userEvent.setup();
    const openStrategyInSettings = vi.fn();
    const onOpenChange = vi.fn();
    const runtime = makeRuntime();
    const snapshot = setupSnapshot();

    renderWithWorkspace(<NewProjectDialog open onOpenChange={onOpenChange} />, {
      runtime,
      openStrategyInSettings,
      state: makeRuntimeState(snapshot),
    });

    fireEvent.change(screen.getByTestId('new-project-repo'), { target: { value: 'E:/work/my-dir' } });
    fireEvent.change(screen.getByTestId('new-project-name'), { target: { value: '我的草稿' } });
    fireEvent.change(screen.getByTestId('new-project-branch'), { target: { value: 'trunk' } });

    const select = screen.getByTestId('new-project-strategy-select');
    await user.click(select);
    await user.click(screen.getByTestId('strategy-option-detail-s-fast'));

    expect(openStrategyInSettings).toHaveBeenCalledTimes(1);
    expect(openStrategyInSettings).toHaveBeenCalledWith('s-fast', {
      fromNewProjectDraft: {
        repoPath: 'E:/work/my-dir',
        name: '我的草稿',
        baseBranch: 'trunk',
        strategyId: 's-def',
        returnToNewProject: true,
      },
    });
    expect(select.getAttribute('data-value')).toBe('s-def');
    expect(screen.getByTestId('outer-new-project-dialog')).toBeTruthy();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    await user.keyboard('{Escape}');

    openStrategyInSettings.mockClear();
    await user.click(screen.getByTestId('new-project-strategy-detail'));
    expect(openStrategyInSettings).toHaveBeenCalledWith(
      's-def',
      expect.objectContaining({
        fromNewProjectDraft: expect.objectContaining({ strategyId: 's-def' }),
      }),
    );
  });

  it('草稿恢复：repoPath/name/baseBranch 原样回填，目标策略被删时回落默认策略；显式取消清空草稿', async () => {
    const user = userEvent.setup();
    const clearNewProjectDraft = vi.fn();
    const onOpenChange = vi.fn();
    renderWithWorkspace(<NewProjectDialog open onOpenChange={onOpenChange} />, {
      runtime: makeRuntime(),
      clearNewProjectDraft,
      state: makeRuntimeState(setupSnapshot()),
      newProjectDraft: {
        repoPath: 'E:/work/draft-repo',
        name: '草稿名称',
        baseBranch: 'release',
        strategyId: 's-missing',
        returnToNewProject: true,
      },
    });

    await waitFor(() =>
      expect((screen.getByTestId('new-project-repo') as HTMLInputElement).value).toBe(
        'E:/work/draft-repo',
      ),
    );
    expect((screen.getByTestId('new-project-name') as HTMLInputElement).value).toBe('草稿名称');
    expect((screen.getByTestId('new-project-branch') as HTMLInputElement).value).toBe('release');
    expect(screen.getByTestId('new-project-strategy-select').getAttribute('data-value')).toBe('s-def');

    await user.click(screen.getByTestId('new-project-cancel'));
    expect(clearNewProjectDraft).toHaveBeenCalled();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('草稿中的策略仍存在时优先选中草稿策略', async () => {
    renderWithWorkspace(<NewProjectDialog open onOpenChange={() => undefined} />, {
      runtime: makeRuntime(),
      state: makeRuntimeState(setupSnapshot()),
      newProjectDraft: {
        repoPath: 'E:/work/draft-repo',
        name: '草稿名称',
        baseBranch: 'main',
        strategyId: 's-fast',
        returnToNewProject: true,
      },
    });
    await waitFor(() =>
      expect(screen.getByTestId('new-project-strategy-select').getAttribute('data-value')).toBe('s-fast'),
    );
  });

  it('非 Git 目录禁用提交并可一键初始化 Git；空目录不存在报错；策略为空时提供去设置创建入口', async () => {
    const user = userEvent.setup();
    const plainPath = 'E:/work/plain-dir';
    const runtime = makeRuntime({
      pickFolder: vi.fn(async () => ({
        ok: true,
        cancelled: false,
        path: plainPath,
        inspection: {
          path: plainPath,
          exists: true,
          isDirectory: true,
          name: 'plain-dir',
          isGitRepo: false,
          hasUncommittedChanges: false,
          hasCommits: false,
        },
      })),
    });
    renderWithWorkspace(<NewProjectDialog open onOpenChange={() => undefined} />, {
      runtime,
      state: makeRuntimeState(setupSnapshot()),
    });
    await user.click(screen.getByTestId('new-project-pick-folder'));
    await waitFor(() => expect(screen.getByTestId('folder-status-non-git')).toBeTruthy());
    expect((screen.getByTestId('new-project-submit') as HTMLButtonElement).disabled).toBe(true);
    await user.click(screen.getByTestId('new-project-init-git'));
    await waitFor(() => expect(screen.getByTestId('folder-status-git-ready')).toBeTruthy());
    expect(screen.getByTestId('folder-note-no-commits').textContent).toContain('尚未有初始 commit');
    expect((screen.getByTestId('new-project-submit') as HTMLButtonElement).disabled).toBe(false);
    cleanup();

    const missingRuntime = makeRuntime({
      inspectFolder: vi.fn(async (folderPath: string) => ({
        ok: true,
        path: folderPath,
        exists: false,
        isDirectory: false,
        name: 'missing',
        isGitRepo: false,
      })),
    });
    renderWithWorkspace(<NewProjectDialog open onOpenChange={() => undefined} />, {
      runtime: missingRuntime,
      state: makeRuntimeState(setupSnapshot()),
    });
    fireEvent.change(screen.getByTestId('new-project-repo'), { target: { value: 'E:/missing' } });
    await user.click(screen.getByTestId('new-project-inspect-folder'));
    await waitFor(() => expect(screen.getByTestId('folder-status-error')).toBeTruthy());
    expect((screen.getByTestId('new-project-submit') as HTMLButtonElement).disabled).toBe(true);
    cleanup();

    const openStrategyInSettings = vi.fn();
    renderWithWorkspace(<NewProjectDialog open onOpenChange={() => undefined} />, {
      runtime: makeRuntime(),
      state: makeRuntimeState(makeSnapshot({ strategies: {} })),
      openStrategyInSettings,
    });
    expect(screen.getByTestId('new-project-no-strategy')).toBeTruthy();
    expect((screen.getByTestId('new-project-submit') as HTMLButtonElement).disabled).toBe(true);
    await user.click(screen.getByTestId('new-project-go-create-strategy'));
    expect(openStrategyInSettings).toHaveBeenCalledWith(
      '',
      expect.objectContaining({
        fromNewProjectDraft: expect.objectContaining({ strategyId: '', returnToNewProject: true }),
      }),
    );
  });

  it('桌面态优先调用 window.switchboardDesktop.pickFolder 回填目录', async () => {
    const user = userEvent.setup();
    const pickedPath = 'E:/desktop-pick/桌面项目';
    const desktopPickFolder = vi.fn(async () => ({ cancelled: false, path: pickedPath }));
    window.switchboardDesktop = {
      isDesktop: true,
      platform: 'win32',
      getConnection: vi.fn(async () => ({ serverUrl: 'http://127.0.0.1:4310', token: 'tok' })),
      pickFolder: desktopPickFolder,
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
    const runtime = makeRuntime();
    renderWithWorkspace(<NewProjectDialog open onOpenChange={() => undefined} />, {
      runtime,
      state: makeRuntimeState(setupSnapshot()),
    });

    await user.click(screen.getByTestId('new-project-pick-folder'));
    await waitFor(() =>
      expect((screen.getByTestId('new-project-repo') as HTMLInputElement).value).toBe(pickedPath),
    );
    expect(desktopPickFolder).toHaveBeenCalled();
    expect(runtime.pickFolder).not.toHaveBeenCalled();
    expect((screen.getByTestId('new-project-name') as HTMLInputElement).value).toBe('demo-repo');
  });
});
