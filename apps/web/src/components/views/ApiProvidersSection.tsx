import * as React from 'react';
import {
  Cloud,
  KeyRound,
  LoaderCircle,
  Pencil,
  PlugZap,
  Plus,
  Save,
  Trash2,
  X,
} from 'lucide-react';
import type {
  ApiProviderModel,
  ApiProviderPublicSummary,
  ApiProviderVendor,
  ApiProviderVendorPreset,
  ProviderCatalogEntry,
  ReasoningEffort,
} from '@switchboard/contracts';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select } from '@/components/ui/select';
import { RuntimeKindBadge } from '@/components/StatusBadge';
import { REASONING_EFFORT_LABELS } from '@/lib/labels';
import { useWorkspace } from '@/state/workspace';

type FormModel = ApiProviderModel & {
  aihotRank?: number;
  aihotScore?: number;
};

export interface ApiProvidersSectionProps {
  catalog?: ProviderCatalogEntry[];
  onCatalogChanged?: () => void | Promise<void>;
}

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;

function normalizeSlug(raw: string): string {
  return raw
    .trim()
    .replace(/^api:/iu, '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, '-')
    .replace(/-{2,}/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 40)
    .replace(/-+$/gu, '');
}

function normalizeSlugTyping(raw: string): string {
  return raw
    .trim()
    .replace(/^api:/iu, '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, '-')
    .replace(/-{2,}/gu, '-')
    .replace(/^-+/u, '')
    .slice(0, 40);
}

function errorText(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

export function ApiProvidersSection({
  onCatalogChanged,
}: ApiProvidersSectionProps) {
  const { runtime, state, notify } = useWorkspace();
  const snapshotChannels = state.snapshot.apiProviders ?? {};

  const [presets, setPresets] = React.useState<ApiProviderVendorPreset[]>([]);
  const [summaries, setSummaries] = React.useState<ApiProviderPublicSummary[]>([]);
  const [loadingList, setLoadingList] = React.useState(false);
  const [listError, setListError] = React.useState<string | null>(null);

  const [formOpen, setFormOpen] = React.useState(false);
  const [editingId, setEditingId] = React.useState<string | null>(null);
  const [vendor, setVendor] = React.useState<ApiProviderVendor>('openai');
  const [name, setName] = React.useState('');
  const [slugInput, setSlugInput] = React.useState('');
  const [slugTouched, setSlugTouched] = React.useState(false);
  const [baseUrl, setBaseUrl] = React.useState('');
  const [apiKeyInput, setApiKeyInput] = React.useState('');
  const [enabled, setEnabled] = React.useState(true);
  const [models, setModels] = React.useState<FormModel[]>([]);
  const [defaultModel, setDefaultModel] = React.useState('');
  const [defaultEffort, setDefaultEffort] = React.useState<ReasoningEffort | ''>('');

  const [manualModelId, setManualModelId] = React.useState('');
  const [manualModelName, setManualModelName] = React.useState('');
  const [manualReasoning, setManualReasoning] = React.useState(false);

  const [busy, setBusy] = React.useState<'save' | 'test' | 'toggle' | 'delete' | 'key' | null>(null);
  const [formError, setFormError] = React.useState<string | null>(null);
  const [testFeedback, setTestFeedback] = React.useState<{ ok: boolean; text: string } | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = React.useState<string | null>(null);
  const [confirmClearKey, setConfirmClearKey] = React.useState(false);
  const keyInputRef = React.useRef<HTMLInputElement>(null);

  const redactTypedKey = React.useCallback(
    (text: string): string => {
      const typed = apiKeyInput.trim();
      return typed ? text.split(typed).join('***') : text;
    },
    [apiKeyInput],
  );

  const refreshList = React.useCallback(async () => {
    if (typeof runtime.listApiProviders !== 'function') return;
    setLoadingList(true);
    try {
      const res = await runtime.listApiProviders();
      setPresets(res.presets ?? []);
      setSummaries(res.providers ?? []);
    } catch (err) {
      setListError(errorText(err, '加载直连 API 渠道失败'));
    } finally {
      setLoadingList(false);
    }
  }, [runtime]);

  React.useEffect(() => {
    void refreshList();
  }, [refreshList]);

  const providers = React.useMemo<ApiProviderPublicSummary[]>(() => {
    const merged = summaries.map((summary) => {
      const live = snapshotChannels[summary.id];
      return live
        ? {
            ...summary,
            ...live,
            hasApiKey: summary.hasApiKey,
            apiKeyHint: summary.apiKeyHint,
            storageKind: summary.storageKind,
          }
        : summary;
    });
    const known = new Set(merged.map((item) => item.id));
    for (const channel of Object.values(snapshotChannels)) {
      if (known.has(channel.id)) continue;
      const preset = presets.find((item) => item.vendor === channel.vendor);
      merged.push({
        ...channel,
        hasApiKey: false,
        ...(preset && !preset.requiresApiKey ? { storageKind: 'custom' as const } : {}),
      });
    }
    return merged.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }, [summaries, snapshotChannels, presets]);

  const presetMap = React.useMemo(
    () => new Map(presets.map((preset) => [preset.vendor, preset])),
    [presets],
  );
  const activePreset = presetMap.get(vendor);
  const requiresApiKey = activePreset?.requiresApiKey ?? true;
  const presetEfforts: ReasoningEffort[] = activePreset?.defaultEfforts.length
    ? activePreset.defaultEfforts
    : ['low', 'medium', 'high'];
  const cleanSlug = normalizeSlug(slugInput);
  const previewId = editingId ?? `api:${cleanSlug || '<slug>'}`;

  const editingSummary = editingId
    ? providers.find((item) => item.id === editingId)
    : undefined;

  const suggestUniqueSlug = (base: string): string => {
    const normalized = normalizeSlug(base) || 'custom';
    const existing = new Set(providers.map((item) => item.id));
    if (!existing.has(`api:${normalized}`)) return normalized;
    for (let i = 2; i < 100; i += 1) {
      const candidate = `${normalized}-${i}`.slice(0, 40);
      if (!existing.has(`api:${candidate}`)) return candidate;
    }
    return normalized;
  };

  const applyPresetToForm = (preset: ApiProviderVendorPreset) => {
    setVendor(preset.vendor);
    setName(preset.label);
    setSlugInput(suggestUniqueSlug(preset.vendor));
    setSlugTouched(true);
    setBaseUrl(preset.defaultBaseUrl);
    const initialModels = preset.defaultModels.map((m) => ({ ...m }));
    setModels(initialModels);
    setDefaultModel(initialModels[0]?.id ?? '');
    setDefaultEffort(
      preset.defaultEfforts.includes('high')
        ? 'high'
        : (preset.defaultEfforts[0] ?? ''),
    );
    setApiKeyInput('');
    setManualModelId('');
    setManualModelName('');
    setManualReasoning(false);
    setTestFeedback(null);
    setFormError(null);
    setConfirmClearKey(false);
  };

  const resetForm = () => {
    setFormOpen(false);
    setEditingId(null);
    setName('');
    setSlugInput('');
    setSlugTouched(false);
    setApiKeyInput('');
    setModels([]);
    setDefaultModel('');
    setDefaultEffort('');
    setTestFeedback(null);
    setFormError(null);
    setConfirmClearKey(false);
  };

  const openCreateForm = (preset?: ApiProviderVendorPreset) => {
    setEditingId(null);
    setFormOpen(true);
    setConfirmDeleteId(null);
    setConfirmClearKey(false);
    setEnabled(true);
    const chosen = preset ?? presets[0];
    if (chosen) {
      applyPresetToForm(chosen);
      return;
    }
    setVendor('openai');
    setName('');
    setSlugInput('');
    setSlugTouched(false);
    setBaseUrl('');
    setModels([]);
    setDefaultModel('');
    setDefaultEffort('');
    setApiKeyInput('');
    setTestFeedback(null);
    setFormError(null);
  };

  const openEditForm = (channel: ApiProviderPublicSummary) => {
    const preset = presetMap.get(channel.vendor);
    setEditingId(channel.id);
    setFormOpen(true);
    setVendor(channel.vendor);
    setName(channel.name);
    setSlugInput(channel.id.replace(/^api:/u, ''));
    setSlugTouched(true);
    setBaseUrl(channel.baseUrl ?? preset?.defaultBaseUrl ?? '');
    setModels(channel.models.map((m) => ({ ...m })));
    setDefaultModel(channel.defaultModel ?? channel.models[0]?.id ?? '');
    setDefaultEffort(
      channel.defaultEffort ??
        (preset?.defaultEfforts.includes('high')
          ? 'high'
          : (preset?.defaultEfforts[0] ?? '')),
    );
    setEnabled(channel.enabled);
    setApiKeyInput('');
    setManualModelId('');
    setManualModelName('');
    setManualReasoning(false);
    setTestFeedback(null);
    setFormError(null);
    setConfirmDeleteId(null);
    setConfirmClearKey(false);
  };

  const handleVendorChange = (nextVendor: string) => {
    if (editingId) return;
    const nextPreset = presetMap.get(nextVendor as ApiProviderVendor);
    if (nextPreset) applyPresetToForm(nextPreset);
  };

  const handleSave = async () => {
    if (!name.trim()) {
      setFormError('请填写渠道名称');
      return;
    }
    if (!editingId && !SLUG_PATTERN.test(cleanSlug)) {
      setFormError('Slug 需为小写字母或数字开头的小写字母/数字/连字符组合（最长 40 位）');
      return;
    }
    if (!editingId && providers.some((item) => item.id === `api:${cleanSlug}`)) {
      setFormError(`渠道 ID api:${cleanSlug} 已存在，请更换 Slug`);
      return;
    }
    if (baseUrl.trim() && !/^https?:\/\//iu.test(baseUrl.trim())) {
      setFormError('Base URL 需以 http:// 或 https:// 开头');
      return;
    }
    setBusy('save');
    setFormError(null);
    const typedKey = apiKeyInput.trim();
    try {
      const saved = editingId
        ? await runtime.updateApiProvider(editingId, {
            name: name.trim(),
            baseUrl: baseUrl.trim() || null,
            enabled,
            models,
            defaultModel: defaultModel || null,
            defaultEffort: defaultEffort || null,
            ...(typedKey ? { apiKey: typedKey } : {}),
          })
        : await runtime.createApiProvider({
            slug: cleanSlug,
            name: name.trim(),
            vendor,
            baseUrl: baseUrl.trim() || undefined,
            enabled,
            models,
            ...(defaultModel ? { defaultModel } : {}),
            ...(defaultEffort ? { defaultEffort } : {}),
            ...(typedKey ? { apiKey: typedKey } : {}),
          });
      setApiKeyInput('');
      setFormError(null);
      setConfirmClearKey(false);
      if (saved.provider) {
        setEditingId(saved.provider.id);
        setSlugInput(saved.provider.id.replace(/^api:/u, ''));
        setSummaries((prev) => {
          const rest = prev.filter((item) => item.id !== saved.provider.id);
          return [...rest, saved.provider];
        });
        setModels(saved.provider.models.map((m) => ({ ...m })));
        if (saved.provider.defaultModel) setDefaultModel(saved.provider.defaultModel);
        if (saved.provider.defaultEffort) setDefaultEffort(saved.provider.defaultEffort);
      }
      await refreshList();
      await onCatalogChanged?.();
      notify('success', editingId ? '已保存直连 API 渠道' : '已添加直连 API 渠道');
    } catch (err) {
      setFormError(redactTypedKey(errorText(err, '保存直连 API 渠道失败')));
    } finally {
      setBusy(null);
    }
  };

  const handleTestModels = async () => {
    if (!vendor) {
      setTestFeedback({ ok: false, text: '请先选择厂商模板' });
      return;
    }
    if (requiresApiKey && !apiKeyInput.trim() && !editingSummary?.hasApiKey) {
      setTestFeedback({ ok: false, text: `请先填写或保存 API Key 后再测试连接` });
      return;
    }
    setBusy('test');
    setTestFeedback(null);
    setFormError(null);
    const typedKey = apiKeyInput.trim();
    try {
      const res = await runtime.testApiProvider(previewId, {
        vendor,
        ...(baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
        ...(typedKey ? { apiKey: typedKey } : {}),
      });
      if (!res.ok) {
        setTestFeedback({
          ok: false,
          text: redactTypedKey(res.error ?? '连接失败，请检查 Base URL 与 API Key'),
        });
        return;
      }
      const fetched = res.models ?? [];
      const prevById = new Map(models.map((m) => [m.id, m]));
      const merged: FormModel[] = fetched.map((m) => {
        const prev = prevById.get(m.id);
        return prev ? { ...m, enabled: prev.enabled, name: prev.name || m.name } : { ...m };
      });
      const fetchedIds = new Set(fetched.map((m) => m.id));
      for (const local of models) {
        if (!fetchedIds.has(local.id)) merged.push(local);
      }
      setModels(merged);
      if (!defaultModel || !merged.some((m) => m.id === defaultModel)) {
        setDefaultModel(merged[0]?.id ?? '');
      }
      setTestFeedback({
        ok: true,
        text: `连接成功 · 共 ${fetched.length} 个模型${
          res.matchedCount > 0 ? ` · 匹配 AIHOT 编程榜 ${res.matchedCount} 个` : ''
        }`,
      });
    } catch (err) {
      setTestFeedback({
        ok: false,
        text: redactTypedKey(errorText(err, '连接测试失败')),
      });
    } finally {
      setBusy(null);
    }
  };

  const handleToggleEnabled = async (channel: ApiProviderPublicSummary) => {
    setBusy('toggle');
    setListError(null);
    try {
      await runtime.updateApiProvider(channel.id, { enabled: !channel.enabled });
      await refreshList();
      await onCatalogChanged?.();
    } catch (err) {
      setListError(redactTypedKey(errorText(err, '更新渠道状态失败')));
    } finally {
      setBusy(null);
    }
  };

  const handleDelete = async (channel: ApiProviderPublicSummary) => {
    setBusy('delete');
    setListError(null);
    try {
      await runtime.deleteApiProvider(channel.id);
      setConfirmDeleteId(null);
      if (editingId === channel.id) resetForm();
      await refreshList();
      await onCatalogChanged?.();
      notify('success', `已删除直连 API 渠道「${channel.name}」`);
    } catch (err) {
      setConfirmDeleteId(null);
      setListError(redactTypedKey(errorText(err, '删除直连 API 渠道失败')));
    } finally {
      setBusy(null);
    }
  };

  const handleClearKey = async () => {
    if (!editingId) return;
    setBusy('key');
    setFormError(null);
    try {
      await runtime.updateApiProvider(editingId, { clearApiKey: true });
      setApiKeyInput('');
      setConfirmClearKey(false);
      await refreshList();
      await onCatalogChanged?.();
      notify('success', '已清除该渠道保存的 API Key');
    } catch (err) {
      setFormError(redactTypedKey(errorText(err, '清除 API Key 失败')));
    } finally {
      setBusy(null);
    }
  };

  const toggleModelEnabled = (modelId: string) => {
    setModels((prev) =>
      prev.map((m) => (m.id === modelId ? { ...m, enabled: !m.enabled } : m)),
    );
  };

  const toggleModelReasoning = (modelId: string) => {
    setModels((prev) =>
      prev.map((m) =>
        m.id === modelId
          ? {
              ...m,
              supportsReasoning: !m.supportsReasoning,
              supportedEfforts:
                !m.supportsReasoning && (!m.supportedEfforts || m.supportedEfforts.length === 0)
                  ? presetEfforts
                  : m.supportedEfforts,
            }
          : m,
      ),
    );
  };

  const removeModel = (modelId: string) => {
    setModels((prev) => prev.filter((m) => m.id !== modelId));
    if (defaultModel === modelId) {
      const next = models.find((m) => m.id !== modelId);
      setDefaultModel(next?.id ?? '');
    }
  };

  const handleAddManualModel = () => {
    const id = manualModelId.trim();
    if (!id) {
      setFormError('请填写自定义模型 ID');
      return;
    }
    if (models.some((m) => m.id === id)) {
      setFormError(`模型 ${id} 已在列表中`);
      return;
    }
    const entry: FormModel = {
      id,
      name: manualModelName.trim() || id,
      enabled: true,
      supportsReasoning: manualReasoning,
      ...(manualReasoning ? { supportedEfforts: presetEfforts } : {}),
    };
    setModels((prev) => [...prev, entry]);
    if (!defaultModel) setDefaultModel(id);
    setManualModelId('');
    setManualModelName('');
    setManualReasoning(false);
    setFormError(null);
  };

  const enabledModelOptions = models
    .filter((m) => m.enabled)
    .map((m) => ({ value: m.id, label: `${m.name}（${m.id}）` }));

  return (
    <section
      className="flex flex-col gap-3 rounded-xl border border-border bg-card p-3.5"
      data-testid="api-providers-section"
    >
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
            <Cloud className="size-3.5 text-muted-foreground" aria-hidden="true" />
            模型 API 提供商
            <Badge variant="secondary" className="tabular-nums" data-testid="api-providers-count">
              {providers.length}
            </Badge>
          </div>
          <div className="mt-0.5 text-[11px] text-muted-foreground">
            13 类直连大模型 API 预设模板；密钥经系统 DPAPI 加密保存、零明文回显，渠道可作为总控或执行池成员与 CLI 混编。
          </div>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => openCreateForm()}
          data-testid="api-provider-add-button"
        >
          <Plus aria-hidden="true" />
          添加 API 渠道
        </Button>
      </div>

      {listError && (
        <div
          role="alert"
          className="rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive"
          data-testid="api-providers-list-error"
        >
          {listError}
        </div>
      )}

      <div className="flex flex-col gap-1.5">
        <div className="flex items-center gap-2 text-[11px] font-medium text-muted-foreground">
          <span>快速添加厂商模板</span>
          {loadingList && <LoaderCircle className="size-3 animate-spin" aria-hidden="true" />}
        </div>
        <div className="flex flex-wrap gap-1.5" data-testid="api-provider-presets">
          {presets.map((preset) => (
            <button
              key={preset.vendor}
              type="button"
              title={preset.note}
              onClick={() => openCreateForm(preset)}
              className="rounded-md border border-border bg-muted/30 px-2 py-1 text-[11px] text-foreground transition-colors hover:bg-accent hover:text-foreground"
              data-testid={`api-provider-preset-${preset.vendor}`}
            >
              {preset.label}
            </button>
          ))}
        </div>
      </div>

      {providers.length === 0 ? (
        <div className="text-[11px] text-muted-foreground" data-testid="api-providers-empty">
          尚未添加直连 API 渠道，点击上方厂商模板或「添加 API 渠道」快速接入。
        </div>
      ) : (
        <div className="flex flex-col gap-1.5" data-testid="api-provider-list">
          {providers.map((provider) => {
            const preset = presetMap.get(provider.vendor);
            const confirming = confirmDeleteId === provider.id;
            const keyHintText = provider.hasApiKey
              ? `已保存${provider.apiKeyHint ? ` · ${provider.apiKeyHint}` : ''}`
              : preset && !preset.requiresApiKey
                ? '免 Key'
                : '未配置 Key';
            return (
              <div
                key={provider.id}
                className="flex flex-col gap-1.5 rounded-lg border border-border bg-muted/20 px-2.5 py-2"
                data-testid={`api-provider-item-${provider.id}`}
              >
                <div className="flex flex-wrap items-center gap-2 text-[11px]">
                  <span className="font-medium text-foreground">{provider.name}</span>
                  <RuntimeKindBadge runtimeKind="api-agent" />
                  <span className="font-mono text-[10px] text-muted-foreground">{provider.id}</span>
                  {provider.baseUrl && (
                    <span
                      className="min-w-0 max-w-full flex-1 truncate font-mono text-[10px] text-muted-foreground"
                      title={provider.baseUrl}
                    >
                      {provider.baseUrl}
                    </span>
                  )}
                  <button
                    type="button"
                    role="switch"
                    aria-checked={provider.enabled}
                    disabled={busy !== null}
                    onClick={() => void handleToggleEnabled(provider)}
                    className="inline-flex items-center"
                    data-testid={`api-provider-toggle-${provider.id}`}
                  >
                    <Badge variant={provider.enabled ? 'success' : 'secondary'}>
                      {provider.enabled ? '已启用' : '已停用'}
                    </Badge>
                  </button>
                </div>
                <div className="flex flex-wrap items-center gap-2 text-[10px] text-muted-foreground">
                  <KeyRound className="size-3 shrink-0" aria-hidden="true" />
                  <span
                    className="font-mono"
                    data-testid={`api-provider-key-status-${provider.id}`}
                  >
                    {keyHintText}
                  </span>
                  <span>模型 {provider.models.filter((m) => m.enabled).length}/{provider.models.length}</span>
                  <div className="ml-auto flex items-center gap-1">
                    {!confirming ? (
                      <>
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          onClick={() => openEditForm(provider)}
                          data-testid={`api-provider-edit-${provider.id}`}
                        >
                          <Pencil aria-hidden="true" />
                          编辑
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          disabled={busy !== null}
                          onClick={() => {
                            setConfirmDeleteId(provider.id);
                            setListError(null);
                          }}
                          data-testid={`api-provider-delete-${provider.id}`}
                        >
                          <Trash2 aria-hidden="true" />
                          删除
                        </Button>
                      </>
                    ) : (
                      <>
                        <Button
                          type="button"
                          variant="destructive"
                          size="xs"
                          disabled={busy !== null}
                          onClick={() => void handleDelete(provider)}
                          data-testid={`api-provider-delete-confirm-${provider.id}`}
                        >
                          确认删除
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          onClick={() => setConfirmDeleteId(null)}
                          data-testid={`api-provider-delete-cancel-${provider.id}`}
                        >
                          取消
                        </Button>
                      </>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {formOpen && (
        <div
          className="flex flex-col gap-3 rounded-lg border border-border bg-muted/20 p-3"
          data-testid="api-provider-form"
        >
          <div className="flex items-center gap-2">
            <span className="text-xs font-semibold text-foreground">
              {editingId ? `编辑渠道 · ${editingId}` : '新建直连 API 渠道'}
            </span>
            <div className="ml-auto">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={resetForm}
                data-testid="api-provider-form-close"
              >
                <X aria-hidden="true" />
                收起
              </Button>
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="api-provider-vendor-select">厂商模板</Label>
              <Select
                id="api-provider-vendor-select"
                value={vendor}
                onChange={(event) => handleVendorChange(event.target.value)}
                disabled={editingId !== null}
                className="w-full"
                data-testid="api-provider-vendor-select"
                options={presets.map((preset) => ({
                  value: preset.vendor,
                  label: preset.label,
                }))}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="api-provider-name-input">渠道名称</Label>
              <Input
                id="api-provider-name-input"
                value={name}
                onChange={(event) => {
                  const next = event.target.value;
                  setName(next);
                  if (!slugTouched && !editingId) setSlugInput(normalizeSlug(next));
                }}
                placeholder="例如 DeepSeek 主力"
                data-testid="api-provider-name-input"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="api-provider-slug-input">Slug（ID 后缀）</Label>
              <Input
                id="api-provider-slug-input"
                value={slugInput}
                onChange={(event) => {
                  setSlugTouched(true);
                  setSlugInput(normalizeSlugTyping(event.target.value));
                }}
                disabled={editingId !== null}
                placeholder="deepseek-main"
                className="font-mono"
                data-testid="api-provider-slug-input"
              />
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="api-provider-base-url-input">Base URL</Label>
            <Input
              id="api-provider-base-url-input"
              value={baseUrl}
              onChange={(event) => setBaseUrl(event.target.value)}
              placeholder={activePreset?.defaultBaseUrl || 'https://api.example.com/v1'}
              className="font-mono"
              data-testid="api-provider-base-url-input"
            />
            {activePreset?.note && (
              <span className="text-[10px] text-muted-foreground">{activePreset.note}</span>
            )}
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <Label htmlFor="api-provider-key-input">API Key（系统 DPAPI 加密存储）</Label>
              {editingSummary?.hasApiKey && editingSummary.apiKeyHint && (
                <Badge variant="success" data-testid="api-provider-key-hint">
                  已保存 · {editingSummary.apiKeyHint}
                </Badge>
              )}
              {editingSummary && !editingSummary.hasApiKey && !requiresApiKey && (
                <Badge variant="secondary" data-testid="api-provider-key-hint">
                  免 Key
                </Badge>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                ref={keyInputRef}
                id="api-provider-key-input"
                type="password"
                autoComplete="new-password"
                value={apiKeyInput}
                onChange={(event) => setApiKeyInput(event.target.value)}
                placeholder={
                  editingSummary?.hasApiKey
                    ? '已保存密钥，输入新 Key 可直接更换'
                    : requiresApiKey
                      ? '请输入 API Key，保存后立即清空输入框'
                      : '本厂商可免 Key 留空'
                }
                className="min-w-0 flex-1 font-mono"
                data-testid="api-provider-key-input"
              />
              {editingSummary?.hasApiKey && (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => keyInputRef.current?.focus()}
                    data-testid="api-provider-replace-key-button"
                  >
                    更换 Key
                  </Button>
                  {!confirmClearKey ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => setConfirmClearKey(true)}
                      data-testid="api-provider-clear-key-button"
                    >
                      清除 Key
                    </Button>
                  ) : (
                    <>
                      <Button
                        type="button"
                        variant="destructive"
                        size="sm"
                        disabled={busy !== null}
                        onClick={() => void handleClearKey()}
                        data-testid="api-provider-clear-key-confirm"
                      >
                        确认清除
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => setConfirmClearKey(false)}
                        data-testid="api-provider-clear-key-cancel"
                      >
                        取消
                      </Button>
                    </>
                  )}
                </>
              )}
            </div>
            <span className="text-[10px] text-muted-foreground">
              明文 Key 仅在提交瞬间发送给本机服务端写入 DPAPI，前端保存后立即清空输入状态，界面不回显完整 Key。
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy !== null}
              onClick={() => void handleTestModels()}
              data-testid="api-provider-test-models-button"
            >
              {busy === 'test' ? (
                <LoaderCircle className="animate-spin" aria-hidden="true" />
              ) : (
                <PlugZap aria-hidden="true" />
              )}
              测试连接并拉取模型
            </Button>
            <label className="flex items-center gap-1.5 text-[11px] text-foreground">
              <input
                type="checkbox"
                checked={enabled}
                onChange={(event) => setEnabled(event.target.checked)}
                className="size-3.5 accent-primary"
                data-testid="api-provider-enabled-checkbox"
              />
              启用该渠道
            </label>
            {testFeedback && (
              <div
                role="status"
                className={
                  testFeedback.ok
                    ? 'rounded-md border border-accent/30 bg-accent/10 px-2.5 py-1 text-[11px] text-foreground'
                    : 'rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1 text-[11px] text-destructive'
                }
                data-testid="api-provider-test-result"
              >
                {testFeedback.text}
              </div>
            )}
          </div>

          <div className="flex flex-col gap-2 rounded-lg border border-border bg-card p-2.5">
            <div className="flex flex-wrap items-center gap-2 text-[11px] font-medium text-foreground">
              <span>模型目录与默认配置</span>
              <Badge variant="secondary" className="tabular-nums">
                启用 {models.filter((m) => m.enabled).length}/{models.length}
              </Badge>
            </div>
            <div className="flex flex-col gap-1" data-testid="api-provider-models">
              {models.map((model) => (
                <div
                  key={model.id}
                  className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/30 px-2 py-1 text-[11px]"
                  data-testid={`api-provider-model-row-${model.id}`}
                >
                  <input
                    type="checkbox"
                    checked={model.enabled}
                    onChange={() => toggleModelEnabled(model.id)}
                    aria-label={`启用模型 ${model.id}`}
                    className="size-3.5 accent-primary"
                    data-testid={`api-provider-model-enabled-${model.id}`}
                  />
                  <span className="font-mono text-foreground">{model.id}</span>
                  <span className="text-muted-foreground">{model.name}</span>
                  {model.aihotScore !== undefined && (
                    <span
                      className="font-mono text-[10px] text-muted-foreground"
                      data-testid={`api-provider-model-aihot-${model.id}`}
                    >
                      {model.aihotRank !== undefined ? `#${model.aihotRank} · ` : ''}
                      {Number.isInteger(model.aihotScore) ? model.aihotScore : model.aihotScore.toFixed(1)}分
                    </span>
                  )}
                  <label className="flex items-center gap-1 text-[10px] text-muted-foreground">
                    <input
                      type="checkbox"
                      checked={Boolean(model.supportsReasoning)}
                      onChange={() => toggleModelReasoning(model.id)}
                      className="size-3 accent-primary"
                      data-testid={`api-provider-model-reasoning-${model.id}`}
                    />
                    支持思考
                  </label>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="ml-auto"
                    aria-label={`删除模型 ${model.id}`}
                    onClick={() => removeModel(model.id)}
                    data-testid={`api-provider-model-delete-${model.id}`}
                  >
                    <Trash2 aria-hidden="true" />
                    删除
                  </Button>
                </div>
              ))}
              {models.length === 0 && (
                <div className="text-[11px] text-muted-foreground">
                  暂无模型，可点击「测试连接并拉取模型」自动拉取或在下方手动添加。
                </div>
              )}
            </div>

            <div className="grid items-end gap-2 sm:grid-cols-4">
              <Input
                value={manualModelId}
                onChange={(event) => setManualModelId(event.target.value)}
                placeholder="自定义模型 ID"
                aria-label="自定义模型 ID"
                className="font-mono"
                data-testid="api-provider-manual-model-id"
              />
              <Input
                value={manualModelName}
                onChange={(event) => setManualModelName(event.target.value)}
                placeholder="显示名（可选）"
                aria-label="自定义模型显示名"
                data-testid="api-provider-manual-model-name"
              />
              <label className="flex h-8 items-center gap-1.5 text-[11px] text-foreground">
                <input
                  type="checkbox"
                  checked={manualReasoning}
                  onChange={(event) => setManualReasoning(event.target.checked)}
                  className="size-3.5 accent-primary"
                  data-testid="api-provider-manual-model-reasoning"
                />
                支持思考
              </label>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleAddManualModel}
                data-testid="api-provider-manual-model-add"
              >
                <Plus aria-hidden="true" />
                添加模型
              </Button>
            </div>

            <div className="grid gap-2 sm:grid-cols-2">
              <div className="flex flex-col gap-1">
                <Label htmlFor="api-provider-default-model-select">默认模型</Label>
                <Select
                  id="api-provider-default-model-select"
                  value={defaultModel}
                  onChange={(event) => setDefaultModel(event.target.value)}
                  className="w-full"
                  data-testid="api-provider-default-model-select"
                  options={[
                    { value: '', label: '默认选择首个启用模型' },
                    ...enabledModelOptions,
                  ]}
                />
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="api-provider-default-effort-select">默认思考强度</Label>
                <Select
                  id="api-provider-default-effort-select"
                  value={defaultEffort}
                  onChange={(event) =>
                    setDefaultEffort(event.target.value as ReasoningEffort | '')
                  }
                  className="w-full"
                  data-testid="api-provider-default-effort-select"
                  options={[
                    { value: '', label: '跟随渠道默认档位' },
                    ...presetEfforts.map((effort) => ({
                      value: effort,
                      label: REASONING_EFFORT_LABELS[effort] ?? effort,
                    })),
                  ]}
                />
              </div>
            </div>
          </div>

          {formError && (
            <div
              role="alert"
              className="rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive"
              data-testid="api-provider-form-error"
            >
              {formError}
            </div>
          )}

          <div className="flex items-center justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={resetForm}
              data-testid="api-provider-cancel-button"
            >
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={busy !== null}
              onClick={() => void handleSave()}
              data-testid="api-provider-save-button"
            >
              {busy === 'save' ? (
                <LoaderCircle className="animate-spin" aria-hidden="true" />
              ) : (
                <Save aria-hidden="true" />
              )}
              保存渠道
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
