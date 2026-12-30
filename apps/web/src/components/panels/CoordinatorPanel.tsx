import * as React from 'react';
import {
  reduceTraceUpdate,
  type AcpSlashCommand,
  type CoordinatorTraceItem,
  type CoordinatorTurn,
  type CoordinatorUsage,
  type MergeLocalStrategy,
  type ProviderCatalogEntry,
  type ReasoningEffort,
  type Run,
} from '@switchboard/contracts';
import type {
  LiveTurnBuffer,
  LiveTurnPhase,
  ProjectFileEntry,
} from '@switchboard/client-runtime';
import {
  Activity,
  ArrowUp,
  AtSign,
  Check,
  CheckCircle2,
  CircleHelp,
  ClipboardCheck,
  Copy,
  FileDiff,
  GitCommit,
  GitMerge,
  GitPullRequest,
  LoaderCircle,
  RotateCcw,
  Slash,
  Square,
  TriangleAlert,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Bubble } from '@/components/ui/bubble';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Marker } from '@/components/ui/marker';
import { Message, MessageContent, MessageHeader } from '@/components/ui/message';
import { MessageScroller } from '@/components/ui/message-scroller';
import { Select } from '@/components/ui/select';
import { TraceCollapsible } from '@/components/ui/trace';
import { ChatMarkdown } from '@/components/ChatMarkdown';
import {
  FileMentionMenu,
  SlashCommandMenu,
  matchSlashCommands,
  mergeSlashCommands,
} from '@/components/ChatComposerMenus';
import { CoalescedTraceList, splitStream, summarizeTraceItems } from '@/components/TraceItems';
import { ApprovalCard } from '@/components/panels/ApprovalCard';
import { CoordinatorModelPicker } from '@/components/panels/CoordinatorModelPicker';
import { PlanReviewBar } from '@/components/panels/PlanReviewBar';
import {
  MERGE_STRATEGY_LABELS,
  PROVIDER_LABELS,
  PROVIDER_SHORT,
  REASONING_EFFORT_LABELS,
  defaultEffortsForProvider,
  getProviderShort,
  projectAvailableProviders,
  projectCoordinatorProvider,
  resolveProviderDisplayName,
  runCoordinatorEffort,
  runCoordinatorModel,
} from '@/lib/labels';
import { findCatalogEntry } from '@/lib/model-catalog';
import {
  copyTextToClipboard,
  firstLine,
  formatClockTime,
  formatCompactTokens,
  formatDurationMs,
} from '@/lib/format';
import {
  findCoordinatorSession,
  listDraftTasks,
  listPendingApprovals,
  listRunCheckpoints,
  listRunCoordinatorTurns,
  listRunTasks,
  resolveEffectiveProjectForView,
  sessionStream,
} from '@/lib/selectors';
import { useWorkspace } from '@/state/workspace';
import { cn } from '@/lib/utils';

interface TurnView extends CoordinatorTurn {
  livePhase?: LiveTurnPhase;
  activeToolTitle?: string;
}

function withLiveTurn(turn: CoordinatorTurn, live: LiveTurnBuffer | undefined): TurnView {
  if (turn.status !== 'STREAMING' || !live) return turn;
  return {
    ...turn,
    assistantText: live.assistantText || turn.assistantText,
    traceItems: live.traceItems.length > 0 ? live.traceItems : turn.traceItems,
    livePhase: live.livePhase,
    activeToolTitle: live.activeToolTitle,
  };
}

function livePhaseLabel(phase?: LiveTurnPhase, activeToolTitle?: string): string {
  switch (phase) {
    case 'thinking':
      return '思考中…';
    case 'tool':
      return activeToolTitle ? `调用工具：${activeToolTitle}` : '调用工具…';
    case 'answering':
    case 'idle':
      return '生成中…';
    case 'starting':
    default:
      return '正在启动总控会话…';
  }
}

function resolveModelDisplay(
  catalog: ProviderCatalogEntry[],
  providerId: CoordinatorTurn['providerId'],
  modelId: string | undefined,
): string | undefined {
  if (!modelId) return undefined;
  const entry =
    catalog.find((item) => item.providerId === providerId) ??
    catalog.find((item) => item.models.some((model) => model.id === modelId));
  return entry?.models.find((model) => model.id === modelId)?.name ?? modelId;
}

function deriveUsageFromTurns(turns: CoordinatorTurn[]): CoordinatorUsage | undefined {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index];
    if (!turn) continue;
    if (turn.origin === 'SYSTEM_RESET') return undefined;
    if (
      turn.usageUsed !== undefined &&
      turn.usageSize !== undefined &&
      turn.usageSize > 0
    ) {
      return {
        used: turn.usageUsed,
        size: turn.usageSize,
        updatedAt: turn.completedAt ?? turn.startedAt,
      };
    }
  }
  return undefined;
}

function parseSlashCommand(raw: string): { name: string; arg: string } | null {
  const match = /^\/([A-Za-z0-9_-]+)(?:\s+([\s\S]*))?$/u.exec(raw.trim());
  if (!match) return null;
  return { name: (match[1] ?? '').toLowerCase(), arg: (match[2] ?? '').trim() };
}

function isReasoningEffort(value: string): value is ReasoningEffort {
  return value === 'low' || value === 'medium' || value === 'high' || value === 'xhigh';
}

interface MentionMatch {
  start: number;
  end: number;
  query: string;
}

function detectMention(value: string, caret: number): MentionMatch | null {
  const safeCaret = Math.max(0, Math.min(caret, value.length));
  const before = value.slice(0, safeCaret);
  const atIndex = before.lastIndexOf('@');
  if (atIndex === -1) return null;
  const previous = atIndex > 0 ? before[atIndex - 1] : '';
  if (previous && !/\s/u.test(previous)) return null;
  const query = before.slice(atIndex + 1);
  if (/[\s\n]/u.test(query)) return null;
  return { start: atIndex, end: safeCaret, query };
}

function CopyFullButton({ text, testId }: { text: string; testId?: string }) {
  const [copied, setCopied] = React.useState(false);
  const timerRef = React.useRef<number | null>(null);

  React.useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    if (!text) return;
    const ok = await copyTextToClipboard(text);
    if (!ok) return;
    setCopied(true);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopied(false), 1500);
  };

  return (
    <button
      type="button"
      onClick={() => void handleCopy()}
      disabled={!text}
      data-testid={testId}
      aria-label={copied ? '已复制全文' : '复制全文'}
      className="ml-auto inline-flex h-5 shrink-0 items-center gap-1 rounded-md px-1.5 text-[10px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40"
    >
      {copied ? <Check className="size-3 text-success" aria-hidden="true" /> : <Copy className="size-3" aria-hidden="true" />}
      {copied ? '已复制' : '复制全文'}
    </button>
  );
}

