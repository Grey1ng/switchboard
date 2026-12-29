// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { CoordinatorPanel } from '@/components/panels/CoordinatorPanel';
import { PlanReviewBar } from '@/components/panels/PlanReviewBar';
import { TaskExecutionPanel } from '@/components/panels/TaskExecutionPanel';
import {
  makeProject,
  makeReviewCycle,
  makeRun,
  makeRuntimeState,
  makeSnapshot,
  makeTask,
  renderWithWorkspace,
  TEST_TIME,
} from '@/test-utils';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => cleanup());

describe('选派理由与总控验收记录可视化', () => {
  it('PlanReviewBar 渲染每张草稿卡的 routingReason', () => {
    const drafts = [
      makeTask({
        id: 't1',
        title: '接入文件夹选择器',
        routingReason: '涉及 Windows 原生目录选择与表单联动，交给 Qoder CN CLI 执行',
      }),
      makeTask({ id: 't2', title: '补充单测', dependsOn: ['t1'] }),
    ];
    renderWithWorkspace(<PlanReviewBar runId="r1" drafts={drafts} />);
    expect(screen.getByTestId('plan-routing-reason-t1').textContent).toContain(
      '选派理由：涉及 Windows 原生目录选择与表单联动，交给 Qoder CN CLI 执行',
    );
    expect(screen.queryByTestId('plan-routing-reason-t2')).toBeNull();
  });

  it('TaskExecutionPanel 展示 routingReason、进度横幅、验收裁决与换派徽章，并优先消费 taskStreams', () => {
    const snapshot = makeSnapshot({
      latestSeq: 12,
      projects: {
        p1: makeProject({
          coordinatorProvider: 'agy',
          availableProviders: ['agy', 'qoderclicn'],
          autoApprovePlan: true,
        }),
      },
      runs: { r1: makeRun() },
      tasks: {
        t1: makeTask({
          id: 't1',
          title: '接入工作台',
          status: 'IN_REVIEW',
          providerId: 'qoderclicn',
          activeSessionId: 's-old',
          routingReason: '界面改动优先由 Qoder CN CLI 承担',
        }),
      },
      reviewCycles: {
        rc1: makeReviewCycle({
          id: 'rc1',
          taskId: 't1',
          cycleNumber: 1,
          verdict: 'REQUEST_CHANGES',
          reassignProviderId: 'agy',
          verifyCommand: 'pnpm test',
          verifyExitCode: 1,
          summary: '首轮验收打回并换派 Antigravity CLI 返工',
          comments: [
            {
              filePath: 'apps/web/src/App.tsx',
              line: 42,
              severity: 'MAJOR',
              body: '缺少目录检测失败时的错误态',
            },
          ],
        }),
        rc2: makeReviewCycle({
          id: 'rc2',
          taskId: 't1',
          cycleNumber: 2,
          verdict: 'PASS',
          summary: '复核通过，准备合入集成分支',
          comments: [],
        }),
      },
    });

    renderWithWorkspace(<TaskExecutionPanel />, {
      state: makeRuntimeState(snapshot, {
        taskStreams: {
          t1: [
            {
              sessionId: 'acp-worker-new',
              kind: 'assistant_delta',
              text: '来自 taskStreams 的实时回复',
              timestamp: TEST_TIME,
            },
          ],
        },
        streams: {
          's-old': [
            {
              sessionId: 's-old',
              kind: 'assistant_delta',
              text: '来自旧会话 streams 的回复',
              timestamp: TEST_TIME,
            },
          ],
        },
      }),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: 't1',
    });

    const banner = screen.getByTestId('task-progress-banner');
    expect(banner.getAttribute('data-task-status')).toBe('IN_REVIEW');
    expect(banner.textContent).toContain('总控亲自验收中');
    expect(screen.getByTestId('task-routing-reason').textContent).toContain(
      '界面改动优先由 Qoder CN CLI 承担',
    );

    const assistant = screen.getByTestId('worker-assistant-text');
    expect(assistant.textContent).toContain('来自 taskStreams 的实时回复');
    expect(assistant.textContent).not.toContain('来自旧会话 streams 的回复');

    const cycles = screen.getByTestId('review-cycles');
    expect(cycles.textContent).toContain('总控验收记录');
    expect(cycles.textContent).toContain('第 1 轮验收');
    expect(cycles.textContent).toContain('打回返工');
    expect(cycles.textContent).toContain('换派：Antigravity CLI（agy）');
    expect(cycles.textContent).toContain('apps/web/src/App.tsx:42');
    expect(cycles.textContent).toContain('严重');
    expect(cycles.textContent).toContain('缺少目录检测失败时的错误态');
    expect(cycles.textContent).toContain('验证命令：pnpm test · 退出码 1');
    expect(cycles.textContent).toContain('第 2 轮验收');
    expect(cycles.textContent).toContain('复核通过，准备合入集成分支');
    expect(screen.getByTestId('review-verdict-rc2').textContent).toBe('通过');
    expect(screen.getByTestId('review-reassign-rc1').textContent).toContain('agy');
  });

  it('CoordinatorPanel 展示可用 CLI 池、自动批准标识，并优先读取 coordinatorStreams', async () => {
    const snapshot = makeSnapshot({
      latestSeq: 2,
      projects: {
        p1: makeProject({
          coordinatorProvider: 'qoderclicn',
          availableProviders: ['agy', 'qoderclicn'],
          autoApprovePlan: true,
        }),
      },
      runs: { r1: makeRun() },
      sessions: {
        's-coord': {
          id: 's-coord',
          projectId: 'p1',
          runId: 'r1',
          role: 'COORDINATOR',
          providerId: 'qoderclicn',
          cwd: 'E:/wt/coord',
          status: 'RUNNING',
          lastActivityAt: TEST_TIME,
          createdAt: TEST_TIME,
          updatedAt: TEST_TIME,
        },
      },
    });
    renderWithWorkspace(<CoordinatorPanel />, {
      state: makeRuntimeState(snapshot, {
        coordinatorStreams: {
          r1: [
            {
              sessionId: 'acp-coord',
              kind: 'assistant_delta',
              text: '总控来自 coordinatorStreams 的实时回复',
              timestamp: TEST_TIME,
            },
          ],
        },
        streams: {
          's-coord': [
            {
              sessionId: 's-coord',
              kind: 'assistant_delta',
              text: '来自旧会话 streams 的回复',
              timestamp: TEST_TIME,
            },
          ],
        },
      }),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: null,
    });

    await waitFor(() =>
      expect(
        screen.getByTestId('coordinator-model-picker-trigger').getAttribute('data-model'),
      ).toBe('kmodel'),
    );
    const poolBar = screen.getByTestId('coordinator-pool-bar');
    expect(poolBar.textContent).toContain('可用 CLI 池');
    expect(poolBar.textContent).toContain('agy');
    expect(poolBar.textContent).toContain('qoder-cn');
    expect(screen.getByTestId('coordinator-auto-approve-badge').textContent).toBe('自动批准计划');
    expect(screen.getByTestId('coordinator-hint').textContent).toContain('全自动总控模式已开启');
    const assistant = screen.getByTestId('coordinator-assistant-message');
    expect(assistant.textContent).toContain('总控来自 coordinatorStreams 的实时回复');
    expect(assistant.textContent).not.toContain('来自旧会话 streams 的回复');
  });
});
