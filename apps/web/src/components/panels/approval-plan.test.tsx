// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ClientCommand } from '@switchboard/contracts';
import type { CommandResult } from '@switchboard/client-runtime';
import { ApprovalCard } from '@/components/panels/ApprovalCard';
import { PlanReviewBar } from '@/components/panels/PlanReviewBar';
import { TaskExecutionPanel } from '@/components/panels/TaskExecutionPanel';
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

function createCommandSpy() {
  const calls: ClientCommand[] = [];
  const sendCommand = vi.fn(
    async (command: ClientCommand, _options?: { successMessage?: string; errorPrefix?: string }): Promise<CommandResult> => {
      calls.push(command);
      return { ok: true, events: [] };
    },
  );
  return { calls, sendCommand };
}

describe('审批确认卡片（独立于 Trace）', () => {
  it('三个裁决按钮分别触发 approval.resolve 的 APPROVE_ONCE / ALLOW_PROJECT_WHITELIST / DENY', async () => {
    const user = userEvent.setup();
    const { calls, sendCommand } = createCommandSpy();
    renderWithWorkspace(<ApprovalCard approval={makeApproval()} taskTitle="接入工作台" />, {
      sendCommand,
    });

    const card = screen.getByTestId('approval-card-a1');
    expect(card.textContent).toContain('待审批 · 工具权限');
    expect(card.textContent).toContain('高风险');
    expect(card.textContent).toContain('git push origin task/t1');

    const approve = screen.getByTestId('approval-approve-a1');
    const whitelist = screen.getByTestId('approval-whitelist-a1');
    const deny = screen.getByTestId('approval-deny-a1');
    expect(approve.textContent).toContain('批准本次');
    expect(whitelist.textContent).toContain('加入项目白名单');
    expect(deny.textContent).toContain('拒绝');

    await user.click(approve);
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual({
      type: 'approval.resolve',
      payload: { approvalId: 'a1', decision: 'APPROVE_ONCE' },
    });

    await user.click(whitelist);
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toEqual({
      type: 'approval.resolve',
      payload: { approvalId: 'a1', decision: 'ALLOW_PROJECT_WHITELIST' },
    });

    await user.click(deny);
    await waitFor(() => expect(calls).toHaveLength(3));
    expect(calls[2]).toEqual({
      type: 'approval.resolve',
      payload: { approvalId: 'a1', decision: 'DENY' },
    });
  });
});

describe('DRAFT 计划审阅栏', () => {
  it('点击「一键批准计划并启动」触发 plan.approve', async () => {
    const user = userEvent.setup();
    const { calls, sendCommand } = createCommandSpy();
    const drafts = [
      makeTask({ id: 't1', title: '接入工作台' }),
      makeTask({ id: 't2', title: '补充单测', dependsOn: ['t1'] }),
    ];
    renderWithWorkspace(<PlanReviewBar runId="r1" drafts={drafts} />, { sendCommand });

    const bar = screen.getByTestId('plan-review-bar');
    expect(bar.textContent).toContain('2 张草稿待批');
    expect(bar.textContent).toContain('接入工作台');
    expect(bar.textContent).toContain('前置：t1');

    const button = screen.getByTestId('plan-approve-button');
    expect(button.textContent).toContain('一键批准计划并启动');
    await user.click(button);
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual({ type: 'plan.approve', payload: { runId: 'r1' } });
  });

  it('无草稿卡时不渲染计划审阅栏', () => {
    renderWithWorkspace(<PlanReviewBar runId="r1" drafts={[]} />);
    expect(screen.queryByTestId('plan-review-bar')).toBeNull();
  });
});

describe('任务执行流面板', () => {
  it('同时渲染 DRAFT 计划审阅栏与独立审批卡片，审批卡片位于 Trace 容器之外', async () => {
    const user = userEvent.setup();
    const { calls, sendCommand } = createCommandSpy();
    const snapshot = makeSnapshot({
      latestSeq: 6,
      projects: { p1: makeProject() },
      runs: { r1: makeRun() },
      tasks: {
        t1: makeTask({
          id: 't1',
          title: '接入工作台',
          status: 'AWAITING_APPROVAL',
          activeSessionId: 's-worker',
        }),
        t2: makeTask({ id: 't2', title: '补充单测', status: 'DRAFT' }),
      },
      approvals: { a1: makeApproval({ id: 'a1', taskId: 't1' }) },
    });
    renderWithWorkspace(<TaskExecutionPanel />, {
      state: makeRuntimeState(snapshot, {
        streams: {
          's-worker': [
            {
              sessionId: 's-worker',
              kind: 'tool_started',
              toolCallId: 'call-1',
              title: 'run_command',
              timestamp: '2026-12-27T10:00:01.000Z',
            },
          ],
        },
      }),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: 't1',
      sendCommand,
    });

    expect(screen.getByTestId('plan-review-bar')).toBeTruthy();
    const approvals = screen.getByTestId('pending-approvals');
    const card = screen.getByTestId('approval-card-a1');
    expect(approvals.contains(card)).toBe(true);
    const trace = screen.getByTestId('task-trace');
    expect(trace.contains(card)).toBe(false);
    expect(trace.textContent).toContain('调用工具：run_command');

    await user.click(screen.getByTestId('approval-approve-a1'));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual({
      type: 'approval.resolve',
      payload: { approvalId: 'a1', decision: 'APPROVE_ONCE' },
    });

    await user.click(screen.getByTestId('plan-approve-button'));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toEqual({ type: 'plan.approve', payload: { runId: 'r1' } });
  });
});
