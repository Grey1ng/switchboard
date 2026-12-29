// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReasoningEffort } from '@switchboard/contracts';
import type { SwitchboardClientRuntime } from '@switchboard/client-runtime';
import { CoordinatorPanel } from '@/components/panels/CoordinatorPanel';
import { SimpleWorkbench } from '@/components/SimpleWorkbench';
import {
  makeLeaderboard,
  makeProject,
  makeProviderCatalog,
  makeRun,
  makeRuntimeState,
  makeSnapshot,
  renderWithWorkspace,
  TEST_TIME,
} from '@/test-utils';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => cleanup());

function makeRuntime(overrides: Partial<Record<string, unknown>> = {}) {
  const updateCoordinatorConfig = vi.fn(
    async (
      runId: string,
      config: { coordinatorModel?: string; coordinatorEffort?: ReasoningEffort },
    ) => ({
      ok: true,
      runId,
      coordinatorModel: config.coordinatorModel,
      coordinatorEffort: config.coordinatorEffort,
      appliedLive: true,
    }),
  );
  const getProviderCatalog = vi.fn(async () => ({
    ok: true,
    providers: makeProviderCatalog(),
    leaderboard: {
      source: makeLeaderboard().source,
      updatedAtSource: makeLeaderboard().updatedAtSource,
      fetchedAt: TEST_TIME,
      stale: false,
      entryCount: makeLeaderboard().entries.length,
    },
  }));
  return {
    runtime: {
      getProviderCatalog,
      updateCoordinatorConfig,
      ...overrides,
    } as unknown as SwitchboardClientRuntime,
    getProviderCatalog,
    updateCoordinatorConfig,
  };
}

function makeBaseSnapshot(overrides: Parameters<typeof makeRun>[0] = {}) {
  return makeSnapshot({
    latestSeq: 3,
    projects: {
      p1: makeProject({
        coordinatorProvider: 'agy',
        coordinatorModel: 'gemini-4-neon',
        coordinatorEffort: 'high',
        availableProviders: ['agy', 'qoderclicn'],
        allowedModelsByProvider: {
          agy: ['gemini-4-neon', 'gemini-4-carbon'],
          qoderclicn: ['auto', 'kmodel', 'qmodel_latest'],
        },
        autoApprovePlan: true,
      }),
    },
    runs: { r1: makeRun(overrides) },
  });
}

