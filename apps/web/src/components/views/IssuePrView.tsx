import * as React from 'react';
import type {
  ExternalIssue,
  IntegrationStatus,
  MergeLocalStrategy,
  PrStatus,
  RunPrSnapshot,
  RunStatus,
} from '@switchboard/contracts';
import {
  ArrowRight,
  CheckCircle2,
  Circle,
  CircleAlert,
  CircleDashed,
  CircleX,
  Clock,
  ExternalLink,
  GitBranch,
  GitMerge,
  GitPullRequest,
  KeyRound,
  Link2,
  ListPlus,
  ListTree,
  LoaderCircle,
  MessageSquare,
  Plus,
  RefreshCw,
  Search,
  Send,
  Settings2,
  ShieldCheck,
  TriangleAlert,
  UserRound,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import {
  MERGE_STRATEGY_LABELS,
  PR_STATUS_LABELS,
  RUN_STATUS_LABELS,
  prStatusTone,
  runStatusTone,
} from '@/lib/labels';
import { useWorkspace } from '@/state/workspace';
import { cn } from '@/lib/utils';

type IssueSource = 'github' | 'linear';
type BadgeVariant = 'default' | 'secondary' | 'outline' | 'accent' | 'success' | 'destructive';

const CHECK_STATUS_LABELS: Record<string, string> = {
  PASSING: '通过',
  FAILING: '失败',
  PENDING: '进行中',
  NEUTRAL: '中性',
};

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function toneToBadgeVariant(tone: 'success' | 'danger' | 'accent' | 'muted'): BadgeVariant {
  if (tone === 'success') return 'success';
  if (tone === 'danger') return 'destructive';
  if (tone === 'accent') return 'accent';
  return 'outline';
}

function runBadgeVariant(status: RunStatus): BadgeVariant {
  return toneToBadgeVariant(runStatusTone(status));
}

function checkBadgeVariant(status: string): BadgeVariant {
  if (status === 'PASSING') return 'success';
  if (status === 'FAILING') return 'destructive';
  if (status === 'PENDING') return 'accent';
  return 'outline';
}

function checkIcon(status: string) {
  if (status === 'PASSING') return <CheckCircle2 className="size-3.5 shrink-0 text-success" aria-hidden="true" />;
  if (status === 'FAILING') return <CircleX className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />;
  if (status === 'PENDING') return <CircleDashed className="size-3.5 shrink-0 text-accent-text" aria-hidden="true" />;
  return <Circle className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />;
}

function issueStateVariant(state: string): BadgeVariant {
  const normalized = state.toUpperCase();
  if (normalized === 'OPEN' || normalized === 'TODO' || normalized === 'IN PROGRESS' || normalized === 'IN_PROGRESS') {
    return 'accent';
  }
  if (normalized === 'CLOSED' || normalized === 'DONE' || normalized === 'CANCELLED') {
    return 'secondary';
  }
  return 'outline';
}

function mergeErrorText(message: string): string {
  if (/ACTIVE_TASKS_RUNNING|活跃/iu.test(message)) {
    return `存在活跃执行任务，暂不能本地合并：${message}`;
  }
  if (/MAIN_WORKTREE_DIRTY|未提交/iu.test(message)) {
    return `主工作区存在未提交变更，请先清理后重试：${message}`;
  }
  if (/BASE_SYNC_CONFLICT|冲突/iu.test(message)) {
    return `合并存在冲突，已安全回滚且分支零污染：${message}`;
  }
  return `本地合并失败：${message}`;
}

export function IssuePrView() {
  const {
    runtime,
    state,
    selectedProjectId,
    selectedRunId,
    setSelectedRunId,
    setView,
    notify,
    sendCommand,
  } = useWorkspace();
  const project = selectedProjectId ? state.snapshot.projects[selectedProjectId] : undefined;
  const run = selectedRunId ? state.snapshot.runs[selectedRunId] : undefined;

  // 顶部集成概览
  const [integrationStatus, setIntegrationStatus] = React.useState<IntegrationStatus | null>(null);
  const [statusLoading, setStatusLoading] = React.useState(false);
  const [statusError, setStatusError] = React.useState<string | null>(null);

  const loadIntegrationStatus = React.useCallback(async () => {
    if (typeof runtime.getIntegrationStatus !== 'function') return;
    setStatusLoading(true);
    setStatusError(null);
    try {
      const response = await runtime.getIntegrationStatus();
      setIntegrationStatus(response.status ?? null);
    } catch (err) {
      setStatusError(errorText(err));
    } finally {
      setStatusLoading(false);
    }
  }, [runtime]);

  React.useEffect(() => {
    void loadIntegrationStatus();
  }, [loadIntegrationStatus]);

  // 左栏：外部 Issue 浏览器
  const [source, setSource] = React.useState<IssueSource>('github');
  const [query, setQuery] = React.useState('');
  const [githubState, setGithubState] = React.useState<'open' | 'closed' | 'all'>('open');
  const [linearTeamId, setLinearTeamId] = React.useState(project?.linearTeamId ?? '');
  const [issues, setIssues] = React.useState<ExternalIssue[]>([]);
  const [issuesLoading, setIssuesLoading] = React.useState(false);
  const [issuesError, setIssuesError] = React.useState<string | null>(null);
  const [issuesLoaded, setIssuesLoaded] = React.useState(false);
  const [importingKey, setImportingKey] = React.useState<string | null>(null);

  React.useEffect(() => {
    setLinearTeamId(project?.linearTeamId ?? '');
  }, [project?.id, project?.linearTeamId]);

  const runSearch = React.useCallback(async () => {
    if (!project) return;
    setIssuesLoading(true);
    setIssuesError(null);
    try {
      if (source === 'github') {
        if (typeof runtime.listGitHubIssues !== 'function') {
          setIssues([]);
          setIssuesLoaded(true);
          return;
        }
        const q = query.trim();
        const response = await runtime.listGitHubIssues(project.id, {
          state: githubState,
          ...(q ? { q } : {}),
        });
        setIssues(response.issues ?? []);
      } else {
        if (typeof runtime.listLinearIssues !== 'function') {
          setIssues([]);
          setIssuesLoaded(true);
          return;
        }
        const q = query.trim();
        const isIdentifier = /^[A-Za-z]+-\d+$/u.test(q);
        const teamId = linearTeamId.trim();
        const response = await runtime.listLinearIssues(project.id, {
          ...(isIdentifier ? { identifier: q } : q ? { q } : {}),
          ...(teamId ? { teamId } : {}),
        });
        setIssues(response.issues ?? []);
      }
      setIssuesLoaded(true);
    } catch (err) {
      setIssues([]);
      setIssuesError(errorText(err));
      setIssuesLoaded(true);
    } finally {
      setIssuesLoading(false);
    }
  }, [runtime, project, source, query, githubState, linearTeamId]);

  // 进入视图 / 切换来源或项目时自动拉取一次，查询按钮用于手动刷新过滤
  const projectId = project?.id ?? null;
  React.useEffect(() => {
    if (!projectId) {
      setIssues([]);
      setIssuesLoaded(false);
      return;
    }
    void runSearch();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, source]);

  const handleImportNewRun = async (issue: ExternalIssue) => {
    if (!project) return;
    setImportingKey(`new:${issue.identifier}`);
    try {
      const response = await runtime.importIssue(project.id, {
        source: issue.source,
        issue,
        mode: 'new_run',
      });
      if (response.mode === 'new_run' && response.run) {
        setSelectedRunId(response.run.id);
        notify('success', `已从 ${issue.identifier} 新建独立 Run：${response.run.title}`);
      }
    } catch (err) {
      notify('error', `新建 Run 失败：${errorText(err)}`);
    } finally {
      setImportingKey(null);
    }
  };

  const handleImportAddTask = async (issue: ExternalIssue) => {
    if (!project || !run) return;
    setImportingKey(`add:${issue.identifier}`);
    try {
      const response = await runtime.importIssue(project.id, {
        source: issue.source,
        issue,
        mode: 'add_task',
        runId: run.id,
      });
      if (response.mode === 'add_task' && response.task) {
        notify('success', `已将 ${issue.identifier} 追加至当前 Run：${response.task.title}`);
      }
    } catch (err) {
      notify('error', `追加任务卡失败：${errorText(err)}`);
    } finally {
      setImportingKey(null);
    }
  };

  // 右栏：PR 交付与 CI 状态
  const [prSnapshot, setPrSnapshot] = React.useState<RunPrSnapshot | null>(null);
  const [prTitle, setPrTitle] = React.useState(run?.title ?? '');
  const [prDraft, setPrDraft] = React.useState(false);
  const [writebackLinear, setWritebackLinear] = React.useState(project?.autoWritebackLinear ?? false);
  const [prBusy, setPrBusy] = React.useState(false);
  const [prError, setPrError] = React.useState<string | null>(null);
  const [refreshingStatus, setRefreshingStatus] = React.useState(false);
  const [writebackBusy, setWritebackBusy] = React.useState(false);
  const [confirmComplete, setConfirmComplete] = React.useState(false);
  const [completing, setCompleting] = React.useState(false);

  // 合并区状态
  const [mergeStrategy, setMergeStrategy] = React.useState<MergeLocalStrategy>('merge');
  const [mergeCompleteRun, setMergeCompleteRun] = React.useState(true);
  const [showMergeConfirm, setShowMergeConfirm] = React.useState(false);
  const [mergeBusy, setMergeBusy] = React.useState(false);
  const [mergeResult, setMergeResult] = React.useState<string | null>(null);
  const [mergeError, setMergeError] = React.useState<string | null>(null);

  const runId = run?.id ?? null;
  React.useEffect(() => {
    setPrTitle(run?.title ?? '');
    setPrError(null);
    setConfirmComplete(false);
    setShowMergeConfirm(false);
    setMergeResult(null);
    setMergeError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runId, run?.title]);

  React.useEffect(() => {
    setWritebackLinear(project?.autoWritebackLinear ?? false);
  }, [project?.id, project?.autoWritebackLinear]);

  const runPrNumber = run?.prNumber ?? null;
  const loadPrStatus = React.useCallback(
    async (refresh: boolean) => {
      if (!runId || !runPrNumber || typeof runtime.getRunPrStatus !== 'function') return;
      try {
        const response = await runtime.getRunPrStatus(runId, { refresh });
        if (response.pr) setPrSnapshot(response.pr);
      } catch (err) {
        if (refresh) notify('error', `刷新 CI 状态失败：${errorText(err)}`);
      }
    },
    [runtime, runId, runPrNumber, notify],
  );

  React.useEffect(() => {
    if (!runPrNumber) {
      setPrSnapshot(null);
      return;
    }
    void loadPrStatus(false);
  }, [runPrNumber, loadPrStatus]);

  const canSubmitPr = Boolean(
    run && (run.status === 'READY_FOR_FINAL_REVIEW' || run.status === 'PR_OPEN'),
  );
  const canLocalMerge = Boolean(
    run && (run.status === 'READY_FOR_FINAL_REVIEW' || run.status === 'PR_OPEN'),
  );
  const activePrStatus: PrStatus | undefined = prSnapshot?.prStatus ?? run?.prStatus;
  const checks = prSnapshot?.checks ?? [];
  const prLink = run?.prUrl ?? prSnapshot?.prUrl;

  const submitPr = async () => {
    if (!run || !canSubmitPr) return;
    setPrBusy(true);
    setPrError(null);
    try {
      const response = await runtime.openRunPr(run.id, {
        title: prTitle.trim() || run.title,
        draft: prDraft,
        writebackLinear,
      });
      if (response.snapshot) setPrSnapshot(response.snapshot);
      notify(
        'success',
        response.action === 'created'
          ? `已推送并创建 PR #${response.prNumber}`
          : `已推送并更新 PR #${response.prNumber}`,
      );
    } catch (err) {
      const message = errorText(err);
      setPrError(message);
      notify('error', `提交 PR 失败：${message}`);
    } finally {
      setPrBusy(false);
    }
  };

  const refreshPrStatus = async () => {
    if (!run) return;
    setRefreshingStatus(true);
    try {
      const response = await runtime.getRunPrStatus(run.id, { refresh: true });
      if (response.pr) setPrSnapshot(response.pr);
      notify('success', '已刷新 PR CI 状态');
    } catch (err) {
      notify('error', `刷新 CI 状态失败：${errorText(err)}`);
    } finally {
      setRefreshingStatus(false);
    }
  };

  const writebackLinearNow = async () => {
    if (!run) return;
    setWritebackBusy(true);
    try {
      await runtime.writebackRunLinear(run.id);
      notify('success', '已回写 Linear 进度');
    } catch (err) {
      notify('error', `回写 Linear 失败：${errorText(err)}`);
    } finally {
      setWritebackBusy(false);
    }
  };

  const completeRunNow = async () => {
    if (!run) return;
    setCompleting(true);
    try {
      const result = await sendCommand(
        { type: 'run.complete', payload: { runId: run.id, reason: '人工确认手动结案' } },
        { successMessage: '已手动结案并清理 Worktree' },
      );
      if (result.ok) setConfirmComplete(false);
    } finally {
      setCompleting(false);
    }
  };

  const confirmLocalMerge = async () => {
    if (!run) return;
    setMergeBusy(true);
    setMergeError(null);
    setMergeResult(null);
    try {
      const response = await runtime.mergeRunLocal(run.id, {
        strategy: mergeStrategy,
        completeRun: mergeCompleteRun,
      });
      setMergeResult(
        `已以「${MERGE_STRATEGY_LABELS[response.strategy]}」合并至基准分支，提交 ${response.commitSha.slice(0, 10)}`,
      );
      setShowMergeConfirm(false);
      notify('success', '本地终审合并完成');
    } catch (err) {
      const message = errorText(err);
      setMergeError(mergeErrorText(message));
      notify('error', '本地终审合并失败');
    } finally {
      setMergeBusy(false);
    }
  };

  const gh = integrationStatus?.github;
  const linear = integrationStatus?.linear;
  const addTaskDisabled = !run || run.status === 'DONE' || run.status === 'MERGED';

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="issue-pr-view">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border bg-card px-3">
        <GitPullRequest className="size-3.5 shrink-0 text-accent-text" aria-hidden="true" />
        <span className="shrink-0 text-xs font-semibold text-foreground">Issue & PR</span>
        <span className="min-w-0 truncate text-[11px] text-muted-foreground">
          浏览 GitHub / Linear 外部 Issue 一键导入，并对当前 Run 发起终审 PR、跟踪 CI 与本地合并
        </span>
      </div>

      <div
        className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border bg-muted/20 px-3 py-1.5 text-[11px]"
        data-testid="integration-overview-bar"
      >
        <span className="inline-flex items-center gap-1.5" data-testid="overview-github-status">
          <GitBranch className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="text-muted-foreground">GitHub gh：</span>
          {gh?.available && gh.authenticated ? (
            <Badge variant="success">已登录 {gh.account ?? ''}</Badge>
          ) : gh?.available ? (
            <Badge variant="destructive">未登录</Badge>
          ) : gh ? (
            <Badge variant="outline">未安装或不可用</Badge>
          ) : (
            <Badge variant="outline">{statusLoading ? '检测中…' : '未探测'}</Badge>
          )}
        </span>

        <span className="inline-flex items-center gap-1.5" data-testid="overview-linear-status">
          <KeyRound className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="text-muted-foreground">Linear：</span>
          {linear ? (
            linear.configured ? (
              <Badge variant="success">
                已加密配置 {linear.maskedKeyHint ? `（${linear.maskedKeyHint}）` : ''}
              </Badge>
            ) : (
              <Badge variant="outline">未配置</Badge>
            )
          ) : (
            <Badge variant="outline">{statusLoading ? '检测中…' : '未探测'}</Badge>
          )}
        </span>

        <span className="inline-flex items-center gap-1.5">
          <Link2 className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="text-muted-foreground">项目绑定：</span>
          <span className="font-mono text-foreground" data-testid="overview-github-repo">
            {project?.githubRepo ?? '未绑定 githubRepo'}
          </span>
          <span className="text-muted-foreground">/</span>
          <span className="font-mono text-foreground" data-testid="overview-linear-team">
            {project?.linearTeamId ?? '未绑定 linearTeamId'}
          </span>
        </span>

        {statusError && (
          <span className="text-destructive" data-testid="overview-status-error">
            状态获取失败：{statusError}
          </span>
        )}

        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          <Button
            size="xs"
            variant="outline"
            onClick={() => setView('settings')}
            data-testid="overview-open-settings"
          >
            <Settings2 aria-hidden="true" />
            配置凭据与绑定
          </Button>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => void loadIntegrationStatus()}
            disabled={statusLoading}
            data-testid="overview-refresh"
            aria-label="刷新集成状态"
            title="刷新集成状态"
          >
            {statusLoading ? (
              <LoaderCircle className="animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCw aria-hidden="true" />
            )}
            刷新
          </Button>
        </span>
      </div>

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-hidden p-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
        <section
          className="flex min-h-0 min-w-0 flex-col overflow-hidden rounded-lg border border-border bg-card"
          data-testid="issue-browser-panel"
        >
          <div className="flex shrink-0 flex-col gap-2 border-b border-border p-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <ToggleGroup
                type="single"
                value={source}
                onValueChange={(value) => {
                  if (value === 'github' || value === 'linear') setSource(value);
                }}
                aria-label="外部 Issue 来源"
                data-testid="issue-source-toggle"
              >
                <ToggleGroupItem value="github" data-testid="issue-source-github">
                  <GitBranch aria-hidden="true" />
                  GitHub Issues
                </ToggleGroupItem>
                <ToggleGroupItem value="linear" data-testid="issue-source-linear">
                  <ListTree aria-hidden="true" />
                  Linear Issues
                </ToggleGroupItem>
              </ToggleGroup>
              <span className="text-[10px] text-muted-foreground">
                {project ? `项目：${project.name}` : '尚未选择项目'}
              </span>
            </div>

            <form
              className="flex flex-wrap items-center gap-1.5"
              onSubmit={(event) => {
                event.preventDefault();
                void runSearch();
              }}
            >
              <Input
                data-testid="issue-search-input"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={source === 'github' ? '关键词或 #77' : '关键词或 ENG-142'}
                className="h-7 min-w-36 flex-1 text-[11px]"
                aria-label="搜索外部 Issue"
              />
              {source === 'github' ? (
                <Select
                  aria-label="GitHub Issue 状态筛选"
                  data-testid="issue-state-filter"
                  value={githubState}
                  onChange={(event) =>
                    setGithubState(event.target.value as 'open' | 'closed' | 'all')
                  }
                  className="w-24"
                >
                  <option value="open">开启中</option>
                  <option value="closed">已关闭</option>
                  <option value="all">全部</option>
                </Select>
              ) : (
                <Input
                  data-testid="issue-team-input"
                  value={linearTeamId}
                  onChange={(event) => setLinearTeamId(event.target.value)}
                  placeholder="Team ID（可选）"
                  aria-label="Linear Team ID"
                  className="h-7 w-28 font-mono text-[11px]"
                />
              )}
              <Button
                type="submit"
                size="sm"
                data-testid="issue-search-button"
                disabled={issuesLoading || !project}
              >
                {issuesLoading ? (
                  <LoaderCircle className="animate-spin" aria-hidden="true" />
                ) : (
                  <Search aria-hidden="true" />
                )}
                查询
              </Button>
            </form>
          </div>

          <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto sb-scroll p-2.5">
            {!project ? (
              <Empty className="h-full">
                <EmptyHeader>
                  <EmptyMedia>
                    <GitPullRequest aria-hidden="true" />
                  </EmptyMedia>
                  <EmptyTitle>尚未选择项目</EmptyTitle>
                  <EmptyDescription>选择项目后可浏览并导入外部 Issue。</EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : issuesError ? (
              <div
                className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive"
                data-testid="issue-list-error"
              >
                查询失败：{issuesError}
              </div>
            ) : issuesLoading && issues.length === 0 ? (
              <div className="flex items-center gap-2 py-4 text-[11px] text-muted-foreground">
                <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                正在查询 {source === 'github' ? 'GitHub' : 'Linear'} Issue…
              </div>
            ) : issues.length === 0 ? (
              <div
                className="rounded-md border border-border bg-muted/20 px-2.5 py-3 text-[11px] text-muted-foreground"
                data-testid="issue-list-empty"
              >
                {issuesLoaded
                  ? `未查询到 ${source === 'github' ? 'GitHub' : 'Linear'} Issue，可调整关键字后点击「查询」。`
                  : '点击「查询」拉取外部 Issue 列表。'}
              </div>
            ) : (
              issues.map((issue) => {
                const subIssueCount = issue.subIssues?.length ?? 0;
                const commentCount = issue.comments?.length ?? 0;
                const newRunBusy = importingKey === `new:${issue.identifier}`;
                const addTaskBusy = importingKey === `add:${issue.identifier}`;
                return (
                  <article
                    key={`${issue.source}-${issue.identifier}`}
                    data-testid={`issue-card-${issue.identifier}`}
                    className="flex flex-col gap-1.5 rounded-md border border-border bg-background/60 p-2.5"
                  >
                    <div className="flex items-start gap-2">
                      <Badge variant="accent" className="font-mono tabular-nums">
                        {issue.identifier}
                      </Badge>
                      <span className="min-w-0 flex-1 text-xs font-medium break-words text-foreground">
                        {issue.title}
                      </span>
                      {issue.url && (
                        <a
                          href={issue.url}
                          target="_blank"
                          rel="noreferrer"
                          data-testid={`issue-link-${issue.identifier}`}
                          aria-label={`在新窗口打开 ${issue.identifier}`}
                          title="打开外部 Issue 链接"
                          className="shrink-0 rounded-sm p-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <ExternalLink className="size-3.5" aria-hidden="true" />
                        </a>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-muted-foreground">
                      <Badge variant={issueStateVariant(issue.state)}>{issue.state}</Badge>
                      {issue.teamKey && (
                        <Badge variant="outline" className="font-mono">
                          {issue.teamKey}
                        </Badge>
                      )}
                      {issue.labels.map((label) => (
                        <Badge key={label} variant="outline">
                          {label}
                        </Badge>
                      ))}
                      {issue.assignee && (
                        <span className="inline-flex items-center gap-1">
                          <UserRound className="size-3" aria-hidden="true" />
                          {issue.assignee}
                        </span>
                      )}
                      {subIssueCount > 0 && (
                        <span className="inline-flex items-center gap-1">
                          <ListTree className="size-3" aria-hidden="true" />
                          子问题
                          <span className="font-mono tabular-nums">{subIssueCount}</span>
                        </span>
                      )}
                      {commentCount > 0 && (
                        <span className="inline-flex items-center gap-1">
                          <MessageSquare className="size-3" aria-hidden="true" />
                          评论
                          <span className="font-mono tabular-nums">{commentCount}</span>
                        </span>
                      )}
                    </div>

                    {issue.body.trim() && (
                      <p className="line-clamp-2 text-[11px] break-words text-muted-foreground">
                        {issue.body.trim()}
                      </p>
                    )}

                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        size="xs"
                        data-testid={`issue-import-new-run-${issue.identifier}`}
                        disabled={importingKey !== null}
                        onClick={() => void handleImportNewRun(issue)}
                      >
                        {newRunBusy ? (
                          <LoaderCircle className="animate-spin" aria-hidden="true" />
                        ) : (
                          <Plus aria-hidden="true" />
                        )}
                        新建独立 Run
                      </Button>
                      <Button
                        size="xs"
                        variant="outline"
                        data-testid={`issue-import-add-task-${issue.identifier}`}
                        disabled={addTaskDisabled || importingKey !== null}
                        onClick={() => void handleImportAddTask(issue)}
                        title={
                          addTaskDisabled
                            ? '需要先选中一个未结案的 Run 才能追加任务卡'
                            : '将当前 Issue 作为任务卡追加到选中的 Run'
                        }
                      >
                        {addTaskBusy ? (
                          <LoaderCircle className="animate-spin" aria-hidden="true" />
                        ) : (
                          <ListPlus aria-hidden="true" />
                        )}
                        追加至当前 Run
                      </Button>
                    </div>
                  </article>
                );
              })
            )}
          </div>
        </section>

        <section
          className="flex min-h-0 min-w-0 flex-col overflow-hidden rounded-lg border border-border bg-card"
          data-testid="pr-delivery-panel"
        >
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto sb-scroll p-2.5">
            {!run ? (
              <Empty className="h-full">
                <EmptyHeader>
                  <EmptyMedia>
                    <GitPullRequest aria-hidden="true" />
                  </EmptyMedia>
                  <EmptyTitle>尚未选择 Run</EmptyTitle>
                  <EmptyDescription>
                    在顶部选择 Run，或从左侧导入 Issue 新建独立 Run 后发起终审交付。
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <>
                <header className="flex flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold break-words text-foreground">
                      {run.title}
                    </span>
                    <Badge
                      variant={runBadgeVariant(run.status)}
                      data-testid="pr-run-status-badge"
                    >
                      {RUN_STATUS_LABELS[run.status]}
                    </Badge>
                    {run.sourceIssueRef && (
                      <Badge variant="outline" className="font-mono">
                        来源 {run.sourceIssueRef.identifier}
                      </Badge>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-muted-foreground">
                    <GitBranch className="size-3 shrink-0" aria-hidden="true" />
                    <span>{run.baseBranch}</span>
                    <ArrowRight className="size-3 shrink-0" aria-hidden="true" />
                    <span>{run.integrationBranch ?? '单任务分支'}</span>
                    {run.sourceIssueRef?.url && (
                      <a
                        href={run.sourceIssueRef.url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 text-accent-text underline underline-offset-2 hover:opacity-80"
                      >
                        查看来源 Issue
                        <ExternalLink className="size-3" aria-hidden="true" />
                      </a>
                    )}
                  </div>
                </header>

                <section
                  className="flex flex-col gap-2 rounded-md border border-border bg-background/50 p-2.5"
                  data-testid="pr-action-section"
                >
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                    <GitPullRequest className="size-3.5 text-accent-text" aria-hidden="true" />
                    一键创建 / 更新 GitHub PR
                  </div>
                  <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
                    PR 标题
                    <Input
                      data-testid="pr-title-input"
                      value={prTitle}
                      onChange={(event) => setPrTitle(event.target.value)}
                      placeholder="PR 标题（默认回填 Run 标题）"
                      className="h-7 text-[11px]"
                    />
                  </label>
                  <div className="flex flex-wrap items-center gap-3 text-[11px] text-foreground">
                    <label className="inline-flex items-center gap-1.5">
                      <input
                        type="checkbox"
                        data-testid="pr-draft-checkbox"
                        checked={prDraft}
                        onChange={(event) => setPrDraft(event.target.checked)}
                        className="size-3.5 accent-primary"
                      />
                      草稿 PR
                    </label>
                    <label className="inline-flex items-center gap-1.5">
                      <input
                        type="checkbox"
                        data-testid="pr-writeback-linear-checkbox"
                        checked={writebackLinear}
                        onChange={(event) => setWritebackLinear(event.target.checked)}
                        className="size-3.5 accent-primary"
                      />
                      自动回写 Linear
                    </label>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      data-testid="pr-submit-button"
                      disabled={!canSubmitPr || prBusy}
                      onClick={() => void submitPr()}
                    >
                      {prBusy ? (
                        <LoaderCircle className="animate-spin" aria-hidden="true" />
                      ) : (
                        <Send aria-hidden="true" />
                      )}
                      {run.status === 'PR_OPEN' ? '推送并更新 PR' : '推送并创建 PR'}
                    </Button>
                    {!canSubmitPr && (
                      <span
                        className="text-[11px] text-muted-foreground"
                        data-testid="pr-submit-hint"
                      >
                        需等待本 Run 全部任务卡集成进入终审就绪后发起
                      </span>
                    )}
                  </div>
                  {prError && (
                    <div
                      className="rounded-md border border-destructive/30 bg-destructive/10 px-2 py-1.5 text-[11px] break-words text-destructive"
                      data-testid="pr-action-error"
                    >
                      提交 PR 失败：{prError}
                    </div>
                  )}
                </section>

                {run.prNumber && (
                  <section
                    className="flex flex-col gap-2 rounded-md border border-border bg-background/50 p-2.5"
                    data-testid="pr-status-section"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                        <Clock className="size-3.5 text-accent-text" aria-hidden="true" />
                        PR_OPEN 实时 CI 检查与迭代状态
                      </span>
                      <a
                        href={prLink ?? '#'}
                        target="_blank"
                        rel="noreferrer"
                        data-testid="pr-external-link"
                        className="inline-flex items-center gap-1 font-mono text-[11px] tabular-nums text-accent-text underline underline-offset-2 hover:opacity-80"
                      >
                        PR #{run.prNumber}
                        <ExternalLink className="size-3" aria-hidden="true" />
                      </a>
                      <Badge
                        variant={activePrStatus ? toneToBadgeVariant(prStatusTone(activePrStatus)) : 'outline'}
                        data-testid="pr-status-badge"
                      >
                        {activePrStatus ? PR_STATUS_LABELS[activePrStatus] : '已开 PR'}
                      </Badge>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        size="xs"
                        variant="outline"
                        data-testid="pr-refresh-status-button"
                        disabled={refreshingStatus}
                        onClick={() => void refreshPrStatus()}
                      >
                        {refreshingStatus ? (
                          <LoaderCircle className="animate-spin" aria-hidden="true" />
                        ) : (
                          <RefreshCw aria-hidden="true" />
                        )}
                        刷新 CI 状态
                      </Button>
                      <Button
                        size="xs"
                        variant="outline"
                        data-testid="pr-linear-writeback-button"
                        disabled={writebackBusy}
                        onClick={() => void writebackLinearNow()}
                      >
                        {writebackBusy ? (
                          <LoaderCircle className="animate-spin" aria-hidden="true" />
                        ) : (
                          <Link2 aria-hidden="true" />
                        )}
                        回写 Linear
                      </Button>
                      {!confirmComplete ? (
                        <Button
                          size="xs"
                          variant="outline"
                          data-testid="pr-complete-run-button"
                          disabled={completing}
                          onClick={() => setConfirmComplete(true)}
                        >
                          <ShieldCheck aria-hidden="true" />
                          手动结案
                        </Button>
                      ) : (
                        <span
                          className="inline-flex flex-wrap items-center gap-1.5"
                          data-testid="pr-complete-confirm"
                        >
                          <span className="text-[11px] text-muted-foreground">
                            确认手动结案并清理 Worktree？
                          </span>
                          <Button
                            size="xs"
                            variant="destructive"
                            data-testid="pr-complete-confirm-button"
                            disabled={completing}
                            onClick={() => void completeRunNow()}
                          >
                            {completing ? (
                              <LoaderCircle className="animate-spin" aria-hidden="true" />
                            ) : (
                              <CheckCircle2 aria-hidden="true" />
                            )}
                            确认结案
                          </Button>
                          <Button
                            size="xs"
                            variant="ghost"
                            disabled={completing}
                            onClick={() => setConfirmComplete(false)}
                          >
                            取消
                          </Button>
                        </span>
                      )}
                    </div>

                    {activePrStatus === 'CHECKS_FAILING' && (
                      <div
                        className="flex items-start gap-1.5 rounded-md border border-destructive/30 bg-destructive/10 px-2 py-1.5 text-[11px] text-foreground"
                        data-testid="pr-checks-failing-guide"
                      >
                        <TriangleAlert
                          className="mt-0.5 size-3.5 shrink-0 text-destructive"
                          aria-hidden="true"
                        />
                        <span>
                          CI 检查未通过：可返回「多屏舰队」对任务 Diff 逐行批注打回，或在本页把修补 Issue 追加为当前 Run 的修补卡；修完后再次点击「推送并更新 PR」。
                        </span>
                      </div>
                    )}

                    <div className="flex flex-col gap-1" data-testid="pr-checks-list">
                      <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                        CI 检查项
                        <span className="font-mono tabular-nums text-foreground">
                          {checks.length}
                        </span>
                      </div>
                      {checks.length === 0 ? (
                        <div className="text-[11px] text-muted-foreground">
                          暂无 CI 检查项，可点击「刷新 CI 状态」获取最新结果。
                        </div>
                      ) : (
                        checks.map((check, index) => (
                          <div
                            key={`${check.name}-${index}`}
                            data-testid={`pr-check-${index}`}
                            className="flex items-center gap-2 rounded-md border border-border bg-background/60 px-2 py-1 text-[11px]"
                          >
                            {checkIcon(check.status)}
                            <span className="min-w-0 flex-1 truncate font-mono text-foreground">
                              {check.name}
                            </span>
                            {check.conclusion && (
                              <span className="hidden font-mono text-[10px] text-muted-foreground sm:inline">
                                {check.conclusion}
                              </span>
                            )}
                            <Badge variant={checkBadgeVariant(check.status)}>
                              {CHECK_STATUS_LABELS[check.status] ?? check.status}
                            </Badge>
                            {check.detailsUrl && (
                              <a
                                href={check.detailsUrl}
                                target="_blank"
                                rel="noreferrer"
                                className="inline-flex shrink-0 items-center gap-1 text-accent-text underline underline-offset-2 hover:opacity-80"
                              >
                                详情
                                <ExternalLink className="size-3" aria-hidden="true" />
                              </a>
                            )}
                          </div>
                        ))
                      )}
                    </div>
                  </section>
                )}

                <section
                  className="flex flex-col gap-2 rounded-md border border-border bg-background/50 p-2.5"
                  data-testid="local-merge-section"
                >
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                    <GitMerge className="size-3.5 text-accent-text" aria-hidden="true" />
                    本地终审合并
                  </div>
                  <div className="flex flex-wrap items-end gap-2">
                    <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
                      合并策略
                      <Select
                        aria-label="本地合并策略"
                        data-testid="local-merge-strategy"
                        value={mergeStrategy}
                        onChange={(event) =>
                          setMergeStrategy(event.target.value as MergeLocalStrategy)
                        }
                        className="w-48"
                      >
                        {(['merge', 'squash', 'rebase'] as MergeLocalStrategy[]).map((strategy) => (
                          <option key={strategy} value={strategy}>
                            {MERGE_STRATEGY_LABELS[strategy]}
                          </option>
                        ))}
                      </Select>
                    </label>
                    <label className="inline-flex items-center gap-1.5 pb-1.5 text-[11px] text-foreground">
                      <input
                        type="checkbox"
                        data-testid="local-merge-complete-checkbox"
                        checked={mergeCompleteRun}
                        onChange={(event) => setMergeCompleteRun(event.target.checked)}
                        className="size-3.5 accent-primary"
                      />
                      合并后自动结案并清理 Worktree
                    </label>
                  </div>

                  {!showMergeConfirm ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        data-testid="local-merge-button"
                        disabled={!canLocalMerge || mergeBusy}
                        onClick={() => setShowMergeConfirm(true)}
                      >
                        <GitMerge aria-hidden="true" />
                        本地合并到基准分支
                      </Button>
                      {!canLocalMerge && (
                        <span className="text-[11px] text-muted-foreground">
                          仅「待终审」或「PR 已开」的 Run 可执行本地终审合并
                        </span>
                      )}
                    </div>
                  ) : (
                    <div
                      className="flex flex-wrap items-center gap-2 rounded-md border border-accent/40 bg-accent/10 px-2.5 py-1.5 text-[11px]"
                      data-testid="local-merge-confirm"
                    >
                      <CircleAlert className="size-3.5 shrink-0 text-accent-text" aria-hidden="true" />
                      <span className="min-w-0 flex-1 text-foreground">
                        确认以「{MERGE_STRATEGY_LABELS[mergeStrategy]}」将当前 Run 合并到基准分支
                        {run.baseBranch}？
                        {mergeCompleteRun ? '合并后会自动结案并清理 Worktree。' : '合并后保留 Run 不自动结案。'}
                      </span>
                      <Button
                        size="xs"
                        data-testid="local-merge-confirm-button"
                        disabled={mergeBusy}
                        onClick={() => void confirmLocalMerge()}
                      >
                        {mergeBusy ? (
                          <LoaderCircle className="animate-spin" aria-hidden="true" />
                        ) : (
                          <CheckCircle2 aria-hidden="true" />
                        )}
                        确认合并
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={mergeBusy}
                        onClick={() => setShowMergeConfirm(false)}
                      >
                        取消
                      </Button>
                    </div>
                  )}

                  {mergeResult && (
                    <div
                      className={cn(
                        'rounded-md border border-success/30 bg-success/10 px-2.5 py-1.5 text-[11px] text-foreground',
                      )}
                      data-testid="local-merge-result"
                    >
                      {mergeResult}
                    </div>
                  )}
                  {mergeError && (
                    <div
                      className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-[11px] break-words text-destructive"
                      data-testid="local-merge-error"
                    >
                      {mergeError}
                    </div>
                  )}
                </section>
              </>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
