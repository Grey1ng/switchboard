// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SwitchboardClientRuntime } from '@switchboard/client-runtime';
import { SimpleWorkbench } from '@/components/SimpleWorkbench';
import { CoordinatorPanel } from '@/components/panels/CoordinatorPanel';
import { DispatchProgressPanel } from '@/components/panels/DispatchProgressPanel';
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

afterEach(() => cleanup());

const RUNTIME_STUB = {
  getProviderCatalog: async () => ({ ok: true, providers: [] }),
  getRunDiff: async (runId: string) => ({
    ok: true,
    runId,
    baseBranch: 'main',
    integrationBranch: 'collab/run-r1',
    diff: '',
    taskDiffs: [],
  }),
} as unknown as SwitchboardClientRuntime;

describe('DispatchProgressPanel 清单模式与单卡详情模式', () => {
  it('清单模式展示派单进度、已完成计数、置顶审批卡、执行配置、TRAE 认领提示与暂停求助红条', async () => {
    const user = userEvent.setup();
    const focusTask = vi.fn();
    const setSelectedTaskId = vi.fn();
    const setInspectedTaskId = vi.fn();
    const setProgressDetailTab = vi.fn();
    const setProgressDrawerOpen = vi.fn();
    const snapshot = makeSnapshot({
      latestSeq: 9,
      projects: { p1: makeProject() },
      runs: { r1: makeRun() },
      tasks: {
        t1: makeTask({
          id: 't1',
          runId: 'r1',
          title: '已集成任务',
          status: 'INTEGRATED',
          providerId: 'agy',
          model: 'gemini-4-neon',
          effort: 'high',
        }),
        t2: makeTask({
          id: 't2',
          runId: 'r1',
          title: 'TRAE 桥接任务',
          status: 'DISPATCHED',
          providerId: 'trae',
          routingReason: '桌面端专用能力',
        }),
        t3: makeTask({
          id: 't3',
          runId: 'r1',
          title: '暂停求助任务',
          status: 'PAUSED_ESCALATED',
          providerId: 'qoderclicn',
          model: 'kmodel',
          effort: 'medium',
          escalationReason: 'CONSECUTIVE_ERROR_LIMIT',
          escalationDetail: '连续报错 3 次',
        }),
      },
      approvals: {
        a1: makeApproval({ id: 'a1', runId: 'r1', taskId: 't1', status: 'PENDING' }),
      },
    });

    renderWithWorkspace(<DispatchProgressPanel />, {
      runtime: RUNTIME_STUB,
      state: makeRuntimeState(snapshot),
      selectedRunId: 'r1',
      selectedTaskId: 't1',
      inspectedTaskId: null,
      progressDetailTab: 'progress',
      focusTask,
      setSelectedTaskId,
      setInspectedTaskId,
      setProgressDetailTab,
      setProgressDrawerOpen,
    });

    expect(screen.getByTestId('progress-completed-count').textContent).toContain('已完成 1 / 3');
    expect(screen.getByTestId('progress-pending-approvals')).toBeTruthy();
    expect(screen.getByTestId('approval-card-a1')).toBeTruthy();

    const t1 = screen.getByTestId('progress-task-t1');
    expect(t1.textContent).toContain('已集成任务');
    expect(t1.textContent).toContain('已集成');
    expect(screen.getByTestId('progress-task-config-t1').textContent).toBe(
      'agy · gemini-4-neon · 高思考',
    );

    const t2 = screen.getByTestId('progress-task-t2');
    expect(screen.getByTestId('progress-trae-claim-t2').textContent).toContain(
      '需在 TRAE 桌面端认领 / 交接',
    );
    expect(t2.textContent).toContain('桌面端专用能力');

    const t3 = screen.getByTestId('progress-task-t3');
    expect(screen.getByTestId('progress-escalated-t3').textContent).toContain('任务已暂停求助');
    expect(screen.getByTestId('progress-escalated-t3').textContent).toContain('连续报错 3 次');
    expect(t3.textContent).toContain('点击进入处理 / 恢复');

    await user.click(t2);
    expect(setSelectedTaskId).toHaveBeenCalledWith('t2');
    expect(focusTask).toHaveBeenCalledWith('t2', 'r1');
    expect(setInspectedTaskId).toHaveBeenCalledWith('t2');
    expect(setProgressDetailTab).toHaveBeenCalledWith('progress');

    await user.click(screen.getByTestId('progress-drawer-close'));
    expect(setProgressDrawerOpen).toHaveBeenCalledWith(false);
  });

  it('无任务时展示温和空态；无待审批时不渲染审批区域', () => {
    renderWithWorkspace(<DispatchProgressPanel />, {
      runtime: RUNTIME_STUB,
      state: makeRuntimeState(
        makeSnapshot({
          latestSeq: 2,
          projects: { p1: makeProject() },
          runs: { r1: makeRun() },
        }),
      ),
      selectedRunId: 'r1',
      inspectedTaskId: null,
    });

    expect(screen.getByTestId('progress-completed-count').textContent).toContain('已完成 0 / 0');
    expect(screen.getByTestId('progress-empty').textContent).toContain(
      '向总控说明需求后，拆解派发的任务进度会实时显示在这里',
    );
    expect(screen.queryByTestId('progress-pending-approvals')).toBeNull();
    expect(screen.queryByTestId('progress-task-list')).toBeNull();
  });

  it('单卡详情：返回列表、标题与状态徽章、底层详情默认收起并可展开，代码改动标签复用 DiffPanel', async () => {
    const user = userEvent.setup();
    const setInspectedTaskId = vi.fn();
    const setProgressDetailTab = vi.fn();
    const setProgressDrawerOpen = vi.fn();
    const snapshot = makeSnapshot({
      latestSeq: 5,
      projects: { p1: makeProject() },
      runs: { r1: makeRun() },
      tasks: {
        t1: makeTask({
          id: 't1',
          runId: 'r1',
          title: '登录接口实现',
          status: 'INTEGRATED',
          branchName: 'task/t1-login',
          worktreePath: 'E:\\worktrees\\r1\\t1',
          activeSessionId: 'sess-t1',
        }),
      },
    });

    const view = renderWithWorkspace(<DispatchProgressPanel />, {
      runtime: RUNTIME_STUB,
      state: makeRuntimeState(snapshot),
      selectedRunId: 'r1',
      selectedTaskId: 't1',
      inspectedTaskId: 't1',
      progressDetailTab: 'progress',
      setInspectedTaskId,
      setProgressDetailTab,
      setProgressDrawerOpen,
    });

    expect(screen.getByTestId('progress-detail-title').textContent).toBe('登录接口实现');
    expect(screen.getByTestId('progress-detail-tabs')).toBeTruthy();
    expect(screen.getByTestId('execution-panel')).toBeTruthy();

    const details = screen.getByTestId('task-technical-details') as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(screen.queryByTestId('task-technical-content')).toBeNull();
    expect(screen.queryByText('task/t1-login')).toBeNull();

    await user.click(within(details).getByText('底层详情（分支 / 隔离目录 / 会话 ID）'));
    expect(details.open).toBe(true);
    const content = screen.getByTestId('task-technical-content');
    expect(content.textContent).toContain('task/t1-login');
    expect(content.textContent).toContain('E:\\worktrees\\r1\\t1');
    expect(content.textContent).toContain('sess-t1');

    await user.click(screen.getByTestId('progress-tab-diff'));
    expect(setProgressDetailTab).toHaveBeenCalledWith('diff');

    await user.click(screen.getByTestId('progress-tab-terminal'));
    expect(setProgressDetailTab).toHaveBeenCalledWith('terminal');

    await user.click(screen.getByTestId('progress-back-to-list'));
    expect(setInspectedTaskId).toHaveBeenCalledWith(null);
    expect(setProgressDetailTab).toHaveBeenCalledWith('progress');
    view.unmount();

    renderWithWorkspace(<DispatchProgressPanel />, {
      runtime: RUNTIME_STUB,
      state: makeRuntimeState(snapshot),
      selectedRunId: 'r1',
      selectedTaskId: 't1',
      inspectedTaskId: 't1',
      progressDetailTab: 'diff',
      setInspectedTaskId,
      setProgressDetailTab,
      setProgressDrawerOpen,
    });
    expect(screen.getByTestId('diff-panel')).toBeTruthy();
  });

  it('SimpleWorkbench 固定三栏：右栏可收起隐藏并恢复展示', () => {
    const snapshot = makeSnapshot({
      latestSeq: 2,
      projects: { p1: makeProject() },
      runs: { r1: makeRun() },
    });
    const open = renderWithWorkspace(<SimpleWorkbench />, {
      runtime: RUNTIME_STUB,
      state: makeRuntimeState(snapshot),
      selectedRunId: 'r1',
      progressDrawerOpen: true,
    });
    expect(screen.getByTestId('simple-workbench')).toBeTruthy();
    expect(screen.getByTestId('coordinator-panel')).toBeTruthy();
    expect(screen.getByTestId('dispatch-progress-panel')).toBeTruthy();
    open.unmount();

    renderWithWorkspace(<SimpleWorkbench />, {
      runtime: RUNTIME_STUB,
      state: makeRuntimeState(snapshot),
      selectedRunId: 'r1',
      progressDrawerOpen: false,
    });
    expect(screen.getByTestId('coordinator-panel')).toBeTruthy();
    expect(screen.queryByTestId('dispatch-progress-panel')).toBeNull();
  });
});

