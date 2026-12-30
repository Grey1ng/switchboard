// @vitest-environment jsdom
import * as React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  AcpNormalizedUpdate,
  CoordinatorTurn,
  ReasoningEffort,
  SnapshotResponse,
} from '@switchboard/contracts';
import type { ProjectFileEntry, SwitchboardClientRuntime } from '@switchboard/client-runtime';
import { ChatMarkdown } from '@/components/ChatMarkdown';
import { CoordinatorPanel } from '@/components/panels/CoordinatorPanel';
import { TaskExecutionPanel } from '@/components/panels/TaskExecutionPanel';
import { WorkspaceContext } from '@/state/workspace';
import {
  buildWorkspaceValue,
  makeProject,
  makeProviderCatalog,
  makeRun,
  makeRuntimeState,
  makeSnapshot,
  makeTask,
  renderWithWorkspace,
  TEST_TIME,
} from '@/test-utils';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => cleanup());

const BASE_TIME = TEST_TIME;

function plusSeconds(seconds: number): string {
  return new Date(Date.parse(BASE_TIME) + seconds * 1000).toISOString();
}

function makeTurn(overrides: Partial<CoordinatorTurn> = {}): CoordinatorTurn {
  return {
    id: 'u1',
    projectId: 'p1',
    runId: 'r1',
    seqNumber: 1,
    origin: 'USER',
    userPrompt: '向总控提问',
    assistantText: '总控回复',
    traceItems: [],
    status: 'COMPLETED',
    providerId: 'agy',
    model: 'gemini-4-neon',
    effort: 'high',
    startedAt: BASE_TIME,
    completedAt: plusSeconds(2),
    ...overrides,
  };
}

const PROJECT_FILES: ProjectFileEntry[] = [
  { path: 'src/App.tsx', name: 'App.tsx', dir: 'src' },
  { path: 'src/components/ChatMarkdown.tsx', name: 'ChatMarkdown.tsx', dir: 'src/components' },
  { path: 'apps/web/src/components/panels/CoordinatorPanel.tsx', name: 'CoordinatorPanel.tsx', dir: 'apps/web/src/components/panels' },
];

function makeChatSnapshot(overrides: Partial<SnapshotResponse> = {}): SnapshotResponse {
  return makeSnapshot({
    latestSeq: 12,
    projects: {
      p1: makeProject({
        coordinatorProvider: 'agy',
        coordinatorModel: 'gemini-4-carbon',
        coordinatorEffort: 'high',
        availableProviders: ['agy', 'qoderclicn'],
        allowedModelsByProvider: {
          agy: ['gemini-4-neon', 'gemini-4-carbon'],
          qoderclicn: ['kmodel'],
        },
        autoApprovePlan: false,
      }),
    },
    runs: { r1: makeRun({ title: 'Orca 对话体验重构' }) },
    ...overrides,
    coordinatorTurns: overrides.coordinatorTurns ?? {},
  });
}

function makeRuntime(overrides: Partial<Record<string, unknown>> = {}) {
  const getProviderCatalog = vi.fn(async () => ({
    ok: true,
    providers: makeProviderCatalog(),
  }));
  const getCoordinatorMeta = vi.fn(async (runId: string) => ({
    ok: true,
    runId,
    sessionActive: true,
    commands: [],
  }));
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
  const resetCoordinatorSession = vi.fn(async (runId: string) => ({
    ok: true,
    reset: true,
    runId,
  }));
  const cancelCoordinatorTurn = vi.fn(async (runId: string) => ({
    ok: true,
    runId,
    cancelled: true,
  }));
  const searchProjectFiles = vi.fn(async (projectId: string, query?: string) => ({
    ok: true,
    projectId,
    files: PROJECT_FILES.filter(
      (file) => !query || file.path.toLowerCase().includes(query.toLowerCase()),
    ),
  }));
  const sendCoordinatorPrompt = vi.fn(async () => ({
    ok: true,
    sessionId: 's-coord',
    acpSessionId: 'acp-coord',
    stopReason: 'end_turn',
  }));
  const getCoordinatorTurns = vi.fn(async (runId: string) => ({
    ok: true,
    runId,
    turns: [],
  }));

  return {
    runtime: {
      getProviderCatalog,
      getCoordinatorMeta,
      updateCoordinatorConfig,
      resetCoordinatorSession,
      cancelCoordinatorTurn,
      searchProjectFiles,
      sendCoordinatorPrompt,
      getCoordinatorTurns,
      ...overrides,
    } as unknown as SwitchboardClientRuntime,
    getProviderCatalog,
    getCoordinatorMeta,
    updateCoordinatorConfig,
    resetCoordinatorSession,
    cancelCoordinatorTurn,
    searchProjectFiles,
    sendCoordinatorPrompt,
    getCoordinatorTurns,
  };
}

function mockClipboard() {
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(window.navigator, 'clipboard', {
    value: { writeText },
    configurable: true,
  });
  return writeText;
}

