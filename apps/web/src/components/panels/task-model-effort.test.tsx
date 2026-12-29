// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, screen } from '@testing-library/react';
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
} from '@/test-utils';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => cleanup());

describe('任务卡与总控验收记录展示 model / effort', () => {
  it('PlanReviewBar 展示草稿卡的 model 与 effort', () => {
    const drafts = [
      makeTask({
        id: 't1',
        title: '接入模型选择器',
        providerId: 'qoderclicn',
        model: 'kmodel',
        effort: 'high',
      }),
      makeTask({ id: 't2', title: '补充单测' }),
    ];
    renderWithWorkspace(<PlanReviewBar runId="r1" drafts={drafts} />);

    const config = screen.getByTestId('plan-task-config-t1');
    expect(config.textContent).toBe('qoder-cn · kmodel · 高思考');
    expect(screen.queryByTestId('plan-task-config-t2')).toBeNull();
  });

  it('TaskExecutionPanel 展示任务 model/effort 与换派 reassignModel/reassignEffort', () => {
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
          model: 'kmodel',
          effort: 'high',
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
          reassignModel: 'gemini-4-neon',
          reassignEffort: 'high',
          summary: '首轮验收打回并换派 Antigravity CLI 升级模型返工',
          comments: [],
        }),
      },
    });

    renderWithWorkspace(<TaskExecutionPanel />, {
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: 't1',
    });

    expect(screen.getByTestId('task-execution-config').textContent).toBe(
      'qoder-cn · kmodel · 高思考',
    );
    const reassign = screen.getByTestId('review-reassign-rc1');
    expect(reassign.textContent).toBe('换派：Antigravity CLI · gemini-4-neon · 高思考');
  });

  it('终态任务在会话已释放时显示「已结束」而非「未启动」/「未知」', () => {
    const snapshot = makeSnapshot({
      latestSeq: 4,
      projects: { p1: makeProject() },
      runs: { r1: makeRun() },
      sessions: {},
      tasks: {
        t1: makeTask({
          id: 't1',
          title: '已集成任务',
          status: 'INTEGRATED',
          activeSessionId: 's-ended',
        }),
      },
    });

    renderWithWorkspace(<TaskExecutionPanel />, {
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: 't1',
    });
    const summary = screen.getByTestId('task-trace-summary');
    expect(summary.textContent).toContain('已结束');
    expect(summary.textContent).not.toContain('未启动');
  });
});
