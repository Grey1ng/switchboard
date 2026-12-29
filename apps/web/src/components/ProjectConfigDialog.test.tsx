// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ClientCommand } from '@switchboard/contracts';
import {
  makeProject,
  makeRuntimeState,
  makeSnapshot,
  makeStrategy,
  renderWithWorkspace,
} from '@/test-utils';
import { ProjectConfigDialog } from '@/components/ProjectConfigDialog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => cleanup());

describe('ProjectConfigDialog 单项目配置轻弹窗', () => {
  it('老项目未绑定策略时展示占位与原有验证命令，支持换绑策略并更新 verifyCommands', async () => {
    const user = userEvent.setup();
    const s1 = makeStrategy({ id: 's1', name: '策略甲' });
    const s2 = makeStrategy({ id: 's2', name: '策略乙', isDefault: false, coordinatorProvider: 'qoderclicn' });
    const project = makeProject({
      id: 'p1',
      name: '存量老项目',
      repoPath: 'E:/repos/legacy',
      verifyCommands: ['pnpm test'],
    });
    const commands: ClientCommand[] = [];
    const onOpenChange = vi.fn();
    const sendCommand = vi.fn(async (command: ClientCommand) => {
      commands.push(command);
      return { ok: true as const, events: [] };
    });

    renderWithWorkspace(
      <ProjectConfigDialog open projectId="p1" onOpenChange={onOpenChange} />,
      {
        state: makeRuntimeState(
          makeSnapshot({
            projects: { p1: project },
            strategies: { s1: s1, s2: s2 },
          }),
        ),
        sendCommand,
      },
    );

    expect(screen.getByTestId('project-config-project-summary').textContent).toContain('存量老项目');
    expect(screen.getByTestId('project-config-project-summary').textContent).toContain('E:/repos/legacy');
    const select = screen.getByTestId('project-config-strategy-select');
    expect(select.getAttribute('data-value')).toBe('');
    expect(select.textContent).toContain('未绑定策略（沿用旧项目独立配置）');
    expect(screen.queryByTestId('project-config-strategy-cli-summary')).toBeNull();
    expect(
      (screen.getByTestId('project-config-verify-commands') as HTMLTextAreaElement).value,
    ).toBe('pnpm test');

    await user.click(select);
    await user.click(screen.getByTestId('project-config-strategy-select-option-s2'));
    expect(select.getAttribute('data-value')).toBe('s2');
    expect(screen.getByTestId('project-config-strategy-cli-summary').textContent).toContain(
      '总控：Qoder CN CLI',
    );

    const textarea = screen.getByTestId('project-config-verify-commands');
    await user.clear(textarea);
    await user.type(textarea, '  pnpm typecheck  \n\n pnpm test  ');
    await user.click(screen.getByTestId('project-config-save'));

    await waitFor(() => expect(commands).toHaveLength(1));
    expect(commands[0]).toEqual({
      type: 'project.updateConfig',
      payload: {
        projectId: 'p1',
        strategyId: 's2',
        verifyCommands: ['pnpm typecheck', 'pnpm test'],
      },
    });
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it('已绑定项目可解绑策略传 null，并通过下拉选项右侧详情按钮跳转设置页', async () => {
    const user = userEvent.setup();
    const s1 = makeStrategy({ id: 's1', name: '策略甲' });
    const project = makeProject({
      id: 'p1',
      strategyId: 's1',
      verifyCommands: ['pnpm lint'],
    });
    const openStrategyInSettings = vi.fn();
    const commands: ClientCommand[] = [];
    const sendCommand = vi.fn(async (command: ClientCommand) => {
      commands.push(command);
      return { ok: true as const, events: [] };
    });

    renderWithWorkspace(
      <ProjectConfigDialog open projectId="p1" onOpenChange={() => undefined} />,
      {
        state: makeRuntimeState(
          makeSnapshot({ projects: { p1: project }, strategies: { s1 } }),
        ),
        sendCommand,
        openStrategyInSettings,
      },
    );

    const select = screen.getByTestId('project-config-strategy-select');
    expect(select.getAttribute('data-value')).toBe('s1');

    await user.click(select);
    await user.click(screen.getByTestId('project-config-option-detail-s1'));
    expect(openStrategyInSettings).toHaveBeenCalledWith('s1');
    expect(select.getAttribute('data-value')).toBe('s1');
    expect(screen.getByRole('listbox')).toBeTruthy();
    await user.keyboard('{Escape}');

    await user.click(select);
    await user.click(screen.getByTestId('project-config-strategy-select-option-'));
    await user.click(screen.getByTestId('project-config-save'));

    await waitFor(() => expect(commands).toHaveLength(1));
    expect(commands[0]).toEqual({
      type: 'project.updateConfig',
      payload: { projectId: 'p1', strategyId: null, verifyCommands: ['pnpm lint'] },
    });
  });
});
