import * as React from 'react';
import type { MemoryDocument } from '@switchboard/client-runtime';
import {
  BookOpen,
  Columns2,
  Eye,
  FileText,
  FolderSync,
  HardDrive,
  LoaderCircle,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  Trash2,
  TriangleAlert,
  X,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Input, Textarea } from '@/components/ui/input';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { ChatMarkdown } from '@/components/ChatMarkdown';
import { ROLE_LABELS } from '@/lib/labels';
import { formatDateTime, shortSha } from '@/lib/format';
import { useWorkspace } from '@/state/workspace';
import { cn } from '@/lib/utils';

type MemoryMode = 'preview' | 'edit' | 'split';

const MODE_OPTIONS: Array<{ value: MemoryMode; label: string; icon: typeof Eye }> = [
  { value: 'preview', label: '预览', icon: Eye },
  { value: 'edit', label: '编辑', icon: Pencil },
  { value: 'split', label: '分屏', icon: Columns2 },
];

function docKey(doc: MemoryDocument): string {
  return `${doc.kind}:${doc.slug}`;
}

function isCasConflict(message: string): boolean {
  return /CAS|conflict|版本冲突|已被其他/i.test(message);
}

export function MemoryView() {
  const { runtime, state, selectedProjectId, selectedRunId, notify } = useWorkspace();
  const project = selectedProjectId ? state.snapshot.projects[selectedProjectId] : undefined;
  const [memories, setMemories] = React.useState<MemoryDocument[]>([]);
  const [handoffs, setHandoffs] = React.useState<MemoryDocument[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [activeKey, setActiveKey] = React.useState<string | null>(null);
  const [refreshTick, setRefreshTick] = React.useState(0);

  // 仓库镜像热开关
  const [syncEnabled, setSyncEnabled] = React.useState(project?.syncMemoryToRepo ?? false);
  const [syncBusy, setSyncBusy] = React.useState(false);

  // 新建共享记忆表单
  const [creating, setCreating] = React.useState(false);
  const [createSlug, setCreateSlug] = React.useState('');
  const [createTopic, setCreateTopic] = React.useState('');
  const [createContent, setCreateContent] = React.useState('');
  const [createBusy, setCreateBusy] = React.useState(false);

  // 编辑态
  const [mode, setMode] = React.useState<MemoryMode>('split');
  const [draftTopic, setDraftTopic] = React.useState('');
  const [draftContent, setDraftContent] = React.useState('');
  const [saving, setSaving] = React.useState(false);
  const [reloading, setReloading] = React.useState(false);
  const [deleting, setDeleting] = React.useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = React.useState(false);
  const [conflict, setConflict] = React.useState(false);

  React.useEffect(() => {
    if (!selectedProjectId) {
      setMemories([]);
      setHandoffs([]);
      setError(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    runtime
      .getProjectMemory(selectedProjectId, {
        includeHandoffs: true,
        ...(selectedRunId ? { runId: selectedRunId } : {}),
      })
      .then((response) => {
        if (cancelled) return;
        setMemories(response.memories);
        setHandoffs(response.handoffs);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [runtime, selectedProjectId, selectedRunId, refreshTick]);

  React.useEffect(() => {
    setSyncEnabled(project?.syncMemoryToRepo ?? false);
  }, [project?.id, project?.syncMemoryToRepo]);

  const allDocs = React.useMemo(() => [...memories, ...handoffs], [memories, handoffs]);
  const activeDoc = allDocs.find((doc) => docKey(doc) === activeKey) ?? null;

  React.useEffect(() => {
    if (allDocs.length === 0) {
      setActiveKey(null);
      return;
    }
    if (!allDocs.some((doc) => docKey(doc) === activeKey)) {
      setActiveKey(docKey(allDocs[0]!));
    }
  }, [allDocs, activeKey]);

  // 切换文档或服务端版本更新时重置草稿与冲突态
  const activeSlug = activeDoc?.slug ?? null;
  const activeVersion = activeDoc?.version ?? null;
  const activeHash = activeDoc?.contentHash ?? null;
  const activeKind = activeDoc?.kind ?? null;
  React.useEffect(() => {
    if (!activeDoc) {
      setDraftTopic('');
      setDraftContent('');
      setConflict(false);
      setShowDeleteConfirm(false);
      return;
    }
    setDraftTopic(activeDoc.topic);
    setDraftContent(activeDoc.content);
    setConflict(false);
    setShowDeleteConfirm(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeKind, activeSlug, activeVersion, activeHash]);

  const replaceMemory = React.useCallback((memory: MemoryDocument) => {
    setMemories((previous) => {
      const exists = previous.some((doc) => doc.slug === memory.slug);
      return exists
        ? previous.map((doc) => (doc.slug === memory.slug ? memory : doc))
        : [...previous, memory];
    });
  }, []);

  const toggleSync = async () => {
    if (!project || typeof runtime.setProjectMemorySync !== 'function') return;
    const next = !syncEnabled;
    setSyncBusy(true);
    try {
      const response = await runtime.setProjectMemorySync(project.id, next);
      setSyncEnabled(response.syncMemoryToRepo ?? next);
      if (next) {
        notify(
          'success',
          `已开启仓库镜像，已同步 ${response.mirroredCount} 篇共享记忆至 .agent-collab/memory/`,
        );
      } else {
        notify('info', '已关闭仓库镜像（仓库已有文件将保留，不再同步后续变更）');
      }
    } catch (err: unknown) {
      notify(
        'error',
        `切换仓库镜像失败：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setSyncBusy(false);
    }
  };

  const openCreateForm = () => {
    setCreateSlug('');
    setCreateTopic('');
    setCreateContent('');
    setCreating(true);
  };

  const submitCreate = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!project) return;
    const slug = createSlug.trim();
    if (!slug || !createContent.trim()) {
      notify('error', '请填写 slug 与 Markdown 正文');
      return;
    }
    setCreateBusy(true);
    try {
      const response = await runtime.saveProjectMemory(project.id, slug, {
        topic: createTopic.trim() || slug,
        content: createContent,
      });
      const memory = response.memory;
      replaceMemory(memory);
      setActiveKey(docKey(memory));
      setMode('split');
      setCreating(false);
      setCreateSlug('');
      setCreateTopic('');
      setCreateContent('');
      notify('success', `共享记忆 ${memory.slug} 已创建并保存`);
    } catch (err: unknown) {
      notify('error', `创建共享记忆失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setCreateBusy(false);
    }
  };

  const saveMemory = async (force = false) => {
    if (!project || !activeDoc || activeDoc.kind !== 'memory') return;
    setSaving(true);
    try {
      const response = await runtime.saveProjectMemory(project.id, activeDoc.slug, {
        topic: draftTopic.trim() || activeDoc.topic,
        content: draftContent,
        ...(force
          ? {}
          : { expectedVersion: activeDoc.version, expectedHash: activeDoc.contentHash }),
      });
      const memory = response.memory;
      replaceMemory(memory);
      setDraftTopic(memory.topic);
      setDraftContent(memory.content);
      setConflict(false);
      notify('success', force ? '已强行覆盖保存共享记忆' : '共享记忆已保存');
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      if (!force && isCasConflict(message)) {
        setConflict(true);
        notify('error', '保存失败：文件已被其他 Agent 更新（版本冲突）');
      } else {
        notify('error', `保存失败：${message}`);
      }
    } finally {
      setSaving(false);
    }
  };

  const reloadLatest = async () => {
    if (!project || !activeDoc) return;
    setReloading(true);
    try {
      const response = await runtime.getMemoryDocument(project.id, activeDoc.slug);
      const memory = response.memory;
      replaceMemory(memory);
      setDraftTopic(memory.topic);
      setDraftContent(memory.content);
      setConflict(false);
      notify('success', `已拉取最新版本 v${memory.version}`);
    } catch (err: unknown) {
      notify('error', `拉取最新版本失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setReloading(false);
    }
  };

  const confirmDelete = async () => {
    if (!project || !activeDoc) return;
    setDeleting(true);
    try {
      await runtime.deleteProjectMemory(project.id, activeDoc.slug);
      setMemories((previous) => previous.filter((doc) => doc.slug !== activeDoc.slug));
      setShowDeleteConfirm(false);
      notify('success', `已删除共享记忆 ${activeDoc.slug}`);
    } catch (err: unknown) {
      notify('error', `删除共享记忆失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setDeleting(false);
    }
  };

  if (!project) {
    return (
      <div className="flex min-h-0 flex-1 flex-col p-3">
        <Empty className="h-full">
          <EmptyHeader>
            <EmptyMedia>
              <BookOpen aria-hidden="true" />
            </EmptyMedia>
            <EmptyTitle>尚未选择项目</EmptyTitle>
            <EmptyDescription>选择项目后，这里会拉取真实共享记忆与交接单 Markdown。</EmptyDescription>
          </EmptyHeader>
        </Empty>
      </div>
    );
  }

  const isMemoryDoc = activeDoc?.kind === 'memory';
  const dirty = Boolean(
    isMemoryDoc && activeDoc && (draftTopic !== activeDoc.topic || draftContent !== activeDoc.content),
  );
  const syncSupported = typeof runtime.setProjectMemorySync === 'function';
  const previewContent = isMemoryDoc ? draftContent : (activeDoc?.content ?? '');

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="memory-view">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border bg-card px-3">
        <BookOpen className="size-3.5 shrink-0 text-accent-text" aria-hidden="true" />
        <span className="shrink-0 text-xs font-semibold text-foreground">共享记忆与交接单</span>
        <span className="min-w-0 truncate text-[11px] text-muted-foreground">
          {project.name} · 默认存储于 %LOCALAPPDATA%\Switchboard\（不污染业务仓库）
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          <Button
            size="xs"
            variant="outline"
            onClick={openCreateForm}
            data-testid="memory-new-button"
          >
            <Plus aria-hidden="true" />
            新建记忆
          </Button>
          <button
            type="button"
            role="switch"
            aria-checked={syncEnabled}
            aria-label="镜像到仓库 .agent-collab/"
            title="镜像到仓库 .agent-collab/"
            onClick={() => void toggleSync()}
            disabled={syncBusy || !syncSupported}
            data-testid="memory-sync-toggle"
            className={cn(
              'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border px-2 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50',
              syncEnabled
                ? 'border-accent/40 bg-accent/10 text-accent-text hover:bg-accent/20'
                : 'border-border bg-transparent text-muted-foreground hover:bg-muted',
            )}
          >
            {syncBusy ? (
              <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
            ) : syncEnabled ? (
              <FolderSync className="size-3.5" aria-hidden="true" />
            ) : (
              <HardDrive className="size-3.5" aria-hidden="true" />
            )}
            <span>镜像 .agent-collab/</span>
            <span
              className={cn(
                'relative inline-flex h-4 w-7 shrink-0 items-center rounded-full border transition-colors',
                syncEnabled ? 'border-accent bg-accent/30' : 'border-border bg-muted',
              )}
              aria-hidden="true"
            >
              <span
                className={cn(
                  'size-3 rounded-full bg-foreground transition-transform',
                  syncEnabled ? 'translate-x-3' : 'translate-x-0.5',
                )}
              />
            </span>
            <span className={cn(syncEnabled ? 'text-accent-text' : 'text-foreground')}>
              {syncEnabled ? '已开启镜像' : '仅存本地'}
            </span>
          </button>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() => setRefreshTick((value) => value + 1)}
            disabled={loading}
            aria-label="刷新共享记忆"
            title="刷新共享记忆"
            data-testid="memory-refresh"
          >
            {loading ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}
          </Button>
        </span>
      </div>

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <aside className="flex w-72 shrink-0 flex-col gap-3 overflow-y-auto sb-scroll border-r border-border bg-card p-2">
          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between px-1 text-[11px] font-semibold text-muted-foreground">
              <span>共享记忆</span>
              <span className="font-mono tabular-nums">{memories.length}</span>
            </div>
            {memories.length === 0 ? (
              <div className="px-1 py-1.5 text-[11px] text-muted-foreground">暂无共享记忆条目</div>
            ) : (
              memories.map((doc) => (
                <button
                  key={docKey(doc)}
                  type="button"
                  onClick={() => setActiveKey(docKey(doc))}
                  data-testid={`memory-item-${doc.slug}`}
                  className={cn(
                    'flex flex-col gap-0.5 rounded-md border px-2 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    activeKey === docKey(doc)
                      ? 'border-accent bg-muted'
                      : 'border-transparent hover:bg-muted/70',
                  )}
                >
                  <span className="flex items-center gap-1.5">
                    <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-foreground">
                      {doc.topic}
                    </span>
                    <Badge variant="secondary" className="font-mono tabular-nums">
                      v{doc.version}
                    </Badge>
                  </span>
                  <span className="flex items-center justify-between gap-2 font-mono text-[10px] text-muted-foreground">
                    <span className="truncate">{doc.slug}.md</span>
                    <span className="shrink-0">{formatDateTime(doc.updatedAt)}</span>
                  </span>
                </button>
              ))
            )}
          </div>

          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between px-1 text-[11px] font-semibold text-muted-foreground">
              <span>交接单</span>
              <span className="font-mono tabular-nums">{handoffs.length}</span>
            </div>
            {handoffs.length === 0 ? (
              <div className="px-1 py-1.5 text-[11px] text-muted-foreground">当前 Run 暂无交接单</div>
            ) : (
              handoffs.map((doc) => (
                <button
                  key={docKey(doc)}
                  type="button"
                  onClick={() => setActiveKey(docKey(doc))}
                  data-testid={`handoff-item-${doc.slug}`}
                  className={cn(
                    'flex flex-col gap-0.5 rounded-md border px-2 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    activeKey === docKey(doc)
                      ? 'border-accent bg-muted'
                      : 'border-transparent hover:bg-muted/70',
                  )}
                >
                  <span className="flex items-center gap-1.5">
                    <FileText className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-foreground">
                      {doc.topic}
                    </span>
                    <Badge variant="secondary" className="font-mono tabular-nums">
                      v{doc.version}
                    </Badge>
                  </span>
                  <span className="flex items-center justify-between gap-2 font-mono text-[10px] text-muted-foreground">
                    <span className="truncate">{doc.slug}.md</span>
                    <span className="shrink-0">{formatDateTime(doc.updatedAt)}</span>
                  </span>
                </button>
              ))
            )}
          </div>
        </aside>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-card">
          {creating && (
            <form
              data-testid="memory-create-form"
              onSubmit={(event) => void submitCreate(event)}
              className="flex shrink-0 flex-col gap-2 border-b border-border bg-muted/20 px-3 py-2.5"
            >
              <div className="flex items-center gap-2">
                <Plus className="size-3.5 text-accent-text" aria-hidden="true" />
                <span className="text-xs font-semibold text-foreground">新建共享记忆</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="ml-auto size-5"
                  onClick={() => setCreating(false)}
                  aria-label="关闭新建表单"
                  title="关闭"
                >
                  <X aria-hidden="true" />
                </Button>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <Input
                  data-testid="memory-create-slug"
                  value={createSlug}
                  onChange={(event) => setCreateSlug(event.target.value)}
                  placeholder="slug（如 architecture-notes）"
                  className="h-7 font-mono text-[11px]"
                  autoFocus
                />
                <Input
                  data-testid="memory-create-topic"
                  value={createTopic}
                  onChange={(event) => setCreateTopic(event.target.value)}
                  placeholder="主题标题"
                  className="h-7 text-[11px]"
                />
              </div>
              <Textarea
                data-testid="memory-create-content"
                value={createContent}
                onChange={(event) => setCreateContent(event.target.value)}
                placeholder="Markdown 正文…"
                className="min-h-20 font-mono text-[11px] leading-relaxed"
                spellCheck={false}
              />
              <div className="flex items-center gap-1.5">
                <Button size="xs" type="submit" disabled={createBusy} data-testid="memory-create-submit">
                  {createBusy ? (
                    <LoaderCircle className="animate-spin" aria-hidden="true" />
                  ) : (
                    <Save aria-hidden="true" />
                  )}
                  创建并保存
                </Button>
                <Button size="xs" variant="ghost" type="button" onClick={() => setCreating(false)}>
                  取消
                </Button>
              </div>
            </form>
          )}

          {error ? (
            <div className="flex flex-1 items-center justify-center p-3">
              <Empty className="border-destructive/40">
                <EmptyHeader>
                  <EmptyMedia className="text-destructive">
                    <BookOpen aria-hidden="true" />
                  </EmptyMedia>
                  <EmptyTitle>共享记忆拉取失败</EmptyTitle>
                  <EmptyDescription>{error}</EmptyDescription>
                </EmptyHeader>
                <Button size="sm" variant="outline" onClick={() => setRefreshTick((value) => value + 1)}>
                  重试
                </Button>
              </Empty>
            </div>
          ) : loading && allDocs.length === 0 ? (
            <div className="flex flex-1 items-center justify-center gap-2 text-[11px] text-muted-foreground">
              <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
              正在拉取共享记忆与交接单…
            </div>
          ) : !activeDoc ? (
            <div className="flex flex-1 items-center justify-center p-3">
              <Empty className="h-full w-full">
                <EmptyHeader>
                  <EmptyMedia>
                    <BookOpen aria-hidden="true" />
                  </EmptyMedia>
                  <EmptyTitle>暂无共享记忆与交接单</EmptyTitle>
                  <EmptyDescription>
                    Agent 通过本地 MCP 总线写入共享记忆或提交交接单后，这里会显示真实 Markdown 预览；也可点击顶部「新建记忆」直接编写。
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            </div>
          ) : (
            <>
              <div className="flex shrink-0 flex-col gap-1.5 border-b border-border px-3 py-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold text-foreground">{activeDoc.topic}</span>
                  <Badge variant={activeDoc.kind === 'handoff' ? 'accent' : 'secondary'}>
                    {activeDoc.kind === 'handoff' ? '交接单' : '共享记忆'}
                  </Badge>
                  <Badge variant="outline" className="font-mono tabular-nums">
                    v{activeDoc.version}
                  </Badge>
                  {isMemoryDoc && dirty && (
                    <Badge variant="accent" data-testid="memory-dirty-badge">
                      未保存
                    </Badge>
                  )}
                  {isMemoryDoc ? (
                    <span className="ml-auto flex flex-wrap items-center gap-1.5">
                      <ToggleGroup
                        type="single"
                        value={mode}
                        onValueChange={(value) => {
                          if (value === 'preview' || value === 'edit' || value === 'split') {
                            setMode(value);
                          }
                        }}
                        aria-label="共享记忆视图模式"
                        data-testid="memory-mode-toggle"
                      >
                        {MODE_OPTIONS.map((option) => {
                          const Icon = option.icon;
                          return (
                            <ToggleGroupItem
                              key={option.value}
                              value={option.value}
                              data-testid={`memory-mode-${option.value}`}
                            >
                              <Icon aria-hidden="true" />
                              {option.label}
                            </ToggleGroupItem>
                          );
                        })}
                      </ToggleGroup>
                      <Button
                        size="xs"
                        onClick={() => void saveMemory(false)}
                        disabled={saving || !dirty}
                        data-testid="memory-save-button"
                      >
                        {saving ? (
                          <LoaderCircle className="animate-spin" aria-hidden="true" />
                        ) : (
                          <Save aria-hidden="true" />
                        )}
                        保存
                      </Button>
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => setShowDeleteConfirm(true)}
                        disabled={deleting}
                        data-testid="memory-delete-button"
                      >
                        <Trash2 aria-hidden="true" />
                        删除
                      </Button>
                    </span>
                  ) : (
                    <span className="ml-auto font-mono text-[10px] text-muted-foreground">
                      {formatDateTime(activeDoc.updatedAt)}
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[10px] text-muted-foreground">
                  <span>slug: {activeDoc.slug}</span>
                  {activeDoc.updatedByRole && (
                    <span>更新者: {ROLE_LABELS[activeDoc.updatedByRole] ?? activeDoc.updatedByRole}</span>
                  )}
                  <span>哈希: {shortSha(activeDoc.contentHash, 12)}</span>
                  <span>镜像到仓库: {activeDoc.mirroredToRepo ? '是' : '否'}</span>
                  <span className="break-all">路径: {activeDoc.filePath}</span>
                </div>
                {!isMemoryDoc && (
                  <div
                    className="flex items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2 py-1 text-[11px] text-muted-foreground"
                    data-testid="memory-handoff-readonly"
                  >
                    <FileText className="size-3 shrink-0" aria-hidden="true" />
                    交接单为审计记录（只读）
                  </div>
                )}
              </div>

              {conflict && isMemoryDoc && (
                <div
                  data-testid="memory-cas-conflict"
                  className="mx-3 mt-2.5 flex shrink-0 flex-wrap items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-[11px]"
                >
                  <TriangleAlert className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />
                  <span className="text-foreground">文件已被其他 Agent 更新（版本冲突）</span>
                  <span className="min-w-0 flex-1 text-muted-foreground">
                    可拉取最新版本后合并，或强行覆盖保存当前草稿。
                  </span>
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => void reloadLatest()}
                    disabled={reloading}
                    data-testid="memory-reload-latest"
                  >
                    {reloading ? (
                      <LoaderCircle className="animate-spin" aria-hidden="true" />
                    ) : (
                      <RefreshCw aria-hidden="true" />
                    )}
                    拉取最新版本
                  </Button>
                  <Button
                    size="xs"
                    variant="destructive"
                    onClick={() => void saveMemory(true)}
                    disabled={saving}
                    data-testid="memory-force-save"
                  >
                    强行覆盖保存
                  </Button>
                </div>
              )}

              {isMemoryDoc && showDeleteConfirm && (
                <div
                  data-testid="memory-delete-confirm"
                  className="mx-3 mt-2.5 flex shrink-0 flex-wrap items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-[11px]"
                >
                  <TriangleAlert className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />
                  <span className="text-foreground">
                    确认删除共享记忆 {activeDoc.slug}.md？此操作不可撤销。
                  </span>
                  <span className="ml-auto flex items-center gap-1.5">
                    <Button
                      size="xs"
                      variant="destructive"
                      onClick={() => void confirmDelete()}
                      disabled={deleting}
                      data-testid="memory-delete-confirm-button"
                    >
                      {deleting ? (
                        <LoaderCircle className="animate-spin" aria-hidden="true" />
                      ) : (
                        <Trash2 aria-hidden="true" />
                      )}
                      确认删除
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => setShowDeleteConfirm(false)}
                      disabled={deleting}
                    >
                      取消
                    </Button>
                  </span>
                </div>
              )}

              {!isMemoryDoc ? (
                <div
                  className="min-h-0 flex-1 overflow-y-auto sb-scroll p-3"
                  data-testid="memory-preview"
                >
                  <ChatMarkdown content={activeDoc.content} />
                </div>
              ) : mode === 'preview' ? (
                <div
                  className="min-h-0 flex-1 overflow-y-auto sb-scroll p-3"
                  data-testid="memory-preview"
                >
                  <ChatMarkdown content={previewContent} />
                </div>
              ) : mode === 'edit' ? (
                <div className="flex min-h-0 flex-1 flex-col gap-2 p-3">
                  <Input
                    data-testid="memory-topic-input"
                    value={draftTopic}
                    onChange={(event) => setDraftTopic(event.target.value)}
                    placeholder="主题标题"
                    className="h-7 text-xs font-medium"
                  />
                  <Textarea
                    data-testid="memory-editor-textarea"
                    value={draftContent}
                    onChange={(event) => setDraftContent(event.target.value)}
                    placeholder="使用 Markdown 编写共享记忆…"
                    className="min-h-0 flex-1 resize-none font-mono text-[11px] leading-relaxed"
                    spellCheck={false}
                  />
                </div>
              ) : (
                <div className="grid min-h-0 flex-1 grid-cols-2 gap-3 overflow-hidden p-3">
                  <div className="flex min-h-0 min-w-0 flex-col gap-2">
                    <Input
                      data-testid="memory-topic-input"
                      value={draftTopic}
                      onChange={(event) => setDraftTopic(event.target.value)}
                      placeholder="主题标题"
                      className="h-7 text-xs font-medium"
                    />
                    <Textarea
                      data-testid="memory-editor-textarea"
                      value={draftContent}
                      onChange={(event) => setDraftContent(event.target.value)}
                      placeholder="使用 Markdown 编写共享记忆…"
                      className="min-h-0 flex-1 resize-none font-mono text-[11px] leading-relaxed"
                      spellCheck={false}
                    />
                  </div>
                  <div
                    className="min-h-0 min-w-0 overflow-y-auto sb-scroll rounded-md border border-border bg-background/60 p-3"
                    data-testid="memory-preview"
                  >
                    <ChatMarkdown content={previewContent} />
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
