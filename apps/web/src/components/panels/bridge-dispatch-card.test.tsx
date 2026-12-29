// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ExternalBridgeTask } from '@switchboard/contracts';
import type { SwitchboardClientRuntime } from '@switchboard/client-runtime';
import { BridgeDispatchCard } from '@/components/panels/BridgeDispatchCard';
import { TaskExecutionPanel } from '@/components/panels/TaskExecutionPanel';
import {
  makeProject,
  makeRun,
  makeRuntimeState,
  makeSnapshot,
  makeTask,
  renderWithWorkspace,
  TEST_TIME,
} from '@/test-utils';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => cleanup());

function makeBridgeTask(overrides: Partial<ExternalBridgeTask> = {}): ExternalBridgeTask {
  return {
    taskId: 't1',
    runId: 'r1',
    projectId: 'p1',
    providerId: 'trae',
    taskTitle: 'TRAE 桥接任务',
    worktreePath: 'E:/wt/trae-task',
    branchName: 'task/trae-task',
    status: 'AWAITING_CLAIM',
    mcpUrl: 'http://127.0.0.1:4310/mcp',
    bridgeCommand: 'node',
    bridgeArgs: ['stdio-bridge.js'],
    mcpTokenHint: 'abcd...wxyz',
    bridgeConfigJson: '{"mcpServers":{"switchboard-bridge":{"command":"node"}}}',
    promptText: '请在 TRAE 桌面端完成需求实现并本地 git commit',
    createdAt: TEST_TIME,
    updatedAt: TEST_TIME,
    ...overrides,
  };
}

function makeBridgeRuntime(overrides: Partial<Record<string, unknown>> = {}) {
  const listBridgeTasks = vi.fn(async () => ({
    ok: true,
    tasks: [makeBridgeTask()],
  }));
  const claimBridgeTask = vi.fn(async (taskId: string) => ({
    ok: true,
    task: makeBridgeTask({ taskId, status: 'CLAIMED', claimedAt: TEST_TIME }),
  }));
  const submitBridgeHandoff = vi.fn(
    async (taskId: string, input: { summary: string; content?: string }) => ({
      ok: true,
      task: makeBridgeTask({
        taskId,
        status: 'SUBMITTED',
        submittedAt: TEST_TIME,
      }),
      handoffPath: `handoffs/${taskId}.md`,
      summary: input.summary,
    }),
  );
  return {
    runtime: {
      listBridgeTasks,
      claimBridgeTask,
      submitBridgeHandoff,
      getProjectMemory: vi.fn(async () => ({
        ok: true,
        projectId: 'p1',
        memories: [],
        handoffs: [],
      })),
      ...overrides,
    } as unknown as SwitchboardClientRuntime,
    listBridgeTasks,
    claimBridgeTask,
    submitBridgeHandoff,
  };
}

function mockClipboard() {
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
  return writeText;
}

