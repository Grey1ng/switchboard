import * as React from 'react';
import type { RunDiffResponse } from '@switchboard/client-runtime';
import type { DiffLineComment } from '@switchboard/contracts';
import {
  FileDiff,
  GitBranch,
  LoaderCircle,
  MessageSquarePlus,
  MessageSquareWarning,
  Plus,
  RefreshCw,
  Save,
  Send,
  Trash2,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { CodeBlock } from '@/components/ui/code-block';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Textarea } from '@/components/ui/input';
import { parseUnifiedDiff, type DiffLine } from '@/lib/diff';
import { listRunTasks } from '@/lib/selectors';
import { useWorkspace } from '@/state/workspace';
import { cn } from '@/lib/utils';

const NON_ANNOTATABLE_STATUSES = new Set(['DRAFT', 'BLOCKED', 'CANCELLED']);
const REOPEN_STATUSES = new Set(['INTEGRATED', 'READY_FOR_FINAL_REVIEW']);

interface CommentEditorState {
  fileIdx: number;
  lineIdx: number;
  filePath: string;
  side: 'OLD' | 'NEW';
  lineNumber: number;
  codeSnippet: string;
}

function lineAnchorKey(filePath: string, side: 'OLD' | 'NEW', lineNumber: number): string {
  return `${filePath}|${side}|${lineNumber}`;
}

function commentAnchorKey(comment: DiffLineComment): string {
  return lineAnchorKey(comment.filePath, comment.side, comment.startLine);
}

function DiffRow({
  line,
  fileIdx,
  lineIdx,
  annotatable,
  active,
  onAddComment,
}: {
  line: DiffLine;
  fileIdx: number;
  lineIdx: number;
  annotatable: boolean;
  active: boolean;
  onAddComment: () => void;
}) {
  if (line.kind === 'hunk') {
    return (
      <div className="bg-muted/70 px-2 py-0.5 font-mono text-[10px] text-muted-foreground">
        {line.text}
      </div>
    );
  }
  if (line.kind === 'meta') {
    return (
      <div className="px-2 py-0.5 font-mono text-[10px] text-muted-foreground italic">
        {line.text}
      </div>
    );
  }
  const isAdd = line.kind === 'add';
  const isDel = line.kind === 'del';
  const sign = isAdd ? '+' : isDel ? '-' : ' ';
  return (
    <div
      className={cn(
        'group grid grid-cols-[1.25rem_2.75rem_2.75rem_1.1rem_minmax(0,1fr)] font-mono text-[11px] leading-relaxed',
        isAdd && 'bg-success/10',
        isDel && 'bg-destructive/10',
        active && 'ring-1 ring-inset ring-accent/40',
      )}
      data-diff-kind={line.kind}
    >
      <span className="flex items-center justify-center">
        {annotatable && (
          <button
            type="button"
            onClick={onAddComment}
            data-testid={`diff-add-comment-${fileIdx}-${lineIdx}`}
            aria-label="添加批注"
            title="添加批注"
            className={cn(
              'inline-flex size-4 items-center justify-center rounded-sm text-muted-foreground transition-opacity hover:text-accent-text focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              active ? 'text-accent-text opacity-100' : 'opacity-30 group-hover:opacity-100',
            )}
          >
            <Plus className="size-3" aria-hidden="true" />
          </button>
        )}
      </span>
      <span className="select-none pr-1.5 text-right text-[10px] text-muted-foreground">
        {line.oldLine ?? ''}
      </span>
      <span className="select-none pr-1.5 text-right text-[10px] text-muted-foreground">
        {line.newLine ?? ''}
      </span>
      <span
        className={cn(
          'select-none text-center font-semibold',
          isAdd ? 'text-success' : isDel ? 'text-destructive' : 'text-muted-foreground',
        )}
        aria-hidden="true"
      >
        {sign}
      </span>
      <span className="pr-2 whitespace-pre text-foreground">{line.text || ' '}</span>
    </div>
  );
}