describe('按轮次总控对话时间线', () => {
  it('严格按 seqNumber 交替展示多轮对话，历史轮次模型/思考强度标签不随下拉框切换而篡改', async () => {
    const user = userEvent.setup();
    const { runtime, updateCoordinatorConfig } = makeRuntime();
    const turn1 = makeTurn({
      id: 'u1',
      seqNumber: 1,
      userPrompt: '第一问：实现按轮次时间线',
      assistantText: '## 第一轮回复\n\n**已完成**第一问。',
      model: 'gemini-4-neon',
      effort: 'high',
      startedAt: BASE_TIME,
      completedAt: plusSeconds(12.4),
    });
    const turn2 = makeTurn({
      id: 'u2',
      seqNumber: 2,
      userPrompt: '第二问：继续优化界面',
      assistantText: '第二轮回复内容',
      model: 'gemini-4-carbon',
      effort: 'medium',
      startedAt: plusSeconds(20),
      completedAt: plusSeconds(34.5),
    });
    const snapshot = makeChatSnapshot({ coordinatorTurns: { u2: turn2, u1: turn1 } });

    const { container } = renderWithWorkspace(<CoordinatorPanel />, {
      runtime,
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: null,
    });

    await waitFor(() =>
      expect(
        screen.getByTestId('coordinator-model-picker-trigger').getAttribute('data-model'),
      ).toBe('gemini-4-carbon'),
    );
    await waitFor(() =>
      expect(screen.getByTestId('coordinator-reply-config-u1').textContent).toContain(
        'agy · Gemini Neon · 高思考',
      ),
    );

    const userTurns = Array.from(
      container.querySelectorAll<HTMLElement>('[data-origin="USER"]'),
    );
    expect(userTurns.map((element) => element.getAttribute('data-testid'))).toEqual([
      'coordinator-turn-u1',
      'coordinator-turn-u2',
    ]);

    const turnOne = screen.getByTestId('coordinator-turn-u1');
    const turnTwo = screen.getByTestId('coordinator-turn-u2');
    expect(turnOne.textContent).toContain('第一问：实现按轮次时间线');
    expect(turnOne.textContent).toContain('第一轮回复');
    expect(turnOne.textContent).not.toContain('第二轮回复内容');
    expect(turnTwo.textContent).toContain('第二问：继续优化界面');
    expect(turnTwo.textContent).toContain('第二轮回复内容');
    expect(turnTwo.textContent).not.toContain('第一轮回复');
    expect(turnOne.querySelector('h2')?.textContent).toBe('第一轮回复');
    expect(screen.getByTestId('coordinator-reply-duration-u1').textContent).toContain('12.4s');
    expect(screen.getByTestId('coordinator-reply-config-u2').textContent).toContain(
      'agy · Gemini Carbon · 中思考',
    );

    await user.click(screen.getByTestId('coordinator-model-picker-trigger'));
    await user.click(screen.getByTestId('model-option-gemini-4-neon'));
    await waitFor(() =>
      expect(updateCoordinatorConfig).toHaveBeenCalledWith('r1', {
        coordinatorModel: 'gemini-4-neon',
        coordinatorEffort: 'high',
      }),
    );
    expect(screen.getByTestId('coordinator-reply-config-u1').textContent).toContain(
      'agy · Gemini Neon · 高思考',
    );
    expect(screen.getByTestId('coordinator-reply-config-u2').textContent).toContain(
      'agy · Gemini Carbon · 中思考',
    );
  });

  it('SYSTEM_REVIEW / SYSTEM_CLARIFICATION 渲染为独立紧凑触发卡片，不与用户问答混排', async () => {
    const { runtime } = makeRuntime();
    const review = makeTurn({
      id: 'rv1',
      seqNumber: 1,
      origin: 'SYSTEM_REVIEW',
      userPrompt: '请验收任务 t1 的提交并给出结论',
      assistantText: '**验收通过**，可以合入。',
      traceItems: [
        {
          id: 'th-rv',
          kind: 'thinking',
          text: '检查提交与验证命令输出',
          startedAt: BASE_TIME,
          updatedAt: BASE_TIME,
        },
      ],
      completedAt: plusSeconds(5),
    });
    const clarification = makeTurn({
      id: 'cl1',
      seqNumber: 2,
      origin: 'SYSTEM_CLARIFICATION',
      userPrompt: '请处理 Worker 提出的澄清问题',
      assistantText: '已回复澄清。',
      startedAt: plusSeconds(10),
      completedAt: plusSeconds(13),
    });
    const snapshot = makeChatSnapshot({
      coordinatorTurns: { rv1: review, cl1: clarification },
    });
    renderWithWorkspace(<CoordinatorPanel />, {
      runtime,
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: null,
    });
    await waitFor(() => expect(screen.queryByText('模型目录加载中…')).toBeNull());
    await waitFor(() =>
      expect(
        screen.getByTestId('coordinator-model-picker-trigger').getAttribute('data-model'),
      ).toBe('gemini-4-carbon'),
    );

    const reviewCard = screen.getByTestId('coordinator-system-turn-rv1');
    expect(reviewCard.textContent).toContain('总控自动验收');
    expect(reviewCard.textContent).toContain('请验收任务 t1 的提交并给出结论');
    expect(reviewCard.querySelector('strong')?.textContent).toBe('验收通过');
    const reviewTrace = screen.getByTestId('coordinator-trace-rv1');
    expect(
      reviewTrace.querySelector<HTMLButtonElement>('[data-slot="trace-trigger"]')?.getAttribute(
        'aria-expanded',
      ),
    ).toBe('false');

    const clarificationCard = screen.getByTestId('coordinator-system-turn-cl1');
    expect(clarificationCard.textContent).toContain('处理任务澄清');
    expect(clarificationCard.textContent).toContain('已回复澄清');
    expect(screen.queryAllByTestId(/^coordinator-turn-/)).toHaveLength(0);
  });

  it('保留取消与失败轮次的终态徽章、耗时与错误框', async () => {
    const { runtime } = makeRuntime();
    const cancelled = makeTurn({
      id: 'c1',
      seqNumber: 1,
      userPrompt: '帮我停止',
      assistantText: '部分回复',
      status: 'CANCELLED',
      completedAt: plusSeconds(2.5),
    });
    const failed = makeTurn({
      id: 'e1',
      seqNumber: 2,
      userPrompt: '触发错误',
      assistantText: '',
      status: 'ERROR',
      errorMessage: 'ACP 会话异常中断',
      startedAt: plusSeconds(5),
      completedAt: plusSeconds(6),
    });
    const snapshot = makeChatSnapshot({ coordinatorTurns: { c1: cancelled, e1: failed } });
    renderWithWorkspace(<CoordinatorPanel />, {
      runtime,
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: null,
    });
    await waitFor(() => expect(screen.queryByText('模型目录加载中…')).toBeNull());
    await waitFor(() =>
      expect(
        screen.getByTestId('coordinator-model-picker-trigger').getAttribute('data-model'),
      ).toBe('gemini-4-carbon'),
    );

    expect(screen.getByTestId('coordinator-reply-status-c1').textContent).toBe('已停止生成');
    expect(screen.getByTestId('coordinator-reply-status-e1').textContent).toBe('调用失败');
    expect(screen.getByTestId('coordinator-reply-error-e1').textContent).toContain(
      'ACP 会话异常中断',
    );
  });

  it('展示上下文用量读数、SYSTEM_RESET 分隔线，并支持一键新会话', async () => {
    const user = userEvent.setup();
    const { runtime, resetCoordinatorSession } = makeRuntime();
    const notify = vi.fn();
    const turn = makeTurn({
      id: 'u1',
      seqNumber: 1,
      userPrompt: '先做第一件事',
      assistantText: '完成',
      usageUsed: 12400,
      usageSize: 1_000_000,
      completedAt: plusSeconds(8),
    });
    const reset = makeTurn({
      id: 'reset1',
      seqNumber: 2,
      origin: 'SYSTEM_RESET',
      userPrompt: '',
      assistantText: '',
      startedAt: plusSeconds(9),
    });
    const snapshot = makeChatSnapshot({ coordinatorTurns: { u1: turn, reset1: reset } });

    renderWithWorkspace(<CoordinatorPanel />, {
      runtime,
      notify,
      state: makeRuntimeState(snapshot, {
        coordinatorUsage: {
          r1: { used: 12400, size: 1_000_000, updatedAt: BASE_TIME },
        },
      }),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: null,
    });

    const usage = screen.getByTestId('coordinator-usage');
    expect(usage.textContent).toContain('上下文 12.4k / 1.0M · 1%');
    expect(usage.getAttribute('title')).toContain('12400');
    expect(usage.getAttribute('title')).toContain('1000000');

    const marker = screen.getByTestId('coordinator-reset-reset1');
    expect(marker.textContent).toContain('已重置总控上下文');

    await user.click(screen.getByTestId('coordinator-reset-session'));
    await waitFor(() => expect(resetCoordinatorSession).toHaveBeenCalledWith('r1'));
    expect(notify).toHaveBeenCalledWith('success', '总控会话已重置，开启全新上下文');
  });

  it('无缓存用量时回退最近一轮 usageUsed/usageSize 读数', async () => {
    const { runtime } = makeRuntime();
    const turn = makeTurn({
      id: 'u1',
      seqNumber: 1,
      usageUsed: 12400,
      usageSize: 1_000_000,
    });
    const snapshot = makeChatSnapshot({ coordinatorTurns: { u1: turn } });
    renderWithWorkspace(<CoordinatorPanel />, {
      runtime,
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: null,
    });
    await waitFor(() => expect(screen.queryByText('模型目录加载中…')).toBeNull());
    await waitFor(() =>
      expect(
        screen.getByTestId('coordinator-model-picker-trigger').getAttribute('data-model'),
      ).toBe('gemini-4-carbon'),
    );
    expect(screen.getByTestId('coordinator-usage').textContent).toContain(
      '上下文 12.4k / 1.0M · 1%',
    );
  });
});

