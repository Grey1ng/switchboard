// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { TerminalSessionInfo } from '@switchboard/contracts';
import type { SwitchboardClientRuntime } from '@switchboard/client-runtime';
import { TerminalPanel } from '@/components/panels/TerminalPanel';
import { readTerminalThemeFromCss } from '@/lib/terminal-theme';
import { applyThemeToDocument } from '@/lib/theme';
import {
  makeProject,
  makeRuntimeState,
  makeSnapshot,
  makeTask,
  renderWithWorkspace,
} from '@/test-utils';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const xtermMocks = vi.hoisted(() => {
  const terminals: Array<{
    options: Record<string, unknown>;
    cols: number;
    rows: number;
    reset: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
    clear: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
    open: ReturnType<typeof vi.fn>;
    loadAddon: ReturnType<typeof vi.fn>;
    dataHandler?: (data: string) => void;
  }> = [];
  const fits: Array<{ fit: ReturnType<typeof vi.fn> }> = [];
  const searches: Array<{ findNext: ReturnType<typeof vi.fn>; findPrevious: ReturnType<typeof vi.fn> }> = [];

  class MockTerminal {
    options: Record<string, unknown>;
    cols = 100;
    rows = 28;
    reset = vi.fn();
    write = vi.fn();
    clear = vi.fn();
    dispose = vi.fn();
    open = vi.fn();
    loadAddon = vi.fn();
    dataHandler?: (data: string) => void;
    constructor(opts: Record<string, unknown>) {
      this.options = { ...opts };
      terminals.push(this as never);
    }
    onData(cb: (data: string) => void) {
      this.dataHandler = cb;
      return { dispose: () => undefined };
    }
  }
  class MockFitAddon {
    fit = vi.fn();
    activate() {}
    constructor() {
      fits.push(this as never);
    }
  }
  class MockSearchAddon {
    findNext = vi.fn();
    findPrevious = vi.fn();
    activate() {}
    constructor() {
      searches.push(this as never);
    }
  }
  class MockWebglAddon {
    activate() {}
    dispose() {}
    onContextLoss() {
      return { dispose: () => undefined };
    }
  }
  return { terminals, fits, searches, MockTerminal, MockFitAddon, MockSearchAddon, MockWebglAddon };
});

vi.mock('@xterm/xterm', () => ({ Terminal: xtermMocks.MockTerminal }));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: xtermMocks.MockFitAddon }));
vi.mock('@xterm/addon-search', () => ({ SearchAddon: xtermMocks.MockSearchAddon }));
vi.mock('@xterm/addon-webgl', () => ({ WebglAddon: xtermMocks.MockWebglAddon }));

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  readonly url: string;
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.();
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  emitFrame(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  lastSentFrames(): Array<Record<string, unknown>> {
    return this.sent.map((s) => JSON.parse(s) as Record<string, unknown>);
  }
}

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  cb: () => void;
  constructor(cb: () => void) {
    this.cb = cb;
    FakeResizeObserver.instances.push(this);
  }
  observe() {}
  unobserve() {}
  disconnect() {}
}

function makeSession(overrides: Partial<TerminalSessionInfo> = {}): TerminalSessionInfo {
  return {
    id: 'term-1',
    projectId: 'p1',
    taskId: 't1',
    title: 'Worktree 终端',
    cwd: 'E:/wt/t1',
    cwdScope: 'worktree',
    shell: 'powershell.exe',
    cols: 100,
    rows: 28,
    status: 'RUNNING',
    createdAt: '2026-12-28T00:00:00.000Z',
    lastActivityAt: '2026-12-28T00:00:00.000Z',
    ...overrides,
  };
}

