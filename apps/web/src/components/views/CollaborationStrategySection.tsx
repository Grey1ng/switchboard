import * as React from 'react';
import {
  Copy,
  FolderKanban,
  Info,
  LoaderCircle,
  Pencil,
  Plus,
  RefreshCw,
  Star,
  Trash2,
} from 'lucide-react';
import {
  isApiProviderId,
  isCoordinatorCapableProvider,
  isCustomAcpProviderId,
} from '@switchboard/contracts';
import type {
  AgentRuntimeKind,
  CliProviderId,
  CollaborationStrategy,
  PermissionMode,
  ProviderCatalogEntry,
  ReasoningEffort,
} from '@switchboard/contracts';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, type AlmaSelectOption } from '@/components/ui/select';
import { RuntimeKindBadge, StatusDot } from '@/components/StatusBadge';
import {
  PERMISSION_MODE_LABELS,
  PROVIDER_DESCRIPTIONS,
  REASONING_EFFORT_LABELS,
  collectKnownProviderIds,
  defaultEffortsForProvider,
  providerRuntimeKind,
  resolveProviderDisplayName,
} from '@/lib/labels';
import { creditShortLabel, formatScore, modelOptionLabel } from '@/lib/model-catalog';
import { countProjectsUsingStrategy, listStrategies } from '@/lib/selectors';
import { cn } from '@/lib/utils';
import { useWorkspace } from '@/state/workspace';
import { POOL_SHORT_LABELS, strategyCliSummaryParts } from '@/components/ProjectConfigDialog';

export interface StrategyProviderProbe {
  providerId: CliProviderId;
  available: boolean | null;
  runtimeKind?: AgentRuntimeKind;
  supportsCoordinator?: boolean;
  version?: string;
  error?: string;
}

function isRecommendedModelForProvider(
  providerId: CliProviderId,
  model: ProviderCatalogEntry['models'][number],
): boolean {
  if (!model.recommendedDefaultAllowed) return false;
  return providerId === 'agy' ? !/^claude-/iu.test(model.id) : true;
}

function pickDefaultModel(entry: ProviderCatalogEntry | undefined): string {
  if (!entry || entry.models.length === 0) return '';
  if (entry.defaultModel && entry.models.some((m) => m.id === entry.defaultModel && !m.locked)) {
    return entry.defaultModel;
  }
  return (
    entry.models.find((m) => !m.locked && m.recommendedDefaultAllowed) ??
    entry.models.find((m) => !m.locked) ??
    entry.models[0]!
  ).id;
}

function pickDefaultEffort(entry: ProviderCatalogEntry | undefined): ReasoningEffort | '' {
  if (!entry) return '';
  const efforts =
    entry.supportedEfforts.length > 0
      ? entry.supportedEfforts
      : defaultEffortsForProvider(entry.providerId);
  if (entry.defaultEffort && efforts.includes(entry.defaultEffort)) return entry.defaultEffort;
  return efforts.includes('high') ? 'high' : (efforts[0] ?? '');
}

function probeTone(available: boolean | null | undefined): 'success' | 'danger' | 'muted' {
  if (available === true) return 'success';
  if (available === false) return 'danger';
  return 'muted';
}

function probeText(available: boolean | null | undefined): string {
  if (available === true) return '可用';
  if (available === false) return '未找到';
  return '未知';
}

function defaultWhitelistForProviders(
  catalog: ProviderCatalogEntry[],
  providers: CliProviderId[],
): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  for (const pid of providers) {
    if (pid === 'trae') continue;
    const entry = catalog.find((item) => item.providerId === pid);
    if (!entry || entry.models.length === 0) continue;
    result[pid] = entry.models
      .filter((m) => isRecommendedModelForProvider(pid, m))
      .map((m) => m.id);
  }
  return result;
}

export interface CollaborationStrategySectionProps {
  catalog: ProviderCatalogEntry[];
  probes?: StrategyProviderProbe[];
  loading?: boolean;
  onRefreshCatalog?: () => void | Promise<void>;
}