describe('CoordinatorPanel 总控模型与思考强度实时切换', () => {
  it('按当前总控 CLI 渲染一体化触发胶囊（无原生 select），无框排版以极轻一行字幕展示自动派单标签', async () => {
    const { runtime, getProviderCatalog } = makeRuntime();
    renderWithWorkspace(<CoordinatorPanel />, {
      runtime,
      state: makeRuntimeState(makeBaseSnapshot()),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: null,
    });

    await waitFor(() => expect(getProviderCatalog).toHaveBeenCalledTimes(1));
    const trigger = screen.getByTestId('coordinator-model-picker-trigger');
    await waitFor(() => expect(trigger.getAttribute('data-model')).toBe('gemini-4-neon'));
    expect(trigger.getAttribute('data-effort')).toBe('high');
    expect(trigger.getAttribute('aria-label')).toBe('选择总控模型与思考强度');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(trigger.textContent).toContain('Gemini Neon');
    expect(trigger.textContent).toContain('高思考');
    expect(screen.queryByTestId('coordinator-model-select')).toBeNull();
    expect(screen.queryByTestId('coordinator-effort-select')).toBeNull();
    expect(screen.getByTestId('coordinator-config-bar').querySelectorAll('select')).toHaveLength(0);

    expect(screen.getByTestId('coordinator-title').textContent).toContain('首轮联调');
    expect(screen.getByTestId('coordinator-active-config').textContent).toContain(
      'agy · Gemini Neon · 高思考',
    );
    const dispatchMode = screen.getByTestId('coordinator-dispatch-mode');
    expect(dispatchMode.textContent).toBe('自动派单');
    expect(dispatchMode.getAttribute('title')).toContain('Antigravity CLI');
    expect(dispatchMode.getAttribute('title')).toContain('Qoder CN CLI');
    expect(dispatchMode.getAttribute('title')).toContain('白名单模型 5 个');

    // 旧的第二排满排池标签视觉上已移除（仅保留供屏幕阅读器的隐藏摘要）
    expect(screen.getByTestId('coordinator-pool-bar').className).toContain('sr-only');
    expect(screen.queryByTestId('coordinator-whitelist-summary')).toBeNull();

    // 派单进度开关已迁移到主画布右缘悬浮工具竖条
    expect(screen.queryByTestId('toggle-progress-drawer')).toBeNull();
    expect(screen.getByTestId('coordinator-caption').textContent).toContain('总控 agy');
    expect(screen.getByTestId('coordinator-caption').textContent).toContain('自动派单');
    expect(screen.queryByTestId('coordinator-send')).toBeTruthy();
  });

  it('人工确认模式轻标签展示「计划需确认」，右缘竖条派单进度按钮可收起右栏', async () => {
    const user = userEvent.setup();
    const { runtime } = makeRuntime();
    const setProgressDrawerOpen = vi.fn();
    const snapshot = makeSnapshot({
      latestSeq: 3,
      projects: {
        p1: makeProject({
          coordinatorProvider: 'agy',
          coordinatorModel: 'gemini-4-neon',
          coordinatorEffort: 'high',
          availableProviders: ['agy', 'qoderclicn'],
          autoApprovePlan: false,
        }),
      },
      runs: { r1: makeRun() },
    });
    renderWithWorkspace(<SimpleWorkbench />, {
      runtime,
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: null,
      progressDrawerOpen: true,
      setProgressDrawerOpen,
    });

    expect(screen.getByTestId('coordinator-dispatch-mode').textContent).toBe('计划需确认');
    await user.click(screen.getByTestId('toggle-progress-drawer'));
    expect(setProgressDrawerOpen).toHaveBeenCalledWith(false);
  });

  it('展开一体化面板：渲染 AIHOT 榜位评分与锁定项，点击模型切换并收起，点击档位与拖动滑块切换思考强度且面板保持展开', async () => {
    const user = userEvent.setup();
    const { runtime, updateCoordinatorConfig } = makeRuntime();
    const notify = vi.fn();
    renderWithWorkspace(<CoordinatorPanel />, {
      runtime,
      notify,
      state: makeRuntimeState(makeBaseSnapshot()),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: null,
    });

    const trigger = screen.getByTestId('coordinator-model-picker-trigger');
    await waitFor(() => expect(trigger.getAttribute('data-model')).toBe('gemini-4-neon'));

    await user.click(trigger);
    expect(screen.getByTestId('coordinator-model-popover')).toBeTruthy();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('model-option-gemini-4-neon').getAttribute('aria-selected')).toBe(
      'true',
    );
    expect(screen.getByTestId('model-option-gemini-4-neon').textContent).toContain('#6 · 75.3分');
    expect(screen.getByTestId('model-option-gemini-4-carbon').textContent).toContain('#7 · 75分');
    const lockedOption = screen.getByTestId('model-option-gemini-locked') as HTMLButtonElement;
    expect(lockedOption.disabled).toBe(true);
    expect(lockedOption.textContent).toContain('已锁定');
    expect(screen.getByTestId('coordinator-effort-current').textContent).toBe('高思考');
    expect(screen.getByTestId('effort-option-high').getAttribute('aria-pressed')).toBe('true');

    await user.click(screen.getByTestId('model-option-gemini-4-carbon'));
    await waitFor(() =>
      expect(updateCoordinatorConfig).toHaveBeenCalledWith('r1', {
        coordinatorModel: 'gemini-4-carbon',
        coordinatorEffort: 'high',
      }),
    );
    await waitFor(() => expect(screen.queryByTestId('coordinator-model-popover')).toBeNull());
    await waitFor(() =>
      expect(notify).toHaveBeenCalledWith('success', '总控已切换为 Gemini Carbon · 高思考'),
    );
    await waitFor(() => expect(trigger.getAttribute('data-model')).toBe('gemini-4-carbon'));

    await user.click(trigger);
    expect(screen.getByTestId('model-option-gemini-4-carbon').getAttribute('aria-selected')).toBe(
      'true',
    );

    await user.click(screen.getByTestId('effort-option-medium'));
    await waitFor(() =>
      expect(updateCoordinatorConfig).toHaveBeenLastCalledWith('r1', {
        coordinatorModel: 'gemini-4-carbon',
        coordinatorEffort: 'medium',
      }),
    );
    expect(screen.getByTestId('coordinator-model-popover')).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByTestId('coordinator-effort-current').textContent).toBe('中思考'),
    );
    await waitFor(() =>
      expect(notify).toHaveBeenLastCalledWith('success', '总控已切换为 Gemini Carbon · 中思考'),
    );

    const slider = screen.getByTestId('coordinator-effort-slider');
    expect(slider.getAttribute('role')).toBe('slider');
    fireEvent.keyDown(slider, { key: 'End' });
    await waitFor(() =>
      expect(updateCoordinatorConfig).toHaveBeenLastCalledWith('r1', {
        coordinatorModel: 'gemini-4-carbon',
        coordinatorEffort: 'xhigh',
      }),
    );
    expect(screen.getByTestId('coordinator-model-popover')).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByTestId('coordinator-effort-current').textContent).toBe('超高思考'),
    );
    await waitFor(() =>
      expect(slider.getAttribute('data-particle-active')).toBe('true'),
    );
    await waitFor(() => expect(trigger.getAttribute('data-effort')).toBe('xhigh'));
    expect(screen.getByTestId('coordinator-active-config').textContent).toContain(
      'agy · Gemini Carbon · 超高思考',
    );

    await user.click(lockedOption);
    expect(screen.getByTestId('coordinator-model-popover')).toBeTruthy();
  });

  it('支持 Escape、点击外部与键盘上下循环关闭/选择面板', async () => {
    const user = userEvent.setup();
    const { runtime, updateCoordinatorConfig } = makeRuntime();
    renderWithWorkspace(<CoordinatorPanel />, {
      runtime,
      state: makeRuntimeState(makeBaseSnapshot()),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: null,
    });

    const trigger = screen.getByTestId('coordinator-model-picker-trigger');
    await waitFor(() => expect(trigger.getAttribute('data-model')).toBe('gemini-4-neon'));

    await user.click(trigger);
    const popover = screen.getByTestId('coordinator-model-popover');
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('model-option-gemini-4-neon')),
    );

    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(screen.getByTestId('model-option-gemini-4-carbon'));
    await user.keyboard('{ArrowUp}');
    expect(document.activeElement).toBe(screen.getByTestId('model-option-gemini-4-neon'));

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('coordinator-model-popover')).toBeNull());
    expect(document.activeElement).toBe(trigger);

    await user.click(trigger);
    expect(screen.getByTestId('coordinator-model-popover')).toBeTruthy();
    await user.click(trigger);
    await waitFor(() => expect(screen.queryByTestId('coordinator-model-popover')).toBeNull());

    await user.click(trigger);
    fireEvent.pointerDown(document.body);
    await waitFor(() => expect(screen.queryByTestId('coordinator-model-popover')).toBeNull());
    expect(updateCoordinatorConfig).not.toHaveBeenCalled();
    expect(popover).toBeTruthy();
  });

  it('切换失败时恢复旧值并提示失败原因', async () => {
    const user = userEvent.setup();
    const { runtime } = makeRuntime({
      updateCoordinatorConfig: vi.fn(async () => {
        throw new Error('模型不在项目白名单内');
      }),
    });
    const notify = vi.fn();
    renderWithWorkspace(<CoordinatorPanel />, {
      runtime,
      notify,
      state: makeRuntimeState(makeBaseSnapshot()),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: null,
    });

    const trigger = screen.getByTestId('coordinator-model-picker-trigger');
    await waitFor(() => expect(trigger.getAttribute('data-model')).toBe('gemini-4-neon'));

    await user.click(trigger);
    await user.click(screen.getByTestId('model-option-gemini-4-carbon'));
    await waitFor(() =>
      expect(notify).toHaveBeenCalledWith('error', '切换总控配置失败：模型不在项目白名单内'),
    );
    await waitFor(() => expect(trigger.getAttribute('data-model')).toBe('gemini-4-neon'));
    expect(trigger.getAttribute('data-effort')).toBe('high');
    expect(screen.getByTestId('coordinator-active-config').textContent).toContain(
      'agy · Gemini Neon · 高思考',
    );
  });

  it('优先读取 Run 级实时配置（run.coordinatorConfigUpdated 投影后的结果）', async () => {
    const { runtime } = makeRuntime();
    renderWithWorkspace(<CoordinatorPanel />, {
      runtime,
      state: makeRuntimeState(
        makeBaseSnapshot({ coordinatorModel: 'gemini-4-carbon', coordinatorEffort: 'medium' }),
      ),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: null,
    });

    const trigger = screen.getByTestId('coordinator-model-picker-trigger');
    await waitFor(() => expect(trigger.getAttribute('data-model')).toBe('gemini-4-carbon'));
    expect(trigger.getAttribute('data-effort')).toBe('medium');
    expect(trigger.textContent).toContain('Gemini Carbon');
    expect(trigger.textContent).toContain('中思考');
    expect(screen.getByTestId('coordinator-active-config').textContent).toContain(
      'agy · Gemini Carbon · 中思考',
    );
  });

  it('未探测到模型时渲染就地「探测模型」按钮，点击触发 getProviderCatalog({ refresh: true }) 并填充模型列表', async () => {
    const user = userEvent.setup();
    const notify = vi.fn();
    const emptyCatalog = makeProviderCatalog().map((entry) =>
      entry.providerId === 'agy' ? { ...entry, models: [], defaultModel: undefined } : entry,
    );
    const fullCatalog = makeProviderCatalog();
    const getProviderCatalog = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, providers: emptyCatalog })
      .mockResolvedValueOnce({ ok: true, providers: fullCatalog });

    const { runtime } = makeRuntime({ getProviderCatalog });
    const snapshot = makeSnapshot({
      latestSeq: 3,
      projects: {
        p1: makeProject({
          coordinatorProvider: 'agy',
          coordinatorModel: undefined,
          coordinatorEffort: 'high',
          availableProviders: ['agy'],
        }),
      },
      runs: { r1: makeRun() },
    });

    renderWithWorkspace(<CoordinatorPanel />, {
      runtime,
      notify,
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: null,
    });

    const refreshBtn = await screen.findByTestId('coordinator-refresh-catalog');
    expect(refreshBtn.textContent).toContain('探测模型');

    await user.click(refreshBtn);

    await waitFor(() =>
      expect(getProviderCatalog).toHaveBeenCalledWith({ refresh: true }),
    );
    await waitFor(() =>
      expect(screen.queryByTestId('coordinator-refresh-catalog')).toBeNull(),
    );
    await user.click(screen.getByTestId('coordinator-model-picker-trigger'));
    expect(screen.getByTestId('model-option-gemini-4-neon').textContent).toContain('Gemini Neon');
    expect(notify).toHaveBeenCalledWith('success', expect.stringContaining('已探测到'));
  });
});
