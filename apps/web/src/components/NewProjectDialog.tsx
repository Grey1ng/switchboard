import * as React from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Info,
  LoaderCircle,
  Search,
  Settings2,
} from 'lucide-react';
import type { CollaborationStrategy } from '@switchboard/contracts';
import type { FolderInspectResult } from '@switchboard/client-runtime';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, type AlmaSelectOption } from '@/components/ui/select';
import { getDesktopBridge } from '@/lib/desktop-bridge';
import { getDefaultStrategy, listStrategies } from '@/lib/selectors';
import { useWorkspace } from '@/state/workspace';
import { StrategyCliSummary } from '@/components/ProjectConfigDialog';

export function NewProjectDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const {
    runtime,
    state,
    sendCommand,
    notify,
    setSelectedProjectId,
    newProjectDraft,
    clearNewProjectDraft,
    openStrategyInSettings,
  } = useWorkspace();
  const snapshot = state.snapshot;
  const strategies = listStrategies(snapshot);
  const defaultStrategy = getDefaultStrategy(snapshot);

  const [name, setName] = React.useState('');
  const [repoPath, setRepoPath] = React.useState('');
  const [baseBranch, setBaseBranch] = React.useState('main');
  const [strategyId, setStrategyId] = React.useState('');
  const [inspection, setInspection] = React.useState<FolderInspectResult | null>(null);
  const [inspectError, setInspectError] = React.useState<string | null>(null);
  const [picking, setPicking] = React.useState(false);
  const [inspecting, setInspecting] = React.useState(false);
  const [initing, setIniting] = React.useState(false);
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const autoNameRef = React.useRef<string | null>(null);
  const branchEditedRef = React.useRef(false);
  const wasOpenRef = React.useRef(false);

  const applyInspection = React.useCallback((result: FolderInspectResult) => {
    setInspection(result);
    if (result.path) setRepoPath(result.path);
    if (!result.exists || !result.isDirectory) return;
    setName((previous) => {
      const shouldFill = !previous.trim() || previous === autoNameRef.current;
      return shouldFill ? result.name : previous;
    });
    autoNameRef.current = result.name;
    if (result.defaultBranch && !branchEditedRef.current) {
      setBaseBranch(result.defaultBranch);
    }
  }, []);

  const inspectPath = React.useCallback(
    async (rawPath: string) => {
      const target = rawPath.trim();
      if (!target) {
        setInspection(null);
        setInspectError(null);
        return;
      }
      setInspecting(true);
      setInspectError(null);
      try {
        const result = await runtime.inspectFolder(target);
        applyInspection(result);
      } catch (err) {
        setInspection(null);
        setInspectError(err instanceof Error ? err.message : String(err));
      } finally {
        setInspecting(false);
      }
    },
    [runtime, applyInspection],
  );

  React.useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    if (wasOpenRef.current) return;
    wasOpenRef.current = true;
    const defaultId = defaultStrategy?.id ?? '';
    if (newProjectDraft) {
      const draftStrategyId =
        newProjectDraft.strategyId && snapshot.strategies?.[newProjectDraft.strategyId]
          ? newProjectDraft.strategyId
          : defaultId;
      setRepoPath(newProjectDraft.repoPath);
      setName(newProjectDraft.name);
      setBaseBranch(newProjectDraft.baseBranch || 'main');
      setStrategyId(draftStrategyId);
      branchEditedRef.current = true;
      autoNameRef.current = null;
      setInspection(null);
      setInspectError(null);
      setError(null);
      if (newProjectDraft.repoPath.trim()) {
        void inspectPath(newProjectDraft.repoPath);
      }
    } else {
      setRepoPath('');
      setName('');
      setBaseBranch('main');
      setStrategyId(defaultId);
      branchEditedRef.current = false;
      autoNameRef.current = null;
      setInspection(null);
      setInspectError(null);
      setError(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  React.useEffect(() => {
    if (!open || strategies.length === 0) return;
    const fallbackId = defaultStrategy?.id ?? strategies[0]!.id;
    setStrategyId((current) =>
      current && strategies.some((item) => item.id === current) ? current : fallbackId,
    );
  }, [open, strategies, defaultStrategy]);

  const selectedStrategy: CollaborationStrategy | undefined = strategyId
    ? (snapshot.strategies?.[strategyId] ?? strategies.find((item) => item.id === strategyId))
    : defaultStrategy;

  const handlePickFolder = async () => {
    setPicking(true);
    setInspectError(null);
    try {
      const desktop = getDesktopBridge();
      if (desktop) {
        const picked = await desktop.pickFolder(repoPath.trim() || undefined);
        if (picked.cancelled || !picked.path) return;
        setRepoPath(picked.path);
        await inspectPath(picked.path);
        return;
      }
      const result = await runtime.pickFolder({
        initialPath: repoPath.trim() || undefined,
        title: '选择 Switchboard 本地项目文件夹',
      });
      if (result.cancelled || !result.path) return;
      setRepoPath(result.path);
      if (result.inspection) {
        applyInspection(result.inspection);
      } else {
        await inspectPath(result.path);
      }
    } catch (err) {
      setInspectError(err instanceof Error ? err.message : String(err));
    } finally {
      setPicking(false);
    }
  };

  const handleInitGit = async () => {
    if (!inspection?.exists || !inspection.isDirectory) return;
    setIniting(true);
    setInspectError(null);
    try {
      const result = await runtime.initGit(inspection.path, baseBranch.trim() || 'main');
      applyInspection(result);
      notify('success', '已初始化 Git 仓库');
    } catch (err) {
      setInspectError(err instanceof Error ? err.message : String(err));
    } finally {
      setIniting(false);
    }
  };

  const handleJumpToSettings = (targetId: string) => {
    openStrategyInSettings(targetId, {
      fromNewProjectDraft: {
        repoPath,
        name,
        baseBranch,
        strategyId: selectedStrategy?.id ?? strategyId,
        returnToNewProject: true,
      },
    });
  };

  const closeDialog = () => {
    clearNewProjectDraft();
    onOpenChange(false);
  };

  const folderBlocked = Boolean(
    inspection && (!inspection.exists || !inspection.isDirectory || !inspection.isGitRepo),
  );
  const submitDisabled =
    submitting ||
    picking ||
    inspecting ||
    initing ||
    folderBlocked ||
    strategies.length === 0 ||
    !selectedStrategy;

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!name.trim()) {
      setError('请填写项目名称');
      return;
    }
    if (!repoPath.trim()) {
      setError('请填写本地仓库路径');
      return;
    }
    if (inspection && (!inspection.exists || !inspection.isDirectory)) {
      setError('目录不存在或不是有效目录');
      return;
    }
    if (inspection && !inspection.isGitRepo) {
      setError('请先点击「初始化 Git 仓库」');
      return;
    }
    if (!selectedStrategy) {
      setError('请前往设置页创建并选择一个模型协作策略');
      return;
    }
    setSubmitting(true);
    setError(null);
    const result = await sendCommand(
      {
        type: 'project.create',
        payload: {
          name: name.trim(),
          repoPath: repoPath.trim(),
          defaultBaseBranch: baseBranch.trim() || 'main',
          strategyId: selectedStrategy.id,
          verifyCommands: [],
          syncMemoryToRepo: false,
          permissionMode: selectedStrategy.permissionMode,
          commandWhitelist: [],
          maxReviewRejects: 2,
          maxConsecutiveErrors: 3,
          maxProcessCrashes: 2,
          silentTimeoutMinutes: 10,
          maxClarificationRounds: 3,
        },
      },
      { successMessage: '项目已创建', errorPrefix: '创建项目失败' },
    );
    setSubmitting(false);
    if (!result.ok) {
      setError(result.error ?? '创建项目失败');
      return;
    }
    const created = result.events?.find((item) => item.type === 'project.created');
    if (created && created.type === 'project.created') {
      setSelectedProjectId(created.payload.project.id);
    }
    clearNewProjectDraft();
    onOpenChange(false);
  };

  const strategyOptions: AlmaSelectOption[] = strategies.map((strategy) => ({
    value: strategy.id,
    label: strategy.name,
    badge: strategy.isDefault ? <Badge variant="secondary">默认</Badge> : undefined,
    action: (
      <button
        type="button"
        className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
        data-testid={`strategy-option-detail-${strategy.id}`}
        aria-label={`查看策略「${strategy.name}」详情`}
        title="前往设置查看详情"
        onClick={() => handleJumpToSettings(strategy.id)}
      >
        <Settings2 className="size-3.5" aria-hidden="true" />
      </button>
    ),
  }));

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) clearNewProjectDraft();
        onOpenChange(next);
      }}
    >
      <DialogContent className="sm:max-w-lg" data-testid="outer-new-project-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FolderPlus className="size-4 text-accent-text" aria-hidden="true" />
            新建项目
          </DialogTitle>
          <DialogDescription>
            选择本地仓库与一套模型协作策略即可创建；策略详情与白名单在设置页统一管理。
          </DialogDescription>
        </DialogHeader>

        <form className="flex flex-col gap-3" onSubmit={handleSubmit} data-testid="new-project-form">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="new-project-repo">本地仓库路径</Label>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void handlePickFolder()}
                disabled={picking || inspecting}
                className="shrink-0"
                data-testid="new-project-pick-folder"
              >
                {picking ? (
                  <LoaderCircle className="animate-spin" aria-hidden="true" />
                ) : (
                  <FolderOpen aria-hidden="true" />
                )}
                选择文件夹…
              </Button>
              <Input
                id="new-project-repo"
                value={repoPath}
                onChange={(event) => setRepoPath(event.target.value)}
                onBlur={(event) => {
                  const value = event.target.value.trim();
                  if (value && (!inspection || inspection.path !== value)) {
                    void inspectPath(value);
                  }
                }}
                placeholder="E:\repos\my-project"
                className="min-w-0 flex-1 font-mono"
                data-testid="new-project-repo"
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void inspectPath(repoPath)}
                disabled={!repoPath.trim() || inspecting}
                className="shrink-0"
                data-testid="new-project-inspect-folder"
              >
                {inspecting ? (
                  <LoaderCircle className="animate-spin" aria-hidden="true" />
                ) : (
                  <Search aria-hidden="true" />
                )}
                检测目录
              </Button>
            </div>

            {inspectError && (
              <div
                className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-[11px] break-all text-destructive"
                data-testid="new-project-inspect-error"
              >
                目录检测失败：{inspectError}
              </div>
            )}

            {inspection && (!inspection.exists || !inspection.isDirectory) && (
              <div
                className="flex items-center gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive"
                data-testid="folder-status-error"
              >
                <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
                <span>{inspection.exists ? '所选路径不是目录' : '目录不存在'}</span>
                <span className="truncate font-mono text-[10px]">{inspection.path}</span>
              </div>
            )}

            {inspection && inspection.exists && inspection.isDirectory && !inspection.isGitRepo && (
              <div
                className="flex flex-wrap items-center gap-2 rounded-md border border-accent/40 bg-accent/10 px-2.5 py-1.5 text-[11px] text-foreground"
                data-testid="folder-status-non-git"
              >
                <GitBranch className="size-3.5 shrink-0 text-accent-text" aria-hidden="true" />
                <span className="min-w-0 flex-1">该目录尚未初始化为 Git 仓库</span>
                <Button
                  type="button"
                  size="xs"
                  onClick={() => void handleInitGit()}
                  disabled={initing}
                  data-testid="new-project-init-git"
                >
                  {initing ? (
                    <LoaderCircle className="animate-spin" aria-hidden="true" />
                  ) : (
                    <GitBranch aria-hidden="true" />
                  )}
                  初始化 Git 仓库
                </Button>
              </div>
            )}

            {inspection && inspection.exists && inspection.isDirectory && inspection.isGitRepo && (
              <div
                className="flex flex-col gap-1 rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-[11px]"
                data-testid="folder-status-git-ready"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="inline-flex items-center gap-1 font-medium text-success">
                    <CheckCircle2 className="size-3.5" aria-hidden="true" />
                    Git 仓库已就绪
                  </span>
                  {inspection.defaultBranch && (
                    <Badge variant="secondary" className="font-mono">
                      默认分支 {inspection.defaultBranch}
                    </Badge>
                  )}
                  {inspection.currentBranch && inspection.currentBranch !== inspection.defaultBranch && (
                    <Badge variant="outline" className="font-mono">
                      当前 {inspection.currentBranch}
                    </Badge>
                  )}
                </div>
                {!inspection.hasCommits && (
                  <div
                    className="flex items-center gap-1 text-[10px] text-muted-foreground"
                    data-testid="folder-note-no-commits"
                  >
                    <Info className="size-3 shrink-0 text-accent-text" aria-hidden="true" />
                    尚未有初始 commit，启动 Run 前请先提交至少一次初始提交。
                  </div>
                )}
                {inspection.hasUncommittedChanges && (
                  <div
                    className="flex items-center gap-1 text-[10px] text-muted-foreground"
                    data-testid="folder-note-dirty"
                  >
                    <Info className="size-3 shrink-0 text-accent-text" aria-hidden="true" />
                    存在未提交改动，将在独立 Worktree 隔离运行。
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <Label htmlFor="new-project-name">项目名称</Label>
              <Input
                id="new-project-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="例如：Switchboard 演示"
                data-testid="new-project-name"
              />
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor="new-project-branch">默认基准分支</Label>
              <Input
                id="new-project-branch"
                value={baseBranch}
                onChange={(event) => {
                  branchEditedRef.current = true;
                  setBaseBranch(event.target.value);
                }}
                placeholder="main"
                className="font-mono"
                data-testid="new-project-branch"
              />
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="new-project-strategy">模型协作策略</Label>
            {strategies.length === 0 ? (
              <div
                className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 px-2.5 py-2 text-[11px] text-muted-foreground"
                data-testid="new-project-no-strategy"
              >
                <span>暂无可用的协作策略</span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    openStrategyInSettings('', {
                      fromNewProjectDraft: {
                        repoPath,
                        name,
                        baseBranch,
                        strategyId: '',
                        returnToNewProject: true,
                      },
                    })
                  }
                  data-testid="new-project-go-create-strategy"
                >
                  前往设置创建策略
                </Button>
              </div>
            ) : (
              <>
                <div className="flex items-center gap-1.5">
                  <Select
                    id="new-project-strategy"
                    value={selectedStrategy?.id ?? ''}
                    onChange={(event) => setStrategyId(event.target.value)}
                    className="min-w-0 flex-1"
                    data-testid="new-project-strategy-select"
                    options={strategyOptions}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!selectedStrategy}
                    onClick={() => handleJumpToSettings(selectedStrategy?.id ?? '')}
                    data-testid="new-project-strategy-detail"
                  >
                    <Settings2 aria-hidden="true" />
                    查看详情
                  </Button>
                </div>
                <StrategyCliSummary
                  strategy={selectedStrategy}
                  snapshot={snapshot}
                  testId="new-project-strategy-cli-summary"
                />
              </>
            )}
          </div>

          {error && (
            <div
              className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive"
              data-testid="new-project-error"
            >
              {error}
            </div>
          )}

          <DialogFooter>
            <Button type="button" variant="ghost" onClick={closeDialog} data-testid="new-project-cancel">
              取消
            </Button>
            <Button type="submit" disabled={submitDisabled} data-testid="new-project-submit">
              {submitting ? (
                <LoaderCircle className="animate-spin" aria-hidden="true" />
              ) : (
                <FolderPlus aria-hidden="true" />
              )}
              创建项目
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
