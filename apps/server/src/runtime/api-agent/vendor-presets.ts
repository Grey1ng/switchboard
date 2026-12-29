import type {
  ApiProviderChannel,
  ApiProviderModel,
  ApiProviderVendor,
  ApiProviderVendorPreset,
  LeaderboardEntry,
} from '@switchboard/contracts';
import { matchModelToLeaderboard } from '../../server/aihot-leaderboard.js';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface DiscoveredApiModel extends ApiProviderModel {
  aihotRank?: number;
  aihotScore?: number;
  aihotMatchedModel?: string;
  aihotVendor?: string;
}

export interface FetchRemoteModelsOptions {
  fetchImpl?: FetchLike;
  leaderboardEntries?: LeaderboardEntry[];
  timeoutMs?: number;
}

export interface FetchRemoteModelsResult {
  models: DiscoveredApiModel[];
  matchedCount: number;
  fetchedCount: number;
}

export const API_PROVIDER_VENDOR_PRESETS: readonly ApiProviderVendorPreset[] = [
  {
    vendor: 'openai',
    label: 'OpenAI',
    sdkKind: 'openai',
    defaultBaseUrl: 'https://api.openai.com/v1',
    requiresApiKey: true,
    defaultEfforts: ['low', 'medium', 'high', 'xhigh'],
    defaultModels: [
      { id: 'gpt-5.4', name: 'GPT-5.4', contextWindow: 400_000, supportsReasoning: true, enabled: true },
      { id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex', contextWindow: 400_000, supportsReasoning: true, enabled: true },
      { id: 'o3', name: 'OpenAI o3', contextWindow: 200_000, supportsReasoning: true, enabled: true },
      { id: 'gpt-4.1', name: 'GPT-4.1', contextWindow: 1_000_000, supportsReasoning: false, enabled: true },
    ],
    note: 'OpenAI 官方接口（支持 Responses / Chat 与 reasoningEffort）',
  },
  {
    vendor: 'anthropic',
    label: 'Anthropic',
    sdkKind: 'anthropic',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    requiresApiKey: true,
    defaultEfforts: ['low', 'medium', 'high', 'xhigh'],
    defaultModels: [
      { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', contextWindow: 200_000, supportsReasoning: true, enabled: true },
      { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', contextWindow: 200_000, supportsReasoning: true, enabled: true },
      { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', contextWindow: 200_000, supportsReasoning: true, enabled: true },
      { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', contextWindow: 200_000, supportsReasoning: true, enabled: true },
    ],
    note: 'Anthropic Claude 官方接口（原生支持 Extended Thinking）',
  },
  {
    vendor: 'google',
    label: 'Google Gemini',
    sdkKind: 'google',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    requiresApiKey: true,
    defaultEfforts: ['low', 'medium', 'high', 'xhigh'],
    defaultModels: [
      { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', contextWindow: 1_000_000, supportsReasoning: true, enabled: true },
      { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', contextWindow: 1_000_000, supportsReasoning: true, enabled: true },
    ],
    note: 'Google Gemini 官方 API（原生支持 thinkingConfig）',
  },
  {
    vendor: 'deepseek',
    label: 'DeepSeek',
    sdkKind: 'openai-compatible',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    requiresApiKey: true,
    defaultEfforts: ['low', 'medium', 'high'],
    defaultModels: [
      { id: 'deepseek-chat', name: 'DeepSeek Chat', contextWindow: 128_000, supportsReasoning: false, enabled: true },
      { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', contextWindow: 128_000, supportsReasoning: true, enabled: true },
    ],
    note: 'DeepSeek 官方 API（OpenAI 兼容，支持推理流）',
  },
  {
    vendor: 'openrouter',
    label: 'OpenRouter',
    sdkKind: 'openai-compatible',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    requiresApiKey: true,
    defaultEfforts: ['low', 'medium', 'high'],
    defaultModels: [
      { id: 'anthropic/claude-sonnet-4.6', name: 'Claude Sonnet 4.6 (OpenRouter)', contextWindow: 200_000, supportsReasoning: true, enabled: true },
      { id: 'openai/gpt-5.4', name: 'GPT-5.4 (OpenRouter)', contextWindow: 400_000, supportsReasoning: true, enabled: true },
      { id: 'deepseek/deepseek-r1', name: 'DeepSeek R1 (OpenRouter)', contextWindow: 128_000, supportsReasoning: true, enabled: true },
    ],
    note: 'OpenRouter 多模型聚合网关（OpenAI 兼容）',
  },
  {
    vendor: 'moonshot',
    label: 'Moonshot · Kimi',
    sdkKind: 'openai-compatible',
    defaultBaseUrl: 'https://api.moonshot.cn/v1',
    requiresApiKey: true,
    defaultEfforts: ['low', 'medium', 'high'],
    defaultModels: [
      { id: 'kimi-k2.5', name: 'Kimi K2.5', contextWindow: 256_000, supportsReasoning: true, enabled: true },
      { id: 'kimi-k2-thinking', name: 'Kimi K2 Thinking', contextWindow: 256_000, supportsReasoning: true, enabled: true },
    ],
    note: '月之暗面 Moonshot / Kimi 开放平台',
  },
  {
    vendor: 'zhipu',
    label: '智谱 AI',
    sdkKind: 'openai-compatible',
    defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    requiresApiKey: true,
    defaultEfforts: ['low', 'medium', 'high'],
    defaultModels: [
      { id: 'glm-4.7', name: 'GLM-4.7', contextWindow: 200_000, supportsReasoning: true, enabled: true },
      { id: 'glm-4.6', name: 'GLM-4.6', contextWindow: 200_000, supportsReasoning: true, enabled: true },
    ],
    note: '智谱 BigModel 开放平台（OpenAI 兼容）',
  },
  {
    vendor: 'volcengine',
    label: '火山引擎（豆包 / 方舟）',
    sdkKind: 'openai-compatible',
    defaultBaseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    requiresApiKey: true,
    defaultEfforts: ['low', 'medium', 'high'],
    defaultModels: [
      { id: 'doubao-seed-code', name: 'Doubao Seed Code', contextWindow: 256_000, supportsReasoning: true, enabled: true },
      { id: 'deepseek-v3-250324', name: 'DeepSeek V3 (方舟)', contextWindow: 128_000, supportsReasoning: false, enabled: true },
    ],
    note: '火山方舟 Ark API（支持填模型 ID 或推理接入点 ID）',
  },
  {
    vendor: 'ollama',
    label: 'Ollama（本机模型）',
    sdkKind: 'openai-compatible',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    requiresApiKey: false,
    defaultEfforts: ['low', 'medium', 'high'],
    defaultModels: [
      { id: 'qwen2.5-coder:32b', name: 'Qwen2.5 Coder 32B', contextWindow: 32_768, supportsReasoning: false, enabled: true },
      { id: 'deepseek-r1:32b', name: 'DeepSeek R1 32B', contextWindow: 32_768, supportsReasoning: true, enabled: true },
    ],
    note: '本机 Ollama 服务（无需 API Key，自动探测 /api/tags）',
  },
  {
    vendor: 'aihubmix',
    label: 'AIHubMix',
    sdkKind: 'openai-compatible',
    defaultBaseUrl: 'https://aihubmix.com/v1',
    requiresApiKey: true,
    defaultEfforts: ['low', 'medium', 'high'],
    defaultModels: [
      { id: 'gpt-5.4', name: 'GPT-5.4 (AIHubMix)', contextWindow: 400_000, supportsReasoning: true, enabled: true },
      { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6 (AIHubMix)', contextWindow: 200_000, supportsReasoning: true, enabled: true },
      { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro (AIHubMix)', contextWindow: 1_000_000, supportsReasoning: true, enabled: true },
    ],
    note: 'AIHubMix 一站式模型中转网关（OpenAI 兼容）',
  },
  {
    vendor: 'azure',
    label: 'Azure OpenAI',
    sdkKind: 'openai-compatible',
    defaultBaseUrl: '',
    requiresApiKey: true,
    defaultEfforts: ['low', 'medium', 'high', 'xhigh'],
    defaultModels: [
      { id: 'gpt-5.4', name: 'GPT-5.4 (Azure)', contextWindow: 400_000, supportsReasoning: true, enabled: true },
      { id: 'o3', name: 'o3 (Azure)', contextWindow: 200_000, supportsReasoning: true, enabled: true },
    ],
    note: '请填写 Azure OpenAI 兼容端点，例如 https://<resource>.openai.azure.com/openai/v1',
  },
  {
    vendor: 'cloudflare-ai-gateway',
    label: 'Cloudflare AI Gateway',
    sdkKind: 'openai-compatible',
    defaultBaseUrl: '',
    requiresApiKey: true,
    defaultEfforts: ['low', 'medium', 'high'],
    defaultModels: [
      { id: 'gpt-5.4', name: 'GPT-5.4 (CF Gateway)', contextWindow: 400_000, supportsReasoning: true, enabled: true },
      { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6 (CF Gateway)', contextWindow: 200_000, supportsReasoning: true, enabled: true },
    ],
    note: '请填写 Cloudflare AI Gateway 兼容端点，例如 https://gateway.ai.cloudflare.com/v1/<account>/<gateway>/compat',
  },
  {
    vendor: 'custom',
    label: '自定义 OpenAI 兼容',
    sdkKind: 'openai-compatible',
    defaultBaseUrl: '',
    requiresApiKey: false,
    defaultEfforts: ['low', 'medium', 'high'],
    defaultModels: [],
    note: '任意 OpenAI 兼容中转站或自建推理网关（如 vLLM / LiteLLM / One-API）',
  },
] as const;

const PRESET_BY_VENDOR = new Map<ApiProviderVendor, ApiProviderVendorPreset>(
  API_PROVIDER_VENDOR_PRESETS.map((preset) => [preset.vendor, preset]),
);

export function getVendorPreset(vendor: ApiProviderVendor): ApiProviderVendorPreset {
  return PRESET_BY_VENDOR.get(vendor) ?? PRESET_BY_VENDOR.get('custom')!;
}

export function resolveChannelBaseUrl(
  channel: Pick<ApiProviderChannel, 'vendor' | 'baseUrl'>,
): string {
  const custom = channel.baseUrl?.trim();
  const raw = custom || getVendorPreset(channel.vendor).defaultBaseUrl;
  return raw.replace(/\/+$/u, '');
}

/**
 * Strips any occurrence of API keys (raw or URL-encoded) and `?key=...` query params from logs/errors.
 */
export function redactSecretText(
  text: string,
  secrets: ReadonlyArray<string | undefined> = [],
): string {
  let out = text.replace(/([?&]key=)[^&\s"'<>]+/giu, '$1[REDACTED]');
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/giu, '$1[REDACTED]');
  for (const secret of secrets) {
    if (!secret || secret.length < 4) continue;
    out = out.split(secret).join('[REDACTED]');
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) {
      out = out.split(encoded).join('[REDACTED]');
    }
  }
  return out;
}

function defaultFetchImpl(input: string, init?: RequestInit): Promise<Response> {
  const fn = (globalThis as unknown as { fetch?: FetchLike }).fetch;
  if (!fn) {
    return Promise.reject(new Error('当前 Node 运行环境不支持 fetch'));
  }
  return fn(input, init);
}

async function fetchJsonWithTimeout(
  fetchImpl: FetchLike,
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  secrets: ReadonlyArray<string | undefined>,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    if (!response.ok) {
      const bodyText = await response.text().catch(() => '');
      const snippet = redactSecretText(bodyText.trim().slice(0, 240), secrets);
      throw new Error(
        `远端接口返回 HTTP ${response.status}${snippet ? `: ${snippet}` : ''}`,
      );
    }
    return await response.json();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(redactSecretText(msg, secrets));
  } finally {
    clearTimeout(timer);
  }
}

function parseOpenAiStyleModels(payload: unknown): ApiProviderModel[] {
  if (!payload || typeof payload !== 'object') return [];
  const obj = payload as Record<string, unknown>;
  const list = Array.isArray(obj.data)
    ? obj.data
    : Array.isArray(obj.models)
      ? obj.models
      : [];
  const out: ApiProviderModel[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const rawId = rec.id ?? rec.model ?? rec.name;
    if (typeof rawId !== 'string' || !rawId.trim()) continue;
    const id = rawId.trim();
    if (seen.has(id)) continue;
    seen.add(id);
    const name =
      typeof rec.display_name === 'string' && rec.display_name.trim()
        ? rec.display_name.trim()
        : typeof rec.name === 'string' && rec.name.trim()
          ? rec.name.trim()
          : id;
    const contextWindow =
      typeof rec.context_length === 'number' && rec.context_length > 0
        ? Math.floor(rec.context_length)
        : typeof rec.contextWindow === 'number' && rec.contextWindow > 0
          ? Math.floor(rec.contextWindow)
          : undefined;
    out.push({
      id,
      name,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      enabled: true,
    });
  }
  return out;
}

function parseOllamaTagsModels(payload: unknown): ApiProviderModel[] {
  if (!payload || typeof payload !== 'object') return [];
  const list = (payload as { models?: unknown }).models;
  if (!Array.isArray(list)) return [];
  const out: ApiProviderModel[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const rawId = rec.name ?? rec.model;
    if (typeof rawId !== 'string' || !rawId.trim()) continue;
    const id = rawId.trim();
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name: id, enabled: true });
  }
  return out;
}

function parseGoogleModels(payload: unknown): ApiProviderModel[] {
  if (!payload || typeof payload !== 'object') return [];
  const list = (payload as { models?: unknown }).models;
  if (!Array.isArray(list)) return [];
  const out: ApiProviderModel[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.name !== 'string' || !rec.name.trim()) continue;
    const methods = Array.isArray(rec.supportedGenerationMethods)
      ? rec.supportedGenerationMethods
      : [];
    if (methods.length > 0 && !methods.includes('generateContent')) continue;
    const id = rec.name.trim().replace(/^models\//u, '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name =
      typeof rec.displayName === 'string' && rec.displayName.trim()
        ? rec.displayName.trim()
        : id;
    const contextWindow =
      typeof rec.inputTokenLimit === 'number' && rec.inputTokenLimit > 0
        ? Math.floor(rec.inputTokenLimit)
        : undefined;
    out.push({
      id,
      name,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      enabled: true,
    });
  }
  return out;
}

export async function fetchRemoteModels(
  channel: Pick<ApiProviderChannel, 'vendor' | 'baseUrl'> & { models?: ApiProviderModel[] },
  apiKey?: string,
  options: FetchRemoteModelsOptions = {},
): Promise<FetchRemoteModelsResult> {
  const fetchImpl = options.fetchImpl ?? defaultFetchImpl;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const preset = getVendorPreset(channel.vendor);
  const baseUrl = resolveChannelBaseUrl(channel);
  const trimmedKey = apiKey?.trim() || undefined;
  const secrets = [trimmedKey];

  if (!baseUrl) {
    throw new Error(`厂商 ${preset.label} 需要先填写 Base URL`);
  }
  if (preset.requiresApiKey && !trimmedKey) {
    throw new Error(`厂商 ${preset.label} 需要先配置 API Key`);
  }

  let fetched: ApiProviderModel[] = [];

  if (channel.vendor === 'ollama') {
    const parsedUrl = new URL(baseUrl);
    const tagsUrl = `${parsedUrl.origin}/api/tags`;
    try {
      const tagsPayload = await fetchJsonWithTimeout(
        fetchImpl,
        tagsUrl,
        { Accept: 'application/json' },
        timeoutMs,
        secrets,
      );
      fetched = parseOllamaTagsModels(tagsPayload);
    } catch {
      // Fallback to OpenAI-compatible /v1/models
      const fallbackHeaders: Record<string, string> = { Accept: 'application/json' };
      if (trimmedKey) fallbackHeaders.Authorization = `Bearer ${trimmedKey}`;
      const modelsPayload = await fetchJsonWithTimeout(
        fetchImpl,
        `${baseUrl}/models`,
        fallbackHeaders,
        timeoutMs,
        secrets,
      );
      fetched = parseOpenAiStyleModels(modelsPayload);
    }
  } else if (channel.vendor === 'anthropic') {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'anthropic-version': '2023-06-01',
    };
    if (trimmedKey) headers['x-api-key'] = trimmedKey;
    const payload = await fetchJsonWithTimeout(
      fetchImpl,
      `${baseUrl}/models`,
      headers,
      timeoutMs,
      secrets,
    );
    fetched = parseOpenAiStyleModels(payload);
  } else if (channel.vendor === 'google') {
    const sep = baseUrl.includes('?') ? '&' : '?';
    const url = trimmedKey
      ? `${baseUrl}/models${sep}key=${encodeURIComponent(trimmedKey)}`
      : `${baseUrl}/models`;
    const payload = await fetchJsonWithTimeout(
      fetchImpl,
      url,
      { Accept: 'application/json' },
      timeoutMs,
      secrets,
    );
    fetched = parseGoogleModels(payload);
  } else {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (trimmedKey) headers.Authorization = `Bearer ${trimmedKey}`;
    const payload = await fetchJsonWithTimeout(
      fetchImpl,
      `${baseUrl}/models`,
      headers,
      timeoutMs,
      secrets,
    );
    fetched = parseOpenAiStyleModels(payload);
  }

  // Merge remote models with preset metadata & existing channel models (dedupe by id)
  const presetById = new Map(preset.defaultModels.map((m) => [m.id, m]));
  const existingById = new Map((channel.models ?? []).map((m) => [m.id, m]));
  const merged: ApiProviderModel[] = [];
  const seen = new Set<string>();

  const appendModel = (candidate: ApiProviderModel) => {
    const id = candidate.id.trim();
    if (!id || seen.has(id)) return;
    seen.add(id);
    const presetMeta = presetById.get(id);
    const existingMeta = existingById.get(id);
    merged.push({
      id,
      name: candidate.name.trim() || presetMeta?.name || id,
      ...(candidate.contextWindow ?? existingMeta?.contextWindow ?? presetMeta?.contextWindow
        ? {
            contextWindow:
              candidate.contextWindow ?? existingMeta?.contextWindow ?? presetMeta?.contextWindow,
          }
        : {}),
      ...(candidate.supportsReasoning ??
      existingMeta?.supportsReasoning ??
      presetMeta?.supportsReasoning !== undefined
        ? {
            supportsReasoning:
              candidate.supportsReasoning ??
              existingMeta?.supportsReasoning ??
              presetMeta?.supportsReasoning,
          }
        : {}),
      ...(candidate.supportedEfforts ?? existingMeta?.supportedEfforts
        ? { supportedEfforts: candidate.supportedEfforts ?? existingMeta?.supportedEfforts }
        : {}),
      enabled: existingMeta?.enabled ?? candidate.enabled ?? true,
    });
  };

  for (const m of fetched) appendModel(m);
  for (const m of channel.models ?? []) appendModel(m);
  for (const m of preset.defaultModels) appendModel(m);

  const leaderboardEntries = options.leaderboardEntries ?? [];
  let matchedCount = 0;
  const enriched: DiscoveredApiModel[] = merged.map((model) => {
    if (leaderboardEntries.length === 0) return model;
    const match = matchModelToLeaderboard(model.id, model.name, leaderboardEntries);
    if (!match) return model;
    matchedCount += 1;
    return {
      ...model,
      aihotRank: match.rank,
      aihotScore: match.score,
      aihotMatchedModel: match.model,
      aihotVendor: match.vendor,
    };
  });

  return {
    models: enriched,
    matchedCount,
    fetchedCount: fetched.length,
  };
}
