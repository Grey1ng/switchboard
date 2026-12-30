import * as React from 'react';
import { isApiProviderId } from '@switchboard/contracts';
import type {
  CliProviderId,
  IntegrationStatus,
  LeaderboardSnapshot,
  LinearTeamInfo,
  ProviderCatalogEntry,
  ProviderInstallJob,
  ProviderInstallSpec,
  ProviderInstallVariant,
} from '@switchboard/contracts';
import type { HealthResponse } from '@switchboard/client-runtime';
import {
  ArrowDownToLine,
  Bot,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ClipboardCopy,
  Code2,
  Cpu,
  Download,
  ExternalLink,
  FolderGit2,
  Gem,
  GitBranch,
  Hexagon,
  Info,
  KeyRound,
  Link2,
  ListChecks,
  ListFilter,
  LoaderCircle,
  Monitor,
  Plug,
  PlugZap,
  RefreshCw,
  Save,
  Server,
  Settings2,
  ShieldCheck,
  Sparkles,
  SquareTerminal,
  Terminal,
  Trash2,
  Trophy,
  X,
  Zap,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { CodeBlock } from '@/components/ui/code-block';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { ProviderTag, RuntimeKindBadge } from '@/components/StatusBadge';
import {
  PROVIDER_DESCRIPTIONS,
  REASONING_EFFORT_LABELS,
  collectKnownProviderIds,
  defaultEffortsForProvider,
  providerRuntimeKind,
  providerSupportsCoordinator,
  resolveProviderDisplayName,
} from '@/lib/labels';
import {
  buildLocalMatchesByRank,
  creditShortLabel,
  filterLeaderboardEntries,
  formatScore,
} from '@/lib/model-catalog';
import { copyTextToClipboard, formatDateTime, formatUptime } from '@/lib/format';
import {
  getDesktopBridge,
  isDesktopApp,
  type DesktopAppInfo,
  type DesktopInstallKind,
  type DesktopUpdateState,
} from '@/lib/desktop-bridge';
import { cn } from '@/lib/utils';
import { useWorkspace } from '@/state/workspace';
import {
  CollaborationStrategySection,
  type StrategyProviderProbe,
} from '@/components/views/CollaborationStrategySection';
import { ApiProvidersSection } from '@/components/views/ApiProvidersSection';
import { CustomAcpProvidersCard } from '@/components/views/CustomAcpProvidersCard';

const PROBE_SOURCE_LABELS: Record<ProviderCatalogEntry['probeSource'], string> = {
  acp: '原生 ACP',
  cli_fallback: 'CLI 回退',
  cache: '本地缓存',
  bridge: '客户端桥接',
  unavailable: '未探测',
};

const INSTALL_KIND_LABELS: Record<DesktopInstallKind, string> = {
  nsis: 'Windows 安装版',
  portable: 'Windows 便携版',
  dev: '开发模式',
};

const DEFAULT_SWITCHBOARD_RELEASES_URL = 'https://github.com/Grey1ng/switchboard/releases';

function sanitizeErrorText(input: string | undefined): string | undefined {
  if (!input) return undefined;
  return input
    .replace(/https?:\/\/\S+/giu, '上游服务')
    .replace(/User-Agent[^;]*/giu, '请求头');
}

/** 只读示例模板：严格使用占位符，绝不包含真实会话令牌或上游地址。 */
export const TRAE_BRIDGE_TEMPLATE = JSON.stringify(
  {
    mcpServers: {
      'switchboard-bridge': {
        command: 'node',
        args: ['<Switchboard 仓库>/packages/mcp-bus/dist/stdio-bridge.js'],
        env: {
          SWITCHBOARD_MCP_URL: '<派发 TRAE 任务后在任务桥接卡片获取的会话级 MCP 地址>',
          SWITCHBOARD_MCP_TOKEN: '<派发 TRAE 任务后在任务桥接卡片获取会话级令牌>',
        },
      },
    },
  },
  null,
  2,
);

function ProviderIcon({ providerId }: { providerId: CliProviderId }) {
  const Icon = providerId.startsWith('custom-acp:')
    ? PlugZap
    : providerId === 'agy'
      ? SquareTerminal
      : providerId === 'qoderclicn'
        ? Cpu
        : providerId === 'qodercli'
          ? Terminal
          : providerId === 'workbuddy'
            ? Bot
            : providerId === 'doubao'
              ? Sparkles
              : providerId === 'claude'
                ? Brain
                : providerId === 'codex'
                  ? Code2
                  : providerId === 'opencode'
                    ? Zap
                    : providerId === 'gemini'
                      ? Gem
                      : providerId === 'dsh'
                        ? Hexagon
                        : providerId === 'trae'
                          ? Monitor
                          : Terminal;
  return <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />;
}

function workbuddyCreditSummary(provider: ProviderCatalogEntry): string | undefined {
  if (provider.providerId !== 'workbuddy') return undefined;
  const creditModels = provider.models.filter((model) => model.creditMultiplier !== undefined);
  if (creditModels.length === 0) return undefined;
  const multipliers = creditModels
    .map((model) => model.creditMultiplier)
    .filter((value): value is number => value !== undefined);
  const freeCount = multipliers.filter((value) => value === 0).length;
  const min = Math.min(...multipliers);
  const max = Math.max(...multipliers);
  const format = (value: number) => `${value.toFixed(2)}x`;
  const range = min === max ? format(min) : `${format(min)} ~ ${format(max)}`;
  return freeCount > 0
    ? `含 ${freeCount} 个 0x 免费模型 · Credit 范围 ${range}`
    : `Credit 范围 ${range}`;
}

function InfoRow({ label, children, mono = false }: { label: string; children: React.ReactNode; mono?: boolean }) {
  return (
    <div className="flex items-start gap-2 text-[11px]">
      <span className="w-24 shrink-0 text-muted-foreground">{label}</span>
      <span className={mono ? 'min-w-0 flex-1 font-mono break-all text-foreground' : 'min-w-0 flex-1 text-foreground'}>
        {children}
      </span>
    </div>
  );
}

const INSTALL_STATUS_LABELS: Record<ProviderInstallJob['status'], string> = {
  running: '正在安装…',
  succeeded: '安装完成',
  failed: '安装失败',
  cancelled: '已取消',
};

function ProviderCard({
  provider,
  displayName,
  disabled = false,
  expanded,
  onToggle,
  templateCopied = false,
  onCopyTemplate,
  installSpec,
  installJob,
  onInstall,
  onCancelInstall,
  onDismissInstall,
}: {
  provider: ProviderCatalogEntry;
  displayName: string;
  disabled?: boolean;
  expanded: boolean;
  onToggle: () => void;
  templateCopied?: boolean;
  onCopyTemplate?: () => void;
  installSpec?: ProviderInstallSpec;
  installJob?: ProviderInstallJob;
  onInstall?: (variant?: ProviderInstallVariant) => void;
  onCancelInstall?: () => void;
  onDismissInstall?: () => void;
}) {
  const runtimeKind = providerRuntimeKind(provider.providerId, provider);
  const supportsCoordinator =
    providerSupportsCoordinator(provider.providerId, provider) &&
    runtimeKind !== 'client-bridge' &&
    runtimeKind !== 'headless-cli';
  const defaultModelOption = provider.models.find((model) => model.id === provider.defaultModel);
  const effortLabels = provider.supportedEfforts.map(
    (effort) => REASONING_EFFORT_LABELS[effort],
  );
  const creditSummary = workbuddyCreditSummary(provider);
  const showDualModeNote =
    (provider.providerId === 'claude' || provider.providerId === 'codex') &&
    provider.available &&
    runtimeKind === 'headless-cli';
  const statusBadge = disabled ? (
    <Badge variant="secondary">已停用</Badge>
  ) : provider.available ? (
    <Badge variant="success">可用</Badge>
  ) : (
    <Badge variant="outline">未找到</Badge>
  );

  return (
    <Card className="h-fit self-start" data-testid={`provider-card-${provider.providerId}`}>
      <div className="flex flex-col gap-1.5 px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <ProviderIcon providerId={provider.providerId} />
          <span
            className="truncate text-xs font-semibold text-foreground"
            title={provider.version ? `${displayName} ${provider.version}` : displayName}
          >
            {displayName}
          </span>
          <span className="max-w-28 shrink-0 truncate font-mono text-[10px] text-muted-foreground">
            {provider.providerId}
          </span>
          <span className="ml-auto shrink-0">{statusBadge}</span>
        </div>
        <div className="flex min-w-0 flex-nowrap items-center gap-1.5">
          <RuntimeKindBadge runtimeKind={runtimeKind} className="shrink-0" />
          <Badge
            variant={supportsCoordinator ? 'accent' : 'secondary'}
            className="shrink-0"
            data-testid={`provider-capability-${provider.providerId}`}
          >
            {supportsCoordinator ? '总控 / 执行' : '仅执行'}
          </Badge>
          <span
            className="shrink-0 text-[10px] tabular-nums text-muted-foreground"
            data-testid={`provider-model-count-${provider.providerId}`}
          >
            {provider.available ? `${provider.models.length} 个模型` : ''}
          </span>
          <div className="ml-auto flex shrink-0 items-center gap-1">
            {!provider.available && !disabled && installSpec?.method === 'npm' && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={installJob?.status === 'running'}
                onClick={() => onInstall?.()}
                data-testid={`provider-install-button-${provider.providerId}`}
              >
                {installJob?.status === 'running' ? (
                  <LoaderCircle className="animate-spin" aria-hidden="true" />
                ) : (
                  <Download aria-hidden="true" />
                )}
                {installJob?.status === 'running' ? '安装中…' : '一键安装'}
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="shrink-0"
              aria-expanded={expanded}
              onClick={onToggle}
              data-testid={`provider-card-toggle-${provider.providerId}`}
            >
              {expanded ? '收起详情' : '查看详情'}
              {expanded ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
            </Button>
          </div>
        </div>
      </div>

      {installJob && (
        <div
          className="flex flex-col gap-1.5 border-t border-border bg-muted/40 px-3 py-2"
          data-testid={`provider-install-panel-${provider.providerId}`}
        >
          <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[10px]">
            <Badge
              variant={
                installJob.status === 'succeeded'
                  ? 'success'
                  : installJob.status === 'running'
                    ? 'accent'
                    : 'outline'
              }
            >
              {INSTALL_STATUS_LABELS[installJob.status]}
            </Badge>
            <span
              className="min-w-0 flex-1 truncate font-mono text-muted-foreground"
              title={installJob.commandPreview}
            >
              {installJob.commandPreview}
            </span>
            <div className="ml-auto flex shrink-0 items-center gap-1">
              {installJob.status === 'running' && (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => onCancelInstall?.()}
                  data-testid={`provider-install-cancel-${provider.providerId}`}
                >
                  取消
                </Button>
              )}
              {(installJob.status === 'failed' || installJob.status === 'cancelled') && (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => onInstall?.(installJob.variant)}
                  data-testid={`provider-install-retry-${provider.providerId}`}
                >
                  重试
                </Button>
              )}
              {installJob.status !== 'running' && (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => onDismissInstall?.()}
                  data-testid={`provider-install-close-${provider.providerId}`}
                >
                  关闭日志
                </Button>
              )}
            </div>
          </div>
          {installJob.error && (
            <div className="text-[10px] text-destructive">{installJob.error}</div>
          )}
          <pre
            className="m-0 max-h-36 overflow-y-auto sb-scroll whitespace-pre-wrap break-all rounded-md border border-border bg-card p-2 font-mono text-[10px] text-foreground"
            data-testid={`provider-install-logs-${provider.providerId}`}
          >
            {installJob.logs || '等待安装输出…'}
          </pre>
        </div>
      )}

      {expanded && (
        <div
          className="flex flex-col gap-1.5 border-t border-border px-3 pt-2 pb-2.5"
          data-testid={`provider-card-details-${provider.providerId}`}
        >
          <CardDescription className="text-[10px]">
            {PROVIDER_DESCRIPTIONS[provider.providerId] ??
              (provider.providerId.startsWith('custom-acp:')
                ? `自定义 ACP 引擎 ${displayName}，通过标准 ACP 协议接入协作总线`
                : `${provider.providerId} 扩展引擎`)}
          </CardDescription>
          <InfoRow label="可执行路径" mono>
            {provider.executablePath ?? '—'}
          </InfoRow>
          <InfoRow label="版本" mono>
            {provider.version ?? '—'}
          </InfoRow>
          <InfoRow label="探测来源">
            <Badge
              variant={provider.probeSource === 'acp' ? 'accent' : 'outline'}
              data-testid={`provider-probe-source-${provider.providerId}`}
            >
              {PROBE_SOURCE_LABELS[provider.probeSource]}
            </Badge>
          </InfoRow>
          <InfoRow label="ACP 支持">
            {provider.acpSupported ? '是（原生 ACP）' : '否'}
          </InfoRow>
          <InfoRow label="默认模型" mono>
            {defaultModelOption
              ? `${defaultModelOption.name}（${defaultModelOption.id}）`
              : provider.defaultModel ?? '—'}
          </InfoRow>
          <InfoRow label="支持思考">
            {effortLabels.length > 0 ? effortLabels.join(' / ') : '—'}
          </InfoRow>
          <InfoRow label="默认思考">
            {provider.defaultEffort ? REASONING_EFFORT_LABELS[provider.defaultEffort] : '—'}
          </InfoRow>
          <InfoRow label="探测时间" mono>
            {formatDateTime(provider.probedAt)}
          </InfoRow>
          {creditSummary && (
            <InfoRow label="Credit 统计">
              <span
                className="font-mono tabular-nums text-foreground"
                data-testid="provider-credit-summary-workbuddy"
              >
                {creditSummary}
              </span>
            </InfoRow>
          )}
          {provider.providerId === 'doubao' && (
            <div
              className="flex items-start gap-1.5 rounded-lg border border-border bg-muted px-2 py-1.5 text-[10px] text-foreground"
              data-testid="provider-doubao-bridge-note"
            >
              <Plug className="mt-0.5 size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span>
                通过内置 <span className="font-mono">switchboard-mcp-bridge</span>（stdio）自动挂载协作总线
              </span>
            </div>
          )}
          {showDualModeNote && (
            <div
              className="flex flex-col gap-1.5 rounded-lg border border-border bg-muted/60 px-2 py-1.5 text-[10px] leading-relaxed text-muted-foreground"
              data-testid={`provider-dual-mode-note-${provider.providerId}`}
            >
              <div className="flex items-start gap-1.5">
                <Info className="mt-0.5 size-3 shrink-0 text-accent-text" aria-hidden="true" />
                <span>
                  当前检测到原版 CLI，已支持作为执行 Worker 开箱运行（会话级安全 MCP 注入，不篡改全局配置）；如需担任总控，可安装对应 ACP 适配器自动升格为双向 ACP
                </span>
              </div>
              <div>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={installJob?.status === 'running'}
                  onClick={() => onInstall?.('acp_only')}
                  data-testid={`provider-upgrade-acp-${provider.providerId}`}
                >
                  <Download aria-hidden="true" />
                  {installJob?.status === 'running' ? '安装中…' : '一键安装 ACP 适配器'}
                </Button>
              </div>
            </div>
          )}
          {!provider.available && installSpec?.method === 'manual' && (
            <div
              className="flex flex-col gap-1 rounded-lg border border-border bg-muted/40 px-2 py-1.5 text-[10px] text-muted-foreground"
              data-testid={`provider-manual-install-note-${provider.providerId}`}
            >
              <span>{installSpec.note}</span>
              {installSpec.downloadUrl && (
                <a
                  href={installSpec.downloadUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-accent-text underline-offset-2 hover:underline"
                >
                  <Link2 className="size-3" aria-hidden="true" />
                  前往官方下载页
                </a>
              )}
            </div>
          )}
          {provider.error && (
            <div className="rounded-lg border border-destructive/30 bg-destructive/8 px-2 py-1.5 font-mono text-[10px] break-all text-destructive">
              {provider.error}
            </div>
          )}

          {provider.providerId === 'trae' && (
            <Card className="mt-1" data-testid="trae-bridge-guide-card">
              <CardHeader className="px-3 pt-3 pb-1.5">
                <CardTitle className="flex flex-wrap items-center gap-2 text-xs">
                  <ShieldCheck className="size-3.5 text-muted-foreground" aria-hidden="true" />
                  TRAE 桌面端合规接入引导
                  <Badge variant="outline">合规桥接</Badge>
                </CardTitle>
                <CardDescription className="text-[10px]">
                  坚持公开合规路径：不绕过付费墙、不读取或篡改用户全局 TRAE
                  配置文件，仅通过隔离 Worktree、会话级令牌与 TRAE 官方 MCP 设置接入协作总线。
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col gap-2 px-3 pb-3">
                <ol className="flex flex-col gap-1.5 text-[11px] text-foreground">
                  <li className="flex items-start gap-2">
                    <span className="mt-0.5 inline-flex shrink-0 items-center gap-1 font-mono text-[10px] tabular-nums text-muted-foreground">
                      <ListChecks className="size-3.5" aria-hidden="true" />1
                    </span>
                    <span>
                      建项时在「项目可用引擎池」勾选 <span className="font-medium">TRAE 桌面端桥接</span>
                      ；总控仍由原生 ACP CLI 担任。
                    </span>
                  </li>
                  <li className="flex items-start gap-2">
                    <span className="mt-0.5 inline-flex shrink-0 items-center gap-1 font-mono text-[10px] tabular-nums text-muted-foreground">
                      <ClipboardCopy className="size-3.5" aria-hidden="true" />2
                    </span>
                    <span>
                      总控派发 TRAE 任务后，在右侧「派单进度」点开该任务卡的「进展与验收」，一键复制隔离
                      Worktree 路径、会话级 MCP 桥接 JSON（粘贴到 TRAE 官方 MCP 设置）与任务派单指令。
                    </span>
                  </li>
                  <li className="flex items-start gap-2">
                    <span className="mt-0.5 inline-flex shrink-0 items-center gap-1 font-mono text-[10px] tabular-nums text-muted-foreground">
                      <GitBranch className="size-3.5" aria-hidden="true" />3
                    </span>
                    <span>
                      在 TRAE 完成代码编写与本地 <span className="font-mono">git commit</span> 后，经 MCP{' '}
                      <span className="font-mono">task_submit_handoff</span>{' '}
                      或工作台「提交交接单」按钮即可自动进入验证 → 总控验收 → 原子合入闭环。
                    </span>
                  </li>
                </ol>
                <CodeBlock
                  language="json"
                  title="只读示例模板（请勿填写真实令牌）"
                  code={TRAE_BRIDGE_TEMPLATE}
                  copyable={false}
                  actions={
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() => onCopyTemplate?.()}
                      data-testid="trae-guide-copy-template"
                    >
                      {templateCopied ? (
                        <Check aria-hidden="true" />
                      ) : (
                        <ClipboardCopy aria-hidden="true" />
                      )}
                      {templateCopied ? '已复制' : '复制示例模板'}
                    </Button>
                  }
                  data-testid="trae-bridge-guide-template"
                />
              </CardContent>
            </Card>
          )}
        </div>
      )}
    </Card>
  );
}