function CommentItem({
  comment,
  onRemove,
}: {
  comment: DiffLineComment;
  onRemove: (commentId: string) => void;
}) {
  const isDraft = comment.status === 'DRAFT';
  return (
    <div
      data-testid={`diff-comment-item-${comment.id}`}
      className="flex flex-col gap-1 border-y border-border bg-card px-2.5 py-1.5"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge variant={isDraft ? 'accent' : 'secondary'}>{isDraft ? '待打回' : '已打回'}</Badge>
        <span className="font-mono text-[10px] text-muted-foreground">
          {comment.filePath}:{comment.startLine} · {comment.side}
        </span>
        {isDraft && (
          <Button
            variant="ghost"
            size="icon-sm"
            className="ml-auto size-5"
            onClick={() => onRemove(comment.id)}
            data-testid={`diff-comment-remove-${comment.id}`}
            aria-label="删除批注"
            title="删除批注"
          >
            <Trash2 className="size-3" aria-hidden="true" />
          </Button>
        )}
      </div>
      <div className="text-[11px] whitespace-pre-wrap text-foreground">{comment.body}</div>
    </div>
  );
}

export function DiffPanel() {
  const { runtime, state, selectedRunId, selectedTaskId, sendCommand, notify } = useWorkspace();
  const [diffResponse, setDiffResponse] = React.useState<RunDiffResponse | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [refreshTick, setRefreshTick] = React.useState(0);
  const [editor, setEditor] = React.useState<CommentEditorState | null>(null);
  const [draftBody, setDraftBody] = React.useState('');
  const [saving, setSaving] = React.useState(false);
  const [dispatching, setDispatching] = React.useState(false);

  const snapshot = state.snapshot;
  const run = selectedRunId ? snapshot.runs[selectedRunId] : undefined;
  const task = selectedTaskId ? snapshot.tasks[selectedTaskId] : undefined;
  const runTasks = listRunTasks(snapshot, selectedRunId);
  const dependencyKey = runTasks
    .map((item) => `${item.id}:${item.status}:${item.updatedAt}:${item.worktreePath ?? ''}`)
    .join('|');

  React.useEffect(() => {
    if (!selectedRunId) {
      setDiffResponse(null);
      setError(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    runtime
      .getRunDiff(selectedRunId)
      .then((response) => {
        if (cancelled) return;
        setDiffResponse(response);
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
  }, [runtime, selectedRunId, dependencyKey, refreshTick]);

  // 切换任务或 Run 时收起未提交的批注编辑器
  React.useEffect(() => {
    setEditor(null);
    setDraftBody('');
  }, [selectedRunId, selectedTaskId]);

  const taskDiff = selectedTaskId
    ? diffResponse?.taskDiffs.find((entry) => entry.taskId === selectedTaskId)
    : undefined;
  const useTaskDiff = Boolean(taskDiff && taskDiff.diff.trim());
  const rawDiff = useTaskDiff ? (taskDiff?.diff ?? '') : (diffResponse?.diff ?? '');
  const files = React.useMemo(() => parseUnifiedDiff(rawDiff), [rawDiff]);

  const sourceLabel = useTaskDiff
    ? `任务 ${task?.title ?? selectedTaskId}`
    : `集成分支 ${diffResponse?.integrationBranch ?? run?.integrationBranch ?? run?.baseBranch ?? '—'}`;

  const annotatable = Boolean(
    selectedRunId &&
      selectedTaskId &&
      run &&
      task &&
      task.runId === run.id &&
      !NON_ANNOTATABLE_STATUSES.has(task.status),
  );
  const reopenMode = Boolean(task && REOPEN_STATUSES.has(task.status));

  const taskComments = React.useMemo(() => {
    if (!selectedRunId || !selectedTaskId) return [];
    return Object.values(snapshot.diffComments ?? {})
      .filter((comment) => comment.runId === selectedRunId && comment.taskId === selectedTaskId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }, [snapshot.diffComments, selectedRunId, selectedTaskId]);

  const { commentsByAnchor, otherComments } = React.useMemo(() => {
    const anchors = new Set<string>();
    for (const file of files) {
      const filePath = file.newPath || file.oldPath;
      for (const line of file.lines) {
        if (line.kind === 'del' && line.oldLine !== undefined) {
          anchors.add(lineAnchorKey(filePath, 'OLD', line.oldLine));
        } else if ((line.kind === 'add' || line.kind === 'context') && line.newLine !== undefined) {
          anchors.add(lineAnchorKey(filePath, 'NEW', line.newLine));
        }
      }
    }
    const grouped = new Map<string, DiffLineComment[]>();
    const others: DiffLineComment[] = [];
    for (const comment of taskComments) {
      const key = commentAnchorKey(comment);
      if (!anchors.has(key)) {
        others.push(comment);
        continue;
      }
      const list = grouped.get(key) ?? [];
      list.push(comment);
      grouped.set(key, list);
    }
    return { commentsByAnchor: grouped, otherComments: others };
  }, [files, taskComments]);

  const draftComments = taskComments.filter((comment) => comment.status === 'DRAFT');

  const openEditor = (next: CommentEditorState) => {
    setEditor(next);
    setDraftBody('');
  };

  const submitComment = async () => {
    if (!editor || !selectedRunId || !selectedTaskId) return;
    const body = draftBody.trim();
    if (!body) return;
    setSaving(true);
    try {
      const result = await sendCommand(
        {
          type: 'diffComment.add',
          payload: {
            runId: selectedRunId,
            taskId: selectedTaskId,
            filePath: editor.filePath,
            startLine: editor.lineNumber,
            endLine: editor.lineNumber,
            side: editor.side,
            codeSnippet: editor.codeSnippet,
            body,
          },
        },
        { successMessage: '批注已暂存', errorPrefix: '暂存批注失败' },
      );
      if (result.ok) {
        setEditor(null);
        setDraftBody('');
      }
    } catch (err: unknown) {
      notify('error', `暂存批注失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const removeComment = async (commentId: string) => {
    if (!selectedRunId || !selectedTaskId) return;
    try {
      await sendCommand(
        {
          type: 'diffComment.remove',
          payload: { runId: selectedRunId, taskId: selectedTaskId, commentId },
        },
        { successMessage: '批注已删除', errorPrefix: '删除批注失败' },
      );
    } catch (err: unknown) {
      notify('error', `删除批注失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const dispatchComments = async () => {
    if (!selectedRunId || !selectedTaskId || draftComments.length === 0) return;
    setDispatching(true);
    try {
      await sendCommand(
        {
          type: 'diffComment.dispatch',
          payload: {
            runId: selectedRunId,
            taskId: selectedTaskId,
            commentIds: draftComments.map((comment) => comment.id),
          },
        },
        {
          successMessage: reopenMode
            ? '已重开修补流并打包打回批注'
            : '已将批注打包打回 Worker',
          errorPrefix: '打包打回失败',
        },
      );
    } catch (err: unknown) {
      notify('error', `打包打回失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setDispatching(false);
    }
  };

  const renderCommentItem = (comment: DiffLineComment) => (
    <CommentItem key={comment.id} comment={comment} onRemove={(id) => void removeComment(id)} />
  );

  return (
    <section className="flex h-full min-h-0 flex-col bg-card" data-testid="diff-panel">
      <div className="flex h-8 shrink-0 items-center gap-2 border-b border-border px-3">
        <FileDiff className="size-3.5 shrink-0 text-accent-text" aria-hidden="true" />
        <span className="text-xs font-semibold text-foreground">任务 Diff</span>
        {run && (
          <span className="flex min-w-0 items-center gap-1 font-mono text-[10px] text-muted-foreground">
            <GitBranch className="size-3 shrink-0" aria-hidden="true" />
            <span className="truncate">
              {diffResponse?.baseBranch ?? run.baseBranch} →{' '}
              {diffResponse?.integrationBranch ?? run.integrationBranch ?? run.baseBranch}
            </span>
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          {rawDiff.trim() && (
            <Badge variant="secondary" className="font-mono">
              {sourceLabel}
            </Badge>
          )}
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() => setRefreshTick((value) => value + 1)}
            disabled={!selectedRunId || loading}
            aria-label="刷新 Diff"
            title="刷新 Diff"
            data-testid="diff-refresh"
          >
            {loading ? (
              <LoaderCircle className="animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCw aria-hidden="true" />
            )}
          </Button>
        </span>
      </div>

      {draftComments.length > 0 && (
        <div
          data-testid="diff-dispatch-bar"
          className="flex shrink-0 flex-wrap items-center gap-2 border-b border-accent/30 bg-accent/10 px-3 py-1.5"
        >
          <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-accent-text">
            <MessageSquareWarning className="size-3.5" aria-hidden="true" />
            待打回批注
            <span className="font-mono tabular-nums">{draftComments.length}</span>
            条
          </span>
          {reopenMode && (
            <span className="min-w-0 flex-1 text-[10px] text-muted-foreground">
              该任务已集成，打包打回将自动重开修补流并重新触发验证与总控验收
            </span>
          )}
          <Button
            size="xs"
            className="ml-auto"
            onClick={() => void dispatchComments()}
            disabled={dispatching}
            data-testid="diff-dispatch-button"
          >
            {dispatching ? (
              <LoaderCircle className="animate-spin" aria-hidden="true" />
            ) : (
              <Send aria-hidden="true" />
            )}
            {reopenMode ? '重开修补并打包打回' : '打包打回 Worker'}
          </Button>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-hidden p-2.5">
        {!selectedRunId ? (
          <Empty className="h-full">
            <EmptyHeader>
              <EmptyMedia>
                <FileDiff aria-hidden="true" />
              </EmptyMedia>
              <EmptyTitle>尚未选择 Run</EmptyTitle>
              <EmptyDescription>选择 Run 后，这里会拉取集成分支与当前任务 Worktree 的真实 Diff。</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : error ? (
          <Empty className="h-full border-destructive/40">
            <EmptyHeader>
              <EmptyMedia className="text-destructive">
                <FileDiff aria-hidden="true" />
              </EmptyMedia>
              <EmptyTitle>Diff 拉取失败</EmptyTitle>
              <EmptyDescription>{error}</EmptyDescription>
            </EmptyHeader>
            <Button size="sm" variant="outline" onClick={() => setRefreshTick((value) => value + 1)}>
              重试
            </Button>
          </Empty>
        ) : loading && !diffResponse ? (
          <div className="flex h-full items-center justify-center gap-2 text-[11px] text-muted-foreground">
            <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
            正在拉取真实 Diff…
          </div>
        ) : files.length === 0 ? (
          <div className="flex h-full flex-col gap-2 overflow-y-auto sb-scroll">
            <Empty className="min-h-0 flex-1">
              <EmptyHeader>
                <EmptyMedia>
                  <FileDiff aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle>暂无代码变更</EmptyTitle>
                <EmptyDescription>
                  {task?.worktreePath
                    ? '当前任务卡已创建隔离 Worktree，但尚未产生已跟踪文件变更。'
                    : 'Worker 在隔离 Worktree 修改文件后，这里会以等宽字体显示逐行新增与删除。'}
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
            {otherComments.length > 0 && (
              <details
                data-testid="diff-other-comments"
                open
                className="shrink-0 rounded-md border border-border bg-muted/30 px-2.5 py-1.5"
              >
                <summary className="cursor-pointer text-[11px] font-medium text-muted-foreground">
                  其它批注（无法定位到当前 Diff 行）
                  <span className="ml-1 font-mono tabular-nums">{otherComments.length}</span>
                </summary>
                <div className="mt-1.5 flex flex-col gap-1.5">
                  {otherComments.map(renderCommentItem)}
                </div>
              </details>
            )}
          </div>
        ) : (
          <div className="flex h-full flex-col gap-2 overflow-y-auto sb-scroll pr-0.5">
            {files.map((file, index) => {
              const filePath = file.newPath || file.oldPath || '未命名文件';
              return (
                <CodeBlock
                  key={`${file.newPath}-${index}`}
                  title={file.newPath || file.oldPath || '未命名文件'}
                  language="diff"
                  meta={`+${file.additions} -${file.deletions}`}
                  className="shrink-0"
                >
                  <div className="py-1">
                    {file.lines.map((line, lineIndex) => {
                      const isDel = line.kind === 'del';
                      const anchorable =
                        (isDel && line.oldLine !== undefined) ||
                        ((line.kind === 'add' || line.kind === 'context') && line.newLine !== undefined);
                      const side: 'OLD' | 'NEW' = isDel ? 'OLD' : 'NEW';
                      const lineNumber = isDel ? line.oldLine : line.newLine;
                      const anchorKey =
                        anchorable && lineNumber !== undefined
                          ? lineAnchorKey(filePath, side, lineNumber)
                          : null;
                      const lineComments = anchorKey ? (commentsByAnchor.get(anchorKey) ?? []) : [];
                      const editorActive =
                        editor !== null &&
                        editor.fileIdx === index &&
                        editor.lineIdx === lineIndex;
                      return (
                        <React.Fragment key={`${lineIndex}-${line.kind}`}>
                          <DiffRow
                            line={line}
                            fileIdx={index}
                            lineIdx={lineIndex}
                            annotatable={annotatable && anchorable}
                            active={editorActive}
                            onAddComment={() => {
                              if (lineNumber === undefined) return;
                              openEditor({
                                fileIdx: index,
                                lineIdx: lineIndex,
                                filePath,
                                side,
                                lineNumber,
                                codeSnippet: line.text,
                              });
                            }}
                          />
                          {editorActive && editor && (
                            <div
                              data-testid="diff-comment-editor"
                              className="border-y border-accent/30 bg-muted/40 px-2.5 py-2"
                            >
                              <div className="mb-1.5 flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-muted-foreground">
                                <MessageSquarePlus className="size-3 text-accent-text" aria-hidden="true" />
                                <span className="text-foreground">
                                  {editor.filePath}:{editor.lineNumber}
                                </span>
                                <Badge variant="outline" className="font-mono">
                                  {editor.side} 侧
                                </Badge>
                              </div>
                              <Textarea
                                data-testid="diff-comment-input"
                                value={draftBody}
                                onChange={(event) => setDraftBody(event.target.value)}
                                placeholder="输入针对该行的修改意见，将随打包打回发送给 Worker…"
                                className="min-h-16 font-mono text-[11px]"
                                autoFocus
                              />
                              <div className="mt-1.5 flex items-center gap-1.5">
                                <Button
                                  size="xs"
                                  onClick={() => void submitComment()}
                                  disabled={saving || !draftBody.trim()}
                                  data-testid="diff-comment-save"
                                >
                                  {saving ? (
                                    <LoaderCircle className="animate-spin" aria-hidden="true" />
                                  ) : (
                                    <Save aria-hidden="true" />
                                  )}
                                  暂存批注
                                </Button>
                                <Button
                                  size="xs"
                                  variant="ghost"
                                  onClick={() => {
                                    setEditor(null);
                                    setDraftBody('');
                                  }}
                                >
                                  取消
                                </Button>
                              </div>
                            </div>
                          )}
                          {lineComments.length > 0 && (
                            <div className="flex flex-col">{lineComments.map(renderCommentItem)}</div>
                          )}
                        </React.Fragment>
                      );
                    })}
                  </div>
                </CodeBlock>
              );
            })}

            {otherComments.length > 0 && (
              <details
                data-testid="diff-other-comments"
                className="shrink-0 rounded-md border border-border bg-muted/30 px-2.5 py-1.5"
              >
                <summary className="cursor-pointer text-[11px] font-medium text-muted-foreground">
                  其它批注（无法定位到当前 Diff 行）
                  <span className="ml-1 font-mono tabular-nums">{otherComments.length}</span>
                </summary>
                <div className="mt-1.5 flex flex-col gap-1.5">
                  {otherComments.map(renderCommentItem)}
                </div>
              </details>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