function UserCopyButton({ text }: { text: string }) {
  const [copied, setCopied] = React.useState(false);
  const timerRef = React.useRef<number | null>(null);

  React.useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    if (!text) return;
    const ok = await copyTextToClipboard(text);
    if (!ok) return;
    setCopied(true);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopied(false), 1500);
  };

  return (
    <button
      type="button"
      onClick={() => void handleCopy()}
      aria-label={copied ? '已复制用户消息' : '复制用户消息'}
      title="复制消息"
      className="inline-flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {copied ? <Check className="size-3 text-success" aria-hidden="true" /> : <Copy className="size-3" aria-hidden="true" />}
    </button>
  );
}

function UsageMeter({ usage }: { usage: CoordinatorUsage }) {
  const percent = Math.min(100, Math.max(0, Math.round((usage.used / usage.size) * 100)));
  return (
    <span
      className="inline-flex min-w-0 shrink-0 items-center gap-1.5"
      data-testid="coordinator-usage"
      title={`上下文精确用量：${usage.used} / ${usage.size} tokens`}
    >
      <span className="relative h-1 w-10 shrink-0 overflow-hidden rounded-full bg-muted" aria-hidden="true">
        <span
          className="absolute inset-y-0 left-0 rounded-full bg-muted-foreground/60"
          style={{ width: `${percent}%` }}
        />
      </span>
      <span className="font-mono text-[10px] whitespace-nowrap tabular-nums text-muted-foreground">
        上下文 {formatCompactTokens(usage.used)} / {formatCompactTokens(usage.size)} · {percent}%
      </span>
    </span>
  );
}

function CoordinatorUserTurn({
  turn,
  modelName,
}: {
  turn: TurnView;
  modelName?: string;
}) {
  const metaParts = [getProviderShort(turn.providerId)];
  if (modelName) metaParts.push(modelName);
  if (turn.effort) metaParts.push(REASONING_EFFORT_LABELS[turn.effort]);
  const durationMs = turn.completedAt
    ? Date.parse(turn.completedAt) - Date.parse(turn.startedAt)
    : Number.NaN;
  const durationLabel =
    Number.isFinite(durationMs) && durationMs >= 0 ? formatDurationMs(durationMs) : undefined;
  const traceItems: CoordinatorTraceItem[] = turn.traceItems ?? [];

  return (
    <div
      className="flex flex-col gap-3"
      data-testid={`coordinator-turn-${turn.id}`}
      data-origin={turn.origin}
      data-turn-seq={turn.seqNumber}
    >
      <Message align="end" data-testid={`coordinator-user-${turn.id}`}>
        <MessageContent className="items-end">
          <MessageHeader className="justify-end opacity-0 transition-opacity group-hover/message:opacity-100 focus-within:opacity-100">
            <span>你</span>
            <span className="font-mono tabular-nums">{formatClockTime(turn.startedAt)}</span>
            <UserCopyButton text={turn.userPrompt} />
          </MessageHeader>
          <Bubble variant="user">{turn.userPrompt}</Bubble>
        </MessageContent>
      </Message>

      <Message data-testid={`coordinator-reply-${turn.id}`}>
        <MessageContent className="min-w-0">
          <MessageHeader className="flex-wrap gap-1.5">
            <span className="font-medium text-foreground">总控</span>
            <span
              className="font-mono text-[10px] tabular-nums text-muted-foreground"
              data-testid={`coordinator-reply-config-${turn.id}`}
            >
              {metaParts.join(' · ')}
            </span>
            {durationLabel && (
              <span
                className="font-mono text-[10px] tabular-nums text-muted-foreground"
                data-testid={`coordinator-reply-duration-${turn.id}`}
              >
                耗时 {durationLabel}
              </span>
            )}
            {turn.status === 'CANCELLED' && (
              <Badge variant="outline" data-testid={`coordinator-reply-status-${turn.id}`}>
                已停止生成
              </Badge>
            )}
            {turn.status === 'ERROR' && (
              <Badge variant="destructive" data-testid={`coordinator-reply-status-${turn.id}`}>
                调用失败
              </Badge>
            )}
            <CopyFullButton text={turn.assistantText} testId={`coordinator-copy-turn-${turn.id}`} />
          </MessageHeader>

          {traceItems.length > 0 && (
            <TraceCollapsible
              title="执行轨迹"
              icon={<Activity />}
              meta={<span className="tabular-nums">{summarizeTraceItems(traceItems)}</span>}
              data-testid={`coordinator-trace-${turn.id}`}
              className="w-full"
            >
              <CoalescedTraceList items={traceItems} />
            </TraceCollapsible>
          )}

          {turn.status === 'STREAMING' && (
            <div
              className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground"
              data-testid={`coordinator-live-phase-${turn.id}`}
            >
              <LoaderCircle className="size-3 animate-spin text-muted-foreground" aria-hidden="true" />
              {livePhaseLabel(turn.livePhase, turn.activeToolTitle)}
            </div>
          )}

          {turn.assistantText && (
            <div className="w-full min-w-0" data-testid={`coordinator-reply-text-${turn.id}`}>
              <ChatMarkdown content={turn.assistantText} />
            </div>
          )}

          {turn.status === 'ERROR' && (
            <div
              className="flex w-full items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/8 px-3 py-2 text-[11px] text-destructive"
              data-testid={`coordinator-reply-error-${turn.id}`}
            >
              <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1 break-words">
                {turn.errorMessage ?? '总控调用失败'}
              </span>
            </div>
          )}
        </MessageContent>
      </Message>
    </div>
  );
}

