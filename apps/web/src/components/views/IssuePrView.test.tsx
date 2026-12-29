// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ExternalIssue, IntegrationStatus, RunPrSnapshot } from '@switchboard/contracts';
import type { SwitchboardClientRuntime } from '@switchboard/client-runtime';
import { IssuePrView } from '@/components/views/IssuePrView';
import {
  makeProject,
  makeRun,
  makeRuntimeState,
  makeSnapshot,
  renderWithWorkspace,
  TEST_TIME,
} from '@/test-utils';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => cleanup());

function makeIntegrationStatus(overrides: Partial<IntegrationStatus> = {}): IntegrationStatus {
  return {
    github: {
      available: true,
      executablePath: 'C:/Program Files/GitHub CLI/gh.exe',
      authenticated: true,
      account: 'Grey1ng',
      version: 'gh version 2.98.0',
      checkedAt: TEST_TIME,
    },
    linear: {
      configured: true,
      storageKind: 'dpapi',
      maskedKeyHint: 'lin_...4321',
      viewerName: 'Grey1ng',
      teams: [{ id: 't-eng', key: 'ENG', name: 'Engineering' }],
    },
    ...overrides,
  };
}

function makeIssue(overrides: Partial<ExternalIssue> = {}): ExternalIssue {
  return {
    source: 'github',
    externalId: 'gh-77',
    identifier: '#77',
    title: 'GitHub 导入：终审自动提 PR',
    body: 'GitHub issue #77 完整正文：支持多源需求导入',
    state: 'OPEN',
    url: 'https://github.com/acme/demo/issues/77',
    labels: ['feature'],
    assignee: 'Grey1ng',
    comments: [{ author: 'reviewer', body: '关注门禁结果', createdAt: TEST_TIME }],
    ...overrides,
  };
}

function makePrSnapshot(overrides: Partial<RunPrSnapshot> = {}): RunPrSnapshot {
  return {
    runId: 'r1',
    prNumber: 42,
    prUrl: 'https://github.com/acme/demo/pull/42',
    prStatus: 'CHECKS_PENDING',
    state: 'OPEN',
    title: '首轮联调',
    headBranch: 'collab/run-r1',
    baseBranch: 'main',
    mergeable: 'MERGEABLE',
    checks: [{ name: 'ci/build', status: 'PENDING' }],
    checkedAt: TEST_TIME,
    ...overrides,
  };
}

function makeRuntime(overrides: Partial<Record<string, unknown>> = {}) {
  const getIntegrationStatus = vi.fn(async () => ({
    ok: true,
    status: makeIntegrationStatus(),
  }));
  const listGitHubIssues = vi.fn(async () => ({
    ok: true,
    repo: 'acme/demo',
    issues: [makeIssue()],
  }));
  const listLinearIssues = vi.fn(async () => ({
    ok: true,
    issues: [
      makeIssue({
        source: 'linear',
        externalId: 'lin-uuid-142',
        identifier: 'ENG-142',
        title: 'Linear 导入：回写与状态同步',
        url: 'https://linear.app/acme/issue/ENG-142',
        labels: ['backend'],
        assignee: 'Alice',
        teamKey: 'ENG',
        subIssues: [{ identifier: 'ENG-143', title: '子问题：补充回调鉴权', state: 'Todo' }],
      }),
    ],
  }));
  const importIssue = vi.fn(async (_projectId: string, input: { mode: string; issue?: ExternalIssue }) => {
    if (input.mode === 'new_run') {
      return {
        ok: true,
        mode: 'new_run' as const,
        run: makeRun({ id: 'r-new', title: input.issue?.title ?? '新 Run' }),
      };
    }
    return {
      ok: true,
      mode: 'add_task' as const,
      task: {
        id: 't-new',
        projectId: 'p1',
        runId: 'r1',
        title: input.issue?.title ?? '新任务卡',
      },
    };
  });
  const openRunPr = vi.fn(async () => ({
    ok: true,
    action: 'created' as const,
    prNumber: 42,
    prUrl: 'https://github.com/acme/demo/pull/42',
    snapshot: makePrSnapshot(),
  }));
  const getRunPrStatus = vi.fn(async () => ({ ok: true, pr: makePrSnapshot() }));
  const writebackRunLinear = vi.fn(async () => ({ ok: true, results: [] }));
  const mergeRunLocal = vi.fn(async () => ({
    ok: true,
    strategy: 'squash',
    commitSha: 'abcdef1234567890abcdef1234567890abcdef12',
    run: makeRun({ status: 'MERGED' }),
  }));
  const resolved = {
    getIntegrationStatus:
      (overrides.getIntegrationStatus as typeof getIntegrationStatus | undefined) ??
      getIntegrationStatus,
    listGitHubIssues:
      (overrides.listGitHubIssues as typeof listGitHubIssues | undefined) ?? listGitHubIssues,
    listLinearIssues:
      (overrides.listLinearIssues as typeof listLinearIssues | undefined) ?? listLinearIssues,
    importIssue: (overrides.importIssue as typeof importIssue | undefined) ?? importIssue,
    openRunPr: (overrides.openRunPr as typeof openRunPr | undefined) ?? openRunPr,
    getRunPrStatus:
      (overrides.getRunPrStatus as typeof getRunPrStatus | undefined) ?? getRunPrStatus,
    writebackRunLinear:
      (overrides.writebackRunLinear as typeof writebackRunLinear | undefined) ??
      writebackRunLinear,
    mergeRunLocal: (overrides.mergeRunLocal as typeof mergeRunLocal | undefined) ?? mergeRunLocal,
  };
  const runtime = resolved as unknown as SwitchboardClientRuntime;
  return { runtime, mocks: resolved };
}