describe('默认收起聚合执行轨迹', () => {
  it('总控执行轨迹默认收起，展开后显示合并思考段与配对工具行，入参出参默认折叠且无协议原始 JSON', async () => {
    const user = userEvent.setup();
    const { runtime } = makeRuntime();
    const turn = makeTurn({
      id: 'u1',
      seqNumber: 1,
      assistantText: '处理完成。',
      traceItems: [
        {
          id: 'th-1',
          kind: 'thinking',
          text: '先梳理需求\n',
          startedAt: BASE_TIME,
          updatedAt: BASE_TIME,
        },
        {
          id: 'th-2',
          kind: 'thinking',
          text: '再拟定实现方案',
          startedAt: BASE_TIME,
          updatedAt: plusSeconds(1),
        },
        {
          id: 'tool-1',
          kind: 'tool',
          toolCallId: 'call-1',
          title: 'read_file',
          toolKind: 'read',
          status: 'completed',
          input: { path: 'src/App.tsx' },
          output: { lines: 120 },
          startedAt: plusSeconds(1),
          completedAt: plusSeconds(3.2),
        },
        {
          id: 'err-1',
          kind: 'error',
          message: '命令返回非零退出码',
          code: 1,
          timestamp: plusSeconds(4),
        },
      ],
      completedAt: plusSeconds(6),
    });
    const snapshot = makeChatSnapshot({ coordinatorTurns: { u1: turn } });
    renderWithWorkspace(<CoordinatorPanel />, {
      runtime,
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: null,
    });

    const trace = screen.getByTestId('coordinator-trace-u1');
    const trigger = trace.querySelector<HTMLButtonElement>('[data-slot="trace-trigger"]');
    const content = trace.querySelector<HTMLElement>('[data-slot="trace-content"]');
    expect(trigger).toBeTruthy();
    expect(content).toBeTruthy();
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');
    expect(content?.hidden).toBe(true);
    expect(trace.textContent).toContain('思考 · 1 次工具调用 · 1 条错误');

    await user.click(trigger as HTMLButtonElement);
    expect(trigger?.getAttribute('aria-expanded')).toBe('true');
    expect(content?.hidden).toBe(false);

    const thinkingBlocks = screen.getAllByTestId('trace-thinking');
    expect(thinkingBlocks).toHaveLength(1);
    expect(thinkingBlocks[0]?.textContent).toContain('先梳理需求');
    expect(thinkingBlocks[0]?.textContent).toContain('再拟定实现方案');

    const toolRow = screen.getByTestId('trace-tool-call-1');
    expect(toolRow.textContent).toContain('调用工具：read_file');
    expect(toolRow.textContent).toContain('耗时 2.2s');
    expect(screen.queryByTestId('trace-tool-io-call-1')).toBeNull();

    await user.click(screen.getByTestId('trace-tool-toggle-call-1'));
    const io = screen.getByTestId('trace-tool-io-call-1');
    expect(io.textContent).toContain('src/App.tsx');
    expect(io.textContent).toContain('120');

    const turnText = screen.getByTestId('coordinator-turn-u1').textContent ?? '';
    expect(turnText).not.toContain('config_option_update');
    expect(turnText).not.toContain('available_commands_update');
    expect(turnText).not.toContain('usage_update');
  });

  it('Worker 执行轨迹默认收起、按 reduceTraceUpdate 聚合去噪，Worker 实时回复走 ChatMarkdown', async () => {
    const user = userEvent.setup();
    const task = makeTask({
      id: 't1',
      status: 'RUNNING',
      providerId: 'agy',
      model: 'gemini-4-neon',
      effort: 'high',
      activeSessionId: 's-worker',
    });
    const snapshot = makeChatSnapshot({ tasks: { t1: task } });
    const updates: AcpNormalizedUpdate[] = [
      {
        sessionId: 'acp-worker',
        kind: 'raw',
        updateType: 'config_option_update',
        data: { configId: 'model', value: 'gemini-4-neon' },
        timestamp: BASE_TIME,
      },
      {
        sessionId: 'acp-worker',
        kind: 'commands_updated',
        commands: [{ name: 'compact', description: '压缩上下文', source: 'acp' }],
        timestamp: BASE_TIME,
      },
      {
        sessionId: 'acp-worker',
        kind: 'usage_updated',
        used: 100,
        size: 1000,
        timestamp: BASE_TIME,
      },
      {
        sessionId: 'acp-worker',
        kind: 'thinking',
        text: '先读取文件\n',
        timestamp: plusSeconds(1),
      },
      {
        sessionId: 'acp-worker',
        kind: 'thinking',
        text: '再运行测试',
        timestamp: plusSeconds(2),
      },
      {
        sessionId: 'acp-worker',
        kind: 'tool_started',
        toolCallId: 'w1',
        title: 'run_command',
        toolKind: 'shell',
        input: { cmd: 'pnpm test' },
        timestamp: plusSeconds(2),
      },
      {
        sessionId: 'acp-worker',
        kind: 'tool_completed',
        toolCallId: 'w1',
        status: 'completed',
        output: { exitCode: 0 },
        timestamp: plusSeconds(3.5),
      },
      {
        sessionId: 'acp-worker',
        kind: 'assistant_delta',
        text: '**Worker 完成**',
        timestamp: plusSeconds(4),
      },
    ];

    renderWithWorkspace(<TaskExecutionPanel />, {
      state: makeRuntimeState(snapshot, { taskStreams: { t1: updates } }),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: 't1',
    });

    const trace = screen.getByTestId('task-trace');
    const trigger = trace.querySelector<HTMLButtonElement>('[data-slot="trace-trigger"]');
    const content = trace.querySelector<HTMLElement>('[data-slot="trace-content"]');
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');
    expect(content?.hidden).toBe(true);
    expect(screen.getByTestId('task-trace-summary').textContent).toContain(
      '思考 · 1 次工具调用',
    );
    expect(trace.textContent).toContain('调用工具：run_command');
    expect(trace.textContent).not.toContain('config_option_update');
    expect(trace.textContent).not.toContain('available_commands_update');
    expect(trace.textContent).not.toContain('usage_update');

    await user.click(trigger as HTMLButtonElement);
    expect(trigger?.getAttribute('aria-expanded')).toBe('true');
    expect(content?.hidden).toBe(false);
    const thinkingBlocks = screen.getAllByTestId('trace-thinking');
    expect(thinkingBlocks).toHaveLength(1);
    expect(thinkingBlocks[0]?.textContent).toContain('先读取文件');
    expect(thinkingBlocks[0]?.textContent).toContain('再运行测试');
    expect(screen.queryByTestId('trace-tool-io-w1')).toBeNull();
    await user.click(screen.getByTestId('trace-tool-toggle-w1'));
    expect(screen.getByTestId('trace-tool-io-w1').textContent).toContain('pnpm test');
    expect(screen.getByTestId('trace-tool-io-w1').textContent).toContain('exitCode');

    const assistant = screen.getByTestId('worker-assistant-text');
    expect(assistant.textContent).toContain('Worker 完成');
    expect(assistant.querySelector('strong')?.textContent).toBe('Worker 完成');
  });
});