function setupWorkspace(overrides: {
  initialTerminals?: TerminalSessionInfo[];
  createImpl?: (input: { projectId: string; cwdScope?: 'worktree' | 'project'; taskId?: string }) => Promise<{ ok: boolean; terminal: TerminalSessionInfo }>;
} = {}) {
  const sessions = [...(overrides.initialTerminals ?? [])];
  const createTerminal = vi.fn(async (input: { projectId: string; cwdScope?: 'worktree' | 'project'; taskId?: string }) => {
    if (overrides.createImpl) return overrides.createImpl(input);
    const created = makeSession({
      id: `term-new-${sessions.length + 1}`,
      cwdScope: input.cwdScope ?? 'project',
      title: input.cwdScope === 'worktree' ? 'Worktree 终端' : '主目录终端',
      cwd: input.cwdScope === 'worktree' ? 'E:/wt/t1' : 'E:/demo-repo',
    });
    sessions.push(created);
    return { ok: true, terminal: created };
  });
  const deleteTerminal = vi.fn(async (id: string) => ({ ok: true, id }));
  const listTerminals = vi.fn(async () => ({ ok: true, terminals: [...sessions] }));

  const project = makeProject({ repoPath: 'E:/demo-repo' });
  const task = makeTask({ worktreePath: 'E:/wt/t1' });
  const snapshot = makeSnapshot({ projects: { p1: project }, tasks: { t1: task } });
  const state = makeRuntimeState(snapshot);
  const runtime = {
    listTerminals,
    createTerminal,
    deleteTerminal,
    resizeTerminal: vi.fn(),
    buildTerminalWsUrl: (id: string) => `ws://127.0.0.1:4310/ws/terminals/${id}?token=test-token`,
  } as unknown as SwitchboardClientRuntime;

  const utils = renderWithWorkspace(<TerminalPanel />, {
    runtime,
    state,
    selectedProjectId: 'p1',
    selectedTaskId: 't1',
  });
  return { ...utils, createTerminal, deleteTerminal, listTerminals };
}

beforeEach(() => {
  FakeWebSocket.instances = [];
  FakeResizeObserver.instances = [];
  xtermMocks.terminals.length = 0;
  xtermMocks.fits.length = 0;
  xtermMocks.searches.length = 0;
  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  document.documentElement.className = '';
  document.documentElement.removeAttribute('style');
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.themeMode;
});

describe('TerminalPanel 多标签、帧渲染与交互', () => {
  it('空态一键新建 Worktree 终端、切换主目录终端、多标签切换与关闭', async () => {
    const user = userEvent.setup();
    const { createTerminal, deleteTerminal } = setupWorkspace();

    await screen.findByTestId('terminal-empty');
    await user.click(screen.getByTestId('terminal-empty-create-worktree'));

    await waitFor(() => expect(createTerminal).toHaveBeenCalledTimes(1));
    expect(createTerminal.mock.calls[0]?.[0]).toMatchObject({ projectId: 'p1', cwdScope: 'worktree' });
    await screen.findByTestId('terminal-tab-term-new-1');
    expect(screen.getByText('Worktree')).toBeTruthy();
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(FakeWebSocket.instances[0]?.url).toContain('/ws/terminals/term-new-1');

    // 再新建一个主目录终端
    await user.click(screen.getByTestId('terminal-create-project'));
    await screen.findByTestId('terminal-tab-term-new-2');
    expect(screen.getByText('主目录')).toBeTruthy();

    // 切回第一个标签：旧 WS 关闭，新 WS 建立
    await user.click(screen.getByTestId('terminal-tab-term-new-1'));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(3));
    expect(FakeWebSocket.instances[1]?.readyState).toBe(3);

    // 关闭活跃标签后回落到剩余标签
    await user.click(screen.getByTestId('terminal-close-term-new-1'));
    await waitFor(() => expect(deleteTerminal).toHaveBeenCalledWith('term-new-1'));
    await waitFor(() => expect(screen.queryByTestId('terminal-tab-term-new-1')).toBeNull());
    expect(screen.getByTestId('terminal-tab-term-new-2')).toBeTruthy();
  });

  it('处理 snapshot / output / exit 帧、断线重连、搜索快捷键与主题热切换', async () => {
    applyThemeToDocument('dark', { doc: document });
    document.documentElement.style.setProperty('--card', 'black');
    document.documentElement.style.setProperty('--foreground', 'white');

    const initial = makeSession({ id: 'term-a' });
    setupWorkspace({ initialTerminals: [initial] });

    await screen.findByTestId('terminal-tab-term-a');
    const ws = await waitFor(() => {
      expect(FakeWebSocket.instances.length).toBe(1);
      return FakeWebSocket.instances[0]!;
    });
    const term = xtermMocks.terminals[0]!;

    act(() => {
      ws.open();
      ws.emitFrame({ type: 'snapshot', session: initial, data: '历史缓冲快照' });
      ws.emitFrame({ type: 'output', data: '\n新增中文输出' });
    });
    expect(term.reset).toHaveBeenCalled();
    expect(term.write).toHaveBeenCalledWith('历史缓冲快照');
    expect(term.write).toHaveBeenCalledWith('\n新增中文输出');

    // 输入数据经 WS 发往 PTY
    act(() => {
      term.dataHandler?.('dir\r');
    });
    expect(ws.lastSentFrames().some((f) => f.type === 'input' && f.data === 'dir\r')).toBe(true);

    // 退出后展示退出码并保留输出
    act(() => {
      ws.emitFrame({ type: 'exit', exitCode: 0 });
    });
    expect(screen.getByTestId('terminal-status-text').textContent).toContain('已退出 · 代码 0');

    // 断线出现重连按钮，点击后新建 WS
    act(() => {
      ws.close();
    });
    const reconnectBtn = await screen.findByTestId('terminal-reconnect');
    fireEvent.click(reconnectBtn);
    await waitFor(() => expect(FakeWebSocket.instances.length).toBe(2));

    // 搜索栏开关与 Enter / Shift+Enter / Esc
    fireEvent.click(screen.getByTestId('terminal-search-toggle'));
    const searchInput = screen.getByLabelText('搜索终端输出') as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: '中文' } });
    fireEvent.keyDown(searchInput, { key: 'Enter' });
    expect(xtermMocks.searches[0]?.findNext).toHaveBeenCalledWith('中文');
    fireEvent.keyDown(searchInput, { key: 'Enter', shiftKey: true });
    expect(xtermMocks.searches[0]?.findPrevious).toHaveBeenCalledWith('中文');
    fireEvent.keyDown(searchInput, { key: 'Escape' });
    expect(screen.queryByTestId('terminal-search-bar')).toBeNull();

    // 主题切换：MutationObserver 触发 xterm 语义主题更新
    document.documentElement.style.setProperty('--card', 'white');
    applyThemeToDocument('light', { doc: document });
    await waitFor(() => {
      const theme = term.options.theme as { background?: string; foreground?: string };
      expect(theme.background).toBe('white');
    });

    // ResizeObserver 触发 fit 并发送 resize
    act(() => {
      FakeResizeObserver.instances.forEach((inst) => inst.cb());
    });
    await waitFor(
      () => {
        expect(xtermMocks.fits[0]!.fit).toHaveBeenCalled();
        expect(ws.lastSentFrames().some((f) => f.type === 'resize')).toBe(true);
      },
      { timeout: 2000 },
    );
  });
});