function CoordinatorSystemTurn({ turn }: { turn: TurnView }) {
  const isReview = turn.origin === 'SYSTEM_REVIEW';
  const title = isReview ? '总控自动验收' : '处理任务澄清';
  const Icon = isReview ? ClipboardCheck : CircleHelp;
  const traceItems: CoordinatorTraceItem[] = turn.traceItems ?? [];
  const durationMs = turn.completedAt
    ? Date.parse(turn.completedAt) - Date.parse(turn.startedAt)
    : Number.NaN;
  const durationLabel =
    Number.isFinite(durationMs) && durationMs >= 0 ? formatDurationMs(durationMs) : undefined;

  return (
    <div
      className="flex flex-col gap-2 rounded-2xl border border-border bg-card/60 p-3.5"
      data-testid={`coordinator-system-turn-${turn.id}`}
      data-origin={turn.origin}
    >
      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
        <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="shrink-0 font-medium text-foreground">{title}</span>
        <span
          className="min-w-0 flex-1 truncate text-muted-foreground"
          title={turn.userPrompt}
          data-testid={`coordinator-system-prompt-${turn.id}`}
        >
          {firstLine(turn.userPrompt, 96) || '（无触发说明）'}
        </span>
        <span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
          {formatClockTime(turn.startedAt)}
        </span>
        {durationLabel && (
          <span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
            耗时 {durationLabel}
          </span>
        )}
        {turn.status === 'CANCELLED' && <Badge variant="outline">已停止生成</Badge>}
        {turn.status === 'ERROR' && <Badge variant="destructive">调用失败</Badge>}
      </div>

      {traceItems.length > 0 && (
        <TraceCollapsible
          title="执行轨迹"
          icon={<Activity />}
          meta={<span className="tabular-nums">{summarizeTraceItems(traceItems)}</span>}
          data-testid={`coordinator-trace-${turn.id}`}
          className="w-full"
        >
          <CoalescedTraceList items={traceItems} />
        </TraceCollapsible>
      )}

      {turn.status === 'STREAMING' && (
        <div className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground">
          <LoaderCircle className="size-3 animate-spin text-muted-foreground" aria-hidden="true" />
          {livePhaseLabel(turn.livePhase, turn.activeToolTitle)}
        </div>
      )}

      {turn.assistantText && (
        <div className="min-w-0">
          <ChatMarkdown content={turn.assistantText} />
        </div>
      )}

      {turn.status === 'ERROR' && (
        <div className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/8 px-3 py-2 text-[11px] text-destructive">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 break-words">
            {turn.errorMessage ?? '总控调用失败'}
          </span>
        </div>
      )}
    </div>
  );
}

function CheckpointReviewCard({ run }: { run: Run }) {
  const {
    runtime,
    state,
    selectedTaskId,
    setSelectedTaskId,
    setInspectedTaskId,
    setProgressDetailTab,
    setProgressDrawerOpen,
    setView,
    notify,
  } = useWorkspace();
  const [confirmOpen, setConfirmOpen] = React.useState(false);
  const [strategy, setStrategy] = React.useState<MergeLocalStrategy>('merge');
  const [busy, setBusy] = React.useState(false);
  const [result, setResult] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    setConfirmOpen(false);
    setError(null);
    setResult(null);
  }, [run.id]);

  const tasks = listRunTasks(state.snapshot, run.id);
  const completedCount = tasks.filter(
    (task) => task.status === 'INTEGRATED' || task.status === 'READY_FOR_FINAL_REVIEW',
  ).length;

  const confirmLocalMerge = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      if (typeof runtime.mergeRunLocal !== 'function') {
        throw new Error('当前客户端不支持本地合并');
      }
      const response = await runtime.mergeRunLocal(run.id, {
        strategy,
        completeRun: true,
      });
      const appliedStrategy = response?.strategy ?? strategy;
      const commitSha = response?.commitSha ?? '';
      setResult(
        `已以「${MERGE_STRATEGY_LABELS[appliedStrategy] ?? MERGE_STRATEGY_LABELS[strategy]}」合并到主分支${commitSha ? `，提交 ${commitSha.slice(0, 10)}` : ''}`,
      );
      setConfirmOpen(false);
      notify('success', '已合并到主分支');
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      let friendly: string;
      if (/ACTIVE_TASKS_RUNNING|活跃/iu.test(message)) {
        friendly = `合并失败：存在活跃执行任务，请等待任务完成后再试（${message}）`;
      } else if (/MAIN_WORKTREE_DIRTY|未提交/iu.test(message)) {
        friendly = `合并失败：主工作区存在未提交修改，请先提交或暂存后再试（${message}）`;
      } else if (/BASE_SYNC_CONFLICT|冲突|conflict/iu.test(message)) {
        friendly = `合并失败：存在合并冲突，请先在本地解决冲突后再试（${message}）`;
      } else {
        friendly = `合并失败：${message}`;
      }
      setError(friendly);
      notify('error', '合并到主分支失败');
    } finally {
      setBusy(false);
    }
  };

  const viewDiff = () => {
    const preferredTaskId =
      (selectedTaskId && state.snapshot.tasks[selectedTaskId]?.runId === run.id
        ? selectedTaskId
        : undefined) ??
      tasks.find(
        (task) => task.status === 'INTEGRATED' || task.status === 'READY_FOR_FINAL_REVIEW',
      )?.id ??
      tasks[0]?.id;
    if (preferredTaskId) setSelectedTaskId(preferredTaskId);
    setInspectedTaskId(preferredTaskId ?? null);
    setProgressDetailTab('diff');
    setProgressDrawerOpen(true);
  };

  return (
    <div
      className="flex flex-col gap-2.5 rounded-2xl border border-border bg-card p-4 shadow-xs"
      data-testid="checkpoint-review-card"
    >
      <div className="flex items-start gap-2.5">
        <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-muted text-foreground">
          <CheckCircle2 className="size-4" aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-xs font-semibold text-foreground">
            本轮任务已全部通过验证与总控验收（{completedCount} 项完成）
          </div>
          <div className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
            你可以直接合并到主分支、查看代码改动，或提交 GitHub PR 继续协作。
          </div>
        </div>
      </div>

      {result && (
        <div
          className="flex items-start gap-2 rounded-xl border border-success/30 bg-success/8 px-3 py-2 text-[11px] text-success"
          data-testid="checkpoint-merge-result"
        >
          <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 break-words">{result}</span>
        </div>
      )}

      {error && (
        <div
          className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/8 px-3 py-2 text-[11px] text-destructive"
          role="alert"
          data-testid="checkpoint-merge-error"
        >
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 break-words">{error}</span>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          type="button"
          size="sm"
          onClick={() => setConfirmOpen((open) => !open)}
          disabled={busy}
          data-testid="checkpoint-merge-local-button"
        >
          <GitMerge aria-hidden="true" />
          合并到主分支
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={viewDiff}
          data-testid="checkpoint-view-diff-button"
        >
          <FileDiff aria-hidden="true" />
          查看代码改动
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => setView('issues')}
          data-testid="checkpoint-open-pr-button"
        >
          <GitPullRequest aria-hidden="true" />
          提 GitHub PR / 查看 PR
        </Button>
      </div>

      {confirmOpen && (
        <div
          className="flex flex-col gap-2 rounded-xl border border-border bg-muted/40 p-3"
          data-testid="checkpoint-merge-confirm"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] text-muted-foreground">合并方式</span>
            <Select
              aria-label="合并方式"
              data-testid="checkpoint-merge-strategy"
              value={strategy}
              onChange={(event) => setStrategy(event.target.value as MergeLocalStrategy)}
              disabled={busy}
              className="w-44"
            >
              <option value="merge">{MERGE_STRATEGY_LABELS.merge}</option>
              <option value="squash">{MERGE_STRATEGY_LABELS.squash}</option>
            </Select>
            <Button
              type="button"
              size="sm"
              onClick={() => void confirmLocalMerge()}
              disabled={busy}
              data-testid="checkpoint-merge-confirm-button"
            >
              {busy ? (
                <LoaderCircle className="animate-spin" aria-hidden="true" />
              ) : (
                <GitMerge aria-hidden="true" />
              )}
              确认合并
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setConfirmOpen(false)}
              disabled={busy}
              data-testid="checkpoint-merge-cancel-button"
            >
              取消
            </Button>
          </div>
          <div className="text-[10px] text-muted-foreground">
            将把本对话的集成分支合并到基准分支（{run.baseBranch}），并自动把本轮对话标记为已完成。
          </div>
        </div>
      )}

      <div className="text-[10px] text-muted-foreground">
        如需调整任何细节，直接在下方输入框告诉总控即可，总控会自动派工修改。
      </div>
    </div>
  );
}