describe('ChatMarkdown GFM 渲染与安全 SVG 预览', () => {
  it('渲染标题、强调、链接、列表、任务列表、引用、表格与带复制按钮的代码块，SVG 默认安全预览并可切换代码', async () => {
    const user = userEvent.setup();
    const writeText = mockClipboard();
    const markdown = [
      '# 一级标题',
      '',
      '## 二级标题',
      '',
      '这是 **加粗** 与 *斜体*、~~删除线~~、`行内代码` 和 [安全外链](https://example.com)。',
      '',
      '- 无序一',
      '- 无序二',
      '',
      '1. 有序一',
      '2. 有序二',
      '',
      '- [x] 已完成任务',
      '',
      '> 引用块内容',
      '',
      '| 模型 | 得分 |',
      '| --- | ---: |',
      '| Gemini Neon | 75.3 |',
      '',
      '```ts',
      'const answer = 42;',
      '```',
      '',
      '```svg',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" onload="alert(1)"><script>alert("xss")</script><circle cx="5" cy="5" r="4" fill="currentColor" /></svg>',
      '```',
    ].join('\n');

    const { container } = render(<ChatMarkdown content={markdown} />);

    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('一级标题');
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe('二级标题');
    expect(container.querySelector('strong')?.textContent).toBe('加粗');
    expect(container.querySelector('em')?.textContent).toBe('斜体');
    expect(container.querySelector('del')?.textContent).toBe('删除线');
    expect(container.querySelector('code')?.textContent).toBe('行内代码');
    const link = screen.getByRole('link', { name: '安全外链' });
    expect(link.getAttribute('href')).toBe('https://example.com');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    expect(container.querySelector('blockquote')?.textContent).toContain('引用块内容');
    expect(container.querySelectorAll('ol li')).toHaveLength(2);
    expect(container.querySelectorAll('ul li').length).toBeGreaterThanOrEqual(3);
    expect(container.querySelector('input[type="checkbox"]')).toBeTruthy();

    const table = screen.getByRole('table');
    expect(table.textContent).toContain('Gemini Neon');
    expect(table.textContent).toContain('75.3');
    expect(table.className).toContain('tabular-nums');

    const codeBlocks = Array.from(
      container.querySelectorAll<HTMLElement>('[data-slot="code-block"]'),
    );
    expect(codeBlocks).toHaveLength(2);
    expect(codeBlocks[0]?.textContent).toContain('ts');
    expect(codeBlocks[0]?.textContent).toContain('1 行');
    expect(codeBlocks[0]?.textContent).toContain('const');
    expect(codeBlocks[0]?.textContent).toContain('answer');

    const copyButton = codeBlocks[0]?.querySelector<HTMLButtonElement>(
      '[data-testid="code-block-copy"]',
    );
    expect(copyButton).toBeTruthy();
    await user.click(copyButton as HTMLButtonElement);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('const answer = 42;'));
    await waitFor(() => expect(copyButton?.getAttribute('aria-label')).toBe('已复制'));

    const previewImage = screen.getByTestId('svg-preview-image') as HTMLImageElement;
    expect(previewImage.getAttribute('alt')).toBe('SVG 预览');
    const prefix = 'data:image/svg+xml;charset=utf-8,';
    const src = previewImage.getAttribute('src') ?? '';
    expect(src.startsWith(prefix)).toBe(true);
    const decoded = decodeURIComponent(src.slice(prefix.length));
    expect(decoded).toContain('<circle');
    expect(decoded).not.toContain('<script');
    expect(decoded).not.toContain('onload');
    expect(decoded).not.toContain('javascript:');

    await user.click(screen.getByTestId('svg-toggle-code'));
    expect(screen.queryByTestId('svg-preview')).toBeNull();
    expect(codeBlocks[1]?.textContent).toContain('<svg');
    expect(screen.getByTestId('svg-toggle-code').getAttribute('aria-pressed')).toBe('true');

    await user.click(screen.getByTestId('svg-toggle-preview'));
    expect(screen.getByTestId('svg-preview-image')).toBeTruthy();
  });

  it('流式输出中的未闭合 SVG 停留在代码视图，闭合后无缝切出预览', () => {
    const { rerender } = render(
      <ChatMarkdown
        content={'```svg\n<svg xmlns="http://www.w3.org/2000/svg"><circle cx="5" cy="5" r="4"'}
      />,
    );
    expect(screen.queryByTestId('svg-preview')).toBeNull();
    expect(screen.queryByTestId('svg-toggle-preview')).toBeNull();
    expect(screen.getByTestId('chat-markdown').textContent).toContain('<svg');

    rerender(
      <ChatMarkdown
        content={
          '```svg\n<svg xmlns="http://www.w3.org/2000/svg"><circle cx="5" cy="5" r="4" /></svg>\n```'
        }
      />,
    );
    expect(screen.getByTestId('svg-preview-image')).toBeTruthy();
    expect(screen.getByTestId('svg-toggle-preview').getAttribute('aria-pressed')).toBe('true');
  });

  it('超过 40 行的代码块默认折叠为前 24 行，支持展开全部与收起', async () => {
    const user = userEvent.setup();
    const longCode = Array.from({ length: 50 }, (_, index) => `const line${index + 1} = ${index + 1};`).join(
      '\n',
    );
    const { container } = render(<ChatMarkdown content={'```ts\n' + longCode + '\n```'} />);
    const block = container.querySelector<HTMLElement>('[data-slot="code-block"]');
    expect(block?.textContent).toContain('50 行');
    expect(block?.textContent).toContain('line1 = 1');
    expect(block?.textContent).not.toContain('line50');
    const toggle = screen.getByTestId('code-block-toggle');
    expect(toggle.textContent).toContain('展开全部 50 行');
    await user.click(toggle);
    expect(block?.textContent).toContain('line50');
    expect(toggle.textContent).toContain('收起代码');
    await user.click(toggle);
    expect(block?.textContent).not.toContain('line50');
  });
});

