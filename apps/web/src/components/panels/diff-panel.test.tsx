// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ClientCommand, DiffLineComment } from '@switchboard/contracts';
import type { SwitchboardClientRuntime, RunDiffResponse, CommandResult } from '@switchboard/client-runtime';
import { DiffPanel } from '@/components/panels/DiffPanel';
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

const TASK_DIFF = `diff --git a/src/hello.ts b/src/hello.ts
index 1111111..2222222 100644
--- a/src/hello.ts
+++ b/src/hello.ts
@@ -1,2 +1,3 @@
 export function hello() {
-  return '旧值';
+  return '新值';
+  // 新增注释
 }
`;

function makeRuntimeWithDiff(response: RunDiffResponse) {
  return {
    getRunDiff: vi.fn(async () => response),
  } as unknown as SwitchboardClientRuntime;
}

function makeDiffResponse(): RunDiffResponse {
  return {
    ok: true,
    runId: 'r1',
    baseBranch: 'main',
    integrationBranch: 'collab/run-r1',
    diff: '',
    taskDiffs: [{ taskId: 't1', worktreePath: 'C:/wt/t1', diff: TASK_DIFF }],
  };
}

function makeComment(overrides: Partial<DiffLineComment> = {}): DiffLineComment {
  return {
    id: 'c1',
    projectId: 'p1',
    runId: 'r1',
    taskId: 't1',
    filePath: 'src/hello.ts',
    startLine: 2,
    endLine: 2,
    side: 'NEW',
    body: '请补充单测',
    status: 'DRAFT',
    createdAt: TEST_TIME,
    updatedAt: TEST_TIME,
    ...overrides,
  };
}

function createCommandSpy() {
  const calls: ClientCommand[] = [];
  const sendCommand = vi.fn(
    async (
      command: ClientCommand,
      _options?: { successMessage?: string; errorPrefix?: string },
    ): Promise<CommandResult> => {
      calls.push(command);
      return { ok: true, events: [] };
    },
  );
  return { calls, sendCommand };
}