export function CliSettingsView() {
  const {
    runtime,
    state,
    connection,
    openConnectDialog,
    notify,
    selectedProjectId,
    newProjectDraft,
    setNewProjectDraft,
    returnToNewProjectFromSettings,
  } = useWorkspace();
  const project = selectedProjectId ? state.snapshot.projects[selectedProjectId] : undefined;
  const [catalog, setCatalog] = React.useState<ProviderCatalogEntry[]>([]);
  const [leaderboard, setLeaderboard] = React.useState<LeaderboardSnapshot | null>(null);
  const [health, setHealth] = React.useState<HealthResponse | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [syncing, setSyncing] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [syncMessage, setSyncMessage] = React.useState<string | null>(null);
  const [leaderboardFilter, setLeaderboardFilter] = React.useState<'matched' | 'all'>('matched');
  const [templateCopied, setTemplateCopied] = React.useState(false);
  const [expandedIds, setExpandedIds] = React.useState<Set<CliProviderId>>(() => new Set());
  const [advancedOpen, setAdvancedOpen] = React.useState(false);
  const [desktopInfo, setDesktopInfo] = React.useState<DesktopAppInfo | null>(null);
  const [updateState, setUpdateState] = React.useState<DesktopUpdateState | null>(null);
  const [updateActionBusy, setUpdateActionBusy] = React.useState(false);
  const [installSpecs, setInstallSpecs] = React.useState<Record<string, ProviderInstallSpec>>({});
  const [installJobs, setInstallJobs] = React.useState<Record<string, ProviderInstallJob>>({});
  const installTimersRef = React.useRef<Map<string, ReturnType<typeof setInterval>>>(new Map());
  const notifiedJobsRef = React.useRef<Set<string>>(new Set());

  React.useEffect(() => {
    const desktop = getDesktopBridge();
    if (!desktop) return;
    let cancelled = false;
    void desktop
      .getAppInfo()
      .then((info) => {
        if (!cancelled) setDesktopInfo(info);
      })
      .catch(() => undefined);
    const updater = desktop.updater;
    let unsubscribe: (() => void) | undefined;
    if (updater) {
      void updater
        .getState()
        .then((initial) => {
          if (!cancelled) setUpdateState(initial);
        })
        .catch(() => undefined);
      unsubscribe = updater.onStateChange((next) => {
        if (!cancelled) setUpdateState(next);
      });
    }
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, []);

  const handleManualCheckUpdate = React.useCallback(async () => {
    const updater = getDesktopBridge()?.updater;
    if (!updater) return;
    setUpdateActionBusy(true);
    try {
      const next = await updater.check({ manual: true });
      setUpdateState(next);
    } catch (err) {
      notify('error', `检查更新失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setUpdateActionBusy(false);
    }
  }, [notify]);

  const handleToggleAutoCheckUpdate = React.useCallback(async () => {
    const updater = getDesktopBridge()?.updater;
    if (!updater || !updateState) return;
    setUpdateActionBusy(true);
    try {
      const next = await updater.setAutoCheck(!updateState.autoCheckEnabled);
      setUpdateState(next);
    } catch (err) {
      notify('error', `保存自动检查设置失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setUpdateActionBusy(false);
    }
  }, [notify, updateState]);

  const handleSettingsStartDownload = React.useCallback(async () => {
    const updater = getDesktopBridge()?.updater;
    if (!updater) return;
    setUpdateActionBusy(true);
    try {
      const next = await updater.download();
      setUpdateState(next);
    } catch (err) {
      notify('error', `下载更新失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setUpdateActionBusy(false);
    }
  }, [notify]);

  const handleSettingsInstallAndRestart = React.useCallback(async () => {
    const updater = getDesktopBridge()?.updater;
    if (!updater) return;
    setUpdateActionBusy(true);
    try {
      const result = await updater.installAndRestart();
      if (!result.ok && result.error) {
        notify('error', `启动更新安装失败：${result.error}`);
      }
    } catch (err) {
      notify('error', `启动更新安装失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setUpdateActionBusy(false);
    }
  }, [notify]);

  const handleSettingsClearSkipped = React.useCallback(async () => {
    const updater = getDesktopBridge()?.updater;
    if (!updater) return;
    setUpdateActionBusy(true);
    try {
      const next = await updater.skipVersion('');
      setUpdateState(next);
      notify('success', '已取消跳过该版本');
    } catch (err) {
      notify('error', `取消跳过版本失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setUpdateActionBusy(false);
    }
  }, [notify]);

  // 外部集成与凭据安全（GitHub & Linear）
  const [integrationStatus, setIntegrationStatus] = React.useState<IntegrationStatus | null>(null);
  const [integrationLoading, setIntegrationLoading] = React.useState(false);
  const [integrationError, setIntegrationError] = React.useState<string | null>(null);
  const [linearKeyInput, setLinearKeyInput] = React.useState('');
  const [linearBusy, setLinearBusy] = React.useState<'save' | 'test' | 'clear' | null>(null);
  const [linearMessage, setLinearMessage] = React.useState<string | null>(null);
  const [linearError, setLinearError] = React.useState<string | null>(null);
  const [linearViewer, setLinearViewer] = React.useState<{ name?: string; email?: string } | null>(
    null,
  );
  const [linearTeams, setLinearTeams] = React.useState<LinearTeamInfo[]>([]);
  const [confirmClearLinear, setConfirmClearLinear] = React.useState(false);
  const [githubRepoInput, setGithubRepoInput] = React.useState(project?.githubRepo ?? '');
  const [linearTeamInput, setLinearTeamInput] = React.useState(project?.linearTeamId ?? '');
  const [autoWriteback, setAutoWriteback] = React.useState(project?.autoWritebackLinear ?? false);
  const [bindingBusy, setBindingBusy] = React.useState(false);

  const loadIntegrationStatus = React.useCallback(async () => {
    if (typeof runtime.getIntegrationStatus !== 'function') return;
    setIntegrationLoading(true);
    setIntegrationError(null);
    try {
      const response = await runtime.getIntegrationStatus();
      const status = response.status ?? null;
      setIntegrationStatus(status);
      if (status?.linear.viewerName || status?.linear.viewerEmail) {
        setLinearViewer({
          ...(status.linear.viewerName ? { name: status.linear.viewerName } : {}),
          ...(status.linear.viewerEmail ? { email: status.linear.viewerEmail } : {}),
        });
      }
      if (status?.linear.teams) setLinearTeams(status.linear.teams);
    } catch (err) {
      setIntegrationError(err instanceof Error ? err.message : String(err));
    } finally {
      setIntegrationLoading(false);
    }
  }, [runtime]);

  React.useEffect(() => {
    void loadIntegrationStatus();
  }, [loadIntegrationStatus]);

  React.useEffect(() => {
    setGithubRepoInput(project?.githubRepo ?? '');
    setLinearTeamInput(project?.linearTeamId ?? '');
    setAutoWriteback(project?.autoWritebackLinear ?? false);
  }, [project?.id, project?.githubRepo, project?.linearTeamId, project?.autoWritebackLinear]);

  const handleSaveLinear = async () => {
    const key = linearKeyInput.trim();
    if (!key) {
      setLinearError('请先输入 Linear 个人 API Key');
      return;
    }
    if (typeof runtime.configureLinear !== 'function') {
      setLinearError('当前客户端不支持配置 Linear 凭据');
      return;
    }
    setLinearBusy('save');
    setLinearError(null);
    setLinearMessage(null);
    try {
      const response = await runtime.configureLinear({ apiKey: key, test: true });
      // 保存成功后立即清空密码输入框，界面绝不保留明文 Key
      setLinearKeyInput('');
      const status = response.status ?? null;
      setIntegrationStatus(status);
      if (status?.linear.viewerName || status?.linear.viewerEmail) {
        setLinearViewer({
          ...(status.linear.viewerName ? { name: status.linear.viewerName } : {}),
          ...(status.linear.viewerEmail ? { email: status.linear.viewerEmail } : {}),
        });
      }
      if (status?.linear.teams) setLinearTeams(status.linear.teams);
      if (status?.linear.error) {
        setLinearError(`已加密保存，但连通测试失败：${status.linear.error}`);
        notify('error', `Linear 连通测试失败：${status.linear.error}`);
      } else {
        const viewerName = status?.linear.viewerName ?? linearViewer?.name;
        setLinearMessage(
          `已使用 Windows DPAPI 加密保存并测试连通${viewerName ? `：${viewerName}` : ''}`,
        );
        notify('success', 'Linear API Key 已加密保存并测试连通');
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setLinearError(`保存 Linear 凭据失败：${message}`);
      notify('error', `保存 Linear 凭据失败：${message}`);
    } finally {
      setLinearBusy(null);
    }
  };

  const handleTestLinear = async () => {
    if (typeof runtime.testLinearConnection !== 'function') {
      setLinearError('当前客户端不支持测试 Linear 连通');
      return;
    }
    setLinearBusy('test');
    setLinearError(null);
    setLinearMessage(null);
    try {
      const response = await runtime.testLinearConnection();
      const teams = response.teams ?? [];
      setLinearViewer(response.viewer ?? null);
      setLinearTeams(teams);
      setLinearMessage(
        `连通成功：${response.viewer?.name ?? '已认证'}，可见团队 ${teams.length} 个`,
      );
      notify('success', 'Linear 连通测试成功');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setLinearError(`连通测试失败：${message}`);
      notify('error', `连通测试失败：${message}`);
    } finally {
      setLinearBusy(null);
    }
  };

  const handleClearLinear = async () => {
    if (typeof runtime.configureLinear !== 'function') {
      setLinearError('当前客户端不支持配置 Linear 凭据');
      return;
    }
    setLinearBusy('clear');
    setLinearError(null);
    setLinearMessage(null);
    try {
      const response = await runtime.configureLinear({ clear: true });
      setIntegrationStatus(response.status ?? null);
      setLinearKeyInput('');
      setLinearViewer(null);
      setLinearTeams([]);
      setConfirmClearLinear(false);
      setLinearMessage('已清除本机加密保存的 Linear 凭据');
      notify('success', '已清除 Linear 凭据');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setLinearError(`清除 Linear 凭据失败：${message}`);
      notify('error', `清除 Linear 凭据失败：${message}`);
    } finally {
      setLinearBusy(null);
    }
  };

  const handleSaveBinding = async () => {
    if (!project) return;
    if (typeof runtime.updateProjectIntegrations !== 'function') {
      setIntegrationError('当前客户端不支持更新项目集成绑定');
      return;
    }
    setBindingBusy(true);
    setIntegrationError(null);
    try {
      const repo = githubRepoInput.trim();
      const team = linearTeamInput.trim();
      await runtime.updateProjectIntegrations(project.id, {
        githubRepo: repo ? repo : null,
        linearTeamId: team ? team : null,
        autoWritebackLinear: autoWriteback,
      });
      notify('success', '项目集成绑定已保存');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setIntegrationError(`保存项目绑定失败：${message}`);
      notify('error', `保存项目绑定失败：${message}`);
    } finally {
      setBindingBusy(false);
    }
  };

  const loadAll = React.useCallback(
    async (refresh: boolean, isCancelled: () => boolean = () => false) => {
      setLoading(true);
      setError(null);
      try {
        const catalogPromise = Promise.resolve().then(() =>
          refresh ? runtime.getProviderCatalog({ refresh: true }) : runtime.getProviderCatalog(),
        );
        const leaderboardPromise = Promise.resolve()
          .then(() => runtime.getCodingLeaderboard())
          .catch(() => null);
        const healthPromise = Promise.resolve().then(() => runtime.getHealth());
        const [catalogResponse, leaderboardResponse, healthResponse] = await Promise.all([
          catalogPromise,
          leaderboardPromise,
          healthPromise,
        ]);
        if (isCancelled()) return;
        setCatalog(
          catalogResponse && Array.isArray(catalogResponse.providers)
            ? catalogResponse.providers
            : [],
        );
        if (leaderboardResponse?.leaderboard) {
          setLeaderboard(leaderboardResponse.leaderboard);
        }
        setHealth(healthResponse);
      } catch (err) {
        if (isCancelled()) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!isCancelled()) setLoading(false);
      }
    },
    [runtime],
  );

  const stopInstallPolling = React.useCallback((providerId: string) => {
    const timer = installTimersRef.current.get(providerId);
    if (timer) {
      clearInterval(timer);
      installTimersRef.current.delete(providerId);
    }
  }, []);

  React.useEffect(() => {
    let cancelled = false;
    if (typeof runtime.getProviderInstallSpecs === 'function') {
      void runtime
        .getProviderInstallSpecs()
        .then((res) => {
          if (!cancelled && Array.isArray(res?.specs)) {
            setInstallSpecs(Object.fromEntries(res.specs.map((spec) => [spec.providerId, spec])));
          }
        })
        .catch(() => undefined);
    }
    const timers = installTimersRef.current;
    return () => {
      cancelled = true;
      for (const timer of timers.values()) clearInterval(timer);
      timers.clear();
    };
  }, [runtime]);

  const applyInstallJob = React.useCallback(
    (providerId: CliProviderId, job: ProviderInstallJob) => {
      setInstallJobs((prev) => ({ ...prev, [providerId]: job }));
      if (job.status === 'running') return;
      stopInstallPolling(providerId);
      if (job.status === 'succeeded' && !notifiedJobsRef.current.has(job.id)) {
        notifiedJobsRef.current.add(job.id);
        void loadAll(true);
        notify(
          'success',
          '安装完成并已重新探测；如需账号登录可在终端运行对应命令完成授权',
        );
      }
    },
    [loadAll, notify, stopInstallPolling],
  );

  const handleStartInstall = React.useCallback(
    async (providerId: CliProviderId, variant: ProviderInstallVariant = 'default') => {
      if (typeof runtime.startProviderInstall !== 'function') return;
      stopInstallPolling(providerId);
      try {
        const res = await runtime.startProviderInstall(providerId, variant);
        const job = res?.job;
        if (!job) throw new Error('服务端未返回安装任务');
        applyInstallJob(providerId, job);
        if (job.status === 'running' && typeof runtime.getProviderInstallJob === 'function') {
          let inFlight = false;
          const poll = async () => {
            if (inFlight) return;
            inFlight = true;
            try {
              const polled = await runtime.getProviderInstallJob(job.id);
              if (polled?.job) applyInstallJob(providerId, polled.job);
            } catch {
              // 瞬时轮询异常保留当前进度，下一周期继续
            } finally {
              inFlight = false;
            }
          };
          installTimersRef.current.set(providerId, setInterval(() => void poll(), 800));
          void poll();
        }
      } catch (err) {
        notify('error', err instanceof Error ? err.message : String(err));
      }
    },
    [applyInstallJob, notify, runtime, stopInstallPolling],
  );

  const handleCancelInstall = React.useCallback(
    async (providerId: CliProviderId) => {
      const job = installJobs[providerId];
      if (!job || job.status !== 'running') return;
      try {
        if (typeof runtime.cancelProviderInstall === 'function') {
          const res = await runtime.cancelProviderInstall(job.id);
          if (res?.job) {
            applyInstallJob(providerId, res.job);
            return;
          }
        }
        stopInstallPolling(providerId);
      } catch (err) {
        notify('error', err instanceof Error ? err.message : String(err));
      }
    },
    [applyInstallJob, installJobs, notify, runtime, stopInstallPolling],
  );

  const dismissInstallLog = React.useCallback(
    (providerId: CliProviderId) => {
      stopInstallPolling(providerId);
      setInstallJobs((prev) => {
        const next = { ...prev };
        delete next[providerId];
        return next;
      });
    },
    [stopInstallPolling],
  );

  const strategyProbes = React.useMemo<StrategyProviderProbe[]>(
    () =>
      collectKnownProviderIds(catalog, state.snapshot).map((providerId) => {
        const entry = catalog.find((item) => item.providerId === providerId);
        const custom = state.snapshot.customAcpProviders?.[providerId];
        const apiChannel = state.snapshot.apiProviders?.[providerId];
        return {
          providerId,
          available: entry ? entry.available : custom ? custom.enabled : apiChannel ? apiChannel.enabled : null,
          runtimeKind:
            entry?.runtimeKind ??
            (apiChannel ? 'api-agent' : custom ? 'acp-cli' : undefined),
          supportsCoordinator:
            entry?.supportsCoordinator ?? (apiChannel || custom ? true : undefined),
          version: entry?.version,
          error: entry?.error,
        };
      }),
    [catalog, state.snapshot],
  );

  React.useEffect(() => {
    let cancelled = false;
    void loadAll(false, () => cancelled);
    return () => {
      cancelled = true;
    };
  }, [loadAll]);

  const handleSyncLeaderboard = async () => {
    if (syncing) return;
    setSyncing(true);
    setSyncMessage(null);
    try {
      if (typeof runtime.syncCodingLeaderboard !== 'function') {
        throw new Error('当前客户端不支持同步榜单');
      }
      const response = await runtime.syncCodingLeaderboard();
      if (response?.leaderboard) {
        setLeaderboard(response.leaderboard);
      }
      if (response?.synced) {
        notify('success', 'AIHOT 编程榜已同步');
      } else {
        const reason = sanitizeErrorText(response?.error) ?? '已回退本地缓存';
        const message = response?.rateLimitedUntil
          ? `上游限流，已回退本地缓存，将于 ${formatDateTime(response.rateLimitedUntil)} 后重试`
          : `同步未完成：${reason}`;
        setSyncMessage(message);
        notify('error', `同步榜单失败：${reason}`);
      }
    } catch (err) {
      const reason =
        sanitizeErrorText(err instanceof Error ? err.message : String(err)) ?? '未知错误';
      setSyncMessage(`同步失败：${reason}`);
      notify('error', `同步榜单失败：${reason}`);
    } finally {
      setSyncing(false);
    }
  };

  const reconnect = () => {
    runtime.stop();
    runtime.start();
    notify('info', '已尝试重新连接本地服务');
  };

  const handleCopyTemplate = async () => {
    const copied = await copyTextToClipboard(TRAE_BRIDGE_TEMPLATE);
    if (copied) {
      setTemplateCopied(true);
      window.setTimeout(() => setTemplateCopied(false), 1500);
      notify('success', '已复制 TRAE MCP 示例模板');
    } else {
      notify('error', '复制失败，请手动选择示例配置复制');
    }
  };

  const allProviders = React.useMemo<ProviderCatalogEntry[]>(() => {
    const ids = collectKnownProviderIds(catalog, state.snapshot).filter(
      (providerId) => !isApiProviderId(providerId),
    );
    return ids.map((providerId) => {
      const entry = catalog.find((item) => item.providerId === providerId);
      if (entry) return entry;
      const custom = state.snapshot.customAcpProviders?.[providerId];
      return {
        providerId,
        displayName: custom?.name,
        available: custom ? custom.enabled : false,
        acpSupported: Boolean(custom),
        probeSource: 'unavailable',
        runtimeKind: custom ? 'acp-cli' : providerId === 'trae' ? 'client-bridge' : 'acp-cli',
        supportsCoordinator: custom ? true : providerId !== 'trae',
        models: [],
        supportedEfforts: defaultEffortsForProvider(providerId),
        probedAt: custom?.updatedAt ?? new Date(0).toISOString(),
      };
    });
  }, [catalog, state.snapshot]);

  const isEffectivelyAvailable = React.useCallback(
    (entry: ProviderCatalogEntry) => {
      const custom = state.snapshot.customAcpProviders?.[entry.providerId];
      if (custom && !custom.enabled) return false;
      return entry.available;
    },
    [state.snapshot],
  );

  const sortAvailableFirst = React.useCallback(
    (list: ProviderCatalogEntry[]) =>
      list
        .map((entry, index) => ({ entry, index }))
        .sort(
          (a, b) =>
            Number(isEffectivelyAvailable(b.entry)) - Number(isEffectivelyAvailable(a.entry)) ||
            a.index - b.index,
        )
        .map((item) => item.entry),
    [isEffectivelyAvailable],
  );

  const acpProviders = React.useMemo(
    () =>
      sortAvailableFirst(
        allProviders.filter((entry) => providerRuntimeKind(entry.providerId, entry) !== 'client-bridge'),
      ),
    [allProviders, sortAvailableFirst],
  );
  const bridgeProviders = React.useMemo(
    () =>
      sortAvailableFirst(
        allProviders.filter((entry) => providerRuntimeKind(entry.providerId, entry) === 'client-bridge'),
      ),
    [allProviders, sortAvailableFirst],
  );

  const acpAvailableCount = acpProviders.filter((entry) => isEffectivelyAvailable(entry)).length;

  const toggleCardExpanded = React.useCallback((providerId: CliProviderId) => {
    setExpandedIds((previous) => {
      const next = new Set(previous);
      if (next.has(providerId)) next.delete(providerId);
      else next.add(providerId);
      return next;
    });
  }, []);

  const matchedByRank = React.useMemo(() => buildLocalMatchesByRank(catalog), [catalog]);
  const matchedRanks = React.useMemo(() => new Set(matchedByRank.keys()), [matchedByRank]);
  const matchedModelCount = React.useMemo(() => {
    let count = 0;
    for (const entry of catalog) {
      if (!entry.available) continue;
      count += entry.models.filter((model) => model.aihotRank !== undefined).length;
    }
    return count;
  }, [catalog]);
  const visibleEntries = React.useMemo(
    () =>
      leaderboard
        ? filterLeaderboardEntries(leaderboard.entries, matchedRanks, leaderboardFilter)
        : [],
    [leaderboard, matchedRanks, leaderboardFilter],
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="cli-settings-view">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border bg-canvas px-4">
        <Settings2 className="size-3.5 text-muted-foreground" aria-hidden="true" />
        <span className="text-xs font-semibold text-foreground">引擎与模型</span>
        <span className="min-w-0 truncate text-[11px] text-muted-foreground">
          管理本机已安装的 AI 编程工具、模型清单与性能排行参考
        </span>
        <Button
          variant="outline"
          size="sm"
          className="ml-auto"
          onClick={() => void loadAll(true)}
          disabled={loading}
          data-testid="settings-refresh"
        >
          {loading ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}
          重新探测
        </Button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto sb-scroll p-4">
        <div className="mx-auto flex max-w-5xl flex-col gap-4">
          {newProjectDraft?.returnToNewProject && (
            <div
              className="flex flex-wrap items-center gap-2 rounded-xl border border-accent/40 bg-accent/10 px-3 py-2 text-xs text-foreground"
              data-testid="settings-return-new-project-banner"
            >
              <span className="min-w-0 flex-1 text-[11px]">
                已保留「新建项目」草稿（{newProjectDraft.name.trim() || newProjectDraft.repoPath || '未命名项目'}），调整完策略后可一键返回继续创建
              </span>
              <Button
                type="button"
                size="sm"
                onClick={() => returnToNewProjectFromSettings()}
                data-testid="settings-return-new-project-button"
              >
                返回新建项目
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="关闭草稿返回提示"
                onClick={() =>
                  setNewProjectDraft({ ...newProjectDraft, returnToNewProject: false })
                }
                data-testid="settings-dismiss-draft-banner"
              >
                <X aria-hidden="true" />
              </Button>
            </div>
          )}

          {error && (
            <div className="rounded-xl border border-destructive/30 bg-destructive/8 px-3 py-2 text-[11px] text-destructive">
              探测失败：{error}
            </div>
          )}

          <CollaborationStrategySection
            catalog={catalog}
            probes={strategyProbes}
            loading={loading}
            onRefreshCatalog={() => loadAll(true)}
          />

          <ApiProvidersSection catalog={catalog} onCatalogChanged={() => loadAll(true)} />

          <section className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="min-w-0 flex-1">
                <div className="text-xs font-semibold text-foreground">本机已安装引擎与模型</div>
                <div className="text-[11px] text-muted-foreground">
                  默认折叠展示全部 11 家内置引擎与自定义 ACP 状态，点击「查看详情」展开探测详情与接入指引。
                </div>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() =>
                  setExpandedIds(
                    expandedIds.size === allProviders.length
                      ? new Set()
                      : new Set(allProviders.map((entry) => entry.providerId)),
                  )
                }
                data-testid="provider-expand-all-toggle"
              >
                {expandedIds.size === allProviders.length ? '全部收起' : '展开全部'}
              </Button>
            </div>

            {catalog.length === 0 && loading && (
              <div className="flex items-center gap-2 rounded-lg border border-border bg-card px-3 py-4 text-[11px] text-muted-foreground">
                <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                正在探测本机已安装引擎与模型…
              </div>
            )}

            <div className="flex flex-col gap-2" data-testid="provider-group-acp">
              <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-semibold text-foreground">
                <Cpu className="size-3.5 text-muted-foreground" aria-hidden="true" />
                CLI 编程引擎（原生 ACP / 双模无头）
                <Badge variant="secondary" className="tabular-nums">
                  可用 {acpAvailableCount} / 共 {acpProviders.length} 个
                </Badge>
              </div>
              <div className="grid items-start gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {acpProviders.map((provider) => {
                  const custom = state.snapshot.customAcpProviders?.[provider.providerId];
                  return (
                    <ProviderCard
                      key={provider.providerId}
                      provider={provider}
                      displayName={resolveProviderDisplayName(provider.providerId, state.snapshot, catalog)}
                      disabled={custom ? !custom.enabled : false}
                      expanded={expandedIds.has(provider.providerId)}
                      onToggle={() => toggleCardExpanded(provider.providerId)}
                      templateCopied={templateCopied}
                      onCopyTemplate={() => void handleCopyTemplate()}
                      installSpec={installSpecs[provider.providerId]}
                      installJob={installJobs[provider.providerId]}
                      onInstall={(variant) =>
                        void handleStartInstall(provider.providerId, variant)
                      }
                      onCancelInstall={() => void handleCancelInstall(provider.providerId)}
                      onDismissInstall={() => dismissInstallLog(provider.providerId)}
                    />
                  );
                })}
              </div>
            </div>

            <div className="flex flex-col gap-2" data-testid="provider-group-bridge">
              <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-semibold text-foreground">
                <Monitor className="size-3.5 text-muted-foreground" aria-hidden="true" />
                客户端桥接引擎（合规执行，不可任总控）
                <Badge variant="secondary" className="tabular-nums">
                  可用 {bridgeProviders.filter((entry) => isEffectivelyAvailable(entry)).length} / 共 {bridgeProviders.length} 个
                </Badge>
              </div>
              <div className="grid items-start gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {bridgeProviders.map((provider) => (
                  <ProviderCard
                    key={provider.providerId}
                    provider={provider}
                    displayName={resolveProviderDisplayName(provider.providerId, state.snapshot, catalog)}
                    expanded={expandedIds.has(provider.providerId)}
                    onToggle={() => toggleCardExpanded(provider.providerId)}
                    templateCopied={templateCopied}
                    onCopyTemplate={() => void handleCopyTemplate()}
                    installSpec={installSpecs[provider.providerId]}
                    installJob={installJobs[provider.providerId]}
                    onInstall={(variant) => void handleStartInstall(provider.providerId, variant)}
                    onCancelInstall={() => void handleCancelInstall(provider.providerId)}
                    onDismissInstall={() => dismissInstallLog(provider.providerId)}
                  />
                ))}
              </div>
            </div>

            <CustomAcpProvidersCard catalog={catalog} onCatalogChanged={() => loadAll(true)} />
          </section>

          <section className="flex flex-col gap-2" data-testid="leaderboard-section">
            <div className="flex flex-wrap items-start gap-2">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  <Trophy className="size-3.5 text-muted-foreground" aria-hidden="true" />
                  AIHOT 编程大模型排行榜（总控派单性能参考）
                </div>
                <div className="text-[11px] text-muted-foreground">
                  总控派单时按编程榜得分、Credit 倍率与本机可用模型白名单综合选择性价比最优的执行模型。
                </div>
              </div>
              <Button
                size="sm"
                onClick={() => void handleSyncLeaderboard()}
                disabled={syncing || loading}
                data-testid="leaderboard-sync-button"
              >
                {syncing ? (
                  <LoaderCircle className="animate-spin" aria-hidden="true" />
                ) : (
                  <RefreshCw aria-hidden="true" />
                )}
                立即同步榜单
              </Button>
            </div>
            <Card>
              <CardHeader className="pb-2">
                <div className="flex flex-wrap items-center gap-2 text-[11px]">
                  <Badge
                    variant={leaderboard?.stale ? 'outline' : 'success'}
                    data-testid="leaderboard-status-badge"
                  >
                    {leaderboard ? (leaderboard.stale ? '缓存回退' : '已同步') : '未加载'}
                  </Badge>
                  <span className="text-muted-foreground">
                    榜单更新：
                    <span className="font-mono text-foreground" data-testid="leaderboard-updated-at">
                      {leaderboard?.updatedAtSource ?? '—'}
                    </span>
                  </span>
                  <span className="text-muted-foreground">
                    本地拉取：
                    <span className="font-mono text-foreground">
                      {leaderboard ? formatDateTime(leaderboard.fetchedAt) : '—'}
                    </span>
                  </span>
                  <Badge variant="secondary" className="tabular-nums" data-testid="leaderboard-total-count">
                    共 {leaderboard?.entries.length ?? 0} 个模型
                  </Badge>
                  <Badge variant="accent" className="tabular-nums" data-testid="leaderboard-matched-count">
                    本机已匹配 {matchedModelCount} 个
                  </Badge>
                </div>
                {syncMessage && (
                  <div
                    className="mt-1 rounded-xl border border-destructive/30 bg-destructive/8 px-2 py-1.5 text-[11px] text-destructive"
                    data-testid="leaderboard-sync-error"
                  >
                    {syncMessage}
                  </div>
                )}
              </CardHeader>
              <CardContent className="flex flex-col gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <ToggleGroup
                    type="single"
                    value={leaderboardFilter}
                    onValueChange={(value) => {
                      if (value === 'matched' || value === 'all') setLeaderboardFilter(value);
                    }}
                    aria-label="榜单筛选"
                    data-testid="leaderboard-filter"
                  >
                    <ToggleGroupItem value="matched" data-testid="leaderboard-filter-matched">
                      <ListFilter aria-hidden="true" />
                      仅看本机已匹配模型
                    </ToggleGroupItem>
                    <ToggleGroupItem value="all" data-testid="leaderboard-filter-all">
                      全部 Top 30
                    </ToggleGroupItem>
                  </ToggleGroup>
                  <span className="text-[10px] text-muted-foreground">
                    本机可用 CLI 与 Credit 倍率已高亮标注
                  </span>
                </div>
                <div
                  className="overflow-x-auto sb-scroll rounded-xl border border-border"
                  data-testid="leaderboard-table"
                >
                  <table className="w-full min-w-[640px] border-collapse text-[11px]">
                    <thead>
                      <tr className="border-b border-border bg-muted/40 text-left text-[10px] font-medium text-muted-foreground">
                        <th className="w-14 px-2.5 py-1.5 text-right">名次</th>
                        <th className="px-2.5 py-1.5">模型</th>
                        <th className="px-2.5 py-1.5">厂商</th>
                        <th className="w-24 px-2.5 py-1.5 text-right">AIHOT 编程分</th>
                        <th className="px-2.5 py-1.5">本机可用 CLI 与 Credit 倍率</th>
                      </tr>
                    </thead>
                    <tbody>
                      {visibleEntries.length === 0 ? (
                        <tr>
                          <td
                            colSpan={5}
                            className="px-3 py-5 text-center text-[11px] text-muted-foreground"
                          >
                            {leaderboard && leaderboard.entries.length > 0
                              ? '本机暂无已匹配模型，可切换到「全部 Top 30」查看榜单或点击「立即同步榜单」。'
                              : '暂无榜单数据，请点击「立即同步榜单」获取最新编程大模型排名。'}
                          </td>
                        </tr>
                      ) : (
                        visibleEntries.map((entry) => {
                          const matches = matchedByRank.get(entry.rank) ?? [];
                          const isMatched = matches.length > 0;
                          return (
                            <tr
                              key={`${entry.rank}-${entry.model}`}
                              data-testid={`leaderboard-row-${entry.rank}`}
                              data-matched={isMatched ? 'true' : 'false'}
                              className={cn(
                                'border-b border-border last:border-b-0',
                                isMatched ? 'bg-accent/5' : 'bg-transparent',
                              )}
                            >
                              <td className="px-2.5 py-1.5 text-right font-mono tabular-nums text-muted-foreground">
                                #{entry.rank}
                              </td>
                              <td className="px-2.5 py-1.5 font-medium text-foreground">
                                {entry.model}
                              </td>
                              <td className="px-2.5 py-1.5 text-muted-foreground">
                                {entry.vendor}
                              </td>
                              <td className="px-2.5 py-1.5 text-right font-mono tabular-nums text-foreground">
                                {formatScore(entry.score)}
                              </td>
                              <td className="px-2.5 py-1.5">
                                {matches.length > 0 ? (
                                  <div className="flex flex-wrap items-center gap-1">
                                    {matches.map(({ providerId, model }) => (
                                      <span
                                        key={`${providerId}-${model.id}`}
                                        className="inline-flex items-center gap-1"
                                      >
                                        <ProviderTag providerId={providerId} />
                                        <span className="font-mono text-[10px] tabular-nums text-foreground">
                                          {creditShortLabel(model) ?? '—'}
                                        </span>
                                        <span className="text-[10px] text-muted-foreground">
                                          {model.name}
                                        </span>
                                      </span>
                                    ))}
                                  </div>
                                ) : (
                                  <span className="text-[10px] text-muted-foreground">—</span>
                                )}
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </CardContent>
            </Card>
          </section>

          {isDesktopApp() && getDesktopBridge()?.updater && (
            <section className="flex flex-col gap-2" data-testid="settings-app-update-section">
              <Card data-testid="settings-app-update-card">
                <CardContent className="flex flex-col gap-2.5 px-3.5 py-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                      <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                        <ArrowDownToLine
                          className="size-3.5 shrink-0 text-muted-foreground"
                          aria-hidden="true"
                        />
                        应用版本与更新
                      </span>
                      <Badge variant="outline" className="font-mono tabular-nums">
                        v{updateState?.currentVersion ?? desktopInfo?.version ?? '—'}
                      </Badge>
                      {updateState && (
                        <Badge variant="secondary">
                          {INSTALL_KIND_LABELS[updateState.installKind]}
                        </Badge>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        role="switch"
                        aria-checked={updateState?.autoCheckEnabled ?? true}
                        aria-label="启动时自动检查更新"
                        data-testid="settings-auto-check-toggle"
                        disabled={updateActionBusy || !updateState}
                        onClick={() => void handleToggleAutoCheckUpdate()}
                        className={cn(
                          'inline-flex h-7 items-center gap-1.5 rounded-full border px-2 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50',
                          (updateState?.autoCheckEnabled ?? true)
                            ? 'border-accent/40 bg-accent/15 text-foreground'
                            : 'border-border bg-muted/40 text-muted-foreground',
                        )}
                      >
                        <span
                          aria-hidden="true"
                          className={cn(
                            'inline-block size-2.5 rounded-full transition-colors',
                            (updateState?.autoCheckEnabled ?? true)
                              ? 'bg-accent-text'
                              : 'bg-muted-foreground/50',
                          )}
                        />
                        启动时自动检查
                      </button>

                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={
                          updateActionBusy ||
                          updateState?.status === 'checking' ||
                          updateState?.status === 'downloading' ||
                          updateState?.status === 'verifying' ||
                          updateState?.status === 'installing'
                        }
                        data-testid="settings-check-update-button"
                        onClick={() => void handleManualCheckUpdate()}
                      >
                        {updateState?.status === 'checking' ? (
                          <LoaderCircle className="animate-spin" aria-hidden="true" />
                        ) : (
                          <RefreshCw aria-hidden="true" />
                        )}
                        检查更新
                      </Button>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      {updateState?.status === 'checking' && <span>正在检查 GitHub 最新版本…</span>}
                      {updateState?.status === 'up-to-date' && (
                        <span className="text-foreground">已是最新版本</span>
                      )}
                      {updateState?.status === 'available' && (
                        <span className="font-medium text-foreground">
                          发现新版本 {updateState.latestVersion ? `v${updateState.latestVersion}` : ''}
                        </span>
                      )}
                      {updateState?.status === 'downloading' && (
                        <span className="font-mono tabular-nums text-foreground">
                          正在下载 {updateState.latestVersion ? `v${updateState.latestVersion}` : ''}（
                          {Math.round(updateState.percent ?? 0)}%）
                        </span>
                      )}
                      {updateState?.status === 'verifying' && (
                        <span className="text-foreground">正在校验安装包 SHA-256…</span>
                      )}
                      {updateState?.status === 'ready' && (
                        <span className="font-medium text-foreground">
                          新版本 {updateState.latestVersion ? `v${updateState.latestVersion}` : ''} 已校验就绪
                        </span>
                      )}
                      {updateState?.status === 'installing' && (
                        <span className="text-foreground">正在应用更新并重启…</span>
                      )}
                      {updateState?.status === 'error' && (
                        <span className="break-words text-destructive">
                          {updateState.errorMessage ?? '检查更新失败，请稍后重试'}
                        </span>
                      )}
                      {(!updateState || updateState.status === 'idle') && (
                        <span>
                          {updateState?.skippedVersion
                            ? `已跳过版本 v${updateState.skippedVersion}`
                            : '尚未执行手动检查'}
                        </span>
                      )}
                      {updateState?.checkedAt && (
                        <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                          上次检查：{formatDateTime(updateState.checkedAt)}
                        </span>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {updateState?.status === 'available' && updateState.installKind === 'nsis' && (
                        <Button
                          type="button"
                          size="xs"
                          disabled={updateActionBusy}
                          data-testid="settings-update-now-button"
                          onClick={() => void handleSettingsStartDownload()}
                        >
                          立即更新
                        </Button>
                      )}
                      {updateState?.status === 'available' && updateState.installKind !== 'nsis' && (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          data-testid="settings-open-release-button"
                          onClick={() =>
                            void getDesktopBridge()?.openExternal(
                              updateState.releaseUrl ?? DEFAULT_SWITCHBOARD_RELEASES_URL,
                            )
                          }
                        >
                          <ExternalLink className="size-3" aria-hidden="true" />
                          前往下载
                        </Button>
                      )}
                      {updateState?.status === 'ready' && updateState.installKind === 'nsis' && (
                        <Button
                          type="button"
                          size="xs"
                          disabled={updateActionBusy}
                          data-testid="settings-install-restart-button"
                          onClick={() => void handleSettingsInstallAndRestart()}
                        >
                          立即重启并安装
                        </Button>
                      )}
                      {updateState?.skippedVersion && (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          disabled={updateActionBusy}
                          data-testid="settings-clear-skip-button"
                          onClick={() => void handleSettingsClearSkipped()}
                        >
                          取消跳过
                        </Button>
                      )}
                    </div>
                  </div>
                </CardContent>
              </Card>
            </section>
          )}

          <section className="flex flex-col gap-2" data-testid="settings-advanced-section">
            <button
              type="button"
              onClick={() => setAdvancedOpen((open) => !open)}
              aria-expanded={advancedOpen}
              data-testid="settings-advanced-toggle"
              className="flex w-full items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2.5 text-left text-xs font-semibold text-foreground transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="flex min-w-0 items-center gap-2">
                <Settings2 className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="min-w-0 truncate">高级配置：外部集成（GitHub / Linear）与服务连接</span>
              </span>
              {advancedOpen ? (
                <ChevronUp className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              ) : (
                <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              )}
            </button>
          </section>

          {advancedOpen && (
            <>
          {isDesktopApp() && (
            <section
              data-testid="desktop-runtime-info"
              className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border border-border bg-card px-3 py-2 text-xs text-muted-foreground"
            >
              <span className="flex items-center gap-1.5 font-medium text-foreground">
                <Monitor className="size-3.5 text-muted-foreground" aria-hidden="true" />
                桌面客户端运行状态
              </span>
              <span data-testid="desktop-runtime-version" className="font-mono tabular-nums">
                版本 {desktopInfo ? `v${desktopInfo.version}` : '—'}
              </span>
              <span data-testid="desktop-runtime-port" className="font-mono tabular-nums">
                内置服务端口 {desktopInfo?.serverPort ?? '—'}
              </span>
              <span>关闭窗口将最小化至系统托盘常驻运行，可从托盘图标退出应用</span>
            </section>
          )}
          <section className="flex flex-col gap-2" data-testid="settings-integrations-section">
            <div className="flex flex-wrap items-start gap-2">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  <ShieldCheck className="size-3.5 text-muted-foreground" aria-hidden="true" />
                  外部集成与凭据安全（GitHub &amp; Linear）
                </div>
                <div className="text-[11px] text-muted-foreground">
                  GitHub 直接复用本机 gh auth 登录态，绝不篡改用户全局配置；Linear API Key 经 Windows DPAPI 加密保存在本机，界面与日志绝不出现明文密钥。
                </div>
              </div>
              <Button
                size="xs"
                variant="outline"
                onClick={() => void loadIntegrationStatus()}
                disabled={integrationLoading}
                data-testid="settings-integrations-refresh"
              >
                {integrationLoading ? (
                  <LoaderCircle className="animate-spin" aria-hidden="true" />
                ) : (
                  <RefreshCw aria-hidden="true" />
                )}
                重新探测
              </Button>
            </div>

            {integrationError && (
              <div
                className="rounded-xl border border-destructive/30 bg-destructive/8 px-2.5 py-1.5 text-[11px] text-destructive"
                data-testid="settings-integrations-error"
              >
                {integrationError}
              </div>
            )}

            <div className="grid gap-3 lg:grid-cols-2">
              <Card data-testid="settings-github-card">
                <CardHeader className="pb-2">
                  <CardTitle className="flex flex-wrap items-center gap-1.5 text-xs">
                    <GitBranch className="size-3.5 text-muted-foreground" aria-hidden="true" />
                    GitHub CLI（gh）
                    {integrationStatus?.github ? (
                      integrationStatus.github.available ? (
                        <Badge variant={integrationStatus.github.authenticated ? 'success' : 'destructive'}>
                          {integrationStatus.github.authenticated ? '已登录' : '未登录'}
                        </Badge>
                      ) : (
                        <Badge variant="outline">未安装</Badge>
                      )
                    ) : (
                      <Badge variant="outline">尚未探测</Badge>
                    )}
                  </CardTitle>
                  <CardDescription className="text-[11px]">
                    直接复用本机 gh auth 登录态，不写入任何凭据、不修改全局配置。
                  </CardDescription>
                </CardHeader>
                <CardContent className="flex flex-col gap-1.5">
                  {integrationStatus?.github ? (
                    <>
                      <InfoRow label="安装状态">
                        {integrationStatus.github.available ? '已安装' : '未安装或不可用'}
                      </InfoRow>
                      <InfoRow label="可执行路径" mono>
                        {integrationStatus.github.executablePath ?? '—'}
                      </InfoRow>
                      <InfoRow label="版本" mono>
                        {integrationStatus.github.version ?? '—'}
                      </InfoRow>
                      <InfoRow label="登录账号">
                        {integrationStatus.github.authenticated
                          ? integrationStatus.github.account ?? '已登录'
                          : '未登录（请在本机执行 gh auth login）'}
                      </InfoRow>
                      <InfoRow label="检测时间">
                        {formatDateTime(integrationStatus.github.checkedAt)}
                      </InfoRow>
                      {integrationStatus.github.error && (
                        <div className="rounded-xl border border-destructive/30 bg-destructive/8 px-2 py-1 text-[11px] break-words text-destructive">
                          {integrationStatus.github.error}
                        </div>
                      )}
                    </>
                  ) : (
                    <div className="text-[11px] text-muted-foreground">
                      点击「重新探测」检测本机 gh 安装与登录状态。
                    </div>
                  )}
                </CardContent>
              </Card>

              <Card data-testid="settings-linear-card">
                <CardHeader className="pb-2">
                  <CardTitle className="flex flex-wrap items-center gap-1.5 text-xs">
                    <KeyRound className="size-3.5 text-muted-foreground" aria-hidden="true" />
                    Linear 个人 API Key（Windows DPAPI 加密）
                    {integrationStatus?.linear ? (
                      integrationStatus.linear.configured ? (
                        <Badge variant="success">已加密配置</Badge>
                      ) : (
                        <Badge variant="outline">未配置</Badge>
                      )
                    ) : (
                      <Badge variant="outline">尚未探测</Badge>
                    )}
                  </CardTitle>
                  <CardDescription className="text-[11px]">
                    密钥仅以 Windows DPAPI 密文落盘，输入框保存后立即清空，任何界面与日志都不会回显明文。
                  </CardDescription>
                </CardHeader>
                <CardContent className="flex flex-col gap-2">
                  <div className="flex flex-col gap-1.5">
                    <InfoRow label="凭据状态">
                      {integrationStatus?.linear?.configured ? (
                        <span className="inline-flex flex-wrap items-center gap-1.5">
                          <span>已加密配置</span>
                          {integrationStatus.linear.maskedKeyHint && (
                            <Badge variant="outline" className="font-mono">
                              {integrationStatus.linear.maskedKeyHint}
                            </Badge>
                          )}
                        </span>
                      ) : (
                        '未配置'
                      )}
                    </InfoRow>
                    <InfoRow label="存储方式">
                      {integrationStatus?.linear?.storageKind === 'dpapi'
                        ? 'Windows DPAPI（当前用户隔离）'
                        : integrationStatus?.linear?.storageKind === 'custom'
                          ? '自定义加密存储'
                          : integrationStatus
                            ? '不可用'
                            : '尚未探测'}
                    </InfoRow>
                    {integrationStatus?.linear?.error && (
                      <div className="rounded-xl border border-destructive/30 bg-destructive/8 px-2 py-1 text-[11px] break-words text-destructive">
                        {integrationStatus.linear.error}
                      </div>
                    )}
                    {(linearViewer?.name || linearViewer?.email || integrationStatus?.linear?.viewerName) && (
                      <InfoRow label="当前账号">
                        {linearViewer?.name ?? integrationStatus?.linear?.viewerName ?? '已认证'}
                        {(linearViewer?.email ?? integrationStatus?.linear?.viewerEmail)
                          ? `（${linearViewer?.email ?? integrationStatus?.linear?.viewerEmail}）`
                          : ''}
                      </InfoRow>
                    )}
                    {(linearTeams.length > 0 || (integrationStatus?.linear?.teams?.length ?? 0) > 0) && (
                      <InfoRow label="可见团队">
                        {(() => {
                          const teams = linearTeams.length > 0 ? linearTeams : integrationStatus?.linear?.teams ?? [];
                          return `共 ${teams.length} 个：${teams
                            .map((team) => `${team.key} · ${team.name}`)
                            .join('、')}`;
                        })()}
                      </InfoRow>
                    )}
                  </div>

                  <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
                    Linear 个人 API Key
                    <Input
                      type="password"
                      data-testid="linear-api-key-input"
                      value={linearKeyInput}
                      onChange={(event) => setLinearKeyInput(event.target.value)}
                      placeholder="输入后点击「加密保存并测试」，保存成功立即清空"
                      autoComplete="off"
                      spellCheck={false}
                      className="h-8 font-mono text-[11px]"
                    />
                  </label>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      size="sm"
                      data-testid="linear-save-button"
                      disabled={linearBusy !== null}
                      onClick={() => void handleSaveLinear()}
                    >
                      {linearBusy === 'save' ? (
                        <LoaderCircle className="animate-spin" aria-hidden="true" />
                      ) : (
                        <Save aria-hidden="true" />
                      )}
                      加密保存并测试
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      data-testid="linear-test-button"
                      disabled={linearBusy !== null}
                      onClick={() => void handleTestLinear()}
                    >
                      {linearBusy === 'test' ? (
                        <LoaderCircle className="animate-spin" aria-hidden="true" />
                      ) : (
                        <PlugZap aria-hidden="true" />
                      )}
                      测试连通
                    </Button>
                    {!confirmClearLinear ? (
                      <Button
                        size="sm"
                        variant="outline"
                        data-testid="linear-clear-button"
                        disabled={linearBusy !== null || !integrationStatus?.linear?.configured}
                        onClick={() => setConfirmClearLinear(true)}
                      >
                        <Trash2 aria-hidden="true" />
                        清除凭据
                      </Button>
                    ) : (
                      <span
                        className="inline-flex flex-wrap items-center gap-1.5"
                        data-testid="linear-clear-confirm"
                      >
                        <span className="text-[11px] text-muted-foreground">
                          确认清除本机加密保存的 Linear 凭据？
                        </span>
                        <Button
                          size="xs"
                          variant="destructive"
                          data-testid="linear-clear-confirm-button"
                          disabled={linearBusy !== null}
                          onClick={() => void handleClearLinear()}
                        >
                          {linearBusy === 'clear' ? (
                            <LoaderCircle className="animate-spin" aria-hidden="true" />
                          ) : (
                            <Trash2 aria-hidden="true" />
                          )}
                          确认清除
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={linearBusy !== null}
                          onClick={() => setConfirmClearLinear(false)}
                        >
                          取消
                        </Button>
                      </span>
                    )}
                  </div>

                  {linearMessage && (
                    <div
                      className="flex items-start gap-1.5 rounded-xl border border-success/30 bg-success/8 px-2 py-1.5 text-[11px] text-foreground"
                      data-testid="linear-message"
                    >
                      <CheckCircle2
                        className="mt-0.5 size-3.5 shrink-0 text-success"
                        aria-hidden="true"
                      />
                      <span className="break-words">{linearMessage}</span>
                    </div>
                  )}
                  {linearError && (
                    <div
                      className="rounded-xl border border-destructive/30 bg-destructive/8 px-2 py-1.5 text-[11px] break-words text-destructive"
                      data-testid="linear-error"
                    >
                      {linearError}
                    </div>
                  )}
                </CardContent>
              </Card>
            </div>

            <Card data-testid="settings-project-integrations-card">
              <CardHeader className="pb-2">
                <CardTitle className="flex flex-wrap items-center gap-1.5 text-xs">
                  <FolderGit2 className="size-3.5 text-muted-foreground" aria-hidden="true" />
                  当前项目集成绑定
                  {project ? (
                    <Badge variant="outline">{project.name}</Badge>
                  ) : (
                    <Badge variant="outline">未选择项目</Badge>
                  )}
                </CardTitle>
                <CardDescription className="text-[11px]">
                  绑定 GitHub 仓库与 Linear 团队后，Issue &amp; PR 视图可直接拉取外部需求、一键提 PR 并自动回写进度。
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col gap-2">
                {!project ? (
                  <div className="text-[11px] text-muted-foreground">
                    请先在顶部选择一个项目，再配置该项目的集成绑定。
                  </div>
                ) : (
                  <>
                    <div className="grid gap-2 sm:grid-cols-2">
                      <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
                        GitHub 仓库（owner/repo）
                        <Input
                          data-testid="project-github-repo-input"
                          value={githubRepoInput}
                          onChange={(event) => setGithubRepoInput(event.target.value)}
                          placeholder="例如 acme/switchboard"
                          className="h-8 font-mono text-[11px]"
                        />
                      </label>
                      <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
                        Linear Team ID
                        <Input
                          data-testid="project-linear-team-input"
                          value={linearTeamInput}
                          onChange={(event) => setLinearTeamInput(event.target.value)}
                          placeholder="例如 t-eng（可留空）"
                          className="h-8 font-mono text-[11px]"
                        />
                      </label>
                    </div>

                    {linearTeams.length > 0 && (
                      <label className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                        快捷选择 Linear 团队
                        <Select
                          aria-label="快捷选择 Linear 团队"
                          data-testid="project-linear-team-select"
                          value={linearTeams.some((team) => team.id === linearTeamInput) ? linearTeamInput : ''}
                          onChange={(event) => setLinearTeamInput(event.target.value)}
                          className="w-56"
                        >
                          <option value="">不绑定 / 手动输入</option>
                          {linearTeams.map((team) => (
                            <option key={team.id} value={team.id}>
                              {team.key} · {team.name}
                            </option>
                          ))}
                        </Select>
                      </label>
                    )}

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        role="switch"
                        aria-checked={autoWriteback}
                        aria-label="自动回写 Linear"
                        data-testid="project-auto-writeback-toggle"
                        onClick={() => setAutoWriteback((value) => !value)}
                        className={cn(
                          'inline-flex h-6 items-center gap-1.5 rounded-full border px-1.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                          autoWriteback
                            ? 'border-accent/40 bg-accent/15 text-muted-foreground'
                            : 'border-border bg-muted/30 text-muted-foreground',
                        )}
                      >
                        <span
                          aria-hidden="true"
                          className={cn(
                            'inline-block size-3 rounded-full transition-colors',
                            autoWriteback ? 'bg-accent-text' : 'bg-muted-foreground/50',
                          )}
                        />
                        自动回写 Linear：{autoWriteback ? '已开启' : '已关闭'}
                      </button>
                      <Button
                        size="sm"
                        data-testid="project-integrations-save"
                        disabled={bindingBusy}
                        onClick={() => void handleSaveBinding()}
                      >
                        {bindingBusy ? (
                          <LoaderCircle className="animate-spin" aria-hidden="true" />
                        ) : (
                          <Save aria-hidden="true" />
                        )}
                        保存项目绑定
                      </Button>
                      <span className="text-[11px] text-muted-foreground">
                        留空保存将清除对应绑定。
                      </span>
                    </div>
                  </>
                )}
              </CardContent>
            </Card>
          </section>

          <section className="flex flex-col gap-2">
            <div>
              <div className="text-xs font-semibold text-foreground">服务端连接</div>
              <div className="text-[11px] text-muted-foreground">
                访问令牌仅保存在当前浏览器会话的 sessionStorage 中，不写入业务仓库或日志。
              </div>
            </div>
            <Card>
              <CardContent className="flex flex-col gap-1.5 pt-3">
                <InfoRow label="服务端地址" mono>
                  <span className="inline-flex items-center gap-1.5">
                    <Link2 className="size-3 text-muted-foreground" aria-hidden="true" />
                    {connection.serverUrl}
                  </span>
                </InfoRow>
                <InfoRow label="访问令牌" mono>
                  <span className="inline-flex items-center gap-1.5">
                    <KeyRound className="size-3 text-muted-foreground" aria-hidden="true" />
                    {connection.token ? `${'•'.repeat(12)}（已保存于 sessionStorage）` : '未设置'}
                  </span>
                </InfoRow>
                <InfoRow label="连接状态">
                  {state.status === 'connected'
                    ? '已连接'
                    : state.status === 'connecting'
                      ? '连接中'
                      : state.status === 'reconnecting'
                        ? `重连中（第 ${state.reconnectAttempt} 次）`
                        : state.status === 'stopped'
                          ? '已停止'
                          : '未连接'}
                </InfoRow>
                <InfoRow label="服务端版本" mono>
                  <span className="inline-flex items-center gap-1.5">
                    <Server className="size-3 text-muted-foreground" aria-hidden="true" />
                    {health ? `${health.version} · ${health.bindHost}` : '—'}
                  </span>
                </InfoRow>
                <InfoRow label="运行时长" mono>
                  {health ? formatUptime(health.uptimeMs) : '—'}
                </InfoRow>
                <InfoRow label="事件游标" mono>
                  本地已应用 lastSeq = {state.lastSeq} · 服务端 latestSeq = {health?.latestSeq ?? '—'}
                </InfoRow>
                {state.lastError && (
                  <div className="rounded-xl border border-destructive/30 bg-destructive/8 px-2 py-1.5 text-[11px] text-destructive">
                    {state.lastError}
                  </div>
                )}
                <div className="mt-1 flex flex-wrap gap-2">
                  <Button size="sm" variant="outline" onClick={openConnectDialog}>
                    编辑连接配置
                  </Button>
                  <Button size="sm" variant="outline" onClick={reconnect} data-testid="settings-reconnect">
                    <RefreshCw aria-hidden="true" />
                    重新连接
                  </Button>
                </div>
              </CardContent>
            </Card>
          </section>
            </>
          )}

        </div>
      </div>
    </div>
  );
}
