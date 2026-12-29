// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  ApiProviderModel,
  ApiProviderPublicSummary,
  ApiProviderVendor,
  ApiProviderVendorPreset,
} from '@switchboard/contracts';
import type { SwitchboardClientRuntime } from '@switchboard/client-runtime';
import { ApiProvidersSection } from '@/components/views/ApiProvidersSection';
import { makeRuntimeState, makeSnapshot, renderWithWorkspace, TEST_TIME } from '@/test-utils';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const VENDOR_LABELS: Array<[ApiProviderVendor, string, string, boolean]> = [
  ['openai', 'OpenAI', 'https://api.openai.com/v1', true],
  ['anthropic', 'Anthropic', 'https://api.anthropic.com/v1', true],
  ['google', 'Google Gemini', 'https://generativelanguage.googleapis.com/v1beta', true],
  ['deepseek', 'DeepSeek', 'https://api.deepseek.com/v1', true],
  ['openrouter', 'OpenRouter', 'https://openrouter.ai/api/v1', true],
  ['moonshot', 'Moonshot · Kimi', 'https://api.moonshot.cn/v1', true],
  ['zhipu', '智谱 AI', 'https://open.bigmodel.cn/api/paas/v4', true],
  ['volcengine', '火山引擎', 'https://ark.cn-beijing.volces.com/api/v3', true],
  ['ollama', 'Ollama（本机免 Key）', 'http://127.0.0.1:11434/v1', false],
  ['aihubmix', 'AIHubMix', 'https://aihubmix.com/v1', true],
  ['azure', 'Azure OpenAI', '', true],
  ['cloudflare-ai-gateway', 'Cloudflare AI Gateway', 'https://gateway.ai.cloudflare.com/v1', true],
  ['custom', '自定义 OpenAI 兼容', '', false],
];

const PRESETS: ApiProviderVendorPreset[] = VENDOR_LABELS.map(([vendor, label, url, requiresKey]) => ({
  vendor,
  label,
  sdkKind: vendor === 'anthropic' ? 'anthropic' : vendor === 'google' ? 'google' : vendor === 'openai' ? 'openai' : 'openai-compatible',
  defaultBaseUrl: url,
  requiresApiKey: requiresKey,
  defaultEfforts: ['low', 'medium', 'high'],
  defaultModels: [
    { id: `${vendor}-chat`, name: `${label} Chat`, enabled: true, supportsReasoning: true },
    { id: `${vendor}-pro`, name: `${label} Pro`, enabled: true },
  ],
  note: `${label} 接入预设`,
}));