describe('Composer 流式停止、斜杠命令与文件引用补全', () => {
  it('流式态展示阶段文案与停止按钮，点击与输入框 Esc 均触发 cancelCoordinatorTurn', async () => {
    const user = userEvent.setup();
    const { runtime, cancelCoordinatorTurn } = makeRuntime();
    const notify = vi.fn();
    const streamingTurn = makeTurn({
      id: 's1',
      seqNumber: 1,
      userPrompt: '流式问答',
      assistantText: '',
      status: 'STREAMING',
      completedAt: undefined,
      model: 'gemini-4-neon',
      effort: 'high',
    });
    const snapshot = makeChatSnapshot({ coordinatorTurns: { s1: streamingTurn } });

    renderWithWorkspace(<CoordinatorPanel />, {
      runtime,
      notify,
      state: makeRuntimeState(snapshot, {
        activeTurnStreams: {
          s1: {
            turnId: 's1',
            runId: 'r1',
            assistantText: '正在流式输出',
            traceItems: [],
            livePhase: 'tool',
            activeToolTitle: 'read_file',
            updatedAt: BASE_TIME,
          },
        },
      }),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: null,
    });

    expect(screen.queryByTestId('coordinator-send')).toBeNull();
    expect(screen.getByTestId('coordinator-live-phase-s1').textContent).toContain(
      '调用工具：read_file',
    );
    expect(screen.getByTestId('coordinator-reply-text-s1').textContent).toContain('正在流式输出');
    const stop = screen.getByTestId('coordinator-stop');
    expect(stop.textContent).toContain('停止');

    await user.click(stop);
    await waitFor(() => expect(cancelCoordinatorTurn).toHaveBeenCalledWith('r1'));
    expect(notify).toHaveBeenCalledWith('success', '已请求停止本轮生成');

    const input = screen.getByTestId('coordinator-input');
    await user.click(input);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(cancelCoordinatorTurn).toHaveBeenCalledTimes(2));
  });

  it('挂载时水合 getCoordinatorMeta，斜杠补全键盘选择 /new 触发 resetCoordinatorSession', async () => {
    const user = userEvent.setup();
    const { runtime, getCoordinatorMeta, resetCoordinatorSession } = makeRuntime();
    const notify = vi.fn();
    const snapshot = makeChatSnapshot({ coordinatorTurns: {} });
    renderWithWorkspace(<CoordinatorPanel />, {
      runtime,
      notify,
      state: makeRuntimeState(snapshot, {
        coordinatorCommands: {
          r1: [{ name: 'compact', description: '压缩上下文', inputHint: '[说明]', source: 'acp' }],
        },
      }),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: null,
    });

    await waitFor(() => expect(getCoordinatorMeta).toHaveBeenCalledWith('r1'));
    const input = screen.getByTestId('coordinator-input') as HTMLTextAreaElement;
    await user.click(input);
    await user.type(input, '/ne');

    const menu = screen.getByTestId('slash-command-menu');
    expect(menu.textContent).toContain('内置');
    expect(screen.getByTestId('slash-option-new').getAttribute('aria-selected')).toBe('true');

    await user.keyboard('{Enter}');
    await waitFor(() => expect(resetCoordinatorSession).toHaveBeenCalledWith('r1'));
    expect(notify).toHaveBeenCalledWith('success', '总控会话已重置，开启全新上下文');
    expect(input.value).toBe('');
  });

  it('TASK-023: 新对话冷启动（turns 为空）经 getCoordinatorMeta 水合后键入 / 立即展示 CLI skills', async () => {
    const user = userEvent.setup();
    const snapshot = makeChatSnapshot({ coordinatorTurns: {} });
    const cliSkill = {
      name: 'grill',
      description: '需求澄清 CLI 技能',
      inputHint: '<主题>',
      source: 'acp' as const,
    };
    let pushHydratedCommands: ((commands: typeof cliSkill[]) => void) | undefined;
    const hydratedCommands = [cliSkill];

    const getCoordinatorMeta = vi.fn(async (runId: string) => {
      const response = {
        ok: true,
        runId,
        sessionActive: false,
        commands: [
          { name: 'new', description: '重置总控会话', source: 'builtin' as const },
          ...hydratedCommands,
        ],
      };
      // Mirror SwitchboardClientRuntime.getCoordinatorMeta updating coordinatorCommands state.
      setTimeout(() => pushHydratedCommands?.(hydratedCommands), 0);
      return response;
    });
    const { runtime } = makeRuntime({ getCoordinatorMeta });

    function ColdStartHarness() {
      const [state, setState] = React.useState(() =>
        makeRuntimeState(snapshot, { coordinatorCommands: {} }),
      );
      pushHydratedCommands = (commands) => {
        setState((prev) => ({
          ...prev,
          coordinatorCommands: { ...prev.coordinatorCommands, r1: commands },
        }));
      };
      const value = buildWorkspaceValue({
        runtime,
        state,
        selectedProjectId: 'p1',
        selectedRunId: 'r1',
        selectedTaskId: null,
      });
      return (
        <WorkspaceContext.Provider value={value}>
          <CoordinatorPanel />
        </WorkspaceContext.Provider>
      );
    }

    render(<ColdStartHarness />);
    await waitFor(() => expect(getCoordinatorMeta).toHaveBeenCalledWith('r1'));
    await waitFor(() => expect(pushHydratedCommands).toBeDefined());

    const input = screen.getByTestId('coordinator-input') as HTMLTextAreaElement;
    await user.click(input);
    await user.type(input, '/');

    const menu = await screen.findByTestId('slash-command-menu');
    expect(menu.textContent).toContain('grill');
    const option = screen.getByTestId('slash-option-grill');
    expect(option.textContent).toContain('需求澄清 CLI 技能');
    expect(option.textContent).toContain('CLI');
  });

  it('TASK-023: 同一 runId 切换总控 CLI（coordinatorProvider 变更）时自动重新调用 getCoordinatorMeta', async () => {
    const snapshot = makeChatSnapshot({ coordinatorTurns: {} });
    const { runtime, getCoordinatorMeta } = makeRuntime();
    const { value, rerender } = renderWithWorkspace(<CoordinatorPanel />, {
      runtime,
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: null,
    });

    await waitFor(() => expect(getCoordinatorMeta).toHaveBeenCalledTimes(1));
    expect(getCoordinatorMeta).toHaveBeenLastCalledWith('r1');

    const nextSnapshot = makeChatSnapshot({
      coordinatorTurns: {},
      projects: {
        p1: {
          ...snapshot.projects.p1!,
          coordinatorProvider: 'qoderclicn',
        },
      },
    });
    rerender(
      <WorkspaceContext.Provider
        value={{
          ...value,
          state: makeRuntimeState(nextSnapshot, {
            coordinatorCommands: value.state.coordinatorCommands,
          }),
        }}
      >
        <CoordinatorPanel />
      </WorkspaceContext.Provider>,
    );

    await waitFor(() => expect(getCoordinatorMeta).toHaveBeenCalledTimes(2));
    expect(getCoordinatorMeta).toHaveBeenLastCalledWith('r1');
  });

  it('斜杠菜单展示 CLI 命令并回填，/effort medium 直接切换，无参数 /effort 打开面板聚焦滑块，无参数 /model 聚焦模型列表', async () => {
    const user = userEvent.setup();
    const { runtime, updateCoordinatorConfig, sendCoordinatorPrompt } = makeRuntime();
    const notify = vi.fn();
    const snapshot = makeChatSnapshot({ coordinatorTurns: {} });
    renderWithWorkspace(<CoordinatorPanel />, {
      runtime,
      notify,
      state: makeRuntimeState(snapshot, {
        coordinatorCommands: {
          r1: [{ name: 'compact', description: '压缩上下文', inputHint: '[说明]', source: 'acp' }],
        },
      }),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: null,
    });

    await waitFor(() =>
      expect(
        screen.getByTestId('coordinator-model-picker-trigger').getAttribute('data-effort'),
      ).toBe('high'),
    );
    const input = screen.getByTestId('coordinator-input') as HTMLTextAreaElement;
    await user.click(input);

    await user.type(input, '/co');
    const option = screen.getByTestId('slash-option-compact');
    expect(option.textContent).toContain('CLI');
    expect(option.textContent).toContain('压缩上下文');
    expect(option.textContent).toContain('[说明]');
    await user.keyboard('{Enter}');
    await waitFor(() => expect(input.value).toBe('/compact '));

    await user.clear(input);
    await user.type(input, '/ef');
    expect(screen.getByTestId('slash-option-effort').getAttribute('aria-selected')).toBe('true');
    await user.keyboard('{ArrowDown}');
    await user.keyboard('{ArrowUp}');
    await user.keyboard('{Enter}');
    await waitFor(() => expect(input.value).toBe('/effort '));
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByTestId('coordinator-model-popover')).toBeTruthy());
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('coordinator-effort-slider')),
    );
    expect(input.value).toBe('');

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('coordinator-model-popover')).toBeNull());

    await user.click(input);
    await user.type(input, '/model');
    await user.keyboard('{Enter}');
    await waitFor(() => expect(input.value).toBe('/model '));
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByTestId('coordinator-model-popover')).toBeTruthy());
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('model-option-gemini-4-carbon')),
    );
    expect(input.value).toBe('');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('coordinator-model-popover')).toBeNull());

    await user.click(input);
    await user.type(input, '/effort medium');
    await user.keyboard('{Enter}');
    await waitFor(() =>
      expect(updateCoordinatorConfig).toHaveBeenCalledWith('r1', {
        coordinatorModel: 'gemini-4-carbon',
        coordinatorEffort: 'medium',
      }),
    );
    await waitFor(() => expect(input.value).toBe(''));
    expect(notify).toHaveBeenCalledWith('success', '总控已切换为 Gemini Carbon · 中思考');
    expect(sendCoordinatorPrompt).not.toHaveBeenCalled();
  });

  it('@ 仓库文件检索防抖调用 searchProjectFiles，键盘选中后替换为 @相对路径 ', async () => {
    const user = userEvent.setup();
    const { runtime, searchProjectFiles } = makeRuntime();
    const snapshot = makeChatSnapshot({ coordinatorTurns: {} });
    renderWithWorkspace(<CoordinatorPanel />, {
      runtime,
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: null,
    });

    const input = screen.getByTestId('coordinator-input') as HTMLTextAreaElement;
    await user.click(input);
    await user.type(input, '请检查 @App');

    await waitFor(() => expect(searchProjectFiles).toHaveBeenCalledWith('p1', 'App', 30), {
      timeout: 2500,
    });
    const menu = await screen.findByTestId('file-mention-menu');
    expect(menu.textContent).toContain('App.tsx');
    expect(menu.textContent).toContain('src');
    const option = screen.getByTestId('file-option-src/App.tsx');
    expect(option.querySelector('span.text-accent-text')?.textContent).toBe('App');
    expect(option.getAttribute('aria-selected')).toBe('true');

    await user.keyboard('{Enter}');
    await waitFor(() => expect(input.value).toBe('请检查 @src/App.tsx '));
    expect(screen.queryByTestId('file-mention-menu')).toBeNull();
  });

  it('发送瞬间立即清空输入框（无需等待 sendCoordinatorPrompt 返回），仅在无新轮次失败且未继续键入时回填', async () => {
    const user = userEvent.setup();
    const { runtime } = makeRuntime();
    const snapshot = makeChatSnapshot({ coordinatorTurns: {} });

    let resolvePrompt!: (ok: boolean) => void;
    const sendCoordinatorPrompt = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolvePrompt = resolve;
        }),
    );

    renderWithWorkspace(<CoordinatorPanel />, {
      runtime,
      sendCoordinatorPrompt,
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: null,
    });

    const input = screen.getByTestId('coordinator-input') as HTMLTextAreaElement;
    await user.click(input);
    await user.type(input, '请帮我拆解登录模块任务');
    expect(input.value).toBe('请帮我拆解登录模块任务');

    await user.click(screen.getByTestId('coordinator-send'));

    // Immediately cleared BEFORE sendCoordinatorPrompt resolves
    expect(sendCoordinatorPrompt).toHaveBeenCalledWith('r1', '请帮我拆解登录模块任务');
    expect(input.value).toBe('');

    // Simulate transport failure before any turn was created -> prompt restored
    resolvePrompt(false);
    await waitFor(() => expect(input.value).toBe('请帮我拆解登录模块任务'));

    // Send again, user types something new while in-flight, then fails -> keep user's new text
    await user.click(screen.getByTestId('coordinator-send'));
    expect(input.value).toBe('');
    await user.type(input, '新的补充说明');
    resolvePrompt(false);
    await waitFor(() => expect(screen.getByTestId('coordinator-send')).toBeTruthy());
    expect(input.value).toBe('新的补充说明');
  });

  it('输入法组合态（isComposing / keyCode 229）按 Enter 不会误发送，组合结束后 Enter 正常发送', async () => {
    const user = userEvent.setup();
    const { runtime } = makeRuntime();
    const sendCoordinatorPrompt = vi.fn(async () => true);
    const snapshot = makeChatSnapshot({ coordinatorTurns: {} });

    renderWithWorkspace(<CoordinatorPanel />, {
      runtime,
      sendCoordinatorPrompt,
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      selectedTaskId: null,
    });

    const input = screen.getByTestId('coordinator-input') as HTMLTextAreaElement;
    await user.click(input);
    await user.type(input, 'nihao');

    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', isComposing: true });
    expect(sendCoordinatorPrompt).not.toHaveBeenCalled();
    expect(input.value).toBe('nihao');

    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', keyCode: 229 });
    expect(sendCoordinatorPrompt).not.toHaveBeenCalled();
    expect(input.value).toBe('nihao');

    await user.keyboard('{Enter}');
    expect(sendCoordinatorPrompt).toHaveBeenCalledWith('r1', 'nihao');
  });
});
