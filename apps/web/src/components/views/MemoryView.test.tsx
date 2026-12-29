// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SwitchboardClientRuntime, MemoryDocument } from '@switchboard/client-runtime';
import { MemoryView } from '@/components/views/MemoryView';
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

function makeMemoryDoc(overrides: Partial<MemoryDocument> = {}): MemoryDocument {
  return {
    id: 'mem-notes',
    slug: 'notes',
    topic: '架构说明',
    kind: 'memory',
    projectId: 'p1',
    filePath: '/data/memory/notes.md',
    version: 2,
    contentHash: 'hash-v2',
    mirroredToRepo: false,
    updatedAt: TEST_TIME,
    content: '# 架构\n\n- 使用 ACP 编排',
    ...overrides,
  };
}

interface RuntimeMocks {
  getProjectMemory: ReturnType<typeof vi.fn>;
  getMemoryDocument: ReturnType<typeof vi.fn>;
  saveProjectMemory: ReturnType<typeof vi.fn>;
  deleteProjectMemory: ReturnType<typeof vi.fn>;
  setProjectMemorySync: ReturnType<typeof vi.fn>;
}

function makeMemoryRuntime(overrides: Partial<RuntimeMocks> = {}) {
  const getProjectMemory =
    overrides.getProjectMemory ??
    vi.fn(async () => ({
      ok: true,
      projectId: 'p1',
      memories: [makeMemoryDoc()],
      handoffs: [],
    }));
  const getMemoryDocument =
    overrides.getMemoryDocument ??
    vi.fn(async () => ({ ok: true, memory: makeMemoryDoc() }));
  const saveProjectMemory =
    overrides.saveProjectMemory ??
    vi.fn(async (_projectId: string, slug: string, input: { topic?: string; content: string }) => ({
      ok: true,
      memory: makeMemoryDoc({
        slug,
        topic: input.topic ?? slug,
        content: input.content,
        version: 3,
        contentHash: 'hash-v3',
      }),
    }));
  const deleteProjectMemory =
    overrides.deleteProjectMemory ??
    vi.fn(async (_projectId: string, slug: string) => ({ ok: true, deleted: true, slug }));
  const setProjectMemorySync =
    overrides.setProjectMemorySync ??
    vi.fn(async (projectId: string, syncMemoryToRepo: boolean) => ({
      ok: true,
      projectId,
      syncMemoryToRepo,
      mirroredCount: syncMemoryToRepo ? 3 : 0,
      files: syncMemoryToRepo ? ['.agent-collab/memory/notes.md'] : [],
    }));
  const runtime = {
    getProjectMemory,
    getMemoryDocument,
    saveProjectMemory,
    deleteProjectMemory,
    setProjectMemorySync,
  } as unknown as SwitchboardClientRuntime;
  return {
    runtime,
    mocks: { getProjectMemory, getMemoryDocument, saveProjectMemory, deleteProjectMemory, setProjectMemorySync },
  };
}

function renderMemoryView(
  runtime: SwitchboardClientRuntime,
  options: { syncMemoryToRepo?: boolean; notify?: ReturnType<typeof vi.fn> } = {},
) {
  const snapshot = makeSnapshot({
    latestSeq: 1,
    projects: { p1: makeProject({ syncMemoryToRepo: options.syncMemoryToRepo ?? false }) },
    runs: { r1: makeRun() },
  });
  const notify = options.notify ?? vi.fn();
  return {
    notify,
    ...renderWithWorkspace(<MemoryView />, {
      runtime,
      state: makeRuntimeState(snapshot),
      selectedProjectId: 'p1',
      selectedRunId: 'r1',
      notify,
    }),
  };
}