function makeSummary(overrides: Partial<ApiProviderPublicSummary> = {}): ApiProviderPublicSummary {
  return {
    id: 'api:deepseek-main',
    name: 'DeepSeek 主力',
    vendor: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    enabled: true,
    models: [
      { id: 'deepseek-chat', name: 'DeepSeek Chat', enabled: true, supportsReasoning: true },
      { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', enabled: false },
    ],
    defaultModel: 'deepseek-chat',
    defaultEffort: 'high',
    hasApiKey: true,
    apiKeyHint: 'sk-e...9999',
    storageKind: 'dpapi',
    createdAt: TEST_TIME,
    updatedAt: TEST_TIME,
    ...overrides,
  };
}

function setupRuntime(initial: ApiProviderPublicSummary[] = []) {
  let rows = [...initial];
  const listApiProviders = vi.fn(async () => ({
    ok: true,
    presets: PRESETS,
    providers: rows,
  }));
  const createApiProvider = vi.fn(async (input: Record<string, unknown>) => {
    const slug = String(input.slug ?? 'custom');
    const created = makeSummary({
      id: `api:${slug}`,
      name: String(input.name ?? ''),
      vendor: input.vendor as ApiProviderVendor,
      baseUrl: (input.baseUrl as string | undefined) ?? '',
      models: (input.models as ApiProviderModel[]) ?? [],
      defaultModel: (input.defaultModel as string | undefined) ?? undefined,
      defaultEffort: (input.defaultEffort as ApiProviderPublicSummary['defaultEffort']) ?? undefined,
      enabled: (input.enabled as boolean) ?? true,
      hasApiKey: Boolean(input.apiKey),
      apiKeyHint: input.apiKey ? 'sk-e...9999' : undefined,
    });
    rows = [...rows.filter((r) => r.id !== created.id), created];
    return { ok: true, provider: created };
  });
  const updateApiProvider = vi.fn(async (id: string, input: Record<string, unknown>) => {
    const prev = rows.find((r) => r.id === id) ?? makeSummary({ id: id as ApiProviderPublicSummary['id'] });
    const updated: ApiProviderPublicSummary = {
      ...prev,
      ...(input.name !== undefined ? { name: String(input.name) } : {}),
      ...(input.baseUrl !== undefined ? { baseUrl: String(input.baseUrl ?? '') } : {}),
      ...(input.enabled !== undefined ? { enabled: Boolean(input.enabled) } : {}),
      ...(input.models !== undefined ? { models: input.models as ApiProviderModel[] } : {}),
      ...(input.defaultModel !== undefined
        ? { defaultModel: (input.defaultModel as string | null) ?? undefined }
        : {}),
      ...(input.defaultEffort !== undefined
        ? { defaultEffort: (input.defaultEffort as ApiProviderPublicSummary['defaultEffort']) ?? undefined }
        : {}),
      ...(input.apiKey ? { hasApiKey: true, apiKeyHint: 'sk-n...8888' } : {}),
      ...(input.clearApiKey ? { hasApiKey: false, apiKeyHint: undefined } : {}),
      updatedAt: TEST_TIME,
    };
    rows = rows.map((r) => (r.id === id ? updated : r));
    return { ok: true, provider: updated };
  });
  const deleteApiProvider = vi.fn(async (id: string) => {
    rows = rows.filter((r) => r.id !== id);
    return { ok: true, providerId: id };
  });
  const testApiProvider = vi.fn(async () => ({
    ok: true,
    matchedCount: 1,
    models: [
      {
        id: 'deepseek-chat',
        name: 'DeepSeek Chat',
        enabled: true,
        supportsReasoning: true,
        aihotRank: 3,
        aihotScore: 88.5,
      },
      { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', enabled: true },
    ],
  }));
  const runtime = {
    listApiProviders,
    createApiProvider,
    updateApiProvider,
    deleteApiProvider,
    testApiProvider,
  } as unknown as SwitchboardClientRuntime;
  return {
    runtime,
    listApiProviders,
    createApiProvider,
    updateApiProvider,
    deleteApiProvider,
    testApiProvider,
  };
}

describe('ApiProvidersSection 模型 API 提供商管理区', () => {
  it('渲染服务端返回的 13 类厂商预设并一键预填名称、Slug、默认 Base URL、预设模型与思考档位', async () => {
    const user = userEvent.setup();
    const { runtime } = setupRuntime();
    const onCatalogChanged = vi.fn();
    const { container } = renderWithWorkspace(
      <ApiProvidersSection onCatalogChanged={onCatalogChanged} />,
      {
        runtime,
        state: makeRuntimeState(makeSnapshot()),
      },
    );

    await screen.findByTestId('api-provider-preset-deepseek');
    expect(screen.getAllByTestId(/^api-provider-preset-/).length).toBe(13);
    expect(screen.getByTestId('api-providers-empty')).toBeTruthy();

    await user.click(screen.getByTestId('api-provider-preset-deepseek'));
    expect(screen.getByTestId('api-provider-form')).toBeTruthy();
    expect((screen.getByTestId('api-provider-name-input') as HTMLInputElement).value).toBe('DeepSeek');
    expect((screen.getByTestId('api-provider-slug-input') as HTMLInputElement).value).toBe('deepseek');
    expect((screen.getByTestId('api-provider-base-url-input') as HTMLInputElement).value).toBe(
      'https://api.deepseek.com/v1',
    );
    expect(screen.getByTestId('api-provider-model-row-deepseek-chat')).toBeTruthy();
    expect(screen.getByTestId('api-provider-model-row-deepseek-pro')).toBeTruthy();
    expect(container.querySelectorAll('select').length).toBe(0);
    expect(screen.queryByTestId('api-provider-key-hint')).toBeNull();

    await user.click(screen.getByTestId('api-provider-preset-ollama'));
    expect((screen.getByTestId('api-provider-base-url-input') as HTMLInputElement).value).toBe(
      'http://127.0.0.1:11434/v1',
    );
    expect(screen.getByTestId('api-provider-key-input').getAttribute('placeholder')).toContain('免 Key');
  });

  it('DPAPI 保存后立即清空明文 Key 输入、仅展示脱敏提示；测试拉取 AIHOT 排名、手动模型增删与默认配置保存全程零明文回显', async () => {
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(window, 'confirm');
    const secret = 'sk-live-super-secret-123456';
    const { runtime, createApiProvider, updateApiProvider, testApiProvider } = setupRuntime();
    const onCatalogChanged = vi.fn();
    const notify = vi.fn();
    const { container } = renderWithWorkspace(
      <ApiProvidersSection onCatalogChanged={onCatalogChanged} />,
      { runtime, notify, state: makeRuntimeState(makeSnapshot()) },
    );

    await screen.findByTestId('api-provider-preset-deepseek');
    await user.click(screen.getByTestId('api-provider-preset-deepseek'));
    await user.clear(screen.getByTestId('api-provider-name-input'));
    await user.type(screen.getByTestId('api-provider-name-input'), '我的 DeepSeek');
    await user.clear(screen.getByTestId('api-provider-slug-input'));
    await user.type(screen.getByTestId('api-provider-slug-input'), 'ds-prod');
    await user.type(screen.getByTestId('api-provider-key-input'), secret);

    await user.click(screen.getByTestId('api-provider-save-button'));
    await waitFor(() => expect(createApiProvider).toHaveBeenCalledTimes(1));
    expect(createApiProvider.mock.calls[0]?.[0]).toMatchObject({
      slug: 'ds-prod',
      name: '我的 DeepSeek',
      vendor: 'deepseek',
      apiKey: secret,
    });

    const keyInput = screen.getByTestId('api-provider-key-input') as HTMLInputElement;
    await waitFor(() => expect(keyInput.value).toBe(''));
    expect(keyInput.type).toBe('password');
    expect(screen.getByTestId('api-provider-key-hint').textContent).toBe('已保存 · sk-e...9999');
    expect(container.textContent ?? '').not.toContain(secret);
    expect(onCatalogChanged).toHaveBeenCalled();

    await user.click(screen.getByTestId('api-provider-test-models-button'));
    await waitFor(() => expect(testApiProvider).toHaveBeenCalledTimes(1));
    expect(testApiProvider.mock.calls[0]).toEqual([
      'api:ds-prod',
      expect.objectContaining({ vendor: 'deepseek' }),
    ]);
    expect(JSON.stringify(testApiProvider.mock.calls)).not.toContain(secret);
    await screen.findByTestId('api-provider-model-aihot-deepseek-chat');
    expect(screen.getByTestId('api-provider-model-aihot-deepseek-chat').textContent).toContain(
      '#3 · 88.5分',
    );
    expect(screen.getByTestId('api-provider-test-result').textContent).toContain('匹配 AIHOT 编程榜 1 个');

    await user.type(screen.getByTestId('api-provider-manual-model-id'), 'deepseek-custom-v9');
    await user.type(screen.getByTestId('api-provider-manual-model-name'), '自定义 V9');
    await user.click(screen.getByTestId('api-provider-manual-model-reasoning'));
    await user.click(screen.getByTestId('api-provider-manual-model-add'));
    expect(screen.getByTestId('api-provider-model-row-deepseek-custom-v9')).toBeTruthy();

    await user.click(screen.getByTestId('api-provider-model-enabled-deepseek-reasoner'));
    await user.click(screen.getByTestId('api-provider-default-model-select'));
    await user.click(
      screen.getByTestId('api-provider-default-model-select-option-deepseek-custom-v9'),
    );
    await user.click(screen.getByTestId('api-provider-save-button'));

    await waitFor(() => expect(updateApiProvider).toHaveBeenCalledTimes(1));
    const updatePayload = updateApiProvider.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(updateApiProvider.mock.calls[0]?.[0]).toBe('api:ds-prod');
    expect(updatePayload.defaultModel).toBe('deepseek-custom-v9');
    expect(updatePayload.apiKey).toBeUndefined();
    const savedModels = updatePayload.models as ApiProviderModel[];
    expect(savedModels.find((m) => m.id === 'deepseek-custom-v9')).toMatchObject({
      name: '自定义 V9',
      supportsReasoning: true,
    });
    expect(savedModels.find((m) => m.id === 'deepseek-reasoner')?.enabled).toBe(false);
    expect(keyInput.value).toBe('');
    expect(container.textContent ?? '').not.toContain(secret);

    await user.click(screen.getByTestId('api-provider-model-delete-deepseek-custom-v9'));
    expect(screen.queryByTestId('api-provider-model-row-deepseek-custom-v9')).toBeNull();
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it('支持免 Key 展示、更换与内联双态清除 Key、渠道启停、删除前引用保护错误展示', async () => {
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(window, 'confirm');
    const saved = makeSummary({ id: 'api:ollama-local', name: '本机 Ollama', vendor: 'ollama', hasApiKey: false, apiKeyHint: undefined });
    const { runtime, updateApiProvider, deleteApiProvider } = setupRuntime([saved]);
    deleteApiProvider.mockRejectedValueOnce(
      new Error('直连 API 渠道「本机 Ollama」(api:ollama-local) 仍被引用（策略「默认策略」），请先解除引用后再删除'),
    );
    const onCatalogChanged = vi.fn();
    renderWithWorkspace(<ApiProvidersSection onCatalogChanged={onCatalogChanged} />, {
      runtime,
      state: makeRuntimeState(makeSnapshot()),
    });

    await screen.findByTestId('api-provider-item-api:ollama-local');
    expect(screen.getByTestId('api-provider-key-status-api:ollama-local').textContent).toBe('免 Key');

    await user.click(screen.getByTestId('api-provider-toggle-api:ollama-local'));
    await waitFor(() =>
      expect(updateApiProvider).toHaveBeenCalledWith('api:ollama-local', { enabled: false }),
    );

    await user.click(screen.getByTestId('api-provider-edit-api:ollama-local'));
    await user.type(screen.getByTestId('api-provider-key-input'), 'ollama-local-key-123');
    await user.click(screen.getByTestId('api-provider-save-button'));
    await waitFor(() => expect(updateApiProvider).toHaveBeenCalledWith('api:ollama-local', expect.objectContaining({ apiKey: 'ollama-local-key-123' })));
    await screen.findByTestId('api-provider-key-hint');
    expect((screen.getByTestId('api-provider-key-input') as HTMLInputElement).value).toBe('');

    await user.click(screen.getByTestId('api-provider-clear-key-button'));
    expect(updateApiProvider).toHaveBeenCalledTimes(2);
    await user.click(screen.getByTestId('api-provider-clear-key-confirm'));
    await waitFor(() =>
      expect(updateApiProvider).toHaveBeenCalledWith('api:ollama-local', { clearApiKey: true }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('api-provider-key-hint').textContent).toBe('免 Key'),
    );
    await user.click(screen.getByTestId('api-provider-form-close'));

    await user.click(screen.getByTestId('api-provider-delete-api:ollama-local'));
    expect(screen.getByTestId('api-provider-delete-cancel-api:ollama-local')).toBeTruthy();
    await user.click(screen.getByTestId('api-provider-delete-confirm-api:ollama-local'));
    await screen.findByTestId('api-providers-list-error');
    expect(screen.getByTestId('api-providers-list-error').textContent).toContain('仍被引用');
    expect(screen.getByTestId('api-provider-item-api:ollama-local')).toBeTruthy();
    expect(confirmSpy).not.toHaveBeenCalled();
  });
});
