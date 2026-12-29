import * as React from 'react';
import { Terminal as XtermTerminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { WebglAddon } from '@xterm/addon-webgl';
import {
  TerminalWsServerFrameSchema,
  type TerminalCwdScope,
  type TerminalSessionInfo,
} from '@switchboard/contracts';
import {
  ChevronDown,
  ChevronUp,
  Eraser,
  FolderOpen,
  Plus,
  RefreshCw,
  Search,
  Terminal,
  X,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
import { readTerminalThemeFromCss } from '@/lib/terminal-theme';
import { cn } from '@/lib/utils';
import { useWorkspace } from '@/state/workspace';

const WS_OPEN = 1;
type WsConnectionState = 'idle' | 'connecting' | 'open' | 'closed' | 'error';

function clampSize(value: number, min: number, max: number): number {
  const n = Number.isFinite(value) ? Math.round(value) : min;
  return Math.min(max, Math.max(min, n));
}

function safeParseFrame(raw: unknown): unknown {
  if (typeof raw !== 'string') return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function TerminalPanel() {
  const {
    runtime,
    state,
    selectedProjectId,
    selectedTaskId,
    terminalOpenSignal,
    notify,
  } = useWorkspace();
  const snapshot = state.snapshot;

  const [terminals, setTerminals] = React.useState<TerminalSessionInfo[]>([]);
  const [activeId, setActiveId] = React.useState<string | null>(null);
  const [loadingList, setLoadingList] = React.useState(false);
  const [creating, setCreating] = React.useState(false);
  const [connState, setConnState] = React.useState<WsConnectionState>('idle');
  const [reconnectNonce, setReconnectNonce] = React.useState(0);
  const [searchOpen, setSearchOpen] = React.useState(false);
  const [searchQuery, setSearchQuery] = React.useState('');
  const [errorText, setErrorText] = React.useState<string | null>(null);

  const hostRef = React.useRef<HTMLDivElement | null>(null);
  const termRef = React.useRef<XtermTerminal | null>(null);
  const fitRef = React.useRef<FitAddon | null>(null);
  const searchRef = React.useRef<SearchAddon | null>(null);
  const wsRef = React.useRef<WebSocket | null>(null);
  const doFitRef = React.useRef<() => void>(() => undefined);
  const handledSignalRef = React.useRef(0);

  const selectedTask = selectedTaskId ? snapshot.tasks[selectedTaskId] : undefined;
  const canCreateDefaultWorktree = Boolean(selectedTask?.worktreePath);
  const visibleTerminals = React.useMemo(
    () => terminals.filter((t) => !selectedProjectId || t.projectId === selectedProjectId),
    [terminals, selectedProjectId],
  );
  const activeTerminal = React.useMemo(
    () => visibleTerminals.find((t) => t.id === activeId) ?? null,
    [visibleTerminals, activeId],
  );

  React.useEffect(() => {
    doFitRef.current = () => {
      const fit = fitRef.current;
      const term = termRef.current;
      if (!fit || !term) return;
      try {
        fit.fit();
      } catch {
        return;
      }
      const ws = wsRef.current;
      if (ws && ws.readyState === WS_OPEN) {
        ws.send(
          JSON.stringify({
            type: 'resize',
            cols: clampSize(term.cols, 20, 400),
            rows: clampSize(term.rows, 5, 200),
          }),
        );
      }
    };
  });

  // 初始化 xterm 实例与主题/尺寸观察器
  React.useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const initialTheme = readTerminalThemeFromCss();
    const term = new XtermTerminal({
      convertEol: true,
      cursorBlink: true,
      fontSize: 12,
      fontFamily: initialTheme.fontFamily,
      theme: initialTheme.theme,
      scrollback: 5000,
    });
    const fit = new FitAddon();
    const search = new SearchAddon();
    term.loadAddon(fit);
    term.loadAddon(search);

    let webgl: WebglAddon | null = null;
    try {
      webgl = new WebglAddon();
      webgl.onContextLoss(() => {
        try {
          webgl?.dispose();
        } catch {
          // 已释放时忽略
        }
        webgl = null;
      });
      term.loadAddon(webgl);
    } catch {
      webgl = null;
    }

    term.open(host);
    termRef.current = term;
    fitRef.current = fit;
    searchRef.current = search;

    const dataSub = term.onData((data) => {
      const ws = wsRef.current;
      if (ws && ws.readyState === WS_OPEN) {
        ws.send(JSON.stringify({ type: 'input', data }));
      }
    });

    const themeObserver = new MutationObserver(() => {
      const next = readTerminalThemeFromCss();
      term.options.theme = { ...next.theme };
      term.options.fontFamily = next.fontFamily;
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'data-theme', 'data-theme-mode', 'style'],
    });

    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        if (resizeTimer) clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => doFitRef.current(), 60);
      });
      resizeObserver.observe(host);
    }

    return () => {
      themeObserver.disconnect();
      resizeObserver?.disconnect();
      if (resizeTimer) clearTimeout(resizeTimer);
      try {
        dataSub.dispose();
      } catch {
        // 忽略重复释放
      }
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      searchRef.current = null;
    };
  }, []);

  // 按项目拉取已有终端列表
  React.useEffect(() => {
    let cancelled = false;
    if (!selectedProjectId) {
      setTerminals([]);
      setActiveId(null);
      return;
    }
    setLoadingList(true);
    runtime
      .listTerminals({ projectId: selectedProjectId })
      .then((res) => {
        if (cancelled) return;
        const list = res.terminals ?? [];
        setTerminals(list);
        setActiveId((prev) =>
          prev && list.some((t) => t.id === prev) ? prev : (list[list.length - 1]?.id ?? null),
        );
      })
      .catch((err) => {
        if (!cancelled) setErrorText(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoadingList(false);
      });
    return () => {
      cancelled = true;
    };
  }, [runtime, selectedProjectId]);

  // 活跃终端 PTY WebSocket 桥接
  React.useEffect(() => {
    if (!activeId) {
      setConnState('idle');
      return;
    }
    let disposed = false;
    let url = '';
    try {
      url = runtime.buildTerminalWsUrl(activeId);
    } catch (err) {
      setConnState('error');
      setErrorText(err instanceof Error ? err.message : String(err));
      return;
    }

    setConnState('connecting');
    const ws = new WebSocket(url);
    wsRef.current = ws;

    ws.onopen = () => {
      if (disposed) return;
      setConnState('open');
      setErrorText(null);
      doFitRef.current();
    };
    ws.onmessage = (event) => {
      if (disposed) return;
      const parsed = TerminalWsServerFrameSchema.safeParse(safeParseFrame(event.data));
      if (!parsed.success) return;
      const frame = parsed.data;
      if (frame.type === 'snapshot') {
        const term = termRef.current;
        if (term) {
          term.reset();
          term.write(frame.data);
        }
        setTerminals((prev) => {
          const exists = prev.some((t) => t.id === frame.session.id);
          return exists
            ? prev.map((t) => (t.id === frame.session.id ? frame.session : t))
            : [...prev, frame.session];
        });
        doFitRef.current();
      } else if (frame.type === 'output') {
        termRef.current?.write(frame.data);
      } else if (frame.type === 'exit') {
        setTerminals((prev) =>
          prev.map((t) =>
            t.id === activeId ? { ...t, status: 'EXITED', exitCode: frame.exitCode } : t,
          ),
        );
      } else if (frame.type === 'error') {
        setErrorText(frame.message);
      }
    };
    ws.onclose = () => {
      if (!disposed) setConnState('closed');
    };
    ws.onerror = () => {
      if (!disposed) setConnState('error');
    };

    return () => {
      disposed = true;
      if (wsRef.current === ws) wsRef.current = null;
      try {
        ws.close();
      } catch {
        // 忽略关闭异常
      }
    };
  }, [activeId, reconnectNonce, runtime]);

  const createTerm = React.useCallback(
    async (options: { projectId?: string | null; taskId?: string; cwdScope: TerminalCwdScope }) => {
      const projectId = options.projectId ?? selectedProjectId;
      if (!projectId) {
        setErrorText('请先选择项目后再新建终端');
        return null;
      }
      setCreating(true);
      setErrorText(null);
      try {
        const taskId = options.taskId !== undefined ? options.taskId : selectedTaskId ?? undefined;
        const res = await runtime.createTerminal({
          projectId,
          ...(taskId ? { taskId } : {}),
          cwdScope: options.cwdScope,
        });
        const created = res.terminal;
        setTerminals((prev) =>
          prev.some((t) => t.id === created.id) ? prev : [...prev, created],
        );
        setActiveId(created.id);
        setReconnectNonce(0);
        return created;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setErrorText(message);
        notify('error', `新建终端失败：${message}`);
        return null;
      } finally {
        setCreating(false);
      }
    },
    [runtime, selectedProjectId, selectedTaskId, notify],
  );

  // 响应「打开终端」信号（WorktreePanel 等入口）
  React.useEffect(() => {
    if (!terminalOpenSignal) return;
    if (handledSignalRef.current === terminalOpenSignal.nonce) return;
    handledSignalRef.current = terminalOpenSignal.nonce;
    void createTerm({
      projectId: terminalOpenSignal.projectId ?? selectedProjectId,
      ...(terminalOpenSignal.taskId ? { taskId: terminalOpenSignal.taskId } : {}),
      cwdScope: terminalOpenSignal.scope,
    });
  }, [terminalOpenSignal, createTerm, selectedProjectId]);

  const closeTerm = React.useCallback(
    async (id: string) => {
      setErrorText(null);
      try {
        await runtime.deleteTerminal(id);
        const next = terminals.filter((t) => t.id !== id);
        setTerminals(next);
        if (activeId === id) {
          setActiveId(next[next.length - 1]?.id ?? null);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setErrorText(message);
        notify('error', `关闭终端失败：${message}`);
      }
    },
    [runtime, terminals, activeId, notify],
  );

  const runSearch = (direction: 'next' | 'prev') => {
    if (!searchQuery.trim()) return;
    try {
      if (direction === 'next') searchRef.current?.findNext(searchQuery);
      else searchRef.current?.findPrevious(searchQuery);
    } catch {
      // 搜索失败时保持面板可用
    }
  };

  return (
    <section
      className="flex h-full min-h-0 w-full flex-col bg-card text-foreground"
      aria-label="Worktree 终端面板"
      data-testid="terminal-panel"
    >
      <div className="flex min-h-8 flex-wrap items-center gap-1 border-b border-border bg-card px-2 py-1">
        <div
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
          role="tablist"
          aria-label="终端标签列表"
        >
          {visibleTerminals.map((t) => {
            const selected = t.id === activeId;
            return (
              <div
                key={t.id}
                className={cn(
                  'flex shrink-0 items-center rounded border text-[11px]',
                  selected
                    ? 'border-border bg-muted text-foreground'
                    : 'border-transparent bg-transparent text-muted-foreground hover:bg-muted/60',
                )}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  data-testid={`terminal-tab-${t.id}`}
                  onClick={() => setActiveId(t.id)}
                  className="flex items-center gap-1.5 px-2 py-1"
                  title={t.cwd}
                >
                  <span
                    className={cn(
                      'size-1.5 rounded-full',
                      t.status === 'RUNNING' ? 'bg-success' : 'bg-muted-foreground',
                    )}
                    aria-hidden="true"
                  />
                  <span className="max-w-32 truncate">{t.title}</span>
                  <Badge variant="outline" className="px-1 py-0 text-[10px]">
                    {t.cwdScope === 'worktree' ? 'Worktree' : '主目录'}
                  </Badge>
                </button>
                <button
                  type="button"
                  aria-label={`关闭终端 ${t.title}`}
                  data-testid={`terminal-close-${t.id}`}
                  onClick={() => void closeTerm(t.id)}
                  className="rounded p-1 text-muted-foreground hover:bg-accent/20 hover:text-foreground"
                >
                  <X className="size-3" aria-hidden="true" />
                </button>
              </div>
            );
          })}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid="terminal-create-default"
            disabled={creating || !selectedProjectId}
            onClick={() => void createTerm({ cwdScope: canCreateDefaultWorktree ? 'worktree' : 'project' })}
            title={canCreateDefaultWorktree ? '在当前任务 Worktree 新建终端' : '在项目主目录新建终端'}
          >
            <Plus aria-hidden="true" />
            新建终端
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="terminal-create-project"
            disabled={creating || !selectedProjectId}
            onClick={() => void createTerm({ cwdScope: 'project' })}
            title="在项目主目录新建终端"
          >
            <FolderOpen aria-hidden="true" />
            主目录终端
          </Button>
          <Button
            type="button"
            variant={searchOpen ? 'secondary' : 'ghost'}
            size="icon-sm"
            data-testid="terminal-search-toggle"
            disabled={!activeId}
            aria-label="搜索"
            title="搜索"
            onClick={() => setSearchOpen((open) => !open)}
          >
            <Search aria-hidden="true" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid="terminal-clear"
            disabled={!activeId}
            aria-label="清屏"
            title="清屏"
            onClick={() => termRef.current?.clear()}
          >
            <Eraser aria-hidden="true" />
          </Button>
          {connState === 'closed' || connState === 'error' ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-testid="terminal-reconnect"
              onClick={() => setReconnectNonce((n) => n + 1)}
            >
              <RefreshCw aria-hidden="true" />
              重连
            </Button>
          ) : null}
        </div>
      </div>

      {searchOpen ? (
        <div
          className="flex items-center gap-1.5 border-b border-border bg-muted/40 px-2 py-1"
          data-testid="terminal-search-bar"
        >
          <Input
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                runSearch(e.shiftKey ? 'prev' : 'next');
              } else if (e.key === 'Escape') {
                e.preventDefault();
                setSearchOpen(false);
              }
            }}
            placeholder="搜索终端输出"
            aria-label="搜索终端输出"
            className="h-6 max-w-xs flex-1 text-[11px]"
          />
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="上一处匹配"
            title="上一处匹配（Shift+Enter）"
            onClick={() => runSearch('prev')}
          >
            <ChevronUp aria-hidden="true" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="下一处匹配"
            title="下一处匹配（Enter）"
            onClick={() => runSearch('next')}
          >
            <ChevronDown aria-hidden="true" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="关闭搜索"
            title="关闭搜索（Esc）"
            onClick={() => setSearchOpen(false)}
          >
            <X aria-hidden="true" />
          </Button>
        </div>
      ) : null}

      {errorText ? (
        <div className="border-b border-border bg-destructive/10 px-3 py-1 text-[11px] text-destructive">
          {errorText}
        </div>
      ) : null}

      <div className="relative min-h-0 flex-1">
        <div
          className={cn(
            'h-full w-full overflow-hidden bg-card p-1',
            visibleTerminals.length === 0 && 'hidden',
          )}
          data-testid="terminal-xterm-wrapper"
        >
          <div ref={hostRef} className="h-full w-full" data-testid="terminal-xterm-host" />
        </div>

        {visibleTerminals.length === 0 ? (
          <div className="flex h-full flex-col p-3">
            <Empty data-testid="terminal-empty" className="min-h-32">
              <EmptyHeader>
                <EmptyMedia>
                  <Terminal aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle>
                  {loadingList ? '正在加载终端列表…' : '当前项目尚未打开终端'}
                </EmptyTitle>
                <EmptyDescription>
                  可直接进入当前任务隔离 Worktree 调试，或在项目主目录手动运行构建与脚本。
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent className="flex-wrap justify-center">
                <Button
                  type="button"
                  size="sm"
                  data-testid="terminal-empty-create-worktree"
                  disabled={creating || !selectedProjectId}
                  onClick={() =>
                    void createTerm({
                      cwdScope: 'worktree',
                      ...(selectedTask?.worktreePath ? { taskId: selectedTask.id } : {}),
                    })
                  }
                >
                  <Terminal aria-hidden="true" />
                  在当前 Worktree 打开终端
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="terminal-empty-create-project"
                  disabled={creating || !selectedProjectId}
                  onClick={() => void createTerm({ cwdScope: 'project' })}
                >
                  <FolderOpen aria-hidden="true" />
                  在项目主目录打开终端
                </Button>
              </EmptyContent>
            </Empty>
          </div>
        ) : null}
      </div>

      <div className="flex min-h-6 items-center justify-between gap-2 border-t border-border bg-muted/30 px-2.5 py-0.5 text-[11px] text-muted-foreground">
        <span className="min-w-0 truncate font-mono" title={activeTerminal?.cwd ?? ''}>
          {activeTerminal ? activeTerminal.cwd : '未连接终端'}
        </span>
        <span data-testid="terminal-status-text" className="shrink-0">
          {activeTerminal
            ? activeTerminal.status === 'EXITED'
              ? `已退出 · 代码 ${activeTerminal.exitCode ?? '—'}`
              : connState === 'open'
                ? `运行中 · ${activeTerminal.cols}×${activeTerminal.rows}`
                : connState === 'connecting'
                  ? '连接中…'
                  : connState === 'closed'
                    ? '连接已断开'
                    : connState === 'error'
                      ? '连接异常'
                      : '等待连接'
            : '就绪'}
        </span>
      </div>
    </section>
  );
}