describe('终端主题与前端红线', () => {
  it('readTerminalThemeFromCss 随亮暗 CSS 变量读取对应颜色且无硬编码回退色值', () => {
    document.documentElement.style.setProperty('--card', 'black');
    document.documentElement.style.setProperty('--foreground', 'white');
    document.documentElement.style.setProperty('--muted-foreground', 'gray');
    document.documentElement.style.setProperty('--accent', 'orange');
    document.documentElement.style.setProperty('--accent-text', 'gold');
    document.documentElement.style.setProperty('--success', 'green');
    document.documentElement.style.setProperty('--destructive', 'red');
    document.documentElement.style.setProperty('--border', 'dimgray');
    document.documentElement.style.setProperty('--muted', 'navy');
    document.documentElement.style.setProperty('--font-mono', 'TestMono, monospace');

    const darkTheme = readTerminalThemeFromCss(document);
    expect(darkTheme.theme.background).toBe('black');
    expect(darkTheme.theme.foreground).toBe('white');
    expect(darkTheme.theme.green).toBe('green');
    expect(darkTheme.fontFamily).toBe('TestMono, monospace');

    document.documentElement.style.setProperty('--card', 'white');
    document.documentElement.style.setProperty('--foreground', 'navy');
    applyThemeToDocument('light', { doc: document });
    const lightTheme = readTerminalThemeFromCss(document);
    expect(lightTheme.theme.background).toBe('white');
    expect(lightTheme.theme.foreground).toBe('navy');
  });

  it('静态检查：TerminalPanel.tsx 与 terminal-theme.ts 零 hex 色值、零 dark: 覆写、零 Emoji', () => {
    const panelSrc = fs.readFileSync(path.resolve(process.cwd(), 'apps/web/src/components/panels/TerminalPanel.tsx'), 'utf8');
    const themeSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'apps/web/src/lib/terminal-theme.ts'),
      'utf8',
    );
    const hexRe = /#[0-9a-fA-F]{3,8}\b/;
    const darkOverrideRe = /\bdark:/;
    const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
    for (const src of [panelSrc, themeSrc]) {
      expect(hexRe.test(src)).toBe(false);
      expect(darkOverrideRe.test(src)).toBe(false);
      expect(emojiRe.test(src)).toBe(false);
    }
  });
});