export function CollaborationStrategySection({
  catalog,
  probes,
  loading = false,
  onRefreshCatalog,
}: CollaborationStrategySectionProps) {
  const {
    state,
    sendCommand,
    settingsFocusStrategyId,
    clearSettingsFocusStrategyId,
  } = useWorkspace();
  const snapshot = state.snapshot;
  const strategies = listStrategies(snapshot);
  const [expandedIds, setExpandedIds] = React.useState<Set<string>>(new Set());
  const [creating, setCreating] = React.useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = React.useState<string | null>(null);
  const [focusedCardId, setFocusedCardId] = React.useState<string | null>(null);
  const [sectionError, setSectionError] = React.useState<string | null>(null);
  const cardRefs = React.useRef<Map<string, HTMLDivElement>>(new Map());

  const resolvedProbes = React.useMemo<StrategyProviderProbe[]>(() => {
    if (probes) return probes;
    return collectKnownProviderIds(catalog, snapshot).map((providerId) => {
      const entry = catalog.find((item) => item.providerId === providerId);
      return {
        providerId,
        available: entry ? entry.available : null,
        runtimeKind: entry?.runtimeKind,
        supportsCoordinator: entry?.supportsCoordinator,
        version: entry?.version,
        error: entry?.error,
      };
    });
  }, [probes, catalog, snapshot]);

  const focusTargetExists = Boolean(
    settingsFocusStrategyId &&
      snapshot.strategies &&
      settingsFocusStrategyId in snapshot.strategies,
  );

  React.useEffect(() => {
    if (!settingsFocusStrategyId || !focusTargetExists) return;
    const targetId = settingsFocusStrategyId;
    setCreating(false);
    setExpandedIds((previous) => {
      if (previous.has(targetId)) return previous;
      const next = new Set(previous);
      next.add(targetId);
      return next;
    });
    setFocusedCardId(targetId);
    clearSettingsFocusStrategyId();
  }, [settingsFocusStrategyId, focusTargetExists, clearSettingsFocusStrategyId]);

  React.useEffect(() => {
    if (!focusedCardId) return;
    const node = cardRefs.current.get(focusedCardId);
    node?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  }, [focusedCardId, expandedIds]);

  const toggleExpanded = (id: string) => {
    setExpandedIds((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleSetDefault = async (id: string) => {
    setSectionError(null);
    await sendCommand(
      { type: 'strategy.setDefault', payload: { strategyId: id } },
      { successMessage: '已设为默认策略', errorPrefix: '设置默认策略失败' },
    );
  };

  const handleDuplicate = async (strategy: CollaborationStrategy) => {
    setSectionError(null);
    const allowed: Record<string, string[]> = {};
    for (const [pid, models] of Object.entries(strategy.allowedModelsByProvider ?? {})) {
      if (pid !== 'trae') allowed[pid] = [...models];
    }
    await sendCommand(
      {
        type: 'strategy.create',
        payload: {
          name: `${strategy.name} 副本`.slice(0, 60),
          coordinatorProvider: strategy.coordinatorProvider,
          ...(strategy.coordinatorModel ? { coordinatorModel: strategy.coordinatorModel } : {}),
          ...(strategy.coordinatorEffort ? { coordinatorEffort: strategy.coordinatorEffort } : {}),
          availableProviders: [...strategy.availableProviders],
          allowedModelsByProvider: allowed,
          permissionMode: strategy.permissionMode,
          autoApprovePlan: strategy.autoApprovePlan,
        },
      },
      { successMessage: '已复制协作策略', errorPrefix: '复制策略失败' },
    );
  };

  const handleDelete = async (id: string) => {
    setSectionError(null);
    const result = await sendCommand(
      { type: 'strategy.delete', payload: { strategyId: id } },
      { successMessage: '已删除协作策略', errorPrefix: '删除策略失败' },
    );
    if (result.ok) setConfirmDeleteId(null);
  };

  return (
    <section className="flex flex-col gap-3" data-testid="collaboration-strategy-section">
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
            <FolderKanban className="size-3.5 text-muted-foreground" aria-hidden="true" />
            模型协作策略
            <Badge variant="secondary" className="tabular-nums">
              {strategies.length}
            </Badge>
          </div>
          <div className="mt-0.5 text-[11px] text-muted-foreground">
            统一配置总控、可用 CLI 集合与模型白名单，项目绑定后动态同步
          </div>
        </div>
        {onRefreshCatalog && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void onRefreshCatalog()}
            disabled={loading}
            data-testid="strategy-refresh-catalog"
          >
            {loading ? (
              <LoaderCircle className="animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCw aria-hidden="true" />
            )}
            刷新模型目录
          </Button>
        )}
        <Button
          type="button"
          size="sm"
          onClick={() => {
            setConfirmDeleteId(null);
            setCreating(true);
          }}
          data-testid="strategy-create-button"
        >
          <Plus aria-hidden="true" />
          新建策略
        </Button>
      </div>

      {sectionError && (
        <div className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-[11px] text-destructive">
          {sectionError}
        </div>
      )}

      {creating && (
        <StrategyEditor
          key="new"
          catalog={catalog}
          probes={resolvedProbes}
          onDone={() => setCreating(false)}
        />
      )}

      {strategies.length === 0 && !creating && (
        <div className="rounded-xl border border-border bg-card px-4 py-6 text-center text-xs text-muted-foreground">
          暂无协作策略，点击右上角「新建策略」创建第一套模型协作组合。
        </div>
      )}

      <div className="flex flex-col gap-2" data-testid="strategy-list">
        {strategies.map((strategy) => {
          const usage = countProjectsUsingStrategy(snapshot, strategy.id);
          const expanded = expandedIds.has(strategy.id);
          const highlighted = focusedCardId === strategy.id;
          const summary = strategyCliSummaryParts(strategy, snapshot, catalog);
          const deleteDisabledReason =
            usage.total > 0
              ? `该策略正被 ${usage.total} 个项目使用（含已归档），请先在项目配置中解绑后再删除`
              : strategies.length <= 1
                ? '至少需要保留 1 条协作策略，不能删除最后一条策略'
                : null;
          return (
            <div
              key={strategy.id}
              ref={(node) => {
                if (node) cardRefs.current.set(strategy.id, node);
                else cardRefs.current.delete(strategy.id);
              }}
              className={cn(
                'flex flex-col gap-2 rounded-xl border bg-card p-3 transition-colors',
                highlighted ? 'border-accent ring-2 ring-ring' : 'border-border',
              )}
              data-testid={`strategy-card-${strategy.id}`}
              data-expanded={expanded ? 'true' : 'false'}
            >
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 text-left"
                  onClick={() => toggleExpanded(strategy.id)}
                  aria-expanded={expanded}
                  data-testid={`strategy-toggle-${strategy.id}`}
                >
                  <span className="text-xs font-semibold text-foreground">{strategy.name}</span>
                  {strategy.isDefault && <Badge variant="default">默认</Badge>}
                  <Badge variant="outline" title="包含活跃项目与已归档项目">
                    关联 {usage.total} 个项目
                  </Badge>
                  {usage.archived > 0 && (
                    <span className="text-[10px] text-muted-foreground">含 {usage.archived} 个已归档</span>
                  )}
                </button>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={() => toggleExpanded(strategy.id)}
                    aria-expanded={expanded}
                    data-testid={`strategy-edit-button-${strategy.id}`}
                  >
                    <Pencil aria-hidden="true" />
                    {expanded ? '收起' : '展开编辑'}
                  </Button>
                  {!strategy.isDefault && (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() => void handleSetDefault(strategy.id)}
                      data-testid={`strategy-set-default-${strategy.id}`}
                    >
                      <Star aria-hidden="true" />
                      设为默认
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={() => void handleDuplicate(strategy)}
                    data-testid={`strategy-duplicate-${strategy.id}`}
                  >
                    <Copy aria-hidden="true" />
                    复制
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={Boolean(deleteDisabledReason)}
                    title={deleteDisabledReason ?? '删除该策略'}
                    onClick={() =>
                      setConfirmDeleteId(confirmDeleteId === strategy.id ? null : strategy.id)
                    }
                    data-testid={`strategy-delete-${strategy.id}`}
                  >
                    <Trash2 aria-hidden="true" />
                    删除
                  </Button>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                <Badge variant="secondary">
                  总控：{resolveProviderDisplayName(strategy.coordinatorProvider, snapshot, catalog)}
                </Badge>
                <span className="text-[10px]">执行池：</span>
                {strategy.availableProviders.map((pid) => (
                  <Badge key={pid} variant="outline">
                    {POOL_SHORT_LABELS[pid] ?? resolveProviderDisplayName(pid, snapshot, catalog)}
                  </Badge>
                ))}
                <Badge variant="outline">{PERMISSION_MODE_LABELS[strategy.permissionMode]}</Badge>
                {strategy.autoApprovePlan && <Badge variant="accent">拆卡自动批准</Badge>}
                {summary && (
                  <span className="sr-only">
                    总控：{summary.coordinatorLabel}；执行池：{summary.poolText}
                  </span>
                )}
              </div>

              {confirmDeleteId === strategy.id && !deleteDisabledReason && (
                <div
                  className="flex flex-wrap items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-[11px] text-destructive"
                  data-testid={`strategy-delete-confirm-${strategy.id}`}
                >
                  <span className="min-w-0 flex-1">
                    确认删除策略「{strategy.name}」？此操作不可恢复，已绑定项目不受影响。
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => setConfirmDeleteId(null)}
                  >
                    取消
                  </Button>
                  <Button
                    type="button"
                    variant="destructive"
                    size="xs"
                    onClick={() => void handleDelete(strategy.id)}
                    data-testid={`strategy-delete-confirm-button-${strategy.id}`}
                  >
                    确认删除
                  </Button>
                </div>
              )}

              {expanded && (
                <StrategyEditor
                  key={`editor-${strategy.id}-${strategy.updatedAt}`}
                  strategy={strategy}
                  catalog={catalog}
                  probes={resolvedProbes}
                  onDone={() => {
                    setExpandedIds((previous) => {
                      const next = new Set(previous);
                      next.delete(strategy.id);
                      return next;
                    });
                  }}
                />
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

interface StrategyEditorProps {
  strategy?: CollaborationStrategy;
  catalog: ProviderCatalogEntry[];
  probes: StrategyProviderProbe[];
  onDone: () => void;
}

function StrategyEditor({ strategy, catalog, probes, onDone }: StrategyEditorProps) {
  const { sendCommand, state } = useWorkspace();
  const snapshot = state.snapshot;
  const knownProviderIds = React.useMemo(() => {
    const base = collectKnownProviderIds(catalog, snapshot);
    const merged = [...base];
    for (const pid of strategy?.availableProviders ?? []) {
      if (!merged.includes(pid)) merged.push(pid);
    }
    return merged;
  }, [catalog, snapshot, strategy?.availableProviders]);

  const compareProviders = React.useCallback(
    (a: CliProviderId, b: CliProviderId) => {
      const ia = knownProviderIds.indexOf(a);
      const ib = knownProviderIds.indexOf(b);
      return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib) || a.localeCompare(b);
    },
    [knownProviderIds],
  );

  const initial = React.useMemo(() => {
    if (strategy) {
      return {
        name: strategy.name,
        coordinatorProvider: strategy.coordinatorProvider,
        coordinatorModel: strategy.coordinatorModel ?? '',
        coordinatorEffort: (strategy.coordinatorEffort ?? '') as ReasoningEffort | '',
        availableProviders: [...strategy.availableProviders],
        allowedModelsByProvider: Object.fromEntries(
          Object.entries(strategy.allowedModelsByProvider ?? {}).map(([pid, models]) => [
            pid,
            [...models],
          ]),
        ) as Record<string, string[]>,
        permissionMode: strategy.permissionMode,
        autoApprovePlan: strategy.autoApprovePlan,
      };
    }
    const canCoordinate = (pid: CliProviderId) =>
      isCoordinatorCapableProvider(pid) &&
      (probes.find((p) => p.providerId === pid)?.supportsCoordinator ??
        catalog.find((e) => e.providerId === pid)?.supportsCoordinator ??
        true) !== false;
    const availableCoordinator =
      probes.find(
        (p) => p.available === true && isCoordinatorCapableProvider(p.providerId) && canCoordinate(p.providerId),
      )?.providerId ?? 'agy';
    const firstCatalogCoordinator = catalog.find(
      (entry) => entry.available && canCoordinate(entry.providerId),
    )?.providerId;
    const coordinatorProvider = firstCatalogCoordinator ?? availableCoordinator;
    const enabledCustomIds = Object.values(snapshot.customAcpProviders ?? {})
      .filter((p) => p.enabled)
      .map((p) => p.id as CliProviderId);
    const probeAvailable = probes.filter((p) => p.available === true).map((p) => p.providerId);
    const pool =
      probeAvailable.length > 0
        ? Array.from(new Set([...probeAvailable, ...enabledCustomIds]))
        : ([...knownProviderIds] as CliProviderId[]);
    const availableProviders = Array.from(new Set([coordinatorProvider, ...pool])).sort(
      compareProviders,
    );
    const entry = catalog.find((item) => item.providerId === coordinatorProvider);
    return {
      name: '',
      coordinatorProvider,
      coordinatorModel: pickDefaultModel(entry),
      coordinatorEffort: pickDefaultEffort(entry),
      availableProviders,
      allowedModelsByProvider: defaultWhitelistForProviders(catalog, availableProviders),
      permissionMode: 'GRADED' as PermissionMode,
      autoApprovePlan: false,
    };
  }, [strategy, catalog, probes, snapshot, knownProviderIds, compareProviders]);

  const [name, setName] = React.useState(initial.name);
  const [coordinatorProvider, setCoordinatorProvider] = React.useState<CliProviderId>(
    initial.coordinatorProvider,
  );
  const [coordinatorModel, setCoordinatorModel] = React.useState(initial.coordinatorModel);
  const [coordinatorEffort, setCoordinatorEffort] = React.useState<ReasoningEffort | ''>(
    initial.coordinatorEffort,
  );
  const [availableProviders, setAvailableProviders] = React.useState<CliProviderId[]>(
    initial.availableProviders,
  );
  const [allowedModelsByProvider, setAllowedModelsByProvider] = React.useState<
    Record<string, string[]>
  >(initial.allowedModelsByProvider);
  const [permissionMode, setPermissionMode] = React.useState<PermissionMode>(initial.permissionMode);
  const [autoApprovePlan, setAutoApprovePlan] = React.useState(initial.autoApprovePlan);
  const [activeTab, setActiveTab] = React.useState<CliProviderId>(
    initial.availableProviders[0] ?? 'agy',
  );
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const usage = strategy
    ? countProjectsUsingStrategy(snapshot, strategy.id)
    : { active: 0, archived: 0, total: 0 };

  const editorTestId = strategy ? `strategy-editor-${strategy.id}` : 'strategy-editor-new';
  const probeMap = React.useMemo(
    () => new Map(probes.map((probe) => [probe.providerId, probe])),
    [probes],
  );

  const coordinatorEntry = catalog.find((entry) => entry.providerId === coordinatorProvider);
  const coordinatorEfforts =
    coordinatorEntry && coordinatorEntry.supportedEfforts.length > 0
      ? coordinatorEntry.supportedEfforts
      : defaultEffortsForProvider(coordinatorProvider);

  const tabProviders = Array.from(new Set([...knownProviderIds, ...availableProviders])).filter(
    (pid) => availableProviders.includes(pid),
  );
  React.useEffect(() => {
    if (!availableProviders.includes(activeTab)) {
      setActiveTab(availableProviders[0] ?? 'agy');
    }
  }, [availableProviders, activeTab]);

  const isEnabledOrReferencedProvider = (pid: CliProviderId): boolean => {
    if (isApiProviderId(pid)) {
      const apiChannel = snapshot.apiProviders?.[pid];
      if (apiChannel && !apiChannel.enabled) {
        return Boolean(
          strategy?.availableProviders.includes(pid) ||
            strategy?.coordinatorProvider === pid ||
            coordinatorProvider === pid,
        );
      }
      return true;
    }
    if (!isCustomAcpProviderId(pid)) return true;
    const custom = snapshot.customAcpProviders?.[pid];
    if (custom && !custom.enabled) {
      return Boolean(
        strategy?.availableProviders.includes(pid) ||
          strategy?.coordinatorProvider === pid ||
          coordinatorProvider === pid,
      );
    }
    return true;
  };

  const coordinatorCandidates = knownProviderIds.filter(
    (pid) => isCoordinatorCapableProvider(pid) && isEnabledOrReferencedProvider(pid),
  );
  const poolOptionIds = knownProviderIds.filter((pid) => isEnabledOrReferencedProvider(pid));

  const supportsCoordinatorNow = (pid: CliProviderId): boolean => {
    const probe = probeMap.get(pid);
    const entry = catalog.find((item) => item.providerId === pid);
    const runtimeKind = providerRuntimeKind(pid, entry ?? probe);
    return (
      runtimeKind !== 'headless-cli' &&
      runtimeKind !== 'client-bridge' &&
      (probe?.supportsCoordinator ?? entry?.supportsCoordinator ?? true) !== false
    );
  };

  const currentCoordinatorAvailable =
    probeMap.get(coordinatorProvider)?.available ??
    catalog.find((item) => item.providerId === coordinatorProvider)?.available ??
    true;
  const showCoordinatorNote =
    !supportsCoordinatorNow(coordinatorProvider) || currentCoordinatorAvailable === false;

  const selectCoordinator = (pid: CliProviderId) => {
    setCoordinatorProvider(pid);
    setAvailableProviders((previous) =>
      previous.includes(pid) ? previous : [...previous, pid].sort(compareProviders),
    );
    const entry = catalog.find((item) => item.providerId === pid);
    setCoordinatorModel(pickDefaultModel(entry));
    setCoordinatorEffort(pickDefaultEffort(entry));
    setError(null);
  };

  const toggleProvider = (pid: CliProviderId) => {
    setError(null);
    if (availableProviders.includes(pid)) {
      if (pid === coordinatorProvider) {
        setError('总控 CLI 必须在可用集合内，请先切换总控引擎');
        return;
      }
      if (availableProviders.length <= 1) {
        setError('可用 CLI 集合至少保留 1 项');
        return;
      }
      setAvailableProviders((previous) => previous.filter((id) => id !== pid));
      return;
    }
    setAvailableProviders([...availableProviders, pid].sort(compareProviders));
  };

  const toggleModel = (pid: CliProviderId, modelId: string) => {
    setAllowedModelsByProvider((previous) => {
      const current = previous[pid] ?? [];
      const next = current.includes(modelId)
        ? current.filter((id) => id !== modelId)
        : [...current, modelId];
      return { ...previous, [pid]: next };
    });
  };

  const selectRecommended = (entry: ProviderCatalogEntry) => {
    setAllowedModelsByProvider((previous) => ({
      ...previous,
      [entry.providerId]: entry.models
        .filter((m) => isRecommendedModelForProvider(entry.providerId, m))
        .map((m) => m.id),
    }));
  };

  const selectAll = (entry: ProviderCatalogEntry) => {
    setAllowedModelsByProvider((previous) => ({
      ...previous,
      [entry.providerId]: entry.models.map((m) => m.id),
    }));
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError('请填写策略名称');
      return;
    }
    if (trimmedName.length > 60) {
      setError('策略名称最长 60 字');
      return;
    }
    if (availableProviders.length === 0) {
      setError('可用 CLI 集合至少保留 1 项');
      return;
    }
    if (!availableProviders.includes(coordinatorProvider)) {
      setError('总控 CLI 必须包含在可用 CLI 集合内');
      return;
    }
    const whitelistPayload: Record<string, string[]> = {};
    for (const pid of availableProviders) {
      if (pid === 'trae') continue;
      const entry = catalog.find((item) => item.providerId === pid);
      if (providerRuntimeKind(pid, entry) === 'client-bridge') continue;
      whitelistPayload[pid] = allowedModelsByProvider[pid] ?? [];
    }
    setSaving(true);
    setError(null);
    const result = strategy
      ? await sendCommand(
          {
            type: 'strategy.update',
            payload: {
              strategyId: strategy.id,
              name: trimmedName,
              coordinatorProvider,
              coordinatorModel: coordinatorModel.trim() || null,
              coordinatorEffort: coordinatorEffort || null,
              availableProviders,
              allowedModelsByProvider: whitelistPayload,
              permissionMode,
              autoApprovePlan,
            },
          },
          { successMessage: `已保存协作策略「${trimmedName}」`, errorPrefix: '保存策略失败' },
        )
      : await sendCommand(
          {
            type: 'strategy.create',
            payload: {
              name: trimmedName,
              coordinatorProvider,
              ...(coordinatorModel.trim() ? { coordinatorModel: coordinatorModel.trim() } : {}),
              ...(coordinatorEffort ? { coordinatorEffort } : {}),
              availableProviders,
              allowedModelsByProvider: whitelistPayload,
              permissionMode,
              autoApprovePlan,
            },
          },
          { successMessage: `已创建协作策略「${trimmedName}」`, errorPrefix: '创建策略失败' },
        );
    setSaving(false);
    if (!result.ok) {
      setError(result.error ?? '保存策略失败');
      return;
    }
    onDone();
  };

  const modelOptions: AlmaSelectOption[] = [
    { value: '', label: '跟随目录默认模型' },
    ...(coordinatorEntry?.models ?? []).map((model): AlmaSelectOption => {
      const rankScore =
        model.aihotRank !== undefined && model.aihotScore !== undefined
          ? `#${model.aihotRank} · ${formatScore(model.aihotScore)}分`
          : model.aihotRank !== undefined
            ? `#${model.aihotRank}`
            : model.aihotScore !== undefined
              ? `${formatScore(model.aihotScore)}分`
              : undefined;
      const credit = creditShortLabel(model);
      return {
        value: model.id,
        label: model.name,
        title: modelOptionLabel(model),
        badge: rankScore ? (
          <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground tabular-nums">
            {rankScore}
          </span>
        ) : undefined,
        secondary: credit ? (
          <span className="shrink-0 rounded-full border border-border px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground tabular-nums">
            {credit}
          </span>
        ) : undefined,
        locked: model.locked,
      };
    }),
  ];

  const activeEntry = catalog.find((entry) => entry.providerId === activeTab);

  return (
    <form
      className="mt-1 flex flex-col gap-3 rounded-xl border border-border bg-muted/20 p-3"
      onSubmit={handleSubmit}
      data-testid={editorTestId}
    >
      <div className="grid gap-2.5 sm:grid-cols-2">
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${editorTestId}-name`}>策略名称</Label>
          <Input
            id={`${editorTestId}-name`}
            value={name}
            maxLength={60}
            onChange={(event) => setName(event.target.value)}
            placeholder="例如：Qoder 主力高效组合"
            data-testid="strategy-field-name"
          />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${editorTestId}-permission`}>权限模式</Label>
          <div className="flex items-center gap-3">
            <Select
              id={`${editorTestId}-permission`}
              value={permissionMode}
              onChange={(event) => setPermissionMode(event.target.value as PermissionMode)}
              className="w-36 shrink-0"
              data-testid="strategy-permission-select"
              options={Object.entries(PERMISSION_MODE_LABELS).map(([value, label]) => ({
                value,
                label,
              }))}
            />
            <label className="flex min-w-0 items-center gap-1.5 text-[11px] text-foreground">
              <input
                type="checkbox"
                checked={autoApprovePlan}
                onChange={(event) => setAutoApprovePlan(event.target.checked)}
                className="size-3.5 accent-primary"
                data-testid="strategy-auto-approve-toggle"
              />
              拆卡后自动批准并执行
            </label>
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <span className="text-xs font-semibold text-foreground">总控配置</span>
          <span className="text-[10px] text-muted-foreground">单选 · 原生/双模 ACP 与直连 API 引擎可任总控</span>
        </div>
        <div
          className="grid grid-cols-2 gap-1.5 sm:grid-cols-5"
          role="radiogroup"
          aria-label="策略总控 CLI"
          data-testid="strategy-coordinator-grid"
        >
          {coordinatorCandidates.map((pid) => {
            const checked = coordinatorProvider === pid;
            const probe = probeMap.get(pid);
            const selectable = supportsCoordinatorNow(pid);
            const runtimeKind = providerRuntimeKind(
              pid,
              catalog.find((item) => item.providerId === pid) ?? probe,
            );
            return (
              <label
                key={pid}
                title={
                  selectable
                    ? PROVIDER_DESCRIPTIONS[pid] ??
                      resolveProviderDisplayName(pid, snapshot, catalog)
                    : `${resolveProviderDisplayName(pid, snapshot, catalog)} 当前处于无头流式（仅可执行），需 ACP 适配器升格后方可任总控`
                }
                className={cn(
                  'flex items-center gap-1.5 rounded-md border px-2 py-1.5 text-[11px] transition-colors',
                  selectable ? 'cursor-pointer' : 'cursor-not-allowed opacity-65',
                  checked
                    ? 'border-accent bg-accent/10 text-foreground'
                    : 'border-border bg-card text-muted-foreground hover:bg-muted',
                )}
                data-testid={`strategy-coordinator-option-${pid}`}
              >
                <input
                  type="radio"
                  name={`${editorTestId}-coordinator`}
                  value={pid}
                  checked={checked}
                  disabled={!selectable}
                  onChange={() => selectCoordinator(pid)}
                  className="size-3 accent-primary"
                  data-testid={`strategy-coordinator-radio-${pid}`}
                />
                <span className="truncate font-medium">
                  {POOL_SHORT_LABELS[pid] ?? resolveProviderDisplayName(pid, snapshot, catalog)}
                </span>
                {runtimeKind === 'headless-cli' && (
                  <span className="shrink-0 text-[9px] text-muted-foreground">无头</span>
                )}
                {probe?.available !== undefined && (
                  <StatusDot tone={probeTone(probe.available)} />
                )}
              </label>
            );
          })}
        </div>
        {showCoordinatorNote && (
          <div
            className="flex items-start gap-1.5 rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-[11px] text-muted-foreground"
            data-testid="strategy-coordinator-dual-mode-note"
          >
            <Info className="mt-0.5 size-3.5 shrink-0 text-accent-text" aria-hidden="true" />
            <span>
              当前总控「{resolveProviderDisplayName(coordinatorProvider, snapshot, catalog)}」
              {!supportsCoordinatorNow(coordinatorProvider)
                ? '处于无头流式状态（仅支持作为执行 Worker，暂不可任总控）'
                : '当前探测为不可用'}
              ，已保留原配置不静默清空；可切换为上方可用的 ACP 引擎，或待其升格/恢复后继续生效。
            </span>
          </div>
        )}
        <div className="grid gap-2 sm:grid-cols-2">
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${editorTestId}-model`}>总控模型</Label>
            <Select
              id={`${editorTestId}-model`}
              value={coordinatorModel}
              onChange={(event) => setCoordinatorModel(event.target.value)}
              className="w-full"
              data-testid="strategy-coordinator-model-select"
              options={modelOptions}
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${editorTestId}-effort`}>总控思考强度</Label>
            <Select
              id={`${editorTestId}-effort`}
              value={coordinatorEffort}
              onChange={(event) =>
                setCoordinatorEffort(event.target.value as ReasoningEffort | '')
              }
              className="w-full"
              data-testid="strategy-coordinator-effort-select"
              options={[
                { value: '', label: '跟随引擎默认档位' },
                ...coordinatorEfforts.map((effort): AlmaSelectOption => ({
                  value: effort,
                  label: REASONING_EFFORT_LABELS[effort],
                })),
              ]}
            />
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-1.5">
        <div className="flex items-center gap-2">
          <span className="text-xs font-semibold text-foreground">可用 CLI 集合</span>
          <span className="text-[10px] text-muted-foreground">多选 · 总控必在集合内</span>
        </div>
        <div className="flex flex-wrap gap-1.5" data-testid="strategy-available-providers">
          {poolOptionIds.map((pid) => {
            const checked = availableProviders.includes(pid);
            const probe = probeMap.get(pid);
            const runtimeKind = providerRuntimeKind(
              pid,
              catalog.find((item) => item.providerId === pid) ?? probe,
            );
            return (
              <label
                key={pid}
                title={PROVIDER_DESCRIPTIONS[pid] ?? resolveProviderDisplayName(pid, snapshot, catalog)}
                className={cn(
                  'inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] transition-colors',
                  checked
                    ? 'border-accent bg-accent/10 text-foreground'
                    : 'border-border bg-card text-muted-foreground hover:bg-muted',
                )}
                data-testid={`strategy-available-option-${pid}`}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => toggleProvider(pid)}
                  className="size-3 accent-primary"
                  data-testid={`strategy-available-checkbox-${pid}`}
                />
                <span>{resolveProviderDisplayName(pid, snapshot, catalog)}</span>
                <RuntimeKindBadge runtimeKind={runtimeKind} />
                <span className="inline-flex items-center gap-1 text-[10px] text-muted-foreground">
                  <StatusDot tone={probeTone(probe?.available ?? null)} />
                  {probeText(probe?.available ?? null)}
                </span>
              </label>
            );
          })}
        </div>
      </div>

      <div className="flex flex-col gap-1.5">
        <div className="flex items-center gap-2">
          <span className="text-xs font-semibold text-foreground">允许调度的模型白名单</span>
          <span className="text-[10px] text-muted-foreground">按引擎切换 · 仅显示当前 Tab</span>
        </div>
        <div
          className="flex flex-wrap gap-1 rounded-lg border border-border bg-card p-1"
          role="tablist"
          aria-label="模型白名单引擎切换"
          data-testid="strategy-whitelist-tabs"
        >
          {tabProviders.map((pid) => {
            const entry = catalog.find((item) => item.providerId === pid);
            const count = (allowedModelsByProvider[pid] ?? []).length;
            const total = entry?.models.length ?? 0;
            const selected = pid === activeTab;
            return (
              <button
                key={pid}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => setActiveTab(pid)}
                className={cn(
                  'rounded-md px-2 py-1 text-[11px] font-medium transition-colors',
                  selected
                    ? 'bg-primary text-primary-foreground'
                    : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                )}
                data-testid={`strategy-whitelist-tab-${pid}`}
              >
                {pid === 'trae'
                  ? 'TRAE 桌面端'
                  : `${POOL_SHORT_LABELS[pid] ?? resolveProviderDisplayName(pid, snapshot, catalog)} ${count}/${total}`}
              </button>
            );
          })}
        </div>

        {activeTab === 'trae' || providerRuntimeKind(activeTab, activeEntry) === 'client-bridge' ? (
          <div
            className="flex items-start gap-1.5 rounded-md border border-accent/30 bg-accent/10 px-2.5 py-2 text-[11px] text-foreground"
            data-testid="trae-whitelist-note"
          >
            <Info className="mt-0.5 size-3.5 shrink-0 text-accent-text" aria-hidden="true" />
            TRAE 桌面端由客户端界面自主选模，不参与 CLI 模型白名单过滤
          </div>
        ) : activeEntry ? (
          <div
            className="flex flex-col gap-1.5 rounded-lg border border-border bg-card p-2"
            data-testid={`strategy-whitelist-panel-${activeTab}`}
            role="tabpanel"
          >
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] font-medium text-foreground">
                {resolveProviderDisplayName(activeTab, snapshot, catalog)}
              </span>
              {activeTab === 'agy' && (
                <Badge
                  variant="outline"
                  title="Antigravity 额度小池：仅选推荐时默认排除 claude-* 模型"
                  data-testid="strategy-claude-pool-badge"
                >
                  Claude 小池
                </Badge>
              )}
              <Badge variant="outline" className="font-mono tabular-nums">
                已允许 {(allowedModelsByProvider[activeTab] ?? []).length}/{activeEntry.models.length}
              </Badge>
              <div className="ml-auto flex items-center gap-1">
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => selectRecommended(activeEntry)}
                  data-testid={`allowed-models-recommended-${activeTab}`}
                >
                  仅选推荐
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => selectAll(activeEntry)}
                  data-testid={`allowed-models-all-${activeTab}`}
                >
                  全选
                </Button>
              </div>
            </div>
            <div className="max-h-48 overflow-y-auto sb-scroll">
              <div className="flex flex-wrap gap-1">
                {activeEntry.models.map((model) => {
                  const checked = (allowedModelsByProvider[activeTab] ?? []).includes(model.id);
                  const credit = creditShortLabel(model);
                  return (
                    <label
                      key={model.id}
                      title={modelOptionLabel(model)}
                      className={cn(
                        'inline-flex cursor-pointer items-center gap-1 rounded-md border px-1.5 py-1 text-[10px] transition-colors',
                        checked
                          ? 'border-accent bg-accent/10 text-foreground'
                          : 'border-border bg-muted/30 text-muted-foreground hover:bg-muted',
                      )}
                      data-testid={`allowed-model-${activeTab}-${model.id}`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleModel(activeTab, model.id)}
                        className="size-3 accent-primary"
                        data-testid={`allowed-model-checkbox-${activeTab}-${model.id}`}
                      />
                      <span>{model.name}</span>
                      {model.aihotScore !== undefined && (
                        <span className="font-mono tabular-nums text-muted-foreground">
                          {model.aihotRank !== undefined ? `#${model.aihotRank} · ` : ''}
                          {formatScore(model.aihotScore)}分
                        </span>
                      )}
                      {credit && (
                        <span className="font-mono tabular-nums text-muted-foreground">{credit}</span>
                      )}
                      {model.locked && <Badge variant="outline">锁定</Badge>}
                    </label>
                  );
                })}
                {activeEntry.models.length === 0 && (
                  <span className="text-[11px] text-muted-foreground">该引擎暂未探测到模型</span>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div className="rounded-lg border border-border bg-card px-2.5 py-2 text-[11px] text-muted-foreground">
            尚未加载该引擎模型目录，可先点击上方「刷新模型目录」。
          </div>
        )}
      </div>

      {error && (
        <div
          className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive"
          data-testid={`${editorTestId}-error`}
        >
          {error}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 border-t border-border pt-2">
        {strategy && usage.total > 0 ? (
          <span
            className="text-[11px] text-muted-foreground"
            data-testid={`strategy-sync-hint-${strategy.id}`}
          >
            保存后将同步生效于 {usage.total} 个关联项目
          </span>
        ) : null}
        <div className="ml-auto flex items-center gap-1.5">
          <Button type="button" variant="ghost" size="sm" onClick={onDone}>
            取消
          </Button>
          <Button
            type="submit"
            size="sm"
            disabled={saving}
            data-testid="strategy-editor-save"
          >
            {saving ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : null}
            保存策略
          </Button>
        </div>
      </div>
    </form>
  );
}