function renderIssuePr(
  runtime: SwitchboardClientRuntime,
  options: {
    run?: ReturnType<typeof makeRun>;
    project?: ReturnType<typeof makeProject>;
    notify?: ReturnType<typeof vi.fn>;
    setSelectedRunId?: ReturnType<typeof vi.fn>;
    setView?: ReturnType<typeof vi.fn>;
    sendCommand?: ReturnType<typeof vi.fn>;
  } = {},
) {
  const project = options.project ?? makeProject({ githubRepo: 'acme/demo', linearTeamId: 't-eng', autoWritebackLinear: true });
  const run = options.run ?? makeRun({ status: 'READY_FOR_FINAL_REVIEW' });
  const notify = options.notify ?? vi.fn();
  const snapshot = makeSnapshot({
    latestSeq: 5,
    projects: { [project.id]: project },
    runs: { [run.id]: run },
  });
  return {
    notify,
    ...renderWithWorkspace(<IssuePrView />, {
      runtime,
      state: makeRuntimeState(snapshot),
      selectedProjectId: project.id,
      selectedRunId: run.id,
      notify,
      setSelectedRunId: options.setSelectedRunId ?? vi.fn(),
      setView: options.setView ?? vi.fn(),
      sendCommand: options.sendCommand ?? vi.fn(async () => ({ ok: true, events: [] })),
    }),
  };
}