describe('DiffPanel', () => {
  it('消费真实 /api/runs/:runId/diff 响应，渲染文件路径、行号与新增/删除行', async () => {
    const snapshot = makeSnapshot({
      latestSeq: 3,
      projects: { p1: makeProject() },
      runs: { r1: makeRun() },
      tasks: {
        t1: makeTask({
          id: 't1',
          status: 'RUNNING',
          worktreePath: 'C:/wt/t1',
          branchName: 'task/t1',
        }),
      },
    });
    const runtime = makeRuntimeWithDiff(makeDiffResponse());

    const { container } = renderWithWorkspace(<DiffPanel />, {
      runtime,
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: 't1',
    });

    await waitFor(() => expect(screen.getByText('src/hello.ts')).toBeTruthy());
    expect(runtime.getRunDiff).toHaveBeenCalledWith('r1');
    expect(container.querySelectorAll('[data-diff-kind="add"]').length).toBe(2);
    expect(container.querySelectorAll('[data-diff-kind="del"]').length).toBe(1);
    expect(screen.getByText("return '新值';")).toBeTruthy();
    expect(screen.getByText("return '旧值';")).toBeTruthy();
    expect(container.textContent).toContain('+2 -1');
  });

  it('无变更时展示规范空态，不塞假代码', async () => {
    const snapshot = makeSnapshot({
      latestSeq: 3,
      projects: { p1: makeProject() },
      runs: { r1: makeRun() },
      tasks: { t1: makeTask({ id: 't1', worktreePath: 'C:/wt/t1' }) },
    });
    const runtime = makeRuntimeWithDiff({
      ok: true,
      runId: 'r1',
      baseBranch: 'main',
      integrationBranch: 'collab/run-r1',
      diff: '',
      taskDiffs: [],
    });

    renderWithWorkspace(<DiffPanel />, {
      runtime,
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: 't1',
    });

    await waitFor(() => expect(screen.getByText('暂无代码变更')).toBeTruthy());
    expect(screen.queryByText('src/hello.ts')).toBeNull();
  });

  it('点击行首批注按钮内联展开编辑器，提交发送 diffComment.add（add 行 NEW / del 行 OLD）', async () => {
    const user = userEvent.setup();
    const { calls, sendCommand } = createCommandSpy();
    const snapshot = makeSnapshot({
      latestSeq: 3,
      projects: { p1: makeProject() },
      runs: { r1: makeRun() },
      tasks: { t1: makeTask({ id: 't1', status: 'RUNNING', worktreePath: 'C:/wt/t1' }) },
    });

    renderWithWorkspace(<DiffPanel />, {
      runtime: makeRuntimeWithDiff(makeDiffResponse()),
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: 't1',
      sendCommand,
    });

    await waitFor(() => expect(screen.getByText('src/hello.ts')).toBeTruthy());

    // 新增行（lineIdx=3）使用 NEW 侧行号 2
    await user.click(screen.getByTestId('diff-add-comment-0-3'));
    const editor = screen.getByTestId('diff-comment-editor');
    expect(editor.textContent).toContain('src/hello.ts:2');
    expect(editor.textContent).toContain('NEW 侧');
    await user.type(screen.getByTestId('diff-comment-input'), '请把新值改为可配置项');
    await user.click(screen.getByTestId('diff-comment-save'));

    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual({
      type: 'diffComment.add',
      payload: {
        runId: 'r1',
        taskId: 't1',
        filePath: 'src/hello.ts',
        startLine: 2,
        endLine: 2,
        side: 'NEW',
        codeSnippet: "  return '新值';",
        body: '请把新值改为可配置项',
      },
    });
    await waitFor(() => expect(screen.queryByTestId('diff-comment-editor')).toBeNull());

    // 删除行（lineIdx=2）使用 OLD 侧行号 2
    await user.click(screen.getByTestId('diff-add-comment-0-2'));
    expect(screen.getByTestId('diff-comment-editor').textContent).toContain('OLD 侧');
    expect(screen.getByTestId('diff-comment-editor').textContent).toContain('src/hello.ts:2');
  });

  it('行内渲染 DRAFT / DISPATCHED 批注，仅 DRAFT 可删除并发送 diffComment.remove，无法定位批注收在底部', async () => {
    const user = userEvent.setup();
    const { calls, sendCommand } = createCommandSpy();
    const snapshot = makeSnapshot({
      latestSeq: 3,
      projects: { p1: makeProject() },
      runs: { r1: makeRun() },
      tasks: { t1: makeTask({ id: 't1', status: 'RUNNING', worktreePath: 'C:/wt/t1' }) },
      diffComments: {
        'c-draft': makeComment({
          id: 'c-draft',
          startLine: 3,
          endLine: 3,
          side: 'NEW',
          body: '请补充单测',
          status: 'DRAFT',
        }),
        'c-sent': makeComment({
          id: 'c-sent',
          startLine: 2,
          endLine: 2,
          side: 'OLD',
          body: '旧实现已删除',
          status: 'DISPATCHED',
        }),
        'c-other': makeComment({
          id: 'c-other',
          filePath: 'src/other.ts',
          startLine: 9,
          endLine: 9,
          side: 'NEW',
          body: '其它文件历史批注',
          status: 'DISPATCHED',
        }),
      },
    });

    renderWithWorkspace(<DiffPanel />, {
      runtime: makeRuntimeWithDiff(makeDiffResponse()),
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: 't1',
      sendCommand,
    });

    await waitFor(() => expect(screen.getByTestId('diff-comment-item-c-draft')).toBeTruthy());
    const draftItem = screen.getByTestId('diff-comment-item-c-draft');
    expect(draftItem.textContent).toContain('待打回');
    expect(draftItem.textContent).toContain('src/hello.ts:3 · NEW');
    expect(draftItem.textContent).toContain('请补充单测');

    const sentItem = screen.getByTestId('diff-comment-item-c-sent');
    expect(sentItem.textContent).toContain('已打回');
    expect(sentItem.textContent).toContain('src/hello.ts:2 · OLD');
    expect(screen.queryByTestId('diff-comment-remove-c-sent')).toBeNull();

    const others = screen.getByTestId('diff-other-comments');
    expect(others.textContent).toContain('其它批注');
    expect(others.textContent).toContain('其它文件历史批注');
    expect(screen.getByTestId('diff-comment-item-c-other')).toBeTruthy();

    await user.click(screen.getByTestId('diff-comment-remove-c-draft'));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual({
      type: 'diffComment.remove',
      payload: { runId: 'r1', taskId: 't1', commentId: 'c-draft' },
    });
  });

  it('存在 DRAFT 批注时展示打包打回条，一键发送 diffComment.dispatch', async () => {
    const user = userEvent.setup();
    const { calls, sendCommand } = createCommandSpy();
    const snapshot = makeSnapshot({
      latestSeq: 3,
      projects: { p1: makeProject() },
      runs: { r1: makeRun() },
      tasks: { t1: makeTask({ id: 't1', status: 'RUNNING', worktreePath: 'C:/wt/t1' }) },
      diffComments: {
        'c1': makeComment({ id: 'c1', startLine: 2, side: 'NEW', body: '批注一' }),
        'c2': makeComment({ id: 'c2', startLine: 3, side: 'NEW', body: '批注二' }),
      },
    });

    renderWithWorkspace(<DiffPanel />, {
      runtime: makeRuntimeWithDiff(makeDiffResponse()),
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: 't1',
      sendCommand,
    });

    await waitFor(() => expect(screen.getByTestId('diff-dispatch-bar')).toBeTruthy());
    const bar = screen.getByTestId('diff-dispatch-bar');
    expect(bar.textContent).toContain('待打回批注');
    expect(bar.textContent).toContain('2');
    expect(bar.textContent).toContain('条');
    expect(screen.getByTestId('diff-dispatch-button').textContent).toContain('打包打回 Worker');

    await user.click(screen.getByTestId('diff-dispatch-button'));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual({
      type: 'diffComment.dispatch',
      payload: { runId: 'r1', taskId: 't1', commentIds: ['c1', 'c2'] },
    });
  });

  it('已集成任务展示重开修补提示与「重开修补并打包打回」按钮', async () => {
    const user = userEvent.setup();
    const { calls, sendCommand } = createCommandSpy();
    const snapshot = makeSnapshot({
      latestSeq: 3,
      projects: { p1: makeProject() },
      runs: { r1: makeRun() },
      tasks: { t1: makeTask({ id: 't1', status: 'INTEGRATED', worktreePath: 'C:/wt/t1' }) },
      diffComments: {
        'c1': makeComment({ id: 'c1', startLine: 2, side: 'NEW', body: '返工批注' }),
      },
    });

    renderWithWorkspace(<DiffPanel />, {
      runtime: makeRuntimeWithDiff(makeDiffResponse()),
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: 't1',
      sendCommand,
    });

    await waitFor(() => expect(screen.getByTestId('diff-dispatch-bar')).toBeTruthy());
    expect(screen.getByTestId('diff-dispatch-bar').textContent).toContain(
      '该任务已集成，打包打回将自动重开修补流并重新触发验证与总控验收',
    );
    const button = screen.getByTestId('diff-dispatch-button');
    expect(button.textContent).toContain('重开修补并打包打回');

    await user.click(button);
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual({
      type: 'diffComment.dispatch',
      payload: { runId: 'r1', taskId: 't1', commentIds: ['c1'] },
    });
  });

  it('草稿 / 已取消任务不显示行首批注按钮', async () => {
    const snapshot = makeSnapshot({
      latestSeq: 3,
      projects: { p1: makeProject() },
      runs: { r1: makeRun() },
      tasks: { t1: makeTask({ id: 't1', status: 'DRAFT', worktreePath: 'C:/wt/t1' }) },
    });

    renderWithWorkspace(<DiffPanel />, {
      runtime: makeRuntimeWithDiff(makeDiffResponse()),
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: 't1',
    });

    await waitFor(() => expect(screen.getByText('src/hello.ts')).toBeTruthy());
    expect(screen.queryByTestId('diff-add-comment-0-3')).toBeNull();
  });
});
