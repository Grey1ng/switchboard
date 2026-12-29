import * as React from 'react';
import { LoaderCircle, Settings2 } from 'lucide-react';
import type {
  CliProviderId,
  CollaborationStrategy,
  ProviderCatalogEntry,
  SnapshotResponse,
} from '@switchboard/contracts';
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
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/input';
import { Select, type AlmaSelectOption } from '@/components/ui/select';
import { resolveProviderDisplayName } from '@/lib/labels';
import { listStrategies } from '@/lib/selectors';
import { useWorkspace } from '@/state/workspace';

export const POOL_SHORT_LABELS: Record<string, string> = {
  agy: 'Antigravity',
  qoderclicn: 'Qoder CN',
  qodercli: 'Qoder',
  workbuddy: 'WorkBuddy',
  doubao: '豆包',
  trae: 'TRAE 桌面端',
  claude: 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  gemini: 'Gemini CLI',
  dsh: 'DeepSeek Harness',
};

export function strategyCliSummaryParts(
  strategy: CollaborationStrategy | undefined,
  snapshot?: SnapshotResponse,
  catalog?: ProviderCatalogEntry[],
): {
  coordinatorLabel: string;
  poolText: string;
} | null {
  if (!strategy) return null;
  return {
    coordinatorLabel: resolveProviderDisplayName(strategy.coordinatorProvider, snapshot, catalog),
    poolText: strategy.availableProviders
      .map(
        (id: CliProviderId) =>
          POOL_SHORT_LABELS[id] ?? resolveProviderDisplayName(id, snapshot, catalog),
      )
      .join(' / '),
  };
}

export function StrategyCliSummary({
  strategy,
  snapshot,
  catalog,
  testId,
}: {
  strategy: CollaborationStrategy | undefined;
  snapshot?: SnapshotResponse;
  catalog?: ProviderCatalogEntry[];
  testId: string;
}) {
  const summary = strategyCliSummaryParts(strategy, snapshot, catalog);
  if (!summary) return null;
  return (
    <div
      className="flex flex-col gap-0.5 rounded-lg border border-border bg-muted/30 px-2.5 py-1.5 text-[11px] text-muted-foreground"
      data-testid={testId}
    >
      <span>
        总控：<span className="font-medium text-foreground">{summary.coordinatorLabel}</span>
      </span>
      <span className="truncate" title={summary.poolText}>
        执行池：<span className="text-foreground">{summary.poolText}</span>
      </span>
    </div>
  );
}

export function ProjectConfigDialog({
  open,
  projectId,
  onOpenChange,
}: {
  open: boolean;
  projectId: string | null;
  onOpenChange: (open: boolean) => void;
}) {
  const { state, sendCommand, openStrategyInSettings } = useWorkspace();
  const project = projectId ? state.snapshot.projects[projectId] : undefined;
  const strategies = listStrategies(state.snapshot);
  const [strategyId, setStrategyId] = React.useState('');
  const [verifyCommands, setVerifyCommands] = React.useState('');
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!open || !project) return;
    setStrategyId(project.strategyId && state.snapshot.strategies?.[project.strategyId] ? project.strategyId : '');
    setVerifyCommands((project.verifyCommands ?? []).join('\n'));
    setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, project?.id]);

  const selectedStrategy = strategyId ? state.snapshot.strategies?.[strategyId] : undefined;

  const handleJumpToSettings = (targetId: string) => {
    openStrategyInSettings(targetId);
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!project) return;
    setSaving(true);
    setError(null);
    const result = await sendCommand(
      {
        type: 'project.updateConfig',
        payload: {
          projectId: project.id,
          strategyId: strategyId || null,
          verifyCommands: verifyCommands
            .split(/\r?\n/u)
            .map((line) => line.trim())
            .filter(Boolean),
        },
      },
      { successMessage: '项目配置已保存', errorPrefix: '保存项目配置失败' },
    );
    setSaving(false);
    if (!result.ok) {
      setError(result.error ?? '保存项目配置失败');
      return;
    }
    onOpenChange(false);
  };

  const strategyOptions: AlmaSelectOption[] = [
    { value: '', label: '未绑定策略（沿用旧项目独立配置）' },
    ...strategies.map((strategy): AlmaSelectOption => ({
      value: strategy.id,
      label: strategy.name,
      badge: strategy.isDefault ? <Badge variant="secondary">默认</Badge> : undefined,
      action: (
        <button
          type="button"
          className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          data-testid={`project-config-option-detail-${strategy.id}`}
          aria-label={`查看策略「${strategy.name}」详情`}
          title="前往设置查看策略详情"
          onClick={() => handleJumpToSettings(strategy.id)}
        >
          <Settings2 className="size-3.5" aria-hidden="true" />
        </button>
      ),
    })),
  ];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg" data-testid="project-config-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Settings2 className="size-4 text-accent-text" aria-hidden="true" />
            项目配置
          </DialogTitle>
          <DialogDescription>
            为单个项目绑定或换绑模型协作策略，并维护该仓库专属的验证命令。
          </DialogDescription>
        </DialogHeader>

        {project ? (
          <form className="flex flex-col gap-3" onSubmit={handleSubmit} data-testid="project-config-form">
            <div
              className="flex flex-col gap-0.5 rounded-lg border border-border bg-muted/30 px-2.5 py-2 text-[11px]"
              data-testid="project-config-project-summary"
            >
              <span className="font-medium text-foreground">{project.name}</span>
              <span className="font-mono text-[10px] break-all text-muted-foreground">{project.repoPath}</span>
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="project-config-strategy">绑定模型协作策略</Label>
              <div className="flex items-center gap-1.5">
                <Select
                  id="project-config-strategy"
                  value={strategyId}
                  onChange={(event) => setStrategyId(event.target.value)}
                  className="min-w-0 flex-1"
                  data-testid="project-config-strategy-select"
                  options={strategyOptions}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!strategyId || !selectedStrategy}
                  onClick={() => handleJumpToSettings(strategyId)}
                  data-testid="project-config-strategy-detail"
                >
                  查看详情
                </Button>
              </div>
              <StrategyCliSummary
                strategy={selectedStrategy}
                snapshot={state.snapshot}
                testId="project-config-strategy-cli-summary"
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="project-config-verify">验证命令（可选，每行一条）</Label>
              <Textarea
                id="project-config-verify"
                value={verifyCommands}
                onChange={(event) => setVerifyCommands(event.target.value)}
                placeholder={'pnpm typecheck\npnpm test'}
                rows={4}
                className="font-mono"
                data-testid="project-config-verify-commands"
              />
              <span className="text-[11px] text-muted-foreground">
                留空则由总控结合仓库自动识别验证命令
              </span>
            </div>

            {error && (
              <div className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive">
                {error}
              </div>
            )}

            <DialogFooter>
              <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
                取消
              </Button>
              <Button type="submit" disabled={saving} data-testid="project-config-save">
                {saving ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : null}
                保存配置
              </Button>
            </DialogFooter>
          </form>
        ) : (
          <div className="text-xs text-muted-foreground">未找到该项目，可能已被移除。</div>
        )}
      </DialogContent>
    </Dialog>
  );
}