describe('MemoryView 共享记忆可视化编辑器', () => {
  it('新建共享记忆：填写 slug / 主题 / Markdown 后调用 saveProjectMemory 并自动选中', async () => {
    const user = userEvent.setup();
    const created = makeMemoryDoc({
      id: 'mem-architecture-notes',
      slug: 'architecture-notes',
      topic: '架构说明',
      content: '# 架构\n- 模块边界',
      version: 1,
      contentHash: 'hash-new',
      filePath: '/data/memory/architecture-notes.md',
    });
    const { mocks } = makeMemoryRuntime({
      getProjectMemory: vi.fn(async () => ({
        ok: true,
        projectId: 'p1',
        memories: [],
        handoffs: [],
      })),
      saveProjectMemory: vi.fn(async () => ({ ok: true, memory: created })),
    });
    const { notify } = renderMemoryView(mocksRuntime(mocks));

    await waitFor(() => expect(screen.getByText('暂无共享记忆条目')).toBeTruthy());
    await user.click(screen.getByTestId('memory-new-button'));
    await user.type(screen.getByTestId('memory-create-slug'), 'architecture-notes');
    await user.type(screen.getByTestId('memory-create-topic'), '架构说明');
    await user.type(screen.getByTestId('memory-create-content'), '# 架构\n- 模块边界');
    await user.click(screen.getByTestId('memory-create-submit'));

    await waitFor(() => expect(mocks.saveProjectMemory).toHaveBeenCalledTimes(1));
    expect(mocks.saveProjectMemory).toHaveBeenCalledWith('p1', 'architecture-notes', {
      topic: '架构说明',
      content: '# 架构\n- 模块边界',
    });
    await waitFor(() => expect(screen.getByTestId('memory-item-architecture-notes')).toBeTruthy());
    expect(screen.getByTestId('memory-item-architecture-notes').textContent).toContain('架构说明');
    expect(screen.queryByTestId('memory-create-form')).toBeNull();
    expect(notify).toHaveBeenCalledWith('success', expect.stringContaining('已创建并保存'));
  });

  it('分屏编辑保存：携带 expectedVersion 与 expectedHash，成功后清除未保存状态', async () => {
    const user = userEvent.setup();
    const { runtime, mocks } = makeMemoryRuntime({
      saveProjectMemory: vi.fn(async (_projectId: string, slug: string, input: { topic?: string; content: string }) => ({
        ok: true,
        memory: makeMemoryDoc({
          slug,
          topic: input.topic ?? '架构说明',
          content: input.content,
          version: 3,
          contentHash: 'hash-v3',
        }),
      })),
    });
    const { notify } = renderMemoryView(runtime);

    await waitFor(() => expect(screen.getByTestId('memory-editor-textarea')).toBeTruthy());
    const textarea = screen.getByTestId('memory-editor-textarea') as HTMLTextAreaElement;
    expect(textarea.value).toBe('# 架构\n\n- 使用 ACP 编排');
    expect(screen.queryByTestId('memory-dirty-badge')).toBeNull();

    await user.clear(textarea);
    await user.type(textarea, '# 新架构内容');
    const topicInput = screen.getByTestId('memory-topic-input') as HTMLInputElement;
    await user.clear(topicInput);
    await user.type(topicInput, '新架构说明');
    expect(screen.getByTestId('memory-dirty-badge').textContent).toBe('未保存');

    await user.click(screen.getByTestId('memory-save-button'));
    await waitFor(() => expect(mocks.saveProjectMemory).toHaveBeenCalledTimes(1));
    expect(mocks.saveProjectMemory).toHaveBeenCalledWith('p1', 'notes', {
      topic: '新架构说明',
      content: '# 新架构内容',
      expectedVersion: 2,
      expectedHash: 'hash-v2',
    });
    await waitFor(() => expect(screen.queryByTestId('memory-dirty-badge')).toBeNull());
    expect(screen.getByTestId('memory-view').textContent).toContain('v3');
    expect(notify).toHaveBeenCalledWith('success', '共享记忆已保存');
  });

  it('CAS 409 冲突展示冲突栏，点击「拉取最新版本」刷新内容与版本并清除冲突', async () => {
    const user = userEvent.setup();
    const latest = makeMemoryDoc({
      version: 3,
      contentHash: 'hash-v3',
      content: '# 服务端最新内容',
      topic: '架构说明',
    });
    const { runtime, mocks } = makeMemoryRuntime({
      saveProjectMemory: vi.fn(async () => {
        throw new Error(
          'CAS version conflict for /data/memory/notes.md: expected version 2, current version is 3. Please memory_read latest and retry.',
        );
      }),
      getMemoryDocument: vi.fn(async () => ({ ok: true, memory: latest })),
    });
    const { notify } = renderMemoryView(runtime);

    await waitFor(() => expect(screen.getByTestId('memory-editor-textarea')).toBeTruthy());
    const textarea = screen.getByTestId('memory-editor-textarea') as HTMLTextAreaElement;
    await user.clear(textarea);
    await user.type(textarea, '# 本地草稿');
    await user.click(screen.getByTestId('memory-save-button'));

    await waitFor(() => expect(screen.getByTestId('memory-cas-conflict')).toBeTruthy());
    expect(screen.getByTestId('memory-cas-conflict').textContent).toContain(
      '文件已被其他 Agent 更新（版本冲突）',
    );
    expect(notify).toHaveBeenCalledWith('error', expect.stringContaining('版本冲突'));

    await user.click(screen.getByTestId('memory-reload-latest'));
    await waitFor(() => expect(mocks.getMemoryDocument).toHaveBeenCalledWith('p1', 'notes'));
    await waitFor(() => expect(screen.queryByTestId('memory-cas-conflict')).toBeNull());
    expect((screen.getByTestId('memory-editor-textarea') as HTMLTextAreaElement).value).toBe(
      '# 服务端最新内容',
    );
    expect(screen.getByTestId('memory-view').textContent).toContain('v3');
    expect(notify).toHaveBeenCalledWith('success', expect.stringContaining('已拉取最新版本'));
  });

  it('冲突后可「强行覆盖保存」（不携带 expectedVersion / expectedHash）', async () => {
    const user = userEvent.setup();
    const saveProjectMemory = vi
      .fn()
      .mockRejectedValueOnce(new Error('CAS hash conflict for notes.md: expected hash hash-v2'))
      .mockResolvedValueOnce({
        ok: true,
        memory: makeMemoryDoc({ version: 3, contentHash: 'hash-v3', content: '# 强行覆盖' }),
      });
    const { runtime } = makeMemoryRuntime({ saveProjectMemory });
    renderMemoryView(runtime);

    await waitFor(() => expect(screen.getByTestId('memory-editor-textarea')).toBeTruthy());
    const textarea = screen.getByTestId('memory-editor-textarea') as HTMLTextAreaElement;
    await user.clear(textarea);
    await user.type(textarea, '# 强行覆盖');
    await user.click(screen.getByTestId('memory-save-button'));
    await waitFor(() => expect(screen.getByTestId('memory-cas-conflict')).toBeTruthy());

    await user.click(screen.getByTestId('memory-force-save'));
    await waitFor(() => expect(saveProjectMemory).toHaveBeenCalledTimes(2));
    const secondCall = saveProjectMemory.mock.calls[1]!;
    expect(secondCall[0]).toBe('p1');
    expect(secondCall[1]).toBe('notes');
    expect(secondCall[2]).toEqual({ topic: '架构说明', content: '# 强行覆盖' });
    expect(secondCall[2]).not.toHaveProperty('expectedVersion');
    expect(secondCall[2]).not.toHaveProperty('expectedHash');
    await waitFor(() => expect(screen.queryByTestId('memory-cas-conflict')).toBeNull());
  });

  it('内联二次确认删除共享记忆，不使用原生 confirm', async () => {
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(window, 'confirm');
    const { runtime, mocks } = makeMemoryRuntime();
    renderMemoryView(runtime);

    await waitFor(() => expect(screen.getByTestId('memory-delete-button')).toBeTruthy());
    await user.click(screen.getByTestId('memory-delete-button'));
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(screen.getByTestId('memory-delete-confirm')).toBeTruthy();

    await user.click(screen.getByTestId('memory-delete-confirm-button'));
    await waitFor(() => expect(mocks.deleteProjectMemory).toHaveBeenCalledWith('p1', 'notes'));
    await waitFor(() => expect(screen.queryByTestId('memory-item-notes')).toBeNull());
    confirmSpy.mockRestore();
  });

  it('交接单为只读审计视图：不提供编辑、模式切换与删除按钮', async () => {
    const handoff = makeMemoryDoc({
      id: 'handoff-task-001',
      slug: 'TASK-001',
      topic: 'TASK-001 交接',
      kind: 'handoff',
      content: '# 交接\n\n- 已完成',
    });
    const { runtime } = makeMemoryRuntime({
      getProjectMemory: vi.fn(async () => ({
        ok: true,
        projectId: 'p1',
        memories: [],
        handoffs: [handoff],
      })),
    });
    renderMemoryView(runtime);

    await waitFor(() => expect(screen.getByTestId('memory-handoff-readonly')).toBeTruthy());
    expect(screen.getByTestId('memory-handoff-readonly').textContent).toContain(
      '交接单为审计记录（只读）',
    );
    expect(screen.queryByTestId('memory-save-button')).toBeNull();
    expect(screen.queryByTestId('memory-delete-button')).toBeNull();
    expect(screen.queryByTestId('memory-mode-toggle')).toBeNull();
    expect(screen.queryByTestId('memory-editor-textarea')).toBeNull();
  });

  it('镜像到仓库 .agent-collab/ 开关热切换并 Toast 展示同步文件数', async () => {
    const user = userEvent.setup();
    const { runtime, mocks } = makeMemoryRuntime();
    const { notify } = renderMemoryView(runtime, { syncMemoryToRepo: false });

    await waitFor(() => expect(screen.getByTestId('memory-sync-toggle')).toBeTruthy());
    const toggle = screen.getByTestId('memory-sync-toggle');
    expect(toggle.textContent).toContain('仅存本地');

    await user.click(toggle);
    await waitFor(() => expect(mocks.setProjectMemorySync).toHaveBeenCalledWith('p1', true));
    await waitFor(() =>
      expect(notify).toHaveBeenCalledWith(
        'success',
        '已开启仓库镜像，已同步 3 篇共享记忆至 .agent-collab/memory/',
      ),
    );
    expect(screen.getByTestId('memory-sync-toggle').textContent).toContain('已开启镜像');

    await user.click(screen.getByTestId('memory-sync-toggle'));
    await waitFor(() => expect(mocks.setProjectMemorySync).toHaveBeenCalledWith('p1', false));
    expect(notify).toHaveBeenCalledWith(
      'info',
      '已关闭仓库镜像（仓库已有文件将保留，不再同步后续变更）',
    );
    expect(screen.getByTestId('memory-sync-toggle').textContent).toContain('仅存本地');
  });

  it('旧精简 runtime 缺少 setProjectMemorySync 时禁用镜像开关', async () => {
    const runtime = {
      getProjectMemory: vi.fn(async () => ({
        ok: true,
        projectId: 'p1',
        memories: [makeMemoryDoc()],
        handoffs: [],
      })),
    } as unknown as SwitchboardClientRuntime;
    renderMemoryView(runtime);

    await waitFor(() => expect(screen.getByTestId('memory-sync-toggle')).toBeTruthy());
    expect((screen.getByTestId('memory-sync-toggle') as HTMLButtonElement).disabled).toBe(true);
  });

  it('共享记忆预览升级为 ChatMarkdown：渲染 GFM 表格与只读任务清单复选框', async () => {
    const content = [
      '# 发布检查清单',
      '',
      '| 阶段 | 状态 | 负责人 |',
      '| --- | --- | --- |',
      '| CP-4 前端收尾 | 进行中 | TRAE |',
      '| 终审 PR | 待办 | Qoder |',
      '',
      '- [x] 已完成接口对齐',
      '- [ ] 待完成亮暗截图',
    ].join('\n');
    const { runtime } = makeMemoryRuntime({
      getProjectMemory: vi.fn(async () => ({
        ok: true,
        projectId: 'p1',
        memories: [makeMemoryDoc({ content })],
        handoffs: [],
      })),
    });
    renderMemoryView(runtime);

    await waitFor(() => expect(screen.getByTestId('memory-preview')).toBeTruthy());
    const preview = screen.getByTestId('memory-preview');
    expect(within(preview).getByTestId('chat-markdown')).toBeTruthy();
    const table = preview.querySelector('table');
    expect(table).not.toBeNull();
    expect(table?.textContent).toContain('CP-4 前端收尾');
    expect(table?.textContent).toContain('TRAE');
    const checkboxes = preview.querySelectorAll('input[type="checkbox"]');
    expect(checkboxes).toHaveLength(2);
    expect((checkboxes[0] as HTMLInputElement).checked).toBe(true);
    expect((checkboxes[1] as HTMLInputElement).checked).toBe(false);
    expect((checkboxes[0] as HTMLInputElement).disabled).toBe(true);
  });
});

function mocksRuntime(mocks: RuntimeMocks): SwitchboardClientRuntime {
  return {
    getProjectMemory: mocks.getProjectMemory,
    getMemoryDocument: mocks.getMemoryDocument,
    saveProjectMemory: mocks.saveProjectMemory,
    deleteProjectMemory: mocks.deleteProjectMemory,
    setProjectMemorySync: mocks.setProjectMemorySync,
  } as unknown as SwitchboardClientRuntime;
}