describe('右缘悬浮工具竖条', () => {
  it('竖条常驻四个图标按钮：派单进度开关、代码改动、终端、可回退节点', async () => {
    const user = userEvent.setup();
    const setProgressDrawerOpen = vi.fn();
    const setProgressDetailTab = vi.fn();
    const setInspectedTaskId = vi.fn();
    const setView = vi.fn();
    const openTerminal = vi.fn();
    const openCheckpointsDialog = vi.fn();
    const snapshot = makeSnapshot({
      latestSeq: 2,
      projects: { p1: makeProject() },
      runs: { r1: makeRun() },
    });
    renderWithWorkspace(<SimpleWorkbench />, {
      runtime: RUNTIME_STUB,
      state: makeRuntimeState(snapshot),
      selectedRunId: 'r1',
      progressDrawerOpen: false,
      setProgressDrawerOpen,
      setProgressDetailTab,
      setInspectedTaskId,
      setView,
      openTerminal,
      openCheckpointsDialog,
    });

    expect(screen.getByTestId('floating-tool-rail')).toBeTruthy();
    expect(screen.getByTestId('rail-progress-button')).toBeTruthy();
    expect(screen.getByTestId('rail-diff-button')).toBeTruthy();
    expect(screen.getByTestId('rail-terminal-button')).toBeTruthy();
    expect(screen.getByTestId('rail-checkpoints-button')).toBeTruthy();
    expect(screen.queryByTestId('dispatch-progress-panel')).toBeNull();

    await user.click(screen.getByTestId('toggle-progress-drawer'));
    expect(setInspectedTaskId).toHaveBeenCalledWith(null);
    expect(setProgressDetailTab).toHaveBeenCalledWith('progress');
    expect(setProgressDrawerOpen).toHaveBeenCalledWith(true);

    await user.click(screen.getByTestId('rail-diff-button'));
    expect(setView).toHaveBeenCalledWith('fleet');
    expect(setInspectedTaskId).toHaveBeenLastCalledWith(null);
    expect(setProgressDetailTab).toHaveBeenLastCalledWith('diff');
    expect(setProgressDrawerOpen).toHaveBeenLastCalledWith(true);

    await user.click(screen.getByTestId('rail-terminal-button'));
    expect(openTerminal).toHaveBeenCalledTimes(1);

    await user.click(screen.getByTestId('rail-checkpoints-button'));
    expect(openCheckpointsDialog).toHaveBeenCalledTimes(1);
  });

  it('选中对话有待审批/待验收时竖条派单进度按钮显示微点提醒', () => {
    const withAttention = makeSnapshot({
      latestSeq: 3,
      projects: { p1: makeProject() },
      runs: { r1: makeRun({ status: 'READY_FOR_FINAL_REVIEW' }) },
    });
    const first = renderWithWorkspace(<SimpleWorkbench />, {
      runtime: RUNTIME_STUB,
      state: makeRuntimeState(withAttention),
      selectedRunId: 'r1',
      progressDrawerOpen: false,
    });
    expect(screen.getByTestId('rail-attention-dot')).toBeTruthy();
    first.unmount();

    const calm = makeSnapshot({
      latestSeq: 3,
      projects: { p1: makeProject() },
      runs: { r1: makeRun({ status: 'ACTIVE' }) },
    });
    renderWithWorkspace(<SimpleWorkbench />, {
      runtime: RUNTIME_STUB,
      state: makeRuntimeState(calm),
      selectedRunId: 'r1',
      progressDrawerOpen: false,
    });
    expect(screen.queryByTestId('rail-attention-dot')).toBeNull();
  });
});