const COMPOSER_ICON_BUTTON =
  'inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-3.5';

export function CoordinatorPanel() {
  const {
    runtime,
    state,
    selectedRunId,
    selectedProjectId,
    coordinatorMessages,
    sendCoordinatorPrompt,
    notify,
  } = useWorkspace();
  const [input, setInput] = React.useState('');
  const [sending, setSending] = React.useState(false);
  const [resetting, setResetting] = React.useState(false);
  const [catalog, setCatalog] = React.useState<ProviderCatalogEntry[]>([]);
  const [catalogLoading, setCatalogLoading] = React.useState(false);
  const [selectedModel, setSelectedModel] = React.useState('');
  const [selectedEffort, setSelectedEffort] = React.useState<ReasoningEffort | undefined>(undefined);
  const [switching, setSwitching] = React.useState(false);
  const [modelPickerOpen, setModelPickerOpen] = React.useState(false);
  const [modelPickerFocusTarget, setModelPickerFocusTarget] = React.useState<'list' | 'effort'>('list');
  const [caret, setCaret] = React.useState(0);
  const [menuClosedKey, setMenuClosedKey] = React.useState<string | null>(null);
  const [menuIndex, setMenuIndex] = React.useState(0);
  const [fileCandidates, setFileCandidates] = React.useState<ProjectFileEntry[]>([]);

  const textareaRef = React.useRef<HTMLTextAreaElement | null>(null);
  const inputRef = React.useRef(input);
  inputRef.current = input;

  const run = selectedRunId ? state.snapshot.runs[selectedRunId] : undefined;
  const rawProject = selectedProjectId ? state.snapshot.projects[selectedProjectId] : undefined;
  const project = React.useMemo(
    () => resolveEffectiveProjectForView(state.snapshot, rawProject),
    [state.snapshot, rawProject],
  );
  const coordinator = findCoordinatorSession(state.snapshot, run);
  const checkpoints = listRunCheckpoints(state.snapshot, selectedRunId);
  const tasks = React.useMemo(
    () => (run ? listRunTasks(state.snapshot, run.id) : []),
    [state.snapshot, run],
  );
  const drafts = React.useMemo(
    () => (run ? listDraftTasks(state.snapshot, run.id) : []),
    [state.snapshot, run],
  );
  const pendingRunApprovals = React.useMemo(
    () =>
      run
        ? listPendingApprovals(state.snapshot).filter((approval) => approval.runId === run.id)
        : [],
    [state.snapshot, run],
  );
  const completedTaskCount = tasks.filter(
    (task) => task.status === 'INTEGRATED' || task.status === 'READY_FOR_FINAL_REVIEW',
  ).length;
  const turns = React.useMemo(
    () => (run ? listRunCoordinatorTurns(state.snapshot, run.id) : []),
    [state.snapshot, run],
  );
  const turnsRef = React.useRef(turns);
  turnsRef.current = turns;
  const streamingTurn = turns.find((turn) => turn.status === 'STREAMING');
  const isStreaming = Boolean(streamingTurn) || sending;
  const usage = React.useMemo<CoordinatorUsage | undefined>(() => {
    if (!run) return undefined;
    const fromState = state.coordinatorUsage?.[run.id];
    if (fromState) return fromState;
    return deriveUsageFromTurns(turns);
  }, [run, state.coordinatorUsage, turns]);

  const coordinatorStream = run ? state.coordinatorStreams?.[run.id] : undefined;
  const legacyUpdates =
    coordinatorStream && coordinatorStream.length > 0
      ? coordinatorStream
      : sessionStream(state.streams, coordinator?.id);
  const legacy = React.useMemo(() => {
    const { assistantText } = splitStream(legacyUpdates);
    const traceItems = legacyUpdates.reduce<CoordinatorTraceItem[]>(
      (items, update) => reduceTraceUpdate(items, update),
      [],
    );
    return { assistantText, traceItems };
  }, [legacyUpdates]);
  const legacyMessages = run ? (coordinatorMessages[run.id] ?? []) : [];
  const hasLegacyContent =
    legacyMessages.length > 0 || legacy.assistantText.length > 0 || legacy.traceItems.length > 0;
  const showLegacy = turns.length === 0 && hasLegacyContent;

  const coordinatorProvider = projectCoordinatorProvider(project);
  const coordinatorShortLabel =
    PROVIDER_SHORT[coordinatorProvider] ??
    resolveProviderDisplayName(coordinatorProvider, state.snapshot, catalog);
  const availableProviders = projectAvailableProviders(project);
  const autoApprovePlan = project?.autoApprovePlan === true;

  const lastTurn = turns[turns.length - 1];
  const lastLive = lastTurn ? state.activeTurnStreams?.[lastTurn.id] : undefined;
  const contentKey = [
    run?.id ?? '',
    turns.length,
    lastTurn?.id ?? '',
    lastTurn?.status ?? '',
    lastTurn?.assistantText.length ?? 0,
    lastTurn?.traceItems.length ?? 0,
    lastLive?.assistantText.length ?? 0,
    lastLive?.traceItems.length ?? 0,
    legacyMessages.length,
    legacy.assistantText.length,
    legacy.traceItems.length,
    checkpoints.length,
    drafts.length,
    tasks.length,
    completedTaskCount,
    run?.status ?? '',
  ].join(':');

  const runId = run?.id;
  const projectId = project?.id;

  React.useEffect(() => {
    if (!runId) return;
    let cancelled = false;
    setCatalogLoading(true);
    Promise.resolve()
      .then(() => runtime.getProviderCatalog())
      .then((response) => {
        if (cancelled) return;
        if (response && Array.isArray(response.providers)) {
          setCatalog(response.providers);
        }
      })
      .catch(() => {
        if (!cancelled) setCatalog([]);
      })
      .finally(() => {
        if (!cancelled) setCatalogLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [runtime, runId]);

  React.useEffect(() => {
    if (!runId) return;
    if (typeof runtime.getCoordinatorMeta !== 'function') return;
    Promise.resolve()
      .then(() => runtime.getCoordinatorMeta(runId))
      .catch(() => undefined);
  }, [runtime, runId, coordinatorProvider]);

  const catalogEntry = findCatalogEntry(catalog, coordinatorProvider);
  const catalogModels = catalogEntry?.models ?? [];
  const supportedEfforts =
    catalogEntry && catalogEntry.supportedEfforts.length > 0
      ? catalogEntry.supportedEfforts
      : defaultEffortsForProvider(coordinatorProvider);
  const fallbackDefaultEffort: ReasoningEffort =
    coordinatorProvider === 'agy' ? 'high' : 'medium';
  const derivedModel = runCoordinatorModel(run, project) ?? catalogEntry?.defaultModel ?? '';
  const derivedEffort =
    runCoordinatorEffort(run, project) ??
    catalogEntry?.defaultEffort ??
    (supportedEfforts.includes(fallbackDefaultEffort)
      ? fallbackDefaultEffort
      : supportedEfforts[0]);

  React.useEffect(() => {
    setSelectedModel(derivedModel);
  }, [derivedModel]);
  React.useEffect(() => {
    setSelectedEffort(derivedEffort);
  }, [derivedEffort]);

  const activeModelId = selectedModel || derivedModel;
  const activeModelOption = catalogModels.find((model) => model.id === activeModelId);
  const activeModelName = activeModelOption?.name ?? (activeModelId || '未配置');
  const activeEffortLabel = selectedEffort
    ? REASONING_EFFORT_LABELS[selectedEffort]
    : '未配置';

  const allowedModelsCount = React.useMemo(() => {
    const map = project?.allowedModelsByProvider;
    if (!map) return null;
    const lists = Object.values(map);
    if (lists.length === 0) return null;
    return lists.reduce((sum, list) => sum + list.length, 0);
  }, [project?.allowedModelsByProvider]);

  const commands = React.useMemo(
    () => mergeSlashCommands(runId ? state.coordinatorCommands?.[runId] : undefined),
    [state.coordinatorCommands, runId],
  );
  const slashQuery =
    input.startsWith('/') && !/\s/u.test(input) ? input.slice(1) : null;
  const slashMatches = React.useMemo(
    () => (slashQuery === null ? [] : matchSlashCommands(commands, slashQuery)),
    [commands, slashQuery],
  );
  const slashKey = slashQuery === null ? null : `slash:${slashQuery}`;
  const mention = React.useMemo(() => detectMention(input, caret), [input, caret]);
  const fileKey = mention ? `file:${mention.start}:${mention.query}` : null;

  const menuKey = slashKey ?? fileKey;
  React.useEffect(() => {
    setMenuIndex(0);
  }, [menuKey]);

  const mentionQuery = mention?.query;
  const mentionStart = mention?.start;
  const mentionEnd = mention?.end;
  React.useEffect(() => {
    if (!projectId || mentionQuery === undefined || mentionStart === undefined || mentionEnd === undefined) {
      setFileCandidates([]);
      return;
    }
    if (typeof runtime.searchProjectFiles !== 'function') {
      setFileCandidates([]);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      Promise.resolve()
        .then(() => runtime.searchProjectFiles(projectId, mentionQuery, 30))
        .then((response) => {
          if (cancelled) return;
          setFileCandidates(Array.isArray(response?.files) ? response.files : []);
        })
        .catch(() => {
          if (!cancelled) setFileCandidates([]);
        });
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [runtime, projectId, mentionQuery, mentionStart, mentionEnd]);

  const showSlash = slashMatches.length > 0 && menuClosedKey !== slashKey;
  const showFiles =
    !showSlash &&
    Boolean(mention && fileCandidates.length > 0 && menuClosedKey !== fileKey);
  const activeMenu:
    | { kind: 'slash'; key: string; length: number }
    | { kind: 'file'; key: string; length: number }
    | null = showSlash
    ? { kind: 'slash', key: slashKey ?? 'slash:', length: slashMatches.length }
    : showFiles && fileKey
      ? { kind: 'file', key: fileKey, length: fileCandidates.length }
      : null;
  const safeMenuIndex =
    activeMenu && activeMenu.length > 0
      ? Math.min(menuIndex, activeMenu.length - 1)
      : 0;

  const refreshCatalog = async () => {
    if (catalogLoading) return;
    setCatalogLoading(true);
    try {
      const response = await runtime.getProviderCatalog({ refresh: true });
      if (response && Array.isArray(response.providers)) {
        setCatalog(response.providers);
        const entry = findCatalogEntry(response.providers, coordinatorProvider);
        const count = entry?.models.length ?? 0;
        if (count > 0) {
          notify('success', `已探测到 ${count} 个可用模型`);
        } else {
          notify('info', '暂未探测到可用模型，请确认本机 CLI 已登录后重试');
        }
      }
    } catch (err) {
      notify(
        'error',
        `重新探测模型失败：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setCatalogLoading(false);
    }
  };

  const applyCoordinatorConfig = async (
    nextModel: string,
    nextEffort: ReasoningEffort | undefined,
  ) => {
    if (!run || switching) return;
    if (nextModel === selectedModel && nextEffort === selectedEffort) return;
    const previousModel = selectedModel;
    const previousEffort = selectedEffort;
    setSelectedModel(nextModel);
    setSelectedEffort(nextEffort);
    setSwitching(true);
    try {
      if (typeof runtime.updateCoordinatorConfig !== 'function') {
        throw new Error('当前客户端不支持实时切换总控配置');
      }
      const config: { coordinatorModel?: string; coordinatorEffort?: ReasoningEffort } = {};
      if (nextModel) config.coordinatorModel = nextModel;
      if (nextEffort) config.coordinatorEffort = nextEffort;
      const response = await runtime.updateCoordinatorConfig(run.id, config);
      if (response && response.ok === false) {
        throw new Error('服务端未应用总控配置');
      }
      const appliedModel = response?.coordinatorModel ?? nextModel;
      const appliedEffort = response?.coordinatorEffort ?? nextEffort;
      setSelectedModel(appliedModel);
      setSelectedEffort(appliedEffort);
      const displayModel =
        catalogModels.find((model) => model.id === appliedModel)?.name ?? (appliedModel || '未配置');
      const displayEffort = appliedEffort
        ? REASONING_EFFORT_LABELS[appliedEffort]
        : '未配置';
      notify('success', `总控已切换为 ${displayModel} · ${displayEffort}`);
    } catch (err) {
      setSelectedModel(previousModel);
      setSelectedEffort(previousEffort);
      notify(
        'error',
        `切换总控配置失败：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setSwitching(false);
    }
  };

  const executeResetSession = async (clearInput: boolean) => {
    if (!run) return;
    if (typeof runtime.resetCoordinatorSession !== 'function') {
      notify('error', '当前客户端不支持重置总控会话');
      return;
    }
    setResetting(true);
    try {
      await runtime.resetCoordinatorSession(run.id);
      if (clearInput) {
        setInput('');
        setCaret(0);
      }
      setFileCandidates([]);
      setMenuClosedKey(null);
      notify('success', '总控会话已重置，开启全新上下文');
    } catch (err) {
      notify(
        'error',
        `重置总控会话失败：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setResetting(false);
    }
  };

  const stopGeneration = async () => {
    if (!run) return;
    if (typeof runtime.cancelCoordinatorTurn !== 'function') {
      notify('error', '当前客户端不支持停止生成');
      return;
    }
    try {
      const response = await runtime.cancelCoordinatorTurn(run.id);
      setSending(false);
      notify('success', response?.cancelled ? '已请求停止本轮生成' : '当前没有正在生成的轮次');
    } catch (err) {
      notify('error', `停止生成失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const fillInput = (value: string) => {
    setInput(value);
    setCaret(value.length);
    setMenuClosedKey(null);
    window.setTimeout(() => {
      const element = textareaRef.current;
      if (!element) return;
      element.focus();
      try {
        element.setSelectionRange(value.length, value.length);
      } catch {
        // 忽略不支持选区设置的浏览器
      }
    }, 0);
  };

  const executeBuiltinSlash = async (name: string, arg: string): Promise<boolean> => {
    if (!run) return false;
    if (name === 'clear') {
      setInput('');
      setCaret(0);
      setMenuClosedKey(null);
      return true;
    }
    if (name === 'new') {
      await executeResetSession(true);
      return true;
    }
    if (name === 'effort') {
      if (!arg) {
        setInput('');
        setCaret(0);
        setMenuClosedKey(null);
        setModelPickerFocusTarget('effort');
        setModelPickerOpen(true);
        return true;
      }
      const normalized = arg.toLowerCase();
      if (!isReasoningEffort(normalized)) {
        notify('error', `无效的思考强度：${arg}（可选 low / medium / high / xhigh）`);
        return true;
      }
      await applyCoordinatorConfig(activeModelId, normalized);
      setInput('');
      setCaret(0);
      return true;
    }
    if (name === 'model') {
      if (!arg) {
        setInput('');
        setCaret(0);
        setMenuClosedKey(null);
        setModelPickerFocusTarget('list');
        setModelPickerOpen(true);
        return true;
      }
      await applyCoordinatorConfig(arg, selectedEffort);
      setInput('');
      setCaret(0);
      return true;
    }
    return false;
  };

  const handleSlashSelect = (command: AcpSlashCommand) => {
    const name = command.name.replace(/^\/+/u, '');
    if (command.source === 'builtin') {
      if (name === 'new') {
        void executeResetSession(true);
        return;
      }
      if (name === 'clear') {
        setInput('');
        setCaret(0);
        setMenuClosedKey(null);
        return;
      }
    }
    fillInput(`/${name} `);
  };

  const handleFileSelect = (file: ProjectFileEntry) => {
    if (!mention) return;
    const replacement = `@${file.path} `;
    const nextValue = `${input.slice(0, mention.start)}${replacement}${input.slice(mention.end)}`;
    const nextCaret = mention.start + replacement.length;
    setInput(nextValue);
    setCaret(nextCaret);
    setFileCandidates([]);
    setMenuClosedKey(null);
    window.setTimeout(() => {
      const element = textareaRef.current;
      if (!element) return;
      element.focus();
      try {
        element.setSelectionRange(nextCaret, nextCaret);
      } catch {
        // 忽略不支持选区设置的浏览器
      }
    }, 0);
  };

  const submitPrompt = async () => {
    if (!run || sending || isStreaming) return;
    const prompt = input.trim();
    if (!prompt) return;
    const parsed = parseSlashCommand(prompt);
    if (parsed) {
      const handled = await executeBuiltinSlash(parsed.name, parsed.arg);
      if (handled) return;
    }
    const existingTurnIds = new Set(turnsRef.current.map((turn) => turn.id));
    setInput('');
    inputRef.current = '';
    setCaret(0);
    setFileCandidates([]);
    setMenuClosedKey(null);
    setSending(true);
    try {
      const ok = await sendCoordinatorPrompt(run.id, prompt);
      if (!ok) {
        const hasNewPersistedTurn = turnsRef.current.some(
          (turn) => !existingTurnIds.has(turn.id) && turn.userPrompt === prompt,
        );
        if (!hasNewPersistedTurn && inputRef.current === '') {
          setInput(prompt);
          inputRef.current = prompt;
          setCaret(prompt.length);
        }
      }
    } finally {
      setSending(false);
    }
  };

  const handleInputChange = (event: React.ChangeEvent<HTMLTextAreaElement>) => {
    const next = event.target.value;
    inputRef.current = next;
    setInput(next);
    setCaret(event.target.selectionStart ?? next.length);
    setMenuClosedKey(null);
  };

  const handleCaretUpdate = (event: React.SyntheticEvent<HTMLTextAreaElement>) => {
    const target = event.currentTarget;
    setCaret(target.selectionStart ?? target.value.length);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (activeMenu && activeMenu.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setMenuIndex((previous) => (previous + 1) % activeMenu.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setMenuIndex((previous) => (previous - 1 + activeMenu.length) % activeMenu.length);
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        if (activeMenu.kind === 'slash') {
          const command = slashMatches[safeMenuIndex];
          if (command) handleSlashSelect(command);
        } else {
          const file = fileCandidates[safeMenuIndex];
          if (file) handleFileSelect(file);
        }
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setMenuClosedKey(activeMenu.key);
        return;
      }
    }
    if (event.key === 'Escape') {
      if (isStreaming) {
        event.preventDefault();
        void stopGeneration();
      }
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void submitPrompt();
    }
  };

  const showCheckpointCard =
    run?.status === 'READY_FOR_FINAL_REVIEW' || run?.status === 'PR_OPEN';
  const empty =
    turns.length === 0 &&
    !hasLegacyContent &&
    checkpoints.length === 0 &&
    drafts.length === 0 &&
    pendingRunApprovals.length === 0 &&
    !showCheckpointCard;
  const hasInlineCards =
    drafts.length > 0 || pendingRunApprovals.length > 0 || showCheckpointCard;

  return (
    <section
      className="relative flex h-full min-h-0 flex-col bg-canvas"
      data-testid="coordinator-panel"
    >
      <span className="sr-only" data-testid="coordinator-title">
        {run ? run.title : '总控对话'}
      </span>
      {run && (
        <span
          className="sr-only"
          data-testid="coordinator-active-config"
          title={`${PROVIDER_LABELS[coordinatorProvider] ?? resolveProviderDisplayName(coordinatorProvider, state.snapshot, catalog)} · ${activeModelName} · ${activeEffortLabel}`}
        >
          {coordinatorShortLabel} · {activeModelName} · {activeEffortLabel}
        </span>
      )}

      {!run ? (
        <div className="flex min-h-0 flex-1 items-center justify-center p-6">
          <Empty className="border-0 bg-transparent">
            <EmptyHeader>
              <EmptyMedia>
                <span className="flex size-10 items-center justify-center rounded-full bg-muted text-muted-foreground">
                  <ArrowUp className="size-4 rotate-45" aria-hidden="true" />
                </span>
              </EmptyMedia>
              <EmptyTitle>尚未选择对话</EmptyTitle>
              <EmptyDescription>
                请先在左侧项目列表添加本地项目并开启新对话，再与总控对话。
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        </div>
      ) : (
        <>
          <MessageScroller contentKey={contentKey} className="flex flex-col">
            <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-6 px-6 py-6">
              {checkpoints.map((checkpoint) => (
                <Marker
                  key={checkpoint.id}
                  icon={<GitCommit />}
                  label={`检查点 #${checkpoint.seq} · ${checkpoint.label}`}
                  timestamp={formatClockTime(checkpoint.createdAt)}
                />
              ))}

              {empty && (
                <div className="flex flex-1 flex-col items-center justify-center gap-2 py-16 text-center">
                  <h2 className="text-lg font-medium tracking-tight text-foreground">
                    今天想一起完成什么？
                  </h2>
                  <p className="max-w-md text-sm leading-relaxed text-muted-foreground">
                    {autoApprovePlan
                      ? '直接描述目标，总控会拆解任务卡、自动批准并调度最合适的 CLI 引擎执行、验证与验收。'
                      : '直接描述目标，总控会拆解任务卡并在你确认后，调度最合适的 CLI 引擎执行、验证与验收。'}
                  </p>
                </div>
              )}

              {turns.map((rawTurn) => {
                const turn = withLiveTurn(rawTurn, state.activeTurnStreams?.[rawTurn.id]);
                if (turn.origin === 'SYSTEM_RESET') {
                  return (
                    <Marker
                      key={turn.id}
                      icon={<RotateCcw />}
                      label={`已重置总控上下文 · ${formatClockTime(turn.startedAt)}`}
                      data-testid={`coordinator-reset-${turn.id}`}
                    />
                  );
                }
                if (turn.origin === 'SYSTEM_REVIEW' || turn.origin === 'SYSTEM_CLARIFICATION') {
                  return <CoordinatorSystemTurn key={turn.id} turn={turn} />;
                }
                return (
                  <CoordinatorUserTurn
                    key={turn.id}
                    turn={turn}
                    modelName={resolveModelDisplay(catalog, turn.providerId, turn.model)}
                  />
                );
              })}

              {showLegacy && (
                <>
                  {legacyMessages.map((message) =>
                    message.role === 'user' ? (
                      <Message key={message.id} align="end" data-testid="coordinator-user-message">
                        <MessageContent className="items-end">
                          <MessageHeader className="justify-end opacity-0 transition-opacity group-hover/message:opacity-100 focus-within:opacity-100">
                            <span>你</span>
                            <span className="font-mono tabular-nums">{formatClockTime(message.createdAt)}</span>
                          </MessageHeader>
                          <Bubble variant="user">{message.content}</Bubble>
                        </MessageContent>
                      </Message>
                    ) : (
                      <Message key={message.id} data-testid="coordinator-system-message">
                        <MessageContent>
                          <MessageHeader>
                            <span>系统</span>
                            <span className="font-mono tabular-nums">{formatClockTime(message.createdAt)}</span>
                          </MessageHeader>
                          <Bubble variant="system">{message.content}</Bubble>
                        </MessageContent>
                      </Message>
                    ),
                  )}

                  {(legacy.assistantText || legacy.traceItems.length > 0) && (
                    <Message data-testid="coordinator-assistant-message">
                      <MessageContent className="min-w-0">
                        <MessageHeader>
                          <span className="font-medium text-foreground">总控</span>
                          <span className="font-mono">{coordinatorShortLabel}</span>
                        </MessageHeader>
                        {legacy.traceItems.length > 0 && (
                          <TraceCollapsible
                            title="执行轨迹"
                            icon={<Activity />}
                            meta={<span className="tabular-nums">{summarizeTraceItems(legacy.traceItems)}</span>}
                            data-testid="coordinator-legacy-trace"
                            className="w-full"
                          >
                            <CoalescedTraceList items={legacy.traceItems} />
                          </TraceCollapsible>
                        )}
                        {legacy.assistantText && (
                          <div className="w-full min-w-0">
                            <ChatMarkdown content={legacy.assistantText} />
                          </div>
                        )}
                      </MessageContent>
                    </Message>
                  )}
                </>
              )}
            </div>
          </MessageScroller>

          {hasInlineCards && (
            <div className="shrink-0 px-4 pt-1 pb-2">
              <div className="mx-auto flex w-full max-w-3xl flex-col gap-2">
                {drafts.length > 0 && <PlanReviewBar runId={run.id} drafts={drafts} />}
                {pendingRunApprovals.map((approval) => (
                  <ApprovalCard
                    key={approval.id}
                    approval={approval}
                    taskTitle={
                      approval.taskId ? state.snapshot.tasks[approval.taskId]?.title : undefined
                    }
                  />
                ))}
                {showCheckpointCard && <CheckpointReviewCard run={run} />}
              </div>
            </div>
          )}

          <div className="shrink-0 px-4 pb-3">
            <div className="relative mx-auto w-full max-w-3xl">
              {activeMenu?.kind === 'slash' && (
                <SlashCommandMenu
                  commands={slashMatches}
                  activeIndex={safeMenuIndex}
                  onSelect={handleSlashSelect}
                  onHover={setMenuIndex}
                />
              )}
              {activeMenu?.kind === 'file' && (
                <FileMentionMenu
                  files={fileCandidates}
                  query={mention?.query ?? ''}
                  activeIndex={safeMenuIndex}
                  onSelect={handleFileSelect}
                  onHover={setMenuIndex}
                />
              )}
              <div className="rounded-2xl border border-border bg-card shadow-xs transition-colors focus-within:border-ring/60">
                <textarea
                  ref={textareaRef}
                  value={input}
                  onChange={handleInputChange}
                  onKeyDown={handleKeyDown}
                  onSelect={handleCaretUpdate}
                  onClick={handleCaretUpdate}
                  onKeyUp={handleCaretUpdate}
                  placeholder="向总控描述目标或补充要求…（Enter 发送，Shift+Enter 换行，/ 命令，@ 引用文件）"
                  rows={2}
                  aria-label="总控输入框"
                  data-testid="coordinator-input"
                  className="block max-h-44 min-h-[48px] w-full resize-none bg-transparent px-4 pt-3.5 pb-2 text-sm leading-relaxed text-foreground outline-none placeholder:text-muted-foreground"
                />
                <div
                  className="flex flex-wrap items-center gap-1 px-2.5 pt-0.5 pb-2.5"
                  data-testid="coordinator-config-bar"
                >
                  <button
                    type="button"
                    onClick={() => fillInput(`${input}/`)}
                    aria-label="插入斜杠命令"
                    title="斜杠命令"
                    data-testid="coordinator-slash-button"
                    className={COMPOSER_ICON_BUTTON}
                  >
                    <Slash aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    onClick={() => fillInput(`${input}@`)}
                    aria-label="引用仓库文件"
                    title="引用仓库文件"
                    data-testid="coordinator-mention-button"
                    className={COMPOSER_ICON_BUTTON}
                  >
                    <AtSign aria-hidden="true" />
                  </button>

                  <CoordinatorModelPicker
                    providerShort={coordinatorShortLabel}
                    activeModelId={activeModelId}
                    activeModelName={activeModelOption?.name ?? activeModelId}
                    selectedEffort={selectedEffort}
                    supportedEfforts={supportedEfforts}
                    catalogModels={catalogModels}
                    catalogLoading={catalogLoading}
                    switching={switching}
                    open={modelPickerOpen}
                    onOpenChange={(nextOpen) => {
                      if (nextOpen) setModelPickerFocusTarget('list');
                      setModelPickerOpen(nextOpen);
                    }}
                    focusTarget={modelPickerFocusTarget}
                    onSelectModel={(modelId) => {
                      void applyCoordinatorConfig(modelId, selectedEffort);
                    }}
                    onSelectEffort={(effort) => {
                      void applyCoordinatorConfig(activeModelId, effort);
                    }}
                    onRefreshCatalog={() => {
                      void refreshCatalog();
                    }}
                  />

                  <span className="ml-auto flex min-w-0 shrink-0 items-center gap-1.5">
                    {switching && (
                      <span
                        className="inline-flex items-center gap-1 text-[10px] text-accent-text"
                        data-testid="coordinator-config-switching"
                      >
                        <LoaderCircle className="size-3 animate-spin" aria-hidden="true" />
                        生效中…
                      </span>
                    )}
                    {catalogLoading && (
                      <span className="text-[10px] text-muted-foreground">模型目录加载中…</span>
                    )}
                    {usage && <UsageMeter usage={usage} />}
                    <button
                      type="button"
                      onClick={() => void executeResetSession(false)}
                      disabled={resetting}
                      data-testid="coordinator-reset-session"
                      aria-label="清空当前上下文并开启新会话"
                      title="清空当前上下文并开启新会话"
                      className={COMPOSER_ICON_BUTTON}
                    >
                      <RotateCcw className={cn(resetting && 'animate-spin')} aria-hidden="true" />
                    </button>
                    {isStreaming ? (
                      <button
                        type="button"
                        onClick={() => void stopGeneration()}
                        aria-label="停止生成"
                        title="停止生成"
                        data-testid="coordinator-stop"
                        className="inline-flex size-8 shrink-0 items-center justify-center rounded-full bg-secondary text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <Square className="size-3.5 fill-current" aria-hidden="true" />
                        <span className="sr-only">停止</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void submitPrompt()}
                        disabled={sending || !input.trim()}
                        aria-label="发送"
                        title="发送"
                        data-testid="coordinator-send"
                        className="inline-flex size-8 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40"
                      >
                        {sending ? (
                          <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
                        ) : (
                          <ArrowUp className="size-4" aria-hidden="true" />
                        )}
                        <span className="sr-only">发送</span>
                      </button>
                    )}
                  </span>
                </div>
              </div>

              <div
                className="mt-1.5 text-center text-[11px] text-muted-foreground/80"
                data-testid="coordinator-caption"
              >
                总控 {coordinatorShortLabel} ·{' '}
                <span
                  data-testid="coordinator-dispatch-mode"
                  title={`当前可用引擎池：${availableProviders
                    .map((providerId) => resolveProviderDisplayName(providerId, state.snapshot, catalog))
                    .join('、')}${
                    allowedModelsCount !== null ? ` · 白名单模型 ${allowedModelsCount} 个` : ''
                  }`}
                >
                  {autoApprovePlan ? '自动派单' : '计划需确认'}
                </span>
              </div>

              <div className="sr-only" data-testid="coordinator-pool-bar">
                可用 CLI 池{' '}
                {availableProviders
                  .map((providerId) => PROVIDER_SHORT[providerId] ?? getProviderShort(providerId))
                  .join(' ')}
                {autoApprovePlan ? (
                  <span data-testid="coordinator-auto-approve-badge">自动批准计划</span>
                ) : (
                  <span data-testid="coordinator-manual-approve-badge">人工批准计划</span>
                )}
              </div>
              <div className="sr-only" data-testid="coordinator-hint">
                {autoApprovePlan
                  ? '全自动总控模式已开启：拆卡后自动批准并进入派发 → 验证 → 总控验收 → 合入闭环，无需人工审批；你可以随时在右侧「派单进度」查看实时进展与验收记录。'
                  : '总控拆出的任务卡会停在草稿待批，需你确认后才会启动执行；批准前不会启动任何 Worker。'}
              </div>
            </div>
          </div>
        </>
      )}
    </section>
  );
}