describe('IssuePrView 外部 Issue 浏览器与终审交付工作台', () => {
  it('展示集成概览并拉取 GitHub Issue，支持新建独立 Run 与追加至当前 Run', async () => {
    const user = userEvent.setup();
    const { runtime, mocks } = makeRuntime();
    const setSelectedRunId = vi.fn();
    const notify = vi.fn();
    const { container } = renderIssuePr(runtime, { setSelectedRunId, notify });

    await waitFor(() => expect(mocks.getIntegrationStatus).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByTestId('overview-github-status').textContent).toContain('已登录 Grey1ng'),
    );
    expect(screen.getByTestId('overview-linear-status').textContent).toContain('lin_...4321');
    expect(screen.getByTestId('overview-github-repo').textContent).toBe('acme/demo');
    expect(screen.getByTestId('overview-linear-team').textContent).toBe('t-eng');

    await waitFor(() => expect(mocks.listGitHubIssues).toHaveBeenCalledWith('p1', { state: 'open' }));
    const card = await screen.findByTestId('issue-card-#77');
    expect(card.textContent).toContain('GitHub 导入：终审自动提 PR');
    expect(card.textContent).toContain('OPEN');
    expect(card.textContent).toContain('feature');
    expect(card.textContent).toContain('Grey1ng');
    expect(card.textContent).toContain('评论');
    expect(screen.getByTestId('issue-link-#77').getAttribute('target')).toBe('_blank');
    expect(screen.getByTestId('issue-link-#77').getAttribute('rel')).toBe('noreferrer');

    await user.click(screen.getByTestId('issue-import-new-run-#77'));
    await waitFor(() =>
      expect(mocks.importIssue).toHaveBeenCalledWith(
        'p1',
        expect.objectContaining({ source: 'github', mode: 'new_run' }),
      ),
    );
    expect(setSelectedRunId).toHaveBeenCalledWith('r-new');
    expect(notify).toHaveBeenCalledWith('success', expect.stringContaining('新建独立 Run'));

    await user.click(screen.getByTestId('issue-import-add-task-#77'));
    await waitFor(() =>
      expect(mocks.importIssue).toHaveBeenCalledWith(
        'p1',
        expect.objectContaining({ source: 'github', mode: 'add_task', runId: 'r1' }),
      ),
    );
    expect(notify).toHaveBeenCalledWith('success', expect.stringContaining('追加至当前 Run'));

    // 搜索框输入关键字后点击查询会携带 q
    await user.type(screen.getByTestId('issue-search-input'), '终审');
    await user.click(screen.getByTestId('issue-search-button'));
    await waitFor(() =>
      expect(mocks.listGitHubIssues).toHaveBeenCalledWith('p1', { state: 'open', q: '终审' }),
    );

    // 页面未渲染任何原生弹窗
    expect(container.querySelectorAll('dialog')).toHaveLength(0);
  });

  it('Run 已 DONE 或 MERGED 时禁用「追加至当前 Run」，切换 Linear 来源按标识符查询 ENG-142', async () => {
    const user = userEvent.setup();
    const { runtime, mocks } = makeRuntime();
    const first = renderIssuePr(runtime, { run: makeRun({ status: 'DONE' }) });
    await screen.findByTestId('issue-card-#77');
    const addButton = screen.getByTestId('issue-import-add-task-#77') as HTMLButtonElement;
    expect(addButton.disabled).toBe(true);
    first.unmount();

    renderIssuePr(runtime, { run: makeRun({ status: 'READY_FOR_FINAL_REVIEW' }) });
    await screen.findByTestId('issue-card-#77');
    await user.click(screen.getByTestId('issue-source-linear'));
    await waitFor(() =>
      expect(mocks.listLinearIssues).toHaveBeenCalledWith('p1', { teamId: 't-eng' }),
    );
    await user.type(screen.getByTestId('issue-search-input'), 'ENG-142');
    await user.click(screen.getByTestId('issue-search-button'));
    await waitFor(() =>
      expect(mocks.listLinearIssues).toHaveBeenCalledWith('p1', {
        identifier: 'ENG-142',
        teamId: 't-eng',
      }),
    );
    const linearCard = await screen.findByTestId('issue-card-ENG-142');
    expect(linearCard.textContent).toContain('子问题');
    expect(linearCard.textContent).toContain('Linear 导入：回写与状态同步');
  });

  it('READY_FOR_FINAL_REVIEW 展示「推送并创建 PR」并调用 openRunPr；ACTIVE 时禁用并提示', async () => {
    const user = userEvent.setup();
    const { runtime, mocks } = makeRuntime();
    const notify = vi.fn();
    const first = renderIssuePr(runtime, { notify });
    await screen.findByTestId('issue-card-#77');
    const submit = screen.getByTestId('pr-submit-button') as HTMLButtonElement;
    expect(submit.textContent).toContain('推送并创建 PR');
    expect(submit.disabled).toBe(false);
    expect((screen.getByTestId('pr-writeback-linear-checkbox') as HTMLInputElement).checked).toBe(true);

    await user.type(screen.getByTestId('pr-title-input'), '（终审）');
    await user.click(screen.getByTestId('pr-draft-checkbox'));
    await user.click(submit);
    await waitFor(() =>
      expect(mocks.openRunPr).toHaveBeenCalledWith('r1', {
        title: expect.stringContaining('首轮联调'),
        draft: true,
        writebackLinear: true,
      }),
    );
    expect(notify).toHaveBeenCalledWith('success', '已推送并创建 PR #42');
    first.unmount();

    renderIssuePr(runtime, { run: makeRun({ status: 'ACTIVE' }) });
    await screen.findByTestId('issue-card-#77');
    const disabledSubmit = screen.getByTestId('pr-submit-button') as HTMLButtonElement;
    expect(disabledSubmit.disabled).toBe(true);
    expect(screen.getByTestId('pr-submit-hint').textContent).toContain(
      '需等待本 Run 全部任务卡集成进入终审就绪后发起',
    );
  });

  it('PR_OPEN 展示 CI 检查明细、失败引导条，支持刷新 CI、回写 Linear 与内联二次确认手动结案', async () => {
    const user = userEvent.setup();
    const { runtime, mocks } = makeRuntime({
      getRunPrStatus: vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          pr: makePrSnapshot({
            prStatus: 'CHECKS_FAILING',
            checks: [
              { name: 'ci/build', status: 'PASSING', conclusion: 'SUCCESS' },
              { name: 'ci/e2e', status: 'FAILING', conclusion: 'FAILURE', detailsUrl: 'https://github.com/acme/demo/runs/1' },
            ],
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          pr: makePrSnapshot({
            prStatus: 'CHECKS_PASSING',
            checks: [
              { name: 'ci/build', status: 'PASSING', conclusion: 'SUCCESS' },
              { name: 'ci/e2e', status: 'PASSING', conclusion: 'SUCCESS' },
            ],
          }),
        }),
    });
    const sendCommand = vi.fn(async () => ({ ok: true, events: [] }));
    const notify = vi.fn();
    renderIssuePr(runtime, {
      run: makeRun({
        status: 'PR_OPEN',
        prNumber: 42,
        prUrl: 'https://github.com/acme/demo/pull/42',
        prStatus: 'CHECKS_FAILING',
      }),
      sendCommand,
      notify,
    });

    await screen.findByTestId('issue-card-#77');
    await waitFor(() => expect(mocks.getRunPrStatus).toHaveBeenCalledWith('r1', { refresh: false }));
    expect(screen.getByTestId('pr-submit-button').textContent).toContain('推送并更新 PR');
    expect(screen.getByTestId('pr-status-badge').textContent).toBe('CI 失败');
    expect(screen.getByTestId('pr-external-link').textContent).toContain('PR #42');
    expect(screen.getByTestId('pr-external-link').getAttribute('target')).toBe('_blank');
    expect(screen.getByTestId('pr-checks-list').textContent).toContain('ci/build');
    expect(screen.getByTestId('pr-checks-list').textContent).toContain('ci/e2e');
    expect(screen.getByTestId('pr-check-1').textContent).toContain('失败');
    expect(screen.getByTestId('pr-checks-failing-guide').textContent).toContain('逐行批注打回');
    expect(screen.getByTestId('pr-checks-failing-guide').textContent).toContain('推送并更新 PR');

    await user.click(screen.getByTestId('pr-refresh-status-button'));
    await waitFor(() =>
      expect(mocks.getRunPrStatus).toHaveBeenCalledWith('r1', { refresh: true }),
    );
    await waitFor(() => expect(screen.getByTestId('pr-status-badge').textContent).toBe('CI 通过'));
    expect(screen.queryByTestId('pr-checks-failing-guide')).toBeNull();

    await user.click(screen.getByTestId('pr-linear-writeback-button'));
    await waitFor(() => expect(mocks.writebackRunLinear).toHaveBeenCalledWith('r1'));
    expect(notify).toHaveBeenCalledWith('success', '已回写 Linear 进度');

    await user.click(screen.getByTestId('pr-complete-run-button'));
    expect(screen.getByTestId('pr-complete-confirm').textContent).toContain('确认手动结案');
    await user.click(screen.getByTestId('pr-complete-confirm-button'));
    await waitFor(() =>
      expect(sendCommand).toHaveBeenCalledWith(
        {
          type: 'run.complete',
          payload: { runId: 'r1', reason: '人工确认手动结案' },
        },
        expect.objectContaining({ successMessage: expect.stringContaining('手动结案') }),
      ),
    );
  });

  it('本地终审合并：内联确认后调用 mergeRunLocal 并展示 commit SHA，409 错误给出清晰中文提示', async () => {
    const user = userEvent.setup();
    const { runtime, mocks } = makeRuntime();
    const notify = vi.fn();
    const first = renderIssuePr(runtime, { notify });
    await screen.findByTestId('issue-card-#77');

    await user.click(screen.getByTestId('local-merge-strategy'));
    await user.click(screen.getByTestId('local-merge-strategy-option-squash'));
    expect(screen.getByTestId('local-merge-strategy').getAttribute('data-value')).toBe('squash');
    await user.click(screen.getByTestId('local-merge-button'));
    expect(screen.getByTestId('local-merge-confirm').textContent).toContain('压缩合并 (Squash)');
    await user.click(screen.getByTestId('local-merge-confirm-button'));
    await waitFor(() =>
      expect(mocks.mergeRunLocal).toHaveBeenCalledWith('r1', {
        strategy: 'squash',
        completeRun: true,
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('local-merge-result').textContent).toContain('abcdef1234'),
    );
    expect(notify).toHaveBeenCalledWith('success', '本地终审合并完成');
    first.unmount();

    const failing = makeRuntime({
      mergeRunLocal: vi.fn(async () => {
        throw new Error('存在 1 个活跃执行任务，禁止本地终审合并（ACTIVE_TASKS_RUNNING）');
      }),
    });
    renderIssuePr(failing.runtime, { run: makeRun({ status: 'PR_OPEN', prNumber: 42, prStatus: 'CHECKS_PASSING' }) });
    await screen.findByTestId('issue-card-#77');
    await user.click(screen.getByTestId('local-merge-button'));
    await user.click(screen.getByTestId('local-merge-confirm-button'));
    await waitFor(() =>
      expect(screen.getByTestId('local-merge-error').textContent).toContain('存在活跃执行任务'),
    );
  });

  it('顶部「配置凭据与绑定」切到设置视图', async () => {
    const user = userEvent.setup();
    const { runtime } = makeRuntime();
    const setView = vi.fn();
    renderIssuePr(runtime, { setView });
    await screen.findByTestId('issue-card-#77');
    await user.click(screen.getByTestId('overview-open-settings'));
    expect(setView).toHaveBeenCalledWith('settings');
  });
});