describe('CoordinatorPanel 事件驱动内联卡片', () => {
  it('存在草稿任务时在对话底部内联渲染 PlanReviewBar', () => {
    const snapshot = makeSnapshot({
      latestSeq: 4,
      projects: { p1: makeProject({ autoApprovePlan: false }) },
      runs: { r1: makeRun() },
      tasks: { t1: makeTask({ id: 't1', runId: 'r1', status: 'DRAFT' }) },
    });
    renderWithWorkspace(<CoordinatorPanel />, {
      runtime: RUNTIME_STUB,
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
    });
    expect(screen.getByTestId('plan-review-bar')).toBeTruthy();
    expect(screen.getByTestId('coordinator-dispatch-mode').textContent).toBe('计划需确认');
  });

  it('检查点验收卡片：合并到主分支内联确认、切换压缩合并、成功 Toast 与完成态', async () => {
    const user = userEvent.setup();
    const mergeRunLocal = vi.fn(async (runId: string, input: { strategy?: string }) => ({
      ok: true,
      strategy: input.strategy ?? 'merge',
      commitSha: 'abcdef1234567890',
      run: makeRun({ id: runId, status: 'DONE' }),
    }));
    const notify = vi.fn();
    const runtime = {
      ...RUNTIME_STUB,
      mergeRunLocal,
    } as unknown as SwitchboardClientRuntime;
    const snapshot = makeSnapshot({
      latestSeq: 8,
      projects: { p1: makeProject() },
      runs: { r1: makeRun({ status: 'READY_FOR_FINAL_REVIEW' }) },
      tasks: {
        t1: makeTask({ id: 't1', runId: 'r1', status: 'INTEGRATED' }),
        t2: makeTask({ id: 't2', runId: 'r1', status: 'READY_FOR_FINAL_REVIEW' }),
      },
    });

    renderWithWorkspace(<CoordinatorPanel />, {
      runtime,
      notify,
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: null,
    });

    const card = screen.getByTestId('checkpoint-review-card');
    expect(card.textContent).toContain('本轮任务已全部通过验证与总控验收（2 项完成）');
    expect(card.textContent).toContain(
      '如需调整任何细节，直接在下方输入框告诉总控即可，总控会自动派工修改。',
    );
    expect(screen.queryByTestId('checkpoint-merge-confirm')).toBeNull();

    await user.click(screen.getByTestId('checkpoint-merge-local-button'));
    const confirm = screen.getByTestId('checkpoint-merge-confirm');
    expect(confirm).toBeTruthy();
    const strategySelect = screen.getByTestId('checkpoint-merge-strategy');
    expect(strategySelect.getAttribute('role')).toBe('combobox');
    expect(strategySelect.getAttribute('data-value')).toBe('merge');
    expect(strategySelect.textContent).toContain('合并提交 (--no-ff)');

    await user.click(strategySelect);
    expect(screen.getByRole('listbox').textContent).toContain('压缩合并 (Squash)');
    await user.click(screen.getByTestId('checkpoint-merge-strategy-option-squash'));
    expect(strategySelect.getAttribute('data-value')).toBe('squash');
    expect(strategySelect.textContent).toContain('压缩合并 (Squash)');
    await user.click(screen.getByTestId('checkpoint-merge-confirm-button'));
    await waitFor(() =>
      expect(mergeRunLocal).toHaveBeenCalledWith('r1', {
        strategy: 'squash',
        completeRun: true,
      }),
    );
    await waitFor(() => expect(notify).toHaveBeenCalledWith('success', '已合并到主分支'));
    expect(screen.getByTestId('checkpoint-merge-result').textContent).toContain('压缩合并 (Squash)');
    expect(screen.getByTestId('checkpoint-merge-result').textContent).toContain('abcdef1234');
  });

  it('合并失败时清晰提示主工作区未提交修改与冲突错误', async () => {
    const user = userEvent.setup();
    const notify = vi.fn();
    const dirtyRuntime = {
      ...RUNTIME_STUB,
      mergeRunLocal: vi.fn(async () => {
        throw new Error('MAIN_WORKTREE_DIRTY: 主工作区存在未提交修改');
      }),
    } as unknown as SwitchboardClientRuntime;
    const snapshot = makeSnapshot({
      latestSeq: 8,
      projects: { p1: makeProject() },
      runs: { r1: makeRun({ status: 'READY_FOR_FINAL_REVIEW' }) },
      tasks: { t1: makeTask({ id: 't1', runId: 'r1', status: 'INTEGRATED' }) },
    });

    const view = renderWithWorkspace(<CoordinatorPanel />, {
      runtime: dirtyRuntime,
      notify,
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: null,
    });

    await user.click(screen.getByTestId('checkpoint-merge-local-button'));
    await user.click(screen.getByTestId('checkpoint-merge-confirm-button'));
    await waitFor(() => expect(screen.getByTestId('checkpoint-merge-error')).toBeTruthy());
    expect(screen.getByTestId('checkpoint-merge-error').textContent).toContain(
      '主工作区存在未提交修改',
    );
    expect(notify).toHaveBeenCalledWith('error', '合并到主分支失败');
    view.unmount();

    const conflictRuntime = {
      ...RUNTIME_STUB,
      mergeRunLocal: vi.fn(async () => {
        throw new Error('BASE_SYNC_CONFLICT: README.md 存在冲突');
      }),
    } as unknown as SwitchboardClientRuntime;
    renderWithWorkspace(<CoordinatorPanel />, {
      runtime: conflictRuntime,
      notify,
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: null,
    });
    await user.click(screen.getByTestId('checkpoint-merge-local-button'));
    await user.click(screen.getByTestId('checkpoint-merge-confirm-button'));
    await waitFor(() =>
      expect(screen.getByTestId('checkpoint-merge-error').textContent).toContain('合并冲突'),
    );
  });

  it('检查点验收卡片：查看代码改动打开右栏 diff 标签，提 PR 跳转 issues；PR_OPEN 状态仍展示', async () => {
    const user = userEvent.setup();
    const setSelectedTaskId = vi.fn();
    const setInspectedTaskId = vi.fn();
    const setProgressDetailTab = vi.fn();
    const setProgressDrawerOpen = vi.fn();
    const setView = vi.fn();
    const snapshot = makeSnapshot({
      latestSeq: 8,
      projects: { p1: makeProject() },
      runs: {
        r1: makeRun({
          status: 'PR_OPEN',
          prNumber: 42,
          prUrl: 'https://github.com/acme/demo/pull/42',
          prStatus: 'CHECKS_PASSING',
        }),
      },
      tasks: {
        t1: makeTask({ id: 't1', runId: 'r1', status: 'INTEGRATED' }),
      },
    });

    renderWithWorkspace(<CoordinatorPanel />, {
      runtime: RUNTIME_STUB,
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: null,
      setSelectedTaskId,
      setInspectedTaskId,
      setProgressDetailTab,
      setProgressDrawerOpen,
      setView,
    });

    expect(screen.getByTestId('checkpoint-review-card')).toBeTruthy();
    await user.click(screen.getByTestId('checkpoint-view-diff-button'));
    expect(setSelectedTaskId).toHaveBeenCalledWith('t1');
    expect(setInspectedTaskId).toHaveBeenCalledWith('t1');
    expect(setProgressDetailTab).toHaveBeenCalledWith('diff');
    expect(setProgressDrawerOpen).toHaveBeenCalledWith(true);

    await user.click(screen.getByTestId('checkpoint-open-pr-button'));
    expect(setView).toHaveBeenCalledWith('issues');
  });
});