describe('BridgeDispatchCard TRAE 桌面端桥接派单卡', () => {
  it('预派发态展示前置说明且不请求桥接任务接口', () => {
    const { runtime, listBridgeTasks } = makeBridgeRuntime();
    renderWithWorkspace(
      <BridgeDispatchCard task={makeTask({ providerId: 'trae', status: 'DRAFT' })} />,
      { runtime },
    );
    const card = screen.getByTestId('bridge-pre-dispatch');
    expect(card.textContent).toContain('该任务将由 TRAE 桌面端桥接执行');
    expect(card.textContent).toContain('批准计划并派发后');
    expect(listBridgeTasks).not.toHaveBeenCalled();
  });

  it('非 TRAE 任务零渲染零调用', () => {
    const { runtime, listBridgeTasks } = makeBridgeRuntime();
    const { container } = renderWithWorkspace(
      <BridgeDispatchCard task={makeTask({ providerId: 'agy', status: 'RUNNING' })} />,
      { runtime },
    );
    expect(container.textContent).toBe('');
    expect(listBridgeTasks).not.toHaveBeenCalled();
  });

  it('AWAITING_CLAIM 展示隔离路径/指令/默认折叠的 MCP 配置与脱敏令牌，支持一键复制并认领转为 CLAIMED', async () => {
    const user = userEvent.setup();
    const { runtime, claimBridgeTask } = makeBridgeRuntime();
    const notify = vi.fn();
    const openTerminal = vi.fn();
    const writeText = mockClipboard();
    const task = makeTask({ id: 't1', providerId: 'trae', status: 'RUNNING' });
    renderWithWorkspace(<BridgeDispatchCard task={task} />, {
      runtime,
      notify,
      openTerminal,
    });

    await waitFor(() => expect(screen.getByTestId('bridge-dispatch-card')).toBeTruthy());
    expect(screen.getByTestId('bridge-status-badge').textContent).toBe('待认领');
    expect(screen.getByTestId('bridge-worktree-path').textContent).toBe('E:/wt/trae-task');
    expect(screen.getByTestId('bridge-branch-name').textContent).toBe('task/trae-task');
    expect(screen.getByTestId('bridge-token-hint').textContent).toBe('abcd...wxyz');
    // MCP 配置 JSON 与派单指令默认折叠防肩窥
    expect(screen.queryByTestId('bridge-mcp-preview')).toBeNull();
    expect(screen.queryByTestId('bridge-prompt-preview')).toBeNull();
    expect(document.body.textContent).not.toContain('mcpServers');

    // 展开 MCP 预览与指令全文
    await user.click(screen.getByTestId('bridge-toggle-mcp-preview'));
    expect(screen.getByTestId('bridge-mcp-preview').textContent).toContain('switchboard-bridge');
    await user.click(screen.getByTestId('bridge-toggle-prompt'));
    expect(screen.getByTestId('bridge-prompt-preview').textContent).toContain('本地 git commit');

    // 一键复制路径 / 指令 / MCP 配置
    await user.click(screen.getByTestId('bridge-copy-worktree'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('E:/wt/trae-task'));
    await waitFor(() =>
      expect(notify).toHaveBeenCalledWith('success', '已复制隔离 Worktree 路径'),
    );
    await user.click(screen.getByTestId('bridge-copy-prompt'));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        '请在 TRAE 桌面端完成需求实现并本地 git commit',
      ),
    );
    await user.click(screen.getByTestId('bridge-copy-mcp-config'));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        '{"mcpServers":{"switchboard-bridge":{"command":"node"}}}',
      ),
    );
    await user.click(screen.getByTestId('bridge-open-terminal'));
    expect(openTerminal).toHaveBeenCalledWith({ scope: 'worktree', taskId: 't1' });

    // 标记已认领 → CLAIMED
    await user.click(screen.getByTestId('bridge-claim-button'));
    await waitFor(() => expect(claimBridgeTask).toHaveBeenCalledWith('t1'));
    await waitFor(() => expect(screen.getByTestId('bridge-status-badge').textContent).toBe('已认领执行中'));
    expect(notify).toHaveBeenCalledWith('success', '已标记 TRAE 桥接任务为执行中');
    // 认领后仍保留提交交接表单
    expect(screen.getByTestId('bridge-handoff-form')).toBeTruthy();
  });

  it('填写交接摘要提交交接单调用 submitBridgeHandoff 并转为 SUBMITTED 成功横幅', async () => {
    const user = userEvent.setup();
    const { runtime, submitBridgeHandoff } = makeBridgeRuntime({
      listBridgeTasks: vi.fn(async () => ({
        ok: true,
        tasks: [makeBridgeTask({ status: 'CLAIMED', claimedAt: TEST_TIME })],
      })),
    });
    const notify = vi.fn();
    const task = makeTask({ id: 't1', providerId: 'trae', status: 'RUNNING' });
    renderWithWorkspace(<BridgeDispatchCard task={task} />, { runtime, notify });

    await waitFor(() => expect(screen.getByTestId('bridge-handoff-form')).toBeTruthy());
    expect(screen.getByTestId('bridge-status-badge').textContent).toBe('已认领执行中');

    // 未填必填摘要时就地提示
    await user.click(screen.getByTestId('bridge-handoff-submit'));
    expect(screen.getByTestId('bridge-handoff-error').textContent).toBe('请填写交接摘要');
    expect(submitBridgeHandoff).not.toHaveBeenCalled();

    await user.type(
      screen.getByTestId('bridge-handoff-summary'),
      '已在 TRAE 完成需求实现并本地 commit',
    );
    await user.type(screen.getByTestId('bridge-handoff-content'), '改动 2 个文件，pnpm test 通过');
    await user.click(screen.getByTestId('bridge-handoff-submit'));

    await waitFor(() =>
      expect(submitBridgeHandoff).toHaveBeenCalledWith('t1', {
        summary: '已在 TRAE 完成需求实现并本地 commit',
        content: '改动 2 个文件，pnpm test 通过',
      }),
    );
    await waitFor(() => expect(screen.getByTestId('bridge-submitted-banner')).toBeTruthy());
    expect(screen.getByTestId('bridge-status-badge').textContent).toBe('已交接待验收');
    expect(screen.getByTestId('bridge-submitted-banner').textContent).toContain(
      'TRAE 桥接交接已提交，Switchboard 正在或已完成自动验证、总控验收与合入。',
    );
    expect(notify).toHaveBeenCalledWith(
      'success',
      '已提交桥接交接，已进入自动验证与总控验收',
    );
    expect(screen.queryByTestId('bridge-handoff-form')).toBeNull();
  });

  it('认领与提交失败时展示错误提示并弹出错误 Toast', async () => {
    const user = userEvent.setup();
    const notify = vi.fn();
    const { runtime } = makeBridgeRuntime({
      claimBridgeTask: vi.fn(async () => {
        throw new Error('令牌已过期');
      }),
    });
    const task = makeTask({ id: 't1', providerId: 'trae', status: 'RUNNING' });
    renderWithWorkspace(<BridgeDispatchCard task={task} />, { runtime, notify });

    await waitFor(() => expect(screen.getByTestId('bridge-claim-button')).toBeTruthy());
    await user.click(screen.getByTestId('bridge-claim-button'));
    await waitFor(() => expect(screen.getByTestId('bridge-error')).toBeTruthy());
    expect(screen.getByTestId('bridge-error').textContent).toContain('认领失败：令牌已过期');
    expect(notify).toHaveBeenCalledWith('error', '认领失败：令牌已过期');

    cleanup();
    const notify2 = vi.fn();
    const { runtime: runtime2 } = makeBridgeRuntime({
      listBridgeTasks: vi.fn(async () => ({
        ok: true,
        tasks: [makeBridgeTask({ status: 'CLAIMED', claimedAt: TEST_TIME })],
      })),
      submitBridgeHandoff: vi.fn(async () => {
        throw new Error('网络中断');
      }),
    });
    renderWithWorkspace(<BridgeDispatchCard task={task} />, {
      runtime: runtime2,
      notify: notify2,
    });
    await waitFor(() => expect(screen.getByTestId('bridge-handoff-form')).toBeTruthy());
    await user.type(screen.getByTestId('bridge-handoff-summary'), '已本地 commit');
    await user.click(screen.getByTestId('bridge-handoff-submit'));
    await waitFor(() => expect(screen.getByTestId('bridge-handoff-error')).toBeTruthy());
    expect(screen.getByTestId('bridge-handoff-error').textContent).toContain('提交失败：网络中断');
    expect(notify2).toHaveBeenCalledWith('error', '提交桥接交接失败：网络中断');
  });

  it('任务执行流挂载完整桥接卡', async () => {
    const { runtime } = makeBridgeRuntime();
    const snapshot = makeSnapshot({
      latestSeq: 5,
      projects: { p1: makeProject() },
      runs: { r1: makeRun() },
      tasks: {
        t1: makeTask({
          id: 't1',
          title: 'TRAE 桥接任务',
          status: 'RUNNING',
          providerId: 'trae',
          worktreePath: 'E:/wt/trae-task',
          branchName: 'task/trae-task',
        }),
      },
    });
    const state = makeRuntimeState(snapshot);
    renderWithWorkspace(<TaskExecutionPanel />, {
      runtime,
      state,
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: 't1',
    });
    await waitFor(() => expect(screen.getByTestId('bridge-dispatch-card')).toBeTruthy());
    expect(screen.getByTestId('bridge-handoff-form')).toBeTruthy();
  });
});
