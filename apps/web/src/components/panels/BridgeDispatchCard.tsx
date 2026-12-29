import * as React from 'react';
import type { ExternalBridgeTask, TaskCard, TaskStatus } from '@switchboard/contracts';
import {
  Cable,
  Check,
  ChevronDown,
  ChevronRight,
  ClipboardCopy,
  Copy,
  FolderGit2,
  GitBranch,
  KeyRound,
  LoaderCircle,
  Monitor,
  RefreshCw,
  Send,
  ShieldCheck,
  Terminal,
  Unplug,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input, Textarea } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { BridgeStatusBadge } from '@/components/StatusBadge';
import { copyTextToClipboard } from '@/lib/format';
import { useWorkspace } from '@/state/workspace';

const PRE_DISPATCH_STATUSES: TaskStatus[] = ['DRAFT', 'BLOCKED', 'READY'];

function pickBridgeTask(tasks: ExternalBridgeTask[], taskId: string): ExternalBridgeTask | null {
  return tasks.find((item) => item.taskId === taskId) ?? tasks[0] ?? null;
}

export function BridgeDispatchCard({ task }: { task: TaskCard }) {
  const { runtime, notify, openTerminal } = useWorkspace();
  const isTrae = task.providerId === 'trae';
  const canList = typeof runtime.listBridgeTasks === 'function';
  const preDispatch = PRE_DISPATCH_STATUSES.includes(task.status);

  const [bridgeTask, setBridgeTask] = React.useState<ExternalBridgeTask | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [refreshNonce, setRefreshNonce] = React.useState(0);
  const [busy, setBusy] = React.useState<'claim' | 'handoff' | null>(null);
  const [copiedKey, setCopiedKey] = React.useState<string | null>(null);
  const [promptExpanded, setPromptExpanded] = React.useState(false);
  const [mcpExpanded, setMcpExpanded] = React.useState(false);
  const [handoffSummary, setHandoffSummary] = React.useState('');
  const [handoffContent, setHandoffContent] = React.useState('');
  const [handoffError, setHandoffError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!isTrae || !canList) return;
    if (preDispatch) {
      setBridgeTask(null);
      setLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    runtime
      .listBridgeTasks({ taskId: task.id })
      .then((response) => {
        if (cancelled) return;
        setBridgeTask(pickBridgeTask(response?.tasks ?? [], task.id));
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isTrae, canList, preDispatch, runtime, task.id, task.status, task.updatedAt, refreshNonce]);

  if (!isTrae || !canList) return null;

  if (preDispatch) {
    return (
      <Card className="border-dashed bg-muted/20" data-testid="bridge-pre-dispatch">
        <CardHeader className="pb-1.5">
          <CardTitle className="flex items-center gap-2">
            <Monitor className="size-3.5 text-accent-text" aria-hidden="true" />
            TRAE 桌面端桥接
            <Badge variant="outline" className="ml-auto">
              免静默超时
            </Badge>
          </CardTitle>
          <CardDescription>
            该任务将由 TRAE 桌面端桥接执行；批准计划并派发后，引擎会自动创建隔离
            Worktree、签发会话级令牌并在此生成一键复制配置与认领入口。
          </CardDescription>
        </CardHeader>
      </Card>
    );
  }

  const showCopied = (key: string) => {
    setCopiedKey(key);
    window.setTimeout(() => {
      setCopiedKey((current) => (current === key ? null : current));
    }, 1500);
  };

  const copyField = async (key: string, text: string, successMessage: string) => {
    const copied = await copyTextToClipboard(text);
    if (copied) {
      showCopied(key);
      notify('success', successMessage);
    } else {
      notify('error', '复制失败，请手动选择文本复制');
    }
  };

  const handleClaim = async () => {
    setBusy('claim');
    setError(null);
    try {
      const response = await runtime.claimBridgeTask(task.id);
      if (!response?.ok) throw new Error('服务端未确认认领');
      setBridgeTask((previous) =>
        response.task ?? (previous ? { ...previous, status: 'CLAIMED' } : previous),
      );
      notify('success', '已标记 TRAE 桥接任务为执行中');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(`认领失败：${message}`);
      notify('error', `认领失败：${message}`);
    } finally {
      setBusy(null);
    }
  };

  const handleSubmitHandoff = async () => {
    const summary = handoffSummary.trim();
    if (!summary) {
      setHandoffError('请填写交接摘要');
      return;
    }
    setHandoffError(null);
    setBusy('handoff');
    setError(null);
    try {
      const content = handoffContent.trim();
      const response = await runtime.submitBridgeHandoff(task.id, {
        summary,
        ...(content ? { content } : {}),
      });
      if (!response?.ok) throw new Error('服务端未确认交接单');
      setBridgeTask((previous) =>
        response.task ?? (previous ? { ...previous, status: 'SUBMITTED' } : previous),
      );
      setHandoffSummary('');
      setHandoffContent('');
      notify('success', '已提交桥接交接，已进入自动验证与总控验收');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setHandoffError(`提交失败：${message}`);
      notify('error', `提交桥接交接失败：${message}`);
    } finally {
      setBusy(null);
    }
  };

  const refreshButton = (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      className="ml-auto size-6 shrink-0"
      onClick={() => setRefreshNonce((value) => value + 1)}
      disabled={loading}
      aria-label="刷新桥接任务"
      title="刷新桥接任务"
      data-testid="bridge-refresh-button"
    >
      {loading ? (
        <LoaderCircle className="animate-spin" aria-hidden="true" />
      ) : (
        <RefreshCw aria-hidden="true" />
      )}
    </Button>
  );

  if (!bridgeTask) {
    return (
      <Card className="border-border bg-card" data-testid="bridge-loading-card">
        <CardHeader className="pb-1.5">
          <CardTitle className="flex flex-wrap items-center gap-2">
            <Monitor className="size-3.5 text-accent-text" aria-hidden="true" />
            TRAE 桌面端桥接派单
            <Badge variant="outline">免静默超时</Badge>
            {refreshButton}
          </CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-1.5 text-[11px] text-muted-foreground">
          {loading ? (
            <div className="flex items-center gap-1.5" data-testid="bridge-loading-state">
              <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
              正在获取桥接派单…
            </div>
          ) : error ? (
            <div
              className="rounded-md border border-destructive/30 bg-destructive/10 px-2 py-1.5 text-destructive"
              data-testid="bridge-error"
            >
              获取桥接任务失败：{error}
            </div>
          ) : (
            <div data-testid="bridge-empty-state">
              尚未生成桥接派单。请确认任务已批准派发，或点击刷新重试。
            </div>
          )}
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="border-accent/30 bg-card" data-testid="bridge-dispatch-card">
      <CardHeader className="pb-1.5">
        <CardTitle className="flex flex-wrap items-center gap-2">
          <Monitor className="size-3.5 text-accent-text" aria-hidden="true" />
          TRAE 桌面端桥接派单
          <BridgeStatusBadge status={bridgeTask.status} />
          <Badge variant="outline">免静默超时</Badge>
          {refreshButton}
        </CardTitle>
        <CardDescription>
          通过隔离 Worktree、会话级令牌与 TRAE 官方 MCP 设置合规执行；不绕过付费墙，不读取或篡改用户全局
          TRAE 配置。
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        {error && (
          <div
            className="rounded-md border border-destructive/30 bg-destructive/10 px-2 py-1.5 text-[11px] text-destructive"
            data-testid="bridge-error"
          >
            {error}
          </div>
        )}

        <div className="flex flex-col gap-1 rounded-md border border-border bg-muted/30 px-2 py-1.5 text-[11px]">
          <div className="flex items-start gap-1.5">
            <FolderGit2 className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="w-20 shrink-0 text-muted-foreground">隔离 Worktree</span>
            <span
              className="min-w-0 flex-1 font-mono break-all text-foreground"
              data-testid="bridge-worktree-path"
            >
              {bridgeTask.worktreePath}
            </span>
          </div>
          <div className="flex items-start gap-1.5">
            <GitBranch className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="w-20 shrink-0 text-muted-foreground">任务分支</span>
            <span
              className="min-w-0 flex-1 font-mono break-all text-foreground"
              data-testid="bridge-branch-name"
            >
              {bridgeTask.branchName}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() =>
                void copyField('worktree', bridgeTask.worktreePath, '已复制隔离 Worktree 路径')
              }
              data-testid="bridge-copy-worktree"
            >
              {copiedKey === 'worktree' ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
              复制路径
            </Button>
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => openTerminal({ scope: 'worktree', taskId: task.id })}
              data-testid="bridge-open-terminal"
            >
              <Terminal aria-hidden="true" />
              打开终端
            </Button>
          </div>
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() =>
                void copyField('prompt', bridgeTask.promptText, '已复制 TRAE 派单指令')
              }
              data-testid="bridge-copy-prompt"
            >
              {copiedKey === 'prompt' ? (
                <Check aria-hidden="true" />
              ) : (
                <ClipboardCopy aria-hidden="true" />
              )}
              复制派单指令
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => setPromptExpanded((value) => !value)}
              aria-expanded={promptExpanded}
              data-testid="bridge-toggle-prompt"
            >
              {promptExpanded ? (
                <ChevronDown aria-hidden="true" />
              ) : (
                <ChevronRight aria-hidden="true" />
              )}
              {promptExpanded ? '收起指令全文' : '展开指令全文'}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() =>
                void copyField('mcp', bridgeTask.bridgeConfigJson, '已复制 TRAE MCP 配置')
              }
              data-testid="bridge-copy-mcp-config"
            >
              {copiedKey === 'mcp' ? <Check aria-hidden="true" /> : <KeyRound aria-hidden="true" />}
              复制 TRAE MCP 配置
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-muted-foreground">
            <span>会话令牌提示</span>
            <span
              className="rounded-sm border border-border bg-muted px-1 py-0.5 font-mono text-[10px] text-foreground"
              data-testid="bridge-token-hint"
            >
              {bridgeTask.mcpTokenHint || '—'}
            </span>
            <span>仅脱敏展示，完整令牌只写入 TRAE 官方 MCP 设置的环境变量</span>
          </div>
          {promptExpanded && (
            <pre
              className="max-h-48 overflow-y-auto sb-scroll rounded-md border border-border bg-muted/40 p-2 font-mono text-[10px] leading-relaxed break-all whitespace-pre-wrap text-foreground"
              data-testid="bridge-prompt-preview"
            >
              {bridgeTask.promptText}
            </pre>
          )}
          <div className="flex flex-col gap-1">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="self-start"
              onClick={() => setMcpExpanded((value) => !value)}
              aria-expanded={mcpExpanded}
              data-testid="bridge-toggle-mcp-preview"
            >
              {mcpExpanded ? (
                <ChevronDown aria-hidden="true" />
              ) : (
                <ChevronRight aria-hidden="true" />
              )}
              {mcpExpanded
                ? '收起 MCP 配置 JSON 预览'
                : '展开 MCP 配置 JSON 预览（默认折叠防肩窥）'}
            </Button>
            {mcpExpanded && (
              <pre
                className="max-h-48 overflow-y-auto sb-scroll rounded-md border border-border bg-muted/40 p-2 font-mono text-[10px] leading-relaxed break-all whitespace-pre-wrap text-foreground"
                data-testid="bridge-mcp-preview"
              >
                {bridgeTask.bridgeConfigJson}
              </pre>
            )}
          </div>
        </div>

        {task.status === 'RUNNING' && bridgeTask.status === 'AWAITING_CLAIM' && (
          <Button
            type="button"
            size="sm"
            className="self-start"
            onClick={() => void handleClaim()}
            disabled={busy !== null}
            data-testid="bridge-claim-button"
          >
            {busy === 'claim' ? (
              <LoaderCircle className="animate-spin" aria-hidden="true" />
            ) : (
              <Cable aria-hidden="true" />
            )}
            标记已认领
          </Button>
        )}

        {task.status === 'RUNNING' &&
          (bridgeTask.status === 'AWAITING_CLAIM' || bridgeTask.status === 'CLAIMED') && (
            <form
              className="flex flex-col gap-1.5 rounded-md border border-border bg-muted/20 p-2"
              onSubmit={(event) => {
                event.preventDefault();
                void handleSubmitHandoff();
              }}
              data-testid="bridge-handoff-form"
            >
              <div className="flex flex-col gap-1">
                <Label htmlFor={`bridge-handoff-summary-${task.id}`}>交接摘要（必填）</Label>
                <Input
                  id={`bridge-handoff-summary-${task.id}`}
                  value={handoffSummary}
                  onChange={(event) => setHandoffSummary(event.target.value)}
                  placeholder="例如：已在 TRAE 完成需求实现并本地 commit"
                  data-testid="bridge-handoff-summary"
                />
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor={`bridge-handoff-content-${task.id}`}>变更与验证说明（可选）</Label>
                <Textarea
                  id={`bridge-handoff-content-${task.id}`}
                  value={handoffContent}
                  onChange={(event) => setHandoffContent(event.target.value)}
                  rows={3}
                  placeholder="简述改动文件、验证命令与结果"
                  data-testid="bridge-handoff-content"
                />
              </div>
              {handoffError && (
                <div className="text-[10px] text-destructive" data-testid="bridge-handoff-error">
                  {handoffError}
                </div>
              )}
              <Button
                type="submit"
                size="sm"
                className="self-start"
                disabled={busy !== null}
                data-testid="bridge-handoff-submit"
              >
                {busy === 'handoff' ? (
                  <LoaderCircle className="animate-spin" aria-hidden="true" />
                ) : (
                  <Send aria-hidden="true" />
                )}
                提交交接并触发自动验收
              </Button>
            </form>
          )}

        {bridgeTask.status === 'SUBMITTED' && (
          <div
            className="flex items-start gap-1.5 rounded-md border border-success/30 bg-success/10 px-2 py-1.5 text-[11px] text-success"
            data-testid="bridge-submitted-banner"
          >
            <ShieldCheck className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            TRAE 桥接交接已提交，Switchboard 正在或已完成自动验证、总控验收与合入。
          </div>
        )}
        {bridgeTask.status === 'CLOSED' && (
          <div
            className="flex items-start gap-1.5 rounded-md border border-border bg-muted/40 px-2 py-1.5 text-[11px] text-muted-foreground"
            data-testid="bridge-closed-banner"
          >
            <Unplug className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            该桥接会话已关闭，临时令牌已吊销
          </div>
        )}
      </CardContent>
    </Card>
  );
}
